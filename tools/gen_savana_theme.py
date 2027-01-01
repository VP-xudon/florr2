#!/usr/bin/env python3
"""生成 Savana（热带草原）主题瓦片与示例地图。

输出（全部为纯色矢量 SVG，无渐变、无位图）：
  assets/static/tiles/savana_c_0..4.svg          枯黄草地（无缝花纹：圆形与莱诺三角形交替、大小不同）
  assets/static/tiles/savana_wall_{c,l,tl,tri}_0.svg  棕红色凹凸石头墙体（corner wangset 四件套）
  assets/static/tiles/savana_*.svg               花叶 / 墙体裂纹等装饰（19 种）
  assets/static/tiles/savana.tsj                 瓦片库（wangset + 碰撞多边形）
  assets/static/maps/savana.tmj                  40×40 示例地图

用法：python tools/gen_savana_theme.py [--art-only] [--with-map]
（当前口径只保留材质：默认只生成 SVG 与 savana.tsj；地图/传送门需 --with-map）
"""
from __future__ import annotations

import argparse
import base64
import gzip
import json
import math
import random
import struct
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TILES = ROOT / "assets" / "static" / "tiles"
MAPS = ROOT / "assets" / "static" / "maps"

# ---------------------------------------------------------------------------
# 调色板（纯色）
# ---------------------------------------------------------------------------
GROUND = "#d8b45c"
GROUND_D = "#cda34b"
GROUND_L = "#e0bd69"
GROUND_LL = "#e8cb7d"
GROUND_S = "#c39a43"
GROUND_INK = "#b78a38"

WALL = "#a8583e"
WALL_D = "#9a4c35"
WALL_DD = "#7c3a29"
WALL_L = "#b46347"
WALL_LL = "#c47556"
WALL_HI = "#cf8665"
MORTAR = "#642c20"
EDGE_DARK = "#54231a"

STRAW = "#d8b45b"
STRAW_L = "#e8c877"
STRAW_D = "#c1973f"
STRAW_DD = "#a0742e"
RUST = "#b3613a"
RUST_D = "#96492b"
RUST_DD = "#7a3a22"
RUST_L = "#cf8750"
TAN = "#dcb87a"
TAN_D = "#c2995a"
GREEN = "#7e9a3d"
GREEN_D = "#5d782f"
GREEN_L = "#9db552"
OLIVE = "#8c9a46"
ORANGE = "#e78a2e"
ORANGE_L = "#f3b352"
ORANGE_D = "#c76525"
RED = "#c9482f"
RED_D = "#a23625"
CREAM = "#f2e2b8"
CREAM_D = "#dcc48d"
CRACK = "#55231a"

SVG_HEAD = '<svg xmlns="http://www.w3.org/2000/svg" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 256 256">'


def fnum(v: float) -> str:
    s = f"{v:.2f}".rstrip("0").rstrip(".")
    return "0" if s in ("-0", "") else s


def path(d: str, fill: str = "none", stroke: str | None = None, sw: float | None = None,
         opacity: float | None = None, extra: str = "") -> str:
    attrs = [f'fill="{fill}"']
    if stroke:
        attrs.append(f'stroke="{stroke}"')
        if sw is not None:
            attrs.append(f'stroke-width="{fnum(sw)}"')
    if opacity is not None:
        attrs.append(f'opacity="{fnum(opacity)}"')
    if extra:
        attrs.append(extra)
    return f'<path {" ".join(attrs)} d="{d}"/>'


def write_svg(name: str, body: list[str], header: str = SVG_HEAD) -> None:
    text = header + "\n\t" + "\n\t".join(body) + "\n</svg>\n"
    (TILES / name).write_text(text, encoding="utf-8")


# ---------------------------------------------------------------------------
# 1. 地面：枯黄草地 + 圆形 / 莱诺三角形交替花纹（5 个变体，无缝）
# ---------------------------------------------------------------------------
def reuleaux_d(rv: float) -> str:
    """尖朝上的莱诺三角形：顶点到中心距离 rv；弧半径 = 边长 = sqrt(3)*rv。"""
    s = math.sqrt(3.0) * rv
    A = (0.0, -rv)
    B = (s / 2, rv / 2)
    C = (-s / 2, rv / 2)
    return (f"M{fnum(A[0])} {fnum(A[1])}L{fnum(B[0])} {fnum(B[1])}"
            f"A{fnum(s)} {fnum(s)} 0 0 1 {fnum(C[0])} {fnum(C[1])}"
            f"A{fnum(s)} {fnum(s)} 0 0 1 {fnum(A[0])} {fnum(A[1])}"
            f"A{fnum(s)} {fnum(s)} 0 0 1 {fnum(B[0])} {fnum(B[1])}Z")


def ribbon_path(fn, width: float, step: int = 8) -> str:
    xs = list(range(0, 257, step))
    top = [(x, fn(x)) for x in xs]
    bot = [(x, fn(x) + width) for x in xs]
    pts = top + bot[::-1]
    return "M" + "L".join(f"{fnum(x)} {fnum(y)}" for x, y in pts) + "Z"


def ground_svg(variant: int) -> str:
    """与官方 garden 草地同一路数：平涂底色 + 同色系轻微明暗的扁平图案，不叠阴影/草丝。

    图案：圆形与莱诺三角形按棋盘格交替，大小四种组合轮换（圆大 / 三角小 / 圆小 / 三角大），
    全部用与底色只差一点的枯黄色，铺满后无缝。
    """
    rnd = random.Random(1000 + variant * 37)
    # 与官方草地一致的“颜色略微变化”色阶
    C_BASE = "#d8b45c"
    C_L1 = "#dfbd69"   # 亮一档
    C_L2 = "#e3c272"   # 再亮一点（只给大图案的内芯）
    C_D1 = "#d1aa52"   # 暗一档
    C_D2 = "#cba44c"   # 再暗一点（大三角内芯）
    body: list[str] = [path("M0 0h256v256H0z", C_BASE)]

    # 4×4 超胞：形状按棋盘格交替；大小按 (圆大/三角小/圆小/三角大) 轮换
    table = [
        [("C", 1), ("T", 0), ("C", 0), ("T", 1)],
        [("T", 0), ("C", 1), ("T", 1), ("C", 0)],
        [("C", 0), ("T", 1), ("C", 1), ("T", 0)],
        [("T", 1), ("C", 0), ("T", 0), ("C", 1)],
    ]
    si, sj = variant % 4, (variant * 3 + 1) % 4
    cell = 64.0
    off = 32.0
    rots = [0, 9, -8, 13, -11, 6, 17, -5]

    def wrap_positions(cx: float, cy: float, margin: float = 34.0):
        xs = [0.0]
        ys = [0.0]
        if cx < margin:
            xs.append(256.0)
        if cx > 256 - margin:
            xs.append(-256.0)
        if cy < margin:
            ys.append(256.0)
        if cy > 256 - margin:
            ys.append(-256.0)
        return [(cx + dx, cy + dy) for dx in xs for dy in ys]

    for j in range(4):
        for i in range(4):
            shape, big = table[(i + si) % 4][(j + sj) % 4]
            cx = off + i * cell + rnd.uniform(-6.5, 6.5)
            cy = off + j * cell + rnd.uniform(-6.5, 6.5)
            if variant % 2 == 1:
                cx, cy = cy, cx  # 变体交替转置格点，五张不完全同构
            for px, py in wrap_positions(cx, cy):
                if shape == "C":
                    if big:
                        r = 21.5
                        els = [
                            f'<circle r="{fnum(r)}" fill="{C_L1}"/>',
                            f'<circle r="{fnum(r * 0.55)}" fill="{C_D1}"/>',
                            f'<circle r="{fnum(r * 0.24)}" fill="{C_L2}"/>',
                        ]
                    else:
                        r = 12.0
                        els = [
                            f'<circle r="{fnum(r)}" fill="{C_D1}"/>',
                            f'<circle r="{fnum(r * 0.46)}" fill="{C_L1}"/>',
                        ]
                    rot = 0
                else:
                    if big:
                        rv = 24.5
                        els = [
                            f'<path fill="{C_D1}" d="{reuleaux_d(rv)}"/>',
                            f'<path transform="scale(.62)" fill="{C_L1}" d="{reuleaux_d(rv)}"/>',
                            f'<path transform="scale(.28)" fill="{C_D2}" d="{reuleaux_d(rv)}"/>',
                        ]
                    else:
                        rv = 13.5
                        els = [
                            f'<path fill="{C_L1}" d="{reuleaux_d(rv)}"/>',
                            f'<path transform="scale(.48)" fill="{C_D1}" d="{reuleaux_d(rv)}"/>',
                        ]
                    rot = rots[(i * 3 + j * 5 + variant * 2) % len(rots)]
                rot_attr = f" rotate({rot})" if rot else ""
                body.append(f'<g transform="translate({fnum(px)} {fnum(py)}){rot_attr}">' + "".join(els) + "</g>")

    # 少量扁平草簇 / 草籽点（与 garden 草地上的零散小色块同密度，不再加任何线条细节）
    for _ in range(14):
        x = rnd.uniform(0, 256)
        y = rnd.uniform(0, 256)
        r = rnd.uniform(2.2, 4.2)
        col = rnd.choice([C_D1, C_L1, C_D2, C_L2])
        for px, py in wrap_positions(x, y, 8):
            body.append(f'<circle cx="{fnum(px)}" cy="{fnum(py)}" r="{fnum(r)}" fill="{col}"/>')
    # 几撮三叶小草（单一纯色，扁平剪影）
    for _ in range(7):
        x = rnd.uniform(0, 256)
        y = rnd.uniform(0, 256)
        col = rnd.choice([C_D1, C_L1, C_D2])
        for px, py in wrap_positions(x, y, 16):
            d = ("M0 0C-1 -6 -7 -10 -9 -16C-3 -13 0 -9 0 -5C1 -11 3 -15 6 -19C5 -12 4 -6 0 0Z"
                 "M0 0C5 -5 10 -7 15 -8C11 -4 7 -1 0 0Z")
            body.append(f'<path fill="{col}" d="{d}" transform="translate({fnum(px)} {fnum(py)})"/>')

    return SVG_HEAD + "\n\t" + "\n\t".join(body) + "\n</svg>\n"


# ---------------------------------------------------------------------------
# 2. 墙体：棕红色凹凸石头墙（corner wangset 四件套）
# ---------------------------------------------------------------------------
# 四件套共用的边界折线（凹凸不平的岩壁边缘）。端点固定：
#   顶边 (130,0)、底边 (130,256)、左边 (0,130)、右边 (256,130)
EDGE_L = [
    (130, 0), (137, 15), (131, 28), (143, 43), (136, 57), (129, 70), (139, 85),
    (146, 100), (137, 114), (131, 128), (140, 142), (147, 158), (136, 172),
    (128, 186), (137, 200), (142, 214), (132, 228), (128, 242), (130, 256),
]
EDGE_TL = [
    (130, 0), (139, 13), (133, 27), (141, 40), (136, 53), (144, 66), (147, 80),
    (140, 92), (145, 104), (136, 114), (125, 118), (120, 129), (108, 124),
    (100, 135), (88, 136), (80, 145), (67, 140), (58, 148), (45, 142),
    (34, 147), (23, 138), (11, 134), (0, 130),
]
EDGE_TRI = [
    (130, 0), (136, 14), (129, 27), (136, 41), (128, 55), (135, 69), (132, 82),
    (140, 94), (148, 103), (155, 116), (166, 113), (175, 124), (187, 122),
    (197, 132), (209, 130), (219, 139), (231, 134), (243, 140), (256, 130),
]


def wall_region_path(kind: str) -> str:
    if kind == "l":
        pts = EDGE_L + [(0, 256), (0, 0)]
    elif kind == "tl":
        pts = EDGE_TL + [(0, 0)]
    elif kind == "tri":
        pts = EDGE_TRI + [(256, 256), (0, 256), (0, 0)]
    else:
        return "M0 0h256v256H0z"
    return "M" + "L".join(f"{fnum(x)} {fnum(y)}" for x, y in pts) + "Z"


def wall_boundary_path(kind: str) -> str:
    pts = {"l": EDGE_L, "tl": EDGE_TL, "tri": EDGE_TRI}[kind]
    return "M" + "L".join(f"{fnum(x)} {fnum(y)}" for x, y in pts)


def wall_stone_pattern() -> list[str]:
    """整张 256×256 的石头砌块纹理（周期性：横竖都能无缝平铺）。"""
    rnd = random.Random(77)
    out: list[str] = [path("M0 0h256v256H0z", MORTAR)]
    # 4 行石块；每行宽度和 = 256（横竖接缝都落在周期边界上）
    row_widths = [
        [72, 54, 66, 64],
        [58, 78, 52, 68],
        [68, 48, 74, 66],
        [54, 66, 60, 76],
    ]
    fills = [WALL, WALL_D, WALL_L, "#a15339", "#ad5c41"]
    gap = 5.0
    for r, widths in enumerate(row_widths):
        y0 = r * 64.0
        y1 = (r + 1) * 64.0
        x = 0.0
        for w in widths:
            x0, x1 = x, x + w
            x += w
            # 轻微抖动的圆角石块（同色描边 + round join 把尖角磨圆）
            j = lambda a=4.2: rnd.uniform(-a, a)
            pts = [
                (x0 + gap + j(), y0 + gap + j()),
                ((x0 + x1) / 2, y0 + gap + j(3.4)),
                (x1 - gap + j(), y0 + gap + j()),
                (x1 - gap + j(), (y0 + y1) / 2 + j(3.4)),
                (x1 - gap + j(), y1 - gap + j()),
                ((x0 + x1) / 2, y1 - gap + j(3.4)),
                (x0 + gap + j(), y1 - gap + j()),
                (x0 + gap + j(), (y0 + y1) / 2 + j(3.4)),
            ]
            fill = fills[rnd.randrange(len(fills))]
            d = "M" + "L".join(f"{fnum(px)} {fnum(py)}" for px, py in pts) + "Z"
            out.append(f'<path fill="{fill}" stroke="{fill}" stroke-width="7" d="{d}"/>')
            # 上沿受光、下沿压暗（两层纯色叠加）
            hi = rnd.choice([WALL_LL, WALL_HI, WALL_LL])
            out.append(f'<path fill="none" stroke="{hi}" stroke-width="4" opacity=".85" '
                       f'd="M{fnum(x0 + gap + 8)} {fnum(y0 + gap + 6)}L{fnum(x1 - gap - 8)} {fnum(y0 + gap + 6)}"/>')
            out.append(f'<path fill="none" stroke="{WALL_DD}" stroke-width="4.5" opacity=".55" '
                       f'd="M{fnum(x0 + gap + 9)} {fnum(y1 - gap - 5)}L{fnum(x1 - gap - 9)} {fnum(y1 - gap - 5)}"/>')
            # 石面细裂纹 / 麻点
            if rnd.random() < 0.62:
                cx = (x0 + x1) / 2 + rnd.uniform(-8, 8)
                cy = (y0 + y1) / 2 + rnd.uniform(-5, 5)
                d2 = (f"M{fnum(cx - 9)} {fnum(cy - 4)}l6 5-4 6 7 4")
                out.append(f'<path fill="none" stroke="{WALL_DD}" stroke-width="2.4" opacity=".7" d="{d2}"/>')
            if rnd.random() < 0.5:
                cx = (x0 + x1) / 2 + rnd.uniform(-10, 10)
                cy = (y0 + y1) / 2 + rnd.uniform(-4, 8)
                out.append(f'<ellipse cx="{fnum(cx)}" cy="{fnum(cy)}" rx="3.4" ry="2.3" fill="{WALL_DD}" opacity=".5"/>')
                out.append(f'<circle cx="{fnum(cx - 1)}" cy="{fnum(cy - 0.8)}" r="1.2" fill="{WALL_HI}" opacity=".7"/>')
    # 散落的小碎石（填补灰缝，让墙面不那么规整）
    for _ in range(9):
        cx, cy = rnd.uniform(6, 250), rnd.uniform(6, 250)
        rx, ry = rnd.uniform(3.2, 5.4), rnd.uniform(2.2, 3.6)
        col = rnd.choice([WALL_L, WALL_LL, WALL_D])
        out.append(f'<ellipse cx="{fnum(cx)}" cy="{fnum(cy)}" rx="{fnum(rx)}" ry="{fnum(ry)}" fill="{col}" opacity=".9"/>')
    return out


def wall_svg(kind: str) -> str:
    body: list[str] = []
    pattern = wall_stone_pattern()
    if kind == "c":
        body.extend(pattern)
        # 整块墙也加两道贯穿裂纹，避免大面积重复显得死板
        body.append(f'<path fill="none" stroke="{WALL_DD}" stroke-width="3" opacity=".55" d="M74 66l12 10-6 12 14 9-5 11"/>')
        body.append(f'<path fill="none" stroke="{WALL_DD}" stroke-width="3" opacity=".55" d="M186 166l-11 12 8 10-13 10 4 11"/>')
        return SVG_HEAD + "\n\t" + "\n\t".join(body) + "\n</svg>\n"

    clip_id = f"wall-{kind}"
    region = wall_region_path(kind)
    boundary = wall_boundary_path(kind)
    body.append(f'<defs><clipPath id="{clip_id}"><path d="{region}"/></clipPath></defs>')
    inner: list[str] = list(pattern)
    # 边缘内侧：暗部压边 + 受光倒角
    inner.append(f'<path fill="none" stroke="{MORTAR}" stroke-width="18" opacity=".42" d="{boundary}"/>')
    inner.append(f'<path fill="none" stroke="{WALL_HI}" stroke-width="7" opacity=".9" d="{boundary}"/>')
    body.append(f'<g clip-path="url(#{clip_id})">' + "".join(inner) + "</g>")
    # 外侧深色轮廓线（凹凸边缘）
    body.append(f'<path fill="none" stroke="{EDGE_DARK}" stroke-width="6.5" d="{boundary}"/>')
    # 崩落在墙根外的小碎石
    chips = {
        "l": [(160, 96, 5), (154, 198, 4), (162, 152, 3)],
        "tl": [(154, 112, 4.5), (118, 156, 3.6)],
        "tri": [(108, 62, 4.2), (196, 96, 3.4), (86, 84, 3)],
    }[kind]
    for cx, cy, r in chips:
        body.append(f'<path fill="{WALL_D}" d="M{cx - r} {cy}l{r} {-r * 0.8} {r * 0.9} {r * 0.5} {-r * 0.3} {r}Z"/>')
    return SVG_HEAD + "\n\t" + "\n\t".join(body) + "\n</svg>\n"


# ---------------------------------------------------------------------------
# 3. 花叶 / 墙体装饰（19 种）
# ---------------------------------------------------------------------------
def blade_d(x0: float, y0: float, x1: float, y1: float, w: float, bend: float = 0.0) -> str:
    """从 (x0,y0) 到叶尖 (x1,y1) 的弯曲草叶 / 厚叶；bend 为侧向弯曲量。

    两侧控制点各自向外撑开，叶片中段保持宽度、只向叶尖收拢，不会从根部就细成一条线。
    """
    dx, dy = x1 - x0, y1 - y0
    ln = math.hypot(dx, dy) or 1.0
    px, py = -dy / ln, dx / ln
    c1px, c1py = x0 + dx * 0.22 + px * (bend * 0.2 + w * 0.42), y0 + dy * 0.22 + py * (bend * 0.2 + w * 0.42)
    c2px, c2py = x0 + dx * 0.68 + px * (bend + w * 0.18), y0 + dy * 0.68 + py * (bend + w * 0.18)
    c1mx, c1my = x0 + dx * 0.22 + px * (bend * 0.2 - w * 0.42), y0 + dy * 0.22 + py * (bend * 0.2 - w * 0.42)
    c2mx, c2my = x0 + dx * 0.68 + px * (bend - w * 0.18), y0 + dy * 0.68 + py * (bend - w * 0.18)
    ax, ay = x0 + px * w / 2, y0 + py * w / 2
    bx, by = x0 - px * w / 2, y0 - py * w / 2
    return (f"M{fnum(ax)} {fnum(ay)}C{fnum(c1px)} {fnum(c1py)} {fnum(c2px)} {fnum(c2py)} {fnum(x1)} {fnum(y1)}"
            f"C{fnum(c2mx)} {fnum(c2my)} {fnum(c1mx)} {fnum(c1my)} {fnum(bx)} {fnum(by)}Z")


def oval_leaf(x: float, y: float, length: float, width: float, rot: float,
              fill: str, vein: str, highlight: str | None = None) -> str:
    """以 (x,y) 为叶柄端、朝上（rot 顺时针）的椭圆叶。"""
    w = width
    l = length
    d = (f"M0 0C{fnum(w)} {fnum(-l * 0.2)} {fnum(w * 0.92)} {fnum(-l * 0.7)} 0 {fnum(-l)}"
         f"C{fnum(-w * 0.92)} {fnum(-l * 0.7)} {fnum(-w)} {fnum(-l * 0.2)} 0 0Z")
    els = [f'<path fill="{fill}" d="{d}"/>']
    if highlight:
        els.append(f'<path fill="{highlight}" d="M0 {fnum(-l * 0.14)}C{fnum(w * 0.42)} {fnum(-l * 0.3)} '
                   f'{fnum(w * 0.4)} {fnum(-l * 0.62)} 0 {fnum(-l * 0.86)}Z"/>')
    els.append(f'<path fill="none" stroke="{vein}" stroke-width="{fnum(max(2.2, w * 0.1))}" '
               f'd="M0 {fnum(-l * 0.06)}L0 {fnum(-l * 0.9)}"/>')
    for k in (0.3, 0.5, 0.7):
        yy = -l * k
        els.append(f'<path fill="none" stroke="{vein}" stroke-width="{fnum(max(1.8, w * 0.075))}" '
                   f'd="M0 {fnum(yy)}q{fnum(w * 0.42)} {fnum(-l * 0.05)} {fnum(w * 0.62)} {fnum(-l * 0.16)}"/>')
    return f'<g transform="translate({fnum(x)} {fnum(y)}) rotate({fnum(rot)})">' + "".join(els) + "</g>"


def svg_dry_leaf() -> str:
    b: list[str] = []
    b.append(path("M86 208C78 176 98 138 132 104C156 78 186 56 218 38C216 72 208 108 188 142"
                  "C168 176 132 204 96 212C90 213 87 211 86 208Z", RUST))
    b.append(path("M104 164C122 132 152 102 188 72C180 96 166 124 148 148C136 164 122 176 108 182Z", RUST_L))
    b.append(path("M116 184C130 190 144 200 150 206C138 204 122 198 110 192Z", RUST_D))
    b.append(path("M92 206C120 164 158 116 212 44", "none", RUST_DD, 5))
    for d in ["M120 166C138 166 150 172 162 184", "M142 132C160 132 174 140 186 154",
              "M164 100C180 100 192 108 200 122", "M110 190C120 174 126 160 128 150"]:
        b.append(path(d, "none", RUST_DD, 4))
    b.append(f'<ellipse cx="156" cy="130" rx="7" ry="4" fill="{RUST_DD}" opacity=".55" transform="rotate(-36 156 130)"/>')
    b.append(path("M198 58C204 54 208 50 214 44C210 52 206 58 202 64Z", STRAW_D))
    return SVG_HEAD + "\n\t" + "\n\t".join(b) + "\n</svg>\n"


def svg_leaf_litter() -> str:
    b: list[str] = []
    b.append(oval_leaf(64, 172, 122, 44, -34, RUST, RUST_DD, RUST_L))
    b.append(oval_leaf(154, 94, 96, 34, 64, STRAW_D, STRAW_DD, STRAW_L))
    b.append(oval_leaf(180, 196, 74, 28, 122, RUST_D, RUST_DD, RUST_L))
    b.append(oval_leaf(72, 98, 70, 27, -106, TAN, TAN_D))
    for cx, cy, r in [(102, 222, 3.2), (196, 62, 2.6), (42, 126, 2.4), (214, 158, 3.0), (132, 60, 2.2)]:
        b.append(f'<circle cx="{cx}" cy="{cy}" r="{r}" fill="{STRAW_D}"/>')
    return SVG_HEAD + "\n\t" + "\n\t".join(b) + "\n</svg>\n"


def svg_leaf_skeleton() -> str:
    b: list[str] = []
    SKEL_L = "#efd89f"
    SKEL_D = "#b5873f"
    # 主脉：深色衬底 + 浅色叶脉，在枯草地上也能看清
    b.append(path("M96 202C124 158 160 104 208 46", "none", SKEL_D, 11))
    b.append(path("M96 202C124 158 160 104 208 46", "none", SKEL_L, 7))
    ribs = [
        ("M112 180Q94 172 82 158", "M112 180Q132 186 150 178"),
        ("M128 156Q110 146 96 132", "M128 156Q148 160 166 150"),
        ("M146 130Q130 118 116 104", "M146 130Q166 134 184 122"),
        ("M164 104Q150 90 138 76", "M164 104Q182 108 198 94"),
        ("M182 80Q170 66 160 52", "M182 80Q196 84 208 66"),
        ("M196 60Q188 46 180 34", "M196 60Q206 62 214 44"),
    ]
    for a, c in ribs:
        for d in (a, c):
            b.append(path(d, "none", SKEL_D, 7.5, 0.55))
            b.append(path(d, "none", SKEL_L, 5))
    # 残存叶膜（深色描边 + 暖色填充）
    for d, col in [
        ("M82 158Q96 166 106 174Q94 180 82 168Z", STRAW_D),
        ("M166 150Q176 140 182 126Q186 142 174 154Z", RUST_L),
        ("M116 104Q126 114 138 122Q124 124 112 112Z", TAN_D),
        ("M198 94Q204 80 206 64Q212 80 204 96Z", STRAW_D),
        ("M160 52Q170 60 176 70Q164 66 156 56Z", RUST_L),
    ]:
        b.append(path(d, col, RUST_DD, 2.6, 0.8))
    for cx, cy, r in [(150, 108, 2.6), (108, 136, 2.4), (184, 148, 2.8), (128, 78, 2.2), (74, 186, 2.4)]:
        b.append(f'<circle cx="{cx}" cy="{cy}" r="{r}" fill="{RUST_DD}" opacity=".55"/>')
    return SVG_HEAD + "\n\t" + "\n\t".join(b) + "\n</svg>\n"


def svg_acacia_sprig() -> str:
    """俯视：贴地平铺的金合欢羽状复叶簇（5 条羽叶从中心放射，无茎无根）。"""
    b: list[str] = []
    rnd = random.Random(5)
    cols = [GREEN_L, GREEN, OLIVE, GREEN_L, GREEN]
    cx, cy = 128.0, 128.0
    fronds = [(-92, 94, 0.22), (-24, 86, -0.26), (40, 78, 0.24), (106, 82, -0.22), (172, 72, 0.22), (234, 82, -0.24)]
    for ang_deg, ln, bend in fronds:
        ang = math.radians(ang_deg)
        # 羽叶中轴：从中心向外的二次曲线，略微侧弯
        ux, uy = math.cos(ang), math.sin(ang)
        px, py = -uy, ux
        ex, ey = cx + ux * ln, cy + uy * ln
        cxx, cyy = cx + ux * ln * 0.5 + px * ln * bend, cy + uy * ln * 0.5 + py * ln * bend
        b.append(path(f"M{fnum(cx)} {fnum(cy)}Q{fnum(cxx)} {fnum(cyy)} {fnum(ex)} {fnum(ey)}", "none", GREEN_D, 3.8))
        n = 8
        for k in range(n):
            u = (k + 0.72) / n
            mu = 1 - u
            qx = mu * mu * cx + 2 * mu * u * cxx + u * u * ex
            qy = mu * mu * cy + 2 * mu * u * cyy + u * u * ey
            tx = 2 * mu * (cxx - cx) + 2 * u * (ex - cxx)
            ty = 2 * mu * (cyy - cy) + 2 * u * (ey - cyy)
            ta = math.atan2(ty, tx)
            for s2 in (-1, 1):
                la = ta + s2 * math.radians(54)
                ox = qx + math.cos(la) * 6.0
                oy = qy + math.sin(la) * 6.0
                dry = (ang_deg > 150 or ang_deg < -60) and k > 6 and rnd.random() < 0.55
                col = STRAW_D if dry else cols[rnd.randrange(len(cols))]
                rot = math.degrees(la) + 90
                b.append(f'<ellipse cx="{fnum(ox)}" cy="{fnum(oy)}" rx="7.6" ry="3.3" fill="{col}" '
                         f'transform="rotate({fnum(rot)} {fnum(ox)} {fnum(oy)})"/>')
        for s2 in (-1, 1):
            la = math.atan2(ey - cyy, ex - cxx) + s2 * math.radians(32)
            ox, oy = ex + math.cos(la) * 5, ey + math.sin(la) * 5
            b.append(f'<ellipse cx="{fnum(ox)}" cy="{fnum(oy)}" rx="5.8" ry="3" fill="{GREEN_L}" '
                     f'transform="rotate({fnum(math.degrees(la) + 90)} {fnum(ox)} {fnum(oy)})"/>')
    b.append(f'<circle cx="{fnum(cx)}" cy="{fnum(cy)}" r="8" fill="{GREEN_D}"/>')
    b.append(f'<circle cx="{fnum(cx)}" cy="{fnum(cy)}" r="4" fill="{GREEN_L}"/>')
    return SVG_HEAD + "\n\t" + "\n\t".join(b) + "\n</svg>\n"


def svg_straw_patch() -> str:
    """俯视：枯草地里一块不明显的枯草色块（只用地面同色系，无描边、无茎叶）。"""
    b: list[str] = []
    b.append(path("M44 138C40 110 68 88 100 92C124 76 166 88 180 112C206 128 202 162 176 176"
                  "C160 196 118 200 94 186C66 192 42 168 44 138Z", "#d3ac55"))
    b.append(path("M76 132C76 114 100 104 122 110C144 102 168 114 166 134C174 152 156 168 136 164"
                  "C120 176 94 170 86 156C74 150 72 140 76 132Z", "#dcb964"))
    b.append(path("M104 146C112 136 132 134 148 140C158 146 152 156 138 156C122 160 106 156 104 146Z", "#d5af57"))
    # 几根压平的枯草短笔触（和地面草色只差一点）
    for d, col, w in [
        ("M88 120q14-8 28-4", "#cfa74f", 4.5), ("M132 98q10 2 18 8", "#cfa74f", 4),
        ("M154 144q8 4 10 12", "#cfa74f", 4.5), ("M82 158q12 4 24 0", "#c9a24b", 4),
        ("M112 126q8-6 18-2", "#e2c06f", 4), ("M138 162q10-2 16-8", "#e2c06f", 4),
        ("M62 148q8-4 16-2", "#e0be6b", 4),
    ]:
        b.append(path(d, "none", col, w))
    for cx, cy, r in [(118, 108, 2.6), (164, 128, 2.4), (96, 170, 2.4), (186, 156, 2.2)]:
        b.append(f'<circle cx="{cx}" cy="{cy}" r="{r}" fill="#cfa74f"/>')
    return SVG_HEAD + "\n\t" + "\n\t".join(b) + "\n</svg>\n"


def svg_flower_bud() -> str:
    """俯视：单个闭合花骨朵（外圈萼片 + 层层包裹的螺旋花瓣，无茎无叶）。"""
    b: list[str] = []
    cx, cy = 128.0, 128.0
    # 外圈 5 枚绿色萼片
    sepal = "M0 -8C16 -24 14 -58 0 -84C-14 -58 -16 -24 0 -8Z"
    for i in range(5):
        ang = i * 72 - 90
        b.append(f'<g transform="translate({fnum(cx)} {fnum(cy)}) rotate({ang})">'
                 f'<path fill="{GREEN_D}" d="{sepal}"/>'
                 f'<path fill="none" stroke="{GREEN_L}" stroke-width="3" opacity=".75" d="M0 -20L0 -70"/></g>')
    # 花瓣：由外向内一层层旋转包裹
    petal = "M0 -6C16 -16 22 -40 0 -68C-22 -40 -16 -16 0 -6Z"
    layers = [(5, 34, 0.94, RED), (4, 26, 0.84, "#d65a34"), (3, 40, 0.74, ORANGE), (2, 10, 0.66, ORANGE_L)]
    for n, off, sc, col in layers:
        for i in range(n):
            ang = off + i * 360 / n
            b.append(f'<g transform="translate({fnum(cx)} {fnum(cy)}) rotate({fnum(ang)}) scale({sc})">'
                     f'<path fill="{col}" d="{petal}"/></g>')
    b.append(f'<circle cx="{fnum(cx)}" cy="{fnum(cy)}" r="9" fill="{RUST_DD}"/>')
    b.append(f'<circle cx="{fnum(cx - 2)}" cy="{fnum(cy - 2)}" r="3.4" fill="{ORANGE_L}"/>')
    return SVG_HEAD + "\n\t" + "\n\t".join(b) + "\n</svg>\n"


def svg_worn_trace() -> str:
    """俯视：草地上不明显的拖痕 / 倒伏草痕（低对比纯色，无立体物）。"""
    b: list[str] = []
    # 两条并行的倒伏草带
    b.append(path("M36 182Q92 156 130 120T220 68", "none", "#d2ab53", 18))
    b.append(path("M58 208Q112 180 152 142T224 98", "none", "#ddba66", 13))
    b.append(path("M72 186Q120 162 152 130T212 88", "none", "#cfa74f", 6))
    # 沿拖痕压出的浅椭圆印
    for x, y, rot in [(66, 172, -28), (96, 158, -32), (126, 136, -38), (154, 108, -40),
                      (180, 92, -30), (104, 190, -30), (138, 168, -38), (172, 140, -36), (198, 118, -32)]:
        b.append(f'<ellipse cx="{x}" cy="{y}" rx="10" ry="5" fill="#cda64e" transform="rotate({rot} {x} {y})"/>')
        b.append(f'<ellipse cx="{x - 1}" cy="{y - 1.5}" rx="5.5" ry="2.4" fill="#d8b45c" transform="rotate({rot} {x} {y})"/>')
    # 零星草籽点
    for x, y, r in [(82, 142, 2.6), (148, 176, 2.4), (200, 74, 2.8), (116, 112, 2.2), (176, 156, 2.2)]:
        b.append(f'<circle cx="{x}" cy="{y}" r="{r}" fill="#d1aa52"/>')
    return SVG_HEAD + "\n\t" + "\n\t".join(b) + "\n</svg>\n"


def svg_flame_lily() -> str:
    """俯视：单朵火焰百合花头（6 枚反卷花瓣呈放射状，中心雄蕊；无茎无根叶）。"""
    b: list[str] = []
    cx, cy = 128.0, 128.0
    petal = ("M0 -12C-19 -24 -31 -44 -22 -62C-15 -76 -33 -87 -21 -101"
             "C-3 -94 18 -80 20 -60C22 -40 14 -22 0 -12Z")
    for i in range(6):
        ang = i * 60
        col = RED if i % 2 == 0 else "#d65a34"
        sc = 0.93 if i % 2 == 0 else 1.0
        b.append(f'<g transform="translate({fnum(cx)} {fnum(cy)}) rotate({ang}) scale({sc})">'
                 f'<path fill="{col}" d="{petal}"/>'
                 f'<path fill="none" stroke="{ORANGE_L}" stroke-width="4" opacity=".9" d="M0 -24C-8 -40 -8 -60 0 -84"/>'
                 f'<path fill="none" stroke="{ORANGE}" stroke-width="2.6" opacity=".85" d="M-7 -32C-14 -46 -12 -62 -18 -78"/>'
                 f'<path fill="none" stroke="{ORANGE}" stroke-width="2.2" opacity=".7" d="M8 -30C14 -44 13 -56 17 -66"/>'
                 f'</g>')
    # 6 枚雄蕊从花心向外放射
    for i in range(6):
        a = math.radians(30 + i * 60)
        ux, uy = math.cos(a), math.sin(a)
        b.append(f'<path fill="none" stroke="{ORANGE_L}" stroke-width="4" '
                 f'd="M{fnum(cx + ux * 14)} {fnum(cy + uy * 14)}L{fnum(cx + ux * 44)} {fnum(cy + uy * 44)}"/>')
        b.append(f'<ellipse cx="{fnum(cx + ux * 48)}" cy="{fnum(cy + uy * 48)}" rx="6.5" ry="3.6" fill="{RUST_DD}" '
                 f'transform="rotate({fnum(math.degrees(a) + 90)} {fnum(cx + ux * 48)} {fnum(cy + uy * 48)})"/>')
    b.append(f'<circle cx="{fnum(cx)}" cy="{fnum(cy)}" r="16" fill="{GREEN_D}"/>')
    b.append(f'<circle cx="{fnum(cx)}" cy="{fnum(cy)}" r="9.5" fill="{ORANGE}"/>')
    b.append(f'<circle cx="{fnum(cx)}" cy="{fnum(cy)}" r="4" fill="{ORANGE_L}"/>')
    return SVG_HEAD + "\n\t" + "\n\t".join(b) + "\n</svg>\n"


def svg_aloe() -> str:
    """俯视：贴地莲座状芦荟（厚叶从中心分层放射；无茎、无花序）。"""
    b: list[str] = []
    cx, cy = 128.0, 128.0

    def leaf(r: float, w: float, fill: str, mid: str, dots: bool):
        d = (f"M0 0C{fnum(-w * 0.52)} {fnum(-r * 0.22)} {fnum(-w * 0.44)} {fnum(-r * 0.62)} 0 {fnum(-r)}"
             f"C{fnum(w * 0.44)} {fnum(-r * 0.62)} {fnum(w * 0.52)} {fnum(-r * 0.22)} 0 0Z")
        els = [f'<path fill="{fill}" d="{d}"/>',
               f'<path fill="none" stroke="{mid}" stroke-width="2.6" opacity=".45" '
               f'd="M0 {fnum(-r * 0.12)}L0 {fnum(-r * 0.84)}"/>']
        if dots:
            for t, f in ((0.36, 0.43), (0.54, 0.38), (0.72, 0.28)):
                for sgn in (-1, 1):
                    els.append(f'<circle cx="{fnum(sgn * w * f)}" cy="{fnum(-r * t)}" r="2.1" fill="{CREAM_D}" opacity=".7"/>')
        return "".join(els)

    layers = [
        (8, 0.0, 104, 34, GREEN_D, "#4e6826", True),
        (7, 25.7, 86, 32, GREEN, GREEN_D, True),
        (6, 0.0, 64, 28, GREEN_L, GREEN_D, False),
        (5, 36.0, 42, 22, "#b4c968", GREEN_D, False),
    ]
    for n, off, r, w, fill, mid, dots in layers:
        for i in range(n):
            ang = off + i * 360 / n
            b.append(f'<g transform="translate({fnum(cx)} {fnum(cy)}) rotate({fnum(ang)})">'
                     + leaf(r, w, fill, mid, dots) + '</g>')
    b.append(f'<circle cx="{fnum(cx)}" cy="{fnum(cy)}" r="10" fill="{GREEN_D}"/>')
    b.append(f'<circle cx="{fnum(cx)}" cy="{fnum(cy)}" r="5" fill="{GREEN_L}"/>')
    return SVG_HEAD + "\n\t" + "\n\t".join(b) + "\n</svg>\n"


def svg_thorn_twig() -> str:
    b: list[str] = []
    # 枝干
    b.append(path("M34 212C76 192 102 160 128 130C152 102 178 86 214 70", "none", RUST_DD, 9))
    b.append(path("M104 156C118 140 130 120 142 96", "none", RUST_DD, 7))
    b.append(path("M150 110C168 116 184 124 198 138", "none", RUST_DD, 6))
    b.append(path("M76 190C92 184 106 180 120 180", "none", RUST_DD, 5))

    def thorn(x, y, ang_deg, ln=17, w=9):
        a = math.radians(ang_deg)
        tx, ty = x + math.cos(a) * ln, y + math.sin(a) * ln
        px, py = -math.sin(a) * w / 2, math.cos(a) * w / 2
        d = f"M{fnum(x + px)} {fnum(y + py)}L{fnum(tx)} {fnum(ty)}L{fnum(x - px)} {fnum(y - py)}Z"
        return path(d, CREAM)

    for x, y, a in [(62, 199, -116), (62, 199, 64), (88, 181, -98), (96, 168, 70),
                    (114, 148, -128), (122, 140, 48), (144, 108, -84), (154, 98, 30),
                    (178, 84, -112), (190, 76, 58), (130, 128, -22), (168, 124, 20)]:
        b.append(thorn(x, y, a, 16 if x < 150 else 15, 8.5))
    # 小叶
    for x, y, L, W, rot, fill, vein in [
        (104, 152, 44, 21, -66, GREEN_L, GREEN_D), (136, 118, 40, 19, 34, OLIVE, GREEN_D),
        (174, 98, 42, 20, -42, GREEN, GREEN_D), (194, 132, 38, 18, 104, GREEN_L, GREEN_D),
        (82, 186, 40, 19, 62, OLIVE, GREEN_D), (204, 76, 36, 17, 28, GREEN_L, GREEN_D),
    ]:
        b.append(oval_leaf(x, y, L, W, rot, fill, vein))
    return SVG_HEAD + "\n\t" + "\n\t".join(b) + "\n</svg>\n"


def svg_white_blooms() -> str:
    """俯视：贴地的一丛小白花（5 朵五瓣星花 + 少量小叶，无茎）。"""
    b: list[str] = []
    # 底层小叶：从花丛中心向外铺开
    for L, W, rot, fill, vein in [
        (66, 26, -152, GREEN_D, GREEN), (64, 26, -28, GREEN, GREEN_D),
        (58, 24, -112, GREEN_L, GREEN_D), (56, 22, -68, GREEN_D, GREEN),
        (50, 20, 160, GREEN, GREEN_D), (48, 20, 20, GREEN_L, GREEN_D),
        (42, 18, 72, GREEN, GREEN_D), (42, 18, 118, GREEN_D, GREEN),
    ]:
        b.append(oval_leaf(128, 128, L, W, rot, fill, vein))

    def flower(cx, cy, r):
        els = []
        for i in range(5):
            ang = i * 72 + 8
            petal = (f"M0 -2C{fnum(-r * 0.42)} {fnum(-r * 0.26)} {fnum(-r * 0.44)} {fnum(-r * 0.82)} 0 {fnum(-r)}"
                     f"C{fnum(r * 0.44)} {fnum(-r * 0.82)} {fnum(r * 0.42)} {fnum(-r * 0.26)} 0 -2Z")
            els.append(f'<g transform="translate({cx} {cy}) rotate({fnum(ang)})">'
                       f'<path fill="{CREAM}" stroke="{CREAM_D}" stroke-width="2.5" d="{petal}"/></g>')
        els.append(f'<circle cx="{cx}" cy="{cy}" r="{fnum(r * 0.3)}" fill="{ORANGE}"/>')
        els.append(f'<circle cx="{cx}" cy="{cy}" r="{fnum(r * 0.13)}" fill="{ORANGE_D}"/>')
        return "".join(els)

    b.append(flower(84, 86, 30))
    b.append(flower(142, 66, 23))
    b.append(flower(176, 118, 31))
    b.append(flower(104, 148, 27))
    b.append(flower(156, 168, 22))
    # 一枚未开的小花苞（俯视：萼片包着奶白花尖）
    b.append(f'<circle cx="70" cy="142" r="11" fill="{GREEN_D}"/>')
    b.append(f'<circle cx="70" cy="142" r="7.5" fill="{CREAM}"/>')
    b.append(f'<circle cx="70" cy="142" r="3" fill="{ORANGE}"/>')
    return SVG_HEAD + "\n\t" + "\n\t".join(b) + "\n</svg>\n"


def svg_baobab_leaf() -> str:
    """俯视：一片掌状复叶（5 枚小叶从同一点放射，无叶柄 / 茎）。"""
    b: list[str] = []
    cx, cy = 128.0, 132.0
    specs = [
        (84, 30, -150, GREEN, GREEN_D), (84, 30, -30, GREEN, GREEN_D),
        (98, 32, -122, GREEN_L, GREEN_D), (98, 32, -58, GREEN_L, GREEN_D),
        (112, 36, -90, OLIVE, GREEN_D),
    ]
    for L, W, rot, fill, vein in specs:
        b.append(oval_leaf(cx, cy, L, W, rot, fill, vein, STRAW_D if fill == OLIVE else None))
    b.append(f'<circle cx="{fnum(cx)}" cy="{fnum(cy)}" r="6.5" fill="{RUST_DD}"/>')
    b.append(f'<circle cx="{fnum(cx - 1.5)}" cy="{fnum(cy - 1.5)}" r="2.4" fill="{RUST_L}"/>')
    return SVG_HEAD + "\n\t" + "\n\t".join(b) + "\n</svg>\n"


def _crack_path(pts, color, width, ox=0.0, oy=0.0, opacity=None):
    d = "M" + "L".join(f"{fnum(x + ox)} {fnum(y + oy)}" for x, y in pts)
    return path(d, "none", color, width, opacity, 'stroke-linejoin="miter" stroke-linecap="round"')


def svg_wall_crack() -> str:
    b: list[str] = []
    main = [(118, 12), (127, 40), (116, 64), (133, 92), (122, 118), (138, 146), (128, 174), (142, 200), (134, 224), (141, 248)]
    branches = [
        [(133, 92), (154, 104), (160, 124), (176, 136)],
        [(128, 174), (108, 188), (100, 206), (84, 214)],
        [(127, 40), (104, 52), (96, 44)],
        [(142, 200), (160, 208), (166, 224)],
    ]
    for pts, w in [(main, 8.5)] + [(br, 6.5) for br in branches]:
        b.append(_crack_path(pts, WALL_HI, w, 3, 2.4, 0.9))
    for pts, w in [(main, 5.2)] + [(br, 3.8) for br in branches]:
        b.append(_crack_path(pts, CRACK, w))
    for cx, cy, r in [(148, 82, 4), (104, 162, 3.4), (152, 188, 3), (122, 54, 2.6), (172, 150, 2.8)]:
        b.append(f'<path fill="{WALL_LL}" d="M{cx - r} {cy}l{r} {-r * 0.7} {r * 0.8} {r * 0.5} {-r * 0.4} {r}Z"/>')
    return SVG_HEAD + "\n\t" + "\n\t".join(b) + "\n</svg>\n"


def svg_wall_crack_fork() -> str:
    b: list[str] = []
    main = [(128, 222), (122, 190), (132, 162), (124, 132), (128, 118)]
    left = [(124, 132), (104, 108), (94, 82), (74, 58)]
    right = [(128, 118), (148, 96), (164, 72), (188, 48)]
    left2 = [(104, 108), (84, 102), (72, 88)]
    right2 = [(148, 96), (170, 98), (186, 90)]
    small = [[(40, 196), (58, 178), (66, 160)], [(204, 208), (190, 190), (194, 170), (182, 156)]]
    for pts, w in [(main, 8), (left, 7), (right, 7), (left2, 5.5), (right2, 5.5)] + [(s, 5) for s in small]:
        b.append(_crack_path(pts, WALL_HI, w + 3, 3, 2.2, 0.9))
    for pts, w in [(main, 5), (left, 4.4), (right, 4.4), (left2, 3.4), (right2, 3.4)] + [(s, 3.2) for s in small]:
        b.append(_crack_path(pts, CRACK, w))
    for cx, cy, r in [(112, 168, 3.6), (150, 140, 3), (86, 68, 2.8), (176, 62, 3), (64, 200, 2.6)]:
        b.append(f'<path fill="{WALL_LL}" d="M{cx - r} {cy}l{r} {-r * 0.7} {r * 0.8} {r * 0.5} {-r * 0.4} {r}Z"/>')
    return SVG_HEAD + "\n\t" + "\n\t".join(b) + "\n</svg>\n"


def svg_wall_crevice() -> str:
    b: list[str] = []
    rnd = random.Random(31)
    center = [(50, 28), (68, 46), (80, 64), (100, 78), (108, 100), (132, 114),
              (140, 138), (164, 154), (172, 180), (196, 198), (202, 222)]
    widths = [6, 10, 14, 16, 20, 24, 20, 24, 20, 14, 8]

    def band(scale=1.0, shift=0.0):
        left, right = [], []
        for i, (x, y) in enumerate(center):
            a = center[max(0, i - 1)]
            c = center[min(len(center) - 1, i + 1)]
            dx, dy = c[0] - a[0], c[1] - a[1]
            ln = math.hypot(dx, dy) or 1
            px, py = -dy / ln, dx / ln
            hw = widths[i] * scale * 0.5
            jl, jr = rnd.uniform(-2.2, 2.2), rnd.uniform(-2.2, 2.2)
            left.append((x + px * (hw + jl) + dx / ln * shift, y + py * (hw + jl) + dy / ln * shift))
            right.append((x - px * (hw + jr) + dx / ln * shift, y - py * (hw + jr) + dy / ln * shift))
        return left, right

    left, right = band(1.0)
    outer = left + right[::-1]
    b.append(path("M" + "L".join(f"{fnum(x)} {fnum(y)}" for x, y in outer) + "Z", CRACK))
    # 崩裂的浅色岩唇（受光侧）
    b.append("".join(_crack_path(left, WALL_HI, 5.5, 0, 0, 0.95)))
    # 深部暗核
    l2, r2 = band(0.46, 0.0)
    inner = l2 + r2[::-1]
    b.append(path("M" + "L".join(f"{fnum(x)} {fnum(y)}" for x, y in inner) + "Z", "#3d1711"))
    # 延伸细裂纹
    for pts in [[(202, 222), (212, 236), (208, 250)], [(50, 28), (40, 18), (44, 6)],
                [(140, 138), (124, 152), (116, 172)], [(172, 180), (188, 170), (200, 156)]]:
        b.append(_crack_path(pts, WALL_HI, 6, 2.5, 2, 0.9))
        b.append(_crack_path(pts, CRACK, 3.6))
    # 碎石
    for cx, cy, r in [(120, 66, 5), (166, 112, 4.4), (92, 138, 4.2), (200, 152, 4), (150, 208, 3.6)]:
        b.append(f'<path fill="{WALL_LL}" d="M{cx - r} {cy}l{r} {-r * 0.8} {r * 0.9} {r * 0.5} {-r * 0.4} {r}Z"/>')
    return SVG_HEAD + "\n\t" + "\n\t".join(b) + "\n</svg>\n"


def svg_wall_chips() -> str:
    b: list[str] = []
    chips = [(74, 72, 12, 18), (150, 56, 9, -25), (190, 108, 14, 30), (108, 128, 10, -12),
             (62, 166, 13, 42), (168, 182, 11, 8), (112, 208, 8, -32), (212, 206, 8, 20)]
    for cx, cy, r, rot in chips:
        # 碎片：亮面 + 暗面投影
        d1 = f"M{-r} 0L{-r * 0.2} {-r * 0.8}L{r * 0.9} {-r * 0.35}L{r * 0.6} {r * 0.55}L{-r * 0.5} {r * 0.7}Z"
        d2 = f"M{-r * 0.3} {-r * 0.15}L{r * 0.9} {-r * 0.35}L{r * 0.6} {r * 0.55}L{-r * 0.2} {r * 0.3}Z"
        b.append(f'<g transform="translate({cx + 2.2} {cy + 2.6}) rotate({rot})"><path fill="{WALL_DD}" opacity=".75" d="{d1}"/></g>')
        b.append(f'<g transform="translate({cx} {cy}) rotate({rot})"><path fill="{WALL_LL}" d="{d1}"/>'
                 f'<path fill="{WALL_HI}" d="{d2}"/></g>')
    for cx, cy, rx, ry in [(124, 84, 6, 4.2), (86, 160, 5, 3.4), (196, 148, 4.6, 3.2), (142, 204, 4.2, 3)]:
        b.append(f'<ellipse cx="{cx}" cy="{cy}" rx="{rx}" ry="{ry}" fill="{WALL_DD}" opacity=".7"/>')
        b.append(f'<ellipse cx="{cx + 1}" cy="{cy + 1.4}" rx="{fnum(rx * 0.7)}" ry="{fnum(ry * 0.6)}" fill="{CRACK}" opacity=".55"/>')
    for cx, cy, r in [(50, 108, 2.4), (132, 154, 2.2), (176, 88, 2.6), (92, 48, 2), (208, 174, 2.4), (68, 212, 2.2)]:
        b.append(f'<circle cx="{cx}" cy="{cy}" r="{r}" fill="{WALL_HI}" opacity=".85"/>')
    return SVG_HEAD + "\n\t" + "\n\t".join(b) + "\n</svg>\n"


def svg_wall_lichen() -> str:
    b: list[str] = []
    # 三块浅色壳状地衣 + 内部同心斑
    patches = [
        ("M66 100C62 80 82 64 104 70C124 62 144 80 138 100C148 120 128 140 106 132C86 144 64 126 66 100Z", (102, 100), 34),
        ("M160 152C158 138 172 126 188 132C204 128 218 142 212 158C218 172 202 186 186 180C170 188 158 170 160 152Z", (186, 156), 22),
        ("M58 186C56 174 70 164 84 168C98 164 108 178 102 190C106 202 92 212 78 206C66 212 56 200 58 186Z", (80, 188), 17),
    ]
    for d, (cx, cy), r in patches:
        b.append(path(d, "#dcbf84", "#c8a86a", 3))
        b.append(f'<ellipse cx="{cx}" cy="{cy}" rx="{fnum(r * 0.62)}" ry="{fnum(r * 0.5)}" fill="#d2b273"/>')
        b.append(f'<ellipse cx="{cx - 2}" cy="{cy - 2}" rx="{fnum(r * 0.32)}" ry="{fnum(r * 0.24)}" fill="#c19e60"/>')
    # 周边零星小地衣斑
    for d, col in [
        ("M142 148c4-6 12-6 15 0s-2 12-8 12-11-6-7-12z", "#d9ba7c"),
        ("M50 150c4-5 10-4 12 1s-2 9-7 9-9-5-5-10z", "#d5b576"),
        ("M216 190c3-5 10-4 12 1s-2 9-7 9-9-5-5-10z", "#d9ba7c"),
        ("M140 62c3-4 8-4 10 0s-1 7-5 7-8-3-5-7z", "#d5b576"),
    ]:
        b.append(path(d, col, "#c8a86a", 2.4))
    for cx, cy, r in [(96, 92, 4), (114, 110, 3), (84, 112, 2.6), (190, 148, 3.4), (176, 162, 2.6),
                      (196, 164, 2.2), (74, 182, 2.4), (90, 194, 2.2), (144, 84, 3.2), (52, 148, 2.4),
                      (154, 118, 2.2), (226, 108, 2.6), (122, 180, 2.4)]:
        b.append(f'<circle cx="{cx}" cy="{cy}" r="{r}" fill="#e9d3a0"/>')
    return SVG_HEAD + "\n\t" + "\n\t".join(b) + "\n</svg>\n"


def svg_wall_rubble() -> str:
    b: list[str] = []
    # 石缝后的枯草
    for tx, ty, w, bend, col in [(74, 150, 12, -8, STRAW_D), (92, 138, 12, -3, STRAW), (110, 150, 10, 4, STRAW_DD)]:
        b.append(path(blade_d(94, 208, tx, ty, w, bend), col))
    b.append(f'<ellipse cx="132" cy="228" rx="84" ry="15" fill="{RUST_DD}" opacity=".5"/>')
    stones = [
        # (polygon, top facet or None, cracks)
        ("M58 214L82 168L126 162L142 200L116 226L72 228Z", "M82 168L126 162L116 190L86 196Z", "M102 172l8 8-4 8 9 7"),
        ("M130 206L150 154L192 162L206 202L178 224L146 224Z", "M150 154L192 162L180 190L154 184Z", "M170 162l-6 10 8 8-5 8"),
        ("M92 228L106 192L148 186L168 214L152 238L110 240Z", "M106 192L148 186L140 208L114 214Z", "M128 192l-4 8 6 8"),
    ]
    for poly, top, crack in stones:
        b.append(path(poly, WALL, WALL_DD, 5))
        b.append(path(top, WALL_L))
        b.append(path(crack, "none", WALL_DD, 3))
        b.append(path(crack, "none", WALL_HI, 2.2, 0.5, 'transform="translate(2 2)"'))
    # 两侧小石块
    b.append(path("M36 224L50 202L72 210L66 234L42 238Z", WALL_D, WALL_DD, 4.5))
    b.append(path("M50 202L72 210L62 220L44 214Z", WALL_L))
    b.append(path("M188 232L200 208L222 212L228 236L204 242Z", WALL_L, WALL_DD, 4.5))
    b.append(path("M200 208L222 212L214 224L196 220Z", WALL_LL))
    for cx, cy, r in [(118, 154, 4), (160, 148, 3.2), (72, 180, 3), (198, 190, 3.4), (136, 234, 3)]:
        b.append(f'<path fill="{WALL_D}" d="M{cx - r} {cy}l{r} {-r * 0.7} {r * 0.8} {r * 0.5} {-r * 0.3} {r}Z"/>')
    return SVG_HEAD + "\n\t" + "\n\t".join(b) + "\n</svg>\n"


def svg_wall_grass() -> str:
    b: list[str] = []
    # 墙根裂缝（带受光岩唇）
    main = [(96, 248), (110, 226), (102, 208), (116, 190)]
    br = [(110, 226), (132, 218), (144, 204)]
    for pts, w in [(main, 8), (br, 6.5)]:
        b.append(_crack_path(pts, WALL_HI, w, 3, 2.2, 0.9))
    for pts, w in [(main, 5), (br, 3.8)]:
        b.append(_crack_path(pts, CRACK, w))
    # 裂缝里长出的枯草
    blades = [
        (64, 128, 14, -12, STRAW_D), (82, 100, 15, -8, STRAW), (102, 84, 16, -4, STRAW_L),
        (122, 78, 15, 2, STRAW), (142, 92, 15, 8, STRAW_L), (160, 114, 14, 12, STRAW_D),
        (174, 140, 12, 10, STRAW_DD), (92, 142, 13, -6, STRAW_DD),
    ]
    for tx, ty, w, bend, col in blades:
        b.append(path(blade_d(118, 222, tx, ty, w, bend), col))
    b.append(path("M116 216Q112 152 120 98", "none", STRAW_L, 2.2, 0.8))
    b.append(f'<ellipse cx="118" cy="222" rx="22" ry="7" fill="{STRAW_DD}"/>')
    for cx, cy, r in [(64, 210, 4.4), (178, 198, 3.8), (148, 236, 3.2), (74, 186, 2.6)]:
        b.append(f'<path fill="{WALL_LL}" d="M{cx - r} {cy}l{r} {-r * 0.8} {r * 0.9} {r * 0.5} {-r * 0.4} {r}Z"/>')
    return SVG_HEAD + "\n\t" + "\n\t".join(b) + "\n</svg>\n"


# 顺序即 tsj 里的 tile id（0..18）；名字前缀统一 savana_
DECOS: list[tuple[str, object]] = [
    ("savana_dry_leaf", svg_dry_leaf),
    ("savana_leaf_litter", svg_leaf_litter),
    ("savana_leaf_skeleton", svg_leaf_skeleton),
    ("savana_acacia_sprig", svg_acacia_sprig),
    ("savana_straw_patch", svg_straw_patch),
    ("savana_flower_bud", svg_flower_bud),
    ("savana_worn_trace", svg_worn_trace),
    ("savana_flame_lily", svg_flame_lily),
    ("savana_aloe", svg_aloe),
    ("savana_thorn_twig", svg_thorn_twig),
    ("savana_white_blooms", svg_white_blooms),
    ("savana_baobab_leaf", svg_baobab_leaf),
    ("savana_wall_crack", svg_wall_crack),
    ("savana_wall_crack_fork", svg_wall_crack_fork),
    ("savana_wall_crevice", svg_wall_crevice),
    ("savana_wall_chips", svg_wall_chips),
    ("savana_wall_lichen", svg_wall_lichen),
    ("savana_wall_rubble", svg_wall_rubble),
    ("savana_wall_grass", svg_wall_grass),
]


def gen_art_decos() -> None:
    for name, fn in DECOS:
        (TILES / f"{name}.svg").write_text(fn(), encoding="utf-8")


# ---------------------------------------------------------------------------
# 4. 瓦片库 savana.tsj
# ---------------------------------------------------------------------------
GROUND_IDS = [19, 20, 21, 22, 23]      # savana_c_0..4
WALL_IDS = {"c": 24, "l": 25, "tl": 26, "tri": 27}
WALL_MASKS = {"c": 15, "l": 9, "tl": 8, "tri": 11}


def _wall_objectgroup(kind: str) -> dict:
    if kind == "c":
        obj = {"height": 256, "id": 1, "name": "", "rotation": 0, "type": "", "visible": True,
               "width": 256, "x": 0, "y": 0}
    else:
        if kind == "l":
            pts = [(0, 0)] + EDGE_L + [(0, 256)]
        elif kind == "tl":
            pts = [(0, 0)] + EDGE_TL
        else:
            pts = [(0, 0)] + EDGE_TRI + [(256, 256), (0, 256)]
        obj = {"height": 0, "id": 1, "name": "",
               "polygon": [{"x": round(x, 2), "y": round(y, 2)} for x, y in pts],
               "rotation": 0, "type": "", "visible": True, "width": 0, "x": 0, "y": 0}
    return {"draworder": "index", "name": "", "objects": [obj], "opacity": 1,
            "type": "objectgroup", "visible": True, "x": 0, "y": 0}


def build_tsj() -> dict:
    tiles: list[dict] = []
    for i, (name, _) in enumerate(DECOS):
        tiles.append({"id": i, "image": f"{name}.svg", "imageheight": 256, "imagewidth": 256})
    for v, tid in enumerate(GROUND_IDS):
        tiles.append({"id": tid, "image": f"savana_c_{v}.svg", "imageheight": 256, "imagewidth": 256,
                      "properties": [{"name": "covers_everything", "type": "bool", "value": True}]})
    for kind in ("c", "l", "tl", "tri"):
        t = {"id": WALL_IDS[kind], "image": f"savana_wall_{kind}_0.svg", "imageheight": 256, "imagewidth": 256,
             "objectgroup": _wall_objectgroup(kind)}
        if kind == "c":
            t["properties"] = [{"name": "covers_everything", "type": "bool", "value": True}]
        tiles.append(t)
    return {
        "columns": 0,
        "grid": {"height": 1, "orientation": "orthogonal", "width": 1},
        "margin": 0,
        "name": "savana",
        "spacing": 0,
        "tilecount": len(tiles),
        "tiledversion": "1.11.2",
        "tileheight": 256,
        "tilerendersize": "grid",
        "tiles": tiles,
        "tilewidth": 256,
        "transformations": {"hflip": True, "preferuntransformed": False, "rotate": True, "vflip": True},
        "type": "tileset",
        "version": "1.11",
        "wangsets": [{
            "colors": [{"color": "#c47556", "name": "Savanna Rock", "probability": 1, "tile": -1}],
            "name": "Terrain",
            "tile": -1,
            "type": "corner",
            "wangtiles": [
                {"tileid": WALL_IDS["l"], "wangid": [0, 0, 0, 0, 0, 1, 0, 1]},
                {"tileid": WALL_IDS["tl"], "wangid": [0, 0, 0, 0, 0, 0, 0, 1]},
                {"tileid": WALL_IDS["tri"], "wangid": [0, 0, 0, 1, 0, 1, 0, 1]},
                {"tileid": WALL_IDS["c"], "wangid": [0, 1, 0, 1, 0, 1, 0, 1]},
            ],
        }],
    }


# ---------------------------------------------------------------------------
# 5. 示例地图 savana.tmj（40×40）
# ---------------------------------------------------------------------------
def _transform_mask(mask: int, flags: int) -> int:
    out = 0
    for bit, x, y in ((8, 0, 0), (4, 1, 0), (2, 1, 1), (1, 0, 1)):
        if not (mask & bit):
            continue
        if flags & 4:
            x, y = y, x
        if flags & 1:
            x = 1 - x
        if flags & 2:
            y = 1 - y
        out |= 8 if (x == 0 and y == 0) else 4 if (x == 1 and y == 0) else 2 if (x == 1 and y == 1) else 1
    return out


def _resolve_wall(pat: int) -> tuple[int, int]:
    """图案 -> (tile id, 翻转位 1=H 2=V 4=D)。由 wangset 基础四件套按翻转枚举得到。"""
    if pat == 0:
        return WALL_IDS["c"], 0          # 孤立石块 / 单格宽石柱：直接整块
    for kind, mask in WALL_MASKS.items():
        for flags in range(8):
            if _transform_mask(mask, flags) == pat:
                return WALL_IDS[kind], flags
    raise ValueError(f"no wall tile for pattern {pat}")


def _encode_layer(gids: list[int]) -> str:
    raw = struct.pack("<%dI" % len(gids), *gids)
    return base64.b64encode(gzip.compress(raw, 9, mtime=0)).decode("ascii")


def _tile_object(cx: float, cy: float, size: float, rot: float) -> tuple[float, float, float, float]:
    """把「图案中心放在 (cx,cy)、边长 size、绕中心旋转 rot 度」换算成 Tiled 瓦片对象。

    Tiled 瓦片对象：x,y 是未旋转盒子的左下角，rotation 绕 (x,y) 顺时针。
    盒子中心相对锚点的局部坐标是 (size/2, -size/2)，旋转后反推锚点即可让图案中心落在 (cx,cy)。
    """
    th = math.radians(rot)
    ox = size / 2 * math.cos(th) + size / 2 * math.sin(th)
    oy = size / 2 * math.sin(th) - size / 2 * math.cos(th)
    return cx - ox, cy - oy, size, size


def _map_wall_cells() -> set[tuple[int, int]]:
    """岩体布局。所有墙块都至少两格厚、且不出现只靠对角相接的格子，
    这样 corner wangset 的自动侵蚀规则对每个格子都能选出合法图案（不会出现 5/10/0）。"""
    walls: set[tuple[int, int]] = set()

    def add(x, y):
        walls.add((x, y))

    def row(y, x0, x1):
        for x in range(x0, x1 + 1):
            add(x, y)

    def block(x0, y0, x1, y1):
        for y in range(y0, y1 + 1):
            for x in range(x0, x1 + 1):
                add(x, y)

    # A. 左上马蹄形岩脊（内部凹地放一块 2×2 孤石）
    block(8, 4, 19, 5)
    block(8, 5, 9, 8)
    block(18, 5, 19, 11)
    block(13, 7, 14, 8)
    # B. 右上岩群（5×3 主体 + 2×2 延伸）
    block(29, 8, 33, 10)
    block(31, 11, 32, 12)
    # C. 左下岩台
    row(25, 6, 10)
    row(26, 5, 11)
    row(27, 5, 11)
    row(28, 6, 10)
    row(29, 7, 9)
    # D. 右下长岩脊
    row(29, 26, 29)
    row(30, 25, 30)
    row(31, 25, 30)
    row(32, 26, 30)
    block(32, 30, 33, 31)
    # E. 零散 2×2 孤石
    for x, y in [(14, 19), (18, 26), (33, 20), (11, 34), (20, 15)]:
        block(x, y, x + 1, y + 1)
    return walls


def build_map() -> dict:
    W = H = 40
    TILE = 512
    rnd = random.Random(20261231)
    walls = _map_wall_cells()

    def is_wall(x, y):
        if x < 0 or y < 0 or x >= W or y >= H:
            return True  # 图外按墙算（与地图编辑器 autoPattern 一致）
        return (x, y) in walls

    # ---- 地面层：5 个枯草变体随机铺满 ----
    ground = [0] * (W * H)
    for y in range(H):
        for x in range(W):
            v = rnd.choices([0, 1, 2, 3, 4], weights=[0.26, 0.2, 0.2, 0.18, 0.16])[0]
            ground[y * W + x] = 1 + GROUND_IDS[v]  # firstgid = 1

    # ---- 墙体层：corner wangset 自动选图案 + 翻转 ----
    rock = [0] * (W * H)
    wall_pat: dict[tuple[int, int], int] = {}
    for (x, y) in walls:
        pat = 0
        for dx, dy, bit in ((-1, -1, 8), (1, -1, 4), (1, 1, 2), (-1, 1, 1)):
            if is_wall(x, y) and is_wall(x + dx, y) and is_wall(x, y + dy) and is_wall(x + dx, y + dy):
                pat |= bit
        wall_pat[(x, y)] = pat
        tid, flags = _resolve_wall(pat)
        gid = 1 + tid
        if flags & 1:
            gid |= 0x80000000
        if flags & 2:
            gid |= 0x40000000
        if flags & 4:
            gid |= 0x20000000
        rock[y * W + x] = gid

    # 以下在 build_map_objects 里继续追加装饰 / 生成区 / 复活点 / 传送门
    return _finish_map(W, H, TILE, rnd, walls, wall_pat, ground, rock)


def _finish_map(W, H, TILE, rnd, walls, wall_pat, ground, rock) -> dict:
    deco_id = {name: i for i, (name, _) in enumerate(DECOS)}
    next_id = 1

    def put(layer: list[dict], name: str, cx: float, cy: float, scale: float, rot: float) -> None:
        nonlocal next_id
        tid = deco_id[name]
        size = TILE * scale
        x, y, w, h = _tile_object(cx, cy, size, rot)
        layer.append({"gid": 1 + tid, "id": next_id, "name": "", "rotation": round(rot, 2), "type": "",
                      "visible": True, "width": round(w, 2), "height": round(h, 2),
                      "x": round(x, 2), "y": round(y, 2)})
        next_id += 1

    # ---- 地面花叶装饰：每格约 0.25 个，随机位置 / 缩放 / 旋转 ----
    ground_cover: list[dict] = []
    ground_kinds = [
        # 全部是俯视贴地装饰：花头 / 花骨朵 / 叶簇 / 落叶，随机旋转都自然
        ("savana_leaf_litter", 11, 0.58, 0.92, 0, 360),
        ("savana_dry_leaf", 10, 0.5, 0.82, 0, 360),
        ("savana_leaf_skeleton", 7, 0.55, 0.86, 0, 360),
        ("savana_acacia_sprig", 9, 0.62, 0.98, 0, 360),
        ("savana_baobab_leaf", 7, 0.55, 0.84, 0, 360),
        ("savana_thorn_twig", 6, 0.58, 0.92, 0, 360),
        ("savana_aloe", 6, 0.6, 0.95, 0, 360),
        ("savana_flame_lily", 6, 0.55, 0.88, 0, 360),
        ("savana_white_blooms", 8, 0.55, 0.86, 0, 360),
        ("savana_flower_bud", 7, 0.5, 0.82, 0, 360),
        # 不明显的色块 / 痕迹：用来替代原来的草丛与向日葵，铺得稍大一些
        ("savana_straw_patch", 16, 0.75, 1.25, 0, 360),
        ("savana_worn_trace", 14, 0.8, 1.3, 0, 360),
    ]
    total_w = sum(k[1] for k in ground_kinds)
    for y in range(H):
        for x in range(W):
            if (x, y) in walls or (x, y) == (20, 28):
                continue
            if rnd.random() > 0.25:
                continue
            r = rnd.uniform(0, total_w)
            pick = ground_kinds[-1]
            for k in ground_kinds:
                if r <= k[1]:
                    pick = k
                    break
                r -= k[1]
            name, _, s0, s1, r0, r1 = pick
            cx = (x + 0.5) * TILE + rnd.uniform(-0.32, 0.32) * TILE
            cy = (y + 0.5) * TILE + rnd.uniform(-0.32, 0.32) * TILE
            put(ground_cover, name, cx, cy, rnd.uniform(s0, s1), rnd.uniform(r0, r1))

    # ---- 墙面风化：整格墙体(c)上铺裂纹/崩口/地衣；边缘格只放小地衣或碎屑 ----
    wall_weather: list[dict] = []
    full_kinds = [
        ("savana_wall_crack", 24, 0.98, 1.14, False),
        ("savana_wall_crack_fork", 20, 0.98, 1.14, False),
        ("savana_wall_chips", 22, 0.95, 1.1, True),
        ("savana_wall_lichen", 18, 0.95, 1.12, True),
        ("savana_wall_crevice", 16, 0.98, 1.12, False),
    ]
    for (x, y), pat in wall_pat.items():
        cx0, cy0 = (x + 0.5) * TILE, (y + 0.5) * TILE
        if pat == 15:
            if rnd.random() > 0.9:
                continue
            r = rnd.uniform(0, 100)
            pick = full_kinds[-1]
            for k in full_kinds:
                if r <= k[1]:
                    pick = k
                    break
                r -= k[1]
            name, _, s0, s1, any_rot = pick
            rot = rnd.uniform(0, 360) if any_rot else rnd.choice([0, 90, 180, 270]) + rnd.uniform(-18, 18)
            put(wall_weather, name, cx0 + rnd.uniform(-0.06, 0.06) * TILE,
                cy0 + rnd.uniform(-0.06, 0.06) * TILE, rnd.uniform(s0, s1), rot)
        elif rnd.random() < 0.3:
            name = rnd.choice(["savana_wall_lichen", "savana_wall_chips", "savana_wall_chips"])
            put(wall_weather, name, cx0 + rnd.uniform(-0.1, 0.1) * TILE,
                cy0 + rnd.uniform(-0.1, 0.1) * TILE, rnd.uniform(0.6, 0.78), rnd.uniform(0, 360))

    # ---- 墙根：塌落碎石 / 从裂缝长出的枯草，落在紧邻墙体的地面上 ----
    wall_base: list[dict] = []
    for (x, y) in sorted(walls):
        for dx, dy in ((0, -1), (1, 0), (0, 1), (-1, 0)):
            nx, ny = x + dx, y + dy
            if (nx, ny) in walls or not (0 <= nx < W and 0 <= ny < H):
                continue
            if rnd.random() > 0.24:
                continue
            name = "savana_wall_grass" if rnd.random() < 0.55 else "savana_wall_rubble"
            # 墙脚线再往地面方向让出一点，贴着墙根
            px = (x + 0.5 + dx * 0.74 + (-dy) * rnd.uniform(-0.16, 0.16)) * TILE
            py = (y + 0.5 + dy * 0.74 + dx * rnd.uniform(-0.16, 0.16)) * TILE
            put(wall_base, name, px, py, rnd.uniform(0.55, 0.82), rnd.uniform(-12, 12))

    # ---- 生成区 ----
    mobs_str = "ladybug:1;bee:1;bumble_bee:1;hornet:1;ant_soldier:1;ant_worker:1;ant_baby:1;ant_hole:1;rock:1;dandelion:1;"
    spawn_zone = {
        "id": next_id, "name": "", "type": "spawn_mobs", "x": 3 * TILE, "y": 3 * TILE, "width": 0, "height": 0,
        "rotation": 0, "visible": True,
        "polygon": [{"x": 0, "y": 0}, {"x": 34 * TILE, "y": 0}, {"x": 34 * TILE, "y": 34 * TILE}, {"x": 0, "y": 34 * TILE}],
        "properties": [
            {"name": "mobs", "type": "string", "value": mobs_str},
            {"name": "density", "type": "float", "value": 1.2},
            {"name": "difficulty", "type": "int", "value": 2},
            {"name": "extra_spawn_delay", "type": "float", "value": 0},
            {"name": "team", "type": "int", "value": 0},
        ],
    }
    next_id += 1
    # ---- 复活区 ----
    checkpoint = {
        "id": next_id, "name": "", "type": "checkpoint", "x": 12 * TILE, "y": 12 * TILE,
        "width": 16 * TILE, "height": 16 * TILE, "rotation": 0, "visible": True,
        "properties": [{"name": "level", "type": "int", "value": 0}],
    }
    next_id += 1
    # ---- 传送门：回 spring 的 to_savana ----
    warp = {
        "id": next_id, "name": "to_spring", "type": "warp", "x": 20.5 * TILE, "y": 28.5 * TILE,
        "width": 0, "height": 0, "rotation": 0, "visible": True, "point": True,
        "properties": [
            {"name": "map", "type": "string", "value": "spring"},
            {"name": "warp_point", "type": "string", "value": "to_savana"},
        ],
    }
    next_id += 1

    def tile_layer(lid, name, gids):
        return {"id": lid, "name": name, "type": "tilelayer", "width": W, "height": H,
                "data": _encode_layer(gids), "compression": "gzip", "encoding": "base64", "visible": True}

    def obj_layer(lid, name, objects):
        return {"id": lid, "name": name, "type": "objectgroup", "visible": True, "objects": objects}

    layers = [
        tile_layer(1, "ground", ground),
        tile_layer(2, "rock", rock),
        obj_layer(3, "grass and flowers", ground_cover),
        obj_layer(4, "wall weathering", wall_weather),
        obj_layer(5, "wall base", wall_base),
        obj_layer(6, "mobs", [spawn_zone]),
        obj_layer(7, "checkpoints", [checkpoint]),
        obj_layer(8, "warps", [warp]),
    ]
    return {
        "class": "map",
        "compressionlevel": -1,
        "height": H,
        "infinite": False,
        "nextlayerid": 9,
        "nextobjectid": next_id,
        "orientation": "orthogonal",
        "properties": [{"name": "ghosts", "type": "bool", "value": True}],
        "renderorder": "right-down",
        "tiledversion": "1.11.2",
        "tileheight": TILE,
        "tilesets": [{"firstgid": 1, "source": "../tiles/savana.tsj"}],
        "tilewidth": TILE,
        "type": "map",
        "version": "1.11",
        "width": W,
        "layers": layers,
    }


def gen_art_ground_wall() -> None:
    for v in range(5):
        (TILES / f"savana_c_{v}.svg").write_text(ground_svg(v), encoding="utf-8")
    for kind in ("c", "l", "tl", "tri"):
        (TILES / f"savana_wall_{kind}_0.svg").write_text(wall_svg(kind), encoding="utf-8")


def patch_spring_portal() -> bool:
    """在 spring.tmj 的 warps 层追加通往 savana 的传送门（幂等）。"""
    path = MAPS / "spring.tmj"
    d = json.loads(path.read_text(encoding="utf-8"))
    warps = next((l for l in d["layers"] if l.get("type") == "objectgroup" and l.get("name") == "warps"), None)
    if warps is None:
        raise RuntimeError("spring.tmj 没有 warps 层")
    if any(o.get("name") == "to_savana" for o in warps["objects"]):
        return False
    max_id = 0
    for l in d["layers"]:
        for o in l.get("objects", []) or []:
            max_id = max(max_id, int(o.get("id", 0)))
    new_id = max_id + 1
    warps["objects"].append({
        "id": new_id, "name": "to_savana", "type": "warp", "x": 17152, "y": 11008,
        "width": 0, "height": 0, "rotation": 0, "visible": True, "point": True,
        "properties": [
            {"name": "map", "type": "string", "value": "savana"},
            {"name": "warp_point", "type": "string", "value": "to_spring"},
        ],
    })
    d["nextobjectid"] = max(int(d.get("nextobjectid", 0)), new_id + 1)
    path.write_text(json.dumps(d, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    return True


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--with-map", action="store_true",
                    help="（默认关闭）额外生成 savana.tmj 示例地图 + spring 门 + 地图名 i18n。"
                         "当前口径只保留材质：默认只生成 SVG 与 savana.tsj。")
    ap.add_argument("--art-only", action="store_true", help="只生成 SVG，不写 savana.tsj")
    args = ap.parse_args()
    gen_art_ground_wall()
    gen_art_decos()
    if args.art_only:
        print("art generated:", 5 + 4 + len(DECOS), "svgs")
    else:
        tsj = build_tsj()
        (TILES / "savana.tsj").write_text(json.dumps(tsj, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        print("art:", 5 + 4 + len(DECOS), "svgs; tsj:", tsj["tilecount"], "tiles")
    if args.with_map and not args.art_only:
        tmj = build_map()
        (MAPS / "savana.tmj").write_text(json.dumps(tmj, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        patched = patch_spring_portal()
        print("map objects:", sum(len(l.get("objects", [])) for l in tmj["layers"]), "; spring portal added:", patched)
