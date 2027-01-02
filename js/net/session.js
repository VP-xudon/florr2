// session.js — 会话 / 事件投递 / 复活与传送（LocalServer 的 mixin）
//
// 会话创建与掉线保留、事件队列与广播扇出、复活点结算、/tp 校验、输入上行、装备同步。
// 挂到 LocalServer.prototype 上，方法体里的 this 仍然是服务器实例（逐行等价搬迁）。

const SessionSystem = {
// 单机会话 = 主会话；多会话（Node 服务端）通过 sessId 指定。
_primary() { return this.sessions.values().next().value || null; },

session(sessId) {
  if (sessId != null) return this.sessions.get(sessId) || null;
  return this._primary();
},

_playerOf(sessId) {
  const s = this.session(sessId);
  return s ? s.player : null;
},

// 新建一个会话（玩家权威副本）。playerTemplate 可为空 -> 用初始装备与服务端默认血量。
addSession(id, playerTemplate) {
  if (id == null) id = ++this._sessSeq;
  if (this.sessions.has(id)) return this.sessions.get(id);
  const tpl = playerTemplate || null;
  const sess = {
    id,
    name: (tpl && tpl.name) || ('Guest #' + (1000 + Math.floor(Math.random() * 9000))),
    player: null,
    input: { dx: 0, dy: 0, mode: 'normal' },
    viewR: MOB_ACTIVE_R,
    inventory: Object.create(null),
    // "刚取走、还没落进装备槽"的卡：take 时 +1，装备上行消耗它，return 时 -1。
    // 装备归属校验读这张表 —— 没有它，改过的客户端可以直接上行 {key:'basic',rarity:'eternal'}。
    taken: Object.create(null),
    pendingCraft: null,
    pendingResult: null,
    // 天赋：{ key: level }。空对象 = 一个都没买。
    // 不在这里给默认等级，靠 applyAccount 从存档灌；没账户的匿名会话就一直是空的。
    talents: Object.create(null),
    // 天赋 loadouts（官方 1-5 按钮）：5 个槽，null = 还没用过；talentLoadout = 当前槽。
    // 切换时自动把当前等级写回旧槽、把目标槽灌进 sess.talents（服务端权威）。
    talentLoadouts: [null, null, null, null, null],
    talentLoadout: 0,
    slotSig: '',
    // 槽位权威版本号：管理端改槽位 / 库被外部改写时由 _slotAuthEvent 递增，
    // 客户端把拿到的号原样回传（loadout 上行里的 slotEpoch），低于它的上行一律不采信 ——
    // 否则"改完之后客户端那条在途的旧 loadout"会把管理员的修改整份覆盖回去。
    slotEpoch: 0,
    events: [],
    // 跨地图复活点登记：地图名 -> { idx, lv }（在该图已获得的最高价重生区）。
    // 起手只有默认重生点 spring lv0；进入新地图获得该图 lv0，离开时该图清零（见复活点一节）。
    respawns: { [RESPAWN_DEFAULT_MAP]: { idx: 0, lv: 0 } },
    cpAcc: 0,
    // 新手教程进度：{ step, done }。新会话默认从头开始；applyAccount 会按账户存档覆盖
    // （老账户视为已完成）。教程未完成时：掉落强制 Common、合成必定成功、死亡留在训练场。
    tutorial: { step: 'start', done: false },
  };
  // 权威玩家副本：复用 Player 类（移动 + 花瓣 + 装填全都在），
  // 这样战斗判定用的是与服务端完全一致的物理，不需要另写一套。
  const p = new Player();
  p.sess = sess;
  p._srv = this;                 // 让 Player 侧的特效（Shell 友方护盾等）能访问同图其他玩家
  sess.player = p;
  p.slots = (tpl && tpl.slots) ? tpl.slots : this._starterSlots();
  p.name = sess.name;
  // 血量上限由服务端按【等级基础血量 × Health 天赋 + Soil】统一计算；客户端模板里的
  // maxHp 可能带着旧天赋/旧版本算出来的放大值，直接拿来当 baseMaxHp 会在恢复天赋时再乘一遍。
  // 模板只保留出生坐标/名字/初始槽位，血量一律从基础值起算（新会话 Lv1 = 200）。
  const baseHp = (typeof flowerBaseHpForLevel === 'function')
    ? flowerBaseHpForLevel(p.level)
    : ((typeof FLOWER_BASE_HP === 'number') ? FLOWER_BASE_HP : 200);
  p.maxHp = baseHp;
  p.hp = baseHp;
  p.baseMaxHp = baseHp;
  p.recompute();
  // 出生状态统一走 Player.resetForSpawn：出生无敌 + 花瓣实体/世代号/装填 与客户端同源。
  // 少了出生无敌时，服务端副本从第 0 帧起就能被打 -> 客户端被快照置为 dead -> 一碰就死。
  const spawn = (tpl && Number.isFinite(tpl.x) && Number.isFinite(tpl.y))
    ? { x: tpl.x, y: tpl.y }
    : ((this.map && this.map.spawnCheckpointPoint)
      ? this.map.spawnCheckpointPoint(p.r || 22) : { x: 0, y: 0 });
  p.resetForSpawn(spawn);
  p.webSink = this.fields;        // 玩家生成的网（Web 花瓣）统一进 server.fields（场级实体单源）
  // 调试模式给一张"取之不尽"的库存（用大数代替 Infinity，保证可 JSON 序列化）。
  const sk = (typeof STARTER_INV_KEY !== 'undefined') ? STARTER_INV_KEY : null;
  if (sk && !(sk in sess.inventory)) sess.inventory[sk] = 1;
  this.sessions.set(id, sess);
  this._grantRespawn(sess);       // 入服所在地图获得 lv0 重生点（默认重生点 spring 已在会话里）
  this.players.push(p);
  if (!this.player) this.player = p;
  this.spawnT = 0;
  this._autoInit();
  // 【新会话立刻标脏落库】：起手装备只存在于内存里，而客户端入服后第一件事就是
  // /api/profile（读的是库）。库里还是空的 -> 客户端被一份"空 slots"覆盖 -> 起手花瓣消失。
  // 标脏会在本 tick 末尾写穿，所以第一次 profile 一定读得到真实装备。
  this.markDirty(id);
  return sess;
},

// 掉线保留（grace）：WS 断开时【先不销毁】会话，玩家留在世界里等着重连。
// 客户端带着旧 id 回来（join.resume）就能原地接上 —— 这才谈得上
// "掉线没太久、服务端玩家还在线 -> 立刻继续游戏"。超过 DETACH_GRACE 才真删。
detachSession(id) {
  const sess = this.session(id);
  if (!sess) return false;
  sess.detachedAt = this.t;
  return true;
},

// 重连接上：清掉掉线标记，返回同一个会话（玩家实体、背包、待合成全都在）
reattachSession(id) {
  const sess = this.session(id);
  if (!sess || !sess.detachedAt) return null;
  sess.detachedAt = 0;
  return sess;
},

// 清掉超时未归的掉线会话（每 1s 扫一次，代价可忽略）
purgeDetached() {
  const GRACE = (typeof DETACH_GRACE_TICKS === 'number') ? (DETACH_GRACE_TICKS * TICK_DT) : 30;
  if (this._purgeT != null && this.t - this._purgeT < 1) return;
  this._purgeT = this.t;
  for (const [id, sess] of this.sessions) {
    if (!sess.detachedAt) continue;
    if (this.t - sess.detachedAt < GRACE) continue;
    this.removeSession(id);
  }
},

removeSession(id) {
  const sess = this.sessions.get(id);
  if (!sess) return;
  this.sessions.delete(id);
  // 多地图：会话索引在 WorldSet 上，世界这边删掉时必须同步（否则它永远查得到人）
  if (this.bus && this.bus.sessions.get(id) === sess) this.bus.sessions.delete(id);
  const p = sess.player;
  if (p) {
    p.dead = true;
    EntityFX.despawn(p);
    const i = this.players.indexOf(p);
    if (i >= 0) this.players.splice(i, 1);
    if (this.player === p) this.player = this.players[0] || null;
    if (p.petals) for (const b of p.petals) { b.dead = true; EntityFX.despawn(b); }
  }
},

// 服务端初始装备：与客户端 _resetPlayer 完全同源（槽里 4 Basic + 1 Rose，第 5 张 Basic 在背包）。
// 【数量只有这一处口径】：两边都读 STARTER_BASIC_N，改数量不用改两处。
_starterSlots() {
  const slots = emptySlots();
  const basic = (typeof STARTER_BASIC_KEY !== 'undefined')
    ? PETAL_TYPES.find((t) => t.key === STARTER_BASIC_KEY) : null;
  const rose = (typeof STARTER_ROSE_KEY !== 'undefined')
    ? PETAL_TYPES.find((t) => t.key === STARTER_ROSE_KEY) : null;
  const want = (typeof STARTER_BASIC_N === 'number') ? STARTER_BASIC_N : 4;
  const nBasic = Math.min(want, slots.length);
  for (let i = 0; i < nBasic; i++) if (basic) slots[i] = { type: basic, rarity: 'common', lunge: 0 };
  if (rose && nBasic < slots.length) slots[nBasic] = { type: rose, rarity: 'common', lunge: 0 };
  return slots;
},

// 网络上行里的卡面只带 key/rarity，权威副本按 PETAL_TYPES 还原成完整类型对象。
_cardFromWire(c) {
  if (!c) return null;
  if (c.type) return c;
  const type = PETAL_TYPES.find((t) => t.key === c.key) || null;
  return type ? { type, rarity: c.rarity, lunge: 0 } : null;
},

// 绑定地图与玩家副本；本地单机在 init 后调用一次。
// 调用方必须先把 ?hp=N 等调试参数应用到 playerTemplate：
// 客户端每帧会用快照的 hp 覆盖自己，服务端副本的初始血量必须与之一致。
attach(map, playerTemplate) {
  this.map = map;
  // 本地单机（LocalNet）在 attach 时传入玩家模板 -> 立即建 0 号会话。
  // 真服务端（node server.js）传 null：会话只由 WebSocket 的 join 创建，
  // 否则会凭空多出一个没人控制的影子玩家（快照里还会被当成“其它玩家”画出来）。
  if (playerTemplate && !this.sessions.size) this.addSession(0, playerTemplate);
  this._autoInit();
},

// 客户端装备发生变化时把最新 slots / subSlots 同步给权威副本（按签名去重，避免每帧 recompute）。
// subSlots 是"临时存储，不参与装备"，但它同样是持久状态（重进游戏要原样在），
// 而且主槽 <-> 副槽互换时只有把两者【合起来】算差额，才不会把同一张卡既退进背包又留在副槽。
// epoch = 客户端手上的槽位权威版本号（joined / slotsAuth 事件里拿到的那个）：
// 低于会话当前版本的这份上行来自"管理员改库之前就在路上的旧镜像"，直接丢弃。
syncLoadout(slots, hold, sessId, subSlots, epoch) {
  const sess = this.session(sessId);
  const p = sess && sess.player;
  if (!p || !Array.isArray(slots)) return;
  const capacity = (typeof slotCount === 'function') ? slotCount(p) : (p.slots || []).length;
  const currentEpoch = Number.isSafeInteger(sess.slotEpoch) && sess.slotEpoch >= 0 ? sess.slotEpoch : 0;
  // epoch 必须与当前权威版本完全相等；缺失、字符串、未来值和旧值都不能作为装备凭证。
  if (!Number.isSafeInteger(epoch) || epoch !== currentEpoch) {
    const ev = this._slotAuthEvent(sess, false);
    if (ev) this._event(sess, ev);
    return;
  }
  const prevSlots = p.slots || [];
  const prevSub = p.subSlots || [];
  if (slots.length !== capacity
    || (Array.isArray(subSlots) && subSlots.length !== capacity)
    || (hold != null && (!Array.isArray(hold) || hold.length !== capacity
      || hold.some((v) => typeof v !== 'boolean')))) {
    this._event(sess, { kind: 'profileChanged' });
    return;
  }
  // 上行卡只接受注册表中的类型与稀有度。不能把畸形/未知卡静默当空槽，否则会意外退卡。
  const decodeCard = (c) => {
    if (c == null) return null;
    if (typeof c !== 'object') return false;
    const key = (c.type && c.type.key) || c.key;
    if (typeof key !== 'string' || !Array.isArray(PETAL_TYPES)) return false;
    const type = PETAL_TYPES.find((t) => t && t.key === key);
    if (!type || !Array.isArray(RARITY_ORDER) || !RARITY_ORDER.includes(c.rarity)) return false;
    const lunge = (c.lunge == null) ? 0 : Number(c.lunge);
    if (!Number.isFinite(lunge)) return false;
    return { type, rarity: c.rarity, lunge: clamp(lunge, 0, 1) };
  };
  const decodeArray = (arr) => {
    const out = [];
    for (const c of arr) {
      const card = decodeCard(c);
      if (card === false) return null;
      out.push(card);
    }
    return out;
  };
  const decoded = decodeArray(slots);
  const subDecoded = Array.isArray(subSlots) ? decodeArray(subSlots) : prevSub;
  if (!decoded || !subDecoded) {
    this._event(sess, { kind: 'profileChanged' });
    return;
  }
  // 换卡动画期间的"装填暂停"是客户端表现层状态，必须上行同步给权威副本。
  if (Array.isArray(hold) && p.reloadHold) p.reloadHold = hold.slice();
  // 【卡对象身份必须保持】：未换卡的实体继续复用原对象，避免整排花瓣重置装填。
  const cards = decoded.map((card, i) => {
    if (!card) return null;
    const prev = prevSlots[i];
    if (prev && prev.type === card.type && prev.rarity === card.rarity) {
      prev.lunge = card.lunge;
      return prev;
    }
    return card;
  });
  // 副槽没有装填状态；老客户端不传 subSlots 时保持原样。
  const subCards = subDecoded;
  if (!Array.isArray(subCards) || subCards.length !== capacity) {
    this._event(sess, { kind: 'profileChanged' });
    return;
  }
  const sigOf = (arr) => arr.map((c) => (c ? c.type.key + c.rarity : '-')).join(',');
  const sig = sigOf(cards) + '|' + sigOf(subCards);
  if (sig === sess.slotSig) return;
  // 主槽 + 副槽合成一个多重集再算差额：换排、换列、主副互换都不产生新增/减少。
  const diff = this._slotDiff(prevSlots.concat(prevSub), cards.concat(subCards));
  // 归属校验：新出现的卡必须来自"刚取走"的库存（take 台账），否则就是改过的客户端
  // 直接上行了一张自己没有的卡（例如把 common 的 Basic 说成 eternal）。
  // 管理员 / 单机（没有账户库）豁免：那里的库存是 ∞，取卡根本不经过真实库存。
  if (!this.isAdminSess(sessId)) {
    for (const [k, d] of diff.add) {
      if (((sess.taken && sess.taken[k]) || 0) < d) {
        // 不采信这份上行：会话保持原装备，并让客户端拉回权威状态（作弊端的画面会被纠正）
        this._event(sess, { kind: 'profileChanged' });
        return;
      }
    }
    for (const [k, d] of diff.add) sess.taken[k] -= d;
  }
  // 卸下的卡由【服务端】退回背包：客户端不能自己发 add —— 那等于凭空造卡。
  let refunded = 0;
  for (const [k, d] of diff.sub) {
    sess.inventory[k] = (sess.inventory[k] || 0) + d;
    refunded += d;
  }
  sess.slotSig = sig;
  p.slots = cards;
  p.subSlots = subCards;
  p.recompute();
  this.markDirty(sessId);      // 装备属于持久状态（重进游戏要原样恢复）
  if (refunded) this._event(sess, { kind: 'invSync', inventory: this._invSnapshot(sess) });
},

// 权威槽位下发（管理端改槽位 / 库被外部改写时走它）：
// 把会话里【服务端刚采信的那份槽位】连同新版本号打成一条事件，客户端收到就整体覆盖
// 本地镜像并重算花瓣 —— 不必等它回拉 profile，也就没有"客户端还拿旧槽位"的空窗。
// 只返回事件对象，投递由调用方负责（本世界用 _event，Node 侧用 sess.events 队列）。
_slotAuthEvent(sess, advance) {
  const p = sess && sess.player;
  if (!p) return null;
  const wire = (arr) => (Array.isArray(arr)
    ? arr.map((c) => ((c && c.type && c.type.key) ? { key: c.type.key, rarity: c.rarity } : null))
    : []);
  if (advance !== false) sess.slotEpoch = (sess.slotEpoch || 0) + 1;
  return {
    kind: 'slotsAuth',
    epoch: sess.slotEpoch || 0,
    slots: wire(p.slots),
    subSlots: wire(p.subSlots),
  };
},

// 把 before/after 当多重集做差：add = 新增的（必须能从 take 台账扣），
// sub = 被卸下的（服务端退回背包）。槽内交换、整排互换、换列都不产生差额。
_slotDiff(before, after) {
  const count = (arr) => {
    const m = new Map();
    for (const c of arr) {
      if (!c || !c.type) continue;
      const k = c.type.key + '|' + c.rarity;
      m.set(k, (m.get(k) || 0) + 1);
    }
    return m;
  };
  const b = count(before || []);
  const a = count(after || []);
  const add = [], sub = [];
  for (const [k, n] of a) { const d = n - (b.get(k) || 0); if (d > 0) add.push([k, d]); }
  for (const [k, n] of b) { const d = n - (a.get(k) || 0); if (d > 0) sub.push([k, d]); }
  return { add, sub };
},

applyInput(input, sessId) {
  const sess = this.session(sessId);
  if (!sess) return;
  const v = (input && typeof input === 'object' && !Array.isArray(input)) ? input : {};
  const validVector = typeof v.dx === 'number' && typeof v.dy === 'number'
    && Number.isFinite(v.dx) && Number.isFinite(v.dy)
    && Math.abs(v.dx) <= 1 && Math.abs(v.dy) <= 1;
  const mode = (v.mode === 'normal' || v.mode === 'reach' || v.mode === 'detect') ? v.mode : 'normal';
  // JSON 的 1e400 会被 JSON.parse 转成 Infinity；二进制 float 也可直接携带 NaN/Infinity。
  // 非法向量安全归零，避免 Math.hypot(Infinity, ...) 后把权威位置速度污染成 NaN。
  sess.input = validVector ? { dx: v.dx, dy: v.dy, mode } : { dx: 0, dy: 0, mode: 'normal' };
  // 视野半径是"客户端知道、服务端不知道"的信息（窗口大小 + 相机缩放 + 相机偏移），
  // 所以由客户端每帧上报。非法值忽略，绝不把醒/睡半径写成 NaN。
  //
  // 【必须钳上限】——这是安全边界，不是性能优化：以前只判 `> 0`，
  // 改过的客户端发 viewR = 1e9 就能让服务端把【全图每一个生物】都塞进快照，
  // 等于免费透视 + 全图坐标（见整改计划 C2）。而且这也是自我 DoS：一次编码几十 MB。
  //
  // 上限【按这个玩家的权威装备算】（viewCapOf）：没触角的人只能看到 ~1580，
  // 装了 Eternal 触角才放到 ~15800。一刀切 12000 的话，裸装玩家照样能上报 12000
  // 拿到超远视野（整改计划 §15.2-5）。sightBonus 由服务端 recompute 算，客户端改不了。
  // 超过上限按上限算（不是丢弃）：正常客户端偶尔抖一下也不会突然失去视野。
  if (input && Number.isFinite(input.viewR) && input.viewR > 0) {
    const cap = (typeof viewCapOf === 'function') ? viewCapOf(sess.player) : VIEW_R_MAX;
    sess.viewR = Math.min(cap, input.viewR);
  }
},

requestRespawn(sessId) {
  const sess = this.session(sessId);
  const p = sess && sess.player;
  if (!p) return null;
  // 【只有死了才能复活】：不校验的话，改过的客户端随时发一条 respawn 就能
  // 满血 + 出生无敌 + 传送到复活点，还能无限刷（顺带把复活点往前推）。
  if (!p.dead) return null;
  const curName = this._mapName();
  const tgt = this._bestRespawn(sess);
  // 最高价重生区在别的地图（默认 spring lv0，或仍保留着更高等级的地图）：
  // 走传送门同一条跨图通道搬过去，再按重生口径重置玩家。
  if (tgt && tgt.map !== curName && this.bus && typeof this.bus.ensureWorld === 'function') {
    const to = this.bus.ensureWorld(tgt.map);
    const cps = (to && to.map && to.map.checkpoints) || [];
    if (cps.length) {
      const cp = cps[Math.max(0, Math.min(tgt.idx, cps.length - 1))];
      const pos = to.map.checkpointSpawnPoint ? to.map.checkpointSpawnPoint(cp, p.r || 22) : { x: 0, y: 0 };
      // transfer：旧图摘掉会话/召唤物 -> 新图接回并 p.warpTo(pos) -> 发 warp 事件 -> 更新重生点登记
      if (this.bus.transfer(sess, { to: tgt.map, toPoint: null }, { x: pos.x, y: pos.y })) {
        p.resetForSpawn(pos);
        for (const m of to.ents) if (m.threat) m.threat.length = 0;   // 重生后仇恨豁免
        to._event(sess, { kind: 'respawned', x: pos.x, y: pos.y, cp: tgt.idx, map: tgt.map });
        return { x: pos.x, y: pos.y, idx: tgt.idx, map: tgt.map };
      }
    }
  }
  const pos = this._respawnPos(sess);
  // 统一重置：与客户端 Game.respawn 调用同一个方法，字段清单只有一份
  p.resetForSpawn(pos);
  for (const m of this.ents) if (m.threat) m.threat.length = 0;   // 重生后仇恨豁免
  // 客户端要跟着把预测副本搬到同一个点（否则会被下一帧快照硬拽过去）
  this._event(sess, { kind: 'respawned', x: pos.x, y: pos.y, cp: pos.idx });
  return pos;
},

// ---------------- 复活点（跨地图的最高价重生区） ----------------
// 每个会话一份登记表 sess.respawns：地图名 -> { idx, lv }（在该图已获得的最高价重生区）。
//   · 默认重生点 = spring lv0；所有地图都是 lv0 时回 spring（同分优先 spring，其次当前地图）；
//   · 进入一张新地图 -> 获得该地图的 lv0（地图没有复活区就不登记）；
//   · 走进更高等级的复活区域 -> 该图登记升到那个等级（同等级取更靠后的区域）；
//   · 离开一张地图 -> 该图登记清零回 lv0（见 worlds.js 的 transfer）；
//   · 死亡重生时在所有地图里取 lv 最高的那个，跨图时走 transfer 同一条通道。
_mapName() {
  return this.name || (this.map && this.map.name) || '';
},

_ensureRespawns(sess) {
  if (!sess.respawns) {
    sess.respawns = {};
    sess.respawns[RESPAWN_DEFAULT_MAP] = { idx: 0, lv: 0 };
  }
  return sess.respawns;
},

// 进入地图：没有登记就获得该地图的 lv0（已有登记保留）
_grantRespawn(sess) {
  if (!sess) return;
  const reg = this._ensureRespawns(sess);
  const name = this._mapName();
  if (!name || reg[name]) return;
  const cps = (this.map && this.map.checkpoints) || [];
  if (!cps.length) return;
  reg[name] = { idx: 0, lv: 0 };
},

// 离开地图：该地图的重生点清零回 lv0
_clearRespawnOf(sess, name) {
  if (!sess) return;
  const reg = this._ensureRespawns(sess);
  if (!name || !reg[name]) return;
  reg[name] = { idx: 0, lv: 0 };
},

// 最高价重生区：lv 最大者胜；同分优先 spring，其次当前地图，再其次先登记的。
_bestRespawn(sess) {
  const reg = this._ensureRespawns(sess);
  const cur = this._mapName();
  // 教程期间（未完成）人在训练场：死了就回训练场复活，不能被默认 spring 的同分优先抢走
  if (cur === 'training_grounds' && sess.tutorial && !sess.tutorial.done) {
    const e = reg[cur] || (reg[cur] = { idx: 0, lv: 0 });
    return { map: cur, idx: e.idx | 0, lv: e.lv | 0 };
  }
  let best = null;
  for (const name in reg) {
    const e = reg[name];
    if (!e) continue;
    const lv = e.lv | 0;
    if (!best) { best = { map: name, idx: e.idx | 0, lv }; continue; }
    if (lv > best.lv) { best = { map: name, idx: e.idx | 0, lv }; continue; }
    if (lv < best.lv) continue;
    if (name === RESPAWN_DEFAULT_MAP && best.map !== RESPAWN_DEFAULT_MAP) {
      best = { map: name, idx: e.idx | 0, lv };
    } else if (name === cur && best.map !== RESPAWN_DEFAULT_MAP && best.map !== cur) {
      best = { map: name, idx: e.idx | 0, lv };
    }
  }
  return best;
},

_checkCheckpoints(sess) {
  this._ensureRespawns(sess);
  const p = sess.player;
  if (!p || p.dead || !this.map || !this.map.checkpointAt) return;
  const i = this.map.checkpointAt(p.x, p.y);
  if (i < 0) return;
  const cps = this.map.checkpoints || [];
  const cp = cps[i];
  if (!cp) return;
  const name = this._mapName();
  let e = sess.respawns[name];
  if (!e) { e = sess.respawns[name] = { idx: 0, lv: 0 }; }
  const lv = cp.level | 0;
  // 走进更高级（同等级更靠后）的复活区域才升级；回头走进低级区域不降级
  if (lv > e.lv || (lv === e.lv && i > e.idx)) { e.idx = i; e.lv = lv; }
},

_respawnPos(sess) {
  this._ensureRespawns(sess);
  const cps = (this.map && this.map.checkpoints) || [];
  if (!cps.length) return { x: 0, y: 0, idx: -1 };
  // 站立半径按玩家本体：复活点必须是"整个人站得下"的位置，而不是只有一个空点。
  const pr = (sess.player && sess.player.r) ? sess.player.r : 22;
  const curName = this._mapName();
  const tgt = this._bestRespawn(sess);
  const cur = sess.respawns[curName];
  // 同图复活用该图登记的区域；跨图失败（目标地图世界没加载）时退回本图登记
  let idx = (tgt && tgt.map === curName) ? tgt.idx : (cur ? cur.idx : 0);
  idx = Math.max(0, Math.min(idx, cps.length - 1));
  const cp = cps[idx];
  // 复活落地：整片复活区域内【随机】一个能站人的位置
  const pos = this.map.checkpointSpawnPoint ? this.map.checkpointSpawnPoint(cp, pr) : { x: 0, y: 0 };
  return { x: pos.x, y: pos.y, idx };
},

// /tp 确认后调用：只有"真正能站人"的坐标才传送，否则返回错误文案键（不挪人）。
// opts.toPlayer = true（落点是【另一个玩家脚下】）：只校验"在图内"，跳过地形判定 ——
//   那个点本来就站着一个玩家，拿整圆 canStandAt 再判一次会因为"这人刚好贴着墙/卡在角落里"
//   而无理由地拒绝（实测：明明两个人都在正常行走，传送照样报 Walk there）。
//   落点重叠由客户端/服务端的推挤解决（玩家之间本来就有 physicsPush）。
teleport(x, y, sessId, opts) {
  const sess = this.session(sessId);
  const p = sess && sess.player;
  if (!p || !this.map) return 'Chat/CommandError/InternalError';
  const fx = Number(x), fy = Number(y);
  if (!isFinite(fx) || !isFinite(fy)) return 'Chat/Command/tp/Usage';
  if (this.map.isInside && !this.map.isInside(fx, fy)) return 'Chat/Command/tp/Blocked';
  const toPlayer = !!(opts && opts.toPlayer);
  if (!toPlayer) {
    if (this.map.solidAtPoint && this.map.solidAtPoint(fx, fy)) return 'Chat/Command/tp/Blocked';
    // 半径内压墙也算"到不了"：collide 会把圆心推开，推得明显就说明目标位置嵌在墙里
    // （map.collide 返回的是 [x, y] 数组，不是对象）
    if (this.map.canStandAt && !this.map.canStandAt(fx, fy, p.r || 22)) {
      return 'Chat/Command/tp/Blocked';
    }
  }
  p.x = fx; p.y = fy; p.vx = 0; p.vy = 0;
  if (p.petals) for (const b of p.petals) { b.x = fx; b.y = fy; b.vx = 0; b.vy = 0; }
  this._event(sess, { kind: 'teleported', x: fx, y: fy });
  return null;
},

// 定向事件：只投给某个会话（受伤 / 复活 / 传送 / 指令回执）。
_event(sess, ev) {
  if (!ev) return;
  if (sess) sess.events.push(ev);
  else this._events.push(ev);
},

// 广播事件：所有会话都能收到（聊天、全场飘字、系统公告、击杀）。
// 多地图：交给 WorldSet 跨世界投递（全局聊天要让别的图上的玩家也看到）；
// 单图（没有 bus）时退回本世界的 _events。
_broadcast(ev) {
  if (!ev) return;
  if (this.bus) { this.bus.broadcast(ev); return; }
  this._events.push(ev);
},

_fanoutEvents() {
  if (!this._events.length) return;
  for (const s of this.sessions.values()) {
    // 掉线中的会话不收广播：没人 drain，30s 会攒出几千条；重连后重新开始收。
    if (s.detachedAt) continue;
    for (let i = 0; i < this._events.length; i++) s.events.push(this._events[i]);
  }
  this._events.length = 0;
},

// 取走某个会话的待投递事件（含广播扇出）；不传 sessId 时退回旧的全局队列（LocalNet 兼容）。
drainEvents(sessId) {
  const sess = this.session(sessId);
  if (sess) { const e = sess.events; sess.events = []; return e; }
  const e = this._events; this._events = []; return e;
}};

if (typeof LocalServer !== 'undefined') Object.assign(LocalServer.prototype, SessionSystem);
