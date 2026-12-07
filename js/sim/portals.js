// sim/portals.js — 传送门的纯数学（无 DOM，客户端预测与服务端权威共用同一份）
//
// 【为什么是纯函数】传送门不是"服务端才知道的机关"：客户端也要在同一条曲线上
// 被吸、被转，否则本地预测会和服务端抢位置（表现为一卡一卡往回弹）。
// 所以这里只做"给定地图 + 坐标 -> 结果"的计算，两边各调一次，结果必然一致。
//
// 门本身来自地图数据（tmj 的 warps 对象组，见 js/map.js 的 portals）。
'use strict';

// 引力范围内离得最近的那道门（返回 {portal, dist}；不在任何门里返回 null）
//
// map.portalOff(pt) 是【可选】的"这道门通不通"谓词（由持有者装上去）：
//   · 服务端 = WorldSet 装的 `!worlds.has(pt.to)`；
//   · 客户端 = Game 装的同一口径（见 game-map.js 的 _portalOpen）。
// 目标地图还没实装的门只是地图上的装饰：不吸人、不读条、不画圈。
// 谓词挂在 map 上而不是缓存在 pt 上，是因为"地图注册"是懒的 ——
// 缓存一个布尔值就得在每次注册后同步一遍，而这里每帧只多一次 Map.has。
function portalNearest(map, x, y) {
  const list = map && map.portals;
  if (!list || !list.length) return null;
  const off = map.portalOff;
  let best = null, bestD = Infinity;
  for (let i = 0; i < list.length; i++) {
    const pt = list[i];
    if (off && off(pt)) continue;
    const dx = x - pt.x, dy = y - pt.y;
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d <= pt.pullR && d < bestD) { bestD = d; best = pt; }
  }
  return best ? { portal: best, dist: bestD } : null;
}

// 引力强度 0..1：门心处最强、引力半径边缘为 0。
// 用 sqrt 而不是线性：外圈是很淡的"有点想把你拉过去"，靠近核心才明显变强。
function portalPull01(portal, dist) {
  if (!portal) return 0;
  const k = 1 - dist / portal.pullR;
  return k <= 0 ? 0 : Math.sqrt(k);
}

// 本帧要叠加到玩家速度积分上的【加速度】（世界像素/秒²）。
// 与输入加速度同一套积分（见 Player.update）：稳态速度 = 加速度 / 阻尼 = PORTAL_PULL_SPEED。
function portalAccel(portal, x, y) {
  const dx = portal.x - x, dy = portal.y - y;
  const d = Math.sqrt(dx * dx + dy * dy);
  if (d < 1e-4) return { x: 0, y: 0 };
  const a = PORTAL_PULL_ACC * portalPull01(portal, d);
  return { x: dx / d * a, y: dy / d * a };
}

// 门的落点：从门心朝【地图中心】方向外推 PORTAL_ARRIVE_K × PULL_R，
// 找一个"人站得下"的位置（整圈试 16 个方向，优先朝向地图内部）。
// 这是"从门里出来"的唯一口径：服务端传送与 /tp 校验都读它。
function portalArrival(map, portal, radius) {
  const r = (radius > 0) ? radius : 22;
  const d0 = portal.pullR * PORTAL_ARRIVE_K;
  const toCenter = Math.atan2(-portal.y, -portal.x);      // 门 -> 地图原点（大致是内部）
  let fallback = null;
  for (let i = 0; i < 16; i++) {
    // 0, ±1, ±2 … 交替向两侧偏，第一个能站人的方向就收
    const off = (i === 0) ? 0 : ((i % 2) ? 1 : -1) * Math.ceil(i / 2) * (TAU / 16);
    const a = toCenter + off;
    const x = portal.x + Math.cos(a) * d0;
    const y = portal.y + Math.sin(a) * d0;
    if (map && map.isInside && !map.isInside(x, y)) continue;
    if (map && map.canStandAt && !map.canStandAt(x, y, r)) continue;
    return { x, y };
  }
  // 兜底：贴着门心往外挪一点（宁可站得近，也不能把人塞进墙里）
  const a = toCenter;
  const x = portal.x + Math.cos(a) * (portal.pullR + r + 8);
  const y = portal.y + Math.sin(a) * (portal.pullR + r + 8);
  return fallback || { x, y };
}

// 外环半径的缓慢呼吸（纯视觉）：±6%，两个门用各自的相位，看起来不会整齐划一。
// 它只是"这里能走"的提示，判定永远用固定的 PORTAL_PULL_R。
function portalRingR(portal, t) {
  const ph = portal.phase || 0;
  return portal.pullR * (1 + 0.06 * Math.sin(t * 0.9 + ph));
}
