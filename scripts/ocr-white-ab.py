#!/usr/bin/env python
"""亮背景上的白字：几种预处理对比（2026-11-29 诊断，一次性）"""
import glob
import sys

from PIL import Image
from rapidocr_onnxruntime import RapidOCR

eng = RapidOCR(use_det=False, use_cls=False)


def ocr(img):
    r, _ = eng(img)
    if not r:
        return "", 0.0
    f = r[0]
    if isinstance(f, (list, tuple)) and len(f) >= 2 and isinstance(f[0], str):
        return "".join(str(x[0]) for x in r), max(float(x[1]) for x in r)
    return "", 0.0


def tight(img, test, pad=8):
    px = img.load()
    w, h = img.size
    xs, ys = [], []
    for y in range(0, h, 2):
        for x in range(0, w, 2):
            r, g, b = px[x, y][:3]
            if test(r, g, b):
                xs.append(x)
                ys.append(y)
    if not xs:
        return img
    return img.crop((max(0, min(xs) - pad), max(0, min(ys) - pad),
                     min(w, max(xs) + pad), min(h, max(ys) + pad)))


def to_invert(img):
    return Image.eval(img.convert("L"), lambda v: 255 - v).convert("RGB")


def white_only(img):
    """只留'无色高亮'（白字）成黑字，其余全白 —— 火光/爆闪被抹掉"""
    rgb = img.convert("RGB")
    px = rgb.load()
    w, h = rgb.size
    out = Image.new("RGB", (w, h), (255, 255, 255))
    po = out.load()
    for y in range(h):
        for x in range(w):
            r, g, b = px[x, y][:3]
            if r > 190 and g > 190 and b > 190:
                po[x, y] = (0, 0, 0)
    return out


DIR = sys.argv[1] if len(sys.argv) > 1 else "raw-subs"
files = sorted(glob.glob(f"{DIR}/raw-*.png"))
for path in files:
    img = Image.open(path).convert("RGB")
    cases = {
        "灰度反色": to_invert(img),
        "灰度反色+裁紧": to_invert(tight(img, lambda r, g, b: (0.299 * r + 0.587 * g + 0.114 * b) > 200)),
        "白字提纯": white_only(img),
        "白字提纯+裁紧": white_only(tight(img, lambda r, g, b: r > 190 and g > 190 and b > 190)),
    }
    print(path.split("\\")[-1])
    for name, im in cases.items():
        text, conf = ocr(im)
        print(f"   {name:16s} {text}  [{conf:.2f}]")
