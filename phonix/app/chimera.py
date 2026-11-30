"""CHIMERA (physical vocal-tract synth) CLI: render target speech + canonical phone postures."""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import threading

from .config import CACHE_DIR, CHIMERA_BIN

# model-token -> CHIMERA IPA
TO_CHIMERA = {"th": "tʰ", "kh": "kʰ", "ph": "pʰ", "t̪": "t", "d̪": "d", "t̪ʰ": "tʰ", "d̪ʰ": "dʰ", "g": "ɡ", "gʰ": "ɡʰ", "ɑː": "ɑː", "ɾ": "ɾ"}
ARTIC_KEYS = ["jaw", "tbX", "tbY", "ttX", "ttY", "ttCurl", "root", "lipAp", "lipProt", "lipWidth", "labiodental", "velum", "larynx", "epilarynx", "ventricular", "lateral", "dorsum"]
_lock = threading.Lock()


def available() -> bool:
    return os.path.exists(CHIMERA_BIN)


def to_chimera_ipa(ipa: str) -> str:
    s = ipa.replace("t̪", "t").replace("d̪", "d")
    return s


def render(ipa: str, body: str = "male", rate: float = 1.0) -> dict:
    """Render IPA; returns ids of wav/tele/artic in the cache plus phone marks."""
    key = hashlib.sha1(f"{ipa}|{body}|{rate}".encode()).hexdigest()[:16]
    base = os.path.join(CACHE_DIR, f"t_{key}")
    if not os.path.exists(base + ".json"):
        args = [CHIMERA_BIN, "render", "speech", base, to_chimera_ipa(ipa), body, "--artic", base + ".json", "--tele", base + ".tele"]
        if rate != 1.0:
            args += ["--rate", str(rate)]
        r = subprocess.run(args, capture_output=True, text=True, timeout=120)
        if r.returncode != 0:
            raise RuntimeError(r.stderr.strip() or "chimera render failed")
    art = json.load(open(base + ".json"))
    return {"id": f"t_{key}", "wav": f"/api/media/t_{key}.wav", "tele": f"/api/media/t_{key}.tele", "rate": art["rate"],
            "keys": art["keys"], "frames": art["frames"], "marks": art.get("marks", [])}


_postures: dict[str, dict] = {}


def posture(phone: str) -> dict | None:
    """The articulators at the middle of `phone` said between schwas (CHIMERA's canonical target)."""
    p = TO_CHIMERA.get(phone, phone)
    with _lock:
        if p in _postures:
            return _postures[p]
    try:
        r = render(f"ə{p}ə")
    except Exception:
        return None
    marks = r["marks"]
    if len(marks) < 2:
        return None
    t0 = marks[1][0]
    t1 = marks[2][0] if len(marks) > 2 else t0 + 0.08
    i = min(len(r["frames"]) - 1, int(round((t0 + 0.6 * (t1 - t0)) * r["rate"])))
    pos = dict(zip(r["keys"], r["frames"][i]))
    with _lock:
        _postures[p] = pos
    return pos
