"""Text -> IPA via espeak-ng, with fixes so Hindi dental/retroflex/aspiration are explicit."""
from __future__ import annotations

import re
import shutil
import subprocess

LANGS = {
    "en-us": "en-us", "en": "en-us", "en-gb": "en-gb", "en-in": "en-us",
    "hi": "hi", "ta": "ta", "te": "te", "bn": "bn", "mr": "mr", "kn": "kn", "ml": "ml", "gu": "gu", "pa": "pa",
    "fr": "fr", "es": "es", "de": "de", "it": "it", "ja": "ja",
}
INDIC = {"hi", "ta", "te", "bn", "mr", "kn", "ml", "gu", "pa"}


def available() -> bool:
    return shutil.which("espeak-ng") is not None


def to_ipa(text: str, lang: str) -> str:
    v = LANGS.get(lang.lower(), lang)
    out = subprocess.run(["espeak-ng", "-q", "--ipa", "-v", v, text], capture_output=True, text=True, timeout=10).stdout
    ipa = " ".join(out.split())
    if v in INDIC:
        ipa = fix_indic(ipa)
    return ipa


def fix_indic(ipa: str) -> str:
    """espeak writes Hindi dental stops as bare t/d; make them t̪/d̪ (retroflex is already ʈ/ɖ)."""
    ipa = re.sub(r"t(?![̪ʃs])", "t̪", ipa)
    ipa = re.sub(r"d(?![̪ʒz])", "d̪", ipa)
    ipa = ipa.replace("d̪ʱ", "d̪ʰ").replace("bʱ", "bʰ").replace("ɡʱ", "ɡʰ").replace("ɖʱ", "ɖʰ")
    return ipa


def strip_marks(ipa: str) -> str:
    return re.sub(r"[ˈˌ.‿|]", "", ipa)
