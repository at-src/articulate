"""IPA phone features and articulatory feedback text (English + Hindi).

Every phone the models can output gets a small feature record. Feedback for a (target, heard)
pair is built from the feature difference, so it works for any pair, not only a fixed list.
"""
from __future__ import annotations

from dataclasses import dataclass

# place, manner, voiced, aspirated  (consonants)
_C: dict[str, tuple[str, str, bool, bool]] = {
    "p": ("bilabial", "stop", False, False), "pʰ": ("bilabial", "stop", False, True),
    "b": ("bilabial", "stop", True, False), "bʰ": ("bilabial", "stop", True, True),
    "m": ("bilabial", "nasal", True, False),
    "f": ("labiodental", "fricative", False, False), "v": ("labiodental", "fricative", True, False),
    "ʋ": ("labiodental", "approximant", True, False), "w": ("labial-velar", "approximant", True, False),
    "θ": ("dental", "fricative", False, False), "ð": ("dental", "fricative", True, False),
    "t̪": ("dental", "stop", False, False), "t̪ʰ": ("dental", "stop", False, True),
    "d̪": ("dental", "stop", True, False), "d̪ʰ": ("dental", "stop", True, True),
    "t": ("alveolar", "stop", False, False), "tʰ": ("alveolar", "stop", False, True), "th": ("alveolar", "stop", False, True),
    "d": ("alveolar", "stop", True, False), "n": ("alveolar", "nasal", True, False),
    "s": ("alveolar", "fricative", False, False), "z": ("alveolar", "fricative", True, False),
    "l": ("alveolar", "lateral", True, False), "ɾ": ("alveolar", "tap", True, False), "r": ("alveolar", "trill", True, False),
    "ɹ": ("postalveolar", "approximant", True, False),
    "ʃ": ("postalveolar", "fricative", False, False), "ʒ": ("postalveolar", "fricative", True, False),
    "tʃ": ("postalveolar", "affricate", False, False), "dʒ": ("postalveolar", "affricate", True, False),
    "ʈ": ("retroflex", "stop", False, False), "ʈʰ": ("retroflex", "stop", False, True),
    "ɖ": ("retroflex", "stop", True, False), "ɖʰ": ("retroflex", "stop", True, True),
    "ɳ": ("retroflex", "nasal", True, False), "ʂ": ("retroflex", "fricative", False, False),
    "ɽ": ("retroflex", "tap", True, False), "ɻ": ("retroflex", "approximant", True, False), "ɭ": ("retroflex", "lateral", True, False),
    "c": ("palatal", "stop", False, False), "cʰ": ("palatal", "stop", False, True), "ɟ": ("palatal", "stop", True, False),
    "j": ("palatal", "approximant", True, False), "ɲ": ("palatal", "nasal", True, False), "ɕ": ("palatal", "fricative", False, False),
    "k": ("velar", "stop", False, False), "kʰ": ("velar", "stop", False, True), "kh": ("velar", "stop", False, True),
    "g": ("velar", "stop", True, False), "ɡ": ("velar", "stop", True, False), "gʰ": ("velar", "stop", True, True), "ɡʰ": ("velar", "stop", True, True),
    "ŋ": ("velar", "nasal", True, False), "x": ("velar", "fricative", False, False),
    "h": ("glottal", "fricative", False, False), "ɦ": ("glottal", "fricative", True, False),
}

# height (0 close .. 3 open), backness (0 front .. 2 back), rounded
_V: dict[str, tuple[int, int, bool]] = {
    "i": (0, 0, False), "iː": (0, 0, False), "ɪ": (0.5, 0.3, False), "e": (1, 0, False), "eː": (1, 0, False),
    "ɛ": (2, 0, False), "æ": (2.6, 0, False), "a": (3, 0.6, False), "aː": (3, 0.8, False), "ɑ": (3, 2, False), "ɑː": (3, 2, False),
    "ə": (1.6, 1, False), "ʌ": (2.2, 1.4, False), "ɜ": (2, 1, False), "ɜː": (2, 1, False), "ɚ": (1.6, 1, False), "ɐ": (2.4, 1, False),
    "u": (0, 2, True), "uː": (0, 2, True), "ʊ": (0.5, 1.7, True), "o": (1, 2, True), "oː": (1, 2, True), "ɔ": (2, 2, True), "ɔː": (2, 2, True),
}

PLACE_EN = {
    "bilabial": "both lips together",
    "labiodental": "lower lip lightly touching the upper front teeth",
    "labial-velar": "lips rounded, not touching the teeth",
    "dental": "tongue tip at (or just between) the upper front teeth",
    "alveolar": "tongue tip on the gum ridge just behind the upper teeth",
    "postalveolar": "tongue tip a little behind the gum ridge",
    "retroflex": "tongue tip curled back to touch the roof of the mouth",
    "palatal": "middle of the tongue against the hard palate",
    "velar": "back of the tongue against the soft palate",
    "glottal": "in the throat, tongue relaxed",
}
PLACE_HI = {
    "bilabial": "दोनों होंठ आपस में मिलाकर",
    "labiodental": "नीचे का होंठ ऊपर के दाँतों से हल्का छूते हुए",
    "labial-velar": "होंठ गोल करके, दाँतों को छुए बिना",
    "dental": "जीभ की नोक ऊपर के दाँतों पर (या दाँतों के बीच)",
    "alveolar": "जीभ की नोक दाँतों के ठीक पीछे मसूड़े पर",
    "postalveolar": "जीभ की नोक मसूड़े से थोड़ा पीछे",
    "retroflex": "जीभ की नोक पीछे मोड़कर तालु को छूते हुए",
    "palatal": "जीभ का बीच वाला हिस्सा तालु पर",
    "velar": "जीभ का पिछला हिस्सा कोमल तालु पर",
    "glottal": "गले से, जीभ ढीली",
}
MANNER_EN = {
    "stop": "close completely, then release in one burst",
    "fricative": "leave a narrow gap and let the air hiss through continuously, do not stop it",
    "affricate": "close, then release slowly into a hiss",
    "nasal": "close the mouth there and let the sound come out through the nose",
    "approximant": "come close but do not touch, keep the sound flowing",
    "lateral": "touch in the middle and let air flow around the sides",
    "tap": "flick the tongue once, quickly",
    "trill": "let the tongue tip vibrate",
}
MANNER_HI = {
    "stop": "पूरा बंद करें, फिर एक झटके में छोड़ें",
    "fricative": "थोड़ी सी जगह छोड़ें और हवा लगातार निकलने दें, रोकें नहीं",
    "affricate": "बंद करें, फिर धीरे से छोड़ते हुए सी जैसी आवाज़ निकालें",
    "nasal": "मुँह वहाँ बंद रखें और आवाज़ नाक से निकलने दें",
    "approximant": "पास लाएँ पर छुएँ नहीं, आवाज़ बहती रहे",
    "lateral": "बीच में छुएँ और हवा किनारों से निकलने दें",
    "tap": "जीभ को एक बार तेज़ी से झटकें",
    "trill": "जीभ की नोक को काँपने दें",
}


@dataclass
class Advice:
    en: str
    hi: str
    focus: str  # which articulator to highlight: tip | body | lips | jaw | breath | voice


def describe(p: str) -> str:
    if p in _C:
        pl, mn, vo, asp = _C[p]
        return f"{'voiced' if vo else 'voiceless'} {pl} {mn}{' (aspirated)' if asp else ''}"
    if p in _V:
        h, b, r = _V[p]
        hh = ["close", "near-close", "mid", "open-mid", "open"][min(4, int(round(h * 4 / 3)))]
        bb = ["front", "central", "back"][int(round(b))]
        return f"{hh} {bb} {'rounded ' if r else ''}vowel"
    return "sound"


def advise(target: str, heard: str | None) -> Advice:
    """Physical instruction to turn `heard` into `target`."""
    if heard is None or heard == target:
        return Advice(f"Good: /{target}/ came through.", f"बढ़िया: /{target}/ सही निकला।", "none")
    tc, hc = _C.get(target), _C.get(heard)
    if tc and hc:
        tp, tm, tv, ta = tc
        hp, hm, hv, ha = hc
        en, hi, focus = [], [], "tip"
        if tp != hp:
            en.append(f"Place: you used the {hp} position. Put the {PLACE_EN[tp]}.")
            hi.append(f"जगह: आपने {PLACE_HI[hp]} रखा। इसके बजाय {PLACE_HI[tp]} रखें।")
            focus = "lips" if tp in ("bilabial", "labiodental", "labial-velar") or hp in ("bilabial", "labiodental", "labial-velar") else ("body" if tp in ("velar", "palatal") else "tip")
        if tm != hm:
            en.append(f"Airflow: yours was a {hm}. For /{target}/, {MANNER_EN[tm]}.")
            hi.append(f"हवा: /{target}/ के लिए {MANNER_HI[tm]}।")
        if ta != ha:
            if ta:
                en.append("Breath: add a puff of air after the release (hold a hand in front of your mouth, you should feel it).")
                hi.append("साँस: छोड़ते समय हवा का झोंका दें (मुँह के सामने हाथ रखें, हवा महसूस होनी चाहिए)।")
            else:
                en.append("Breath: no puff of air after the release, keep it crisp.")
                hi.append("साँस: छोड़ते समय हवा का झोंका न दें।")
            if tp == hp and tm == hm:
                focus = "breath"
        if tv != hv:
            en.append("Voice: " + ("let the vocal cords buzz through it." if tv else "keep the vocal cords still (whisper it)."))
            hi.append("आवाज़: " + ("गले में कंपन होने दें।" if tv else "गले में कंपन न हो।"))
            if tp == hp and tm == hm and ta == ha:
                focus = "voice"
        return Advice(" ".join(en) or f"Aim for /{target}/.", " ".join(hi) or f"/{target}/ की कोशिश करें।", focus)
    tv_, hv_ = _V.get(target), _V.get(heard)
    if tv_ and hv_:
        en, hi = [], []
        dh = tv_[0] - hv_[0]
        db = tv_[1] - hv_[1]
        if abs(dh) >= 0.5:
            en.append("Open your jaw more." if dh > 0 else "Raise your tongue, close the jaw a little.")
            hi.append("मुँह थोड़ा और खोलें।" if dh > 0 else "जीभ ऊपर उठाएँ, मुँह थोड़ा कम खोलें।")
        if abs(db) >= 0.5:
            en.append("Pull the tongue further back." if db > 0 else "Push the tongue further forward.")
            hi.append("जीभ को थोड़ा पीछे खींचें।" if db > 0 else "जीभ को थोड़ा आगे लाएँ।")
        if tv_[2] != hv_[2]:
            en.append("Round your lips." if tv_[2] else "Spread your lips, do not round them.")
            hi.append("होंठ गोल करें।" if tv_[2] else "होंठ फैलाएँ, गोल न करें।")
        return Advice(" ".join(en) or f"Aim for the vowel /{target}/.", " ".join(hi) or f"स्वर /{target}/ की कोशिश करें।", "jaw" if abs(dh) >= abs(db) else "body")
    return Advice(f"Aim for /{target}/ ({describe(target)}); you produced /{heard}/ ({describe(heard)}).",
                  f"/{target}/ बोलने की कोशिश करें; आपकी आवाज़ /{heard}/ जैसी थी।", "tip")


_EQUIV = {"th": "tʰ", "kh": "kʰ", "ph": "pʰ", "ɡ": "g", "ɡʰ": "gʰ", "aː": "ɑː", "a": "ɑː", "ɐ": "ə", "ʌ": "ə", "r": "ɾ", "ɛː": "eː", "e": "eː",
          "ʊ": "u", "uː": "u", "iː": "i", "ɪ": "i", "o": "oː", "ɔ": "oː", "ɔː": "oː", "ɑ": "ɑː", "ɜː": "ɜ", "ɚ": "ə", "ʋ": "v"}
STRICT = {"æ", "ʌ", "ə", "ʋ", "v", "w"}  # contrasts we teach: keep distinct


def canon(p: str | None, strict: bool = False) -> str | None:
    if p is None:
        return None
    if strict and p in STRICT:
        return p
    return _EQUIV.get(p, p)


def same(a: str | None, b: str | None, strict_set: set[str] | None = None) -> bool:
    if a is None or b is None:
        return False
    if a == b:
        return True
    # a contrast the learner is practising is never collapsed (v vs w, æ vs ə, t̪ vs ʈ ...)
    if strict_set and (a in strict_set or b in strict_set) and (a in STRICT or b in STRICT):
        return False
    return canon(a) == canon(b)


def similarity(a: str, b: str) -> float:
    if same(a, b):
        return 1.0
    a, b = canon(a), canon(b)
    ca, cb = _C.get(a), _C.get(b)
    if ca and cb:
        return 0.35 * (ca[0] == cb[0]) + 0.3 * (ca[1] == cb[1]) + 0.2 * (ca[2] == cb[2]) + 0.15 * (ca[3] == cb[3])
    va, vb = _V.get(a), _V.get(b)
    if va and vb:
        return max(0.0, 1 - (abs(va[0] - vb[0]) / 3 + abs(va[1] - vb[1]) / 2 + 0.3 * (va[2] != vb[2])) / 1.6)
    if (a in ("w", "ʋ") and b in ("u", "uː", "ʊ")) or (a == "j" and b in ("i", "iː")) or (b in ("w", "ʋ") and a in ("u", "ʊ")) or (b == "j" and a in ("i", "iː")):
        return 0.4
    return 0.05
