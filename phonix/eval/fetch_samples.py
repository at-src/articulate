"""Fetch real native-speaker word recordings from Wikimedia Commons (Lingua Libre), per-word search."""
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

OUT = sys.argv[1]
os.makedirs(OUT, exist_ok=True)
API = "https://commons.wikimedia.org/w/api.php"
UA = {"User-Agent": "articulate-spike/0.1 (pronunciation research test)"}

HINDI = {
    "ताल": "t_dental", "टाल": "t_retro", "तान": "t_dental", "थान": "th_dental",
    "टमाटर": "t_retro", "टोपी": "t_retro", "तोता": "t_dental", "ठंडा": "th_retro",
    "थाली": "th_dental", "तीन": "t_dental", "टीका": "t_retro", "तेल": "t_dental",
    "डाल": "d_retro", "दाल": "d_dental", "खाना": "kh_asp", "काना": "k_plain", "टूटा": "t_retro",
    "ताला": "t_dental", "पत्ता": "t_dental", "पेट": "t_retro",
}
ENGLISH = {w: "en" for w in ["think", "tink", "thing", "ting", "vest", "west", "very", "wary", "three", "tree", "thank", "tank", "thin", "tin"]}


def http(url):
    for attempt in range(8):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code != 429:
                raise
            time.sleep(4 * (attempt + 1))
    raise RuntimeError("rate limited: " + url)


def search(code, word):
    q = API + "?" + urllib.parse.urlencode({"action": "query", "list": "search", "srnamespace": 6, "srlimit": 20, "format": "json", "srsearch": f'"{code}" {word}'})
    d = json.loads(http(q))
    return [s["title"] for s in d["query"]["search"] if s["title"].rsplit(".", 1)[0].endswith("-" + word) and code in s["title"]]


manifest = []
JOBS = [("LL-Q1568", "hi", HINDI), ("LL-Q1860", "en", ENGLISH)]
if len(sys.argv) > 2:
    JOBS = [j for j in JOBS if j[1] == sys.argv[2]]
for code, lang, words in JOBS:
    for w, tag in words.items():
        titles = search(code, w)[:2]
        for i, t in enumerate(titles):
            ext = t.rsplit(".", 1)[1]
            name = f"{lang}_{tag}_{w}_{i}.{ext}"
            path = os.path.join(OUT, name)
            if not os.path.exists(path):
                data = http("https://commons.wikimedia.org/wiki/Special:FilePath/" + urllib.parse.quote(t.replace("File:", "")))
                with open(path, "wb") as f:
                    f.write(data)
                time.sleep(1)
            manifest.append({"file": name, "word": w, "tag": tag, "title": t})
            print("got", name, flush=True)
        if not titles:
            print("none", w, flush=True)
        time.sleep(0.5)

with open(os.path.join(OUT, "manifest.json"), "w", encoding="utf-8") as f:
    json.dump(manifest, f, ensure_ascii=False, indent=1)
print("TOTAL", len(manifest))

