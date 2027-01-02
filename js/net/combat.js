// net/combat.js — 战斗结算与掉落（LocalServer 的 mixin）
//
// 覆盖：固定步长的战斗结算 -> 命中/护甲/击退 -> 死亡 -> 经验 -> 按玩家分发掉落 -> 拾取。
// 全是"读实体状态、改实体状态、发事件"的逻辑，没有自己的成员；
// 挂到 LocalServer.prototype 上，方法体里的 this 仍然是服务器实例。
// 新增/修改战斗或掉落规则只改这个文件（别再往 server.js 里加 _hitMob / _distributeDrops 之类）。

const DROP_CLAIMS_MAX = 50000;
const DROP_CLAIM_SWEEP_BATCH = 2048;

const CombatSystem = {
// 5) 战斗结算：固定 25 tick/s（SNAP_DT）
// ---------------- 玩家对生物施毒（Poison / Concentrated Poison / Body Toxicity 天赋） ----------------
// 毒的施加与结算都走 StatusFX 的 'poison' 层（与生物对玩家施毒同一个注册项）：
//   · value = 每秒伤害（dps），durTicks = 持续 tick；
//   · src = 施加者（玩家对象）—— 同一玩家刷新自己的层，不同玩家各占一层相加；
//   · 扣血由 _tickMobPoison 每 tick 经 _hitMob 结算（无视护甲：_hitMob 不再过 _dmg）。
// 返回写入的层（没写返回 null）。
_applyMobPoison(m, total, durSec, p) {
  if (!m || m.dead || !(total > 0) || !(durSec > 0)) return null;
  if (m.type && m.type.immuneNonPhysical) return null;   // 免疫非物理（Bubble 生物）
  if (m.chainShared && m.chainHead && m.chainHead !== m && !m.chainHead.dead) m = m.chainHead;  // 共享血量链：毒挂链头
  if (typeof StatusFX === 'undefined') return null;
  const mul = (p && p.talentPoisonMul) || 1;          // Poison 天赋：所有毒伤 ×1.0625^级
  let dps = (total / durSec) * mul;
  let dur = durSec;
  // Concentrated Poison：毒每秒 +20%，持续 -16.7%（总伤害大致不变，跳得更快更短）
  if (p && p.talentConcPoison) { dps *= 1.2; dur *= (1 - 0.167); }
  const durTicks = Math.max(1, Math.round(dur * TICK_HZ));
  if (m.poisonBy !== p) m.poisonBy = p;               // 结算时用来把伤害记在施加者头上
  // 维基：同一来源的毒不叠加，重复命中只把数值刷新为【较高者】并重置时长
  if (p && m.status && m.status.length) {
    for (const e of m.status) {
      if (e.id === 'poison' && e.src === p && (e.value || 0) > dps) { dps = e.value; break; }
    }
  }
  return StatusFX.add(m, 'poison', { durTicks, value: dps, src: p || null });
},

// 每 tick 对醒着的生物结算毒伤。由 sysMobs 在 m.update 之后调用（服务端权威）。
_tickMobPoison(m, dt) {
  if (!m || m.dead || !(dt > 0) || typeof StatusFX === 'undefined') return;
  if (m.type && m.type.immuneNonPhysical) return;
  if (m.chainShared && m.chainHead && m.chainHead !== m) return;   // 共享血量链：毒只在链头结算
  const rec = StatusFX.get(m, 'poison');
  if (!rec || !(rec.value > 0)) return;
  // 毒是毒伤害类型：按目标体质类型吃倍率（无视护甲）
  const dmg = rec.value * dt * ((typeof combatTypeMul === 'function') ? combatTypeMul('poison', m.hpType) : 1);
  if (!(dmg > 0)) return;
  // 来源玩家：m.poisonBy（多次施加可能是不同玩家，取最后一次；同源层合并后数值已累计）
  const from = (m.poisonBy && !m.poisonBy.dead) ? m.poisonBy : (m.poisonBy || null);
  // 毒是毒伤害类型：传 dmgType，避免被生物的物理闪避（Fly）误判
  this._hitMob(m, dmg, from, false, 'poison');
},

sysCombat(dt) {
  this._combatAcc += dt;
  while (this._combatAcc >= SNAP_DT) {
    this._combatAcc -= SNAP_DT;
    this._combatTick();
  }
},

// 花瓣 vs 生物【实体分离】的"生物一侧"：生物被推出花瓣轮廓。
// 【实现在 js/sim/physics.js 的 petalMobPush(b, m, 'mob', hit)】—— 与花瓣一侧、与
// physicsPush 共用同一份几何（entityHitMob）与同一套反质量份额，这里只负责调用，
// 不保留任何一份碰撞数学（以前这里有一份副本，是"第二套碰撞"的来源）。
// 口径（闸门也在 petalMobPush 里，只此一处）：除了 Glass 与不可破坏的花瓣
//（PetalFX.canBeHit 为假），所有花瓣都与生物有直接物理碰撞；Wax（type.polyBody）
// 由 sysPush 的 4b 段统一推挤。

// src = 伤害来源（缺省 = 玩家）。仇恨是按"谁打的"记账的：花瓣/花朵本体的伤害就是玩家，
// 但召唤物打敌人时来源是那只召唤物、敌人打召唤物时来源是那只敌人 ——
// 一律记在玩家头上会让召唤物把自己的主人当成最恨的目标（真正的"莫名丢仇恨"）。
  // 图鉴记账（服务端权威）：谁杀的记到谁头上；召唤物杀的算主人。
  // 一人一份，随账户存档（serializeSession 的 state.dex）落库，换设备/重登都在。
  _dexRecord(from, m) {
    let owner = from;
    const seen = new Set();
    while (owner && owner.isSummon) {
      if (seen.has(owner)) return;
      seen.add(owner);
      // 召唤物统一沿显式主人引用归属；旧召唤物用 owner，新生成的用 followEnt。
      const next = owner.owner || owner.followEnt;
      if (!next || next === owner) break;
      owner = next;
    }
    const sess = owner && owner.sess;
    if (!sess || !m || !m.type) return;
    const id = (m.type.id != null) ? m.type.id : m.type.slug;
    const rar = m.rarity;
    if (id == null || !rar) return;
    if (!sess.dex) sess.dex = Object.create(null);
    let set = sess.dex[id];
    if (!set) set = sess.dex[id] = new Set();
    if (set.has(rar)) return;
    set.add(rar);
    if (sess.id != null) this.markDirty(sess.id);
    this._event(sess, { kind: 'dex', mobId: id, rarity: rar });
  },

// ---- 灵能连接（Psionic Connection）：伤害分摊 ----
// 带连接的实体（白蚁全族；装备 Relic 的玩家及其 Eternal 光环覆盖的友方花朵）受击时，
// 把这次伤害均分给 2000 半径内【同阵营】的其他连接者。
// 规则（维基）：来自另一个灵能连接实例的伤害不再二次分摊（skipPsionic）。
_psionicActive(e) {
  if (!e || e.dead) return false;
  if (e.psionic || e.psionicAura) return true;
  // 玩家：附近 2000 内有同阵营的 Eternal+ Relic 光环持有者 -> 被赋予连接
  if (e.slots && e.type == null) {
    const R2 = 2000 * 2000;
    for (const s of this.sessions.values()) {
      const q = s.player;
      if (!q || q === e || q.dead || s.detachedAt || !q.psionicAura) continue;
      if (factionOf(q) !== factionOf(e)) continue;
      const dx = q.x - e.x, dy = q.y - e.y;
      if (dx * dx + dy * dy <= R2) return true;
    }
  }
  return false;
},
_psionicApply(target, dmg, src, skip) {
  if (skip || !(dmg > 0) || !target || target.dead) return dmg;
  if (!this._psionicActive(target)) return dmg;
  const R2 = 2000 * 2000;
  const tf = factionOf(target);
  const members = [];
  for (const s of this.sessions.values()) {
    const p = s.player;
    if (!p || p.dead || s.detachedAt || p === target) continue;
    if (factionOf(p) !== tf || !this._psionicActive(p)) continue;
    const dx = p.x - target.x, dy = p.y - target.y;
    if (dx * dx + dy * dy <= R2) members.push(p);
  }
  // 用全量 ents 扫描（不依赖 _awake 的视野裁剪：分摊半径 2000 常超出唤醒半径）
  const list = this.ents;
  for (const m of list) {
    if (!m || m.dead || m === target) continue;
    if (factionOf(m) !== tf || !m.psionic) continue;
    const dx = m.x - target.x, dy = m.y - target.y;
    if (dx * dx + dy * dy <= R2) members.push(m);
  }
  if (!members.length) return dmg;
  const share = dmg / (members.length + 1);
  for (const o of members) {
    if (o.dead) continue;
    if (o.type) this._hitMob(o, share, src, true);   // 其他生物（完整结算，不再分摊）
    else o.hurt(share, src);                          // 其他玩家
  }
  return share;
},

// Salt：反弹伤害（玩家受击前调用）。同稀有度 = 100%，mob 每低一档 ×3、每高一档 ÷3；
// 反弹忽略护甲（_hitMob 直接传已算好的数值），保留伤害类型由调用方 dmgType 体现（本地统一走物理口径）。
_saltReflect(p, dmg, src, dmgType) {
  if (!p || !(dmg > 0) || !p.saltRarity || !(p.saltK > 0)) return;
  if (!src || src.dead) return;
  let factor;
  if (!src.type) {
    // 其他花朵（玩家 / 非玩家花）：只有 20%
    factor = 0.2;
  } else {
    if (!src.rarity) return;
    const si = RARITY_ORDER.indexOf(p.saltRarity);
    const mi = RARITY_ORDER.indexOf(src.rarity);
    if (si < 0 || mi < 0) return;
    factor = Math.pow(3, si - mi);            // mob 低 -> ×3；mob 高 -> ÷3
  }
  const raw = dmg * p.saltK * factor;
  if (!(raw > 0)) return;
  // 保留伤害类型：反射伤害走同一套类型倍率、无视护甲
  const reflect = this._dmg(raw, 0, dmgType || 'normal', src.hpType || 'normal');
  if (!(reflect > 0)) return;
  if (src.type) this._hitMob(src, reflect, p, true, dmgType || 'normal');
  else if (typeof src.hurt === 'function') src.hurt(reflect, p);
},

// 连锁闪电（Lightning 花瓣 / Jellyfish）：从 first 开始，每次跳到 radius 内最近的未命中敌对生物；
// 伤害为 lightning 类型（无视护甲）；命中后目标速度清零（麻痹）。返回命中列表长度。
_chainLightning(first, p, dmg, bounces, radius) {
  if (!first || first.dead || !(dmg > 0)) return 0;
  const R = radius || 350;
  const R2 = R * R;
  const list = this.ents;
  const hit = new Set();
  let tgt = first;
  let count = 0;
  let prev = p || first;
  const maxHits = 1 + Math.max(0, Math.round(bounces || 0));
  for (let step = 0; step < maxHits && tgt && !tgt.dead; step++) {
    hit.add(tgt);
    if (!(tgt.type && tgt.type.immuneNonPhysical)) {
      const toDmg = this._dmg(dmg, 0, 'lightning', tgt.hpType || 'normal');
      if (toDmg > 0) this._hitMob(tgt, toDmg, p, true, 'lightning');
      tgt.vx = 0; tgt.vy = 0;
      count++;
      // 闪电链视觉：发一条 bolt 事件（客户端画折线）
      if (prev && prev !== tgt && this._events) {
        this._events.push({ kind: 'bolt', x1: prev.x, y1: prev.y, x2: tgt.x, y2: tgt.y });
      }
      prev = tgt;
    }
    let best = null, bestD2 = R2;
    for (const m of list) {
      if (!m || m.dead || hit.has(m) || !m.type) continue;
      if (p && sameFaction(m, p)) continue;
      const dx = m.x - tgt.x, dy = m.y - tgt.y;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) { bestD2 = d2; best = m; }
    }
    tgt = best;
  }
  return count;
},

_hitMob(m, toMob, src, skipPsionic, dmgType) {
  if (toMob <= 0) return false;
  const from = src || this.player;
  // 【阵营总闸】同阵营一律不结算伤害 —— 不管调用方是花瓣、花朵本体、召唤物还是
  // 生成区 team=2 的生物。放在这里而不是各调用点，是为了让"谁能打谁"只有一处口径。
  if (from && sameFaction(from, m)) return false;
  // 共享血量链（Leech）：任一节受伤都转给链头结算（链头死了则只打这一节）
  if (m.chainShared && m.chainHead && m.chainHead !== m && !m.chainHead.dead) m = m.chainHead;
  // 闪避（Fly 等）：物理伤害有概率被完全闪避 —— 不掉血、不记伤害飘字、不记仇恨；
  // 毒 / 电（非物理）无视闪避。被闪避时弹白色 Evade（与玩家闪避同一条通道）。
  const _dt = dmgType || 'normal';
  if (m.evasion > 0) {
    const phys = (typeof combatTypeIsPhysical === 'function') ? combatTypeIsPhysical(_dt) : true;
    if (phys && Math.random() < m.evasion) {
      if (typeof this._evadeText === 'function') this._evadeText(m);
      return false;
    }
  }
  if (dmgType === 'lightning') m.pendDmgLightning = true;
  // 灵能连接（Psionic Connection）：带连接的实体受击时，伤害与 2000 半径内同阵营的
  // 其他连接者均摊（返回自己这一份；其他人这一份在这里直接结算，skipPsionic 防递归）。
  if (!skipPsionic) toMob = this._psionicApply(m, toMob, from);
  // 生物护盾（Shell 生物）：先扣盾，扣完才伤血
  if (m.shield > 0) {
    const use = Math.min(m.shield, toMob);
    m.shield -= use; toMob -= use;
    m.shieldHitT = this.t || 0;
    if (!(toMob > 0)) { EntityFX.hurt(m); return false; }
  }
  const r = m.hurt(toMob, from);
  // 共享血量链：同步所有节的显示血量（整条共用一个血池）
  if (m.chainShared && m._next) {
    for (let c = m._next; c && !c.dead; c = c._next) c.hp = m.hp;
  }
  if (r.applied > 0) {
    // 蚁穴挨打：工蚁转敌对 + 按血量批次补员（40 只的总量与占比由池子保证）
    // 受伤钩子由数据声明（MOB_TRAITS.ant_hole.onHurt = 'antHoleHurt'）。
    // 方法名不带下划线，实际实现是 _antHoleHurt —— 两种写法都接受。
    if (m.type && m.type.onHurt) this._mobHook(m, m.type.onHurt);
    // 受伤齐射（Dandelion）：数据驱动，有 puffSalvo 就有这个能力，引擎不判断物种。
    // 【只有打本体才会触发】—— 绒球被打掉走的是投射物结算，不会走到这里。
    // 第一次受伤只是"上表"：之后每 fireInterval 秒依次发射一颗，直到全部发完（不会停）。
    if (m.type && m.type.puffSalvo && typeof MobFX !== 'undefined' && MobFX.armPuffs) {
      MobFX.armPuffs(m);
    }
    // 伤害榜 / 掉落归属只统计玩家本人造成的伤害
    if (Number.isFinite(toMob) && from && from.sess) {
      if (m.lastHitByPlayer) m.lastHitByPlayer.set(from, r.applied);   // 最近一击（Orange 用）
      if (m.dmgByPlayer) m.dmgByPlayer.set(from, (m.dmgByPlayer.get(from) || 0) + r.applied);
    }
    m.pendDmg = (m.pendDmg || 0) + r.applied;
    if (!(m.dmgTextT > 0)) {
      // 飘字聚合窗口：每 tick 结算一次，若逐 tick 弹字会被刷屏（25 条/秒），
      // 这里聚合成 0.12s 一条 —— 数值是该窗口内【真实累计】的伤害。
      m.dmgTextT = 0.12;
      (this._dmgList || (this._dmgList = [])).push(m);   // 见 _combatTick 末尾
    }
  }
  if (r.killed) {
    // 共享血量链：链头死亡 → 其余节一起退场（不单独结算掉落/经验）
    if (m.chainShared) {
      for (let c = m._next; c && !c.dead; c = c._next) {
        c.hp = 0; c.dead = true; EntityFX.despawn(c);
      }
    }
    // 击杀：立刻把累计真实伤害作为一条飘字弹出（不等聚合窗口），再发击杀事件
    this._flushDmg(m);
    // 图鉴：记在【击杀者】的账户存档上（一人一份，随 state 落库）
    this._dexRecord(from, m);
    // 经验：击杀【敌对】生物给 XP（玩家阵营的召唤物不给）。等级/经验是服务端权威，
    // 客户端只读快照里的 xp/level/xpNext 渲染进度条。
    if (from && from.sess && factionOf(m) !== FACTION.PLAYER && !m.isSummon) this._grantXp(from, m);
    // 掉落：按玩家【各自】掷骰分发（见 _distributeDrops）。
    // 客户端不再自己 roll，也不会看到别人那一份。
    this._distributeDrops(m);
    // Super 及以上：全服系统公告（伤害榜榜首 + 稀有度配色）
    this._announceBossKill(m);
    // Ant Egg（生物）被击碎：50% 原地召出复仇幼蚁（蚁后产的无敌卵不算）
    // 死亡钩子同样由数据声明（MOB_TRAITS.ant_egg.onDeath）；蚁后产的无敌卵不触发
    if (m.type && m.type.onDeath && !m.queenEgg) this._mobHook(m, m.type.onDeath);
    this._events.push({
      kind: 'kill', id: m.netId, mobId: (m.type.id != null ? m.type.id : m.name),
      level: m.level, rarity: m.rarity,
      chain: !!m.chainLong,                // 超长蜈蚣的节：客户端据此追加【隐藏掉落】
      // 玩家阵营的生物（Ant Egg 召唤物）不产生任何掉落物
      noDrop: (factionOf(m) === FACTION.PLAYER),
      x: m.x, y: m.y                       // 掉落物出现在生物死亡位置
    });
  }
  return !!(r.killed);
},

// 掉落分发：每个玩家【各自】掷一份骰子（看到的掉落不同），但要满足两条门槛：
//   1. 对这只生物造成的伤害 ≥ 其最大血量的 DROP_MIN_DMG_RATIO（3%）—— 防"躺赢"；
//   2. 在伤害榜前 DROP_TOP_N（20）名 —— 防"人太多、资源不够分"。
// 伤害来源用 m.lastHitByPlayer（只记玩家本人造成的真实伤害），比 threat 干净
//（threat 里混着蜜的 1e9 假仇恨）。
_distributeDrops(m) {
  if (!m || !m.type) return;
  if (factionOf(m) === FACTION.PLAYER) return;              // 召唤物不掉落
  // 用【累计伤害】表；老实体没有这张表时退回 lastHitByPlayer
  const acc = m.dmgByPlayer || m.lastHitByPlayer;
  if (!acc || !acc.size) return;
  const list = [];
  for (const [p, dmg] of acc) {
    if (!p || !p.sess) continue;
    list.push({ p, dmg });
  }
  if (!list.length) return;
  list.sort((a, b) => b.dmg - a.dmg);
  const minDmg = (m.maxHp || 0) * DROP_MIN_DMG_RATIO;
  const n = Math.min(list.length, DROP_TOP_N);
  for (let i = 0; i < n; i++) {
    const it = list[i];
    if (it.dmg < minDmg) break;                            // 已按伤害降序：后面只会更少
    const drops = this._rollDrops(m, it.p, it.p.sess.id);
    if (drops) this._event(it.p.sess, { kind: 'drops', drops, x: m.x, y: m.y });
  }
},

// claim 表清理是独立的服务端资源维护，不改战斗结算口径。按批游标扫描，
// 每个模拟 tick 最多检查固定数量，避免大 Map 在单帧全量扫描造成卡顿。
_dropTickNow() {
  return Math.max(0, Math.round((Number(this.t) || 0) / TICK_DT));
},
_sweepDropClaims(limit) {
  const claims = this._dropClaims;
  if (!claims || !claims.size) { this._dropClaimSweepIt = null; return 0; }
  const nowTick = this._dropTickNow();
  let removed = 0;
  if (limit === Infinity) {
    for (const [id, rec] of claims) {
      if (rec && rec.expTick != null && nowTick >= rec.expTick) {
        claims.delete(id);
        removed++;
      }
    }
    this._dropClaimSweepIt = null;
    return removed;
  }
  let it = this._dropClaimSweepIt || claims.keys();
  let checked = 0, next;
  while (checked < (limit || DROP_CLAIM_SWEEP_BATCH)) {
    next = it.next();
    if (next.done) { it = null; break; }
    checked++;
    const id = next.value;
    const rec = claims.get(id);
    if (rec && rec.expTick != null && nowTick >= rec.expTick) {
      claims.delete(id);
      removed++;
    }
  }
  this._dropClaimSweepIt = it;
  return removed;
},
// 每个世界 tick 都会调用；sys.step 在没有玩家时也会执行这项纯资源清理。
sysDropClaims() {
  this._sweepDropClaims(DROP_CLAIM_SWEEP_BATCH);
},

// 单次掷骰：服务端掷好并登记"认领表"。每个 id 只能被【登记它的那位玩家】认领。
// 服务端按统一稀有度 tick 寿命过期清理；永久项保留至认领或达到全局容量保护线。
_rollDrops(m, from, ownerId) {
  if (!m || !m.type) return null;
  if (factionOf(m) === FACTION.PLAYER) return null;         // 召唤物不掉落
  const mobId = (m.type.id != null ? m.type.id : m.name);
  const magician = !!(from && from.magician);
  let got = (typeof rollMobDrops === 'function') ? (rollMobDrops(mobId, m.rarity, magician) || []) : [];
  // Clover 特殊机制：传奇及以上 1% 概率「多掷一份掉落」（官方 Wiki 的 Luck 状态）。
  // 按同一张掉落表再掷一次，结果直接并进本次掉落 —— 玩家看到的就是"这一下掉了两份"。
  // Clover 特殊机制：数据里的 extraDrop（%）= 多掷一份掉落的概率。
  // 目前只有【传奇】幸运草有这一项，所以这里不写稀有度名字，只看数据。
  const perk = this._cloverExtraDropChance ? this._cloverExtraDropChance(from) : 0;
  if (perk > 0 && Math.random() < perk) {
    const extra = (typeof rollMobDrops === 'function') ? (rollMobDrops(mobId, m.rarity, magician) || []) : [];
    if (extra.length) got = got.concat(extra);
  }
  // 超长蜈蚣的隐藏掉落：与普通掉落并存，独立掷骰
  if (m.chainLong && typeof CHAIN_LONG_DROPS !== 'undefined') {
    const art = (typeof petalArtOf === 'function') ? petalArtOf('basic') : null;
    for (const hd of CHAIN_LONG_DROPS) {
      if (Math.random() < hd.chance) {
        got.push({
          slug: 'basic', svg: art ? art.svg : null, name: art ? art.name : 'Basic',
          rarity: hd.rarity, chance: hd.chance
        });
      }
    }
  }
  // 新手教程期间（未完成）：无论击败多稀有的生物，掉落一律强制 Common（维基口径）。
  const tutActive = !!(from && from.sess && from.sess.tutorial && !from.sess.tutorial.done);
  if (tutActive) for (const it of got) it.rarity = 'common';
  if (!got.length) return null;
  if (!this._dropClaims) this._dropClaims = new Map();
  const out = [];
  const nowTick = this._dropTickNow();
  let capacityChecked = false;
  for (const it of got) {
    const type = (typeof PETAL_TYPES !== 'undefined')
      ? PETAL_TYPES.find((t) => t && t.slug === it.slug) : null;
    if (!type) continue;
    if (this._dropClaims.size >= DROP_CLAIMS_MAX) {
      if (!capacityChecked) {
        const lastSweepTick = this._dropLastCapSweepTick;
        if (lastSweepTick == null || nowTick - lastSweepTick >= TICK_HZ) {
          this._dropLastCapSweepTick = nowTick;
          this._sweepDropClaims(Infinity);     // 容量触线时每秒至多全扫一次
        }
        capacityChecked = true;
      }
      if (this._dropClaims.size >= DROP_CLAIMS_MAX) {
        if (!this._dropClaimCapWarned) {
          this._dropClaimCapWarned = true;
          console.warn('[drops] claim capacity reached; new drops are withheld until old claims expire or receipt tombstones are reaped');
        }
        continue;                              // 不发客户端无法认领的假掉落
      }
    }
    const lifeTicks = (DROP_LIFETIME_TICKS[it.rarity] != null)
      ? DROP_LIFETIME_TICKS[it.rarity] : DROP_LIFETIME_TICKS.common;
    const expTick = Number.isFinite(lifeTicks) ? nowTick + lifeTicks : null;
    const id = (this._dropSeq = (this._dropSeq || 0) + 1);
    this._dropClaims.set(id, {
      key: type.key + '|' + it.rarity,
      x: m.x, y: m.y,
      owner: (ownerId == null) ? null : ownerId,           // 只有掷出这份掉落的玩家能捡
      expTick
    });
    out.push({
      id, slug: it.slug, svg: it.svg, rarity: it.rarity, chance: it.chance,
      lifeTicks: Number.isFinite(lifeTicks) ? lifeTicks : null
    });
  }
  return out.length ? out : null;
},

// 拾取：只认服务端登记过的 id，且必须离掉落点足够近。
// 回执带整份新背包，客户端直接覆盖镜像（与 inv 请求同一条口径）。
pickup(ids, sessId) {
  const sess = this.session(sessId);
  const p = sess && sess.player;
  if (!p || !Array.isArray(ids) || !this._dropClaims) return null;
  let n = 0;
  const pickedIds = [];
  const alreadyPickedIds = [];
  const retryableIds = [];
  const nowTick = this._dropTickNow();
  // 拾取半径 = 基础 DROP_PICK_RANGE + 拾取加成（pickupBonus，px；活着才生效）
  // 宽容校验：已装备的 Magnet 花瓣（即使客户端预测比服务端早一帧装填完成）按满加成计入上限，
  // 避免"客户端已吸、服务端判定过远"→ retryable → 提示拾取未确认。
  let magBonus = (!p.dead && p.pickupBonus > 0) ? p.pickupBonus : 0;
  if (!p.dead && p.slots) {
    for (const c of p.slots) {
      if (!c || !c.type || !c.type.pickupRange) continue;
      const st = (typeof petalStatsFor === 'function') ? petalStatsFor(c.type, c.rarity) : null;
      const b = (st && st.pickUpRange) || 0;
      if (b > magBonus) magBonus = b;
    }
  }
  const pickRange = DROP_PICK_RANGE + magBonus;
  // 认领判定半径 = pickRange + DROP_CLAIM_PAD：认领点记的是死亡点，而客户端按散开/叠卡后的
  // 卡面位置触发拾取（见 constants.js）。客户端在进入 pickRange 的那一刻就发起请求，
  // 所以服务端只需覆盖"卡面相对死亡点的最大偏移"，不再受玩家随后走开的影响。
  const reach = pickRange + DROP_CLAIM_PAD;
  for (const id of ids) {
    const rec = this._dropClaims.get(id);
    if (!rec) continue;                                   // 已过期 / 回执保留期结束
    // 归属校验用【解析后的会话 id】：单机 handleRequest 不带 sessId（解析为主会话），
    // 直接比原始参数会把单机玩家自己的掉落也挡掉。
    if (rec.owner != null && rec.owner !== sess.id) continue;   // 别人那份掉落，捡不了
    if (rec.claimed) {
      if (rec.expTick != null && nowTick < rec.expTick) alreadyPickedIds.push(id);
      else this._dropClaims.delete(id);
      continue;
    }
    if (rec.expTick != null && nowTick >= rec.expTick) {
      this._dropClaims.delete(id);
      continue;
    }
    const dx = rec.x - p.x, dy = rec.y - p.y;
    if (!Number.isFinite(dx) || !Number.isFinite(dy)
      || dx * dx + dy * dy > reach * reach) {
      retryableIds.push(id);                         // 记录仍有效，客户端可恢复显示后再试
      continue;
    }
    this._invSet(sess, rec.key, this._invCount(sess, rec.key) + 1);
    // 短期保留不可再认领的 tombstone：超时后客户端重试时可确认首次请求已成功，
    // 不会重复加卡，也不会把已入包的卡误报成过期。30 秒后由同一清扫器回收。
    rec.claimed = true;
    rec.expTick = nowTick + 750;
    rec.x = 0; rec.y = 0;
    pickedIds.push(id);
    n++;
  }
  // 拾取已改变权威库存且消费了掉落认领；标脏后由既有写穿路径持久化，避免异常退出回滚进度。
  if (n > 0 && typeof this.markDirty === 'function') this.markDirty(sess.id);
  return { picked: n, pickedIds, alreadyPickedIds, retryableIds, inventory: this._invSnapshot(sess) };
},

// 击杀给经验 + 升级结算（服务端权威）。
// 经验表见 js/data.js 的 LEVEL_XP（官方 1~300 级，xpForLevel(level) = 升下一级所需）。
_grantXp(p, m) {
  const rs = (m.type && m.type.rarityStats) ? m.type.rarityStats[m.rarity] : null;
  const gain = Math.max(1, Math.round((rs && rs.exp) || 0));
  const before = p.level;
  // 升级循环只存在于 sim/level.js（normalizeLevelXp）：这里再加经验后整份过一遍，
  // 保证「加经验」与「管理端改经验/等级」用的是同一套换算。
  const n = LevelMath.normalizeLevelXp(p.level, (p.xp || 0) + gain);
  p.level = n.level;
  p.xp = n.xp;
  p.xpNext = n.xpNext;
  const up = p.level - before;
  if (p.sess) this.markDirty(p.sess.id);                        // 经验/等级要落库
  // 升级后基础生命/体伤按等级成长（wiki：每级 ×1.0565，54 级封顶）：立刻重算，快照下一帧就带上新属性。
  if (up > 0) {
    if (typeof p.recompute === 'function') p.recompute();
    this._event(p.sess, { kind: 'levelUp', level: p.level, up });
  }
},

// Super / Eternal 生物被击杀 -> 全服系统公告：
//   "A(An) <Rarity> <MobName> was destroyed by <PlayerName>"
//   · 稀有度、生物名与正文一样取自被击杀生物；
//   · 玩家名 = 伤害榜榜首（threat 里累计真实伤害最高者；蜜是拉仇恨的假数据，排除）；
//   · 文字颜色 = 被击杀生物的稀有度色（客户端 Chat 用 ev.color）。
_announceBossKill(m) {
  if (!m) return;
  const ri = RARITY_ORDER.indexOf(m.rarity);
  if (ri < RARITY_ORDER.indexOf('super')) return;      // 只播报 super / eternal
  if (m.segIdx != null && !m.isHeadSeg) return;        // 多节生物只有头节播报
  let top = null, best = -1;
  for (const t of m.threat || []) {
    if (!t.ent || t.ent.honey) continue;               // 蜜不是伤害来源
    if (t.dmg > best) { best = t.dmg; top = t.ent; }
  }
  // 【伤害来源可能是召唤物，不是玩家本体】：蚁卵孵出的兵蚁（isSummon + followEnt）
  // 拿下最高伤害时，threat 里记的是那【只兵蚁】—— 它没有名字，以前就一路掉到 'Guest'，
  // 于是正式用户打完 super/eternal，公告里写的是"Guest 摧毁了它"（用户报的 bug）。
  // 所以先顺着 owner/followEnt 爬到【主人玩家】，再取名字；爬不到才退回实体自己的名字。
  const ownerPlayer = (ent) => {
    let e = ent;
    const seen = new Set();
    while (e && !seen.has(e)) {
      seen.add(e);
      if (e.sess) return e;                             // 玩家本体（Player 上有 sess）
      const nxt = e.isSummon ? (e.owner || e.followEnt) : null;
      if (!nxt || nxt === e) break;
      e = nxt;
    }
    return null;
  };
  const wp = ownerPlayer(top);
  const killer = (wp && wp.name) || (top && top.name) || 'Guest';
  const rarName = I18N.t('Rarities/' + m.rarity + '/Name', m.rarity);
  const mobName = m.name || (m.type && m.type.name) || 'Mob';
  const art = /^[aeiou]/i.test(rarName) ? 'An' : 'A';
  const color = (typeof RARITIES !== 'undefined' && RARITIES[m.rarity])
    ? RARITIES[m.rarity].color : '#fff';
  // 只下发【键 + 参数】（客户端按当前语言格式化，中文客户端不该看到英文公告）
  this._events.push({
    kind: 'sys', channel: 'global', color,
    text: 'Chat/Sys/BossDestroyed',
    args: { 0: art, 1: rarName, 2: mobName, 3: killer },
  });
},

// 把某个怪在聚合窗口内累计的真实伤害作为一条飘字事件发出（普通命中也要有伤害反馈，
// 之前只在击杀分支 push -> 所以"只有死亡才显示那一击"）。
_flushDmg(m) {
  if (!(m.pendDmg > 0)) { m.dmgTextT = 0; return; }
  const col = m.pendDmgLightning
    ? ((typeof combatTypeColor === 'function') ? combatTypeColor('lightning') : '#36ffe7')
    : DAMAGE_TEXT_COLOR;
  this._events.push({
    kind: 'dmg', x: m.x, y: m.y - m.r * 0.5, r: m.r,
    text: String(Math.round(m.pendDmg)), color: col
  });
  m.pendDmg = 0; m.dmgTextT = 0; m.pendDmgLightning = false;
},

// 战斗结算：只负责"谁掉多少血/谁该被弹开"，并把结果写成事件交给客户端表现。
// 反弹总量恒定，按稀有度查表分配；玩家份额由事件带回客户端，叠加到它的预测位置上。

// 花瓣实体的【接触半径】：普通花瓣 = PETAL_R（16），落位型实体（Wax）/月石有自己的一档
// （b.cr 从 30 到 270，随稀有度涨），天然大碰撞箱花瓣（Plank）由 traits.hitboxK 乘到 b.cr。
// 口径只有这一处，两种投射物（自由飞行 / 挂载尾针）都用它。
_petalContactR(b) {
  const r = (b && b.cr > 0) ? b.cr : PETAL_R;
  return r > 0 ? r : PETAL_R;
},

_combatTick() {
  // Monstera 群体治疗光环（按 tick 均摊）
  this._monsteraTick(SNAP_DT);
  // 跨阵营生物接触伤害（含玩家召唤物 vs 野生生物）：全服每 tick 结算一次
  this._mobContactDamage();
  for (const sess of this.sessions.values()) {
    if (sess.player && !sess.detachedAt) this._combatTickFor(sess.player);
  }
},

// Monstera 治疗光环（放置型，类似 Pollen）：每片活着的 Monstera 花瓣以【自身位置】为圆心，
// 给半径 R 内的玩家（含主人与其他玩家）持续回血，效果随距离衰减；多个 Monstera 覆盖同一
// 玩家时只取最强的一份（不叠加）。数值按 petal 主人的 Basil 增疗放大。
_monsteraTick(dt) {
  const R = 320, R2 = R * R;
  const petals = [];
  for (const s of this.sessions.values()) {
    const p = s.player;
    if (!p || p.dead || s.detachedAt || !p.petals) continue;
    const bonus = 1 + (p.healBonus || 0);
    for (const b of p.petals) {
      if (!b || b.dead || !b.card || !b.card.type || !b.card.type.monstera) continue;
      const st = petalStatsFor(b.card.type, b.card.rarity);
      if (!st || !(st.heal > 0)) continue;
      petals.push({ x: b.x, y: b.y, rate: st.heal * bonus });
    }
  }
  if (!petals.length) return;
  for (const s of this.sessions.values()) {
    const q = s.player;
    if (!q || q.dead || s.detachedAt) continue;
    let best = 0;
    for (let i = 0; i < petals.length; i++) {
      const pt = petals[i];
      const dx = q.x - pt.x, dy = q.y - pt.y;
      const d2 = dx * dx + dy * dy;
      if (d2 >= R2) continue;
      const v = pt.rate * (1 - Math.sqrt(d2) / R);
      if (v > best) best = v;
    }
    if (!(best > 0)) continue;
    const mul = (typeof StatusFX !== 'undefined' && StatusFX.healMul) ? StatusFX.healMul(q) : 1;
    const n = best * dt * mul;
    if (!(n > 0)) continue;
    const before = q.hp;
    q.hp = Math.min(q.maxHp, before + n);
    const over = n - (q.hp - before);
    if (over > 0 && typeof q._convertOverheal === 'function') q._convertOverheal(over);
  }
},

// 跨阵营生物接触伤害（唯一入口）：任意两只【阵营不同】的 Mob 按同一套口径双向结算
// （召唤物=阵营 0、野生=阵营 1、生成区 team≥2）。不再有"召唤物 vs 生物"的特判：
// 几何统一走 _pairHit（两边碰撞箱都参与），伤害统一走 _dmg / _hitMob（同阵营在 _hitMob 里也会被挡）。
// 每个战斗 tick 只跑一次（以前按玩家循环跑，多人在线时同一对会被重复结算）。
_mobContactDamage() {
  const awake = this._awake || this.ents;
  const n = awake.length;
  for (let i = 0; i < n; i++) {
    const a = awake[i];
    if (!a || a.dead) continue;
    const fa = factionOf(a);
    if (fa === FACTION.WILD) continue;          // 野生之间同阵营：只由非野生一侧发起配对（每对一次）
    const aR = _pairBoundR(a);
    for (let j = 0; j < n; j++) {
      const b = awake[j];
      if (!b || b.dead || b === a) continue;
      const fb = factionOf(b);
      if (fb === fa) continue;
      // 两个非野生阵营互相配对时只让 awake 顺序靠前的一侧发起，避免重复结算
      if (fb !== FACTION.WILD && j < i) continue;
      const dx = b.x - a.x, dy = b.y - a.y;
      const rr = aR + _pairBoundR(b) + MOB_CONTACT_SKIN * 2;
      if (dx * dx + dy * dy > rr * rr) continue;
      if (!_pairHit(a, b, MOB_CONTACT_SKIN)) continue;
      let toB = this._dmg(a.dmg || 0, effectiveArmor(b), a.dmgType, b.hpType);
      if (b.type && b.type.immuneNonPhysical && typeof combatTypeIsPhysical === 'function'
        && !combatTypeIsPhysical(a.dmgType)) toB = 0;
      let toA = this._dmg(b.dmg || 0, effectiveArmor(a), b.dmgType, a.hpType);
      if (a.type && a.type.immuneNonPhysical && typeof combatTypeIsPhysical === 'function'
        && !combatTypeIsPhysical(b.dmgType)) toA = 0;
      if (toB > 0) this._hitMob(b, toB, a, false, a.dmgType);
      if (!a.dead && toA > 0) this._hitMob(a, toA, b, false, b.dmgType);
      if (a.dead) break;
    }
  }
},
// 单个玩家的花瓣 / 花朵本体与世界的结算。_combatTick 对每个会话各跑一遍：
// 花瓣与花朵是【每个玩家自己的】，生物 / 尾针 / 召唤物是共享的。
_combatTickFor(p) {
  if (!p) return;
  // 接触的两种"节奏"，口径完全不同，别混：
  //   kbT = 传能冷却：击退是【离散事件】，一次接触只传一次动能（PetalFX 自己判）；
  //   伤害 = 【每 tick 结算一次，一次就是完整面板值】，没有冷却、没有摊平系数。
  const TICK_DT = SNAP_DT;
  // 本会话的战斗 tick 号：Interval 类花瓣（Glass）的冷却要按【每一只生物】各算一份，
  // 需要一个单调的 tick 数来记"下次允许打到这只生物是第几 tick"。
  const tickNo = (p._combatTick = (p._combatTick || 0) + 1);
  for (const b of p.petals) {
    if (b.kbT > 0) b.kbT = Math.max(0, b.kbT - TICK_DT);
    // Interval 冷却（Glass）不再是"这片花瓣的整体计时"——现在是【按生物】各存一份
    // 到期 tick 号（b.ivExp: Map<netId, tick>），见下面的接触结算段。
  }
  for (const projectile of this.hornetProjectiles.values()) {
    if (projectile.dead || projectile.exiting) continue;
    const owner = projectile.owner;
    const radius = projectile.radius || 8;
    // 本 tick 的移动轨迹（上一 tick 位置 -> 当前位置）：判定用扫掠，不用点。
    const sx0 = projectile.x - (projectile.vx || 0) * TICK_DT;
    const sy0 = projectile.y - (projectile.vy || 0) * TICK_DT;
    for (const b of p.petals) {
      if (b.dead || b.fxNoCombat) continue;
      // 【统一实体接口】没有血量的花瓣（Basil / Glass / Shovel）不参与任何实体结算：
      // 连"被尾针扫到"都不该发生 —— 它们本来就没有碰撞箱。
      if (!PetalFX.canBeHit(b)) continue;
      // 花瓣侧用【它自己的接触半径】：Wax 是 30~270 的六边形，不是固定的 32
      const bR = this._petalContactR(b);
      const rr = bR + radius;
      if (this._segNearDist(sx0, sy0, projectile.x, projectile.y, b.x, b.y) > rr) continue;
      // 六边形蜡块再按真实形状确认一次（圆只是粗判，边缘差一格就不该算命中）
      if (b.shapePoly && typeof polyVsCircle === 'function'
        && !polyVsCircle(b.shapePoly, b.x, b.y, bR, projectile.x, projectile.y, radius)) continue;
      const stats = ((typeof petalBodyStats === 'function') ? petalBodyStats(b) : petalStatsFor(b.card.type, b.card.rarity));
      if (b.hp == null) { b.hp = b.maxHp = (stats.hp || 30); }
      const pTypes = (typeof petalTypesAt === 'function') ? petalTypesAt(stats, b.card && b.card.rarity) : (stats.types || {});
      let attackProj = PetalFX.damageOf(b, owner, p, stats.dmg);
      // Plank：对投射物造成 blockMul 倍伤害（随当前血量缩放）
      const blockMul = (typeof PetalFX !== 'undefined' && PetalFX.trait)
        ? (PetalFX.trait(b.card && b.card.type, 'blockMul') || 0) : 0;
      if (blockMul > 0) attackProj *= blockMul * ((b.maxHp > 0 && b.hp != null) ? Math.max(0, b.hp) / b.maxHp : 1);
      const incoming = this._dmg(attackProj, projectile.armor || 0,
        pTypes.dmg, projectile.hpType || 'normal');
      const toPetal = this._dmg(projectile.dmg || 0, b.armor, projectile.dmgType, pTypes.hp);
      if (toPetal > 0) { b.hp -= toPetal; EntityFX.hurt(b); }
      // 花瓣受击钩子（Bone：护甲减半）
      if (typeof PetalFX !== 'undefined' && PetalFX.onPetalHurt) PetalFX.onPetalHurt(b);
      if (incoming > 0) {
        const applied = Math.min(incoming, projectile.hp);
        projectile.hp -= applied;
        EntityFX.hurt(projectile);
        this._events.push({ kind: 'dmg', x: projectile.x, y: projectile.y, r: radius,
          text: String(Math.round(applied)),
          color: (pTypes.dmg === 'lightning') ? ((typeof combatTypeColor === 'function') ? combatTypeColor('lightning') : '#36ffe7') : DAMAGE_TEXT_COLOR });
        if (projectile.hp <= 0) {
          projectile.hp = 0; projectile.dead = true;
          EntityFX.despawn(projectile);
          // 绒球被打掉：记进母体位图（之后母体发射时直接跳过它）
          if (projectile.kind === 'puff' && typeof MobFX !== 'undefined' && MobFX.onPuffDestroyed) {
            MobFX.onPuffDestroyed(projectile);
          }
          break;
        }
      }
      b.hp -= b.maxHp * PETAL_ATTACK_DUR * petalWearK(b);
      if (b.hp <= 0) { this._destroyPetal(b, p); continue; }
    }
    if (projectile.dead || projectile.exiting) continue;
    // 挂载态的绒球（还长在蒲公英上）不会主动伤到玩家 —— 只有飞出去的才会。
    if (projectile.flight === false) continue;
    // 遁地：玩家没有碰撞箱，尾针直接穿过去
    if (p.burrowT > 0) continue;
    const dx = p.x - projectile.x, dy = p.y - projectile.y;
    if (this._segNearDist(sx0, sy0, projectile.x, projectile.y, p.x, p.y)
      > (projectile.radius || 8) + p.r) continue;
    // 减疗（Dandelion 绒球）：碰到敌对阵营就挂一层 —— 与伤害是否被护甲吃干净无关。
    // 与花瓣版 Dandelion 同一套状态（StatusFX.heal_down），所有回血来源统一受影响。
    const hd = projectile.healDown;
    if (hd && typeof StatusFX !== 'undefined') {
      StatusFX.add(p, 'heal_down', { durTicks: hd.durTicks || 750, value: hd.amount || 0.2 });
      this._event(p.sess, { kind: 'healDown', amount: hd.amount || 0.2, durTicks: hd.durTicks || 750 });
    }
    let damage = this._dmg(projectile.dmg, effectiveArmor(p), projectile.dmgType, 'normal');
    this._saltReflect(p, damage, owner, projectile.dmgType);
    damage = this._psionicApply(p, damage, owner);
    if (damage > 0 && p.hurt(damage, owner, projectile.dmgType)) {
      const d = Math.hypot(dx, dy) || 1;
      const share = (KNOCKBACK_SHARE[(owner && owner.rarity) || 'common'] || KNOCKBACK_SHARE.common)[0];
      const total = FLOWER_KNOCKBACK * p.r * 2 * share * (p.knockbackMul || 1);
      applyKnockback(p, dx / d, dy / d, total);
      this._event(p.sess, { kind: 'hurt', ux: dx / d, uy: dy / d, total, shake: true });
    }
    // 护甲削弱（Mantis 豌豆）：命中给玩家挂增伤状态（多只螳螂可叠加）
    if (projectile.armorDebuff && typeof StatusFX !== 'undefined' && !p.dead) {
      const durTicks = projectile.debuffTicks || Math.round(10 * TICK_HZ);
      StatusFX.add(p, 'armor_down', { durTicks, value: projectile.armorDebuff, src: projectile.parentId || 'shooter' });
      this._event(p.sess, { kind: 'armorDown', value: projectile.armorDebuff, durTicks });
    }
    projectile.dead = true;
    EntityFX.despawn(projectile);
  }
  // ---- 持续回血（Leaf）已迁入 PetalFX 的 passive 效果 ----
  // 规则：只要实体加载好且未死亡就每帧回 heal×dt（封顶 maxHp、不弹字）。
  // 放在 PetalFX.tick 里而不是这里，理由：
  //   · 它属于"花瓣种类的能力"，不该在战斗循环里按 slug 特判；
  //   · PetalFX.tick 在 Player.update 中逐花瓣推进，天然在命中判定之外；
  //   · 战斗 tick 是 25Hz，回血写在这里会被节流成阶梯状。
  // 只见"醒着"的个体（this._awake 由 sysMobs 每步重建）：
  // 休眠生物距玩家 > activeR()（视野 + 余量），而花瓣射程远小于它，不可能接触 ——
  // 跳过它们等于省掉全图 4500+ 只 × 花瓣数 × 25Hz 的轮廓判定。
  const awake = this._awake || this.ents;
  // 尾针是"可被花瓣伤害的实体"，和生物一样走【同一套结算链路】：
  //   · 碰撞判定用实体自己的 shape（Hornet=11_missile / Wasp=56_missile 独有三角形）
  //   · 伤害 = 花瓣 dmg - 目标 armor（this._dmg）
  //   · 扣血 / 红闪 / 飘字 / 退场 全部交给 MobFX.hurtStinger + EntityFX
  // 发射前（st.missile）和发射后（st.projectiles）都算 —— 它们是同一个实体。
  const _stingerCrbFor = (s) => {
    if (typeof CRB === 'undefined') return null;
    // 按种类各取各的：Wasp=56_missile / Hornet=11_missile；缺失就返回 null 走圆形兜底，
    // 绝不跨种类回落成另一种尾针的碰撞箱。
    return CRB.get((s && s.kind === 'wasp') ? '56_missile' : '11_missile');
  };
  for (const m of awake) {
    if (m.dead) continue;
    // 【阵营总闸】与这名玩家同阵营的实体，不参与本轮的任何一个结算分支：
    // 花瓣、花朵本体、尾针、召唤物互殴全部跳过。玩家阵营的召唤物就是靠这一条
    // 天然避开玩家与自己的花瓣的 —— 不再在各个分支里单点特判（以前有 3 处）。
    if (sameFaction(m, p)) continue;
    const st = m.hornet;
    const stingers = [];
    if (st && st.missile) stingers.push(st.missile);
    if (st && st.projectiles) for (const pr of st.projectiles) stingers.push(pr);
    for (const stinger of stingers) {
      if (!stinger || stinger.dead || stinger.exiting) continue;
      const radius = stinger.radius || 8;
      const sc = stinger.shape || _stingerCrbFor(stinger);
      // CRB 的归一化坐标是【素材坐标系】（未旋转）：判定必须套用与贴图相同的旋转，
      // 否则 F3 画的（旋转后）与实际判定（未旋转）不是一个形状。
      const sTip = (typeof MobFX !== 'undefined' && MobFX.missileTipAngle)
        ? MobFX.missileTipAngle(stinger.kind || 'hornet') : MISSILE_TIP_ANGLE;
      const sRot = (stinger.facing || 0) - sTip;
      const sC = Math.cos(sRot), sS = Math.sin(sRot);
      const sPts = (sc && sc.pts) ? sc.pts.map(([vx, vy]) => [
        vx * sC - vy * sS, vx * sS + vy * sC,
      ]) : null;
      for (const b of p.petals) {
        if (b.dead || b.fxNoCombat) continue;
        // 【统一实体接口】没有血量的花瓣（Basil / Glass / Shovel）不参与任何实体结算
        if (!PetalFX.canBeHit(b)) continue;
        const dx = b.x - stinger.x, dy = b.y - stinger.y;
        // 花瓣侧同样用实体自己的接触半径（Wax 大块不再被尾针穿过）
        const bR = this._petalContactR(b);
        const rr = bR + radius;
        if (dx * dx + dy * dy > rr * rr * 4) continue;      // 粗判
        if (sPts && typeof polyVsCircle === 'function') {
          const h = polyVsCircle(sPts, stinger.x, stinger.y,
            stinger.collSize || radius, b.x, b.y, bR);
          if (!h) continue;
        } else if (dx * dx + dy * dy > rr * rr) continue;
        const stats = ((typeof petalBodyStats === 'function') ? petalBodyStats(b) : petalStatsFor(b.card.type, b.card.rarity));
        // 【血量必须在这里初始化】：与"花瓣 vs 生物"段同一口径。
        // 少了这一行，b.hp 为 undefined -> b.hp -= dmg 变成 NaN -> 永远 > 0
        // -> 花瓣既不显示掉血也不会碎（Peas 脱轨后"掉完血还继续飞"就是这个）。
        if (b.hp == null) { b.hp = b.maxHp = (stats.hp || 30); }
        // 【双向结算】与"花瓣 vs 生物"完全同一个公式：伤害方 dmg − 受击方 armor，
        // 钳到 0、全额扣、不做削峰；两侧永远成对出现。
        const sTypes = (typeof petalTypesAt === 'function') ? petalTypesAt(stats, b.card && b.card.rarity) : (stats.types || {});
        const attack = PetalFX.damageOf(b, m, p, stats.dmg);
        const toStinger = this._dmg(attack, stinger.armor || 0, sTypes.dmg, stinger.hpType || 'normal');
        const toPetal = this._dmg(stinger.dmg || 0, b.armor, stinger.dmgType, sTypes.hp);
        if (toPetal > 0) { b.hp -= toPetal; EntityFX.hurt(b); }
        if (typeof PetalFX !== 'undefined' && PetalFX.onPetalHurt) PetalFX.onPetalHurt(b);
        if (toStinger > 0) {
          const dealt = MobFX.hurtStinger(m, stinger, toStinger);
          if (dealt > 0) {
            this._events.push({ kind: 'dmg', x: stinger.x, y: stinger.y, r: radius,
              text: String(Math.round(dealt)),
              color: (sTypes.dmg === 'lightning') ? ((typeof combatTypeColor === 'function') ? combatTypeColor('lightning') : '#36ffe7') : DAMAGE_TEXT_COLOR });
          }
        }
        // 攻击磨损：与撞生物同一口径（按最大耐久的固定比例，每 tick 一次）
        b.hp -= b.maxHp * PETAL_ATTACK_DUR * petalWearK(b);
        if (b.hp <= 0) { this._destroyPetal(b, p); continue; }
      }
      // 尾针 → 玩家：与生物撞玩家同一套（this._dmg 减护甲、p.hurt 带无敌、
      // 统一击退份额、统一退场）。飞行中才接触伤害。
      const pdx = p.x - stinger.x, pdy = p.y - stinger.y;
      // 遁地：玩家没有碰撞箱，尾针直接穿过去
      const hitPlayer = p.burrowT <= 0
        && pdx * pdx + pdy * pdy <= (radius + p.r) * (radius + p.r);
      if (stinger.flight && hitPlayer) {
        let damage = this._dmg(stinger.dmg, effectiveArmor(p), stinger.dmgType, 'normal');
        this._saltReflect(p, damage, m, stinger.dmgType);
        damage = this._psionicApply(p, damage, m);
        if (damage > 0) {
          const hurt = p.hurt(damage, m, stinger.dmgType);
          if (hurt) {
            const d = Math.hypot(pdx, pdy) || 1;
            const total = FLOWER_KNOCKBACK * p.r * 2 * (p.knockbackMul || 1);
            const share = (KNOCKBACK_SHARE[m.rarity] || KNOCKBACK_SHARE.common)[0];
            applyKnockback(p, pdx / d, pdy / d, total * share);
            this._event(p.sess, { kind: 'hurt', ux: pdx / d, uy: pdy / d, total: total * share, shake: true });
          }
          stinger.exiting = true;
          stinger.dead = true;
          EntityFX.despawn(stinger);
        }
      }
    }
    // —— 花瓣 vs 昆虫（严格按 SVG 轮廓多边形判定，不再用外接圆）——
    // 同阵营（召唤物）在上面那道总闸里已经 continue 掉了，这里只处理敌对生物。
    for (const b of p.petals) {
      if (b.dead || b.fxNoCombat) continue;
      // Peas 喷射中的实体【照常参与伤害结算】：它此刻只是 stationary + 有自己的速度，
      // 仍是一个正常实体，血量/命中/伤害全部走下面这条通用链路。
      // 2s 后的移除由 Player._syncPetals 负责（服务端副本同样跑那套，因此两侧一致）。
      const hit = entityHitMob(m, b);          // Wax 用自己的六边形，其余用圆
      if (!hit) continue;
      const st = ((typeof petalBodyStats === 'function') ? petalBodyStats(b) : petalStatsFor(b.card.type, b.card.rarity));
      const pt = b.card.type || {};
      // 没有血量的花瓣（Glass）：不初始化 hp，也不挨打/磨损（它本来就打不碎）
      if (!pt.noHealth && b.hp == null) { b.hp = b.maxHp = (st.hp || 30); }
      //（Leaf 的持续回血不在这里 —— 见下方独立循环，它不该依赖"是否命中生物"）
      // ---- 花瓣 vs 生物（nx/ny = 接触法线，由生物表面指向花瓣）----
      // 这里只算公共量（质量 / 反质量份额 / 接近速度），传能规则由 PetalFX.onHit 决定。
      // 实体分离由 petalMobPush（生物一侧 side='mob'）+ 同一个函数的 side='petal'
      //（在 Player._separatePetalFromMobs 里调）共同完成 —— 一份实现，两侧各推一次。
      // 【所有花瓣一视同仁】：不再有"有的花瓣穿过生物、有的会被挡住"的分叉，
      // 那套 solid 分派正是"花瓣和生物根本不结算碰撞"的来源。
      const nx = hit.nx, ny = hit.ny;
      const approach = Math.max(0, -((b.vx || 0) * nx + (b.vy || 0) * ny));
      // 相对法向速度：生物自己撞上来也算一次接触（花瓣停在原地被撞同样要传动能）。
      // 只用花瓣自身速度的话，"站着不动让怪撞"永远传不出力，两种花瓣都不弹。
      const relN = Math.abs(((b.vx || 0) - (m.vx || 0)) * nx + ((b.vy || 0) - (m.vy || 0)) * ny);
      // 撞击质量 = Legendary 档常量：花瓣自身的稀有度/血量/等级/速度不参与击退强度
      //（旧口径按 b.maxHp 算，导致"好花瓣撞得更狠"，已按用户口径统一）。
      const jmass = PETAL_KB_MASS_LEGENDARY;
      const jshare = (KNOCKBACK_SHARE[m.rarity] || KNOCKBACK_SHARE.common)[1];
      // wP = 花瓣在【击退引擎】里的重量（不是实体分离用的 weight）：
      //   同稀有度生物重量 × 递减份额（common ×0.5 → eternal ×0.05，见 sim/constants.js）。
      // 花瓣比同等级生物轻得多，动量传递就小得多 —— 这是"花瓣击退别太猛"的唯一调参入口。
      const wP = petalWeight(b), wM = m.weight || 1;
      const invP = 1 / wP, invM = 1 / wM, invSum = (invP + invM) || 1;
      const shareP = invP / invSum, shareM = invM / invSum;   // 各自的"可动份额"（反质量分配）
      // 质量悬殊系数：等重（=同等级实体之间）恒为 1，悬殊时按重量比开方缩放。
      // 【仅】作用于生物击退，钳在 [KB_DISPARITY_MIN, KB_DISPARITY_MAX]；
      // 实体之间的推动 / 位移分离不走这里，按反质量自然分配，【不设上限】。
      const kbBoost = clamp(Math.sqrt(wP / wM), KB_DISPARITY_MIN, KB_DISPARITY_MAX);
      // ---- ① 物理分离（"生物一侧"）：生物被推出花瓣轮廓 ----
      // 实现在 js/sim/physics.js 的 petalMobPush —— 花瓣一侧（Player._separatePetalFromMobs）
      // 调的是同一个函数、同一个口径闸门（Glass / 不可破坏花瓣穿过、Wax 由 sysPush 处理）。
      // 这里只动生物（生物只有服务端能动），花瓣一侧在 Player 里动，两边加起来才是完整碰撞。
      // 【除了 Glass 与不可破坏花瓣，所有花瓣都和生物有直接物理碰撞】（用户口径）。
      petalMobPush(b, m, 'mob', hit);
      // ---- ② 接触传能（撞上去那一下的击退 / 揉搓），所有花瓣同一套 ----
      // 不传递击退的花瓣（Glass）：跳过传能
      if (!pt.noKnockback) {
        PetalFX.onHit(b, p, {
          dt: TICK_DT, mob: m, hit, approach, relN, jmass, jshare,
          wP, wM, shareP, shareM, kbBoost
        });
      }
      // ---- ③ 伤害：每 tick 结算一次，一次就是完整面板值 ----
      // 两侧永远成对出现，只有"这一侧没有攻击力"（数值为 0）才是 0，不存在单向掉血。
      // 双向走【同一个公式】：伤害方 dmg - 受击方 armor，钳到 0，全额扣，不做任何削峰。
      // 所以"伤害 ≥ 耐久"就是当 tick 直接碎（common 瓢虫 10 vs common basic 10、
      // rare 瓢虫 90 vs 任何低稀有度花瓣，都是一下没），不会出现"贴着磨一会才碎"。
      // Interval 冷却（Glass）：官方口径 = 【对每一只生物】1 秒打一次（不是"这片花瓣整体
      // 1 秒一次"）。拿花瓣当唯一计时器的话，打蚁穴里一堆蚂蚁时 1 秒只能打掉 1 只 ——
      // 所以这里按【生物】各记一份到期 tick 号：碰到哪只、哪只没在冷却就立刻结算，
      // 一片玻璃扫过一堆蚂蚁就是一串伤害（"哗啦啦打一堆"）。
      const interval = st.interval || 0;
      const ivKey = (m.netId != null) ? m.netId : m;   // 有 netId 用 netId，没有就拿对象本身当键
      if (interval > 0 && b.ivExp) {
        const exp = b.ivExp.get(ivKey) || 0;
        if (exp > tickNo) { if (m.dead) break; continue; }
      }
      const ignoreThisMob = !!(b.ignoreMob && b.ignoreMob === m);   // Broccoli 子弹不伤击杀它的生物
      const attack = ignoreThisMob ? 0 : PetalFX.damageOf(b, m, p, st.dmg);
      const stTypes = (typeof petalTypesAt === 'function') ? petalTypesAt(st, b.card && b.card.rarity) : (st.types || {});
      let toMob = ignoreThisMob ? 0 : this._dmg(attack, effectiveArmor(m), stTypes.dmg, m.hpType);
      // Claw：额外伤害部分无视护甲（基础伤害照常减护甲；额外伤害完整生效、不吃类型倍率）
      if (!ignoreThisMob && st.extraDamage > 0 && m.maxHp > 0) {
        const hr = (m.hp != null ? m.hp : m.maxHp) / m.maxHp;
        if (hr >= 0.8) {
          const baseOnly = Math.max(attack - st.extraDamage, 0);
          const mul = (typeof combatTypeMul === 'function') ? combatTypeMul(stTypes.dmg, m.hpType) : 1;
          const phys = (typeof combatTypeIsPhysical === 'function') ? combatTypeIsPhysical(stTypes.dmg) : true;
          const armor = phys ? effectiveArmor(m) : 0;
          toMob = Math.max(baseOnly * mul - armor, 0) + st.extraDamage;
        }
      }
      // Bubble 生物：免疫毒/电（非物理伤害一律不吃）
      if (m.type && m.type.immuneNonPhysical && typeof combatTypeIsPhysical === 'function'
        && !combatTypeIsPhysical(stTypes.dmg)) toMob = 0;
      // Lightning 花瓣：接触生物时触发连锁闪电，并销毁自身
      const chainCfg = (typeof PetalFX !== 'undefined' && PetalFX.trait) ? PetalFX.trait(pt, 'chain') : null;
      if (!ignoreThisMob && chainCfg && (st.lightning > 0)) {
        this._chainLightning(m, p, st.lightning, st.bounces, chainCfg.radius || 350);
        this._destroyPetal(b, p);
        if (m.dead) break;
        continue;
      }
      // 【统一实体接口】能不能挨打只问 PetalFX.canBeHit（noHealth = 不参与实体结算）
      const canBeHit = PetalFX.canBeHit(b);
      if (canBeHit) {
        const toPetal = this._dmg(m.dmg, b.armor, m.dmgType, stTypes.hp);
        if (toPetal > 0) {
          b.hp -= toPetal; EntityFX.hurt(b);
          b.lastHitMob = m;                       // 记录击杀者（Broccoli 爆炸后不伤它）
          if (typeof PetalFX !== 'undefined' && PetalFX.onPetalHurt) PetalFX.onPetalHurt(b);
        }
      }
      let dealtToMob = 0;
      if (toMob > 0) {
        const beforeHp = m.hp;
        this._hitMob(m, toMob, p, false, stTypes.dmg);
        dealtToMob = Math.max(0, beforeHp - m.hp);
      }
      // Fang：按实际造成的伤害回血（走 _healBy：含增疗/减疗/过量转盾）
      if (dealtToMob > 0 && st.damageHealed > 0 && typeof p._healBy === 'function') {
        p._healBy(dealtToMob * st.damageHealed);
      }
      // Bur：命中施加护甲削弱（同源 'bur' 只刷新不叠加，持续 3s）
      if (!ignoreThisMob && !m.dead && st.armorDebuff < 0 && typeof StatusFX !== 'undefined') {
        StatusFX.add(m, 'armor_down', {
          durTicks: Math.max(1, Math.round((st.duration || 3) * TICK_HZ)),
          value: st.armorDebuff, src: 'bur'
        });
      }
      // Iris / Grapes：命中施加中毒（不叠加，重复命中取较高值并重置时长）
      if (!ignoreThisMob && !m.dead && st.poison > 0 && st.poisonRate > 0 && typeof this._applyMobPoison === 'function') {
        this._applyMobPoison(m, st.poison, st.poison / st.poisonRate, p);
      }
      // 减疗（Dandelion）：命中叠一层 —— 加号叠加（+20%/+40%…）、上限由数据表声明。
      // 【一次攻击 ≠ 一 tick】：接触伤害是每 tick 结算的，直接每 tick 叠会在一瞬间顶满 100%，
      // 所以按数据表声明的 cooldown（秒）做实体级节流 —— 每秒最多叠一层（与 reload 同量级）。
      // 只把状态挂在【被命中者】身上；扣减统一走 StatusFX.healMul，
      // 所以 Leaf / Rose 以及以后任何回血来源都自动受影响。
      const hd = pt.healDown;
      if (hd) {
        b.hdCd = Math.max(0, (b.hdCd || 0) - TICK_DT);
        if (toMob > 0 && b.hdCd <= 0) {
          b.hdCd = (hd.cooldown != null) ? hd.cooldown : 1.0;
          if (typeof StatusFX !== 'undefined') {
            StatusFX.add(m, 'heal_down', { durTicks: hd.durTicks || 750, value: hd.amount || 0.2 });
          }
        }
      }
      if (interval > 0) {
        // 只给【这一只生物】上冷却：别的生物不受影响
        if (!b.ivExp) b.ivExp = new Map();
        b.ivExp.set(ivKey, tickNo + Math.max(1, Math.round(interval * TICK_HZ)));
        // 陈旧的到期记录顺手清掉（不然跟着花瓣活一辈子）
        if (b.ivExp.size > 64) {
          for (const [k, v] of b.ivExp) if (v <= tickNo) b.ivExp.delete(k);
        }
      }
      if (canBeHit) {
        // 攻击磨损：按最大耐久比例、每 tick 磨损（PETAL_ATTACK_DUR 本来就是按 25Hz 定的）
        // wearK：体积型花瓣（月石）一次压住很多只生物，需要按数据缩小自磨损。
        b.hp -= b.maxHp * PETAL_ATTACK_DUR * petalWearK(b);
        if (b.hp <= 0) this._destroyPetal(b, p);
      }
      if (m.dead) break;
    }
    if (m.dead || p.dead) continue;
    // —— 花朵本体 vs 昆虫（体伤）——
    // 遁地：玩家在地下，既没有碰撞箱也不该输出体伤 —— 整段跳过。
    if (p.burrowT > 0) continue;
    // 同样用 SVG 轮廓多边形判定；+0.5 余量保证"贴着"也能结算体伤。
    // 花朵本体作为实体：把体伤视为本体的 Damage(bodyDmg)、血量视为本体 Health(hp)，与怪一视同仁双向结算。
    const phit = mobHitTest(m, p.x, p.y, p.r + 0.5);
    if (phit) {
      // 体伤（出手）：与花瓣同口径 —— 每 tick 结算一次完整面板值。
      const toMob = this._dmg(p.bodyDmg, effectiveArmor(m), 'normal', m.hpType);
      // 体伤（挨打）：同样给面板值；真正的节流在花朵自己身上
      //（Player.hurt → hurtInvuln 受伤无敌帧），全项目唯一带无敌帧的实体。
      let toFlower = this._dmg(m.dmg, effectiveArmor(p), m.dmgType, 'normal');
      this._saltReflect(p, toFlower, m, m.dmgType);
      toFlower = this._psionicApply(p, toFlower, m);
      if (toMob > 0) this._hitMob(m, toMob, p, false, 'normal');
      // Body Toxicity 天赋：碰撞时额外造成 0.6×体伤的毒，持续 1 秒（wiki 口径）
      if (!m.dead && p.talentBodyToxicity > 0) {
        this._applyMobPoison(m, p.bodyDmg * p.talentBodyToxicity, 1, p);
      }
      if (toFlower > 0) {
        const hurt = p.hurt(toFlower, m, m.dmgType);
        // 中毒（蜘蛛等）：命中花朵就把该稀有度的中毒总量施加给玩家。
        // 总量 / 每秒速率 = 本次中毒的持续时长；扣血由 Player._tickPoison 每帧均摊。
        // 只在【真的造成了伤害】时施加（被无敌帧挡掉的那一下不应挂毒）。
        const poison = (m.poison > 0 && m.poisonRate > 0)
          ? { durTicks: Math.round((m.poison / m.poisonRate) * TICK_HZ), rate: m.poisonRate, src: m.netId } : null;
        if (hurt && !p.dead && poison && typeof StatusFX !== 'undefined') {
          // 服务端权威副本先挂上（生物/血量就在这里算）。
          // src = 蜘蛛的实体 id：同源毒只刷新时长，不同蜘蛛各占一层、dps 相加。
          StatusFX.add(p, 'poison', { durTicks: poison.durTicks, value: poison.rate, src: poison.src });
        }
        // 本体接触减疗（Dandelion）：数据在 type.puffSalvo.healDown 上，不判断物种。
        const bodyHd = (m.type && m.type.puffSalvo && m.type.puffSalvo.healDown) || null;
        if (hurt && !p.dead && bodyHd && typeof StatusFX !== 'undefined') {
          StatusFX.add(p, 'heal_down', { durTicks: bodyHd.durTicks || 750, value: bodyHd.amount || 0.2 });
        }
        if (hurt && !p.dead) {
          const ux = phit.nx, uy = phit.ny;
          // 击退总位移 = FLOWER_KNOCKBACK × 主角直径，按稀有度份额在双方之间分配。
          const total = FLOWER_KNOCKBACK * p.r * 2;
          const sh = KNOCKBACK_SHARE[m.rarity] || KNOCKBACK_SHARE.common;
          const playerKb = total * sh[0] * (p.knockbackMul || 1);
          if (!m.dead) applyKnockback(m, -ux, -uy, total * sh[1]);
          applyKnockback(p, ux, uy, playerKb);
          // poison 一并带给客户端：状态效果不进快照，客户端靠这条事件给自己挂毒
          //（否则只有服务端那份玩家会掉血、会变紫，本地看到的永远是正常脸）。
          this._event(p.sess, {
            kind: 'hurt', ux, uy, total: playerKb, shake: true, poison,
            healDown: bodyHd ? { amount: bodyHd.amount || 0.2, durTicks: bodyHd.durTicks || 750 } : null
          });
          // Firefly：身体接触花朵时放电（链式闪电）
          if (m.type && m.type.contactLightning && (m.lightning || 0) > 0 && typeof this._fireflyDischarge === 'function') {
            this._fireflyDischarge(m, p);
          }
          // Battery：受到生物体伤时放电（消耗一次充能）
          if (typeof this._batteryTrigger === 'function') this._batteryTrigger(p);
        }
      }
    }
  }
  // —— Honey 的仇恨吸引 ——
  // 蜜不造成伤害（st.dmg = 0，上面的花瓣循环里自然不结算），只负责"挨打"；
  // 这里把它写进周围生物的仇恨表，让它们转火来啃蜜而不是玩家。
  // 限制条件：只在 HONEY_PULL_R 内、且稀有度不超过该蜜的 Max Mob Rarity。
  const TICK = SNAP_DT;
  // 先挑出静止在地上、可能吸引仇恨的花瓣；通常一朵都没有，整段可直接跳过。
  const attr = this._attr || (this._attr = []);
  attr.length = 0;
  for (const b of p.petals) {
    if (b.dead || !b.stationary || !b.card) continue;
    attr.push(b);
  }
  if (attr.length) for (const m of this.ents) {
    if (m.dead || m.honeyImmune || m.sleeping) continue;
    let hit = null;                       // 本 tick 范围内能吸引它的一坨蜜
    for (const b of attr) {
      // 能否吸引：能力字段（attractMobs / maxMobRarity）+ 范围，统一由 PetalFX 判定。
      // 该稀有度【没登记上限】（如 common 蜜）-> 什么都吸引不了，而不是"什么都不限"。
      if (!PetalFX.canAttract(b, p, m)) continue;
      // 仇恨值取"远高于任何伤害"，且 topThreat() 里蜜强制首位 —— 双重保证优先啃蜜
      if (!m.threat.some((t) => t.ent === b)) m.threat.push({ ent: b, dmg: 1e9 });
      if (!hit) hit = b;
    }
    if (!hit) continue;
    // 被蜜影响累计满 40s -> 永久免疫所有蜜（之后无论再放多少蜜都不理）
    m.honeyT = (m.honeyT || 0) + TICK;
    if (m.honeyT >= HONEY_IMMUNE_T) {
      m.honeyImmune = true;
      m.threat = m.threat.filter((t) => !(t.ent && t.ent.honey));
    }
  }

  // —— Bulb 的仇恨吸引 ——
  // 范围内可感应（中立/敌对，以及 Moth 这类被灯泡挑衅的被动生物）被吸引去追玩家；
  // 被动/障碍/无生命不吸引。不叠加（取最大半径）；离开范围或花瓣失效/被毁时移除标记。
  for (const sess of this.sessions.values()) {
    const q = sess.player;
    if (!q || q.dead || sess.detachedAt || !q.petals) continue;
    let R = 0;
    for (const b of q.petals) {
      if (!b || b.dead || b.exiting || !b.card || !b.card.type || !b.card.type.bulb) continue;
      const st = petalStatsFor(b.card.type, b.card.rarity);
      if (!st || !(st.radius > 0)) continue;
      // 注意：本函数内局部 const TICK_DT = SNAP_DT（0.08），不是全局 1/TICK_HZ；
      // activationTicks 是 25Hz tick 数，必须除以 TICK_HZ 换算成秒。
      const act = ((st.activationTicks != null ? st.activationTicks : 13) / TICK_HZ);
      if ((b.age || 0) < act) continue;
      if (st.radius > R) R = st.radius;
    }
    const R2 = R * R;
    for (const m of this.ents) {
      if (!m || m.dead || !m.threat) continue;
      const hasBulb = m.threat.length > 0 && m.threat.some((t) => t && t.ent === q && t.bulb);
      if (!(R > 0) && !hasBulb) continue;
      let pull = false;
      if (R > 0 && !m.sleeping && !m.obstacle && !m.invincible) {
        const passive = (m.hostility || '') === 'passive';
        if (!passive || (m.type && m.type.bulbProvoked)) {
          const dx = m.x - q.x, dy = m.y - q.y;
          if (dx * dx + dy * dy <= R2) pull = true;
        }
      }
      if (pull) {
        if (!hasBulb) m.threat.push({ ent: q, dmg: 1e8, bulb: true });
      } else if (hasBulb) {
        m.threat = m.threat.filter((t) => !(t && t.ent === q && t.bulb));
      }
    }
  }

  // 伤害飘字聚合窗口结算：只遍历"这一窗内有未结算伤害"的那几只（_hitMob 里挂进来），
  // 不再每 tick 扫全图 4000+ 只。
  const dl = this._dmgList;
  if (dl && dl.length) {
    let w = 0;
    for (let i = 0; i < dl.length; i++) {
      const m = dl[i];
      if (!(m.dmgTextT > 0)) continue;          // 已结算 / 已击杀刷新过
      m.dmgTextT -= SNAP_DT;
      if (m.dmgTextT <= 0) this._flushDmg(m);
      else dl[w++] = m;
    }
    dl.length = w;
  }
},
};

if (typeof LocalServer !== 'undefined') Object.assign(LocalServer.prototype, CombatSystem);
