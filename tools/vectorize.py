#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
vectorize.py — 本地通用栅格转矢量（raster-to-vector）工具。

算法流程:
  PNG 解码 -> 根据透明度或背景色检测前景 -> 统计并合并近似颜色 ->
  按颜色和透明度在像素中心之间插值 -> 各色块追踪边界和孔洞 ->
  Douglas-Peucker 简化 -> SVG(evenodd) 输出。插值只是估算，不能恢复原图没有的细节。
  适合扁平色块图；照片、复杂纹理及渐变会被近似为有限个纯色色块。

用法:
  python vectorize.py 输入.png [选项]

选项:
  -o, --output 路径      输出 SVG 文件（单区域）或目录（多区域, 默认 ./out）
  --regions "x0,y0,x1,y1;x0,y0,x1,y1"
                          手动指定区域（默认自动: 全图按行列投影切分）
  --bg R,G,B             背景色（默认自动 = 全图最常见颜色）
  --bg-dist N            前景/背景判定距离阈值（默认 48）
  --upscale N            超采样倍率（默认 4）
  --eps N                Douglas-Peucker 简化容差, 原始像素（默认 0.4）
  --min-area N           最小保留面积, 原始像素²（默认 2.0）
  --mode auto|full       auto=结构角色层(边框/主体/白图标/深色块);
                         full=全部颜色簇层（默认 full；auto 用于简化色块）
  --whole                每个指定区域作为一个图形，不自动拆开
  --split                所有区域均按行列投影自动拆分
  --keep-background      不移除不透明图片的背景色（适合铺满画面的图片）
  --names a.svg,b.svg    多区域时依次指定输出文件名（相对 -o 目录）
  --preview              同时输出每个图形的 3x 渲染预览 PNG（_prev_*.png）

示例:
  python vectorize.py 截图.png --bg 30,167,97 -o assets/custom/ui --preview
"""
import zlib, struct, os, sys, argparse
from collections import Counter

UP = 4            # 超采样倍率（可被 --upscale 覆盖）
RDP_EPS = 1.6     # 4x 坐标系默认容差 = --eps * UP
BG_DIST = 48      # 前景判定阈值
MIN_AREA4 = 32    # 4x 坐标系下最小环面积 (= --min-area * UP^2)
MAX_UPSAMPLED_PIXELS = 8_000_000  # 单区域预算，避免大图超采样耗尽内存

# ---------------- PNG 解码 ----------------
def read_png(path):
    """解码非隔行 PNG，统一输出 RGBA；不支持的格式明确报错。"""
    with open(path, 'rb') as f:
        data = f.read()
    if data[:8] != b'\x89PNG\r\n\x1a\n':
        raise ValueError('不是 PNG 文件')
    pos = 8
    idat = []
    palette = transparency = None
    header = None
    while pos + 12 <= len(data):
        ln = struct.unpack('>I', data[pos:pos+4])[0]
        if pos + 12 + ln > len(data):
            raise ValueError('PNG 数据块不完整')
        typ = data[pos+4:pos+8]
        chunk = data[pos+8:pos+8+ln]
        if typ == b'IHDR':
            header = struct.unpack('>IIBBBBB', chunk)
        elif typ == b'PLTE':
            palette = chunk
        elif typ == b'tRNS':
            transparency = chunk
        elif typ == b'IDAT':
            idat.append(chunk)
        elif typ == b'IEND':
            break
        pos += 12 + ln
    if not header or not idat:
        raise ValueError('PNG 缺少 IHDR 或 IDAT')
    w, h, bd, ct, compression, filtering, interlace = header
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}
    allowed = {0: (1, 2, 4, 8, 16), 2: (8, 16), 3: (1, 2, 4, 8),
               4: (8, 16), 6: (8, 16)}
    if not w or not h or ct not in allowed or bd not in allowed[ct]:
        raise ValueError('不支持的 PNG 色彩类型或位深: %s/%s' % (ct, bd))
    if compression != 0 or filtering != 0 or interlace != 0:
        raise ValueError('暂不支持隔行或非标准 PNG 编码')
    if ct == 3 and (not palette or len(palette) % 3):
        raise ValueError('索引 PNG 缺少有效调色板')
    ch = channels[ct]
    stride = (w * ch * bd + 7) // 8
    bpp = max(1, (ch * bd + 7) // 8)
    raw = zlib.decompress(b''.join(idat))
    if len(raw) != h * (stride + 1):
        raise ValueError('PNG 像素数据长度不正确')
    out = bytearray(w * h * 4)
    prev = bytearray(stride)
    p = 0
    for y in range(h):
        f = raw[p]; p += 1
        line = bytearray(raw[p:p+stride]); p += stride
        if f > 4:
            raise ValueError('不支持的 PNG 行滤波器: %s' % f)
        for i in range(stride):
            a = line[i-bpp] if i >= bpp else 0
            b = prev[i]
            c = prev[i-bpp] if i >= bpp else 0
            if f == 1:
                pred = a
            elif f == 2:
                pred = b
            elif f == 3:
                pred = (a + b) // 2
            elif f == 4:
                pp = a + b - c
                pa, pb, pc = abs(pp-a), abs(pp-b), abs(pp-c)
                pred = a if pa <= pb and pa <= pc else (b if pb <= pc else c)
            else:
                pred = 0
            line[i] = (line[i] + pred) & 255
        for x in range(w):
            if bd < 8:
                bit = x * bd
                vals = [(line[bit // 8] >> (8 - bd - bit % 8)) & ((1 << bd) - 1)]
            elif bd == 16:
                start = x * ch * 2
                vals = [struct.unpack_from('>H', line, start + i*2)[0] for i in range(ch)]
            else:
                start = x * ch
                vals = list(line[start:start+ch])
            maxv = (1 << bd) - 1
            scale = lambda v: (v * 255 + maxv // 2) // maxv
            alpha = 255
            if ct == 3:
                idx = vals[0]
                if idx * 3 + 2 >= len(palette):
                    raise ValueError('PNG 调色板索引越界')
                r, g, b = palette[idx*3:idx*3+3]
                if transparency and idx < len(transparency):
                    alpha = transparency[idx]
            elif ct in (0, 4):
                r = g = b = scale(vals[0])
                if ct == 4:
                    alpha = scale(vals[1])
                elif transparency and len(transparency) >= 2 and vals[0] == struct.unpack('>H', transparency[:2])[0]:
                    alpha = 0
            else:
                r, g, b = (scale(v) for v in vals[:3])
                if ct == 6:
                    alpha = scale(vals[3])
                elif transparency and len(transparency) >= 6 and tuple(vals[:3]) == struct.unpack('>HHH', transparency[:6]):
                    alpha = 0
            j = (y*w+x)*4
            out[j:j+4] = bytes((r, g, b, alpha))
        prev = line
    return w, h, 4, out

class Img:
    def __init__(self, w, h, ch, buf):
        self.w, self.h, self.ch, self.buf = w, h, ch, buf
    def rgb(self, x, y):
        i = (y * self.w + x) * self.ch
        return self.buf[i], self.buf[i+1], self.buf[i+2]
    def rgba(self, x, y):
        i = (y * self.w + x) * self.ch
        return tuple(self.buf[i:i+4])

def dist2(c1, c2):
    return (c1[0]-c2[0])**2 + (c1[1]-c2[1])**2 + (c1[2]-c2[2])**2

def hexc(c):
    return "#%02x%02x%02x" % tuple(min(255, max(0, int(v))) for v in c)

def luminance(c):
    return 0.299*c[0] + 0.587*c[1] + 0.114*c[2]

# ---------------- 双线性 k 倍超采样 ----------------
def upsample(img, x0, y0, x1, y1, k):
    """以像素中心为采样点，对预乘透明度插值，避免透明边缘混入隐藏颜色。"""
    import math
    w, h = x1-x0, y1-y0
    ow, oh = w*k, h*k
    out = bytearray(ow*oh*4)
    for oy in range(oh):
        sy = y0 + (oy + 0.5) / k - 0.5
        iy = math.floor(sy); fy = sy - iy
        ylo, yhi = max(0, min(img.h-1, iy)), max(0, min(img.h-1, iy+1))
        for ox in range(ow):
            sx = x0 + (ox + 0.5) / k - 0.5
            ix = math.floor(sx); fx = sx - ix
            xlo, xhi = max(0, min(img.w-1, ix)), max(0, min(img.w-1, ix+1))
            r = g = b = alpha = 0.0
            for yy, wy in ((ylo, 1-fy), (yhi, fy)):
                for xx, wx in ((xlo, 1-fx), (xhi, fx)):
                    pr, pg, pb, pa = img.rgba(xx, yy)
                    ww = wx*wy
                    aw = pa*ww
                    alpha += aw
                    r += pr*aw; g += pg*aw; b += pb*aw
            j = (oy*ow + ox)*4
            if alpha > 0:
                out[j] = min(255, int(r/alpha + 0.5))
                out[j+1] = min(255, int(g/alpha + 0.5))
                out[j+2] = min(255, int(b/alpha + 0.5))
            out[j+3] = min(255, int(alpha + 0.5))
    return ow, oh, out

# ---------------- 行列投影切分 ----------------
def runs_from(proj, min_gap, min_len):
    runs = []; s = None; empty = 0
    for i, v in enumerate(proj):
        if v > 0:
            if s is None:
                s = i
            empty = 0
        elif s is not None:
            empty += 1
            if empty >= min_gap:
                runs.append((s, i-empty+1)); s = None; empty = 0
    if s is not None:
        runs.append((s, len(proj)-empty))
    return [(a, b) for a, b in runs if b-a >= min_len]

def split_cells(fg, w, h, x0, y0, x1, y1, min_gap=3, min_len=20):
    cells = []
    rproj = [sum(fg[y*w+x] for x in range(x0, x1)) for y in range(y0, y1)]
    for (ry0, ry1) in runs_from(rproj, min_gap, min_len):
        cproj = [sum(fg[y*w+x] for y in range(y0+ry0, y0+ry1)) for x in range(x0, x1)]
        for (cx0, cx1) in runs_from(cproj, min_gap, min_len):
            cells.append((x0+cx0, y0+ry0, x0+cx1, y0+ry1))
    return cells

# ---------------- 颜色结构分析 ----------------
def analyze_structure(img, fg, w, h, cell, bg_col, mode):
    """识别 cell 内的颜色层。auto=结构角色; full=全部颜色簇。
    返回 [(z, color, role)] 按 z 升序即绘制顺序。"""
    x0, y0, x1, y1 = cell
    cnt = Counter()
    for y in range(y0, y1):
        for x in range(x0, x1):
            if fg[y*w+x] and img.rgba(x, y)[3] >= 192:
                cnt[img.rgb(x, y)] += 1
    if not cnt:
        for y in range(y0, y1):
            for x in range(x0, x1):
                if fg[y*w+x]:
                    cnt[img.rgb(x, y)] += 1
    if not cnt:
        return []
    buckets = {}
    for (r, g, b), n in cnt.items():
        key = (r//8, g//8, b//8)
        v = buckets.setdefault(key, [0, 0, 0, 0])
        v[0] += n; v[1] += r*n; v[2] += g*n; v[3] += b*n
    # 不把抗锯齿像素都当独立色块，同时保留真实的小面积色块。
    groups = []
    for n, rs, gs, bs in sorted(buckets.values(), reverse=True):
        c = (rs/n, gs/n, bs/n)
        match = min(range(len(groups)), key=lambda i: dist2(c, groups[i][0]), default=None)
        if match is not None and dist2(c, groups[match][0]) < 18*18:
            old, count = groups[match]
            groups[match] = (tuple((old[i]*count + c[i]*n)/(count+n) for i in range(3)), count+n)
        elif len(groups) < 64:
            groups.append((c, n))
    total_count = sum(cnt.values())
    centers = [(c, n) for c, n in groups if n >= max(1, total_count * 0.001)]
    def refine(center):
        samples = [(c, n) for c, n in cnt.items() if dist2(c, center) < 12*12]
        n = sum(v for _, v in samples)
        return tuple(sum(c[i]*v for c, v in samples)/n for i in range(3)) if n else center
    if mode == 'full':
        # 一视同仁: 所有簇都输出, 按面积降序 = z 升序(大色块垫底)
        out = []
        for i, (c, n) in enumerate(sorted(centers, key=lambda t: -t[1])):
            out.append((i, c, 'c%d' % i))
        return out
    # auto: 结构角色
    body_c, body_n = max(centers, key=lambda t: t[1])
    total = sum(n for _, n in centers)
    def pick(pred):
        best = None
        for c, n in centers:
            if pred(c) and n >= max(1, total*0.01):
                if best is None or n > best[1]:
                    best = (c, n)
        return best[0] if best else None
    icon = pick(lambda c: min(c) > 200)
    dark = pick(lambda c: max(c) < 90)
    # 边框: 外边界像素（紧邻非前景、且不接近背景）的众数色, 需暗于 body
    ecnt = Counter()
    for y in range(max(1, y0), min(h-1, y1)):
        for x in range(max(1, x0), min(w-1, x1)):
            p = y*w+x
            if not fg[p]:
                continue
            if not (fg[p-1] and fg[p+1] and fg[p-w] and fg[p+w]):
                c = img.rgb(x, y)
                if dist2(c, bg_col) > 40*40:
                    ecnt[(c[0]//8*8+4, c[1]//8*8+4, c[2]//8*8+4)] += 1
    border = None
    if ecnt:
        cand = max(ecnt, key=lambda c: ecnt[c])
        cand = refine(cand)
        if luminance(cand) < luminance(body_c) - 18:
            border = cand
    out = []
    if border:
        out.append((0, border, 'border'))
    out.append((1, body_c, 'body'))
    if dark:
        out.append((2, dark, 'dark'))
    if icon:
        out.append((3, icon, 'icon'))
    return out

# ---------------- 裂缝轮廓追踪（fill-on-left, 左转优先） ----------------
def trace_contours(mask, w, h):
    edges = {}
    def filled(x, y):
        return 0 <= x < w and 0 <= y < h and mask[y*w+x]
    for y in range(h):
        row = y*w
        for x in range(w):
            if not mask[row+x]:
                continue
            if not filled(x, y-1): edges[(x+1, y,   -1, 0)] = 1
            if not filled(x-1, y): edges[(x,   y,    0, 1)] = 1
            if not filled(x, y+1): edges[(x,   y+1,  1, 0)] = 1
            if not filled(x+1, y): edges[(x+1, y+1,  0,-1)] = 1
    used = set()
    loops = []
    for start in edges:
        if start in used:
            continue
        loop = [start[:2]]
        cur = start
        while True:
            used.add(cur)
            vx, vy, dx, dy = cur
            nxt_v = (vx+dx, vy+dy)
            found = None
            for cd in ((dy, -dx), (dx, dy), (-dy, dx), (-dx, -dy)):
                key = (nxt_v[0], nxt_v[1], cd[0], cd[1])
                if key in edges and key not in used:
                    found = key; break
            if found is None:
                break
            loop.append(nxt_v)
            cur = found
            if cur == start:
                break
        if len(loop) >= 4:
            loops.append(loop)
    return loops

def rdp(pts, eps):
    if len(pts) < 3:
        return pts
    keep = [False]*len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts)-1)]
    while stack:
        a, b = stack.pop()
        if b <= a+1:
            continue
        ax, ay = pts[a]; bx, by = pts[b]
        dx, dy = bx-ax, by-ay
        L2 = dx*dx + dy*dy
        best = -1.0; bi = -1
        for i in range(a+1, b):
            px, py = pts[i]
            if L2 == 0:
                d2 = (px-ax)**2 + (py-ay)**2
            else:
                t = max(0.0, min(1.0, ((px-ax)*dx + (py-ay)*dy) / L2))
                d2 = (px-ax-t*dx)**2 + (py-ay-t*dy)**2
            if d2 > best:
                best = d2; bi = i
        if best > eps*eps:
            keep[bi] = True
            stack.append((a, bi)); stack.append((bi, b))
    return [p for p, k in zip(pts, keep) if k]

def simplify_loop(loop, eps):
    pts = loop[:-1] if loop[0] == loop[-1] else loop[:]
    if len(pts) < 3:
        return []
    out = rdp(pts + [pts[0]], eps)
    return out[:-1] if len(out) > 1 and out[0] == out[-1] else out

def loop_area(lp):
    a = 0.0
    j = len(lp)-1
    for i in range(len(lp)):
        a += lp[j][0]*lp[i][1] - lp[i][0]*lp[j][1]
        j = i
    return abs(a) / 2.0

# ---------------- 连通域 ----------------
def components(mask, w, h):
    lbl = [0]*(w*h); comps = []; cur = 0
    for s in range(w*h):
        if mask[s] and not lbl[s]:
            cur += 1
            stack = [s]; lbl[s] = cur; pix = [s]
            while stack:
                p = stack.pop()
                x, y = p % w, p // w
                for q in ((x>0 and p-1), (x<w-1 and p+1),
                          (y>0 and p-w), (y<h-1 and p+w)):
                    if q and mask[q] and not lbl[q]:
                        lbl[q] = cur; stack.append(q); pix.append(q)
            xs = [p % w for p in pix]; ys = [p // w for p in pix]
            comps.append({'pix': pix, 'x0': min(xs), 'x1': max(xs),
                          'y0': min(ys), 'y1': max(ys), 'n': len(pix)})
    return comps

# ---------------- 单图形矢量化 ----------------
def process_cell(img, fg, w, h, cell, bg_col, tag, args):
    x0, y0, x1, y1 = cell
    layers_def = analyze_structure(img, fg, w, h, cell, bg_col, args.mode)
    if not layers_def:
        return None
    up = args.upscale
    uw, uh, upx = upsample(img, x0, y0, x1, y1, up)
    centers = [c for z, c, role in layers_def]
    cls = [0]*(uw*uh)
    for i in range(uw*uh):
        j = i*4
        if args.alpha_mode and upx[j+3] < 128:
            continue
        c = (upx[j], upx[j+1], upx[j+2])
        best = min(range(len(centers)), key=lambda ci: dist2(c, centers[ci]))
        if not args.alpha_mode and not args.keep_background:
            # 相邻纯色色块等距离的位置近似边界，避免固定阈值吃掉靠近背景的浅色边缘。
            if dist2(c, bg_col) <= dist2(c, centers[best]):
                continue
        cls[i] = best + 1
    min_area4 = args.min_area * up * up
    eps4 = args.eps * up
    layers = []
    for ci, (z, col, role) in enumerate(layers_def, start=1):
        m = bytearray(uw*uh)
        for i in range(uw*uh):
            if cls[i] == ci:
                m[i] = 1
        loops = trace_contours(m, uw, uh)
        polys = []
        for lp in loops:
            if loop_area(lp) < min_area4:
                continue
            s = simplify_loop(lp, eps4)
            if len(s) >= 3:
                polys.append([(px/up + x0, py/up + y0) for px, py in s])
        if polys:
            layers.append((z, col, polys))
        print("  %s %-6s %-8s %d 环" % (tag, role, hexc(col), len(polys)))
    if not layers:
        return None
    return {'layers': layers, 'x0': x0, 'y0': y0}

# ---------------- SVG 输出 ----------------
def emit_svg(path, res):
    layers = res['layers']
    xs = []; ys = []
    for z, col, polys in layers:
        for poly in polys:
            for px, py in poly:
                xs.append(px); ys.append(py)
    if not xs:
        return False
    vx0, vx1 = min(xs), max(xs); vy0, vy1 = min(ys), max(ys)
    dim = max(vx1-vx0, vy1-vy0)
    if dim <= 0:
        return False
    scale = 60.0/dim
    ox = 32 - scale*(vx0+vx1)/2
    oy = 32 - scale*(vy0+vy1)/2
    body = []
    for z, col, polys in sorted(layers, key=lambda t: t[0]):
        d = []
        for poly in polys:
            pts = [(ox + px*scale, oy + py*scale) for px, py in poly]
            d.append("M" + " ".join("%.2f %.2f" % p for p in pts) + "Z")
        body.append('<path fill="%s" fill-rule="evenodd" d="%s"/>' % (hexc(col), "".join(d)))
    svg = ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" '
           'width="64" height="64">\n' + "\n".join(body) + "\n</svg>\n")
    with open(path, "w", encoding="utf-8") as f:
        f.write(svg)
    return True

# ---------------- 预览 PNG ----------------
def write_png(path, w, h, rgb):
    raw = bytearray()
    for y in range(h):
        raw.append(0)
        raw += rgb[y*w*3:(y+1)*w*3]
    def chunk(typ, dat):
        c = struct.pack('>I', len(dat)) + typ + dat
        return c + struct.pack('>I', zlib.crc32(typ+dat) & 0xffffffff)
    out = b'\x89PNG\r\n\x1a\n'
    out += chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0))
    out += chunk(b'IDAT', zlib.compress(bytes(raw), 6))
    out += chunk(b'IEND', b'')
    open(path, 'wb').write(out)

def render_preview(res, bg_col, path, k=3, transparent=False):
    xs = []; ys = []
    for z, col, polys in res['layers']:
        for poly in polys:
            for px, py in poly:
                xs.append(px); ys.append(py)
    vx0, vy0 = min(xs)-1, min(ys)-1
    vx1, vy1 = max(xs)+1, max(ys)+1
    bw, bh = int((vx1-vx0)*k), int((vy1-vy0)*k)
    cv = bytearray(bytes((int(bg_col[0]), int(bg_col[1]), int(bg_col[2])))*(bw*bh))
    if transparent:
        # 预览用纯色棋盘区分透明背景；最终 SVG 仍然保持透明。
        for y in range(bh):
            for x in range(bw):
                shade = 192 if ((x // (4*k)) + (y // (4*k))) % 2 else 224
                j = (y*bw+x)*3
                cv[j:j+3] = bytes((shade, shade, shade))
    for z, col, polys in sorted(res['layers'], key=lambda t: t[0]):
        cov = bytearray(bw*bh)
        for poly in polys:
            P = [((px-vx0)*k, (py-vy0)*k) for px, py in poly]
            n = len(P)
            yys = [p[1] for p in P]
            yy0 = max(0, int(min(yys))); yy1 = min(bh-1, int(max(yys))+1)
            for y in range(yy0, yy1+1):
                yc = y + 0.5
                xxs = []
                j = n-1
                for i in range(n):
                    xa, ya = P[i]; xb, yb = P[j]
                    if (ya <= yc < yb) or (yb <= yc < ya):
                        xxs.append(xa + (yc-ya)*(xb-xa)/(yb-ya))
                    j = i
                xxs.sort()
                for kk in range(0, len(xxs)-1, 2):
                    sa, sb = int(xxs[kk]+0.5), int(xxs[kk+1]+0.5)
                    for x in range(max(0, sa), min(bw, sb+1)):
                        cov[y*bw+x] ^= 1
        for i in range(bw*bh):
            if cov[i]:
                j = i*3
                cv[j] = int(col[0]); cv[j+1] = int(col[1]); cv[j+2] = int(col[2])
    write_png(path, bw, bh, cv)

# ---------------- 主流程 ----------------
def main():
    ap = argparse.ArgumentParser(description="通用栅格转矢量工具")
    ap.add_argument("input", help="输入 PNG")
    ap.add_argument("-o", "--output", default="out",
                    help="输出 SVG 文件（单区域）或目录（多区域），默认 ./out")
    ap.add_argument("--regions", default="",
                    help='手动区域 "x0,y0,x1,y1;x0,y0,x1,y1"（默认全图自动切分）')
    ap.add_argument("--bg", default="", help="背景色 R,G,B（默认自动）")
    ap.add_argument("--bg-dist", type=float, default=BG_DIST)
    ap.add_argument("--upscale", type=int, default=UP)
    ap.add_argument("--eps", type=float, default=0.4, help="简化容差（原始像素）")
    ap.add_argument("--min-area", type=float, default=2.0, help="最小面积（原始像素²）")
    ap.add_argument("--mode", choices=["auto", "full"], default="full",
                    help="full 保留多个颜色簇（默认）；auto 简化为结构色")
    group = ap.add_mutually_exclusive_group()
    group.add_argument("--whole", action="store_true", help="每个区域作为一个图形")
    group.add_argument("--split", action="store_true", help="按行列投影切分图形")
    ap.add_argument("--keep-background", action="store_true", help="保留不透明背景")
    ap.add_argument("--names", default="", help="多区域输出文件名, 逗号分隔")
    ap.add_argument("--preview", action="store_true", help="输出 3x 预览 PNG")
    args = ap.parse_args()
    if args.upscale < 1 or args.upscale > 16:
        ap.error('--upscale 必须在 1 到 16 之间')
    if args.eps < 0 or args.min_area < 0 or args.bg_dist < 0:
        ap.error('--eps、--min-area、--bg-dist 不能为负数')

    try:
        w, h, ch, buf = read_png(args.input)
    except (OSError, ValueError, zlib.error, struct.error) as e:
        ap.error(str(e))
    img = Img(w, h, ch, buf)
    args.alpha_mode = any(buf[i] < 255 for i in range(3, len(buf), 4))
    print("source: %dx%d RGBA, transparent=%s" % (w, h, args.alpha_mode))

    if args.bg:
        try:
            bg_col = tuple(int(v) for v in args.bg.split(","))
            if len(bg_col) != 3 or any(v < 0 or v > 255 for v in bg_col):
                raise ValueError()
        except ValueError:
            ap.error('--bg 必须是三个 0 到 255 的整数，如 30,167,97')
    else:
        # 不透明图片从边缘估计背景，避免主体面积大时被误当作背景。
        cc = Counter()
        for x in range(w):
            cc[img.rgb(x, 0)] += 1
            cc[img.rgb(x, h-1)] += 1
        for y in range(1, h-1):
            cc[img.rgb(0, y)] += 1
            cc[img.rgb(w-1, y)] += 1
        bg_col = cc.most_common(1)[0][0]
    print("bg = %s%s" % (hexc(bg_col), ' (透明度优先)' if args.alpha_mode else ''))

    fg = bytearray(w*h)
    th = args.bg_dist*args.bg_dist
    for y in range(h):
        base = y*w
        for x in range(w):
            if args.alpha_mode:
                fg[base+x] = 1 if img.rgba(x, y)[3] > 0 else 0
            elif args.keep_background or dist2(img.rgb(x, y), bg_col) > th:
                fg[base+x] = 1

    # 区域
    if args.regions:
        regions = []
        try:
            for rs in args.regions.split(";"):
                x0, y0, x1, y1 = (int(v) for v in rs.split(","))
                if not (0 <= x0 < x1 <= w and 0 <= y0 < y1 <= h):
                    raise ValueError()
                regions.append((x0, y0, x1, y1))
        except ValueError:
            ap.error('--regions 应为图像范围内的 x0,y0,x1,y1，多个区域用分号分隔')
    else:
        regions = [(0, 0, w, h)]

    # 带透明度的图标通常由多个不相连部件构成，默认保留为一个整体。
    split = args.split or not (args.whole or args.alpha_mode or args.keep_background)
    cells = []
    for rx0, ry0, rx1, ry1 in regions:
        if split:
            cells += split_cells(fg, w, h, rx0, ry0, rx1, ry1, min_len=1)
        elif any(fg[y*w+x] for y in range(ry0, ry1) for x in range(rx0, rx1)):
            cells.append((rx0, ry0, rx1, ry1))
    print("cells: %d" % len(cells))
    for c in cells:
        print("  cell=(%d,%d)-(%d,%d)" % c)
    if not cells:
        print("未发现前景图形")
        return
    for x0, y0, x1, y1 in cells:
        if (x1-x0) * (y1-y0) * args.upscale**2 > MAX_UPSAMPLED_PIXELS:
            ap.error('区域超采样后超过 %d 像素；请调低 --upscale 或使用 --regions 裁分' % MAX_UPSAMPLED_PIXELS)

    # 输出路径
    names = [n for n in args.names.split(",") if n]
    if len(cells) == 1:
        path = (args.output if args.output.lower().endswith(".svg")
                else os.path.join(args.output, "shape_1.svg"))
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        paths = [path]
    else:
        outdir = args.output
        os.makedirs(outdir, exist_ok=True)
        if names and len(names) >= len(cells):
            paths = [os.path.join(outdir, n) for n in names[:len(cells)]]
        else:
            stem = os.path.splitext(os.path.basename(args.input))[0]
            paths = [os.path.join(outdir, "%s_%d.svg" % (stem, i+1))
                     for i in range(len(cells))]

    ok = 0
    for i, cell in enumerate(cells):
        r = process_cell(img, fg, w, h, cell, bg_col, "#%d" % i, args)
        if r:
            if emit_svg(paths[i], r):
                ok += 1; print("wrote %s" % paths[i])
            if args.preview:
                pv = os.path.splitext(paths[i])[0] + "_prev.png"
                render_preview(r, bg_col, pv, transparent=args.alpha_mode and not args.bg)
                print("preview %s" % pv)
    print("total: %d/%d" % (ok, len(cells)))

if __name__ == "__main__":
    main()
