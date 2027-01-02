// net/client.js — Net 传输接口 + LocalNet（进程内单机）+ WebSocketNet（真联机）
//
// 连接过程分两步，和“准备页”一一对应：
//   connect() —— 只建立传输（WebSocket 握手）。失败时回退 LocalNet（静态托管模式）。
//   join()    —— 真正的入服：Live 服走 {t:'join'} 握手并等 {t:'joined'}；
//                本地回退则此时才创建内嵌 LocalServer（玩家实体在 Ready 之后才生成）。
'use strict';

class Net {
  constructor() {
    this._msgCbs = [];        // 下行消息监听
    this._connected = false;
    this.playerId = null;     // 服务端分配的会话 id（本地实现为 0）
    this.playerName = null;
    this.isLocal = false;
  }
  onMessage(cb) { this._msgCbs.push(cb); }
  // 由具体实现调用：把一条服务端消息投递给所有监听者
  _deliver(msg) { for (const cb of this._msgCbs) cb(msg); }

  // ---- 以下由子类实现 ----
  // opts: { url?, map?, playerTemplate?, name? }
  connect(opts) { this._connected = true; return Promise.resolve({ ok: true, local: false }); }
  join(opts) { return Promise.resolve({ ok: true, id: 0, name: (opts && opts.name) || null }); }

  // 单向消息：不保证回执。所有内容是纯数据（可 JSON 序列化）。
  send(msg) { throw new Error('Net.send 未实现'); }

  // 推进网络：本地实现顺带推进内嵌服务端；远端实现为空操作。
  step(dt) { throw new Error('Net.step 未实现'); }

  // 请求/应答：远端实现必须异步（返回 Promise）。
  // 客户端不得再通过 net.server 之类的引用直接读写权威对象。
  request(kind, payload) { return Promise.reject(new Error('Net.request 未实现')); }

  // 断线/切回前台后的"重新对齐"。本地实现与权威同进程，天然不需要；
  // 远端实现会在连接已断时尝试重连（见 WebSocketNet.resync）。
  resync() {}

  close() { this._connected = false; }
}

// ---------------- 进程内本地实现（python -m http.server 的静态测试模式） ----------------
// 特点：服务端与客户端在同页、同步执行，因此“网络延迟”为 0；
// 但依旧严格走上行/下行两条路，边界与真服务器一致。
class LocalNet extends Net {
  constructor() {
    super();
    // 多地图：进程内服务端也是一个 WorldSet（每张图一个 LocalServer），
    // 与真服务端跑的是同一份代码；区别只是地图从哪来 ——
    // 浏览器里没有 fs，所以新地图由客户端解析好后喂进来（provideMap）。
    this._server = new WorldSet();
    this._server.mapResolver = (name) => {
      const g = (typeof window !== 'undefined') ? window.__game : null;
      const rec = g && g.mapCache ? g.mapCache.get(name) : null;
      return rec ? rec.map : null;
    };
    this._opts = null;
    this.isLocal = true;
  }

  // 客户端加载完一张新地图（换图转场里）之后交给本地服务端登记
  provideMap(name, map) {
    if (this._server && this._server.registerMap) this._server.registerMap(name, map);
  }

  connect(opts) {
    super.connect(opts);
    // 只记下参数：世界要等 Ready（join）之后才创建，Loading 阶段不跑任何模拟。
    this._opts = opts || null;
    return Promise.resolve({ ok: true, local: true });
  }

  join(opts) {
    const o = opts || this._opts || {};
    // 初始地图：静态托管没有账户库，由客户端按本地教程进度决定（新玩家进训练场）。
    // 真服务端由服务端按账户存档选图，并在 joined.map 里告知。
    const want = (o.startMap && o.startMap !== 'garden') ? String(o.startMap) : null;
    const finish = () => {
      // 会话生命周期与联机【同一条路径】：先尝试接回旧会话（单机永远能接回），
      // 接不回才由 attach() 新建。这样"掉线保留 -> 重连接上"的代码在单机也会被执行到。
      const resumed = !!this._server.reattachSession(0);
      if (o.map) this._server.attach(o.map, o.playerTemplate);
      this._snapAcc = 0;
      this._simClock = 0;
      this._lastSnapClock = 0;
      this._server.start();
      this.playerId = 0;
      this.playerName = (o.playerTemplate && o.playerTemplate.name) || null;
      // 槽位权威版本号（单机没有账户/管理端改库，恒为 0，但口径与联机一致）
      const sess0 = this._server.session(0);
      return {
        ok: true, local: true, id: 0, name: this.playerName, resumed,
        slotEpoch: (sess0 && sess0.slotEpoch) || 0,
        map: sess0 ? sess0.world : (this._server.defaultWorld || 'garden'),
      };
    };
    if (!want || (this._server && this._server.worlds.has(want))) {
      if (want && o.playerTemplate) o.playerTemplate = Object.assign({}, o.playerTemplate, { map: want });
      return Promise.resolve(finish());
    }
    // 目标地图还没解析过：用客户端同一套 loadMapAssets 加载后登记进进程内服务端
    const g = (typeof window !== 'undefined') ? window.__game : null;
    if (g && typeof g.loadMapAssets === 'function') {
      return g.loadMapAssets(want).then((rec) => {
        if (this._server && typeof this._server.registerMap === 'function') this._server.registerMap(want, rec.map);
        if (o.playerTemplate) o.playerTemplate = Object.assign({}, o.playerTemplate, { map: want });
        return finish();
      }).catch(() => Promise.resolve(finish()));
    }
    return Promise.resolve(finish());
  }

  // 上行：输入意图（每帧调用，内容为纯数据，可 JSON 序列化）
  // 装备变化也走这条路（消息类型 'loadout'）：客户端从不直接改服务端的 slots
  send(msg) {
    // WorldSet 没有 .map（每张图各有一个世界），就位判据是"有没有会话"。
    if (!this._server || !this._server.sessions.size) return;
    if (msg && msg.t === 'input') this._server.applyInput(msg.input);
    else if (msg && msg.t === 'loadout') this._server.syncLoadout(msg.slots, msg.hold, undefined, msg.subSlots, msg.slotEpoch);
    else if (msg && msg.t === 'chat') this._server.sendChat(msg.channel, msg.text, null, msg.target);
    else if (msg && msg.t === 'respawn') this._server.requestRespawn();
  }

  // 便捷封装：输入意图（等价于 send({ t:'input', input })）
  sendInput(input) { this.send({ t: 'input', input }); }

  request(kind, payload) {
    // 本地单机的世界表靠客户端 provideMap 登记：跨图重生目标（默认 spring）还没加载时，
    // 先加载并登记再结算，否则服务端找不到目标世界只能退回本图。
    if (kind === 'respawn' && this._server && typeof this._server.respawnWorldNeeded === 'function') {
      const need = this._server.respawnWorldNeeded();
      const g = (typeof window !== 'undefined') ? window.__game : null;
      if (need && g && typeof g.loadMapAssets === 'function') {
        return g.loadMapAssets(need).then((rec) => {
          if (this._server && typeof this._server.registerMap === 'function') this._server.registerMap(need, rec.map);
          return this._server.handleRequest(kind, payload);
        }).catch(() => {
          try { return this._server.handleRequest(kind, payload); } catch (e) { return Promise.reject(e); }
        });
      }
    }
    try { return Promise.resolve(this._server.handleRequest(kind, payload)); }
    catch (e) { return Promise.reject(e); }
  }

  // 调试专用：读取权威世界内部状态。业务代码请走 request / 快照。
  get debugServer() { return this._server; }

  // 断开 = detach（会话保留在世界里等重连），与联机的 close 语义一致；
  // 超时未归由 LocalServer.purgeDetached 真正销毁。
  close() {
    if (this._server) this._server.detachSession(0);
    super.close();
  }

  // 由客户端主循环驱动：本地实现零延迟，每步推进服务端。
  // 快照按 SNAP_HZ 下发而不是每个模拟步都发：一帧最多补 3 步，
  // 逐步发全量快照会造成大量对象分配。客户端用插值缓冲（_snapDt / px->tx blend）补齐间隔。
  step(dt) {
    if (!this._connected || !this._server.sessions.size) return;
    this._server.step(dt);
    this._snapAcc = (this._snapAcc || 0) + dt;
    this._simClock = (this._simClock || 0) + dt;
    if (this._snapAcc + 1e-9 >= SNAP_DT) {
      // span = 与上一份快照的真实间隔（含累加器余量），供客户端插值使用
      const span = this._simClock - (this._lastSnapClock || 0);
      this._lastSnapClock = this._simClock;
      this._snapAcc -= SNAP_DT;   // 保留余量（可为负），长期平均频率等于 SNAP_HZ
      this._deliver({ t: 'snap', snap: this._server.snapshot(span) });
    }
    // 服务端在 step 中产生的事件（聊天/伤害飘字/击杀）每步都投递，不受快照节流影响
    const evs = this._server.drainEvents();
    for (let i = 0; i < evs.length; i++) this._deliver({ t: 'evt', ev: evs[i] });
  }
}

// ---------------- 远端实现（node server.js） ----------------
// 协议：上行 { t:'join'|'input'|'loadout'|'chat'|'respawn'|'req', ... }
//       下行 { t:'joined'|'snap'|'evt'|'ack', ... }（evt 可批量：{ t:'evt', evs:[...] }）
// 连不上（python -m http.server / 纯静态托管）时自动回退 LocalNet。
// ---------------- 二进制帧（与 server.js 的 BIN 一一对应） ----------------
// 下行：opcode 0x2，首字节 0x01 = deflate-raw 压过的 {t:'snap', snap}。
// 上行：opcode 0x2，首字节 0x02 = 定长 14 字节输入帧。
// 能力协商：客户端只有自带 deflate-raw 解压能力时才在 join 里报 bin:1；
// 服务端在 joined 里回 bin:1 之后才切二进制上行（旧服务端会把二进制上行整条丢掉）。
const NET_BIN = { SNAP: 0x01, INPUT: 0x02, INPUT_LEN: 14 };
const NET_INPUT_MODE_ID = { normal: 0, reach: 1, detect: 2 };
const NET_BIN_OK = (() => {
  try {
    if (typeof DecompressionStream !== 'function') return false;
    new DecompressionStream('deflate-raw');    // Safari 老版本会在这里抛
    return true;
  } catch (e) { return false; }
})();

class WebSocketNet extends Net {
  constructor(url) {
    super();
    this.url = url;
    this._ws = null;
    this._pending = new Map();
    this._nextId = 1;
    this._fallback = null;
    this._opts = null;
    this._joinWaiters = null;
    this._connectWaiters = null;
    this._bin = false;              // 服务端确认可以走二进制上行
    this._rxQ = Promise.resolve();  // 单一收发链（见 _rxPush）
  }

  connect(opts) {
    super.connect(opts);
    this._opts = opts || null;
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok, local) => { if (!settled) { settled = true; resolve({ ok, local: !!local }); } };
      let ws;
      try { ws = new WebSocket(this.url); }
      catch (e) { this._fallbackToLocal(); done(true, true); return; }
      const timer = setTimeout(() => {
        try { ws.close(); } catch (e) { /* ignore */ }
        this._fallbackToLocal();
        done(true, true);
      }, 4000);
      ws.onopen = () => {
        clearTimeout(timer);
        this._ws = ws;
        // 二进制快照要 ArrayBuffer（不然拿到的是 Blob，解压还得再等一次读盘）
        try { ws.binaryType = 'arraybuffer'; } catch (e) { /* ignore */ }
        done(true, false);
      };
      ws.onerror = () => {
        clearTimeout(timer);
        if (!this._ws) { this._fallbackToLocal(); done(true, true); }
      };
      ws.onclose = () => {
        clearTimeout(timer);
        const wasOpen = !!this._ws;
        this._ws = null;
        this._connected = false;
        this._bin = false;               // 重连后由新的 joined 重新协商
        // 记住旧会话 id：重连时用它请求"接回原来的玩家"
        if (this.playerId != null) this._resumeId = this.playerId;
        if (!wasOpen) { this._fallbackToLocal(); done(true, true); }
        const waiters = this._joinWaiters || [];
        this._joinWaiters = null;
        for (const w of waiters) w({ ok: false });
        for (const [, p] of this._pending) p.reject(new Error('连接已关闭'));
        this._pending.clear();
        // 【非预期断开】后台标签页被浏览器冻结 / 网络抖动都会走到这里。
        // 旧版只把 _connected 置 false 就完事 —— 之后再也没人重连，
        // 表现为"切回来人物动不了"（输入全部丢弃）。这里自动重连 + 重新入服。
        if (wasOpen && !this._closedByUs) this._scheduleReconnect();
      };
      ws.onmessage = (e) => this._onWsMessage(e);
    });
  }

  // 单一收发链：文本帧同步解析、二进制帧异步解压，两条路共用同一条队列。
  // 关键点是【顺序】—— 快照解压要等一个 Promise，如果不排队，
  // 它前后的 evt / ack / joined 会插到它前面（"事件先于状态"就会用旧位置播动画）。
  _rxPush(fn) {
    this._rxQ = this._rxQ.then(fn).catch(() => {});
  }

  _onWsMessage(e) {
    const d = e.data;
    if (typeof d === 'string') {
      this._rxPush(() => {
        let msg;
        try { msg = JSON.parse(d); } catch (err) { return; }
        if (msg && typeof msg === 'object') this._dispatchMsg(msg);
      });
      return;
    }
    const buf = (d instanceof ArrayBuffer) ? new Uint8Array(d)
      : (d && d.buffer ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : null);
    if (!buf || !buf.length || buf[0] !== NET_BIN.SNAP) return;
    this._rxPush(async () => {
      let text;
      try {
        const ds = new DecompressionStream('deflate-raw');
        const stream = new Blob([buf.subarray(1)]).stream().pipeThrough(ds);
        text = await new Response(stream).text();
      } catch (err) { return; }                 // 损坏帧直接丢，别让链断掉
      let msg;
      try { msg = JSON.parse(text); } catch (err) { return; }
      if (msg && typeof msg === 'object') this._dispatchMsg(msg);
    });
  }

  _dispatchMsg(msg) {
    if (msg.t === 'joined') {
      this.playerId = msg.id;
      this.playerName = msg.name;
      // 服务端确认"这个连接可以走二进制上行"。它没认（旧服务端）就一直 JSON。
      this._bin = msg.bin === 1;
      // 服务端是否把这次 join 当成"原会话接回来"（false = 新会话，旧玩家已经没了）
      this._lastResumed = !!msg.resumed;
      this._resumeId = msg.id;
      // 会话凭证：重连时必须带上，否则服务端会当成新会话（光靠自增 id 可枚举）
      this._resumeToken = msg.rt || null;
      this._connected = true;
      const waiters = this._joinWaiters || [];
      this._joinWaiters = null;
      for (const w of waiters) {
        w({ ok: true, id: msg.id, name: msg.name, players: msg.players, slotEpoch: msg.slotEpoch, map: msg.map || null });
      }
      return;
    }
    if (msg.t === 'ack') {
      const p = this._pending.get(msg.id);
      if (!p) return;
      this._pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.value); else p.reject(new Error(msg.error || 'request failed'));
      return;
    }
    if (msg.t === 'evt' && Array.isArray(msg.evs)) {
      for (const ev of msg.evs) this._deliver({ t: 'evt', ev });
      return;
    }
    // 快照帧里顺带带回来的事件（服务端把 evt 并进 snap 了，一 tick 只有一包）。
    // 顺序与以前一致：先派发快照，再派发事件。
    if (msg.t === 'snap' && msg.snap && msg.snap.evs) {
      const evs = msg.snap.evs;
      delete msg.snap.evs;                 // 别让它混进 Game._applySnap 的数据
      this._deliver(msg);
      if (Array.isArray(evs)) for (const ev of evs) this._deliver({ t: 'evt', ev });
      return;
    }
    // 服务端要求换身份（退登 / 账户被删 / 游客号被覆盖）：不能自动重连，
    // 否则会拿旧身份反复接回同一个会话。
    if (msg.t === 'kick') {
      this._closedByUs = true;
      // banPerm / banUntil 原样带上去：封禁页要【立刻】铺满屏幕，不能再跑一趟 /api/auth
      this._deliver({ t: 'kick', reason: msg.reason, banPerm: msg.banPerm, banUntil: msg.banUntil });
      try { this._ws.close(); } catch (e) { /* ignore */ }
      return;
    }
    this._deliver(msg);
  }

  _fallbackToLocal() {
    if (this._fallback) return;
    this._fallback = new LocalNet();
    this._fallback.onMessage((msg) => this._deliver(msg));
    this._fallback.connect(this._opts);
    this.isLocal = true;
    this._connected = true;
  }

  join(opts) {
    const o = opts || this._opts || {};
    this._joinOpts = o;                    // 断线重连时要用同一份参数重新入服
    if (this._fallback) return this._fallback.join(o);
    if (!this._ws || this._ws.readyState !== 1) {
      this._fallbackToLocal();
      return this._fallback.join(o);
    }
    const tpl = o.playerTemplate || {};
    return new Promise((resolve) => {
      const waiters = this._joinWaiters || (this._joinWaiters = []);
      let settled = false;
      const finish = (r) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (r && r.ok) resolve(r);
        else {
          // 服务端在握手阶段断开：退回本地模拟，保证静态托管仍能玩
          this._fallbackToLocal();
          resolve(this._fallback.join(o));
        }
      };
      waiters.push(finish);
      const timer = setTimeout(() => finish({ ok: false }), 4000);
      this._ws.send(JSON.stringify({
        t: 'join',
        name: tpl.name || null,
        maxHp: Number.isFinite(tpl.maxHp) ? tpl.maxHp : undefined,
        hp: Number.isFinite(tpl.hp) ? tpl.hp : undefined,
        // 身份：浏览器本地生成的长 key（服务端只存哈希）。没有它就只能拿匿名会话。
        key: (typeof Account !== 'undefined' && Account.key) ? Account.key() : undefined,
        // 断线重连：带上旧会话 id，服务端还在保留期内就原地接上（同一个玩家）
        resume: (this._resumeId != null) ? this._resumeId : undefined,
        rt: this._resumeToken || undefined,
        // 二进制能力：声明"我能解 deflate-raw 快照"。服务端认可才回 bin:1。
        bin: NET_BIN_OK ? 1 : undefined,
      }));
    });
  }

  send(msg) {
    if (this._fallback) return this._fallback.send(msg);
    if (!this._ws || this._ws.readyState !== 1) return;
    // 装备上行只带 key/rarity：完整卡对象里有整份 type（几百字节 × 槽位），
    // 每帧发一次会让上行带宽直接失控。服务端按 PETAL_TYPES 还原。
    if (msg && msg.t === 'loadout' && Array.isArray(msg.slots)) {
      const slim = (c) => ((c && c.type) ? { key: c.type.key, rarity: c.rarity } : null);
      msg = {
        t: 'loadout',
        hold: msg.hold,
        slots: msg.slots.map(slim),
        subSlots: Array.isArray(msg.subSlots) ? msg.subSlots.map(slim) : undefined,
        // 槽位权威版本号：服务端据此丢弃"改库之前在途的旧镜像"（见 js/net/session.js）
        slotEpoch: msg.slotEpoch,
      };
    }
    this._ws.send(JSON.stringify(msg));
  }

  // 输入上行：每 tick 一次、结构固定，走 14 字节二进制帧（JSON 要约 70 字节）。
  sendInput(input) {
    if (this._bin && !this._fallback && this._ws && this._ws.readyState === 1) {
      const b = new ArrayBuffer(NET_BIN.INPUT_LEN);
      const dv = new DataView(b);
      dv.setUint8(0, NET_BIN.INPUT);
      dv.setFloat32(1, input.dx || 0, true);
      dv.setFloat32(5, input.dy || 0, true);
      const mi = NET_INPUT_MODE_ID[input.mode];
      dv.setUint8(9, mi === undefined ? 0 : mi);
      dv.setFloat32(10, input.viewR || 0, true);
      this._ws.send(b);
      return;
    }
    this.send({ t: 'input', input });
  }

  // 重连（指数退避，封顶 10s）：成功后用同一份 join 参数重新入服。
  _scheduleReconnect() {
    if (this._fallback || this._reconnecting) return;
    this._reconnecting = true;
    const wait = this._retryMs || 1000;
    this._retryMs = Math.min(10000, wait * 2);
    setTimeout(() => {
      this._reconnecting = false;
      if (this._ws && this._ws.readyState === 1) return;
      if (this._fallback) return;
      const opts = this._joinOpts || this._opts || {};
      this.connect(opts).then(() => {
        if (this._fallback || !this._ws) return;
        this.join(opts).then((r) => {
          this._retryMs = 1000;
          if (this._fallback) return;      // 退化成单机了：不当成"接回原玩家"
          // gone = 服务端没能接回原会话（保留期已过 / 玩家已离开）-> 上层回开始界面
          const gone = !this._lastResumed;
          if (typeof this.onReconnect === 'function') {
            // slotEpoch：接回原会话时服务端会重发一次槽位权威版本号（掉线期间被管理端改过的话
            // 会比客户端手上那份新），上层据此更新，别让第一条 loadout 被当成旧镜像丢掉。
            try { this.onReconnect({ gone, slotEpoch: r && r.slotEpoch }); } catch (e) { /* ignore */ }
          }
        }).catch(() => {});
      }).catch(() => { this._scheduleReconnect(); });
    }, wait);
  }

  // 切回前台/发现连接已死时调用：活着就什么都不做，死了立刻重连。
  // force = true：即使 socket 看起来还活着也换一条（脱节太久时用，可能服务端已经把它当僵尸）。
  resync(force) {
    if (this._fallback) return;
    const alive = this._ws && this._ws.readyState === 1;
    if (alive && !force) return;
    if (alive && force) { try { this._ws.close(); } catch (e) { /* ignore */ } }
    this._retryMs = 1000;
    this._scheduleReconnect();
  }

  request(kind, payload) {
    if (this._fallback) return this._fallback.request(kind, payload);
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error('request timeout: ' + kind));
      }, 5000);
      this._pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); }
      });
      this.send({ t: 'req', id, kind, payload });
    });
  }

  step(dt) { if (this._fallback) this._fallback.step(dt); }

  // 多地图的"客户端喂地图"与调试读状态都要落到兜底的 LocalNet 上。
  // 静态托管模式（连不上 WS）下 Game.setMap 会调 provideMap —— 少了这两个转发，
  // 进程内服务端就永远拿不到新地图，传送门会因为"目标地图不存在"而失败。
  provideMap(name, map) { if (this._fallback) this._fallback.provideMap(name, map); }
  get debugServer() { return this._fallback ? this._fallback.debugServer : null; }

  close() {
    this._closedByUs = true;                 // 主动关闭：不要再自动重连
    if (this._fallback) this._fallback.close();
    if (this._ws) { try { this._ws.close(); } catch (e) { /* ignore */ } }
    this._ws = null;
    super.close();
  }
}
