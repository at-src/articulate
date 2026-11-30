import os

import torch

DEVICE = os.environ.get("PHONIX_DEVICE") or ("cuda" if torch.cuda.is_available() else "cpu")
MODEL_EN = os.environ.get("PHONIX_MODEL_EN", "facebook/wav2vec2-lv-60-espeak-cv-ft")
MODEL_HI = os.environ.get("PHONIX_MODEL_HI", "xnpx/wav2vec2-large-xlsr-ipa-phonemes")
HUBERT = os.environ.get("PHONIX_HUBERT", "facebook/hubert-large-ll60k")
EMA_DIR = os.environ.get("PHONIX_EMA_DIR", "/models/ema_hprc")
EMA_GDRIVE = "https://drive.google.com/drive/folders/1O-1kX_ngHf1T8EN7HXWABCaEIJLNqxUI"
CHIMERA_BIN = os.environ.get("CHIMERA_BIN", "/usr/local/bin/chimera")
CHIMERA_CWD = os.environ.get("CHIMERA_CWD", "/opt/chimera")
CACHE_DIR = os.environ.get("PHONIX_CACHE", "/data/cache")
WHISPER_MODEL = os.environ.get("PHONIX_WHISPER", "small")
CALIB_PATH = os.environ.get("PHONIX_CALIB", os.path.join(os.path.dirname(__file__), "ema_to_artic.json"))
OPENAI_API_KEY = os.environ.get("OPENAI_API_KEY", "")
GEMINI_API_KEY = os.environ.get("GEMINI_API_KEY", "")
os.makedirs(CACHE_DIR, exist_ok=True)
