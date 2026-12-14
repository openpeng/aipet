"""Reusable sprite-sheet slicer, flood-fill background remover, torso-centroid aligner, and .petpack exporter."""

from __future__ import annotations

import argparse
import json
import shutil
import zipfile
from collections import deque
from pathlib import Path
from PIL import Image


def flood_remove_white_bg(im: Image.Image, tolerance: int = 26) -> Image.Image:
    """Remove near-white background connected to the outer border without harming white props inside."""
    rgba = im.convert("RGBA")
    w, h = rgba.size
    px = rgba.load()
    visited = bytearray(w * h)
    q: deque[tuple[int, int]] = deque()

    def is_bg(r: int, g: int, b: int, a: int) -> bool:
        if a < 16:
            return True
        return r >= 255 - tolerance and g >= 255 - tolerance and b >= 255 - tolerance

    for x in range(w):
        q.append((x, 0))
        q.append((x, h - 1))
    for y in range(1, h - 1):
        q.append((0, y))
        q.append((w - 1, y))

    while q:
        x, y = q.popleft()
        idx = y * w + x
        if visited[idx]:
            continue
        visited[idx] = 1
        r, g, b, a = px[x, y]
        if not is_bg(r, g, b, a):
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


def compute_torso_anchor(crop: Image.Image) -> tuple[float, int]:
    """Find warm/opaque torso centroid X and bottom Y to prevent limb-induced jitter."""
    px = crop.load()
    cw, ch = crop.size
    sum_x = 0
    cnt = 0
    max_y = 0
    for yy in range(ch):
        row_warm = 0
        for xx in range(cw):
            r, g, b, a = px[xx, yy]
            if a > 140 and r > 150 and g > 100 and (r - b) > 40:
                sum_x += xx
                cnt += 1
                row_warm += 1
        if row_warm > max(6, cw * 0.08):
            max_y = yy

    if cnt > 0:
        return (sum_x / cnt), (max_y if max_y > 0 else int(ch * 0.85))

    ox, ocnt, omax_y = 0, 0, 0
    for yy in range(ch):
        row_cnt = 0
        for xx in range(cw):
            if px[xx, yy][3] > 140:
                ox += xx
                ocnt += 1
                row_cnt += 1
        if row_cnt > max(6, cw * 0.08):
            omax_y = yy
    return (ox / ocnt if ocnt else cw / 2.0), (omax_y if omax_y > 0 else int(ch * 0.88))


def process_sheet(
    src_path: Path,
    out_dir: Path,
    rows: int,
    cols: int,
    canvas_size: int = 340,
    fill_ratio: float = 0.72,
    torso_bottom_ratio: float = 0.78,
    alpha_threshold: int = 14,
    quality: int = 88,
    flood_bg: bool = False,
) -> list[Path]:
    """Slice a sprite sheet grid and export torso-aligned WebP frames."""
    out_dir.mkdir(parents=True, exist_ok=True)
    im = Image.open(src_path).convert("RGBA")
    if flood_bg:
        im = flood_remove_white_bg(im)

    r, g, b, a = im.split()
    a = a.point(lambda v: 0 if v < alpha_threshold else v)
    im = Image.merge("RGBA", (r, g, b, a))

    w, h = im.size
    cw, ch = w // cols, h // rows
    cells: list[Image.Image] = []
    anchors: list[tuple[float, int]] = []

    for row in range(rows):
        for col in range(cols):
            cell = im.crop((col * cw, row * ch, (col + 1) * cw, (row + 1) * ch))
            if flood_bg:
                cell = flood_remove_white_bg(cell)
            bb = cell.getbbox()
            if not bb:
                continue
            crop = cell.crop(bb)
            cells.append(crop)
            anchors.append(compute_torso_anchor(crop))

    if not cells:
        raise ValueError(f"No non-empty cells found in {src_path}")

    target_px = int(canvas_size * fill_ratio)
    max_dim = max(max(c.width, c.height) for c in cells)
    scale = target_px / max_dim
    target_cx = canvas_size / 2.0
    target_torso_y = int(canvas_size * torso_bottom_ratio)

    saved: list[Path] = []
    for idx, (crop, (tcx, tby)) in enumerate(zip(cells, anchors), 1):
        nw = max(1, round(crop.width * scale))
        nh = max(1, round(crop.height * scale))
        resized = crop.resize((nw, nh), Image.Resampling.LANCZOS)
        canvas = Image.new("RGBA", (canvas_size, canvas_size), (0, 0, 0, 0))
        x = max(0, min(canvas_size - nw, round(target_cx - tcx * scale)))
        y = max(0, min(canvas_size - nh, round(target_torso_y - tby * scale)))
        canvas.paste(resized, (x, y), resized)
        out_path = out_dir / f"frame_{idx}.webp"
        canvas.save(out_path, format="WEBP", quality=quality, method=6)
        saved.append(out_path)
    return saved


def package_petpack(
    imgs_dir: Path, output_zip: Path, pack_id: str, name: str, speaker: str | None = None
) -> Path:
    """Bundle an imgs/ directory into a standard .petpack archive with manifest.json."""
    prompts_file = Path(__file__).with_name("action_prompts.json")
    actions_meta: dict[str, dict] = {}
    if prompts_file.exists():
        cfg = json.loads(prompts_file.read_text(encoding="utf-8"))
        actions_meta = cfg.get("actions", {})

    states = {}
    for sub in sorted(p for p in imgs_dir.iterdir() if p.is_dir()):
        frames = sorted(f.name for f in sub.glob("frame_*.webp"))
        if not frames:
            continue
        meta = actions_meta.get(sub.name, {})
        durs = meta.get("durationsMs", [180] * len(frames))
        default_label = sub.name.split("_", 1)[1] if "_" in sub.name else sub.name
        state: dict = {
            "label": meta.get("label", default_label),
            "group": meta.get("group", "其他"),
            "quickBar": meta.get("quickBar", False),
        }
        # 语义字段：AI 靠它决定什么时候播这个动作，缺了就会一律回「待机」
        if meta.get("description"):
            state["description"] = meta["description"]
        if meta.get("tags"):
            state["tags"] = meta["tags"]
        state.update(
            {
                "dir": f"frames/{sub.name}",
                "frames": frames,
                "durationsMs": durs[: len(frames)],
                "loop": True,
            }
        )
        states[sub.name] = state

    manifest = {
        "schemaVersion": "1.0",
        "id": pack_id,
        "name": name,
        "canvasSize": [340, 340],
        "states": states,
    }
    # 说话主体名（气泡落款）：可选，缺省时客户端从 name 推断
    if speaker and speaker.strip():
        manifest["speaker"] = speaker.strip()

    output_zip.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
        for sub in sorted(p for p in imgs_dir.iterdir() if p.is_dir()):
            for f in sorted(sub.glob("frame_*.webp")):
                zf.write(f, f"frames/{sub.name}/{f.name}")
    return output_zip


def export_fish_pet(imgs_dir: Path, fish_imgs_dir: Path) -> int:
    """Map generated action frames into uTools fish-pet imgs/ naming convention."""
    mapping = [
        ("00_待机", "00_待机", ["frame_1.webp", "frame_2.webp", "frame_3.webp", "frame_4.webp"]),
        ("01_吃饭", "01_吃饭", ["frame_1.webp", "frame_1b.webp", "frame_2.webp", "frame_2b.webp", "frame_3.webp"]),
        ("02_睡觉", "02_睡觉", ["frame_1.webp", "frame_1b.webp", "frame_2.webp", "frame_2b.webp", "frame_3.webp"]),
        ("03_开心", "03_开心", ["frame_1.webp", "frame_1b.webp", "frame_2.webp", "frame_2b.webp", "frame_3.webp"]),
        ("04_挨打", "04_挨打", ["frame_1.webp", "frame_1b.webp", "frame_2.webp", "frame_2b.webp", "frame_3.webp"]),
        ("05_生气", "05_骂人", ["frame_1.webp", "frame_1b.webp", "frame_2.webp", "frame_2b.webp", "frame_3.webp"]),
        ("06_我是最牛的AI", "06_我是最牛的AI", ["frame_1.webp", "frame_1b.webp", "frame_2.webp", "frame_2b.webp", "frame_3.webp"]),
        ("07_跳舞", "07_跳舞", ["frame_1.webp", "frame_1b.webp", "frame_2.webp", "frame_2b.webp", "frame_3.webp"]),
        ("08_走路", "08_走路", ["frame_1.webp", "frame_2.webp", "frame_3.webp", "frame_4.webp", "frame_5.webp"]),
    ]
    copied = 0
    for src_name, dst_name, target_names in mapping:
        src_sub = imgs_dir / src_name
        dst_sub = fish_imgs_dir / dst_name
        dst_sub.mkdir(parents=True, exist_ok=True)
        avail = sorted(src_sub.glob("frame_*.webp"))
        for idx, dst_fn in enumerate(target_names):
            src_f = avail[min(idx, len(avail) - 1)]
            shutil.copy2(src_f, dst_sub / dst_fn)
            copied += 1
    return copied


def render_prompts(style_lock: str | None = None, forbidden: str | None = None) -> None:
    """Print ready-to-use prompts from action_prompts.json."""
    cfg = json.loads(Path(__file__).with_name("action_prompts.json").read_text(encoding="utf-8"))
    s = style_lock or cfg["defaultCharacter"]["styleLock"]
    f = forbidden or cfg["defaultCharacter"]["forbiddenRules"]
    for act, item in cfg["actions"].items():
        rendered = item["prompt"].format(styleLock=s, forbiddenRules=f)
        print(f"=== {act} (grid={item['grid']}, ratio={item['aspectRatio']}) ===")
        print(rendered)
        print()


def check_pack_source(imgs_dir: Path | None = None, pack: Path | None = None) -> int:
    """Check frames and manifest metadata before shipping a pack.

    AI 调用动作靠 manifest 的 description/tags，缺了就会一律回「待机」，
    所以这里把「帧不全」和「没写语义」都当成需要处理的问题。
    """
    prompts_file = Path(__file__).with_name("action_prompts.json")
    meta_map: dict[str, dict] = {}
    if prompts_file.exists():
        cfg = json.loads(prompts_file.read_text(encoding="utf-8"))
        meta_map = cfg.get("actions", {})

    entries: list[tuple[str, dict, int, int]] = []  # id, state, frames, durations
    if imgs_dir:
        for sub in sorted(p for p in imgs_dir.iterdir() if p.is_dir()):
            frames = sorted(sub.glob("frame_*.webp"))
            meta = meta_map.get(sub.name, {})
            state = {
                "label": meta.get("label", ""),
                "description": meta.get("description", ""),
                "tags": meta.get("tags", []),
            }
            entries.append((sub.name, state, len(frames), len(meta.get("durationsMs", []))))
    elif pack:
        with zipfile.ZipFile(pack) as zf:
            manifest = json.loads(zf.read("manifest.json"))
            names = zf.namelist()
        for sid, st in manifest.get("states", {}).items():
            frames = [n for n in names if n.startswith(f"frames/{sid}/") and n.endswith(".webp")]
            entries.append((sid, st, len(frames), len(st.get("durationsMs", []))))
    else:
        print("需要 --imgs 或 --pack")
        return 2

    problems = 0
    print(f"{'动作':<18}{'帧':>4}  {'说明':<6}{'标签':<6}状态")
    for sid, st, frames, durs in entries:
        issues = []
        if frames == 0:
            issues.append("没有帧")
        if not str(st.get("label", "")).strip():
            issues.append("缺少 label")
        if not str(st.get("description", "")).strip():
            issues.append("缺少 description（AI 只能按 id 猜）")
        if not st.get("tags"):
            issues.append("缺少 tags")
        if durs and frames and durs < frames:
            issues.append(f"durationsMs 只有 {durs} 项，少于 {frames} 帧")
        problems += len(issues)
        status = "OK" if not issues else "；".join(issues)
        print(
            f"{sid:<18}{frames:>4}  "
            f"{'有' if st.get('description') else '无':<6}"
            f"{'有' if st.get('tags') else '无':<6}{status}"
        )

    print()
    if problems:
        print(f"发现 {problems} 个问题：修完再打包，否则 AI 调用会不准。")
    else:
        print(f"{len(entries)} 个动作全部通过。")
    return 1 if problems else 0


def main() -> None:
    parser = argparse.ArgumentParser(description="Sprite-sheet workflow CLI.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_slice = sub.add_parser("slice", help="Slice a sprite sheet into aligned WebP frames.")
    p_slice.add_argument("--src", required=True, type=Path)
    p_slice.add_argument("--out", required=True, type=Path)
    p_slice.add_argument("--rows", type=int, default=2)
    p_slice.add_argument("--cols", type=int, default=3)
    p_slice.add_argument("--size", type=int, default=340)
    p_slice.add_argument("--flood-bg", action="store_true", help="Remove white background from outer border only")

    p_pack = sub.add_parser("pack", help="Bundle an imgs/ directory into a .petpack archive.")
    p_pack.add_argument("--imgs", required=True, type=Path)
    p_pack.add_argument("--out", required=True, type=Path)
    p_pack.add_argument("--id", default="custom-pet")
    p_pack.add_argument("--name", default="Custom Pet")
    p_pack.add_argument("--speaker", default=None, help="说话气泡的主体名（落款）")

    p_fish = sub.add_parser("export-fish", help="Map imgs/ into uTools fish-pet imgs/ directory.")
    p_fish.add_argument("--imgs", required=True, type=Path)
    p_fish.add_argument("--fish-imgs", required=True, type=Path)

    p_prompts = sub.add_parser("prompts", help="Print rendered prompts for all 9 actions.")
    p_prompts.add_argument("--style", default=None)
    p_prompts.add_argument("--forbidden", default=None)

    p_check = sub.add_parser("check", help="Validate frames and AI-facing metadata (description/tags).")
    source = p_check.add_mutually_exclusive_group(required=True)
    source.add_argument("--imgs", type=Path, help="imgs/ 目录（每帧在 actions 子目录下）")
    source.add_argument("--pack", type=Path, help="已有的 .petpack 文件")

    args = parser.parse_args()
    if args.cmd == "slice":
        files = process_sheet(args.src, args.out, args.rows, args.cols, canvas_size=args.size, flood_bg=args.flood_bg)
        print(f"Exported {len(files)} aligned WebP frames to {args.out}")
    elif args.cmd == "pack":
        out = package_petpack(args.imgs, args.out, args.id, args.name, args.speaker)
        print(f"Packaged {out}")
    elif args.cmd == "export-fish":
        n = export_fish_pet(args.imgs, args.fish_imgs)
        print(f"Exported {n} files to {args.fish_imgs}")
    elif args.cmd == "prompts":
        render_prompts(args.style, args.forbidden)
    elif args.cmd == "check":
        raise SystemExit(check_pack_source(imgs_dir=args.imgs, pack=args.pack))


if __name__ == "__main__":
    main()
