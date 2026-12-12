// net/portals.js — 传送门（LocalServer 的 mixin）
//
// 只有一件事：谁站在门里够久了，就把他交给 WorldSet 搬到另一张地图。
// 【引力与自转不在这里】：它们是 Player.update 里的场力（与输入加速度同一套积分），
// 两端各算一次就一致；服务端只负责"读条"这个必须权威判定的部分。
//
// 多地图的搬运本身在 js/net/worlds.js（只有它同时认识所有地图）。
'use strict';

const PortalSystem = {
  // 每 tick：读条 -> 触发传送。
  // 读条口径（用户口径）：
  //   · 小圆（coreR）内：1.5x 速度累计；
  //   · 大圆（pullR 内、coreR 外）：0.7x 速度累计（以前这里是回退，等于进了大圆完全不计时）；
  //   · 离开大圆：清零。
  // 【落地冷却】：刚被送过来的 5 秒内不计时、也不吃引力（引力在 Player.update 里判）。
  sysPortals(dt) {
    const list = (this.map && this.map.portals) || [];
    if (!list.length) return;
    for (const sess of this.sessions.values()) {
      const p = sess.player;
      if (!p || p.dead) { sess.portalT = 0; continue; }
      // 冷却中：读条清零，什么都不做（与客户端 Player.update 的 portalFreeT 同一口径）
      if (p.portalFreeT > 0) { sess.portalT = 0; continue; }
      const hit = portalNearest(this.map, p.x, p.y);
      if (!hit) { sess.portalT = 0; continue; }
      const pt = hit.portal;
      // 按圈分档累计：大圆慢、小圆快
      const k = (hit.dist <= pt.coreR) ? PORTAL_STAY_CORE_K : PORTAL_STAY_BIG_K;
      sess.portalT = (sess.portalT || 0) + dt * k;
      if (sess.portalT + 1e-9 >= PORTAL_CORE_TICKS * TICK_DT) {
        // 传送成功才清零；失败（目标地图还没加载/没注册）就停在满格继续等 ——
        // 本地单机的地图是懒加载的，预取完成前 transfer 会返回 false，
        // 这时把读条清空会让玩家"明明站满了却什么也没发生，还得再站 2 秒"。
        if (this.warpSession(sess, pt)) {
          sess.portalT = 0;
          // 落地冷却：给玩家一个时间窗离开门口，否则"出来就在门心"会被立刻吸回去
          if (typeof PORTAL_COOLDOWN === 'number') p.portalFreeT = PORTAL_COOLDOWN;
        } else sess.portalT = PORTAL_CORE_TICKS * TICK_DT;
      }
    }
  },

  // 把某个会话送进 pt.to 指向的地图，落点是目标地图里 pt.toPoint 那道门的外侧。
  // 真正的搬运由 WorldSet 完成（只有它同时持有所有地图实例）。
  warpSession(sess, pt) {
    if (!sess || !pt) return false;
    if (!this.bus) return false;             // 单地图环境（没有 WorldSet）：门不生效
    return this.bus.transfer(sess, pt);
  }
};

if (typeof LocalServer !== 'undefined') Object.assign(LocalServer.prototype, PortalSystem);
