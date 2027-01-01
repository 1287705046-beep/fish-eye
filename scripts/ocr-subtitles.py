#!/usr/bin/env python
"""把一批字幕条图片 OCR 成文本。

用法：
    echo '[{"t":12.9,"path":"a.png"}]' | python scripts/ocr-subtitles.py
输出：
    [{"t":12.9,"text":"我出去买面","conf":1.0,"ms":31}]

依赖（没装也能跑，只是全返回空，调用方会退回"只发画面"）：
    python -m pip install rapidocr-onnxruntime

为什么是 RapidOCR 不是 tesseract：tesseract 的中文模型是印刷体训练的，
B站 这种设计字体 + 半透明 + 动态背景它读不准（实测 6 帧只对 1~2 帧）。
RapidOCR 是 PaddleOCR 的 onnxruntime 轻量版，同几张图逐字正确、置信度 1.0。

关键：**关掉版面检测和方向分类**（use_det=False / use_cls=False）。
字幕条是"已经裁好的一行字"，不需要检测文字框在哪。
实测：默认 3.3~5.0 秒/张 → 关掉后 0.03 秒/张，快 100 倍，准确率不变。
（所以也不用上 GPU——瓶颈从来不是推理，是那次没必要的检测。）

注意 use_det=False 时返回格式变了：[(text, score)]，不是默认的 [(box, text, score)]。
"""
import json
import os
import sys
import time


def shrink(path: str) -> str:
    """宽超过 1400 才缩。返回临时路径（或原路径）。

    2026-11-29 改：原来宽过 600 就缩到 600 —— 实测这一步才是错字大户。
    字幕条本来就窄（裁紧后常在 900~1400），缩到 600 等于把每个字压到十几像素：
    同一句「魔力探知中断了」缩到 600 读成「廣魔力探知中断了銀 [0.79]」，
    不缩则「魔力探知中断了 [0.97]」。所以上限放到 1400，基本不再干预。

    2026-12-26 第五轮试过把上限提到 2048，并把 >1400 的宽条先转 L 灰度。离线单图看
    警告条字面更接近原意，但真实整段回放把第三段的「老鼠」压成「者鼠」、奶奶行又混入
    「制作BiUD」脏前缀，还多收一条「我也有看到像用队样的东西喔」；OCR 耗时也从数十秒
    波动到 57.6s。宽条整体换预处理风险大于收益，上限和原路径保留 1400 的已验收行为。
    第五轮只保留多行题字裁行转 L、强投影补分与前段尾笔裁净（见 line_boxes / main）。
    """
    try:
        from PIL import Image
        img = Image.open(path)
        if img.width > 1400:
            ratio = 1400 / img.width
            img = img.resize((1400, max(1, int(img.height * ratio))), Image.LANCZOS)
            small = path + ".small.png"
            img.save(small)
            return small
    except Exception:
        pass
    return path


def parse(result):
    """兼容两种返回格式，返回 (文本, 最高置信度)。"""
    if not result:
        return "", 0.0
    first = result[0]
    if isinstance(first, (list, tuple)) and len(first) >= 2 and isinstance(first[0], str):
        # use_det=False: [(text, score)]
        return "".join(str(x[0]) for x in result), max(float(x[1]) for x in result)
    if isinstance(first, (list, tuple)) and len(first) >= 3:
        # 默认: [(box, text, score)]
        return "".join(str(x[1]) for x in result), max(float(x[2]) for x in result)
    return "", 0.0


def line_boxes(path: str):
    """Return horizontal text-line boxes for a browser-produced strip.

    The browser already selected a centered subtitle cluster, but a caption can
    be two lines. RapidOCR with use_det=False expects ONE text line; fed a
    two-line image it tends to read fragments or only one line. Project dark
    pixels (the inverted white letters) onto rows and crop each line separately.
    """
    try:
        from PIL import Image
        img = Image.open(path).convert("L")
        w, h = img.size
        if h < 24 or w < 20:
            return None
        px = img.load()
        counts = [sum(1 for x in range(w) if px[x, y] < 115) for y in range(h)]
        need = max(2, int(w * 0.004))
        active = [c >= need for c in counts]
        # Bridges one/two-pixel holes between glyph strokes.
        for y in range(1, h - 1):
            if not active[y] and active[y - 1] and active[y + 1]:
                active[y] = True
        runs = []
        y = 0
        while y < h:
            if not active[y]:
                y += 1
                continue
            y0 = y
            while y + 1 < h and active[y + 1]:
                y += 1
            if y - y0 + 1 >= 3:
                runs.append((y0, y + 1))
            y += 1
        # Merge runs separated by only a tiny gap (one glyph may have a thin row).
        merged = []
        for a, b in runs:
            if merged and a - merged[-1][1] <= 2:
                merged[-1] = (merged[-1][0], b)
            else:
                merged.append((a, b))
        zero_boxes = None
        pad = 2
        if len(merged) > 1:
            zero_boxes = [(0, max(0, a - pad), w, min(h, b + pad)) for a, b in merged]

        # 2026-12-26 第五轮：零像素间隙不够用。三行题字里上一行下沿和下一行上沿可能只隔
        # 8~11 个暗像素（横向投影仍有信号），旧算法把它们当一个 run；RapidOCR 单行识别只
        # 取出一行，马斯克 119.7s 的三行叙事卡曾丢掉整行「让Roadster飞向天空」，首行还夹 d。
        # 用明显高于抗锯齿底噪的强投影行找每行字芯，只把「同一个旧框里夹了多行字芯」的框再切。
        peak = max(counts) if counts else 0
        strong_need = max(4, int(w * 0.012), int(peak * 0.04))
        cores = []
        y = 0
        while y < h:
            if counts[y] < strong_need:
                y += 1
                continue
            y0 = y
            while y + 1 < h and counts[y + 1] >= strong_need:
                y += 1
            cores.append((y0, y + 1))
            y += 1
        if len(cores) > 1:
            longest = max(b - a for a, b in cores)
            cores = [(a, b) for a, b in cores if b - a >= max(6, int(longest * 0.3))]

        boxes = []
        core_ends = []
        if zero_boxes:
            for (x0, y0, x1, y1) in zero_boxes:
                inside = [(a, b) for a, b in cores if a >= y0 - 1 and b <= y1 + 1]
                if not inside:
                    # 字幕边缘/背景纹理造成的一两行伪 run；没有足够高的字芯，不当独立文字行。
                    continue
                if len(inside) == 1:
                    boxes.append((x0, y0, x1, y1))
                    core_ends.append(inside[0][1])
                    continue
                # 旧框内确有多个字芯：在相邻字芯间的投影谷切。切点取上一字芯末（下一行顶部
                # 细笔画从谷里就开始），沿用旧框上下边界，保留已经稳定的零间隙分行结果。
                cuts = [y0] + [b for _a, b in inside[:-1]] + [y1]
                for i in range(len(inside)):
                    boxes.append((x0, cuts[i], x1, cuts[i + 1]))
                    core_ends.append(inside[i][1])
        if len(boxes) <= 1 and len(cores) >= 2:
            # 整张都被连成一块、旧算法完全没给出分行时的兜底。
            boxes = []
            cuts = [0] + [b for _a, b in cores[:-1]] + [h]
            for i in range(len(cores)):
                boxes.append((0, cuts[i], w, cuts[i + 1]))
                core_ends.append(cores[i][1])
        # 非末行旧框底部带 2px pad；只剩淡出尾笔时模型偶尔把它补成假字（第五轮实际回放：
        # 「2015年12月21日」尾随「個」、「2018年2月6日」尾随「產」，引号噪声也加重）。
        # 每个非末行只保留到自己的强字芯末，切掉下一行顶部空白/尾笔；末行沿用原框不冒险。
        for i in range(len(boxes) - 1):
            x0, y0, x1, y1 = boxes[i]
            end = core_ends[i]
            if end >= y0 + 6 and end < y1:
                boxes[i] = (x0, y0, x1, end)
        return boxes if len(boxes) > 1 else None
    except Exception:
        return None


def recognize(engine, path: str):
    """OCR one single-line image; low score gets one enhanced retry."""
    small = None
    alt = None
    try:
        small = shrink(path)
        result, _elapsed = engine(small)
        text, conf = parse(result)
        # 认不出来就换个姿势再认一次：放大 1.6 倍 + 拉对比度。
        if len(text.strip()) < 2 or conf < 0.6:
            try:
                from PIL import Image, ImageOps
                img = Image.open(path).convert("L")
                img = ImageOps.autocontrast(img)
                img = img.resize((int(img.width * 1.6), int(img.height * 1.6)), Image.LANCZOS)
                alt = path + ".alt.png"
                img.save(alt)
                result2, _ = engine(alt)
                text2, conf2 = parse(result2)
                if len(text2.strip()) >= 2 and conf2 > conf:
                    text, conf = text2, conf2
            except Exception:
                pass
        return text.strip(), conf
    finally:
        for tmp in (small, alt):
            if tmp and tmp != path:
                try:
                    os.remove(tmp)
                except Exception:
                    pass


def main() -> None:
    try:
        sys.stdin.reconfigure(encoding="utf-8")
    except Exception:
        pass

    try:
        items = json.load(sys.stdin)
    except Exception:
        print("[]")
        return
    if not isinstance(items, list) or not items:
        print("[]")
        return

    try:
        from rapidocr_onnxruntime import RapidOCR
    except Exception as error:  # 依赖没装：如实返回，别假装识别过
        print(json.dumps(
            [{"t": it.get("t", 0), "text": "", "conf": 0, "error": f"no-ocr: {error}"} for it in items],
            ensure_ascii=False,
        ))
        return

    # 关掉检测和分类：字幕条只有一行字，那两步是纯浪费（100 倍的时间差）
    engine = RapidOCR(use_det=False, use_cls=False)

    out = []
    for item in items:
        t = item.get("t", 0)
        path = item.get("path", "")
        start = time.time()
        try:
            boxes = line_boxes(path)
            if boxes:
                # 多行字幕：逐行 OCR，再按从上到下的顺序合成一句。
                from PIL import Image
                words, scores = [], []
                base = Image.open(path).convert("L")
                for j, box in enumerate(boxes):
                    line_path = f"{path}.line{j}.png"
                    try:
                        base.crop(box).save(line_path)
                        t_line, c_line = recognize(engine, line_path)
                        if t_line:
                            words.append(t_line)
                            scores.append(c_line)
                    finally:
                        try:
                            os.remove(line_path)
                        except Exception:
                            pass
                text, conf = " ".join(words), (min(scores) if scores else 0.0)
            else:
                text, conf = recognize(engine, path)
            out.append({
                "t": t,
                "text": text.strip(),
                "conf": round(conf, 2),
                "ms": int((time.time() - start) * 1000),
            })
        except Exception as error:
            out.append({"t": t, "text": "", "conf": 0.0, "error": str(error), "ms": int((time.time() - start) * 1000)})

    print(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    main()
