"""Range-read L2-ARCTIC parquet shards from the HF Hub; save N utterances per Hindi-L1 speaker."""
import json
import os
import sys
import urllib.request

import pyarrow.parquet as pq
from huggingface_hub import HfFileSystem

OUT = os.path.expanduser("~/samples/l2")
os.makedirs(OUT, exist_ok=True)
SPK = {"RRBI", "SVBI", "TNI", "ASI"}
N = int(sys.argv[1]) if len(sys.argv) > 1 else 8
fs = HfFileSystem()
files = sorted(fs.glob("datasets/NathanRoll/l2-arctic-dataset/**/*.parquet"))
print(len(files), "shards", files[:2])
got = {s: 0 for s in SPK}
meta = []
for f in files:
    with fs.open(f, "rb", block_size=4 * 1024 * 1024) as fh:
        pf = pq.ParquetFile(fh)
        for rg in range(pf.num_row_groups):
            spk = pf.read_row_group(rg, columns=["speaker"]).column("speaker").to_pylist()
            hit = [i for i, s in enumerate(spk) if s in SPK and got[s] < N]
            if not hit:
                continue
            t = pf.read_row_group(rg, columns=["speaker", "transcript", "file_id", "audio"])
            for i in hit:
                r = {c: t.column(c)[i].as_py() for c in ["speaker", "transcript", "file_id", "audio"]}
                s = r["speaker"]
                if got[s] >= N:
                    continue
                path = os.path.join(OUT, f"{s}_{r['file_id']}.wav")
                with open(path, "wb") as g:
                    g.write(r["audio"]["bytes"])
                got[s] += 1
                meta.append({"file": path, "speaker": s, "text": r["transcript"]})
                print("ok", s, r["transcript"][:60], flush=True)
            if all(v >= N for v in got.values()):
                break
    print(f, got, flush=True)
    if all(v >= N for v in got.values()):
        break
json.dump(meta, open(os.path.join(OUT, "meta.json"), "w"), indent=1)
