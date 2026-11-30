"""Phone recognition, forced alignment and per-phone scoring with wav2vec2 IPA CTC models."""
from __future__ import annotations

import threading
import unicodedata

import numpy as np
import torch
import torchaudio.functional as AF

from .config import DEVICE, MODEL_EN, MODEL_HI

FRAME_S = 0.02  # wav2vec2 CTC frame hop

# target-IPA -> model-vocab normalisation (tried in order; longest symbols first)
NORM_HI = {"aː": "ɑː", "a": "ɑː", "ʌ": "ə", "ɐ": "ə", "r": "ɾ", "ɡ": "g", "ɡʰ": "gʰ", "ɛ": "eː", "e": "eː", "o": "oː", "ɔ": "oː", "ɪ": "i", "ʊ": "u",
           "t": "t̪", "d": "d̪", "tʰ": "t̪ʰ", "dʰ": "d̪ʰ", "w": "v", "ʋ": "v", "ʃ": "ɕ", "tʃ": "c", "dʒ": "ɟ", "ɛː": "eː", "ɔː": "oː"}
NORM_EN = {"ɡ": "ɡ", "g": "ɡ", "t̪": "t", "d̪": "d", "t̪ʰ": "tʰ", "ɜː": "ɜː", "ɚ": "ɚ", "ʈ": "ʈ", "ɖ": "ɖ", "əʊ": "oʊ", "ɑːɹ": "ɑːɹ"}


class PhoneModel:
    def __init__(self, model_id: str, norm: dict[str, str]):
        from transformers import AutoModelForCTC, AutoProcessor

        self.id = model_id
        self.proc = AutoProcessor.from_pretrained(model_id)
        self.model = AutoModelForCTC.from_pretrained(model_id).to(DEVICE).eval()
        vocab = self.proc.tokenizer.get_vocab()
        self.vocab = vocab
        self.inv = {i: t for t, i in vocab.items()}
        self.blank = vocab.get("<pad>", 0)
        self.skip = {i for t, i in vocab.items() if t.startswith("<") or t in ("|", "", " ")}
        self.symbols = sorted((t for t in vocab if not t.startswith("<") and t not in ("|",)), key=len, reverse=True)
        self.norm = norm
        self.lock = threading.Lock()

    # ---- tokenisation of a target IPA string into model tokens (longest match, with normalisation)
    def tokenize(self, ipa: str) -> list[str]:
        s = unicodedata.normalize("NFD", ipa)
        s = s.replace("ˈ", "").replace("ˌ", "").replace("ː", "ː")
        out: list[str] = []
        for word in s.split():
            i = 0
            while i < len(word):
                hit = None
                for L in (4, 3, 2, 1):
                    seg = unicodedata.normalize("NFC", word[i:i + L])
                    cand = self.norm.get(seg, seg)
                    if cand in self.vocab:
                        hit = (cand, L)
                        break
                if hit:
                    out.append(hit[0])
                    i += hit[1]
                else:
                    i += 1  # unknown symbol (diacritic/marker): skip
        return out

    @torch.no_grad()
    def logprobs(self, wav16: np.ndarray) -> torch.Tensor:
        with self.lock:
            x = self.proc(wav16, sampling_rate=16000, return_tensors="pt").input_values.to(DEVICE)
            logits = self.model(x).logits[0].float()
        return torch.log_softmax(logits, dim=-1).cpu()

    def greedy(self, lp: torch.Tensor) -> list[dict]:
        ids = lp.argmax(-1).numpy()
        phones, prev, start = [], -1, 0
        for t, i in enumerate(ids):
            if i != prev:
                if prev not in (-1,) and prev != self.blank and prev not in self.skip:
                    phones.append({"p": self.inv[prev], "start": start * FRAME_S, "end": t * FRAME_S, "conf": float(lp[start:t, prev].exp().mean())})
                start = t
                prev = i
        if prev != self.blank and prev not in self.skip and prev != -1:
            phones.append({"p": self.inv[prev], "start": start * FRAME_S, "end": len(ids) * FRAME_S, "conf": float(lp[start:, prev].exp().mean())})
        return phones

    def align(self, lp: torch.Tensor, tokens: list[str]) -> list[dict]:
        """Per target phone: what the model actually heard there (decoded phones matched to the
        target by a phonetic edit alignment) and how strongly the target itself is supported
        (blank-weighted posterior over the force-aligned span)."""
        if not tokens:
            return []
        from .phones import similarity

        T = lp.shape[0]
        detected = self.greedy(lp)
        # forced alignment for timing + target support
        spans = None
        if T >= len(tokens):
            tid = torch.tensor([[self.vocab[t] for t in tokens]], dtype=torch.int32)
            try:
                ali, _ = AF.forced_align(lp.unsqueeze(0), tid, blank=self.blank)
                spans = AF.merge_tokens(ali[0], torch.zeros(T))
            except Exception:
                spans = None
        probs = lp.exp()
        pb = probs[:, self.blank]
        # edit alignment target <-> detected
        D = [d["p"] for d in detected]
        n, m = len(tokens), len(D)
        INF = 1e9
        cost = [[INF] * (m + 1) for _ in range(n + 1)]
        back = [[None] * (m + 1) for _ in range(n + 1)]
        cost[0][0] = 0
        for i in range(n + 1):
            for j in range(m + 1):
                if i < n and cost[i][j] + 1 < cost[i + 1][j]:
                    cost[i + 1][j], back[i + 1][j] = cost[i][j] + 1, (i, j, "del")
                if j < m and cost[i][j] + 1 < cost[i][j + 1]:
                    cost[i][j + 1], back[i][j + 1] = cost[i][j] + 1, (i, j, "ins")
                if i < n and j < m:
                    c = cost[i][j] + (1 - similarity(tokens[i], D[j])) * 1.6
                    if c < cost[i + 1][j + 1]:
                        cost[i + 1][j + 1], back[i + 1][j + 1] = c, (i, j, "sub")
        match: dict[int, int] = {}
        i, j = n, m
        while back[i][j] is not None:
            pi, pj, op = back[i][j]
            if op == "sub":
                match[pi] = pj
            i, j = pi, pj
        res = []
        for k, tok in enumerate(tokens):
            if spans is not None:
                s, e = spans[k].start, spans[k].end + 1
            elif k in match:
                s, e = int(detected[match[k]]["start"] / FRAME_S), int(detected[match[k]]["end"] / FRAME_S) + 1
            else:
                s, e = 0, 0
            s0, e0 = max(0, s - 1), min(T, e + 1)
            w = (1 - pb[s0:e0]).clamp(min=1e-4)
            p_t = float((probs[s0:e0, self.vocab[tok]] * w).sum() / w.sum() / (1 - pb[s0:e0]).mean().clamp(min=1e-4)) if e0 > s0 else 0.0
            p_t = min(1.0, p_t)
            if k in match:
                d = detected[match[k]]
                heard, p_h = d["p"], d["conf"]
                if spans is None:
                    s, e = int(d["start"] / FRAME_S), int(d["end"] / FRAME_S)
            else:
                heard, p_h = None, 0.0
            res.append({"target": tok, "heard": heard, "p_target": round(p_t, 3), "p_heard": round(p_h, 3),
                        "start": round(s * FRAME_S, 3), "end": round(max(e, s + 1) * FRAME_S, 3)})
        return res


_models: dict[str, PhoneModel] = {}
_mlock = threading.Lock()


def model_for(lang: str) -> PhoneModel:
    key = "hi" if lang.lower().startswith("hi") else "en"
    with _mlock:
        if key not in _models:
            _models[key] = PhoneModel(MODEL_HI, NORM_HI) if key == "hi" else PhoneModel(MODEL_EN, NORM_EN)
        return _models[key]
