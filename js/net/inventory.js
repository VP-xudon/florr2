// net/inventory.js — 背包与合成（LocalServer 的 mixin）
//
// 为什么是 mixin：这些方法全是"服务器会话状态上的纯逻辑"，没有自己的成员；
// 挂到 LocalServer.prototype 上，方法体里的 this 仍然是服务器实例，与拆之前逐行等价。
// 新增/修改库存规则只改这个文件（别再往 server.js 里加 _inv* 方法）。
//
// 客户端只能发 op、不能自带数量：所有增减在服务端算完，回传【整份】新背包让客户端覆盖镜像。

const InventorySystem = {
  // 客户端只能发 op，不能自带数量：所有增减在这里算完，回传【整份】新背包让客户端覆盖镜像。
  //
  // 【键必须归一成 type.key】：背包的键是 "<type.key>|<rarity>"（如 p1|common），
  // 客户端按 type.key 查库存。但历史数据 / 管理端手填用的是 slug（basic|common）——
  // 同一个键写错一个形式，客户端就永远查不到那张卡（"捡到了但背包里没有"）。
  // 这里在【读】的时候把 slug 形式合并到 type.key 上，老库自动修好，不需要迁移脚本。
  _invNormKey(k) {
    if (typeof k !== 'string') return k;
    const bar = k.indexOf('|');
    if (bar <= 0) return k;
    const head = k.slice(0, bar), tail = k.slice(bar + 1);
    if (typeof PETAL_TYPES === 'undefined') return k;
    const t = PETAL_TYPES.find((x) => x && (x.key === head || x.slug === head));
    return t ? (t.key + '|' + tail) : k;
  },
  _invSnapshot(sess) {
    const o = {};
    const inv = sess ? sess.inventory : this.inventory;
    for (const k in inv) {
      const key = this._invNormKey(k);
      const n = Number(inv[k]) || 0;
      if (!(n > 0)) continue;
      o[key] = (o[key] || 0) + n;      // 同一个卡的两个写法合并成一份
    }
    return o;
  },
  // 调试开关是【用户设置】，运行中随时可能切换，所以这里必须实时读 window.__debug：
  // 缓存成字段的话“开过调试再关掉”会让此后所有扣料/损耗都变成空操作（合成失败看不到消耗）。
  // 无限库存【只】给没有账户体系的场景（静态托管 / 单机调试）。
  // 联机服上管理员也是真实数量 —— 用户口径：管理员背包不能是 ∞。
  _invDebug() {
    if (typeof window === 'undefined') return false;
    if (typeof Account !== 'undefined' && Account.offline) return true;
    return false;
  },
  _invCount(sess, key) {
    if (this._invDebug()) return Infinity;
    if (!sess) return 0;
    const norm = this._invNormKey(key);
    let n = 0;
    for (const raw in sess.inventory) {
      if (this._invNormKey(raw) !== norm) continue;
      const v = Number(sess.inventory[raw]);
      if (Number.isFinite(v) && v > 0) n += Math.floor(v);
    }
    return n;
  },
  _invSet(sess, key, n) {
    if (this._invDebug() || !sess) return;
    const norm = this._invNormKey(key);
    const v = Math.max(0, Math.floor(Number(n) || 0));
    // 同一张卡只保留一个规范 key，旧 slug 别名一并清除，避免下一次读取重复计数。
    for (const raw in sess.inventory) {
      if (raw !== norm && this._invNormKey(raw) === norm) delete sess.inventory[raw];
    }
    if (v > 0) sess.inventory[norm] = v; else delete sess.inventory[norm];
  },
  // 取卡预留：记录"已从背包扣除、尚未进入主/副槽"的数量。
  // 这是可恢复资产，随账户存档持久化；不能静默截断，否则批量 take 会丢卡。
  _takenAdd(sess, key, n) {
    if (!sess || this._invDebug()) return;
    if (!sess.taken) sess.taken = Object.create(null);
    sess.taken[key] = (Number(sess.taken[key]) || 0) + n;
  },
  _takenSub(sess, key, n) {
    if (!sess || this._invDebug() || !sess.taken) return;
    const v = (sess.taken[key] || 0) - n;
    if (v > 0) sess.taken[key] = v; else delete sess.taken[key];
  },

  // 背包权威入口：所有 op 都作用在【指定会话】的库存与待合成状态上。
  invRequest(a, sessId) {
    const sess = this.session(sessId);
    const op = a.op;
    const snap = () => ({ inventory: this._invSnapshot(sess) });
    if (!sess) return Object.assign({ error: 'no session' }, snap());
    // 除只读的 get 外都会改变持久状态：标脏，由服务端定时落库
    if (op !== 'get') this.markDirty(sessId);
    const cnt = (key) => this._invCount(sess, key);
    const set = (key, n) => this._invSet(sess, key, n);
    if (op === 'get') return snap();
    // 卸下全部装载材料：不需要 key，只认服务端记录的 pending。
    if (op === 'unload') {
      const prev = sess.pendingCraft;
      if (prev) {
        set(prev.key, cnt(prev.key) + prev.n);
        sess.pendingCraft = null;
      }
      return snap();
    }
    // 领取结果：同样不需要 key，必须放在下面的 key 校验之前
    if (op === 'takeResult') {
      const r = sess.pendingResult;
      if (r) {
        set(r.key, cnt(r.key) + r.count);
        sess.pendingResult = null;
      }
      return Object.assign({ taken: r ? r.count : 0 }, snap());
    }
    const rawKey = a.key;
    if (typeof rawKey !== 'string' || !rawKey) return Object.assign({ error: 'bad key' }, snap());
    const key = this._invNormKey(rawKey);
    const n = Math.max(1, Math.floor(Number(a.n) || 1));
    const fail = (err) => Object.assign({ error: err }, snap());
    // 数量必须是有限正整数：Infinity（调试模式下 Shift 装全部）会让 craft 的
    // `while (left >= 5)` 永远退不出去，必须在入口就拒掉。
    if (!Number.isFinite(n)) return fail('bad n');

    if (op === 'take') {
      if (cnt(key) < n) return fail('not enough');
      set(key, cnt(key) - n);
      this._takenAdd(sess, key, n);
    } else if (op === 'return' || op === 'add') {
      // 放回背包 = 把"手里那张"还回去。手里没有就不许加 ——
      // 否则改个 op 就能凭空造出 eternal（这是最容易被利用的一个口子）。
      const hand = (sess.taken && sess.taken[key]) || 0;
      if (!this.isAdminSess(sessId) && hand < n) return fail('not owned');
      set(key, cnt(key) + n);
      this._takenSub(sess, key, n);
    } else if (op === 'grant') {
      // 管理员发卡（/give）：唯一允许凭空加数的入口，权限闸门在这里，不在客户端
      if (!this.isAdminSess(sessId)) return fail('no permission');
      set(key, cnt(key) + n);
    } else if (op === 'load') {
      // 装载合成材料：点击时就扣（库存立刻减少）；换卡/叠加先返还上一批。
      // 同种补齐时上一批会被先返还：可用量必须算上它，否则“装载 3 张 + 库存 2 张”
      // 要装 5 张会被误判 not enough（客户端却按补齐显示，表现为点了不扣料、可无限刷）。
      const prev = sess.pendingCraft;
      const refund = (prev && prev.key === key) ? prev.n : 0;
      if (cnt(key) + refund < n) return fail('not enough');
      if (prev) set(prev.key, cnt(prev.key) + prev.n);
      set(key, cnt(key) - n);
      sess.pendingCraft = { key, n };
    } else if (op === 'craft') {
      // 只消费服务端已扣的材料：客户端传来的 n / target 一律不采信。
      const pc = sess.pendingCraft;
      if (!pc) return fail('no pending craft');
      if (pc.key !== key) return fail('key mismatch');
      const m = pc.n;
      const bar = pc.key.indexOf('|');
      const typeKey = bar >= 0 ? pc.key.slice(0, bar) : pc.key;
      const rarity = bar >= 0 ? pc.key.slice(bar + 1) : '';
      const target = (typeof craftTargetOf === 'function') ? craftTargetOf(rarity) : null;
      // 【顺序很重要】先校验再清空：旧版先 `pendingCraft = null` 再判 target，
      // 遇到最高档（eternal 没有下一档）就把整批材料凭空吃掉了 —— 既不结算也不返还。
      if (!target) return fail('bad rarity');
      sess.pendingCraft = null;
      // 教程期间（未完成）合成必定成功（维基：合成概率 100%，引导玩家完成第一次合成）。
      const p = (sess.tutorial && !sess.tutorial.done) ? 1
        : ((typeof CRAFT_CHANCE !== 'undefined' && CRAFT_CHANCE[target] != null) ? CRAFT_CHANCE[target] : 0);
      let left = m, wins = 0, losses = 0;
      while (left >= 5) {   // 失败剩余继续复用，直到不足 5 张
        if (Math.random() < p) { wins++; left -= 5; }
        else { const lose = 1 + Math.floor(Math.random() * 4); losses += lose; left -= lose; }
      }
      // 剩余 1~4 张继续【留在装载槽】（已扣状态），不返还背包：
      // 客户端 st.count = left，卸下时才由 unload 返还，两边始终一致。
      if (left > 0) sess.pendingCraft = { key: pc.key, n: left };
      const tk = typeKey + '|' + target;
      // 旧结果若还没拿下：被替下这一刻才真正入包（用户口径）。
      if (sess.pendingResult) {
        const old = sess.pendingResult;
        set(old.key, cnt(old.key) + old.count);
      }
      // 新结果先挂在服务端，等玩家点结果卡 / 被下一拨替下才计入 inventory。
      sess.pendingResult = wins > 0 ? { key: tk, count: wins } : null;
      // 全服广播：Super / Eternal 这种"里程碑"成品要所有人看见（颜色 = 结果稀有度色）。
      if (wins > 0 && (target === 'super' || target === 'eternal')) {
        this._announceCraft(typeKey, target, sess);
      }
      return Object.assign({ wins, losses, left, target }, snap());
    } else {
      return fail('unknown op');
    }
    return snap();
  }
};

if (typeof LocalServer !== 'undefined') Object.assign(LocalServer.prototype, InventorySystem);
