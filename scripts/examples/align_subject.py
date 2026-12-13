"""对齐兜底工具：当通用躯干质心对齐失效（帧尺寸不一 / 身边有 Z、星星等独立元素）时使用。

按主体色域求真实 bbox，逐帧统一主体高度、脚底对齐同一水平线、主体水平居中。
实例来源：粉色机器人「睡觉」组返修（详见 docs/pet-animation-pipeline-sop.md §4.2）。

用法：
  python scripts/examples/align_subject.py --src sheet.png --out imgs/02_睡觉 \
      --color pink --height 250 --foot-y 282
"""

from __future__ import annotations

import argparse
from pathlib import Path

from PIL import Image

# 主体色域：name -> (r_min, g_min, r_minus_b_min)
COLOR_PROFILES = {
    "pink": (150, 100, 40),   # 粉色/暖色主体（小爱、小金的暖杏色）
    "dark": (0, 0, -999),     # 深色主体（用 alpha 兜底）
}


def subject_bbox(cell: Image.Image, r_min: int, g_min: int, rb_min: int):
    px = cell.load()
    W, H = cell.size
    x0, y0, x1, y1 = W, H, -1, -1
    for y in range(H):
        for x in range(W):
            r, g, b, a = px[x, y]
            if a > 140 and r > r_min and g > g_min and (r - b) > rb_min:
                x0, y0, x1, y1 = min(x0, x), min(y0, y), max(x1, x), max(y1, y)
    return (x0, y0, x1, y1) if x1 >= 0 else None


def flood_remove_white_bg(im: Image.Image, tolerance: int = 26) -> Image.Image:
    """复用主脚本的外围泛洪去白底；避免循环 import 直接内联精简实现。"""
    from collections import deque
    rgba = im.convert("RGBA")
    w, h = rgba.size
    px = rgba.load()
    seen = bytearray(w * h)
    q = deque([(x, y) for x in range(w) for y in (0, h - 1)])
    q += deque([(x, y) for y in range(1, h - 1) for x in (0, w - 1)])
    while q:
        x, y = q.popleft()
        i = y * w + x
        if seen[i]:
            continue
        seen[i] = 1
        r, g, b, a = px[x, y]
        if a >= 16 and not (r >= 255 - tolerance and g >= 255 - tolerance and b >= 255 - tolerance):
            continue
        px[x, y] = (r, g, b, 0)
        if x > 0:
            q.append((x - 1, y))
        if x + 1 < w:
            q.append((x + 1, y))
        if y > 0:
            q.append((x, y - 1))
        if y + 1 < h:
            q.append((x, y + 1))
    return rgba


def align(src: Path, out: Path, rows: int, cols: int, canvas: int,
          target_h: int, foot_y: int, r_min: int, g_min: int, rb_min: int) -> int:
    sheet = flood_remove_white_bg(Image.open(src).convert("RGBA"))
    w, h = sheet.size
    cw, ch = w // cols, h // rows
    out.mkdir(parents=True, exist_ok=True)
    cx = canvas / 2.0
    n = 0
    for row in range(rows):
        for col in range(cols):
            cell = flood_remove_white_bg(
                sheet.crop((col * cw, row * ch, (col + 1) * cw, (row + 1) * ch))
            )
            bb, sub = cell.getbbox(), subject_bbox(cell, r_min, g_min, rb_min)
            if not bb or not sub:
                continue
            crop = cell.crop(bb)
            rx0, ry0, rx1, ry1 = sub[0] - bb[0], sub[1] - bb[1], sub[2] - bb[0], sub[3] - bb[1]
            scale = target_h / max(1, ry1 - ry0)
            nw, nh = max(1, round(crop.width * scale)), max(1, round(crop.height * scale))
            resized = crop.resize((nw, nh), Image.Resampling.LANCZOS)
            x = max(0, min(canvas - nw, round(cx - (rx0 + rx1) / 2 * scale)))
            y = max(0, min(canvas - nh, round(foot_y - ry1 * scale)))
            frame = Image.new("RGBA", (canvas, canvas), (0, 0, 0, 0))
            frame.paste(resized, (x, y), resized)
            n += 1
            frame.save(out / f"frame_{n}.webp", format="WEBP", quality=88, method=6)
    return n


def main() -> None:
    ap = argparse.ArgumentParser(description="按主体色域对齐精灵图（通用兜底）。")
    ap.add_argument("--src", type=Path, required=True, help="3xN 白底精灵图")
    ap.add_argument("--out", type=Path, required=True, help="帧输出目录")
    ap.add_argument("--rows", type=int, default=2)
    ap.add_argument("--cols", type=int, default=3)
    ap.add_argument("--size", type=int, default=340, help="画布边长")
    ap.add_argument("--height", type=int, default=250, help="主体统一高度(px)")
    ap.add_argument("--foot-y", type=int, default=282, help="脚底对齐的 y 坐标")
    ap.add_argument("--color", choices=COLOR_PROFILES, default="pink")
    args = ap.parse_args()
    r_min, g_min, rb_min = COLOR_PROFILES[args.color]
    n = align(args.src, args.out, args.rows, args.cols, args.size,
              args.height, args.foot_y, r_min, g_min, rb_min)
    print(f"Exported {n} aligned frames to {args.out}")


if __name__ == "__main__":
    main()
