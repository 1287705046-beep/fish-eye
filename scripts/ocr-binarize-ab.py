#!/usr/bin/env python
"""比较「二值化」对字号/准确率的影响（2026-11-29 诊断，一次性）

跑法：python scripts/ocr-binarize-ab.py <目录>
对每张原始字幕窗口图做几种预处理，再交给 RapidOCR，看哪种最准。
"""
import glob
import json
import sys
import time

from PIL import Image
from rapidocr_onnxruntime import RapidOCR

engine = RapidOCR(use_det=False, use_cls=False)
DIR = sys.argv[1] if len(sys.argv) > 1 else r"E:\鲸鱼工作区\raw-subs"


def ocr(img):
    t0 = time.time()
    result, _ = engine(img)
    ms = int((time.time() - t0) * 1000)
    if not result:
        return "", 0.0, ms
    first = result[0]
    if isinstance(first, (list, tuple)) and len(first) >= 2 and isinstance(first[0], str):
        return "".join(str(x[0]) for x in result), max(float(x[1]) for x in result), ms
    return "", 0.0, ms


def binarize(img, thr, invert=True):
    g = img.convert("L")
    px = g.load()
    w, h = g.size
    out = Image.new("L", (w, h))
    po = out.load()
    for y in range(h):
        for x in range(w):
            v = 255 if px[x, y] > thr else 0
            po[x, y] = 255 - v if invert else v
    return out.convert("RGB")


def gray_invert(img):
    g = img.convert("L")
    return Image.eval(g, lambda v: 255 - v).convert("RGB")


def tight(img, pad=6):
    g = img.convert("L")
    w, h = g.size
    px = g.load()
    xs, ys = [], []
    for y in range(h):
        for x in range(0, w, 2):
            if px[x, y] > 200:
                xs.append(x); ys.append(y)
    if not xs:
        return img
    return img.crop((max(0, min(xs) - pad), max(0, min(ys) - pad),
                     min(w, max(xs) + pad), min(h, max(ys) + pad)))


for path in sorted(glob.glob(f"{DIR}\\raw-*.png")):
    name = path.split("\\")[-1]
    img = Image.open(path).convert("RGB")
    row = {"file": name}
    variants = {
        "二值220": binarize(img, 220),
        "二值180": binarize(img, 180),
        "二值140": binarize(img, 140),
        "灰度反色": gray_invert(img),
        "灰度反色+裁紧": gray_invert(tight(img)),
    }
    for label, im in variants.items():
        text, conf, ms = ocr(im)
        row[label] = f"{text} [{conf:.2f}]"
    print(json.dumps(row, ensure_ascii=False))
