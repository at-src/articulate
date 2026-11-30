"""Render deck.html to deck.pdf (1280x720 pages) with headless Chromium."""
import asyncio
import os
import sys

from playwright.async_api import async_playwright

SRC = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else "deck.html")
OUT = os.path.abspath(sys.argv[2] if len(sys.argv) > 2 else "Articulate-deck.pdf")


async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch()
        pg = await b.new_page(viewport={"width": 1280, "height": 720})
        await pg.goto("file://" + SRC, wait_until="networkidle")
        await pg.pdf(path=OUT, width="1280px", height="720px", print_background=True, margin={"top": "0", "bottom": "0", "left": "0", "right": "0"})
        await b.close()
    print(OUT, os.path.getsize(OUT))


asyncio.run(main())
