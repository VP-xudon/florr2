// js/net/talents.js — 天赋系统（服务端权威）
//
// 挂在 LocalServer 上（与 AccountSystem 同一个 mixin 模式），所有"能不能买 / 花多少 /
// 退多少"都在服务端算，客户端只负责显示。改过的客户端发一条 buy 也只能按这里的规则走。
//
// 【存档只存"买到第几级"】：sess.talents = { key: level }，随账户存档走
// （serializeSession 的 state.talents / applyAccount 灌回）。
// TP 不存 —— 它是派生值（累计获得 - 已花）。存了就会和等级/天赋表脱钩，
// 出现"等级掉了 TP 还在"这种对不上的状态。
'use strict';

// 升到 level 级时【这一级】发多少 TP（wiki 口径）：
//   个位 0（整十）-> 10；个位 5 -> 2；其余 -> 1。
// 注意顺序：整十数优先判，否则 10 会被"个位不是 5"先吃掉。
function tpGainAtLevel(level) {
  const l = Math.floor(Number(level) || 0);
  if (l <= 0) return 0;
  if (l % 10 === 0) return 10;
  if (l % 10 === 5) return 2;
  return 1;
}

// 从 1 级累计到 level 级一共发了多少 TP（含 level 这一级）。
// 用公式而不是纯循环：管理端可以给几万级，纯循环会卡住主线程。
//   每 10 级里有：1 个整十(+10) + 1 个 x5(+2) + 8 个普通(+1) = 20 TP
function talentPointsForLevel(level) {
  const l = Math.max(0, Math.floor(Number(level) || 0));
  if (l <= 0) return 0;
  const full = Math.floor(l / 10);          // 完整 10 级段数
  let tp = full * 20;
  for (let i = full * 10 + 1; i <= l; i++) tp += tpGainAtLevel(i);   // 余数最多 9 级
  return tp;
}

// 【本地静态测试模式默认赠送 TP】：纯静态托管（python -m http.server，连不上联机服时
// 回退 LocalNet）没有账户库，accountsEnabled 恒为 false —— 这种沙盒默认白送 1000 TP，
// 方便直接测试全部天赋；联机服（server.js 把 accountsEnabled 设为 true）不享受，
// 仍严格按等级发放（tpGainAtLevel / talentPointsForLevel）。
const LOCAL_TEST_TALENT_POINTS = 1000;

const TalentSystem = {
  // 当前已买的等级表（缺省 = 全 0）。返回新对象，调用方随便改。
  talentLevels(sessId) {
    const sess = this.session(sessId);
    const src = (sess && sess.talents) || {};
    const out = {};
    if (typeof Talents === 'undefined') return out;
    for (const t of Talents.list) {
      const v = Math.max(0, Math.min(t.tiers.length, Math.floor(Number(src[t.key]) || 0)));
      if (v > 0) out[t.key] = v;
    }
    return out;
  },

  // 累计获得的 TP（按当前等级实时算 —— 管理端给等级、掉级都会立刻反映）。
  // 本地静态测试模式（!accountsEnabled = LocalNet 沙盒）额外赠送 1000 TP。
  talentPoints(sessId) {
    const sess = this.session(sessId);
    const lv = (sess && sess.player && sess.player.level) || 1;
    const base = talentPointsForLevel(lv);
    return this.accountsEnabled ? base : base + LOCAL_TEST_TALENT_POINTS;
  },

  // 已经花掉的 TP（= 每个已买天赋的逐级花费之和）
  talentSpent(sessId) {
    if (typeof Talents === 'undefined') return 0;
    const lv = this.talentLevels(sessId);
    let sum = 0;
    for (const k of Object.keys(lv)) sum += Talents.costBetween(k, 0, lv[k]);
    return sum;
  },

  // 可用 TP（唯一口径：获得 - 已花，永不为负）
  talentAvailable(sessId) {
    return Math.max(0, this.talentPoints(sessId) - this.talentSpent(sessId));
  },

  // 买/升到 targetLevel（1..maxLevel）。返回 { ok, bought, cost, level } 或 { ok:false, error }。
  // 规则（wiki 口径）：可以一次买多级，逐级累加花费；每一级都要前置满足。
  talentsBuy(sessId, key, targetLevel) {
    if (typeof Talents === 'undefined') return { ok: false, error: 'no_data' };
    const sess = this.session(sessId);
    if (!sess) return { ok: false, error: 'no_sess' };
    const t = Talents.byKey(key);
    if (!t) return { ok: false, error: 'bad_key' };
    if (t.disabled) return { ok: false, error: 'disabled' };   // 暂未实装的天赋（如 Duplicator）强制锁定
    const cur = this.talentLevels(sessId);
    const from = cur[key] | 0;
    const to = Math.max(0, Math.min(t.tiers.length, Math.floor(Number(targetLevel) || 0)));
    if (to <= from) return { ok: false, error: 'no_change' };
    // 【自动连带前置】（wiki：长按一个天赋会把它以及所有前置一起解锁，只要 TP 够）。
    // 递归把目标级升上去：每级的前置（含同天赋上一级、跨天赋前置）不满足就一并升到所需等级。
    // work 是渐进副本 —— 同天赋上一级是本次购买过程中才满足的。
    const work = Object.assign({}, cur);
    const raise = (k, lv) => {
      const tt = Talents.byKey(k);
      if (!tt) return false;
      const curLv = work[k] | 0;
      if (lv <= curLv) return true;
      for (let l = curLv + 1; l <= lv; l++) {
        const tier = Talents.tier(k, l);
        if (!tier) return false;
        if (tier.req && !raise(tier.req.key, tier.req.level)) return false;
        work[k] = l;
      }
      return true;
    };
    if (!raise(key, to)) return { ok: false, error: 'need_prereq' };
    // 总花费 = 所有被提升的天赋的逐级花费之和
    let cost = 0;
    for (const k of Object.keys(work)) {
      const a = cur[k] | 0, b = work[k] | 0;
      if (b > a) cost += Talents.costBetween(k, a, b);
    }
    if (cost > this.talentAvailable(sessId)) return { ok: false, error: 'no_tp' };
    this._applyTalents(sessId, work);
    return { ok: true, bought: to - from, cost, level: to };
  },

  // 退一级（wiki：点已解锁的天赋就是 refund）。
  // 【级联】依赖它的天赋必须一起退 —— 否则会出现"前置没了但后继还在"的非法状态。
  talentsRefund(sessId, key) {
    if (typeof Talents === 'undefined') return { ok: false, error: 'no_data' };
    const t = Talents.byKey(key);
    if (!t) return { ok: false, error: 'bad_key' };
    const cur = this.talentLevels(sessId);
    const cur0 = cur[key] | 0;
    if (cur0 <= 0) return { ok: false, error: 'not_bought' };
    cur[key] = cur0 - 1;
    if (cur[key] <= 0) delete cur[key];
    // 级联：反复扫，直到没有"前置不满足"的天赋为止（依赖链最多 3 层，循环很少）
    const dropped = [];
    for (let pass = 0; pass < 8; pass++) {
      let changed = false;
      for (const k of Object.keys(cur)) {
        for (let l = cur[k]; l >= 1; l--) {
          if (!Talents.reqMet(k, l, cur)) { cur[k] = l - 1; changed = true; }
          else break;
        }
        if (!cur[k] || cur[k] <= 0) { delete cur[k]; if (k !== key) dropped.push(k); }
      }
      if (!changed) break;
    }
    this._applyTalents(sessId, cur);
    return { ok: true, level: cur[key] | 0, dropped };
  },

  // 全部重置（右下角 reset 按钮）：清空 = 全额退回（TP 是派生值，清空即回到"获得"）
  talentsReset(sessId) {
    this._applyTalents(sessId, {});
    return { ok: true };
  },

  // 切换天赋 loadout（官方界面右侧 1-5 按钮，wiki：clicking will load that specific
  // talent loadout, based on what the player has purchased）。
  // 自动保存：切换前把当前等级写回旧槽；目标槽（可能为空 = 全部退回）灌进 sess.talents。
  // 目标槽必须仍然合法（前置满足 + 花费 <= 累计获得 TP），否则拒绝 —— 防止改表/降级后出现负 TP。
  talentsLoadout(sessId, index) {
    const sess = this.session(sessId);
    if (!sess) return { ok: false, error: 'no_sess' };
    const idx = Math.floor(Number(index));
    if (!(idx >= 0 && idx < 5)) return { ok: false, error: 'bad_index' };
    const cur = sess.talentLoadout | 0;
    if (idx === cur) return { ok: true, active: idx };
    if (!Array.isArray(sess.talentLoadouts)) sess.talentLoadouts = [null, null, null, null, null];
    // 1) 自动保存当前槽
    sess.talentLoadouts[cur] = Object.assign({}, sess.talents || {});
    // 2) 校验目标槽
    const target = sess.talentLoadouts[idx] || {};
    const lv = {};
    if (typeof Talents !== 'undefined') {
      for (const k of Object.keys(target)) {
        const t = Talents.byKey(k);
        if (!t) continue;
        const v = Math.max(0, Math.min(t.tiers.length, Math.floor(Number(target[k])) || 0));
        if (v > 0) lv[k] = v;
      }
      for (const k of Object.keys(lv)) {
        for (let l = 1; l <= lv[k]; l++) {
          if (!Talents.reqMet(k, l, lv)) return { ok: false, error: 'bad_loadout' };
        }
      }
      let cost = 0;
      for (const k of Object.keys(lv)) cost += Talents.costBetween(k, 0, lv[k]);
      if (cost > this.talentPoints(sessId)) return { ok: false, error: 'bad_loadout' };
    }
    sess.talentLoadout = idx;
    this._applyTalents(sessId, lv);
    return { ok: true, active: idx };
  },

  // 写回存档 + 通知客户端。所有改动都走这一个出口（别处不要直接改 sess.talents）。
  _applyTalents(sessId, levels) {
    const sess = this.session(sessId);
    if (!sess) return;
    sess.talents = levels || {};
    // 当前槽始终与 sess.talents 同步（自动保存：切槽/买/退/重置都会写回当前槽）
    if (!Array.isArray(sess.talentLoadouts)) sess.talentLoadouts = [null, null, null, null, null];
    const act = Math.max(0, Math.min(4, sess.talentLoadout | 0));
    sess.talentLoadout = act;
    sess.talentLoadouts[act] = Object.assign({}, sess.talents);
    const p = sess.player;
    if (p) {
      const oldDup = p.talentDuplicator | 0;
      p.talents = sess.talents;
      // 天赋影响 recompute 的字段（血量/伤害/距离/视野/转速…），必须立刻重算，
      // 否则要等下一次换装才生效。
      if (typeof p.recompute === 'function') p.recompute();
      // Duplicator 等级变化：所有槽重新装载（_syncPetals 会把旧实体退场，按新子体数重新生成）
      if ((p.talentDuplicator | 0) !== oldDup && typeof p._initReloads === 'function') {
        p._initReloads();
      }
      // 【Loadout 即时加槽】：天赋等级一变，主槽/副槽数组立刻按新数量补齐。
      // 只增不减（缩小会把已装备的卡丢掉，那是有损操作）。
      // 客户端在 Game._resizeSlots 里有同一份逻辑，两边口径一致。
      const n = (typeof slotCount === 'function') ? slotCount(p) : 0;
      if (n > 0) {
        const grow = (arr) => {
          const out = Array.isArray(arr) ? arr.slice() : [];
          while (out.length < n) out.push(null);
          return out;
        };
        if (!Array.isArray(p.slots) || p.slots.length < n) p.slots = grow(p.slots);
        if (!Array.isArray(p.subSlots) || p.subSlots.length < n) p.subSlots = grow(p.subSlots);
      }
    }
    if (typeof this.markDirty === 'function') this.markDirty(sessId);
    if (typeof this.talentsPush === 'function') this.talentsPush(sessId);
  },

  // 给客户端的摘要（UI 全用它，不再自己算 TP）
  talentsInfo(sessId) {
    const s = this.session(sessId);
    const lds = (s && Array.isArray(s.talentLoadouts)) ? s.talentLoadouts : [];
    return {
      levels: this.talentLevels(sessId),
      tp: this.talentPoints(sessId),
      spent: this.talentSpent(sessId),
      available: this.talentAvailable(sessId),
      level: (s && s.player && s.player.level) || 1,
      active: (s && (s.talentLoadout | 0)) || 0,
      loadouts: [0, 1, 2, 3, 4].map((i) => !!(lds[i] && Object.keys(lds[i]).length)),
    };
  },
};

if (typeof LocalServer !== 'undefined') Object.assign(LocalServer.prototype, TalentSystem);
