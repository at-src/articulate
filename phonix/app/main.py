"""Articulate API: speech in -> phones, estimated articulation, comparison and physical feedback."""
from __future__ import annotations

import hashlib
import os
import subprocess
import threading
import time
import uuid

import numpy as np
from fastapi import FastAPI, File, Form, HTTPException, UploadFile, WebSocket
from fastapi.responses import FileResponse

from . import chimera, g2p, mapping
from .config import CACHE_DIR, DEVICE, GEMINI_API_KEY, OPENAI_API_KEY, WHISPER_MODEL
from .phones import _C, _V, advise, describe

app = FastAPI(title="Articulate phonix")
_state = {"ready": False, "loading": "", "error": ""}
# the phone model hears a native English θ/ð as s/z or f/d some of the time; with some support for
# the target itself that is accepted (the learner error we teach is the stop t/tʰ/d, not s)
TOLERATE = {"θ": ("s", "f"), "ð": ("z", "d", "v"), "h": ("ɦ",), "ɦ": ("h",)}
HI_CORONAL = {"t̪", "t̪ʰ", "d̪", "d̪ʰ", "ʈ", "ʈʰ", "ɖ", "ɖʰ"}
HI_ALVEOLAR = {"cʰ": "tʰ", "c": "t", "ɟ": "d"}


def decode_audio(data: bytes, with_offset: bool = False):
    p = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-ac", "1", "-ar", "16000", "-f", "f32le", "pipe:1"],
                       input=data, capture_output=True, timeout=60)
    if p.returncode != 0:
        raise HTTPException(400, "could not decode audio: " + p.stderr.decode()[:200])
    y = np.frombuffer(p.stdout, dtype=np.float32).copy()
    offset = 0.0
    # trim leading/trailing silence (keep 60 ms margin)
    if len(y) > 1600:
        frame = 160
        e = np.sqrt(np.convolve(y ** 2, np.ones(frame) / frame, mode="same"))
        thr = max(0.0015, 0.08 * e.max())
        idx = np.where(e > thr)[0]
        if len(idx):
            a, b = max(0, idx[0] - 960), min(len(y), idx[-1] + 960)
            y = y[a:b]
            offset = a / 16000
    if len(y) and np.abs(y).max() > 0:
        y = 0.9 * y / np.abs(y).max()
    return (y, offset) if with_offset else y


def save_wav(y: np.ndarray, name: str) -> str:
    import soundfile as sf

    path = os.path.join(CACHE_DIR, name)
    sf.write(path, y, 16000)
    return f"/api/media/{name}"


def warm():
    try:
        from .inversion import inverter
        from .recognize import model_for

        _state["loading"] = "phone model (English)"
        model_for("en")
        _state["loading"] = "phone model (Hindi)"
        model_for("hi")
        _state["loading"] = "articulatory inversion"
        inverter()
        _state["loading"] = "CHIMERA postures"
        if chimera.available():
            for p in ["t", "θ", "ʈ", "v", "w", "s", "d", "ð", "ɻ", "l", "tʰ", "th", "k", "t̪", "ʈʰ", "f", "z"]:
                chimera.posture(p)
        _state["loading"] = "warm-up"
        y = (0.05 * np.sin(np.arange(16000) * 2 * np.pi * 150 / 16000)).astype(np.float32)
        for lang in ("en", "hi"):
            m = model_for(lang)
            m.align(m.logprobs(y), m.tokenize("tɑ"))
        inverter()(y)
        _state["loading"] = "speech-to-text"
        whisper()
        _state["ready"] = True
        _state["loading"] = ""
        build_postures()
        _state["ready"] = True
        _state["loading"] = ""
    except Exception as ex:  # surfaced on /api/health
        _state["error"] = repr(ex)


@app.on_event("startup")
def _startup():
    threading.Thread(target=warm, daemon=True).start()


_POSTURES: dict[str, dict] = {}


def build_postures():
    """Mouth posture of every sound the recognisers can output, from CHIMERA (cached on disk)."""
    import json as _json

    from .phones import _C, _V
    from .recognize import model_for

    path = os.path.join(CACHE_DIR, "postures2.json")
    if os.path.exists(path):
        try:
            _POSTURES.update(_json.load(open(path)))
        except Exception:
            pass
    want = set(_C) | set(_V)
    for k in ("en", "hi"):
        try:
            want |= {s for s in model_for(k).symbols if len(s) <= 3 and not any(c.isdigit() for c in s) and s.isprintable() and s not in ("?", "S", "N", "X")}
        except Exception:
            pass
    for p in sorted(want):
        if p in _POSTURES:
            continue
        try:
            pos = chimera.posture(p)
        except Exception:
            pos = None
        if pos:
            _POSTURES[p] = {k: round(v, 4) for k, v in pos.items()}
    _json.dump(_POSTURES, open(path, "w"))


@app.get("/api/postures")
def postures():
    return _POSTURES


@app.websocket("/api/live")
async def live_ws(ws: WebSocket):
    from .live import live

    await live(ws)


@app.get("/api/health")
def health():
    return {"ok": True, "ready": _state["ready"], "loading": _state["loading"], "error": _state["error"], "device": DEVICE,
            "chimera": chimera.available(), "espeak": g2p.available(), "calibrated": mapping.calib() is not None,
            "llm": "set" if (OPENAI_API_KEY or GEMINI_API_KEY) else "key not set"}


@app.get("/api/media/{name}")
def media(name: str):
    if "/" in name or ".." in name:
        raise HTTPException(400)
    path = os.path.join(CACHE_DIR, name)
    if not os.path.exists(path):
        raise HTTPException(404)
    mt = {"wav": "audio/wav", "mp3": "audio/mpeg", "tele": "application/octet-stream", "json": "application/json"}.get(name.rsplit(".", 1)[-1], "application/octet-stream")
    return FileResponse(path, media_type=mt)


def _need_ready():
    if not _state["ready"]:
        raise HTTPException(503, f"models loading: {_state['loading'] or _state['error'] or 'starting'}")


@app.post("/api/target")
def target(text: str = Form(...), lang: str = Form("en-us"), ipa: str = Form(""), rate: float = Form(1.0)):
    """A word or phrase -> IPA -> CHIMERA renders the reference articulation with sound."""
    _need_ready()
    from .recognize import model_for

    text = text.strip()[:80]
    if not text and not ipa:
        raise HTTPException(400, "text or ipa required")
    t_ipa = ipa.strip() or g2p.to_ipa(text, lang)
    m = model_for(lang)
    tokens = m.tokenize(g2p.strip_marks(t_ipa))
    out = {"text": text, "lang": lang, "ipa": t_ipa, "tokens": tokens, "source": "chimera",
           "phones": [{"p": t, "desc": describe(t)} for t in tokens]}
    if chimera.available():
        try:
            out["render"] = chimera.render(g2p.strip_marks(t_ipa).replace(" ", " / "), "male", rate)
        except Exception as ex:
            out["render_error"] = str(ex)
    return out


def _analyse(y: np.ndarray, lang: str, tokens: list[str] | None):
    from .inversion import inverter
    from .recognize import model_for

    m = model_for(lang)
    t0 = time.time()
    lp = m.logprobs(y)
    detected = m.greedy(lp)
    aligned = m.align(lp, tokens) if tokens else []
    ema = inverter()(y)
    frames = mapping.ema_to_artic(ema)
    frames = mapping.overlay_phones(frames, aligned if aligned else [{"heard": d["p"], "start": d["start"], "end": d["end"]} for d in detected])
    return {"detected": detected, "aligned": aligned, "artic": {"rate": 100, "frames": frames}, "ema": ema.round(4).tolist(), "ms": int(1000 * (time.time() - t0))}


@app.post("/api/explore")
async def explore(audio: UploadFile = File(...), lang: str = Form("en-us")):
    """Free speech -> detected phones + estimated articulation over time."""
    _need_ready()
    y, off = decode_audio(await audio.read(), True)
    r = _analyse(y, lang, None)
    r["offset"] = off
    r["audio"] = save_wav(y, f"u_{uuid.uuid4().hex[:12]}.wav")
    r["duration"] = len(y) / 16000
    r["ipa"] = " ".join(d["p"] for d in r["detected"])
    return r


@app.post("/api/reference")
async def reference(audio: UploadFile = File(...), lang: str = Form("en-us")):
    """A native recording becomes the target: its phones + its estimated articulation."""
    _need_ready()
    y = decode_audio(await audio.read())
    r = _analyse(y, lang, None)
    tokens = [d["p"] for d in r["detected"]]
    r.update({"audio": save_wav(y, f"r_{uuid.uuid4().hex[:12]}.wav"), "duration": len(y) / 16000, "tokens": tokens,
              "ipa": "".join(tokens), "source": "reference", "phones": [{"p": t, "desc": describe(t)} for t in tokens]})
    return r


@app.post("/api/attempt")
async def attempt(audio: UploadFile = File(...), lang: str = Form("en-us"), tokens: str = Form(...)):
    """The learner's try against the target phones: per-phone score, what was heard, what to change."""
    _need_ready()
    toks = [t for t in tokens.split(" ") if t]
    y, off = decode_audio(await audio.read(), True)
    return _attempt(y, off, lang, toks)


def _attempt(y: np.ndarray, off: float, lang: str, toks: list[str]) -> dict:
    r = _analyse(y, lang, toks)
    r["offset"] = off
    issues = []
    from .phones import canon, same

    for i, a in enumerate(r["aligned"]):
        # the Hindi phone model has no English-style alveolar t/d; it files them under the nearest
        # stops it knows (cʰ, c, ɟ). Next to a dental or retroflex target, report the alveolar stop.
        if lang.startswith("hi") and a["target"] in HI_CORONAL and a["heard"] in HI_ALVEOLAR:
            a["heard"] = HI_ALVEOLAR[a["heard"]]
        ok = same(a["heard"], a["target"], strict_set=set(toks)) or (a["heard"] is None and a["p_target"] >= 0.5) \
            or (a["heard"] in TOLERATE.get(a["target"], ()) and (a["p_target"] >= 0.02 or a["target"] in ("h", "ɦ")))
        a["status"] = "good" if ok else ("close" if a["p_target"] >= 0.35 else "off")
        a["index"] = i
        a["target_desc"] = describe(canon(a["target"]))
        a["heard_desc"] = describe(canon(a["heard"])) if a["heard"] else "nothing clear"
        if not ok:
            adv = advise(canon(a["target"]), canon(a["heard"]) if a["heard"] else None) if a["heard"] else None
            if adv is None:
                a["advice"] = {"en": f"/{a['target']}/ was missing or too quiet. Say it clearly: {describe(canon(a['target']))}.",
                               "hi": f"/{a['target']}/ साफ़ नहीं सुनाई दिया। इसे साफ़ बोलें।", "focus": "tip"}
            else:
                a["advice"] = {"en": adv.en, "hi": adv.hi, "focus": adv.focus}
            issues.append(a)
    # consonant problems first (they are what the heads show best), then by weakness
    issues.sort(key=lambda a: (canon(a["target"]) not in _C, a["p_target"]))
    scored = [1.0 if a["status"] == "good" else 0.5 * a["p_target"] for a in r["aligned"]]
    r["score"] = int(round(100 * float(np.mean(scored)))) if scored else 0
    r["issues"] = issues
    r["audio"] = save_wav(y, f"a_{uuid.uuid4().hex[:12]}.wav")
    r["duration"] = len(y) / 16000
    return r


_whisper = None
_wlock = threading.Lock()


def whisper():
    """faster-whisper, loaded once (thread-safe to call; transcription itself is serialised)."""
    global _whisper
    with _wlock:
        if _whisper is None:
            from faster_whisper import WhisperModel

            _whisper = WhisperModel(WHISPER_MODEL, device="cuda" if DEVICE == "cuda" else "cpu", compute_type="float16" if DEVICE == "cuda" else "int8")
        return _whisper


@app.post("/api/transcribe")
async def transcribe(audio: UploadFile = File(...), lang: str = Form("")):
    """Spoken request -> text (to pick the word to practise by voice)."""
    y = decode_audio(await audio.read())
    segs, info = whisper().transcribe(y, language=(lang.split("-")[0] or None), beam_size=1, vad_filter=False)
    text = " ".join(s.text for s in segs).strip()
    return {"text": text, "lang": info.language}


# ---------------------------------------------------------------- speak: your take -> how it should sound
VOICES = {"hi": "hi-IN-SwaraNeural", "ta": "ta-IN-PallaviNeural", "te": "te-IN-ShrutiNeural", "bn": "bn-IN-TanishaaNeural",
          "mr": "mr-IN-AarohiNeural", "fr": "fr-FR-DeniseNeural", "en": "en-US-AriaNeural"}


def _tts(text: str, lang: str) -> str | None:
    """A natural voice saying `text` (edge-tts, no key). Returns the cached mp3 name, or None when offline."""
    name = "s_" + hashlib.sha1(f"{lang}|{text}".encode()).hexdigest()[:16] + ".mp3"
    path = os.path.join(CACHE_DIR, name)
    if os.path.exists(path) and os.path.getsize(path) > 1000:
        return name
    try:
        import asyncio

        import edge_tts

        voice = VOICES.get(lang.split("-")[0], VOICES["en"])

        async def go():
            await edge_tts.Communicate(text, voice, rate="-10%").save(path)

        asyncio.run(go())
        return name if os.path.getsize(path) > 1000 else None
    except Exception:
        return None


def _model_target(text: str, lang: str) -> dict:
    """The target for `text`: its sounds, and a natural voice saying it with each sound timed (forced
    alignment of the target sounds on that voice). Falls back to the vocal-tract render offline."""
    from .recognize import model_for

    t_ipa = g2p.to_ipa(text, lang)
    m = model_for(lang)
    tokens = m.tokenize(g2p.strip_marks(t_ipa))
    out = {"text": text, "lang": lang, "ipa": t_ipa, "tokens": tokens, "phones": [{"p": t, "desc": describe(t)} for t in tokens]}
    name = _tts(text, lang)
    if name:
        y = decode_audio(open(os.path.join(CACHE_DIR, name), "rb").read())
        lead = 0.0
        # decode_audio trims silence; find how much it cut from the start so marks match the mp3
        full = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", os.path.join(CACHE_DIR, name), "-ac", "1", "-ar", "16000", "-f", "f32le", "pipe:1"], capture_output=True).stdout
        z = np.frombuffer(full, dtype=np.float32)
        if len(z) > len(y):
            e = np.abs(z)
            idx = np.where(e > 0.02 * e.max())[0]
            lead = max(0.0, idx[0] / 16000 - 0.06) if len(idx) else 0.0
        lp = m.logprobs(y)
        al = m.align(lp, tokens)
        out.update({"source": "voice", "audio": f"/api/media/{name}",
                    "marks": [{"p": a["target"], "start": round(a["start"] + lead, 3), "end": round(a["end"] + lead, 3)} for a in al],
                    "duration": len(z) / 16000})
    elif chimera.available():
        out["source"] = "chimera"
        out["render"] = chimera.render(g2p.strip_marks(t_ipa).replace(" ", " / "), "male", 1.0)
    return out


@app.post("/api/voice_target")
def voice_target(text: str = Form(...), lang: str = Form("en-us")):
    """A typed phrase -> how it should sound (natural voice) and be made (sounds, timed)."""
    _need_ready()
    text = text.strip()[:120]
    if not text:
        raise HTTPException(400, "text required")
    return _model_target(text, lang)


@app.post("/api/speak")
async def speak(audio: UploadFile = File(...), lang: str = Form("en-us"), text: str = Form("")):
    """Say anything: what you said (transcript), how it should sound and be made, and your take scored
    against it sound by sound."""
    _need_ready()
    data = await audio.read()
    y, off = decode_audio(data, True)
    text = text.strip()
    if not text:
        segs, _ = whisper().transcribe(y, language=(lang.split("-")[0] or None), beam_size=5, vad_filter=False, condition_on_previous_text=False)
        text = " ".join(s.text for s in segs).strip()
    text = text.strip(" .,!?।\"'“”")[:120]
    if not text:
        raise HTTPException(422, "I did not catch any words. Try again, a little louder.")
    tgt = _model_target(text, lang)
    you = _attempt(y, off, lang, tgt["tokens"])
    return {"target": tgt, "you": you}
