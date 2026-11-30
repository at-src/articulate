"""Live articulation over a WebSocket.

The browser streams 16 kHz mono int16 PCM. The server keeps the last few seconds and, on each
update, runs inversion + phone recognition on a sliding window. It sends back the articulator
frames for the newest stretch of audio (100 Hz, with absolute times) and newly heard phones.
"""
from __future__ import annotations

import asyncio
import json

import numpy as np
from fastapi import WebSocket, WebSocketDisconnect

from . import mapping

SR = 16000
WINDOW_S = 1.6     # context the bidirectional models see
EDGE_S = 0.04      # newest audio held back (little right context yet)
MIN_STEP_S = 0.06  # process at most this often
STT_STEP_S = 1.0   # live transcript refresh (only when the browser cannot transcribe)
STT_WINDOW_S = 6.0


def _process(win: np.ndarray, lang: str):
    from .inversion import inverter
    from .recognize import model_for

    # quiet microphones: normalise the window (models were trained on full-scale speech)
    pk = float(np.abs(win).max()) if len(win) else 0.0
    if pk > 0.002:
        win = win * (0.9 / pk)

    ema = inverter()(win)
    frames = mapping.ema_to_artic(ema)
    m = model_for(lang)
    phones = m.greedy(m.logprobs(win))
    frames = mapping.overlay_phones(frames, [{"heard": p["p"], "start": p["start"], "end": p["end"]} for p in phones])
    return frames, phones


def _transcribe(audio: np.ndarray, lang: str) -> str:
    from .main import whisper

    pk = float(np.abs(audio).max())
    if pk > 0.002:
        audio = audio * (0.9 / pk)
    segs, _ = whisper().transcribe(audio, language=(lang.split("-")[0] or None), beam_size=1, vad_filter=False, condition_on_previous_text=False)
    return " ".join(s.text for s in segs).strip()


async def live(ws: WebSocket):
    await ws.accept()
    lang = ws.query_params.get("lang", "en-us")
    buf = np.zeros(0, dtype=np.float32)
    stt_busy = False
    stt_on = True
    last_stt = 0.0
    total = 0          # samples received since start
    sent_until = 0.0   # seconds of audio whose frames were sent
    last_phone_end = 0.0
    last_phone = {"p": None}
    busy = False
    loop = asyncio.get_running_loop()

    async def update():
        nonlocal sent_until, last_phone_end, busy
        try:
            end_t = total / SR
            win = buf[-int(WINDOW_S * SR):].copy()
            if len(win) < int(0.25 * SR):
                return
            w0 = end_t - len(win) / SR
            frames, phones = await loop.run_in_executor(None, _process, win, lang)
            upto = end_t - EDGE_S
            out = []
            for i, f in enumerate(frames):
                t = w0 + i / 100.0
                if sent_until < t <= upto:
                    out.append([round(t, 3), {k: round(v, 4) for k, v in f.items()}])
            if out:
                sent_until = out[-1][0]
            new_ph = []
            for p in phones:
                s, e = w0 + p["start"], w0 + p["end"]
                if s >= last_phone_end - 0.005 and e <= upto + 0.02:
                    # the same phone decoded again at the window edge is one phone, not two
                    prev = new_ph[-1]["p"] if new_ph else last_phone["p"]
                    if p["p"] == prev and s < last_phone_end + 0.06:
                        last_phone_end = e
                        continue
                    new_ph.append({"p": p["p"], "start": round(s, 3), "end": round(e, 3)})
                    last_phone_end = e
                    last_phone["p"] = p["p"]
            rms = float(np.sqrt(np.mean(win[-1600:] ** 2))) if len(win) >= 1600 else 0.0
            await ws.send_text(json.dumps({"frames": out, "phones": new_ph, "t": round(end_t, 3), "rms": round(rms, 4)}))
        finally:
            busy = False

    async def stt():
        nonlocal stt_busy
        try:
            audio = buf[-int(STT_WINDOW_S * SR):].copy()
            if len(audio) < int(0.4 * SR) or float(np.abs(audio).max()) < 0.002:
                return
            text = await loop.run_in_executor(None, _transcribe, audio, lang)
            await ws.send_text(json.dumps({"text": text, "t": round(total / SR, 3)}))
        except Exception:
            pass
        finally:
            stt_busy = False

    last_run = 0.0
    try:
        while True:
            msg = await ws.receive()
            if msg.get("type") == "websocket.disconnect":
                break
            data = msg.get("bytes")
            if data:
                x = np.frombuffer(data, dtype=np.int16).astype(np.float32) / 32768.0
                buf = np.concatenate([buf, x])[-int(4 * SR):]
                total += len(x)
            elif msg.get("text"):
                cmd = json.loads(msg["text"])
                if cmd.get("lang"):
                    lang = cmd["lang"]
                if cmd.get("stt") is False:
                    stt_on = False
            now = total / SR
            if not busy and now - last_run >= MIN_STEP_S:
                busy = True
                last_run = now
                asyncio.create_task(update())
            if stt_on and not stt_busy and now - last_stt >= STT_STEP_S:
                stt_busy = True
                last_stt = now
                asyncio.create_task(stt())
    except WebSocketDisconnect:
        pass
