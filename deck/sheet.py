"""Contact sheet of deck page PNGs (pg-*.png) for a quick visual check."""
import glob

from PIL import Image

fs = sorted(glob.glob("pg-*.png"))
ims = [Image.open(f) for f in fs]
w, h = ims[0].size
cols = 4
rows = (len(ims) + cols - 1) // cols
s = Image.new("RGB", (w * cols, h * rows))
for i, im in enumerate(ims):
    s.paste(im, ((i % cols) * w, (i // cols) * h))
s.save("sheet.png")
print(len(ims), "pages")
