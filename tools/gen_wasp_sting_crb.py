# gen_wasp_sting_crb.py — Wasp 尾针碰撞箱（assets/custom/crbs/mobs/56_missile.crb）
# 尾针 = 56.svg 的前两条 path（#333 实心三角 + 同位置圆角描边细节，都是填充路径）；
# 归一化口径与 Hornet 尾针（11_missile.crb）一致：以两条 path 的并集包围盒中心为原点、
# 边长 = max(32.858, w, h) 的正方形为窗口（与 SpriteStore artCanvas 的裁剪窗口一致）。
# 用法：python tools/gen_wasp_sting_crb.py
import io, json, math, pathlib, re, sys
ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'tools'))
from fit_mob_viewbox import path_points
from gen_mob_crb import convex_hull, resample

SRC = ROOT / 'assets' / 'mobs' / '56.svg'
OUT = ROOT / 'assets' / 'custom' / 'crbs' / 'mobs' / '56_missile.crb'
REF = 32.858
OUT_PTS = 24

def main():
    txt = io.open(SRC, encoding='utf-8').read()
    if txt.lstrip().startswith('<!--'):
        txt = txt[txt.index('-->') + 3:]
    paths = re.findall(r'<path\b[^>]*?/>', txt)[:2]
    allpts = []
    for p in paths:
        d = (re.findall(r'\sd="([^"]*)"', p) or [''])[0]
        allpts.extend(list(path_points(d)))
    if len(allpts) < 3:
        raise SystemExit('no tail paths in ' + str(SRC))
    hull = convex_hull(allpts)
    xs = [p[0] for p in allpts]; ys = [p[1] for p in allpts]
    x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
    w, h = x1 - x0, y1 - y0
    side = max(REF, w, h)
    cx, cy = (x0 + x1) / 2.0, (y0 + y1) / 2.0
    norm = [((x - cx) / side, (y - cy) / side) for (x, y) in hull]
    norm = resample(norm, OUT_PTS)
    r = max(math.hypot(x, y) for (x, y) in norm)
    data = {
        'id': '56_missile',
        'kind': 'Wasp stinger (56.svg unique tail triangle)',
        'source': 'assets/mobs/56.svg',
        'pts': [[round(x, 6), round(y, 6)] for (x, y) in norm],
        'r': round(r, 6),
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    io.open(OUT, 'w', encoding='utf-8').write(json.dumps(data, ensure_ascii=False, separators=(',', ':')))
    print('%s: %d pts, window side %.4f, r=%.5f' % (OUT.relative_to(ROOT).as_posix(), len(norm), side, r))

if __name__ == '__main__':
    main()
