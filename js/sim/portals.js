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
    if (pt.enabled === false || pt.destOnly) continue;   // 只作落点的门（enabled=false / warp_destination）不触发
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

// 门的落点：用户口径是【门正中心】。
// 以前是朝地图中心外推 PORTAL_ARRIVE_K × PULL_R 找"站得下"的位置，
// 但玩家看到的就是"从门旁边冒出来"，而且几何上永远算不准（门可能贴着墙）。
// 现在直接落在门心，靠 PORTAL_COOLDOWN 的 5 秒时间窗保证不会被立刻吸回去 ——
// 时间窗比几何可靠得多，也不依赖地图形状。
function portalArrival(map, portal, radius) {
  if (!portal) return { x: 0, y: 0 };
  // 极少数门被摆在不该站人的位置（嵌在墙里）：退回"门心往外挪一点"的老逻辑，
  // 否则玩家会卡在墙里出不来。判定只在这里做一次，正常地图永远走上面的直落。
  const x = portal.x, y = portal.y;
  if (map && map.canStandAt && !map.canStandAt(x, y, (radius > 0) ? radius : 22)) {
    const r = (radius > 0) ? radius : 22;
    const a = Math.atan2(-portal.y, -portal.x);       // 门 -> 地图原点（大致是内部）
    for (let i = 0; i < 16; i++) {
      const off = (i === 0) ? 0 : ((i % 2) ? 1 : -1) * Math.ceil(i / 2) * (TAU / 16);
      const ang = a + off;
      const px = portal.x + Math.cos(ang) * (r + 6);
      const py = portal.y + Math.sin(ang) * (r + 6);
      if (map.isInside && !map.isInside(px, py)) continue;
      if (map.canStandAt && !map.canStandAt(px, py, r)) continue;
      return { x: px, y: py };
    }
  }
  return { x, y };
}

// 外环半径的缓慢呼吸（纯视觉）：±6%，两个门用各自的相位，看起来不会整齐划一。
// 它只是"这里能走"的提示，判定永远用固定的 PORTAL_PULL_R。
function portalRingR(portal, t) {
  const ph = portal.phase || 0;
  return portal.pullR * (1 + 0.06 * Math.sin(t * 0.9 + ph));
}
