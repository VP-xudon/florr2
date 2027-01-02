// sim/physics.js — 统一物理世界：所有实体（玩家 / 生物 / 花瓣 / 落位实体）共用一套碰撞解算
// 'use strict';
//
// 【统一实体接口】参与物理的实体只需要这些字段：
//   x, y              位置
//   r                 等面积圆半径（粗判 / 网格用）
//   vx, vy            速度
//   weight            重量（反质量分配：越重越难被推动）
//   static            可选：true = 不可推动（硬碰撞，对方承担全部修正）
//   shape             可选：生物轮廓 { pts: 归一化多边形, r: 外接圆半径 }，随 facing+artRot 旋转
//   collSize          可选：shape 的世界尺寸（shape.pts × collSize = 世界半径）
//   shapePoly         可选：静态多边形（不随朝向旋转，如 Wax），归一化顶点 × cr
//   cr                可选：shapePoly 的世界半径
//
// 判定优先级（一个函数内分派，任何实体对都走这一条路）：
//   ① 轮廓 vs 圆（mobHitTest，随朝向旋转 —— 生物）
//   ② 多边形 vs 圆（polyVsCircle，不旋转 —— Wax 这类落位实体）
//   ③ 圆 vs 圆（兜底）
// 位置修正与冲量对【所有实体对】同一套反质量公式；static 方 inv=0，对方承担全部修正
// —— "硬碰撞"由此而来，不需要任何调用方写特判。
// 实体几何的【外接半径】（世界像素）：它的所有命中判定都必然落在这个圆内。
// 用它做 _pairHit 的第一道排除 —— 轮廓求交是 O(顶点数)，而生物互相推挤是
// "每步 × 每对近邻"的热点，绝大多数配对其实隔着好几条身位（实测占了 sysPush 的一大半）。
// 口径与各判定分支一致：
//   · 生物轮廓 = poly.r（顶点外接半径）× collSize
//   · 落位多边形 = cr × 顶点最大模长
//   · 其余（花瓣 / 玩家）= r / cr
function _pairBoundR(e) {
  if (!e) return 0;
  if (e.shape && e.shape.r > 0 && e.collSize > 0) return e.shape.r * e.collSize;
  if (e.shapePoly && e.shapePoly.length >= 3) {
    let m = e.shapePoly._maxR;
    if (m == null) {
      let d2 = 0;
      for (let i = 0; i < e.shapePoly.length; i++) {
        const vx = e.shapePoly[i][0], vy = e.shapePoly[i][1];
        const d = vx * vx + vy * vy;
        if (d > d2) d2 = d;
      }
      m = Math.sqrt(d2);
      e.shapePoly._maxR = m;
    }
    return m * (e.cr || e.r || 1);
  }
  const r1 = e.r || 0, r2 = e.cr || 0;
  return r1 > r2 ? r1 : r2;
}

// pad = 接触皮肤（px，默认 0）：把双方的等效半径都撑大 pad 来判"是否接触"。
// 【伤害判定必须带皮肤】：physicsPush 会把重叠【完全】消掉（pa+pb = depth），
// 紧接着的伤害判定若还用 pad=0，看到的永远是"刚好相切 → depth 0 → 不相交"，
// 于是只有深到推不开（顶着墙 / 被别的实体卡住）的那一下才结算 ——
// 表现就是"要贴到召唤物中心才掉血"。物理推挤本身仍然 pad=0（推到相切为止）。
function _pairHit(a, b, pad) {
  const k = pad || 0;
  // 快速排除：双方【外接圆 + 皮肤】都不相交 -> 不可能有几何重叠。
  // 轮廓求交是 O(顶点数)，而生物互相推挤是"每步 × 每对近邻"的热点。
  {
    const dx = b.x - a.x, dy = b.y - a.y;
    const rr = _pairBoundR(a) + _pairBoundR(b) + k * 2;
    if (dx * dx + dy * dy > rr * rr) return null;
  }
  // 判定优先级（一旦选定就返回该结果，绝不 fall through 到更粗的圆）：
  //   ① 静态多边形（shapePoly，Wax 这类落位实体）优先 —— 它的形状是"墙"，
  //     对方（玩家/生物）必须被这个真实多边形挡住；
  //   ② 生物轮廓（shape，随朝向旋转）；
  //   ③ 圆 vs 圆兜底。
  // 顺序不能颠倒：静态多边形的外接圆比其实际形状大一圈，
  // 用它参与判定会让碰撞范围大于 F3 显示的轮廓。
  if (b && b.shapePoly && b.shapePoly.length >= 3 && typeof polyVsCircle === 'function') {
    // polyVsCircle 的法线是 多边形 -> 圆心(a)，即 b -> a，取反成 a -> b
    const h = polyVsCircle(b.shapePoly, b.x, b.y, b.cr || b.r || 1, a.x, a.y, (a.r || 0) + k);
    return h ? { nx: -h.nx, ny: -h.ny, depth: h.depth } : null;
  }
  if (a && a.shapePoly && a.shapePoly.length >= 3 && typeof polyVsCircle === 'function') {
    return polyVsCircle(a.shapePoly, a.x, a.y, a.cr || a.r || 1, b.x, b.y, (b.r || 0) + k);
  }
  const aShape = !!(a && a.shape && a.shape.pts && a.shape.pts.length >= 3);
  const bShape = !!(b && b.shape && b.shape.pts && b.shape.pts.length >= 3);
  // ②a 两个生物都有轮廓：轮廓 vs 轮廓（双方碰撞箱都生效、与参数顺序无关）
  if (aShape && bShape && typeof mobVsMobHit === 'function') {
    return mobVsMobHit(a, b, k);
  }
  // ②b 只有一方有轮廓：轮廓 vs 另一方的圆（对方没有矢量外形时的兜底）
  if (aShape && typeof mobHitTest === 'function') {
    return mobHitTest(a, b.x, b.y, (b.r || 0) + k);
  }
  if (bShape && typeof mobHitTest === 'function') {
    const h = mobHitTest(b, a.x, a.y, (a.r || 0) + k);
    return h ? { nx: -h.nx, ny: -h.ny, depth: h.depth } : null;
  }
  // ⑤ 圆 vs 圆
  const dx = b.x - a.x, dy = b.y - a.y;
  const rr = (a.r || 0) + (b.r || 0) + k;
  const d2 = dx * dx + dy * dy;
  if (d2 >= rr * rr || d2 <= 1e-6) return null;
  const d = Math.sqrt(d2);
  return { nx: dx / d, ny: dy / d, depth: rr - d };
}

function physicsPush(a, b) {
  const hit = _pairHit(a, b);
  if (!hit || !(hit.depth > 0)) return;
  const nx = hit.nx, ny = hit.ny;                       // 统一为 a -> b
  const invA = a.static ? 0 : 1 / (a.weight || 1);
  const invB = b.static ? 0 : 1 / (b.weight || 1);
  const sum = (invA + invB) || 1;
  // 位置修正：按反质量分配（static 方不动，对方吃下全部重叠）
  const pa = hit.depth * invA / sum, pb = hit.depth * invB / sum;
  a.x -= nx * pa; a.y -= ny * pa;
  b.x += nx * pb; b.y += ny * pb;
  // 冲量：接近速度 -> 低恢复推挤（static 方不吃冲量）
  const closing = ((a.vx || 0) - (b.vx || 0)) * nx + ((a.vy || 0) - (b.vy || 0)) * ny;
  // 【Rigid Body 天赋】：碰撞时不吃冲量（位置仍然分离，只是不再被弹开）。
  // 走同一个入口判断、同一个字段，不新写第二套推挤 —— 否则就是两条路。
  if (a.noKnockback || b.noKnockback) return;
  if (closing > 0) {
    const j = (1 + PUSH_RESTITUTION) * closing / sum;
    a.vx = (a.vx || 0) - j * invA * nx; a.vy = (a.vy || 0) - j * invA * ny;
    b.vx = (b.vx || 0) + j * invB * nx; b.vy = (b.vy || 0) + j * invB * ny;
  }
}

// 实体 vs 生物：等价于 physicsPush（保留旧名字，内部已统一）。
function physicsPushMob(e, m) {
  physicsPush(e, m);
}

// 【花瓣 ↔ 生物：唯一的分离实现】—— 它是 physicsPush 的花瓣版，不是第二套碰撞：
//   · 几何 = entityHitMob(m, b)：与伤害结算同一个判定入口（生物 SVG 轮廓 / 落位多边形 / 圆），
//     调用方已经算过 hit 就直接传进来，不重算；
//   · 位移 = 与 physicsPush 完全同一套反质量份额（weight 越大让得越少）、同一个法线约定；
//   · 差异只有【数据声明的四个响应参数】，全部在 js/sim/constants.js：
//     接触皮肤 PETAL_CONTACT_SKIN（只消掉皮肤之外的重叠）、位移比例 PETAL_SEP_K、
//     单帧位移上限 PETAL_SEP_CAP、法向反弹 PETAL_BOUNCE。
//   · 单帧上限只约束生物那一侧：一发把巨型生物顶开半张屏是错的，剩下的下一帧继续；
//   · 花瓣那一侧被反弹法向速度（撞上去弹开、再被弹簧拉回，不会一直顶着生物白嫖伤害），
//     切向速度保留（沿表面蹭过去）；
//   · 【只动位置与速度，不动角速度】：公转/自转速率一点都不变；
//   · 链节（m._chainLocked）不可推动：节的位置每步末由 _solveChains 按轨迹重摆，
//     推了等于白推（还会"被推开又拉回"地高频抖动）；
//   · 两个闸门（口径唯一处）：
//       `PetalFX.canBeHit(b)` 为假 = Glass / Basil / Shovel（没有碰撞箱，直接穿过生物）；
//       `type.polyBody` = 自带多边形碰撞箱的落位体（Wax），由 sysPush 的 4b 段用同一个
//       physicsPush 处理 —— 一个实体只进一套体系，不重复推。
//   side：'mob' = 只推生物（生物只有服务端能动）；'petal' = 只推花瓣（客户端与服务端同源，
//   客户端不能去动快照里的生物视图）。两侧各自算一次，合起来才是完整的一对多体碰撞。
// 返回 true = 这次调用真的改了位置。
function petalMobPush(b, m, side, hit) {
  if (!b || !m || m.dead) return false;
  if (b.noCollide) return false;                    // 没有碰撞箱的场地实体（Web 落地那张网）
  if (typeof PetalFX !== 'undefined' && !PetalFX.canBeHit(b)) return false;
  const pt = b.card && b.card.type;
  if (pt && pt.polyBody) return false;              // Wax：由 sysPush 4b 段统一处理
  const h = hit || entityHitMob(m, b);
  if (!h || !(h.depth > PETAL_CONTACT_SKIN)) return false;
  // 皮肤之外剩下的那部分重叠才要消掉（皮肤本身留着当"判伤余量"，见常量注释）
  const depth = (h.depth - PETAL_CONTACT_SKIN) * PETAL_SEP_K;
  if (!(depth > 0)) return false;
  // 花瓣与生物【都有物理碰撞】：Heavy 也一样（不许穿过 —— 用户 2026-12 口径：
  // 「heavy 不会穿过去，有物理碰撞」）。Heavy 的区别只在击退冲量那一层（见 _contactHit
  // 的 HEAVY_KB_K），物理分离对所有花瓣一视同仁。
  const invP = 1 / (b.weight || 1);
  const invM = m._chainLocked ? 0 : 1 / (m.weight || 1);
  const sum = (invP + invM) || 1;
  if (side === 'mob') {
    const push = Math.min(depth * (invM / sum), PETAL_SEP_CAP);
    if (!(push > 0)) return false;
    m.x -= h.nx * push; m.y -= h.ny * push;
    return true;
  }
  const push = depth * (invP / sum);
  if (push > 0) { b.x += h.nx * push; b.y += h.ny * push; }
  if (b.vx == null) { b.vx = 0; b.vy = 0; }
  const vn = b.vx * h.nx + b.vy * h.ny;
  if (vn < 0) {
    b.vx -= h.nx * vn * (1 + PETAL_BOUNCE);
    b.vy -= h.ny * vn * (1 + PETAL_BOUNCE);
  }
  return push > 0;
}

// 只把【玩家】推出生物轮廓，不反向推动生物（多节生物链节专用）。
function physicsPushPlayerOnly(e, m) {
  if (!e || !m) return;
  const hit = _pairHit(m, e);                    // 法线统一为 m -> e（由生物指向玩家）
  if (!hit || !(hit.depth > 0)) return;
  e.x += hit.nx * hit.depth; e.y += hit.ny * hit.depth;
}

// 把一次【物理推挤产生的位移】过一遍地形：有墙就不动 / 沿墙滑动。
// physicsPush 只解实体之间的重叠，不管地形 —— 所以 Wax 这类"会被玩家推"的落位实体
// 必须在推完之后经这里落地，否则会被一路推进墙里。
function physicsMoveWithWall(ent, dx, dy, map) {
  if (!ent || !map || (!dx && !dy)) return;
  if (ent.shapePoly && ent.shapePoly.length >= 3 && typeof map.moveShape === 'function') {
    const pos = map.moveShape(ent.x, ent.y, dx, dy, ent.shapePoly, ent.cr || ent.r || 1);
    ent.x = pos.x; ent.y = pos.y;
    return;
  }
  if (typeof map.move === 'function') {
    const pos = map.move(ent.x, ent.y, dx, dy, ent.r || 0);
    ent.x = pos.x; ent.y = pos.y;
    return;
  }
  ent.x += dx; ent.y += dy;
}

// 推挤 + 地形：先让 physicsPush 算出"纯实体间的位移"，回退后用地形解算重走一遍。
// 所有会移动的实体都走这一条，墙体与实体碰撞不会互相打架。
function physicsPushOnMap(a, b, map) {
  const bx = b.x, by = b.y;
  physicsPush(a, b);
  const dx = b.x - bx, dy = b.y - by;
  if (!dx && !dy) return;
  b.x = bx; b.y = by;
  physicsMoveWithWall(b, dx, dy, map);
}

// 位移解算（自主速度 + 反弹冲量），并处理墙体碰撞。
// 与上面的推挤同属"物理世界"：所有实体都必须经它移动，才有统一的地形碰撞。
function moveEntity(entity, dt, map) {
  const dx = (entity.vx + (entity.kbX || 0)) * dt;
  const dy = (entity.vy + (entity.kbY || 0)) * dt;
  const poly = entity.walkHull || entity.hull;
  const shapeSize = (entity.walkHull && entity.walkSize != null) ? entity.walkSize : entity.drawSize;
  const radius = (entity.walkR != null) ? entity.walkR : entity.r;
  if (poly && typeof map.moveShape === 'function') {
    const position = map.moveShape(entity.x, entity.y, dx, dy, poly, shapeSize);
    entity.x = position.x; entity.y = position.y;
    for (const normal of position.normals) {
      const intoWall = entity.vx * normal.x + entity.vy * normal.y;
      if (intoWall < 0) {
        entity.vx -= intoWall * normal.x;
        entity.vy -= intoWall * normal.y;
      }
    }
    return;
  }
  if (typeof map.move !== 'function') {
    entity.x += dx; entity.y += dy;
    const position = map.clampTo(entity.x, entity.y, radius);
    entity.x = position[0]; entity.y = position[1];
    return;
  }
  const position = map.move(entity.x, entity.y, dx, dy, radius);
  entity.x = position.x; entity.y = position.y;
  for (const normal of position.normals) {
    const intoWall = entity.vx * normal.x + entity.vy * normal.y;
    if (intoWall < 0) {
      entity.vx -= intoWall * normal.x;
      entity.vy -= intoWall * normal.y;
    }
  }
}
