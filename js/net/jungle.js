// net/jungle.js — Jungle 生物周期行为与白蚁丘区域实例（LocalServer 的 mixin）
//
// 覆盖：Bush Super+ 受伤召唤、Firefly 接触放电、
//       射击型生物（Hornet/Wasp）Super+ 召唤、白蚁丘（Termite Mound）进入/清场/超时。
// 挂到 LocalServer.prototype 上，方法体里的 this 仍然是服务器实例。

const JungleSystem = {
// 每 tick 的丛林钩子（由 sysMobTraits 调用）
_jungleTick(dt) {
  // 1) 当前世界本身是白蚁丘实例：推进超时/清场检测
  if (this._mound) this._moundTick(dt);
  // 2) 检测玩家踩上白蚁丘（丛林里的 Technical 生物）
  for (const sess of this.sessions.values()) {
    const p = sess.player;
    if (!p || p.dead || sess.detachedAt) continue;
    if (p.moundFreeT > 0) continue;
    for (const m of this.ents) {
      if (!m || m.dead || !m.type || !m.type.mound) continue;
      const dx = p.x - m.x, dy = p.y - m.y;
      const rr = (m.r || 24) + (p.r || 16) + 14;   // 接触即触发（推挤会把玩家挡在表面）
      if (dx * dx + dy * dy <= rr * rr) { this._enterTermiteMound(sess, m); break; }
    }
  }
},

// 通用：在指定位置生成一只生物（走通用 Mob / 实体通道）
_spawnMobAt(slug, x, y, rarity, level) {
  const type = mobTypeOf(slug);
  if (!type) return null;
  const m = new Mob(type, x, y, level || 1, rarity || 'common');
  m.netId = this.nextEntityId();
  m._ensureShape();
  this._addEnt(m);
  return m;
},

// Bush（Super+）：每次受伤召唤至多 2 只 Ultra 丛林生物（存活上限 5）
_bushHurt(m) {
  if (!m || m.dead) return;
  const ri = RARITY_ORDER.indexOf(m.rarity);
  if (ri < RARITY_ORDER.indexOf('super')) return;
  const now = this.t || 0;
  if (m.bushSummonT != null && now - m.bushSummonT < 1.5) return;
  if (!m.children) m.children = [];
  m.children = m.children.filter((c) => c && !c.dead);
  if (m.children.length >= 5) return;
  m.bushSummonT = now;
  const pool = ['firefly', 'leafbug', 'mantis', 'termite_soldier', 'wasp'];
  const n = Math.min(2, 5 - m.children.length);
  for (let i = 0; i < n; i++) {
    const slug = pool[Math.floor(Math.random() * pool.length)];
    const a = rand(0, TAU), rr = (m.r || 20) + 26 + Math.random() * 36;
    let x = m.x + Math.cos(a) * rr, y = m.y + Math.sin(a) * rr;
    if (this.map && this.map.canStandAt && !this.map.canStandAt(x, y, 12)) { x = m.x; y = m.y; }
    const c = this._spawnMobAt(slug, x, y, 'ultra', m.level || 1);
    if (c) m.children.push(c);
  }
},

// Firefly：身体接触花朵时放电（链式闪电，弹跳到附近其他花朵）
_fireflyDischarge(m, p) {
  if (!m || m.dead || !p || p.dead) return;
  const now = this.t || 0;
  if (m.fireNext && now < m.fireNext) return;
  m.fireNext = now + 0.8;
  const base = m.lightning || 0;
  if (!(base > 0)) return;
  const bounces = Math.max(0, Math.round(m.bounces || 0));
  const targets = [p];
  for (const s of this.sessions.values()) {
    if (targets.length >= 1 + bounces) break;
    const q = s.player;
    if (!q || q === p || q.dead || s.detachedAt) continue;
    const dx = q.x - p.x, dy = q.y - p.y;
    if (dx * dx + dy * dy <= 600 * 600) targets.push(q);
  }
  let prev = m;
  for (const q of targets) {
    if (!q || q.dead) continue;
    let dmg = this._dmg(base, effectiveArmor(q), 'lightning', 'normal');
    dmg = this._psionicApply(q, dmg, m);
    if (dmg > 0 && q.hurt(dmg, m, 'lightning')) {
      if (this._events) this._events.push({ kind: 'bolt', x1: prev.x, y1: prev.y, x2: q.x, y2: q.y });
      if (q.sess) this._event(q.sess, { kind: 'hurt', ux: 0, uy: 0, total: 0, shake: true });
      prev = q;
    }
  }
},

// Battery 的完整实现在 js/net/sewers.js（Sewers 花瓣）：按槽位顺序、中心→边缘 600 /
// 边缘→边缘 300、无目标不耗充能、3 发后重装填。
// 射击型生物（Hornet/Wasp）Super+ 召唤：生成低一档、绑定母体的子体
_spawnShooterSummon(parent, req) {
  if (!parent || parent.dead || !req) return null;
  const type = mobTypeOf(req.slug || (parent.type && parent.type.slug));
  if (!type) return null;
  const a = rand(0, TAU), rr = (parent.r || 20) * 0.9 + 10;
  let x = parent.x + Math.cos(a) * rr, y = parent.y + Math.sin(a) * rr;
  if (this.map && this.map.canStandAt && !this.map.canStandAt(x, y, 12)) { x = parent.x; y = parent.y; }
  const c = new Mob(type, x, y, parent.level || 1, req.rarity || parent.rarity);
  c.netId = this.nextEntityId();
  c.boundLeader = parent;
  c.followEnt = parent;
  c._ensureShape();
  this._addEnt(c);
  (parent.children || (parent.children = [])).push(c);
  return c;
},

// ---------------- 白蚁丘（Termite Mound）区域实例 ----------------
// 玩家踩上白蚁丘：瞬间传送到按稀有度选定的 ant_holeN 地图实例。
// 内部生成 1 超脑 + 26 兵蚁 + 8 工蚁 + 5 幼蚁；全清给掉落并送回，超时（600s）吐回剩余白蚁、无奖励。
_enterTermiteMound(sess, mound) {
  if (!mound || mound.dead || !this.bus) return;
  const base = (mound.type.moundMaps && mound.type.moundMaps[mound.rarity]) || 'ant_hole5';
  const bus = this.bus;
  const key = base + '@' + mound.netId;
  let w = bus.worlds.get(key);
  if (!w) {
    const baseW = bus.worlds.get(base);
    if (!baseW) return;              // 本地单机地图尚未预取：下一 tick 重试
    w = bus.createInstance(key, baseW.map);
    if (!w) return;
    w._mound = {
      moundNetId: mound.netId, moundTypeId: mound.type.id, rarity: mound.rarity,
      level: mound.level || 1, originWorld: this.name,
      originX: mound.x, originY: mound.y, t: 0, spawned: [], done: false
    };
    this._spawnMoundMobs(w);
  }
  const map = w.map;
  let pos = null;
  for (let i = 0; i < 80; i++) {
    const rp = map.randomPoint ? map.randomPoint(0.8) : null;
    if (!rp) break;
    const x = Array.isArray(rp) ? rp[0] : rp.x, y = Array.isArray(rp) ? rp[1] : rp.y;
    if (!map.canStandAt || map.canStandAt(x, y, 20)) { pos = { x, y }; break; }
  }
  if (!pos) pos = (map.spawnCheckpointPoint ? map.spawnCheckpointPoint(20) : null) || { x: 0, y: 0 };
  const ok = bus.transfer(sess, { to: key, toPoint: null }, pos, true);
  if (ok && sess.player) sess.player.moundFreeT = 1.5;
},

_spawnMoundMobs(w) {
  const md = w._mound;
  const list = [];
  const add = (slug, n) => { for (let i = 0; i < n; i++) list.push(slug); };
  add('termite_overmind', 1); add('termite_soldier', 26); add('termite_worker', 8); add('termite_baby', 5);
  const map = w.map;
  const placed = [];
  for (const slug of list) {
    const type = mobTypeOf(slug);
    if (!type) continue;
    let x = 0, y = 0, ok = false;
    for (let i = 0; i < 140; i++) {
      const rp = map.randomPoint ? map.randomPoint(0.82) : null;
      if (!rp) break;
      const px = Array.isArray(rp) ? rp[0] : rp.x, py = Array.isArray(rp) ? rp[1] : rp.y;
      if (map.canStandAt && !map.canStandAt(px, py, 16)) continue;
      if (placed.some((q) => Math.hypot(q[0] - px, q[1] - py) < 34)) continue;
      x = px; y = py; ok = true; break;
    }
    if (!ok) {
      const rp = map.randomPoint ? map.randomPoint(0.5) : null;
      if (rp) { x = Array.isArray(rp) ? rp[0] : rp.x; y = Array.isArray(rp) ? rp[1] : rp.y; }
    }
    placed.push([x, y]);
    const m = new Mob(type, x, y, md.level, md.rarity);
    m.netId = w.nextEntityId();
    m._ensureShape();
    w._addEnt(m);
    md.spawned.push(m);
  }
},

_moundTick(dt) {
  const md = this._mound;
  if (!md || md.done) return;
  md.t += dt;
  let alive = 0;
  for (const m of md.spawned) if (m && !m.dead) alive++;
  if (alive === 0) { this._finishMound(true); return; }
  if (md.t >= 600) this._finishMound(false);
},

_finishMound(cleared) {
  const md = this._mound;
  if (!md || md.done) return;
  md.done = true;
  const bus = this.bus;
  const originW = bus && bus.worlds.get(md.originWorld);
  if (!originW) { if (bus) bus.removeWorld(this.name); return; }
  const mound = originW.ents.find((m) => m && !m.dead && m.netId === md.moundNetId) || null;
  // 超时：存活白蚁吐回丛林白蚁丘原位置
  if (!cleared) {
    for (const m of md.spawned) {
      if (!m || m.dead || !m.type) continue;
      const a = rand(0, TAU), rr = 20 + Math.random() * 70;
      let x = md.originX + Math.cos(a) * rr, y = md.originY + Math.sin(a) * rr;
      if (originW.map && originW.map.canStandAt && !originW.map.canStandAt(x, y, 16)) { x = md.originX; y = md.originY; }
      const nm = new Mob(m.type, x, y, m.level || 1, m.rarity);
      nm.netId = originW.nextEntityId();
      nm._ensureShape();
      originW._addEnt(nm);
    }
  }
  // 玩家送回原世界（清场时结算掉落）
  const sessions = Array.from(this.sessions.values());
  for (const sess of sessions) {
    const p = sess.player;
    if (!p) continue;
    let drops = null;
    if (cleared && mound) drops = originW._rollDrops(mound, p, sess.id);
    const a = rand(0, TAU), rr = (mound ? mound.r : 24) + 40;
    let bx = md.originX + Math.cos(a) * rr, by = md.originY + Math.sin(a) * rr;
    if (originW.map && originW.map.canStandAt && !originW.map.canStandAt(bx, by, 20)) { bx = md.originX; by = md.originY; }
    bus.transfer(sess, { to: md.originWorld, toPoint: null }, { x: bx, y: by }, true);
    if (sess.player) sess.player.moundFreeT = 1.5;
    if (cleared && drops && drops.length) {
      originW._event(sess, { kind: 'drops', drops, x: bx, y: by });
    }
  }
  // 移除白蚁丘本体
  if (mound) { mound.dead = true; EntityFX.despawn(mound); }
  if (bus) bus.removeWorld(this.name);
}
};

if (typeof LocalServer !== 'undefined') Object.assign(LocalServer.prototype, JungleSystem);
