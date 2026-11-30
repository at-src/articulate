"""Live sound recognition over a WebSocket.

The browser streams 16 kHz mono int16 PCM. Every ~50 ms the server runs the phone recogniser on the
last second of audio and returns the sounds it hears (IPA, with times) plus the sound being made
right now. The browser turns each sound into its mouth posture, so the head follows the voice live.
A transcript (Whisper) is only computed when the browser cannot transcribe by itself.
"""
from __future__ import annotations

import asyncio
import json

import numpy as np
from fastapi import WebSocket, WebSocketDisconnect

SR = 16000
WINDOW_S = 1.0
EDGE_S = 0.03
MIN_STEP_S = 0.05
STT_STEP_S = 1.0
STT_WINDOW_S = 6.0


def _norm(x: np.ndarray) -> np.ndarray:
    pk = float(np.abs(x).max()) if len(x) else 0.0
    return x * (0.9 / pk) if pk > 0.002 else x


def _phones(win: np.ndarray, lang: str):
    from .recognize import model_for

    m = model_for(lang)
    lp = m.logprobs(_norm(win))
    return m.greedy(lp)


def _transcribe(audio: np.ndarray, lang: str) -> str:
    from .main import whisper

    segs, _ = whisper().transcribe(_norm(audio), language=(lang.split("-")[0] or None), beam_size=1, vad_filter=False, condition_on_previous_text=False)
    return " ".join(s.text for s in segs).strip()


async def live(ws: WebSocket):
    await ws.accept()
    lang = ws.query_params.get("lang", "en-us")
    buf = np.zeros(0, dtype=np.float32)
    total = 0
    last_end = 0.0
    last_p = {"p": None}
    busy = False
    stt_busy = False
    stt_on = True
    last_run = 0.0
    last_stt = 0.0
    loop = asyncio.get_running_loop()

    async def update():
        nonlocal busy, last_end
        try:
            end_t = total / SR
            win = buf[-int(WINDOW_S * SR):].copy()
            if len(win) < int(0.2 * SR):
                return
            w0 = end_t - len(win) / SR
            phones = await loop.run_in_executor(None, _phones, win, lang)
            upto = end_t - EDGE_S
            new_ph = []
            cur = None
            for p in phones:
                s, e = w0 + p["start"], w0 + p["end"]
                if e >= end_t - 0.14:
                    cur = {"p": p["p"], "conf": round(p["conf"], 2)}
                if s >= last_end - 0.005 and e <= upto + 0.02:
                    prev = new_ph[-1]["p"] if new_ph else last_p["p"]
                    if p["p"] == prev and s < last_end + 0.06:
                        last_end = e
                        continue
                    new_ph.append({"p": p["p"], "start": round(s, 3), "end": round(e, 3)})
                    last_end = e
                    last_p["p"] = p["p"]
            rms = float(np.sqrt(np.mean(win[-1600:] ** 2))) if len(win) >= 1600 else 0.0
            await ws.send_text(json.dumps({"phones": new_ph, "cur": cur, "t": round(end_t, 3), "rms": round(rms, 4)}))
        except Exception:
            pass
        finally:
            busy = False

    async def stt():
        nonlocal stt_busy
        try:
            audio = buf[-int(STT_WINDOW_S * SR):].copy()
            if len(audio) < int(0.4 * SR) or float(np.abs(audio).max()) < 0.002:
                return
            text = await loop.run_in_executor(None, _transcribe, audio, lang)
            await ws.send_text(json.dumps({"text": text}))
        except Exception:
            pass
        finally:
            stt_busy = False

    try:
        while True:
            msg = await ws.receive()
            if msg.get("type") == "websocket.disconnect":
                break
            data = msg.get("bytes")
            if data:
                x = np.frombuffer(data, dtype=np.int16).astype(np.float32) / 32768.0
                buf = np.concatenate([buf, x])[-int(8 * SR):]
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
