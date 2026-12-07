#!/usr/bin/env python3
"""Regenerates build/icon.png and build/icon.ico (requires Pillow: pip install pillow)."""
from PIL import Image, ImageDraw
import os

S = 1024
here = os.path.dirname(os.path.abspath(__file__))
out = os.path.join(here, "..", "build")
os.makedirs(out, exist_ok=True)

# diagonal gradient: blue -> cyan -> emerald (same as the app's title-bar icon)
stops = [(0.0, (37, 99, 235)), (0.55, (6, 182, 212)), (1.0, (52, 211, 153))]
def lerp(a, b, t): return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))
def color(t):
    for (t0, c0), (t1, c1) in zip(stops, stops[1:]):
        if t <= t1: return lerp(c0, c1, (t - t0) / (t1 - t0))
    return stops[-1][1]

grad = Image.new("RGB", (S, S))
px = grad.load()
for y in range(S):
    for x in range(S):
        px[x, y] = color(((x + (S - y)) / (2 * S)))

mask = Image.new("L", (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle((0, 0, S - 1, S - 1), radius=int(S * 0.225), fill=255)
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
img.paste(grad, (0, 0), mask)

d = ImageDraw.Draw(img)
w = int(S * 0.075)  # stroke
white = (255, 255, 255, 255)
def arrow(cx, up):
    top, bot = int(S * 0.24), int(S * 0.76)
    head = int(S * 0.15)
    r = w // 2
    if up:
        d.line((cx, top + head, cx, bot), fill=white, width=w)
        d.polygon([(cx, top), (cx - head, top + head), (cx + head, top + head)], fill=white)
        d.ellipse((cx - r, bot - r, cx + r, bot + r), fill=white)
    else:
        d.line((cx, top, cx, bot - head), fill=white, width=w)
        d.polygon([(cx, bot), (cx - head, bot - head), (cx + head, bot - head)], fill=white)
        d.ellipse((cx - r, top - r, cx + r, top + r), fill=white)
arrow(int(S * 0.34), up=True)
arrow(int(S * 0.66), up=False)

img.resize((512, 512), Image.LANCZOS).save(os.path.join(out, "icon.png"))
img.save(os.path.join(out, "icon.ico"), sizes=[(s, s) for s in (16, 24, 32, 48, 64, 128, 256)])
print("wrote build/icon.png and build/icon.ico")
