"""Map inversion EMA frames onto CHIMERA articulators, and overlay detected-phone postures."""
from __future__ import annotations

import json
import os

import numpy as np

from .config import CALIB_PATH
from . import chimera

NEUTRAL = {"jaw": 1.0, "tbX": 4.6, "tbY": 7.2, "ttX": 6.6, "ttY": 8.6, "ttCurl": 0.0, "root": 0.0, "lipAp": 1.0, "lipProt": 0.0,
           "lipWidth": 0.5, "labiodental": 0.0, "velum": 0.0, "larynx": 0.0, "epilarynx": 0.0, "ventricular": 0.0, "lateral": 0.0, "dorsum": 0.0}
CONS_KEYS = ["ttX", "ttY", "ttCurl", "tbX", "tbY", "lipAp", "lipWidth", "labiodental", "lateral", "velum"]
_cal = None


def calib():
    global _cal
    if _cal is None and os.path.exists(CALIB_PATH):
        _cal = json.load(open(CALIB_PATH))
    return _cal


def ema_to_artic(ema: np.ndarray) -> list[dict]:
    c = calib()
    out = []
    if c is None:
        return [dict(NEUTRAL) for _ in range(len(ema))]
    W = np.array(c["W"])
    Y = np.hstack([ema, np.ones((len(ema), 1))]) @ W
    lo, hi = np.array(c["y_min"]), np.array(c["y_max"])
    Y = np.clip(Y, lo, hi)
    # light temporal smoothing (3-frame)
    if len(Y) > 3:
        Y = np.vstack([Y[:1], (Y[:-2] + 2 * Y[1:-1] + Y[2:]) / 4, Y[-1:]])
    for row in Y:
        d = dict(NEUTRAL)
        d.update({k: float(v) for k, v in zip(c["keys"], row)})
        out.append(d)
    return out


def overlay_phones(frames: list[dict], phones: list[dict], rate: int = 100, key: str = "heard") -> list[dict]:
    """Blend each consonant's canonical posture into the frames around where it was heard."""
    from .phones import _C

    for ph in phones:
        p = ph.get(key)
        if p not in _C:
            continue
        pos = chimera.posture(p)
        if not pos:
            continue
        s, e = ph["start"] - 0.03, ph["end"] + 0.04
        i0, i1 = max(0, int(s * rate)), min(len(frames), int(np.ceil(e * rate)) + 1)
        n = i1 - i0
        if n <= 0:
            continue
        win = np.hanning(n + 2)[1:-1]
        for j, w in zip(range(i0, i1), win):
            f = frames[j]
            for k in CONS_KEYS:
                if k in pos:
                    f[k] = (1 - w) * f[k] + w * pos[k]
    return frames
