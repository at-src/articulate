"""Acoustic-to-articulatory inversion: HuBERT-large features -> BiGRU -> EMA (Wu et al., ICASSP 2023,
speaker-independent HPRC model, github.com/articulatory/articulatory). Output at 100 Hz:
lower incisor (jaw), upper lip, lower lip, tongue tip, tongue body, tongue dorsum, x/y each.
"""
from __future__ import annotations

import os
import subprocess
import threading

import numpy as np
import torch
import torch.nn as nn

from .config import DEVICE, EMA_DIR, EMA_GDRIVE, HUBERT

EMA_KEYS = ["LI_x", "LI_y", "UL_x", "UL_y", "LL_x", "LL_y", "TT_x", "TT_y", "TB_x", "TB_y", "TD_x", "TD_y"]
RATE = 100


class BiGRU(nn.Module):
    def __init__(self, in_channels=1024, hidden_size=256, dropout=0.3, out_channels=53, **_):
        super().__init__()
        self.gru1 = nn.GRU(in_channels, hidden_size, 1, batch_first=True, bidirectional=True)
        self.dropout1 = nn.Dropout(dropout)
        self.gru2 = nn.GRU(hidden_size * 2, hidden_size, 1, batch_first=True, bidirectional=True)
        self.dropout2 = nn.Dropout(dropout)
        self.fc1 = nn.Sequential(nn.Linear(hidden_size * 2, 128), nn.Dropout(p=dropout))
        self.bn = nn.BatchNorm1d(128)
        self.fc2 = nn.Linear(128, out_channels)

    def forward(self, x):  # x: (N, T, C)
        o, _ = self.gru1(x)
        o, _ = self.gru2(self.dropout1(o))
        o = self.fc1(self.dropout2(o)).transpose(1, 2)
        o = self.bn(o).transpose(1, 2)
        return self.fc2(o)  # (N, T, out)


class Inverter:
    def __init__(self):
        import yaml
        from transformers import HubertModel

        ckpt = os.path.join(EMA_DIR, "best_mel_ckpt.pkl")
        if not os.path.exists(ckpt):
            os.makedirs(EMA_DIR, exist_ok=True)
            subprocess.run(["gdown", "--folder", EMA_GDRIVE, "-O", EMA_DIR], check=True)
        with open(os.path.join(EMA_DIR, "config.yml")) as f:
            cfg = yaml.load(f, Loader=yaml.Loader)
        self.net = BiGRU(**cfg["generator_params"])
        sd = torch.load(ckpt, map_location="cpu", weights_only=False)["model"]["generator"]
        self.net.load_state_dict(sd)
        self.net = self.net.to(DEVICE).eval()
        self.hubert = HubertModel.from_pretrained(HUBERT).to(DEVICE).eval()
        self.lock = threading.Lock()

    @torch.no_grad()
    def __call__(self, wav16: np.ndarray) -> np.ndarray:
        x = torch.from_numpy(wav16).float().to(DEVICE)
        x = (x - x.mean()) / (x.std() + 1e-7)
        with self.lock:
            h = self.hubert(x.unsqueeze(0), output_hidden_states=True).hidden_states[-1][0]
            h = torch.nn.functional.interpolate(h.unsqueeze(0).transpose(1, 2), size=len(h) * 2, mode="linear", align_corners=False).transpose(1, 2)
            y = self.net(h)[0].cpu().numpy()
        return y[:, :12]


_inv: Inverter | None = None
_lock = threading.Lock()


def inverter() -> Inverter:
    global _inv
    with _lock:
        if _inv is None:
            _inv = Inverter()
        return _inv
