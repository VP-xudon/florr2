// net/worlds.js — 多地图管理器：一张地图 = 一个 LocalServer 世界
//
// 【为什么是"每图一个世界"而不是"一个世界换地图"】
// 生物、掉落、生成区、碰撞体全都属于某一张地图；两个玩家同时待在两张图上时，
// 一个 `this.map` 根本不够用。每个世界自己持有一份 `map` 与自己的实体表，
// 世界之间唯一的通道就是【传送门】（js/net/portals.js）。
//
// 本类对外【镜像 LocalServer 的接口】：server.js / LocalNet 里的 `srv.xxx`
// 一行都不用改（step / snapshot / addSession / removeSession / applyInput …），
// 只是每个调用会先按 sessId 找到"这个人在哪个世界"，再转发过去。
// 这样"多地图"就不会在调用方分叉出第二套代码。
'use strict';

class WorldSet {
  constructor() {
    this.worlds = new Map();      // 地图名 -> LocalServer（每张图一个权威世界）
    this.sessions = new Map();    // 会话 id -> 会话（【跨世界唯一索引】，server.js 只认这一份）
    this.defaultWorld = 'garden';
    this.mapResolver = null;      // (name) => map | null：本地单机懒加载用（真服务端自己读盘）
    this.accountsEnabled = false;
    this.loadAccountState = null;
    this.flushDirty = null;
    // 管理员权限的【实时判定】回调（server.js 注入 api.isAdminId）。
    // 必须由 WorldSet 转发给每一张图的 LocalServer —— 权限判定是在 LocalServer 上跑的
    // （isAdminSess 挂在 AccountSystem 里，被 LocalServer 混入），WorldSet 自己不做判定。
    // 漏了这一步的后果见整改计划 §15.2-1：注入挂在 WorldSet 上，地图里读不到，
    // 于是 isAdminSess 退回缓存的 p.isAdmin，撤权完全不生效。
    this.adminCheck = null;
  }

  // ---------------- 世界登记 ----------------
  addWorld(name, map) {
    const w = new LocalServer();
    w.name = name;
    w.bus = this;                     // 广播/传送门靠它跨世界
    w.accountsEnabled = this.accountsEnabled;
    w.loadAccountState = this.loadAccountState;
    w.flushDirty = this.flushDirty;
    w.adminCheck = this.adminCheck;   // 权限判定也要跟着进地图（见构造函数里的注释）
    w.attach(map, null);              // 真服务端不建会话；LocalNet 走 addSession
    // 预装全图生物：世界一创建就按生成表 initMap 铺满（不等玩家进图、不分帧懒铺）。
    // 开服时所有地图一起铺；本地单机在 registerMap 时铺。
    w._autoInit(true);
    // 这道门通不通 = 目标地图有没有对应的世界。谓词读的是【实时】的 worlds，
    // 所以后加的图会自动把前面那张图上的门点亮，不需要回填一遍。
    // 少了它，地图上画着但还没实装的门会照样把人吸进去、读条读满、然后什么也不发生。
    if (map) map.portalOff = (pt) => !this.worlds.has(pt.to);
    this.worlds.set(name, w);
    this._names = null;               // 快照头用的名字表缓存失效
    return w;
  }

  // 取一个世界；没有就尝试用 mapResolver 现场建（本地单机的地图是懒加载的）。
  ensureWorld(name) {
    let w = this.worlds.get(name);
    if (w) return w;
    const map = (typeof this.mapResolver === 'function') ? this.mapResolver(name) : null;
    if (!map) return null;
    return this.addWorld(name, map);
  }

  // 客户端把一张新地图交给本地服务端（本地单机在转场加载完成后调用）
  registerMap(name, map) {
    if (!name || !map || this.worlds.has(name)) return this.worlds.get(name) || null;
    return this.addWorld(name, map);
  }

  // LocalNet 兼容：客户端只交一张地图（开局那张）。其余地图走 mapResolver / registerMap。
  attach(map, playerTemplate) {
    if (map) {
      const name = (map.name && map.name !== 'map') ? map.name : this.defaultWorld;
      if (!this.worlds.has(name)) this.addWorld(name, map);
    }
    if (playerTemplate && !this.sessions.size) this.addSession(0, playerTemplate);
    return this;
  }

  // LocalServer.start() 的对位：让已经有人的世界按生成表初始化
  start() {
    for (const w of this.worlds.values()) w._autoInit();
  }

  // 已实装的地图名（快照头下发给客户端，用来决定"哪几道门是通的"）。
  // 缓存一份：快照 12.5Hz × N 人，每次都新建数组纯属浪费。
  worldNames() {
    if (!this._names) this._names = Array.from(this.worlds.keys()).filter((n) => !String(n).includes('@'));
    return this._names;
  }

  // 按需创建一个【实例世界】（白蚁丘等）：复用基地图（只读地形），独立实体表与会话表。
  createInstance(key, map) {
    if (!key || !map) return null;
    if (this.worlds.has(key)) return this.worlds.get(key);
    const w = new LocalServer();
    w.name = key;
    w.bus = this;
    w.accountsEnabled = this.accountsEnabled;
    w.loadAccountState = this.loadAccountState;
    w.flushDirty = this.flushDirty;
    w.adminCheck = this.adminCheck;
    w.attach(map, null);
    map.portalOff = (pt) => !this.worlds.has(pt.to);
    this.worlds.set(key, w);
    this._names = null;
    return w;
  }
  removeWorld(key) {
    if (!key) return false;
    const w = this.worlds.get(key);
    if (!w) return false;
    this.worlds.delete(key);
    this._names = null;
    return true;
  }

  // sessId 为空时退回"唯一/第一个会话"—— 本地单机（LocalNet）从不传 sessId，
  // 与 LocalServer.session(null) 的口径必须一致，否则单机下所有转发都会找不到世界。
  worldOf(sessId) {
    const s = this.session(sessId);
    if (!s) return null;
    return this.worlds.get(s.world) || null;
  }

  get players() {
    const out = [];
    for (const s of this.sessions.values()) if (s.player) out.push(s.player);
    return out;
  }

  // ---------------- 会话 ----------------
  session(sessId) {
    if (sessId != null) return this.sessions.get(sessId) || null;
    // 【没有 sessId 就没有会话】——以前这里返回"任意第一个会话"（values().next()），
    // 在开服的多人环境里这是一颗雷：玩家点叉退出后 state.id 已经置空，
    // 而客户端 close 之前还在途的 input / loadout / inv 会带着 null 进来，
    // 于是【这些消息被作用到某个在线玩家身上】—— 轻则别人的花瓣乱跳，
    // 重则存档被整份覆盖，而退出的人重进发现自己"账号全没了"（其实是被串号写坏了）。
    // 只有【单机】（全局就一个会话）才允许省略 sessId，那时它指向的必然是自己。
    if (this.sessions.size === 1) return this.sessions.values().next().value;
    return null;
  }

  // 新会话默认进 defaultWorld；tpl.map 可以指定（重连/传送落点用）。
  addSession(id, tpl) {
    const want = (tpl && tpl.map) ? String(tpl.map) : this.defaultWorld;
    const w = this.ensureWorld(want) || this.ensureWorld(this.defaultWorld) ||
      this.worlds.values().next().value;
    if (!w) return null;
    const sess = w.addSession(id, tpl);
    if (!sess) return null;
    sess.world = w.name;
    this.sessions.set(sess.id, sess);
    return sess;
  }

  removeSession(id) {
    const sess = this.sessions.get(id);
    if (!sess) return;
    const w = this.worlds.get(sess.world);
    this.sessions.delete(id);
    if (w) w.removeSession(id);
  }

  detachSession(id) {
    const w = this.worldOf(id);
    return w ? w.detachSession(id) : false;
  }

  reattachSession(id) {
    const w = this.worldOf(id);
    return w ? w.reattachSession(id) : null;
  }

  // ---------------- 模拟 ----------------
  // 每张图各自推进；没人待的世界仍然 step 一次（内部第一行就 return，代价可忽略），
  // 这样"世界里没人时生物冻结、有人立刻恢复"是同一个实现。
  step(dt) {
    for (const w of this.worlds.values()) w.step(dt);
  }

  snapshot(dt, sessId) {
    const w = this.worldOf(sessId);
    return w ? w.snapshot(dt, sessId) : null;
  }

  drainEvents(sessId) {
    const w = this.worldOf(sessId);
    return w ? w.drainEvents(sessId) : [];
  }

  // 跨世界广播：全局聊天 / 击杀播报 / 合成公告要让所有地图的人都看到。
  // 只投给"有人"的世界 —— 空世界的 _events 没有 _fanoutEvents 去清，会一直涨。
  broadcast(ev) {
    if (!ev) return;
    for (const w of this.worlds.values()) {
      if (w.sessions.size) w._events.push(ev);
    }
  }

  // ---------------- 业务转发（按会话所在世界） ----------------
  applyInput(input, sessId) { const w = this.worldOf(sessId); if (w) w.applyInput(input, sessId); }
  // epoch = 客户端的槽位权威版本号（原样转给世界，判失效只在 syncLoadout 一处）
  syncLoadout(slots, hold, sessId, sub, epoch) { const w = this.worldOf(sessId); if (w) w.syncLoadout(slots, hold, sessId, sub, epoch); }
  requestRespawn(sessId) { const w = this.worldOf(sessId); return w ? w.requestRespawn(sessId) : null; }
  // 死亡重生需要、但当前世界表里还没有的跨图目标地图名（本地单机用：客户端先去加载并登记）。
  respawnWorldNeeded(sessId) {
    const sess = this.session(sessId);
    const w = sess && this.worlds.get(sess.world);
    const p = sess && sess.player;
    if (!w || !p || !p.dead || typeof w._bestRespawn !== 'function') return null;
    const tgt = w._bestRespawn(sess);
    if (!tgt || tgt.map === sess.world || this.worlds.has(tgt.map)) return null;
    return tgt.map;
  }
  sendChat(channel, text, sessId, target) { const w = this.worldOf(sessId); if (w) w.sendChat(channel, text, sessId, target); }
  handleRequest(kind, payload, sessId) { const w = this.worldOf(sessId); return w ? w.handleRequest(kind, payload, sessId) : null; }
  applyAccount(sessId, acc) { const w = this.worldOf(sessId); return w ? w.applyAccount(sessId, acc) : null; }
  serializeSession(sessId) { const w = this.worldOf(sessId); return w ? w.serializeSession(sessId) : null; }
  isAdminSess(sessId) { const w = this.worldOf(sessId); return w ? w.isAdminSess(sessId) : false; }
  markDirty(sessId) { const w = this.worldOf(sessId); if (w) w.markDirty(sessId); }

  // ---------------- 传送门：会话在两个世界之间搬家 ----------------
  // 【唯一入口】。旧世界把玩家实体整个拿掉（不是死亡：不留尸体、不掉花瓣），
  // 新世界把同一个会话接进来，落点是目标地图里对应那道门的外侧。
  // pos 可选：给了就直接用这个落点（管理端 /tp 跨图传送），不给才走"对应那道门的外推点"。
  transfer(sess, pt, explicitPos, instant) {
    if (!sess || !pt || !sess.player) return false;
    const from = this.worlds.get(sess.world);
    const to = this.ensureWorld(pt.to);
    if (!from || !to || from === to) return false;
    const p = sess.player;

    // ---- 落点 ----
    // ① 调用方指定（/tp <地图> <x> <y>）：先按目标地图的"能不能站人"校验，站不住退回出生点；
    // ② 传送门：目标地图里【对应那道门】的外推点；
    // ③ 都没有：目标地图的出生检查点。
    const dest = to.map && to.map.portalNamed ? to.map.portalNamed(pt.toPoint) : null;
    const spawnPos = () => ((to.map && to.map.spawnCheckpointPoint && to.map.spawnCheckpointPoint(p.r || 22))
      || { x: 0, y: 0 });
    let pos;
    if (explicitPos && Number.isFinite(explicitPos.x) && Number.isFinite(explicitPos.y)) {
      const ex = { x: explicitPos.x, y: explicitPos.y };
      const okTerrain = !to.map || typeof to.map.canStandAt !== 'function'
        || to.map.canStandAt(ex.x, ex.y, p.r || 22);
      const inside = !to.map || typeof to.map.isInside !== 'function' || to.map.isInside(ex.x, ex.y);
      pos = (okTerrain && inside) ? ex : spawnPos();
    } else {
      pos = dest ? portalArrival(to.map, dest, p.r || 22) : spawnPos();
    }

    // ---- 旧世界：把这个人整个摘掉 ----
    from.sessions.delete(sess.id);
    const pi = from.players.indexOf(p);
    if (pi >= 0) from.players.splice(pi, 1);
    if (from.player === p) from.player = from.players[0] || null;
    // 召唤物属于旧地图的实体表：跟着人跑过去会变成"新世界里的一只野怪"，
    // 直接在原地退场（花瓣重新装填后会在新地图里再召唤一只）。
    for (const m of from.ents) {
      if (!m || m.dead || !m.isSummon) continue;
      if (m.followEnt !== p) continue;
      m.dead = true;
      EntityFX.despawn(m);
    }
    // 他在地上的网属于旧地图：留着自然到期，不搬。

    // ---- 新世界：接进同一个会话 ----
    to.sessions.set(sess.id, sess);
    to.players.push(p);
    if (!to.player) to.player = p;
    p.sess = sess;
    p.webSink = to.fields;             // 网要落在【新地图】的场级实体表里
    p.warpTo(pos);                     // 搬位置 + 清花瓣 + 重新装填（不回血、不清状态）
    sess.world = to.name;
    sess.portalT = 0;
    // 落地冷却：落点就在门心，必须给一个时间窗让玩家走出去。
    // （旧的 sess.portalFree 是"走出引力圈才解禁"，门心落地时永远出不去，已废弃）
    sess.portalFree = null;
    if (typeof PORTAL_COOLDOWN === 'number') p.portalFreeT = PORTAL_COOLDOWN;
    // 复活点登记：离开旧地图 -> 旧图清零回 lv0；进入新地图 -> 没有登记就获得该图 lv0
    // （已有登记保留：跨图复活落回自己的重生区时，该图的高等级不能被清掉）
    if (from._clearRespawnOf) from._clearRespawnOf(sess, from.name);
    if (to._grantRespawn) to._grantRespawn(sess);
    // 新地图第一次有人：开始按生成表补人口（分帧补，不卡 tick）
    to._autoInit();
    // 通知客户端：这里只给"目标"，转场动画与地图加载都在客户端（见 game.js）
    to._event(sess, { kind: 'warp', map: to.name, x: pos.x, y: pos.y, from: from.name, instant: !!instant });
    console.info('[warp] ' + (sess.name || ('#' + sess.id)) + '：' + from.name + ' -> ' + to.name);
    return true;
  }

  // 管理端 /tp 跨图搬运：和传送门【同一条路】（同一个 transfer，只是落点由调用方给）。
  // 返回 true = 已经换图了；false = 名字不对 / 已经在那张图（调用方自己走同图传送）。
  transferTo(sess, mapName, x, y, instant) {
    if (!sess || !sess.player || !mapName) return false;
    const name = String(mapName);
    const from = this.worlds.get(sess.world);
    const to = this.ensureWorld(name);
    if (!from || !to || from === to) return false;
    return this.transfer(sess, { to: name, toPoint: null }, { x, y }, instant);
  }
}
