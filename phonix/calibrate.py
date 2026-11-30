"""Self-calibration: learn a linear map from inversion EMA to CHIMERA articulator parameters.

CHIMERA renders random utterances from known postures (artic at 100 Hz); the inversion model
estimates EMA from that audio (also 100 Hz); ridge regression maps EMA -> artic. Writes
app/ema_to_artic.json and prints held-out R^2 per articulator.

python calibrate.py <chimera_bin> <n_utts>
"""
import json
import os
import random
import subprocess
import sys
import tempfile

import librosa
import numpy as np

sys.path.insert(0, os.path.dirname(__file__))
from app.inversion import inverter  # noqa: E402

BIN = sys.argv[1]
N = int(sys.argv[2]) if len(sys.argv) > 2 else 200
OUT_KEYS = ["jaw", "tbX", "tbY", "ttX", "ttY", "ttCurl", "lipAp", "lipProt", "lipWidth", "labiodental"]
C = ["p", "b", "t", "d", "k", "g", "m", "n", "ŋ", "f", "v", "θ", "ð", "s", "z", "ʃ", "h", "l", "ɹ", "w", "j", "ʈ", "ɖ", "ɳ", "ɻ", "ɭ", "tʰ", "ʈʰ"]
V = ["i", "ɪ", "e", "ɛ", "æ", "a", "ɑ", "ʌ", "ə", "ɔ", "o", "ʊ", "u"]
random.seed(7)

X, Y = [], []
inv = inverter()
with tempfile.TemporaryDirectory() as d:
    for n in range(N):
        syl = "".join(random.choice(C) + random.choice(V) for _ in range(random.randint(2, 4)))
        ipa = random.choice(V) + syl
        base = os.path.join(d, f"u{n}")
        r = subprocess.run([BIN, "render", "speech", base, ipa, random.choice(["male", "female"]), "--artic", base + ".json"], capture_output=True, text=True)
        if r.returncode != 0 or not os.path.exists(base + ".wav"):
            continue
        art = json.load(open(base + ".json"))
        keys = art["keys"]
        A = np.array(art["frames"], dtype=np.float32)[:, [keys.index(k) for k in OUT_KEYS]]
        y, _ = librosa.load(base + ".wav", sr=16000)
        E = inv(y.astype(np.float32))
        L = min(len(A), len(E))
        # keep frames with some sound (skip leading/trailing silence)
        rms = librosa.feature.rms(y=y, frame_length=320, hop_length=160)[0]
        L = min(L, len(rms))
        keep = rms[:L] > 0.01
        X.append(E[:L][keep])
        Y.append(A[:L][keep])
        if n % 25 == 0:
            print(n, ipa, L, int(keep.sum()), flush=True)

X = np.concatenate(X)
Y = np.concatenate(Y)
print("frames", X.shape, Y.shape)
idx = np.random.RandomState(0).permutation(len(X))
cut = int(0.8 * len(X))
tr, te = idx[:cut], idx[cut:]
Xb = np.hstack([X, np.ones((len(X), 1))])
lam = 1.0
W = np.linalg.solve(Xb[tr].T @ Xb[tr] + lam * np.eye(Xb.shape[1]), Xb[tr].T @ Y[tr])
P = Xb[te] @ W
r2 = 1 - ((P - Y[te]) ** 2).sum(0) / ((Y[te] - Y[te].mean(0)) ** 2).sum(0)
for k, v in zip(OUT_KEYS, r2):
    print(f"R2 {k:12s} {v:6.3f}")
W = np.linalg.solve(Xb.T @ Xb + lam * np.eye(Xb.shape[1]), Xb.T @ Y)
out = {"keys": OUT_KEYS, "W": W.tolist(), "r2": dict(zip(OUT_KEYS, map(float, r2))),
       "y_min": Y.min(0).tolist(), "y_max": Y.max(0).tolist(), "y_mean": Y.mean(0).tolist(),
       "x_mean": X.mean(0).tolist(), "x_std": X.std(0).tolist(), "frames": int(len(X))}
json.dump(out, open(os.path.join(os.path.dirname(__file__), "app", "ema_to_artic.json"), "w"), indent=1)
print("saved")
