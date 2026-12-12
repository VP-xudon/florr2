// net/account.js — 账户状态 <-> 会话状态（LocalServer 的 mixin）
//
// 服务端只认【账户】里的数据：入服时把账户存档灌进会话（applyAccount），
// 出服/定时落库时再把会话抽成一份纯数据（serializeSession）。
// 客户端上报的任何初始状态都不参与 —— 它只负责把存档渲染出来。
//
// 这里不碰数据库：Node 端把 serializeSession 的结果写进 SQLite，
// 单机（LocalNet）没有数据库，这些方法就是纯内存操作。

const AccountSystem = {
  // 账户摘要（id/name/kind/isAdmin/level/xp/state）灌进一个已存在的会话。
  // 必须在 addSession 之后调用：addSession 已经建好玩家实体与初始装备，
  // 这里只做"用存档覆盖初始值"。
  applyAccount(sessId, acc) {
    const sess = this.session(sessId);
    if (!sess || !acc) return null;
    const p = sess.player;
    sess.accountId = acc.id || 0;
    sess.accountKind = acc.kind || 'guest';
    sess.isAdmin = !!acc.isAdmin;
    sess.name = acc.name || sess.name;
    if (p) p.name = sess.name;
    // 权限位挂在玩家上：指令判定（chat-server.js）与快照都读它
    if (p) p.isAdmin = sess.isAdmin;

    const st = (acc.state && typeof acc.state === 'object') ? acc.state : null;
    // 库版本号：写库时作为乐观锁的期望值（见 server.js 的 flushSession）。
    sess.stateRev = Number(acc.rev) || 0;
    // 存档覆盖装备后，take 台账与槽位签名都失效了，必须重置
    sess.taken = Object.create(null);
    sess.slotSig = '';
    if (st) {
      // 存档里"空槽位"是有效状态：玩家把花瓣全卸了就该还原成空，不能退回初始装备，
      // 否则每次重新入服都会白送一套初始花瓣（旧存档没有 state 才会走到 st === null 分支）。
      const cards = (arr, len) => {
        if (!Array.isArray(arr) || !arr.length) return null;
        const out = arr.map((c) => (c ? this._cardFromWire(c) : null));
        // 槽位数量随调试模式变化：以当前槽位数为准，缺的补 null、多的截掉
        if (!len) return out;
        while (out.length < len) out.push(null);
        return out.slice(0, len);
      };
      const slots = cards(st.slots, p ? p.slots.length : 0);
      if (slots && p) { p.slots = slots; p.recompute(); }
      const sub = cards(st.subSlots, p ? p.subSlots.length : 0);
      if (sub && p) p.subSlots = sub;
      if (p && Array.isArray(st.invBar)) p.invBar = st.invBar.map((c) => (c ? this._cardFromWire(c) : null)).filter(Boolean);
      if (p && Array.isArray(st.backpack)) p.backpack = st.backpack.map((c) => (c ? this._cardFromWire(c) : null)).filter(Boolean);
      // 图鉴：一人一份，跟账户存档一起走（不落本地内存）。
      sess.dex = Object.create(null);
      if (st.dex && typeof st.dex === 'object') {
        for (const id of Object.keys(st.dex)) {
          const arr = Array.isArray(st.dex[id]) ? st.dex[id] : [];
          const set = new Set(arr.filter((r) => typeof r === 'string'));
          if (set.size) sess.dex[id] = set;
        }
      }
      if (st.inventory && typeof st.inventory === 'object') {
        sess.inventory = Object.create(null);
        for (const k of Object.keys(st.inventory)) {
          const n = Math.floor(Number(st.inventory[k]));
          if (Number.isFinite(n) && n > 0) sess.inventory[k] = n;
        }
      }
      // 合成槽：键是 "petalKey|rarity"，与 invRequest 里的格式一致
      sess.pendingCraft = (st.pendingCraft && st.pendingCraft.key)
        ? { key: String(st.pendingCraft.key), n: Math.max(1, Math.floor(Number(st.pendingCraft.n) || 1)) } : null;
      sess.pendingResult = (st.pendingResult && st.pendingResult.key)
        ? { key: String(st.pendingResult.key), count: Math.max(1, Math.floor(Number(st.pendingResult.count) || 1)) } : null;
      // 天赋：{ key: level }。非法值在这里就截掉（库里的脏数据不该进运行时），
      // 上限按天赋表自己的 tiers 长度，不写死数字。
      sess.talents = {};
      if (st.talents && typeof st.talents === 'object') {
        for (const k of Object.keys(st.talents)) {
          if (typeof Talents === 'undefined') break;
          const t = Talents.byKey(k);
          if (!t) continue;
          const v = Math.max(0, Math.min(t.tiers.length, Math.floor(Number(st.talents[k])) || 0));
          if (v > 0) sess.talents[k] = v;
        }
      }
      if (p) p.talents = sess.talents;
      if (p && typeof p.recompute === 'function') p.recompute();   // 天赋影响血量/伤害，必须重算
    }
    if (p) {
      // 存档里的 level/xp 可能互相不自洽（管理端直接写库、老存档字段漂移），
      // 统一过 LevelMath 拉齐：等级升到经验撑得住的最高级，余量留在 xp。
      const n = LevelMath.normalizeLevelXp(acc.level, acc.xp);
      p.level = n.level;
      p.xp = n.xp;
      p.xpNext = n.xpNext;
    }
    sess.dirty = false;
    return sess;
  },

  // 图鉴的线上形态：{ mobId: [rarity, ...] }（Set 不能直接 JSON 序列化）
  _dexWire(sess) {
    const out = {};
    const src = sess && sess.dex;
    if (!src) return out;
    for (const id of Object.keys(src)) {
      const set = src[id];
      if (set && set.size) out[id] = Array.from(set);
    }
    return out;
  },

  // 会话 -> 纯数据（可 JSON 序列化）。服务端拿它写库，客户端拿它重建界面。
  serializeSession(sessId) {
    const sess = this.session(sessId);
    if (!sess) return null;
    const p = sess.player;
    const card = (c) => (c && c.type && c.type.key) ? { key: c.type.key, rarity: c.rarity } : null;
    const inv = {};
    for (const k in sess.inventory) {
      const n = Math.floor(Number(sess.inventory[k]));
      if (Number.isFinite(n) && n > 0) inv[k] = n;
    }
    return {
      name: sess.name,
      isAdmin: !!sess.isAdmin,
      level: p ? (p.level || 1) : 1,
      xp: p ? (p.xp || 0) : 0,
      state: {
        inventory: inv,
        slots: p && Array.isArray(p.slots) ? p.slots.map(card) : [],
        subSlots: p && Array.isArray(p.subSlots) ? p.subSlots.map(card) : [],
        invBar: p && Array.isArray(p.invBar) ? p.invBar.map(card).filter(Boolean) : [],
        backpack: p && Array.isArray(p.backpack) ? p.backpack.map(card).filter(Boolean) : [],
        dex: this._dexWire(sess),
        pendingCraft: sess.pendingCraft || null,
        pendingResult: sess.pendingResult || null,
        // 天赋只存"买到第几级"；TP 是派生值，不落库（见 js/net/talents.js 的注释）
        talents: sess.talents || {},
      },
    };
  },

  // 标脏：由会改变持久状态的入口调用（背包 op / 装备变化 / 升级）。
  // 服务端接上库时【立刻写穿】（同一 tick 内的多次修改合并成一次写），
  // 这样"客户端拿到的背包"永远等于"库里存的那份"，内存里不会留着比库更新的副本。
  markDirty(sessId) {
    const sess = this.session(sessId);
    if (!sess) return;
    sess.dirty = true;
    if (typeof this.flushDirty !== 'function' || this._flushQueued) return;
    this._flushQueued = true;
    const run = () => { this._flushQueued = false; this.flushDirty(); };
    if (typeof queueMicrotask === 'function') queueMicrotask(run);
    else setTimeout(run, 0);
  },

  markAllDirty() {
    for (const s of this.sessions.values()) s.dirty = true;
  },

  // 权限判定：账户体系关闭（单机 LocalNet / python -m http.server）时默认管理员，
  // 那是开发用沙盒；一旦接上账户库（server.js 设 accountsEnabled = true），
  // 就只有账户上的 is_admin 说话。
  //
  // 【必须实时判定，不能读缓存】：管理员名单在 config.json 里，改完下次请求就生效
  // （createAdminIds 按 mtime 重读）。以前这里读 p.isAdmin —— 那是【建会话那一刻】的
  // 快照，撤权之后在线玩家照样能 /give、/summon、往全服喊话，直到他自己掉线重连才失效。
  // 现在优先用 server.js 注入的 adminCheck（同一个 isAdminId 权威判定），
  // 没有注入时才退回缓存值（单机沙盒 / 老调用方）。
  isAdminSess(sessId) {
    if (!this.accountsEnabled) {
      const p0 = this._playerOf(sessId);
      return !!p0;                     // 沙盒：有玩家就是管理员（与以前一致）
    }
    const sess = this.session(sessId);
    const p = sess && sess.player;
    if (!p) return false;
    // 【实时回调的取法】：优先本世界自己的，其次问总线（WorldSet）。
    // 为什么两条都要：server.js 是"先建 WorldSet、注入回调、再 addWorld"，
    // 正常情况下本世界那份就够；但任何以后新增的建图路径（懒加载、动态加图）
    // 只要忘了转发，总线这份还能兜住 —— 单点漏配不会直接变成"所有人掉权限"。
    const check = (typeof this.adminCheck === 'function') ? this.adminCheck
      : ((this.bus && typeof this.bus.adminCheck === 'function') ? this.bus.adminCheck : null);
    // 【缺失即拒绝】：没有实时判定就不能退回缓存的 p.isAdmin ——
    // 那正是"撤权不生效"的成因（整改计划 §15.2-1）。宁可让管理员立刻发现注入漏了，
    // 也不能静默放行一个已经被撤销权限的人。
    if (!check || sess.accountId == null) return false;
    return !!check(sess.accountId);
  },
};

if (typeof LocalServer !== 'undefined') Object.assign(LocalServer.prototype, AccountSystem);
