"""Run L2-ARCTIC Hindi-L1 sentences (and the same sentences by a US voice) through /api/attempt."""
import collections
import json
import os
import subprocess

OUT = os.path.expanduser("~/samples/l2")
API = "http://127.0.0.1:8000/api"
meta = json.load(open(os.path.join(OUT, "meta.json")))


def post(path, fields, files):
    args = ["curl", "-s"]
    for k, v in fields.items():
        args += ["-F", f"{k}={v}"]
    for k, v in files.items():
        args += ["-F", f"{k}=@{v}"]
    return json.loads(subprocess.run(args + [f"{API}/{path}"], capture_output=True, text=True).stdout)


# native US renditions of the same 8 sentences
texts = sorted({m["text"] for m in meta})
for i, t in enumerate(texts):
    p = os.path.join(OUT, f"US_{i}.mp3")
    if not os.path.exists(p):
        subprocess.run([os.path.expanduser("~/venv/bin/edge-tts"), "--voice", "en-US-GuyNeural", "--text", t, "--write-media", p], capture_output=True)
    meta.append({"file": p, "speaker": "US", "text": t})

stats = {g: collections.defaultdict(collections.Counter) for g in ("hindi-L1", "US")}
scores = collections.defaultdict(list)
for m in meta:
    g = "US" if m["speaker"] == "US" else "hindi-L1"
    t = post("target", {"text": m["text"], "lang": "en-us"}, {})
    r = post("attempt", {"lang": "en-us", "tokens": " ".join(t["tokens"])}, {"audio": m["file"]})
    scores[g].append(r["score"])
    for a in r["aligned"]:
        if a["target"] in ("θ", "ð", "v", "w", "ɹ", "æ"):
            stats[g][a["target"]]["flag:" + str(a["heard"]) if a["status"] != "good" else "ok"] += 1
    fl = [f"{a['target']}<-{a['heard']}" for a in r["aligned"] if a["status"] != "good" and a["target"] in ("θ", "ð", "v", "w")]
    print(f"{m['speaker']:5s} {r['score']:3d}  {m['text'][:55]:55s} {' '.join(fl)}")

for g in stats:
    print(f"\n== {g}: mean score {sum(scores[g]) / max(1, len(scores[g])):.0f}")
    for k, c in stats[g].items():
        n = sum(c.values())
        print(f"  /{k}/ n={n} flagged={n - c['ok']} ({100 * (n - c['ok']) / n:.0f}%)  " + ", ".join(f"{h}:{v}" for h, v in c.most_common(5) if h != "ok"))
