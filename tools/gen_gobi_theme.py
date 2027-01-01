#!/usr/bin/env python3
"""生成 Gobi（戈壁）主题瓦片与示例地图。

输出（全部为纯色矢量 SVG，无渐变、无位图）：
  assets/static/tiles/gobi_c_0..4.svg            棕红色沙地（官方 desert 地面图案整体改色，图案不变）
  assets/static/tiles/gobi_wall_{c,l,tl,tri}_0.svg    灰色风化岩石墙（自绘：整面连续岩体 + 石墙麻点纹理，
                                                  无砖块砌缝；corner wangset 四件套 + 碰撞多边形）
  assets/static/tiles/gobi_*.svg                 花叶 / 痕迹 / 墙体裂纹等装饰（19 种，全部俯视）
  assets/static/tiles/gobi.tsj                   瓦片库（wangset + 碰撞多边形）
  assets/static/maps/gobi.tmj                    40×40 示例地图

用法：python tools/gen_gobi_theme.py [--art-only] [--with-map]
（当前口径只保留材质：默认只生成 SVG 与 gobi.tsj；地图/传送门需 --with-map）
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import math
import random
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TILES = ROOT / "assets" / "static" / "tiles"
MAPS = ROOT / "assets" / "static" / "maps"

# 复用 savana 生成器的画笔与结构（形状体系同源，配色换成戈壁系）
_spec = importlib.util.spec_from_file_location("gen_savana_theme", Path(__file__).with_name("gen_savana_theme.py"))
S = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(S)

fnum = S.fnum
path = S.path
SVG_HEAD = S.SVG_HEAD
blade_d = S.blade_d
EDGE_L, EDGE_TL, EDGE_TRI = S.EDGE_L, S.EDGE_TL, S.EDGE_TRI

# ---------------------------------------------------------------------------
# 调色板（纯色）
# ---------------------------------------------------------------------------
# 墙：灰色风化岩石（花园石墙 scliff 的"未雕琢"版本——同一族麻点纹理，更粗糙）
G_BASE = "#a3a09a"      # 岩面底色
G_PATCH_L = "#b1aea8"   # 风化浅斑
G_PATCH_D = "#8f8c86"   # 风化深斑
G_SPECK_D = "#7d7a74"   # 麻点（暗）
G_SPECK_M = "#8e8b85"   # 麻点（中）
G_HI = "#c0bdb8"        # 受光倒角
G_EDGE = "#46443f"      # 外轮廓
G_CRACK = "#5a5752"     # 细裂纹
G_INK = "#363431"       # 裂隙深核

# ---------------------------------------------------------------------------
# 1. 地面：官方 desert 沙地图案整体改色（浅米黄 -> 棕红），图案原样保留
# ---------------------------------------------------------------------------
GROUND_MAP = {
    "#e0d1af": "#b26b4f",   # 底色
    "#d7c9a8": "#a35f45",   # 暗斑
    "#ecdcb8": "#bd7c5a",   # 亮斑
    "#f3e2be": "#c78a63",   # 更亮
}


def _recolor(svg: str, mapping: dict[str, str]) -> str:
    for a, b in mapping.items():
        svg = svg.replace(a, b)
    return svg


def ground_svg(variant: int) -> str:
    src = (TILES / f"desert_c_{variant}.svg").read_text(encoding="utf-8")
    return _recolor(src, GROUND_MAP)


# ---------------------------------------------------------------------------
# 2. 墙体：灰色风化岩石（自绘，无砖块——整面连续岩体 + 石墙族麻点纹理）
# ---------------------------------------------------------------------------
def _speck(cx: float, cy: float, r: float) -> str:
    """scliff 同族的菱形麻点：同色描边 + round join 把尖角磨圆。"""
    d = (f"m{fnum(cx - r)} {fnum(cy)}l{fnum(r)} {fnum(-r)}"
         f"{fnum(r)} {fnum(r)}{fnum(-r)} {fnum(r)}z")
    return d


def gobi_wall_face() -> list[str]:
    """整张 256×256 的连续岩面纹理（不砌砖）：麻点 + 风化斑 + 细裂纹。"""
    rnd = random.Random(7701)
    out: list[str] = [path("M0 0h256v256H0z", G_BASE)]

    # 风化斑块：大小不一的圆角多边形，浅 / 深两档，让大面不死板
    for _ in range(7):
        cx, cy = rnd.uniform(14, 242), rnd.uniform(14, 242)
        n = rnd.randrange(5, 8)
        r = rnd.uniform(11, 24)
        pts = []
        for k in range(n):
            a = (k / n) * math.tau + rnd.uniform(-0.28, 0.28)
            rr = r * rnd.uniform(0.62, 1.15)
            pts.append((cx + math.cos(a) * rr, cy + math.sin(a) * rr * 0.82))
        d = "M" + "L".join(f"{fnum(x)} {fnum(y)}" for x, y in pts) + "Z"
        col = G_PATCH_L if rnd.random() < 0.55 else G_PATCH_D
        out.append(f'<path fill="{col}" stroke="{col}" stroke-width="7" stroke-linejoin="round" d="{d}"/>')

    # 麻点（石墙族纹理的主角）：两档灰，scliff 的疏密
    for _ in range(10):
        cx, cy = rnd.uniform(12, 244), rnd.uniform(12, 244)
        r = rnd.uniform(3.4, 5.2)
        out.append(f'<path fill="{G_SPECK_D}" stroke="{G_SPECK_D}" stroke-linejoin="round" '
                   f'stroke-width="8" d="{_speck(cx, cy, r)}"/>')
    for _ in range(12):
        cx, cy = rnd.uniform(12, 244), rnd.uniform(12, 244)
        r = rnd.uniform(2.6, 4.4)
        out.append(f'<path fill="{G_SPECK_M}" stroke="{G_SPECK_M}" stroke-linejoin="round" '
                   f'stroke-width="8" d="{_speck(cx, cy, r)}"/>')

    # 风化细裂纹：短促的折线，颜色只比底色深一点
    cracks = [
        "M38 84l10 7-5 9 11 8",
        "M170 46l-8 11 7 8-10 9",
        "M96 176l11 6-4 10 12 7",
        "M212 158l-10 8 6 9",
        "M148 122l9 6-3 8 9 6",
    ]
    for d in cracks:
        out.append(f'<path fill="none" stroke="{G_CRACK}" stroke-width="2.6" '
                   f'stroke-linecap="round" stroke-linejoin="miter" opacity=".7" d="{d}"/>')

    # 小凹坑（坑底暗 + 受光边），风化感
    for _ in range(6):
        cx, cy = rnd.uniform(16, 240), rnd.uniform(16, 240)
        rx, ry = rnd.uniform(3.0, 4.6), rnd.uniform(2.0, 3.2)
        out.append(f'<ellipse cx="{fnum(cx)}" cy="{fnum(cy)}" rx="{fnum(rx)}" ry="{fnum(ry)}" fill="{G_PATCH_D}"/>')
        out.append(f'<circle cx="{fnum(cx - rx * 0.35)}" cy="{fnum(cy - ry * 0.4)}" r="1.1" fill="{G_HI}" opacity=".75"/>')
    return out


def _wall_region_path(kind: str) -> str:
    if kind == "l":
        pts = EDGE_L + [(0, 256), (0, 0)]
    elif kind == "tl":
        pts = EDGE_TL + [(0, 0)]
    elif kind == "tri":
        pts = EDGE_TRI + [(256, 256), (0, 256), (0, 0)]
    else:
        return "M0 0h256v256H0z"
    return "M" + "L".join(f"{fnum(x)} {fnum(y)}" for x, y in pts) + "Z"


def _wall_boundary_path(kind: str) -> str:
    pts = {"l": EDGE_L, "tl": EDGE_TL, "tri": EDGE_TRI}[kind]
    return "M" + "L".join(f"{fnum(x)} {fnum(y)}" for x, y in pts)


def wall_svg(kind: str) -> str:
    body: list[str] = []
    face = gobi_wall_face()
    if kind == "c":
        body.extend(face)
        # 整块墙加两道较长的贯穿裂纹，避免平铺重复
        body.append(f'<path fill="none" stroke="{G_CRACK}" stroke-width="3" opacity=".6" '
                    f'd="M70 60l13 9-6 13 15 8-5 12" stroke-linecap="round" stroke-linejoin="miter"/>')
        body.append(f'<path fill="none" stroke="{G_CRACK}" stroke-width="3" opacity=".6" '
                    f'd="M188 168l-12 11 8 11-14 9 5 12" stroke-linecap="round" stroke-linejoin="miter"/>')
        return SVG_HEAD + "\n\t" + "\n\t".join(body) + "\n</svg>\n"

    clip_id = f"gobi-wall-{kind}"
    region = _wall_region_path(kind)
    boundary = _wall_boundary_path(kind)
    body.append(f'<defs><clipPath id="{clip_id}"><path d="{region}"/></clipPath></defs>')
    inner: list[str] = list(face)
    # 边缘内侧：风化暗带 + 受光倒角（岩体断口的受光棱）
    inner.append(f'<path fill="none" stroke="{G_PATCH_D}" stroke-width="18" opacity=".45" d="{boundary}"/>')
    inner.append(f'<path fill="none" stroke="{G_HI}" stroke-width="7" opacity=".9" d="{boundary}"/>')
    body.append(f'<g clip-path="url(#{clip_id})">' + "".join(inner) + "</g>")
    # 外侧深色轮廓线（凹凸边缘）
    body.append(f'<path fill="none" stroke="{G_EDGE}" stroke-width="6.5" d="{boundary}"/>')
    # 崩落在墙根外的小碎石
    chips = {
        "l": [(160, 96, 5), (154, 198, 4), (162, 152, 3)],
        "tl": [(154, 112, 4.5), (118, 156, 3.6)],
        "tri": [(108, 62, 4.2), (196, 96, 3.4), (86, 84, 3)],
    }[kind]
    for cx, cy, r in chips:
        body.append(f'<path fill="{G_PATCH_D}" d="M{cx - r} {cy}l{r} {-r * 0.8} {r * 0.9} {r * 0.5} {-r * 0.3} {r}Z"/>')
    return SVG_HEAD + "\n\t" + "\n\t".join(body) + "\n</svg>\n"


# ---------------------------------------------------------------------------
# 3. 装饰：复用 savana 的俯视形状体系，整体换成戈壁色系；另加 1 个碎石色块
# ---------------------------------------------------------------------------
# 地面装饰配色（戈壁：沙尘枯黄 -> 灰调枯色，绿 -> 灰绿，花色压暗沉一点）
GROUND_DECO_MAP = {
    "#d8b45b": "#ad8a5f", "#e8c877": "#c09c6d", "#c1973f": "#8f6f49", "#a0742e": "#6f5537",
    "#b3613a": "#a45c41", "#96492b": "#8a5038", "#7a3a22": "#5f4030", "#cf8750": "#b57852",
    "#dcb87a": "#bd9060", "#c2995a": "#9e7a4f",
    "#7e9a3d": "#7f8f4e", "#5d782f": "#566638", "#9db552": "#99a763", "#8c9a46": "#848e58",
    "#e78a2e": "#cc7f38", "#f3b352": "#dda257", "#c76525": "#a95a28",
    "#c9482f": "#b04f3a", "#a23625": "#90412f",
    "#f2e2b8": "#e0cda4", "#dcc48d": "#bfa97b",
    "#efd89f": "#dbc494", "#b5873f": "#87663f", "#d65a34": "#c05a40",
    "#d3ac55": "#a67950", "#dcb964": "#b98d5e", "#d5af57": "#b08356",
    "#cfa74f": "#9c7148", "#c9a24b": "#956f47", "#e2c06f": "#c69c68", "#e0be6b": "#c29964",
    "#d2ab53": "#9c7147", "#ddba66": "#bd9161", "#cda64e": "#996f47",
    "#d8b45c": "#b26b4f", "#d1aa52": "#a56348",
    "#4e6826": "#475331", "#b4c968": "#a5ae6f",
}

# 墙体装饰配色（落在灰墙上：裂纹 / 碎屑 / 地衣全换灰系；枯草换沙尘枯色）
WALL_DECO_MAP = {
    "#a8583e": "#8e8b85", "#9a4c35": "#7f7c76", "#7c3a29": "#6b6863",
    "#b46347": "#a29e99", "#c47556": "#b3b0ab", "#cf8665": "#c1beb9",
    "#642c20": "#55524e", "#54231a": "#45433f", "#55231a": "#3c3a37", "#3d1711": "#333130",
    "#a15339": "#918e88", "#ad5c41": "#98948f",
    "#d8b45b": "#a98c66", "#e8c877": "#bd9f74", "#c1973f": "#8a6f4c", "#a0742e": "#68553a",
    "#7a3a22": "#4a4744",
    "#dcbf84": "#bfc29a", "#c8a86a": "#9da077", "#d2b273": "#adb086", "#c19e60": "#93956c",
    "#d9ba7c": "#b7ba92", "#d5b576": "#b1b48a", "#e9d3a0": "#d3d6aa",
}


def svg_pebble_patch() -> str:
    """低对比碎石色块：贴地的一小片砾石，颜色与沙地只差一点。"""
    rnd = random.Random(8804)
    b: list[str] = []
    cols = ["#a5644a", "#bd7c5a", "#aa6c50", "#9e5d44", "#b26b4f"]
    # 底层淡斑（痕迹感）
    for _ in range(5):
        cx, cy = rnd.uniform(60, 196), rnd.uniform(70, 190)
        rx, ry = rnd.uniform(16, 30), rnd.uniform(9, 15)
        rot = rnd.uniform(0, 180)
        b.append(f'<ellipse cx="{fnum(cx)}" cy="{fnum(cy)}" rx="{fnum(rx)}" ry="{fnum(ry)}" '
                 f'fill="{rnd.choice(["#ab6d50", "#a96a4d"])}" opacity=".8" '
                 f'transform="rotate({fnum(rot)} {fnum(cx)} {fnum(cy)})"/>')
    # 砾石：小椭圆 + 个别多角碎石，浅 / 深交错
    for _ in range(16):
        cx, cy = rnd.uniform(48, 208), rnd.uniform(56, 200)
        rx, ry = rnd.uniform(3.4, 7.2), rnd.uniform(2.4, 5.0)
        rot = rnd.uniform(0, 180)
        col = rnd.choice(cols)
        b.append(f'<ellipse cx="{fnum(cx)}" cy="{fnum(cy)}" rx="{fnum(rx)}" ry="{fnum(ry)}" fill="{col}" '
                 f'transform="rotate({fnum(rot)} {fnum(cx)} {fnum(cy)})"/>')
        if rnd.random() < 0.4:
            b.append(f'<circle cx="{fnum(cx - rx * 0.3)}" cy="{fnum(cy - ry * 0.4)}" r="1.0" '
                     f'fill="#c78a63" opacity=".8"/>')
    for _ in range(4):
        cx, cy = rnd.uniform(60, 200), rnd.uniform(64, 196)
        r = rnd.uniform(3.4, 6.0)
        a0 = rnd.uniform(0, math.tau)
        pts = []
        for k in range(5):
            a = a0 + (k / 5) * math.tau
            rr = r * rnd.uniform(0.7, 1.2)
            pts.append((cx + math.cos(a) * rr, cy + math.sin(a) * rr * 0.8))
        col = rnd.choice(["#9e5d44", "#aa6c50", "#bd7c5a"])
        d = "M" + "L".join(f"{fnum(x)} {fnum(y)}" for x, y in pts) + "Z"
        b.append(f'<path fill="{col}" stroke="{col}" stroke-width="3" stroke-linejoin="round" d="{d}"/>')
    return SVG_HEAD + "\n\t" + "\n\t".join(b) + "\n</svg>\n"


def _recolored(fn, mapping: dict[str, str]):
    def run() -> str:
        return _recolor(fn(), mapping)
    return run


# 顺序即 tsj 里的 tile id（0..18）；名字前缀统一 gobi_
DECOS: list[tuple[str, object]] = [
    ("gobi_leaf_litter", _recolored(S.svg_leaf_litter, GROUND_DECO_MAP)),
    ("gobi_dry_leaf", _recolored(S.svg_dry_leaf, GROUND_DECO_MAP)),
    ("gobi_leaf_skeleton", _recolored(S.svg_leaf_skeleton, GROUND_DECO_MAP)),
    ("gobi_saxaul_sprig", _recolored(S.svg_acacia_sprig, GROUND_DECO_MAP)),
    ("gobi_pebble_patch", svg_pebble_patch),
    ("gobi_bud", _recolored(S.svg_flower_bud, GROUND_DECO_MAP)),
    ("gobi_wind_trace", _recolored(S.svg_worn_trace, GROUND_DECO_MAP)),
    ("gobi_desert_flower", _recolored(S.svg_flame_lily, GROUND_DECO_MAP)),
    ("gobi_succulent", _recolored(S.svg_aloe, GROUND_DECO_MAP)),
    ("gobi_thorn_twig", _recolored(S.svg_thorn_twig, GROUND_DECO_MAP)),
    ("gobi_white_blooms", _recolored(S.svg_white_blooms, GROUND_DECO_MAP)),
    ("gobi_fan_leaf", _recolored(S.svg_baobab_leaf, GROUND_DECO_MAP)),
    ("gobi_wall_crack", _recolored(S.svg_wall_crack, WALL_DECO_MAP)),
    ("gobi_wall_crack_fork", _recolored(S.svg_wall_crack_fork, WALL_DECO_MAP)),
    ("gobi_wall_crevice", _recolored(S.svg_wall_crevice, WALL_DECO_MAP)),
    ("gobi_wall_chips", _recolored(S.svg_wall_chips, WALL_DECO_MAP)),
    ("gobi_wall_lichen", _recolored(S.svg_wall_lichen, WALL_DECO_MAP)),
    ("gobi_wall_rubble", _recolored(S.svg_wall_rubble, WALL_DECO_MAP)),
    ("gobi_wall_grass", _recolored(S.svg_wall_grass, WALL_DECO_MAP)),
]


def gen_art_decos() -> None:
    for name, fn in DECOS:
        (TILES / f"{name}.svg").write_text(fn(), encoding="utf-8")


# ---------------------------------------------------------------------------
# 4. 瓦片库 gobi.tsj（结构与 savana.tsj 相同：装饰 0..18 + 地面 19..23 + 墙 24..27）
# ---------------------------------------------------------------------------
GROUND_IDS = [19, 20, 21, 22, 23]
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
        tiles.append({"id": tid, "image": f"gobi_c_{v}.svg", "imageheight": 256, "imagewidth": 256,
                      "properties": [{"name": "covers_everything", "type": "bool", "value": True}]})
    for kind in ("c", "l", "tl", "tri"):
        t = {"id": WALL_IDS[kind], "image": f"gobi_wall_{kind}_0.svg", "imageheight": 256, "imagewidth": 256,
             "objectgroup": _wall_objectgroup(kind)}
        if kind == "c":
            t["properties"] = [{"name": "covers_everything", "type": "bool", "value": True}]
        tiles.append(t)
    return {
        "columns": 0,
        "grid": {"height": 1, "orientation": "orthogonal", "width": 1},
        "margin": 0,
        "name": "gobi",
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
            "colors": [{"color": "#8e8b85", "name": "Gobi Rock", "probability": 1, "tile": -1}],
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
# 5. 示例地图 gobi.tmj（40×40；墙块布局沿用 savana 的合法布局，corner wangset 不会出现 5/10 图案）
# ---------------------------------------------------------------------------
_encode_layer = S._encode_layer
_tile_object = S._tile_object
_transform_mask = S._transform_mask
_resolve_wall = S._resolve_wall          # savana 的 WALL_IDS/WALL_MASKS 与本文件一致
_map_wall_cells = S._map_wall_cells


def build_map() -> dict:
    W = H = 40
    TILE = 512
    rnd = random.Random(20270101)
    walls = _map_wall_cells()

    def is_wall(x, y):
        if x < 0 or y < 0 or x >= W or y >= H:
            return True
        return (x, y) in walls

    ground = [0] * (W * H)
    for y in range(H):
        for x in range(W):
            v = rnd.choices([0, 1, 2, 3, 4], weights=[0.26, 0.2, 0.2, 0.18, 0.16])[0]
            ground[y * W + x] = 1 + GROUND_IDS[v]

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

    # ---- 地面装饰：全部俯视贴地；色块 / 痕迹权重最高 ----
    ground_cover: list[dict] = []
    ground_kinds = [
        ("gobi_leaf_litter", 10, 0.58, 0.92, 0, 360),
        ("gobi_dry_leaf", 9, 0.5, 0.82, 0, 360),
        ("gobi_leaf_skeleton", 7, 0.55, 0.86, 0, 360),
        ("gobi_saxaul_sprig", 9, 0.62, 0.98, 0, 360),
        ("gobi_fan_leaf", 7, 0.55, 0.84, 0, 360),
        ("gobi_thorn_twig", 6, 0.58, 0.92, 0, 360),
        ("gobi_succulent", 6, 0.6, 0.95, 0, 360),
        ("gobi_desert_flower", 6, 0.55, 0.88, 0, 360),
        ("gobi_white_blooms", 8, 0.55, 0.86, 0, 360),
        ("gobi_bud", 7, 0.5, 0.82, 0, 360),
        ("gobi_pebble_patch", 16, 0.75, 1.25, 0, 360),
        ("gobi_wind_trace", 14, 0.8, 1.3, 0, 360),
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

    # ---- 墙面风化 ----
    wall_weather: list[dict] = []
    full_kinds = [
        ("gobi_wall_crack", 24, 0.98, 1.14, False),
        ("gobi_wall_crack_fork", 20, 0.98, 1.14, False),
        ("gobi_wall_chips", 22, 0.95, 1.1, True),
        ("gobi_wall_lichen", 18, 0.95, 1.12, True),
        ("gobi_wall_crevice", 16, 0.98, 1.12, False),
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
            name = rnd.choice(["gobi_wall_lichen", "gobi_wall_chips", "gobi_wall_chips"])
            put(wall_weather, name, cx0 + rnd.uniform(-0.1, 0.1) * TILE,
                cy0 + rnd.uniform(-0.1, 0.1) * TILE, rnd.uniform(0.6, 0.78), rnd.uniform(0, 360))

    # ---- 墙根碎石 / 枯草 ----
    wall_base: list[dict] = []
    for (x, y) in sorted(walls):
        for dx, dy in ((0, -1), (1, 0), (0, 1), (-1, 0)):
            nx, ny = x + dx, y + dy
            if (nx, ny) in walls or not (0 <= nx < W and 0 <= ny < H):
                continue
            if rnd.random() > 0.24:
                continue
            name = "gobi_wall_grass" if rnd.random() < 0.55 else "gobi_wall_rubble"
            px = (x + 0.5 + dx * 0.74 + (-dy) * rnd.uniform(-0.16, 0.16)) * TILE
            py = (y + 0.5 + dy * 0.74 + dx * rnd.uniform(-0.16, 0.16)) * TILE
            put(wall_base, name, px, py, rnd.uniform(0.55, 0.82), rnd.uniform(-12, 12))

    # ---- 生成区 / 复活区 / 传送门 ----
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
    checkpoint = {
        "id": next_id, "name": "", "type": "checkpoint", "x": 12 * TILE, "y": 12 * TILE,
        "width": 16 * TILE, "height": 16 * TILE, "rotation": 0, "visible": True,
        "properties": [{"name": "level", "type": "int", "value": 0}],
    }
    next_id += 1
    warp = {
        "id": next_id, "name": "to_spring", "type": "warp", "x": 20.5 * TILE, "y": 28.5 * TILE,
        "width": 0, "height": 0, "rotation": 0, "visible": True, "point": True,
        "properties": [
            {"name": "map", "type": "string", "value": "spring"},
            {"name": "warp_point", "type": "string", "value": "to_gobi"},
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
        "tilesets": [{"firstgid": 1, "source": "../tiles/gobi.tsj"}],
        "tilewidth": TILE,
        "type": "map",
        "version": "1.11",
        "width": W,
        "layers": layers,
    }


def gen_art_ground_wall() -> None:
    for v in range(5):
        (TILES / f"gobi_c_{v}.svg").write_text(ground_svg(v), encoding="utf-8")
    for kind in ("c", "l", "tl", "tri"):
        (TILES / f"gobi_wall_{kind}_0.svg").write_text(wall_svg(kind), encoding="utf-8")


def patch_spring_portal() -> bool:
    """在 spring.tmj 的 warps 层追加通往 gobi 的传送门（幂等）。

    位置选 spring 左中部空地（世界坐标 -1664,-1152，tmj 坐标 8576,9088），
    用 canStandAt 实测可站立，且距其它 5 道门最近也有约 4778 世界像素。
    """
    path_ = MAPS / "spring.tmj"
    d = json.loads(path_.read_text(encoding="utf-8"))
    warps = next((l for l in d["layers"] if l.get("type") == "objectgroup" and l.get("name") == "warps"), None)
    if warps is None:
        raise RuntimeError("spring.tmj 没有 warps 层")
    if any(o.get("name") == "to_gobi" for o in warps["objects"]):
        return False
    max_id = 0
    for l in d["layers"]:
        for o in l.get("objects", []) or []:
            max_id = max(max_id, int(o.get("id", 0)))
    new_id = max_id + 1
    warps["objects"].append({
        "id": new_id, "name": "to_gobi", "type": "warp", "x": 8576, "y": 9088,
        "width": 0, "height": 0, "rotation": 0, "visible": True, "point": True,
        "properties": [
            {"name": "map", "type": "string", "value": "gobi"},
            {"name": "warp_point", "type": "string", "value": "to_spring"},
        ],
    })
    d["nextobjectid"] = max(int(d.get("nextobjectid", 0)), new_id + 1)
    path_.write_text(json.dumps(d, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    return True


def patch_i18n() -> None:
    for loc, name in (("en_US", "Gobi"), ("zh_CN", "戈壁")):
        p = ROOT / "assets" / "static" / "i18n" / loc / "maps.txt"
        txt = p.read_text(encoding="utf-8")
        if "Maps/gobi/Name=" in txt:
            continue
        if not txt.endswith("\n"):
            txt += "\n"
        txt += f"Maps/gobi/Name={name}\n"
        p.write_text(txt, encoding="utf-8")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--with-map", action="store_true",
                    help="（默认关闭）额外生成 gobi.tmj 示例地图 + spring 门 + 地图名 i18n。"
                         "当前口径只保留材质：默认只生成 SVG 与 gobi.tsj。")
    ap.add_argument("--art-only", action="store_true", help="只生成 SVG，不写 gobi.tsj")
    args = ap.parse_args()
    gen_art_ground_wall()
    gen_art_decos()
    if args.art_only:
        print("art:", 5 + 4 + len(DECOS), "svgs")
    else:
        tsj = build_tsj()
        (TILES / "gobi.tsj").write_text(json.dumps(tsj, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        print("art:", 5 + 4 + len(DECOS), "svgs; tsj:", tsj["tilecount"], "tiles")
    if args.with_map and not args.art_only:
        tmj = build_map()
        (MAPS / "gobi.tmj").write_text(json.dumps(tmj, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        patched = patch_spring_portal()
        patch_i18n()
        print("map objects:", sum(len(l.get("objects", [])) for l in tmj["layers"]), "; spring portal added:", patched)
