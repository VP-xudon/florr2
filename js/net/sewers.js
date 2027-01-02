// net/sewers.js — Sewers 生物周期行为（LocalServer 的 mixin）
//
// 覆盖：Garbage 定时/受伤产 Fly、被 Silverfish 抱起与掉落、死亡释放；
//       Silverfish 抱 Garbage 同步、丢失后逃跑/寻找同稀有度 Garbage；
//       闪避白字（Fly / 玩家 Talisman 共用）。
// 这些行为由 MOB_TRAITS 声明（onTick / onDeath），系统代码只按名字调 _mobHook。
// 挂到 LocalServer.prototype 上，方法体里的 this 仍然是服务器实例。

const SewersSystem = {
// 闪避白字（唯一出口）：被闪避的伤害不弹数值，只弹白色 Evade（en_US 语言包键 UI/Damage/Evade）。
// 同实体 0.25s 内最多一条，避免每 tick 接触判定刷屏。
_evadeText(ent) {
  if (!ent) return;
  const now = this.t || 0;
  if (ent._evadeTextT != null && (now - ent._evadeTextT) < 0.25) return;
  ent._evadeTextT = now;
  const text = (typeof I18N !== 'undefined') ? I18N.t('UI/Damage/Evade', 'Evade') : 'Evade';
  const ev = {
    kind: 'dmg',
    x: ent.x, y: ent.y - (ent.r || 20) * 0.5, r: ent.r || 20,
    text, color: '#ffffff'
  };
  if (ent.sess) this._event(ent.sess, ev);
  else if (this._events) this._events.push(ev);
},

// 从 Garbage 产出一只 Fly（同稀有度；Super+ 垃圾产 Ultra Fly）。noHome=true 时（死亡产出的）没有巢。
_spawnGarbageFly(g, rarity, noHome) {
  if (!g) return null;
  const type = mobTypeOf('fly');
  if (!type) return null;
  const a = rand(0, TAU);
  const rr = (g.r || 16) + 18 + Math.random() * 24;
  let x = g.x + Math.cos(a) * rr, y = g.y + Math.sin(a) * rr;
  if (this.map && typeof this.map.canStandAt === 'function' && !this.map.canStandAt(x, y, 8)) {
    x = g.x; y = g.y;
  }
  const f = new Mob(type, x, y, g.level || 1, rarity || g.rarity);
  f.netId = this.nextEntityId();
  f.spawnZone = null;
  f.isSubEntity = true;             // 子实体：不计入地图人口/生成区配额
  if (!noHome) {
    f.home = g;
    (g.flies || (g.flies = [])).push(f);
  }
  g.flyTotal = (g.flyTotal || 0) + 1;
  f._ensureShape();
  this._addEnt(f);
  return f;
},

// Garbage 周期行为：
//   · Common~Ultra：每 10s 产一只同稀有度 Fly（同时存活 ≤3、累计 ≤6）
//   · Super+：每损失 1% 生命产一只 Ultra Fly（最多 100 只；无同时存活上限）
garbageTick(m, dt) {
  if (!m || m.dead) return;
  const ri = RARITY_ORDER.indexOf(m.rarity);
  const isSuper = ri >= RARITY_ORDER.indexOf('super');
  if (isSuper) {
    const ratio = (m.maxHp > 0) ? Math.max(0, m.hp / m.maxHp) : 0;
    const pct = Math.min(100, Math.floor((1 - ratio) * 100 + 1e-6));
    m.flyLossPct = m.flyLossPct || 0;
    while (m.flyLossPct < pct) {
      m.flyLossPct++;
      this._spawnGarbageFly(m, 'ultra');
    }
    return;
  }
  m.flyT = (m.flyT || 0) + dt;
  if (m.flyT < 10) return;
  m.flyT = 0;
  const flies = m.flies || [];
  let alive = 0;
  for (const f of flies) if (f && !f.dead) alive++;
  if (alive >= 3 || (m.flyTotal || 0) >= 6) return;
  this._spawnGarbageFly(m, m.rarity);
},

// Garbage 被毁：Fly 失去巢（无限追击）；被 Silverfish 抱着则让它丢失并逃跑；可能再放出一只 Fly。
garbageDeath(m) {
  if (!m) return;
  const flies = m.flies || [];
  for (const f of flies) if (f && f.home === m) f.home = null;
  if (m.carriedBy) {
    const sf = m.carriedBy;
    m.carriedBy = null;
    if (sf.heldGarbage === m) this._silverfishLoseGarbage(sf, null);
  }
  const ri = RARITY_ORDER.indexOf(m.rarity);
  const isSuper = ri >= RARITY_ORDER.indexOf('super');
  if (isSuper) {
    // 最后一击打掉的血量也要按 1% 补发 Ultra Fly（最多 100 只）
    m.flyLossPct = m.flyLossPct || 0;
    while (m.flyLossPct < 100) {
      m.flyLossPct++;
      this._spawnGarbageFly(m, 'ultra', true);
    }
  }
  if (Math.random() < 0.5) this._spawnGarbageFly(m, m.rarity, true);
},

// 数据驱动：宿主生物声明了 spawnWith（garbage → silverfish, bind:'carry'）时，
// 生成宿主的同时必定生成一只同稀有度伙伴并绑定（蠹虫抱起这个垃圾袋）。
// 由 world._addEnt 在每次宿主实体入表时调用 —— 自然生成 / 兜底生成 / /summon 全部覆盖。
_spawnMobWith(host) {
  const sw = host && host.type && host.type.spawnWith;
  if (!sw || !sw.slug) return null;
  const type = mobTypeOf(sw.slug);
  if (!type) return null;
  const a = Math.random() * TAU;
  const rr = (host.r || 16) + 10;
  let x = host.x + Math.cos(a) * rr, y = host.y + Math.sin(a) * rr;
  if (this.map && typeof this.map.canStandAt === 'function' && !this.map.canStandAt(x, y, 12)) {
    x = host.x; y = host.y;
  }
  const sf = new Mob(type, x, y, host.level || 1, host.rarity);
  sf.netId = this.nextEntityId();
  sf.spawnZone = null;
  sf.isSubEntity = true;          // 随宿主出现的伙伴：不计入地图人口/生成区配额
  sf.faction = host.faction;      // 与宿主同阵营（生成区 team 一致）
  sf._ensureShape();
  this._addEnt(sf);
  if (sw.bind === 'carry' || sw.bind == null) {
    host.carriedBy = sf;
    host.immovable = true;
    host.noKnockback = true;
    sf.heldGarbage = host;
    sf.sfInit = true;
    sf.sfState = 'carry';
  }
  return sf;
},

// Silverfish 丢失 Garbage：逃跑 4s，之后由 silverfishTick 寻找附近同稀有度 Garbage
_silverfishLoseGarbage(sf, src) {
  if (!sf || sf.dead) return;
  const g = sf.heldGarbage;
  if (g) {
    if (g.carriedBy === sf) g.carriedBy = null;
    sf.heldGarbage = null;
  }
  sf.sfSeek = null;
  sf.sfState = 'flee';
  sf.sfFleeT = 4;
  let s = src;
  if (!s) {
    const th = sf.topThreat ? sf.topThreat() : null;
    if (th && !th.dead) s = th;
  }
  if (!s) {
    const ns = this._nearestPlayerTo ? this._nearestPlayerTo(sf.x, sf.y, 2000) : null;
    if (ns && ns.player) s = ns.player;
  }
  sf.sfFleeSrc = s || null;
},

// Silverfish 死亡：放下怀里的 Garbage（留在原地，之后别的 Silverfish 可以捡）
silverfishDeath(sf) {
  if (!sf) return;
  const g = sf.heldGarbage;
  if (g) {
    if (g.carriedBy === sf) g.carriedBy = null;
    sf.heldGarbage = null;
  }
  sf.sfSeek = null;
},

// Silverfish 周期行为：初始化抱 Garbage；同步被抱 Garbage 的位置/朝向；
// 丢失后计时逃跑 -> 寻找附近同稀有度 Garbage -> 靠近后重新抱起。
silverfishTick(sf, dt) {
  if (!sf || sf.dead) return;
  if (!sf.sfInit) {
    sf.sfInit = true;
    // 蠹虫不再自己凭空生成垃圾袋（垃圾袋生成时必带一只蠹虫并已绑定）；
    // 只有 /summon 等独立出现的蠹虫会以空手状态存在，丢失垃圾袋后走 flee/seek 逻辑。
    if (!sf.sfState) sf.sfState = sf.heldGarbage ? 'carry' : 'normal';
  }
  let g = sf.heldGarbage;
  if (g && (g.dead || g.carriedBy !== sf)) {
    this._silverfishLoseGarbage(sf, null);
    g = null;
  }
  if (g) {
    // 被抱着的 Garbage 跟随 Silverfish 朝向绕在身前（旋转时它的碰撞箱就是主要伤害来源）；
    // 不受伤势影响、不吃击退
    const a = sf.facing || 0;
    const off = (sf.r || 16) + (g.r || 14) * 0.65;
    g.x = sf.x + Math.cos(a) * off;
    g.y = sf.y + Math.sin(a) * off;
    g.facing = a;
    g.vx = 0; g.vy = 0; g.kbX = 0; g.kbY = 0;
    g.immovable = true; g.noKnockback = true;
    if (g.status && g.status.length) g.status.length = 0;
    sf.sfState = 'carry';
    return;
  }
  if (sf.sfState === 'flee') {
    sf.sfFleeT = (sf.sfFleeT == null ? 4 : sf.sfFleeT) - dt;
    if (sf.sfFleeT > 0) return;
    // 逃跑结束：找附近（表面距离 ≤320）同稀有度、未被抱走的 Garbage
    let best = null, bestD = 321;
    for (const o of this.ents) {
      if (!o || o.dead || o === g || o.carriedBy) continue;
      if (!o.type || o.type.slug !== 'garbage' || o.rarity !== sf.rarity) continue;
      const dx = o.x - sf.x, dy = o.y - sf.y;
      const surf = Math.hypot(dx, dy) - (o.r || 14) - (sf.r || 16);
      if (surf <= 320 && surf < bestD) { bestD = surf; best = o; }
    }
    if (best) {
      sf.sfSeek = best;
      sf.sfState = 'seek';
    } else {
      sf.sfState = 'normal';
    }
    return;
  }
  if (sf.sfState === 'seek') {
    const t = sf.sfSeek;
    if (!t || t.dead || t.carriedBy) { sf.sfSeek = null; sf.sfState = 'normal'; return; }
    const dx = t.x - sf.x, dy = t.y - sf.y;
    const d = Math.hypot(dx, dy) || 1;
    // 拾取容差 = 1.1 × 半径和
    if (d <= 1.1 * ((t.r || 14) + (sf.r || 16))) {
      t.carriedBy = sf;
      sf.heldGarbage = t;
      sf.sfSeek = null;
      sf.sfState = 'carry';
      t.immovable = true; t.noKnockback = true;
      t.status && (t.status.length = 0);
    }
  }
},

// Battery（完整口径，覆盖简版）：仅体伤触发；按槽位顺序逐张结算；
// 初始目标按「花朵中心→目标边缘 ≤600」选最近；后续跳跃按「边缘→边缘 ≤300」选最近；
// 无初始目标不消耗充能；每张每次触发消耗 1 充能，耗尽后进入该卡正常重装填。
_batteryTrigger(p) {
  if (!p || p.dead || !p.slots) return;
  for (let si = 0; si < p.slots.length; si++) {
    const c = p.slots[si];
    if (!c || !c.type || !c.type.battery) continue;
    if (p.slotActive && p.slotActive[si] === false) continue;
    let b = null;
    if (p.petals) {
      for (const q of p.petals) {
        if (q && !q.dead && q.slotIndex === si && q.card && q.card.type === c.type) { b = q; break; }
      }
    }
    if (!b || !(b.chargesLeft > 0)) continue;
    const st = petalStatsFor(c.type, c.rarity);
    if (!st || !(st.lightning > 0)) continue;
    // 初始目标：花朵中心到目标边缘 ≤ 600，取最近
    let best = null, bestD = 600;
    for (const m of this.ents) {
      if (!m || m.dead || !m.type) continue;
      if (factionOf(m) === factionOf(p)) continue;
      const surf = Math.hypot(m.x - p.x, m.y - p.y) - (m.r || 0);
      if (surf <= 600 && surf < bestD) { bestD = surf; best = m; }
    }
    if (!best) continue;                       // 没有初始目标：不消耗充能
    b.chargesLeft--;
    this._batteryDischarge(p, best, st.lightning, st.bounces);
    if (b.chargesLeft <= 0) this._destroyPetal(b, p);   // 第三发打完进入重装填
  }
},

_batteryDischarge(p, first, dmg, bounces) {
  const hit = new Set();
  let tgt = first, prev = p, n = 0;
  const maxHits = 1 + Math.max(0, Math.round(bounces || 0));
  while (tgt && !tgt.dead && n < maxHits) {
    hit.add(tgt);
    if (!(tgt.type && tgt.type.immuneNonPhysical)) {
      const toDmg = this._dmg(dmg, 0, 'lightning', tgt.hpType || 'normal');
      if (toDmg > 0) this._hitMob(tgt, toDmg, p, true, 'lightning');
      tgt.vx = 0; tgt.vy = 0;
      n++;
      if (prev && prev !== tgt && this._events) {
        this._events.push({ kind: 'bolt', x1: prev.x, y1: prev.y, x2: tgt.x, y2: tgt.y });
      }
      prev = tgt;
    }
    // 后续跳跃：与上一个目标的边缘到边缘距离 ≤ 300，取最近
    let next = null, best = 300;
    for (const m of this.ents) {
      if (!m || m.dead || !m.type || hit.has(m)) continue;
      if (factionOf(m) === factionOf(p)) continue;
      const surf = Math.hypot(m.x - tgt.x, m.y - tgt.y) - (m.r || 0) - (tgt.r || 0);
      if (surf <= 300 && surf < best) { best = surf; next = m; }
    }
    tgt = next;
  }
  return n;
}
};

if (typeof LocalServer !== 'undefined') Object.assign(LocalServer.prototype, SewersSystem);
