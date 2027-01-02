// sim/mob-shape.js — 生物视觉尺寸与 SVG 轮廓碰撞数学（无 DOM）
'use strict';

const PLAYER_VISUAL_D = 13.2 * 1.2 * 2;
const MOB_DIAM_BASE = 1.9 * 0.65;                          // common ≈ 1.235
const _MOB_OLD_STEP = Math.pow(4.5 / 1.9, 1 / 4);          // 旧表步进（仅用于校准点换算）
const MOB_DIAM_STEP = Math.pow(
  (1.9 * Math.pow(_MOB_OLD_STEP, 6)) / MOB_DIAM_BASE, 1 / 5);   // ≈ 1.4118
const MOB_DIAM = (function () {
  const o = {};
  const order = ['common', 'unusual', 'rare', 'epic', 'legendary', 'mythic', 'ultra', 'super', 'eternal'];
  for (let i = 0; i < order.length; i++) o[order[i]] = MOB_DIAM_BASE * Math.pow(MOB_DIAM_STEP, i);
  return o;
})();
// 注：生物体型【只用稀有度表】，不再有"按生物种类偏移几档"的特例。
// 各生物的相对大小由 SpriteStore 的固定比例裁剪决定（所有贴图共用同一个裁剪框，
// 以瓢虫的实际图案范围为基准标定）—— 素材画多大就显示多大。
//
// 个别生物需要整体比同稀有度的瓢虫更大/更小：用【等比倍数】而不是"偏移几档"。
//   bee = 1.395：使蜜蜂 common 正好等于原本 unusual 的大小（所有稀有度同比例放大）
// 体型倍率已迁到数据表（data.js 的 MOB_TRAITS.sizeScale），Mob 构造时读 type.sizeScale。
// 本文件只负责"给定尺寸后如何算轮廓"，不再持有物种名单。

// 贴图朝向补偿：项目使用的生物素材统一按 florr.io 口径绘制，头朝【左上 45°】（= -135°）。
// 绘制与碰撞统一在 facing 上加这个偏角，使头始终朝向实际移动方向。
// 【通用规则，不逐个物种登记】：所有生物贴图默认补偿 +135°；
// 只有素材本身没有方向（或方向不同）的贴图才进例外表。
const MOB_ART_ROT_DEFAULT = Math.PI * 3 / 4;
const MOB_ART_ROT_EXCEPT = {
  pollen: 0,   // Bumble Bee 尾部产出的 Pollen（球状，无头）
};
// 按【实际使用的贴图 key】取朝向补偿（蜈蚣头 12_h / 身 12_b、蜂 11_empty 等）。
// 未登记例外的贴图一律走默认值，新增物种不需要再补表。
function mobArtRot(key) {
  if (key == null) return MOB_ART_ROT_DEFAULT;
  const v = MOB_ART_ROT_EXCEPT[String(key)];
  return (v != null) ? v : MOB_ART_ROT_DEFAULT;
}
// 瓢虫描边圈独立图层（assets/custom/entities/3_ring.svg，main.js 预加载）：
// 渲染专用的生物素材统一放在 assets/custom/entities/，assets/mobs/ 只存原始贴图。
// 绘制顺序 = 本体(无圈) -> 随机圆点 -> 描边圈，圆点永远压在圈的下面。
// RING_RECT = 圈在 base 贴图（3.svg）坐标系里的比例矩形（tools/_split_ring.py 算出）。
const LADYBUG_RING_KEY = 'mob3ring';
const LADYBUG_RING_RECT = [-0.0582, -0.0590, 1.1172, 1.1181];
// 生物 SVG 的实际图案只占 viewBox 的一部分（外圈是 clipPath 留白），
// 运行时按 alpha 通道实测包围盒并裁剪（见 SpriteStore.artCanvas）。

// 全实体共用的血条尺寸（花朵与昆虫同一份公式）。
// 长度 = 基准公式 ×1.3；高度不变。
const HPBAR_W = Math.max(30, Math.min(
  PLAYER_VISUAL_D * MOB_DIAM_BASE / 2 * 1.7,
  PLAYER_VISUAL_D * MOB_DIAM_BASE / 2 * 1.9)) * 1.9 * 0.6 * 1.3;
const HPBAR_H = 6.6 * 0.8;

// —— 生物碰撞箱：取自 SVG 实绘图形的轮廓多边形（marching squares 提取）——
// 网格直接取自渲染像素，因此凹形（瓢虫头凹槽）也能表达；多边形顶点表与地图碰撞同形态，
// 消费方做「圆 vs 多边形」求交（思路同 map.js 的 circleContact）。

// 生物轮廓几何核心：本地坐标下求"最近点 + 是否在内"。
// 圆-多边形求交、花瓣吸附落点都复用这一份几何。
// 【一趟循环】内外判定与最近点在同一次遍历里算完（原来是两趟，等于顶点扫描成本翻倍）。
// 花瓣每 tick 对每只近邻生物都要问一次，生物一多就是可见的掉帧。
function _mobLocalNearest(poly, D, lx, ly) {
  const pts = poly.pts;
  const n = pts.length;
  // 内外判定 = 射线法（与绕向无关，轮廓提取不保证绕向）；最近点 = 逐边投影
  let inside = false;
  let bx = 0, by = 0, bd2 = Infinity;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const ax = pts[j][0] * D, ay = pts[j][1] * D;
    const ex = pts[i][0] * D - ax, ey = pts[i][1] * D - ay;
    // 内外：只看边 j->i 的纵向跨越
    if ((ay > ly) !== (ay + ey > ly) && lx < (ex) * (ly - ay) / (ey) + ax) inside = !inside;
    // 最近点：同一条边 j->i
    const len2 = ex * ex + ey * ey || 1e-9;
    let t = ((lx - ax) * ex + (ly - ay) * ey) / len2;
    t = t < 0 ? 0 : (t > 1 ? 1 : t);
    const px = ax + t * ex, py = ay + t * ey;
    const ddx = lx - px, ddy = ly - py;
    const d2 = ddx * ddx + ddy * ddy;
    if (d2 < bd2) { bd2 = d2; bx = px; by = py; }
  }
  return { px: bx, py: by, dist: Math.sqrt(bd2), inside };
}

// 贴图旋转（facing + artRot），与 draw 完全一致。
// 【每步只算一次】：cos/sin 是全进程最热的三角函数（花瓣×生物×每 tick 命中判定都问它），
// 但同一只生物在同一步里 facing/artRot 不会变 —— 按 (facing + artRot) 缓存即可。
// 返回值是模块内复用的暂存对象（调用方一律立刻解构出 c/s，不要长期持有）。
const _MOB_ROT = { c: 1, s: 0 };
function _mobRot(m) {
  const rot = m.facing + (m.artRot || 0);
  if (m._rotKey !== rot) {
    m._rotKey = rot;
    m._rotC = Math.cos(rot);
    m._rotS = Math.sin(rot);
  }
  _MOB_ROT.c = m._rotC;
  _MOB_ROT.s = m._rotS;
  return _MOB_ROT;
}

// 圆 vs 生物轮廓多边形。命中返回 { nx, ny, depth }（世界空间法线，指向生物外），否则 null。
// 复杂度 = O(顶点数)，顶点已抽样简化（通常几十个），比逐格扫描更快。
function circleVsMobPoly(m, cx, cy, cr) {
  const poly = m.shape;
  if (!poly || !poly.pts || poly.pts.length < 3) return null;
  const D = m.collSize;
  // 世界 -> 生物本地（贴图随 facing + artRot 旋转，与绘制完全一致）
  const { c, s } = _mobRot(m);
  const dx = cx - m.x, dy = cy - m.y;
  const lx = dx * c + dy * s, ly = -dx * s + dy * c;
  // 粗判：本地外接圆
  const rr = D * poly.r + cr;
  if (lx * lx + ly * ly > rr * rr) return null;

  const q = _mobLocalNearest(poly, D, lx, ly);
  if (!q.inside && q.dist >= cr) return null;      // 完全在外且没碰到
  let nlx, nly;
  if (q.dist > 1e-6) {
    nlx = (lx - q.px) / q.dist; nly = (ly - q.py) / q.dist;
    if (q.inside) { nlx = -nlx; nly = -nly; }      // 圆心在内部：法线反向（指向出口）
  } else { nlx = 1; nly = 0; }
  const depth = q.inside ? cr + q.dist : cr - q.dist;
  if (depth <= 0) return null;
  // 本地法线 -> 世界
  return { nx: nlx * c - nly * s, ny: nlx * s + nly * c, depth };
}

// 轮廓上离 (x,y) 最近的点（世界坐标）+ 外法线 + 距离（在内为负）。
// 花瓣吸附的落点必须贴着【真实外形】——用外接圆会把花瓣拉到空气里（"飘"）。
function mobShapeNearest(m, x, y) {
  // 轮廓是【懒建】的（spawnOne / 首次绘制 / 首次被碰）。这里补一次：
  // 花瓣吸附只看"到轮廓边缘的距离"，如果这只生物还没被任何东西碰过、
  // 形状还没建，poly 为 null -> 直接返回 null -> 永远吸不上（"自动锁敌没了"）。
  if (m && !m.shape && typeof m._ensureShape === 'function') m._ensureShape();
  const poly = m.shape;
  if (!poly || !poly.pts || poly.pts.length < 3) return null;   // 纯矢量：无多边形不吸附（首帧可能为空）
  const D = m.collSize;
  const { c, s } = _mobRot(m);
  const dx = x - m.x, dy = y - m.y;
  const lx = dx * c + dy * s, ly = -dx * s + dy * c;
  const q = _mobLocalNearest(poly, D, lx, ly);
  let nlx, nly;
  if (q.dist > 1e-6) {
    nlx = (lx - q.px) / q.dist; nly = (ly - q.py) / q.dist;
    if (q.inside) { nlx = -nlx; nly = -nly; }
  } else { nlx = 1; nly = 0; }
  return {
    x: m.x + (q.px * c - q.py * s),
    y: m.y + (q.px * s + q.py * c),
    nx: nlx * c - nly * s,
    ny: nlx * s + nly * c,
    dist: q.inside ? -q.dist : q.dist,
    inside: q.inside
  };
}

// 统一的生物碰撞入口：优先用 SVG 轮廓多边形（严格按几何形状判定），
// 轮廓尚未提取（贴图刚加载 / 提取失败）时退回外接圆，避免"完全不碰撞"。
// 返回 { nx, ny, depth }：法线由生物表面指向圆心（世界空间）。
function mobHitTest(m, cx, cy, cr) {
  const poly = m.shape;
  // 纯矢量碰撞：只认外形多边形，不回退外接圆（避免膨胀圆导致碰撞箱过大 / 隔很远就打到人）
  if (!(poly && poly.pts && poly.pts.length >= 3)) return null;   // 无矢量外形则无碰撞
  return circleVsMobPoly(m, cx, cy, cr);
}

// ---- 生物轮廓 vs 生物轮廓（SAT，含接触皮肤 pad）----
// 之前 _pairHit 对两个生物只拿 a.shape 去撞 b 的等面积圆：b 的碰撞箱不参与，
// 且结果随参数顺序变化（召唤物/长条形生物贴边时像"要贴到中心才算撞上"）。
// 这里两边都用各自的凸包做分离轴判定，法线统一由 a 指向 b。
// 凸包抽稀到 ≤16 顶点并缓存在 shape 上（每步 × 每对近邻，顶点太多会拖慢推挤）。
function _satHull(m) {
  const poly = m.shape;
  if (!poly || !poly.pts || poly.pts.length < 3) return null;
  if (poly._sat) return poly._sat;
  let h = (m.hull && m.hull.length >= 3) ? m.hull : poly.pts;
  if (h === poly.pts && typeof convexHull === 'function') {
    try { const hh = convexHull(h); if (hh && hh.length >= 3) h = hh; } catch (e) { /* 兜底用原点集 */ }
  }
  const MAX = 16;
  let pts = h;
  if (h.length > MAX) {
    pts = [];
    const step = h.length / MAX;
    for (let i = 0; i < MAX; i++) pts.push(h[Math.floor(i * step)]);
  }
  poly._sat = pts;
  return pts;
}

function mobVsMobHit(a, b, pad) {
  const k = pad || 0;
  const A0 = _satHull(a), B0 = _satHull(b);
  if (!A0 || !B0) return null;
  const Da = a.collSize, Db = b.collSize;
  // _mobRot 返回的是模块内复用对象：必须立刻解构，不能把两次调用存成两个变量
  const ra = _mobRot(a); const ac = ra.c, as = ra.s;
  const rb = _mobRot(b); const bc = rb.c, bs = rb.s;
  const A = new Array(A0.length), B = new Array(B0.length);
  for (let i = 0; i < A0.length; i++) {
    const wx = A0[i][0] * Da, wy = A0[i][1] * Da;
    A[i] = [a.x + wx * ac - wy * as, a.y + wx * as + wy * ac];
  }
  for (let i = 0; i < B0.length; i++) {
    const wx = B0[i][0] * Db, wy = B0[i][1] * Db;
    B[i] = [b.x + wx * bc - wy * bs, b.y + wx * bs + wy * bc];
  }
  let bestSep = -Infinity, bnx = 0, bny = 0;
  const axesOf = (P) => {
    for (let i = 0; i < P.length; i++) {
      const p1 = P[i], p2 = P[(i + 1) % P.length];
      const ex = p2[0] - p1[0], ey = p2[1] - p1[1];
      const len = Math.hypot(ex, ey);
      if (len < 1e-6) continue;
      const ax = -ey / len, ay = ex / len;
      let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
      for (let j = 0; j < A.length; j++) { const d = A[j][0] * ax + A[j][1] * ay; if (d < a0) a0 = d; if (d > a1) a1 = d; }
      for (let j = 0; j < B.length; j++) { const d = B[j][0] * ax + B[j][1] * ay; if (d < b0) b0 = d; if (d > b1) b1 = d; }
      // sep > 0 = 该轴上有间隙；sep < 0 = 重叠（-sep = 重叠量）
      const sep = Math.max(a0 - b1, b0 - a1);
      if (sep >= k) return false;                 // 找到分离轴（间隙 ≥ 皮肤）→ 不相交
      if (sep > bestSep) {
        bestSep = sep;
        const sign = ((b0 + b1) >= (a0 + a1)) ? 1 : -1;
        bnx = ax * sign; bny = ay * sign;
      }
    }
    return true;
  };
  if (!axesOf(A)) return null;
  if (!axesOf(B)) return null;
  return { nx: bnx, ny: bny, depth: k - bestSep };
}

// ---- 任意实体（可带自己的多边形外形）vs 生物外形 ----
// Wax 这类"大块落位实体"的碰撞箱必须严格等于它的形状，不能笼统用外接圆。
// shapePoly = 归一化顶点数组（相对实体中心，×cr 得到世界尺寸）；不带就退回圆形判定。
function entityHitMob(m, ent) {
  if (!ent) return null;
  const sp = ent.shapePoly;
  if (sp && sp.length >= 3) return polyVsMobPoly(m, sp, ent.x, ent.y, ent.cr || ent.r || 10);
  return mobHitTest(m, ent.x, ent.y, ent.cr || PETAL_R);
}

// 分离轴定理（SAT）：两个凸多边形是否相交，返回与 circleVsMobPoly 同口径的 {nx, ny, depth}
// （法线由生物指向实体），用于后续的推挤分离与伤害判定。
// 凸多边形 vs 圆：Wax（六边形）与玩家/生物的碰撞用这个，
// 而不是"半径相加"的圆判定 —— 六边形的角与边到中心的距离差 13%，用圆会提前或滞后接触。
// 返回 { depth, nx, ny }（法线由多边形指向圆心），未接触返回 null。
function polyVsCircle(sp, cx, cy, scale, px, py, pr) {
  if (!sp || sp.length < 3) return null;
  const pts = sp.map(([vx, vy]) => [cx + vx * scale, cy + vy * scale]);
  let inside = true;
  let bestD = Infinity, bx = 0, by = 0;
  for (let i = 0; i < pts.length; i++) {
    const p1 = pts[i], p2 = pts[(i + 1) % pts.length];
    const ex = p2[0] - p1[0], ey = p2[1] - p1[1];
    const len2 = ex * ex + ey * ey || 1;
    let t = ((px - p1[0]) * ex + (py - p1[1]) * ey) / len2;
    t = clamp(t, 0, 1);
    const qx = p1[0] + ex * t, qy = p1[1] + ey * t;
    const d = Math.hypot(px - qx, py - qy);
    if (d < bestD) { bestD = d; bx = qx; by = qy; }
    // 点是否在所有边内侧（凸多边形）
    const cross = ex * (py - p1[1]) - ey * (px - p1[0]);
    if (cross < 0) inside = false;
  }
  if (!inside && bestD >= pr) return null;             // 完全在外且没接触
  let nx, ny, depth;
  if (bestD > 1e-6) {
    nx = (px - bx) / bestD; ny = (py - by) / bestD;
    if (inside) { nx = -nx; ny = -ny; depth = pr + bestD; } else depth = pr - bestD;
  } else { nx = 1; ny = 0; depth = pr; }
  if (depth <= 0) return null;
  return { depth, nx, ny };
}

function polyVsMobPoly(m, sp, cx, cy, scale) {
  const poly = m.shape;
  if (!poly || !poly.pts || poly.pts.length < 3) return null;
  const D = m.collSize;
  const { c, s } = _mobRot(m);
  // 生物轮廓：本地归一化坐标 -> 世界
  const A = poly.pts.map(([px, py]) => {
    const wx = px * D, wy = py * D;
    return [m.x + wx * c - wy * s, m.y + wx * s + wy * c];
  });
  const B = sp.map(([px, py]) => [cx + px * scale, cy + py * scale]);
  // 粗判：两个外接圆
  const ar = D * poly.r, br = scale;
  const dx = cx - m.x, dy = cy - m.y;
  if (dx * dx + dy * dy > (ar + br) * (ar + br)) return null;
  let minOverlap = Infinity, nx = 0, ny = 0;
  for (const P of [A, B]) {
    for (let i = 0; i < P.length; i++) {
      const p1 = P[i], p2 = P[(i + 1) % P.length];
      const ex = p2[0] - p1[0], ey = p2[1] - p1[1];
      const len = Math.hypot(ex, ey);
      if (len < 1e-6) continue;
      const ax = -ey / len, ay = ex / len;
      let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
      for (const q of A) { const d = q[0] * ax + q[1] * ay; if (d < a0) a0 = d; if (d > a1) a1 = d; }
      for (const q of B) { const d = q[0] * ax + q[1] * ay; if (d < b0) b0 = d; if (d > b1) b1 = d; }
      const ov = Math.min(a1, b1) - Math.max(a0, b0);
      if (ov <= 0) return null;                    // 找到一条分离轴 -> 不相交
      if (ov < minOverlap) {
        minOverlap = ov;
        // 法线统一由生物(A)指向实体(B)
        const sign = (b0 + b1 > a0 + a1) ? 1 : -1;
        nx = ax * sign; ny = ay * sign;
      }
    }
  }
  return (minOverlap < Infinity) ? { nx, ny, depth: minOverlap } : null;
}

// 多节生物（蜈蚣每一节）的碰撞箱：【本节自己的贴图】的轮廓，而不是整个物种的贴图。
//   · 头节 artSvg = '12_h'（带触角的那张）→ MOB_SHAPES['12_h'] = 绿色身体（不含触角/腿）
//   · 身体节 artSvg = '12_b'                  → MOB_SHAPES['12_b'] = 绿色身体
//   · 12.svg 是【整条】蜈蚣的外形，只能用来画"物种图标"，套在一节上会又长又大，
//     所以取轮廓时一律按 artSvg（见 Mob._ensureShape），绝不回落到物种 id。
// 触角/腿脚/花纹在素材里是独立的 <path>，离线提取只取包围盒最大的那条主体路径
// （tools/gen_mob_shapes_vector.py 里有自检打印：主体 vs 全部部件的尺寸对比）。
