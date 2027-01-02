// net/account.js — 账户状态 <-> 会话状态（LocalServer 的 mixin）
//
// 服务端只认【账户】里的数据：入服时把账户存档灌进会话（applyAccount），
// 出服/定时落库时再把会话抽成一份纯数据（serializeSession）。
// 客户端上报的任何初始状态都不参与 —— 它只负责把存档渲染出来。
//
// 这里不碰数据库：Node 端把 serializeSession 的结果写进 SQLite，
// 单机（LocalNet）没有数据库，这些方法就是纯内存操作。

const AccountSystem = {
  // 教程步骤 id（与客户端 js/tutorial.js、server/db.js 的 TUTORIAL_STEPS 同一份清单）
  TUTORIAL_STEPS: ['start', 'ach0', 'ach1', 'ach2', 'ach3', 'ach4', 'ach6', 'ach7', 'ach8', 'ach9', 'done'],

  // 归一化教程进度：非法步骤回退 'start'；'done' 与 done=true 等价。
  _normTutorial(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const list = this.TUTORIAL_STEPS || [];
    const step = (typeof raw.step === 'string' && list.indexOf(raw.step) >= 0) ? raw.step : 'start';
    const done = !!raw.done || step === 'done';
    return { step: done ? 'done' : step, done };
  },

  // 空存档判定（与 server/db.js 的 isFreshAccountState 同一口径）：
  // 库里没有教程记录时，新账户从 start 开始，老账户视为已完成教程。
  _isFreshAccountState(st, acc) {
    if (acc && ((Number(acc.level) || 1) > 1 || (Number(acc.xp) || 0) > 0)) return false;
    if (!st || typeof st !== 'object') return true;
    const hasKeys = (o) => !!o && typeof o === 'object' && Object.keys(o).length > 0;
    if (hasKeys(st.inventory) || hasKeys(st.taken) || hasKeys(st.dex) || hasKeys(st.talents)) return false;
    if (Array.isArray(st.slots) && st.slots.some((c) => c)) return false;
    if (Array.isArray(st.subSlots) && st.subSlots.some((c) => c)) return false;
    if (Array.isArray(st.invBar) && st.invBar.length) return false;
    if (Array.isArray(st.backpack) && st.backpack.length) return false;
    if (st.pendingCraft || st.pendingResult) return false;
    return true;
  },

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
    // 基础血量上限按等级算（客户端模板可能带着旧天赋放大后的 maxHp，
    // 不能拿它当 baseMaxHp，否则恢复 Health 天赋时会按倍率再乘一遍）。
    if (p && typeof flowerBaseHpForLevel === 'function') p.baseMaxHp = flowerBaseHpForLevel(p.level);

    const st = (acc.state && typeof acc.state === 'object') ? acc.state : null;
    // 库版本号：写库时作为乐观锁的期望值（见 server.js 的 flushSession）。
    sess.stateRev = Number(acc.rev) || 0;
    // 重新灌入存档时保留未入槽的取卡预留；签名从权威槽位重建。
    sess.slotSig = '';
    let repairedState = false;
    // 教程进度：存档里有就用存档；没有记录时新账户（空存档）从 start 开始，老账户视为已完成。
    const prevTutorial = sess.tutorial ? (sess.tutorial.step + '|' + (sess.tutorial.done ? 1 : 0)) : '';
    const tutRaw = st && st.tutorial;
    sess.tutorial = tutRaw
      ? (this._normTutorial(tutRaw) || { step: 'start', done: false })
      : (this._isFreshAccountState(st, acc) ? { step: 'start', done: false } : { step: 'done', done: true });
    if ((sess.tutorial.step + '|' + (sess.tutorial.done ? 1 : 0)) !== prevTutorial) repairedState = true;
    if (st) {
      const normKey = (k) => (typeof this._invNormKey === 'function' ? this._invNormKey(String(k)) : String(k));
      const restoreCounts = (src, normalize) => {
        const out = Object.create(null);
        if (!src || typeof src !== 'object') return out;
        for (const raw of Object.keys(src)) {
          const n = Math.floor(Number(src[raw]));
          if (!Number.isFinite(n) || n <= 0) continue;
          const key = normalize(raw);
          if (!key) continue;
          if (key !== raw || Object.prototype.hasOwnProperty.call(out, key)) repairedState = true;
          out[key] = (out[key] || 0) + n;
        }
        return out;
      };
      sess.inventory = restoreCounts(st.inventory, normKey);
      sess.taken = restoreCounts(st.taken, normKey);
      // 天赋先恢复并重算，再由同一 slotCount 口径决定可用槽数。
      sess.talents = {};
      if (st.talents && typeof st.talents === 'object' && typeof Talents !== 'undefined') {
        for (const k of Object.keys(st.talents)) {
          const t = Talents.byKey(k);
          if (!t) continue;
          const v = Math.max(0, Math.min(t.tiers.length, Math.floor(Number(st.talents[k])) || 0));
          if (v > 0) sess.talents[k] = v;
        }
      }
      // 天赋 loadouts（1-5）：逐槽恢复（同样的 key/level 校验）
      sess.talentLoadout = Math.max(0, Math.min(4, Math.floor(Number(st.talentLoadout)) || 0));
      sess.talentLoadouts = [null, null, null, null, null];
      if (Array.isArray(st.talentLoadouts)) {
        for (let i = 0; i < 5; i++) {
          const src = st.talentLoadouts[i];
          if (!src || typeof src !== 'object' || typeof Talents === 'undefined') continue;
          const out = {};
          for (const k of Object.keys(src)) {
            const t = Talents.byKey(k);
            if (!t) continue;
            const v = Math.max(0, Math.min(t.tiers.length, Math.floor(Number(src[k])) || 0));
            if (v > 0) out[k] = v;
          }
          sess.talentLoadouts[i] = out;
        }
      }
      // 老存档没有 loadouts 字段：把当前天赋当作槽 1
      if (!sess.talentLoadouts[sess.talentLoadout]) {
        sess.talentLoadouts[sess.talentLoadout] = Object.assign({}, sess.talents);
      }
      if (p) p.talents = sess.talents;
      if (p && typeof p.recompute === 'function') p.recompute();

      // 槽位外的旧装备不能静默截掉或继续偷偷参与战斗：逐张退入规范库存，保持总量守恒。
      const cards = (arr, len) => {
        if (!Array.isArray(arr) || !arr.length) return null;
        const out = arr.map((c) => (c ? this._cardFromWire(c) : null));
        const cap = Math.max(0, Number(len) || 0);
        if (out.length > cap) {
          for (let i = cap; i < out.length; i++) {
            const raw = arr[i];
            const key = raw && ((raw.type && raw.type.key) || raw.key);
            const rarity = raw && raw.rarity;
            if (key && rarity) {
              const invKey = normKey(String(key) + '|' + String(rarity));
              sess.inventory[invKey] = (sess.inventory[invKey] || 0) + 1;
              repairedState = true;
            }
          }
        }
        while (out.length < cap) out.push(null);
        return out.slice(0, cap);
      };
      const slotN = p ? ((typeof slotCount === 'function') ? slotCount(p) : p.slots.length) : 0;
      const slots = cards(st.slots, slotN);
      if (slots && p) {
        p.slots = slots;
        p.recompute();
        // 载入存档不是换卡：按存档槽位重建装填（不带换卡缓冲）
        if (typeof p._initReloads === 'function') p._initReloads();
      }
      const sub = cards(st.subSlots, slotN || (p ? p.subSlots.length : 0));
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
      const pendingKey = (v) => v && v.key ? normKey(String(v.key)) : '';
      sess.pendingCraft = (st.pendingCraft && st.pendingCraft.key)
        ? { key: pendingKey(st.pendingCraft), n: Math.max(1, Math.floor(Number(st.pendingCraft.n) || 1)) } : null;
      sess.pendingResult = (st.pendingResult && st.pendingResult.key)
        ? { key: pendingKey(st.pendingResult), count: Math.max(1, Math.floor(Number(st.pendingResult.count) || 1)) } : null;
    } else {
      sess.taken = Object.create(null);
    }
    if (p) p.talents = sess.talents || Object.create(null);
    if (p) {
      // 存档里的 level/xp 可能互相不自洽（管理端直接写库、老存档字段漂移），
      // 统一过 LevelMath 拉齐：等级升到经验撑得住的最高级，余量留在 xp。
      const n = LevelMath.normalizeLevelXp(acc.level, acc.xp);
      p.level = n.level;
      p.xp = n.xp;
      p.xpNext = n.xpNext;
    }
    // 等级与天赋都就位后再重算：基础生命/体伤按等级成长，天赋倍率与装备加成叠在同一入口。
    if (p && typeof p.recompute === 'function') p.recompute();
    if (p) {
      // 血量上限按【等级基础血量 × Health 倍率 + Soil】对齐，避免模板里旧的 maxHp 与天赋重复叠乘。
      const baseHp = (p.baseMaxHp > 0)
        ? p.baseMaxHp
        : ((typeof flowerBaseHpForLevel === 'function') ? flowerBaseHpForLevel(p.level) : FLOWER_BASE_HP);
      const targetMax = (baseHp * (p.talentHpMul || 1) + (p.soilHp || 0))
        * (1 + (p.relicPerc || 0)) * (p.spongeK || 1);
      if (targetMax > 0 && Math.abs(p.maxHp - targetMax) > 0.01) {
        const ratio = (p.maxHp > 0) ? Math.max(0, Math.min(1, p.hp / p.maxHp)) : 1;
        p.maxHp = targetMax;
        p.hp = Math.min(targetMax, ratio * targetMax);
      }
    }
    sess.dirty = false;
    if (repairedState && typeof this.markDirty === 'function') this.markDirty(sessId);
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
    const taken = {};
    for (const k in (sess.taken || {})) {
      const n = Math.floor(Number(sess.taken[k]));
      if (Number.isFinite(n) && n > 0) taken[k] = n;
    }
    return {
      name: sess.name,
      isAdmin: !!sess.isAdmin,
      level: p ? (p.level || 1) : 1,
      xp: p ? (p.xp || 0) : 0,
      state: {
        inventory: inv,
        taken,
        slots: p && Array.isArray(p.slots) ? p.slots.map(card) : [],
        subSlots: p && Array.isArray(p.subSlots) ? p.subSlots.map(card) : [],
        invBar: p && Array.isArray(p.invBar) ? p.invBar.map(card).filter(Boolean) : [],
        backpack: p && Array.isArray(p.backpack) ? p.backpack.map(card).filter(Boolean) : [],
        dex: this._dexWire(sess),
        pendingCraft: sess.pendingCraft || null,
        pendingResult: sess.pendingResult || null,
        // 天赋只存"买到第几级"；TP 是派生值，不落库（见 js/net/talents.js 的注释）
        talents: sess.talents || {},
        talentLoadout: sess.talentLoadout | 0,
        talentLoadouts: (Array.isArray(sess.talentLoadouts) ? sess.talentLoadouts : []).map((x) => (x ? Object.assign({}, x) : null)),
        // 新手教程进度（换设备 / 重连 / 判新账户都靠它）
        tutorial: sess.tutorial ? { step: sess.tutorial.step, done: !!sess.tutorial.done } : null,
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
