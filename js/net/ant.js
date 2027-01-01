// net/ant.js — 蚁族（蚁后 / 蚁卵 / 蚁穴）行为（LocalServer 的 mixin）
//
// 覆盖：蚁后产卵 -> 无敌卵倒计时 -> 孵化为兵蚁；蚁穴按血量分批放怪 -> 工蚁转敌对；
//       蚁卵被击碎 -> 复仇幼蚁。
// 这些行为由 MOB_TRAITS 声明（onHurt / onDeath / queen / hole），系统代码只按名字调 _mobHook。
// 挂到 LocalServer.prototype 上，方法体里的 this 仍然是服务器实例。

const AntSystem = {
// Queen Ant 蚁后：消费 AI 写的产卵请求，并在 1 秒后把无敌蚁卵替换成同级兵蚁。
// 蚁卵/兵蚁都归入 queen.brood，存活个数就是"自己生成的子代"计数。
_queenAntTick(dt) {
  const src = this._awake || this.ents;
  for (const m of src) {
    if (!m || m.dead) continue;
    // 临时蚁卵：倒计时结束 -> 强制移除 + 原地生成同级兵蚁（个数不变）
    if (m.eggHatchT > 0) {
      m.eggHatchT -= dt;
      if (m.eggHatchT <= 0) this._hatchQueenEgg(m);
      continue;
    }
    if (!m.queenEggReq) continue;
    const req = m.queenEggReq;
    m.queenEggReq = null;
    this._spawnQueenEgg(m, req.rarity);
  }
},

// 在蚁后尾部生成一枚无敌蚁卵（走通用 Mob / EntityFX 接口，入场动画一致）。
_spawnQueenEgg(queen, rarity) {
  // 卵的物种由数据表 queen.eggSlug 决定（黑蚁 = ant_egg；火蚁后 = fire_ant_egg）
  const eggSlug = (queen.queen && queen.queen.eggSlug) || 'ant_egg';
  const type = mobTypeOf(eggSlug);
  if (!type) return null;
  const a = (queen.facing || 0) + Math.PI;
  const off = (queen.r || 20) * 0.95;
  let x = queen.x + Math.cos(a) * off;
  let y = queen.y + Math.sin(a) * off;
  if (this.map && this.map.solidAtPoint && this.map.solidAtPoint(x, y)) { x = queen.x; y = queen.y; }
  const m = new Mob(type, x, y, queen.level || 1, rarity);
  m.netId = this.nextEntityId();
  m.invincible = true;
  m.queenEgg = true;
  m.eggOwner = queen;
  m.eggHatchT = (queen.queen && queen.queen.hatch) || 1.0;
  m.hostility = 'passive';              // 不追人；1 秒后就会被移除
  m._ensureShape();                     // 与普通生物同一口径：首帧就有碰撞箱
  this._addEnt(m);
  (queen.brood || (queen.brood = [])).push(m);
  return m;
},

// 蚁卵孵化：移除蚁卵 -> 原地放一只同级兵蚁（都走通用实体/生成链路）。
_hatchQueenEgg(egg) {
  if (!egg || egg.dead) return null;
  const ownerQ = egg.eggOwner;
  // 孵出的物种由数据表 queen.hatchSlug 决定（黑蚁 = soldier_ant；火蚁后 = fire_ant_soldier）
  const hatchSlug = (ownerQ && ownerQ.queen && ownerQ.queen.hatchSlug) || 'soldier_ant';
  const type = mobTypeOf(hatchSlug);
  const owner = egg.eggOwner;
  egg.eggHatchT = 0;
  egg.dead = true;
  EntityFX.despawn(egg);
  if (!type) return null;
  // 蚁后的幼崽同样是召唤物：体型统一走 SUMMON_SIZE_RARITY（epic），与蚁卵稀有度无关
  const type2 = Object.assign({}, type, { forceDiam: this._summonBodyDiam(type, 1) });
  const m = new Mob(type2, egg.x, egg.y, egg.level || 1, egg.rarity);
  m.netId = this.nextEntityId();
  m.noHpBar = true;                    // 召唤物不画名牌（与 _spawnSummon 同一口径）
  m._ensureShape();
  this._addEnt(m);
  if (owner) (owner.brood || (owner.brood = [])).push(m);
  return m;
},

// Ant Egg 被击碎：50% 原地生成一只【同级】幼蚁，死追击碎它的玩家。
// 复仇目标只是一个属性（mob.avenger），追击行为在 ai.js 的通用 chase 里。
_spawnEggAvenger(egg) {
  // 复仇目标 = 最近一次真正打碎这枚卵的玩家（从仇恨表取），取不到时才退回主会话。
  let p = null;
  for (const t of egg.threat || []) {
    if (t.ent && t.ent.sess) { p = t.ent; break; }
  }
  if (!p) p = this.player;
  if (!p || p.dead) return null;
  if (Math.random() >= 0.5) return null;
  const type = mobTypeOf('baby_ant');
  if (!type) return null;
  const m = new Mob(type, egg.x, egg.y, egg.level || 1, egg.rarity);
  m.netId = this.nextEntityId();
  m.avenger = p;                        // 无视距离死追；玩家死亡后自动变回正常被动
  m._ensureShape();
  this._addEnt(m);
  return m;
},

// Ant Hole 蚁穴：第一次跑到时（任何生成路径）按数据表把开局 6 只铺上。
_antHoleTick(dt) {
  const src = this._awake || this.ents;
  for (const m of src) {
    if (!m || m.dead || !m.type || !m.type.holeTick) continue;
    if (!m.holeInit) this._initAntHole(m);
  }
},

_initAntHole(hole) {
  const cfg = hole.hole || {};
  hole.holeInit = true;
  // 池子 = 整局 40 只的构成（蚁后单列）：抽到就扣，抽干即停。
  hole.holePool = Object.assign({}, (cfg.pool || {}));
  delete hole.holePool.queen_ant;
  hole.holeQueenPending = true;
  hole.holeBatches = 0;
  hole.holeNextDrop = cfg.step || 0.07;    // 下一次补员的血量阈值：1 - step×k
  hole.holeAngry = false;
  for (const pair of (cfg.init || [])) this._antHoleSpawn(hole, pair[0], pair[1], false);
},

// 从池子里取 n 只（计数同步扣减）；onHole=true 时出现在蚁穴上（蚂蚁与蚁穴没有碰撞）。
_antHoleSpawn(hole, slug, n, onHole) {
  const pool = hole.holePool || {};
  const cnt = Math.min(n, pool[slug] || 0);
  if (cnt <= 0) return 0;
  const type = mobTypeOf(slug);
  if (!type) return 0;
  pool[slug] -= cnt;
  const baseR = hole.r || 20;
  for (let i = 0; i < cnt; i++) {
    const a = rand(0, TAU);
    const rr = onHole
      ? baseR * Math.sqrt(rand(0, 1))
      : baseR + (type.size || 20) * 0.6 + 6;
    const m = new Mob(type, hole.x + Math.cos(a) * rr, hole.y + Math.sin(a) * rr,
      hole.level || 1, hole.rarity);
    m.netId = this.nextEntityId();
    m.holeOwner = hole;
    // 蚁穴已经挨过打：新爬出来的工蚁同样具有攻击性（与兵蚁一致）
    if (m.type && m.type.antRole === 'worker' && hole.holeAngry) m.hostility = 'hostile';
    m._ensureShape();
    this._addEnt(m);
  }
  return cnt;
},

// 蚁穴挨打：所有属于它的工蚁立刻转敌对；每掉 step 比例生命补 3 只，
// 蚁后在生命低于 queenAt 时随某一批额外出现（整局一次）。
_antHoleHurt(hole) {
  if (!hole.holeInit) this._initAntHole(hole);
  if (!hole.holeAngry) {
    hole.holeAngry = true;
    for (const m of this.ents) {
      if (!m || m.dead || m.holeOwner !== hole) continue;
      if (!m.type || m.type.antRole !== 'worker') continue;
      m.hostility = 'hostile';
      m.wanderRange = [120 * 1.5, 280 * 1.5];   // 与兵蚁同一游走幅度
    }
  }
  const maxHp = hole.maxHp || 0;
  if (maxHp <= 0) return;
  const frac = hole.hp / maxHp;
  const pool = hole.holePool;
  while (hole.holeNextDrop <= 1 && frac < 1 - hole.holeNextDrop
    && (pool.baby_ant + pool.worker_ant + pool.soldier_ant) > 0) {
    hole.holeNextDrop += hole.hole.step || 0.07;
    this._antHoleBatch(hole, frac);
  }
},

// 一批 3 只：按剩余池子权重抽（前期幼蚁/工蚁更容易先出，兵蚁后置），
// 最终构成仍由池子决定，只是顺序不同。
_antHoleBatch(hole, frac) {
  for (let i = 0; i < 3; i++) {
    const slug = this._antHolePick(hole);
    if (!slug) break;
    this._antHoleSpawn(hole, slug, 1, true);
  }
  const cfg = hole.hole || {};
  if (hole.holeQueenPending && frac < (cfg.queenAt || 0.4)) {
    hole.holeQueenPending = false;
    const type = mobTypeOf('queen_ant');
    if (type) {
      const m = new Mob(type, hole.x, hole.y, hole.level || 1, hole.rarity);
      m.netId = this.nextEntityId();
      m.holeOwner = hole;
      m._ensureShape();
      this._addEnt(m);
    }
  }
  hole.holeBatches = (hole.holeBatches || 0) + 1;
},

// 剩余池子计数 × 前期加权：k=0（开局）时幼蚁/工蚁权重 ×3、兵蚁 ×0.4；
// k=1（末尾）回到计数本身。
_antHolePick(hole) {
  const pool = hole.holePool;
  const k = Math.min(1, (hole.holeBatches || 0) / 11);
  const early = 1 - k;
  const w = [
    ['baby_ant', (pool.baby_ant || 0) * (1 + 2 * early)],
    ['worker_ant', (pool.worker_ant || 0) * (1 + 2 * early)],
    ['soldier_ant', (pool.soldier_ant || 0) * (1 - 0.6 * early)]
  ];
  let total = 0;
  for (const e of w) total += e[1];
  if (total <= 0) return null;
  let r = rand(0, total);
  for (const e of w) {
    if (e[1] <= 0) continue;
    r -= e[1];
    if (r <= 0) return e[0];
  }
  return w[2][1] > 0 ? 'soldier_ant' : null;
},

// Fire Ant Egg 被击碎：30% 原地生成一只【同级】Baby Fire Ant（维基：30%；死追击碎它的玩家）
_spawnFireEggAvenger(egg) {
  let p = null;
  for (const t of egg.threat || []) {
    if (t.ent && t.ent.sess) { p = t.ent; break; }
  }
  if (!p) p = this.player;
  if (!p || p.dead) return null;
  if (Math.random() >= 0.30) return null;
  const type = mobTypeOf('fire_ant_baby');
  if (!type) return null;
  const m = new Mob(type, egg.x, egg.y, egg.level || 1, egg.rarity);
  m.netId = this.nextEntityId();
  m.avenger = p;
  m._ensureShape();
  this._addEnt(m);
  return m;
},

// Termite Egg 被击碎：10% 原地生成一只【同级】Baby Termite（敌对，死追击碎它的玩家）
_spawnTermiteEggAvenger(egg) {
  let p = null;
  for (const t of egg.threat || []) {
    if (t.ent && t.ent.sess) { p = t.ent; break; }
  }
  if (!p) p = this.player;
  if (!p || p.dead) return null;
  if (Math.random() >= 0.10) return null;
  const type = mobTypeOf('termite_baby');
  if (!type) return null;
  const m = new Mob(type, egg.x, egg.y, egg.level || 1, egg.rarity);
  m.netId = this.nextEntityId();
  m.avenger = p;
  m._ensureShape();
  this._addEnt(m);
  return m;
},

// Termite Egg 被击：激怒附近所有白蚁（包括 Baby Termite）—— 让它们死追攻击者
_termiteEggHurt(egg) {
  let attacker = null;
  for (const t of egg.threat || []) {
    if (t.ent && !t.ent.dead) { attacker = t.ent; break; }
  }
  if (!attacker) attacker = this.player;
  if (!attacker || attacker.dead) return;
  const src = this.ents;
  const R2 = 1000 * 1000;
  for (const m of src) {
    if (!m || m.dead || m === egg || !m.type) continue;
    if (!m.psionic && m.type.slug !== 'termite_egg') continue;   // 白蚁家族（带灵能连接）
    const dx = m.x - egg.x, dy = m.y - egg.y;
    if (dx * dx + dy * dy > R2) continue;
    if (m.hostility === 'passive') m.avenger = attacker;         // 被动白蚁用复仇目标机制才会追人
    else m.noteThreat(attacker, 1);
  }
},

// Termite Overmind：Super+ 时周期性禁用附近玩家一个花瓣槽一段时间（维基 rarityGates super+）
// 表现 = 该槽进入一段"禁用冷却"（reload 通道，客户端靠事件同步），到期后正常重新装填。
_overmindTick(dt) {
  const src = (this._awake && this._awake.length) ? this._awake : this.ents;
  for (const m of src) {
    if (!m || m.dead || !m.type || !m.type.overmind) continue;
    const ri = RARITY_ORDER.indexOf(m.rarity);
    if (ri < RARITY_ORDER.indexOf('super')) continue;
    m.omCd = Math.max(0, (m.omCd || 0) - dt);
    if (m.omCd > 0) continue;
    let bestSess = null, bestD2 = Infinity;
    for (const s of this.sessions.values()) {
      const p = s.player;
      if (!p || p.dead || s.detachedAt) continue;
      const dx = p.x - m.x, dy = p.y - m.y;
      const d2 = dx * dx + dy * dy;
      if (d2 <= 700 * 700 && d2 < bestD2) { bestD2 = d2; bestSess = s; }
    }
    if (!bestSess) continue;
    m.omCd = 4.0;
    this._disablePlayerSlot(bestSess, 4.0);
  }
},

// 禁用玩家随机一个可用槽（进入 reload 一段时间；两端同一表现）
_disablePlayerSlot(sess, secs) {
  const p = sess && sess.player;
  if (!p || p.dead || !p.slots) return false;
  const cand = [];
  for (let i = 0; i < p.slots.length; i++) {
    const c = p.slots[i];
    if (!c || !c.type || c.type.accessory) continue;
    if (typeof p.reloadDone === 'function' && !p.reloadDone(i)) continue;
    cand.push(i);
  }
  if (!cand.length) return false;
  const slot = cand[Math.floor(Math.random() * cand.length)];
  const card = p.slots[slot];
  const dur = Math.max(0.5, secs || 4);
  p.reload[slot] = { card, age: 0, dur };
  this._event(sess, { kind: 'slotDisable', slot, dur });
  return true;
}
};

if (typeof LocalServer !== 'undefined') Object.assign(LocalServer.prototype, AntSystem);
