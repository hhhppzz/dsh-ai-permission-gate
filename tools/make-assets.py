#!/usr/bin/env python3
"""生成 README 用的两张宣传图。

用法:
  python3 tools/make-assets.py [--font /path/to/CJK.ttf] [--lang zh|en]

依赖: Pillow。中文字体用任一款 OFL 字体（Noto Sans SC / ZCOOL KuaiLe 等），
放在本机临时目录，不提交进仓库。找不到中文字体时自动改用英文文案（DejaVuSans）。

生成中文版:
  python3 tools/make-assets.py --font /tmp/ZCOOLKuaiLe-Regular.ttf --lang zh
生成英文版:
  python3 tools/make-assets.py --font /tmp/DejaVuSans.ttf --lang en
"""

import argparse
import os
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

BG = "#0B1220"
PANEL = "#111C33"
PANEL2 = "#0F1A2E"
GRID = "#16233B"
CYAN = "#38BDF8"
GREEN = "#10B981"
TEXT = "#E6F1FF"
MUTED = "#8FA6C4"

W, H = 1280, 640
AW, AH = 1280, 480


def find_font(explicit):
    candidates = []
    if explicit:
        candidates.append(explicit)
    if os.environ.get("SC_FONT"):
        candidates.append(os.environ["SC_FONT"])
    candidates += [
        "/tmp/NotoSansSC.ttf",
        "/tmp/ZCOOLKuaiLe-Regular.ttf",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ]
    for path in candidates:
        if path and Path(path).exists():
            return path
    return None


def font(path, size):
    try:
        return ImageFont.truetype(path, size)
    except Exception:
        return ImageFont.load_default()


def rounded(draw, box, radius, fill, outline=None, width=1):
    draw.rounded_rectangle(box, radius=radius, fill=fill, outline=outline, width=width)


def grid(draw, w, h):
    for x in range(0, w, 40):
        draw.line([(x, 0), (x, h)], fill=GRID, width=1)
    for y in range(0, h, 40):
        draw.line([(0, y), (w, y)], fill=GRID, width=1)


def center_text(draw, box, text, fnt, fill):
    l, t, r, b = box
    tb = draw.textbbox((0, 0), text, font=fnt)
    tw, th = tb[2] - tb[0], tb[3] - tb[1]
    draw.text((l + (r - l - tw) / 2 - tb[0], t + (b - t - th) / 2 - tb[1]), text, font=fnt, fill=fill)


def write_social(path, cjk, fnt_path):
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)
    grid(d, W, H)

    f_small = font(fnt_path, 20)
    f_title = font(fnt_path, 64)
    f_sub = font(fnt_path, 26)
    f_slogan = font(fnt_path, 24)
    f_step = font(fnt_path, 20)
    f_pill = font(fnt_path, 19)
    f_foot = font(fnt_path, 18)

    d.text((64, 54), "DSH-GO PLUGIN", font=f_small, fill=CYAN)
    d.text((64, 96), "系统控制" if cjk else "System Control", font=f_title, fill=TEXT)
    d.text(
        (66, 184),
        "System Control · 给 AI 的权限门禁" if cjk else "A permission gate for AI",
        font=f_sub,
        fill=GREEN,
    )
    d.text(
        (66, 248),
        "AI 只提单 · 你点准 · 插件自己落地" if cjk else "AI files a request · you approve · the plugin applies",
        font=f_slogan,
        fill=TEXT,
    )

    steps = (
        ["AI 工具调用", "门禁判定\nR1–R4 × 四开关", "人工审批\n面板 + 口令", "插件执行\n审计 / 基线"]
        if cjk
        else ["AI tool call", "Gate\nR1–R4 × 4 switches", "Human approval\npanel + key", "Plugin applies\naudit / baseline"]
    )
    x0, y0, bw, bh, gap = 700, 96, 240, 84, 22
    for i, text in enumerate(steps):
        y = y0 + i * (bh + gap)
        rounded(d, [x0, y, x0 + bw, y + bh], 14, PANEL, outline=GRID)
        center_text(d, [x0 + 10, y, x0 + bw - 10, y + bh], text, f_step, TEXT)
        if i < len(steps) - 1:
            cx = x0 + bw // 2
            d.line([(cx, y + bh), (cx, y + bh + gap)], fill=CYAN, width=3)
            d.polygon([(cx - 7, y + bh + gap - 10), (cx + 7, y + bh + gap - 10), (cx, y + bh + gap)], fill=CYAN)

    pills = (
        ["限时授权", "签名令牌", "影子模式", "全量审计"]
        if cjk
        else ["Time grants", "Signed tokens", "Shadow mode", "Audit log"]
    )
    px, py, pw, ph = 64, 516, 150, 44
    for i, text in enumerate(pills):
        x = px + i * (pw + 14)
        rounded(d, [x, py, x + pw, py + ph], 22, PANEL2, outline=GREEN)
        center_text(d, [x, py, x + pw, py + ph], text, f_pill, GREEN)

    d.text((760, 580), "github.com/hhhppzz/dsh-ai-permission-gate · MIT", font=f_foot, fill=MUTED)
    img.save(path)


def write_arch(path, cjk, fnt_path):
    img = Image.new("RGB", (AW, AH), BG)
    d = ImageDraw.Draw(img)
    grid(d, AW, AH)

    f_small = font(fnt_path, 18)
    f_box = font(fnt_path, 24)
    f_label = font(fnt_path, 20)

    d.text((40, 24), "系统控制架构" if cjk else "System Control architecture", font=f_box, fill=TEXT)

    blocks = (
        [
            ("AI 工具调用", 40, 80, 760, 64, CYAN),
            ("判定：权限表 / 层级 / 四开关", 40, 164, 760, 64, TEXT),
            ("授权：挡位 / 限时 / 按次 / 签名令牌", 40, 248, 760, 64, TEXT),
        ]
        if cjk
        else [
            ("AI tool call", 40, 80, 760, 64, CYAN),
            ("Check: policy table / level / four switches", 40, 164, 760, 64, TEXT),
            ("Grants: tier / timed / per-use / signed token", 40, 248, 760, 64, TEXT),
        ]
    )
    for text, x, y, w, h, color in blocks:
        rounded(d, [x, y, x + w, y + h], 14, PANEL, outline=GRID)
        center_text(d, [x, y, x + w, y + h], text, f_box, color)

    side = (
        [
            ("影子模式：只记账", 40, 344, 340, 56, GREEN),
            ("审计 / 基线", 400, 344, 400, 56, GREEN),
        ]
        if cjk
        else [
            ("Shadow mode → log only", 40, 344, 340, 56, GREEN),
            ("Audit / baseline", 400, 344, 400, 56, GREEN),
        ]
    )
    for text, x, y, w, h, color in side:
        rounded(d, [x, y, x + w, y + h], 14, PANEL2, outline=GREEN)
        center_text(d, [x, y, x + w, y + h], text, f_label, color)

    right = ("人工面板：点准 + 口令" if cjk else "Human panel: approve + key")
    rounded(d, [860, 120, 1240, 240], 16, PANEL, outline=CYAN)
    center_text(d, [860, 120, 1240, 240], right, f_box, CYAN)

    for y in (112, 196, 280):
        d.line([(800, y), (860, y)], fill=CYAN, width=3)
    d.text(
        (40, 428),
        "工具层守卫 · 不是 OS 沙箱" if cjk else "Tool-layer guard · not an OS sandbox",
        font=f_small,
        fill=MUTED,
    )
    img.save(path)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--font", default=None)
    ap.add_argument("--lang", choices=["zh", "en"], default=None)
    ap.add_argument("--out", default=str(Path(__file__).resolve().parent.parent / "assets"))
    args = ap.parse_args()
    fnt_path = find_font(args.font)
    if args.lang == "en":
        cjk = False
    elif args.lang == "zh":
        cjk = True
    else:
        cjk = bool(fnt_path and any(k in fnt_path.lower() for k in ("noto", "wqy", "cjk", "han", "zcool", "hei", "song")))
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    if not fnt_path:
        print("未找到字体，使用 Pillow 默认字体（英文）", file=sys.stderr)
    stem = "" if cjk else ".en"
    social = out / f"social-preview{stem}.png"
    arch = out / f"architecture{stem}.png"
    write_social(social, cjk, fnt_path or "")
    write_arch(arch, cjk, fnt_path or "")
    print("written:", social, arch, "cjk=", cjk)


if __name__ == "__main__":
    main()
