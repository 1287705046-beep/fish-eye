#!/usr/bin/env python
"""比较几种裁图/缩放方式对 RapidOCR 准确率的影响（2026-11-29 诊断用，一次性）"""
import json
import sys
import time

from PIL import Image
from rapidocr_onnxruntime import RapidOCR

engine = RapidOCR(use_det=False, use_cls=False)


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


def tight(img):
    """按亮像素裁到文字那一行（留一点边）"""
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
    pad = 6
    return img.crop((max(0, min(xs) - pad), max(0, min(ys) - pad),
                     min(w, max(xs) + pad), min(h, max(ys) + pad)))


items = json.load(sys.stdin)
for it in items:
    path = it["path"]
    raw = Image.open(path)
    variants = {
        "原样(缩到600)": raw.resize((600, max(1, int(raw.height * 600 / raw.width))), Image.LANCZOS) if raw.width > 600 else raw,
        "不缩": raw,
        "裁紧": tight(raw),
        "裁紧x2": tight(raw).resize((tight(raw).width * 2, tight(raw).height * 2), Image.LANCZOS),
    }
    row = {"file": path.split("/")[-1]}
    for name, img in variants.items():
        text, conf, ms = ocr(img)
        row[name] = f"{text}  [{conf:.2f}] {ms}ms"
    print(json.dumps(row, ensure_ascii=False))
