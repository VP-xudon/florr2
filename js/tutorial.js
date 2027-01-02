// tutorial.js — 新手教程（按官方 Tutorial 步骤链还原）
//
// 【形态】依据官方维基「教程」条目：
//   · 画面顶部一个提示框（主提示 + 无标题副提示显示在下方；主提示里的 <s val="x"> / <n/> 由本文件渲染）；
//   · 需要点击/操作的按钮或元素旁边，用【大小不断变化的白色边框（白色光圈）】标注
//     （样式与合成按钮就绪态的白色脉冲一致：纯白边框 + box-shadow 扩散，不用任何渐变）；
//   · 步骤链：start → ach0 → ach1 → ach2 → ach3 → ach4 → ach6 → ach7 → ach8 → ach9。
//     start 没有 Next 按钮与副提示（点 Ready 入服即完成）；ach9 是结束语，按钮为 Done；
//     其余步骤完成条件达成后出现 Next 按钮（Tutorial/Next），点击进入下一步。
//   · 副提示：不在游戏内（主界面）→ MustBeInGame + 白框标 Ready 按钮；
//     角色死亡 → MustBeAlive + 白框标放弃游戏（左上角退出）按钮。
//
// 【进度】本地存 localStorage（官方键名 florrio_tutorial）；在线账户同时通过既有 req 通道
//   上报到会话（sess.tutorial，随账户存档落库，见 net/account.js 与 server/db.js）。
//   离线沙盒（python -m http.server）没有账户库：以 localStorage 为准，入服后推给进程内服务端。
//
// 【新账户开局】未完成教程时，服务端/本地单机都把初始世界设为 training_grounds；
//   完成教程后下次入服回到默认世界 garden（见 server.js join / net/client.js LocalNet.join）。
'use strict';

const Tutorial = {
  STEPS: ['start', 'ach0', 'ach1', 'ach2', 'ach3', 'ach4', 'ach6', 'ach7', 'ach8', 'ach9'],
  STORAGE_KEY: 'florrio_tutorial',

  game: null,
  step: 'start',
  done: false,
  _raf: 0,
  _lastT: 0,
  _condDone: false,
  _hintEl: null,
  _textEl: null,
  _subEl: null,
  _actEl: null,
  _nextBtn: null,
  _doneBtn: null,
  _ringEl: null,
  _lastHintSig: '',
  _lastPushSig: '',
  _hintResizeT: 0,
  _lastPick: null,
  // 各步骤的基准值（进入步骤时记录）
  _moveAcc: 0,
  _lastPos: null,
  _sigBase: '',
  _talBase: 0,

  // ---------------- 初始化 ----------------
  init(game) {
    if (this._raf) return;
    this.game = game || (typeof window !== 'undefined' ? window.__game : null);
    this._loadLocal();
    this._buildDom();
    this._enterStep(this.step);
    // 账户身份变化（登录/退登/换号）：重新按新账户的教程进度对齐
    if (typeof Account !== 'undefined' && Account.onChange) {
      Account.onChange(() => this.syncAccount());
    }
    this._lastT = 0;
    const loop = (now) => {
      this._raf = requestAnimationFrame(loop);
      if (!this._lastT) { this._lastT = now; return; }
      const dt = Math.min(0.1, Math.max(0, (now - this._lastT) / 1000));
      this._lastT = now;
      try { this._update(dt); } catch (e) { /* 教程表现失败不能拖垮主循环 */ }
    };
    this._raf = requestAnimationFrame(loop);
  },

  active() { return !this.done && this.step !== 'done'; },

  // 初始地图：教程未完成 -> 训练场；已完成 -> 默认花园（仅本地单机读取）
  startMap() { return this.active() ? 'training_grounds' : 'garden'; },

  _validStep(s) { return s === 'done' || this.STEPS.indexOf(s) >= 0; },

  _loadLocal() {
    let raw = null;
    try { raw = localStorage.getItem(this.STORAGE_KEY); } catch (e) { raw = null; }
    if (!raw) { this.step = 'start'; this.done = false; return; }
    let v = raw;
    try {
      const j = JSON.parse(raw);
      if (typeof j === 'string') v = j;
      else if (j && typeof j === 'object') {
        this.step = (typeof j.step === 'string' && this._validStep(j.step)) ? j.step : 'start';
        this.done = !!j.done || this.step === 'done';
        if (this.done) this.step = 'done';
        return;
      }
    } catch (e) { /* 老格式/纯字符串 */ }
    if (typeof v === 'string' && this._validStep(v)) {
      this.step = v;
      this.done = v === 'done';
    } else {
      this.step = 'start';
      this.done = false;
    }
  },

  _saveLocal() {
    try {
      localStorage.setItem(this.STORAGE_KEY, JSON.stringify({ step: this.done ? 'done' : this.step, done: this.done }));
    } catch (e) { /* 隐私模式 */ }
  },

  _norm(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const step = (typeof raw.step === 'string' && this._validStep(raw.step)) ? raw.step : 'start';
    const done = !!raw.done || step === 'done';
    return { step: done ? 'done' : step, done };
  },

  // 在线账户摘要（/api/auth）同步：准备页就要知道该不该显示 start 提示
  syncAccount() {
    if (typeof Account === 'undefined' || Account.offline) return;
    const me = Account.me;
    if (!me || !me.tutorial) return;
    this.applyServerProfile(me.tutorial);
  },

  // 服务端 profile 里的教程进度（权威）。离线沙盒忽略（localStorage 才是进度来源）。
  applyServerProfile(tut) {
    if (typeof Account !== 'undefined' && Account.offline) return;
    const n = this._norm(tut);
    if (!n) return;
    if (n.done) {
      if (!this.done || this.step !== 'done') {
        this.done = true; this.step = 'done';
        this._saveLocal();
      }
      return;
    }
    if (this.done || this.step !== n.step) {
      this.step = n.step; this.done = false;
      this._saveLocal();
      this._enterStep(n.step);
    }
  },

  _pushServer(force) {
    const g = this.game || (typeof window !== 'undefined' ? window.__game : null);
    if (!g || !g.joined || !g.net || typeof g.net.request !== 'function') return;
    const sig = (this.done ? 'done' : this.step) + '|' + (this.done ? 1 : 0);
    if (!force && sig === this._lastPushSig) return;
    this._lastPushSig = sig;
    try {
      Promise.resolve(g.net.request('tutorial', {
        step: this.done ? 'done' : this.step, done: !!this.done
      })).catch(() => { this._lastPushSig = ''; });
    } catch (e) { this._lastPushSig = ''; }
  },

  // 入服完成（点了 Ready 并拿到 profile）：start -> ach0
  onJoined() {
    if (this.done) return;
    if (this.step === 'start') this.setStep('ach0');
    else this._pushServer(true);
  },

  // ---------------- DOM ----------------
  _buildDom() {
    if (this._hintEl && this._hintEl.isConnected) return;
    const hint = document.createElement('div');
    hint.id = 'tutHint';
    hint.className = 'hidden';
    hint.innerHTML =
      '<div class="tut-text"></div>' +
      '<div class="tut-sub hidden"></div>' +
      '<div class="tut-actions">' +
        '<button type="button" class="tut-btn" id="tutNext" tabindex="-1"></button>' +
        '<button type="button" class="tut-btn" id="tutDone" tabindex="-1"></button>' +
      '</div>';
    document.body.appendChild(hint);
    this._hintEl = hint;
    this._textEl = hint.querySelector('.tut-text');
    this._subEl = hint.querySelector('.tut-sub');
    this._actEl = hint.querySelector('.tut-actions');
    this._nextBtn = hint.querySelector('#tutNext');
    this._doneBtn = hint.querySelector('#tutDone');
    this._nextBtn.addEventListener('click', () => {
      if (this._nextBtn) this._nextBtn.blur();
      if (!this._condDone) return;
      this.advance();
    });
    this._doneBtn.addEventListener('click', () => {
      if (this._doneBtn) this._doneBtn.blur();
      if (this.step === 'ach9') this.complete();
    });
    const ring = document.createElement('div');
    ring.id = 'tutRing';
    ring.className = 'hidden';
    document.body.appendChild(ring);
    this._ringEl = ring;
  },

  // 官方文案里的富文本标记：<s val="1.5">标题</s> / <n/> 换行
  _fmt(s) {
    let out = String(s == null ? '' : s);
    out = out.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    out = out.replace(/&lt;s val="([\d.]+)"&gt;/g, '<span class="tut-big" style="font-size:$1em">')
      .replace(/&lt;\/s&gt;/g, '</span>')
      .replace(/&lt;n\/&gt;/g, '<br>');
    return out;
  },

  _stepKey(step) {
    if (step === 'start') return 'Tutorial/Start';
    if (step === 'ach9') return 'Tutorial/End';
    return 'Tutorial/Step/' + step;
  },

  // ---------------- 状态推进 ----------------
  _enterStep(step) {
    this._condDone = false;
    this._lastHintSig = '';
    const p = this.game ? this.game.player : null;
    if (step === 'ach0') { this._moveAcc = 0; this._lastPos = null; }
    if (step === 'ach2') this._lastPick = null;
    if (step === 'ach3') this._sigBase = this._loadoutSig();
    if (step === 'ach6') this._talBase = this._talentSum(p);
  },

  setStep(step) {
    if (!this._validStep(step)) return;
    this.step = step;
    this.done = step === 'done';
    this._saveLocal();
    this._enterStep(step);
    this._lastHintSig = '';
    this._pushServer();
  },

  advance() {
    const i = this.STEPS.indexOf(this.step);
    if (i < 0) return;
    const next = this.STEPS[i + 1];
    if (!next) { this.complete(); return; }
    this.setStep(next);
  },

  complete() {
    if (this.done) return;
    this.done = true;
    this.step = 'done';
    this._saveLocal();
    this._pushServer();
    this._lastHintSig = '';
    this._hideAll();
  },

  // 事件通知（由 game.js / craft-ui.js 在既有回调里调用，不另开第二套事件）
  notify(kind, data) {
    if (!this.active()) return;
    const g = this.game || (typeof window !== 'undefined' ? window.__game : null);
    if (!g || !g.joined) return;
    if (kind === 'kill') {
      if (this.step === 'ach1') this._markCond();
    } else if (kind === 'pickup') {
      if (data && data.key) this._lastPick = { key: data.key, rarity: data.rarity };
      if (this.step === 'ach2') this._markCond();
    } else if (kind === 'levelUp') {
      if (this.step === 'ach4' && Number(data) >= 2) this._markCond();
    } else if (kind === 'craft') {
      if (this.step === 'ach8' && data && data.wins > 0) this._markCond();
    }
  },

  _markCond() {
    if (this._condDone) return;
    this._condDone = true;
    this._lastHintSig = '';
  },

  _loadoutSig() {
    const p = this.game ? this.game.player : null;
    if (!p) return '';
    const one = (arr) => {
      let s = '';
      const a = arr || [];
      for (let i = 0; i < a.length; i++) {
        const c = a[i];
        s += '|' + (c && c.type ? (c.type.key + ':' + c.rarity) : '-');
      }
      return s;
    };
    return one(p.slots) + '#' + one(p.subSlots);
  },

  _talentSum(p) {
    const t = (p && p.talents) || {};
    let n = 0;
    for (const k in t) n += Number(t[k]) || 0;
    return n;
  },

  // ---------------- 每帧刷新 ----------------
  _update(dt) {
    const g = this.game || (typeof window !== 'undefined' ? window.__game : null);
    if (!g) return;
    if (!this.active()) { this._hideAll(); return; }
    this.game = g;

    const p = g.player;
    const joined = !!g.joined;
    const dead = !!(p && p.dead);
    const step = this.step;

    // ---- 步骤条件 ----
    if (step === 'ach0') this._checkAch0(dt, p, joined, dead);
    else if (step === 'ach3') this._checkAch3(joined, dead);
    else if (step === 'ach4') this._checkAch4(p, joined, dead);
    else if (step === 'ach6') this._checkAch6(p, joined, dead);
    else if (step === 'ach7') this._checkAch7(joined, dead);

    // ---- 提示框文案 / 按钮 / 副提示 ----
    let mainKey = this._stepKey(step);
    let subKey = null;
    let showNext = false;
    let showDone = false;
    if (step === 'start') {
      // start：只有主提示（无 Next、无副提示）
    } else if (step === 'ach9') {
      showDone = true;
    } else if (!joined) {
      subKey = 'Tutorial/MustBeInGame';
    } else if (dead) {
      subKey = 'Tutorial/MustBeAlive';
    } else {
      showNext = this._condDone;
    }
    this._refreshHint(mainKey, subKey, showNext, showDone);

    // ---- 白色光圈标注目标 ----
    let target = null;
    if (step === 'start' || (step !== 'ach9' && (!joined || dead))) {
      target = this._connectBtnEl();
      if (step !== 'start' && joined && dead) target = this._quitBtnEl();
    } else if (step === 'ach9') {
      target = showDone ? this._doneBtn : null;
    } else if (!joined) {
      target = this._connectBtnEl();
    } else if (dead) {
      target = this._quitBtnEl();
    } else if (showNext) {
      target = this._nextBtn;
    } else {
      target = this._stepTarget(step, g, p);
    }
    this._updateRing(target);
  },

  _checkAch0(dt, p, joined, dead) {
    if (!joined || dead || !p || this._condDone) { this._lastPos = null; return; }
    const x = p.x, y = p.y;
    if (Number.isFinite(x) && Number.isFinite(y)) {
      if (this._lastPos) {
        const d = Math.hypot(x - this._lastPos.x, y - this._lastPos.y);
        // 瞬移/换图/重生的大跳不计入路程
        if (d < 400) this._moveAcc += d;
      }
      this._lastPos = { x, y };
    }
    const speed = (typeof PLAYER_BASE_SPEED === 'number' && PLAYER_BASE_SPEED > 0) ? PLAYER_BASE_SPEED : 232;
    if (this._moveAcc >= speed * 5) this._markCond();
  },

  _checkAch3(joined, dead) {
    if (!joined || dead || this._condDone) return;
    if (this._loadoutSig() !== this._sigBase) this._markCond();
  },

  _checkAch4(p, joined, dead) {
    if (!joined || dead || !p || this._condDone) return;
    if ((p.level || 1) >= 2) this._markCond();
  },

  _checkAch6(p, joined, dead) {
    if (!joined || dead || !p || this._condDone) return;
    if (this._talentSum(p) > this._talBase) this._markCond();
  },

  _checkAch7(joined, dead) {
    if (!joined || dead || this._condDone) return;
    if (typeof UI === 'undefined' || !UI._galleryCount) return;
    // 在线：真实库存镜像（UI._gc）里任意一种普通花瓣 >= 5 张。
    // 静态托管/离线是"无限卡"（_galleryCount 恒为 Infinity）：直接视为满足 ——
    // 否则 _gc 永远只有初始 1 张，教程会永远卡在这一步。
    const gc = UI._gc || null;
    if (gc) {
      for (const k in gc) {
        if (gc[k] >= 5 && /\|common$/.test(k)) { this._markCond(); return; }
      }
    }
    if (typeof PETAL_TYPES !== 'undefined') {
      for (let i = 0; i < PETAL_TYPES.length; i++) {
        const t = PETAL_TYPES[i];
        if (t && UI._galleryCount(t.key + '|common') >= 5) { this._markCond(); return; }
      }
    }
  },

  _refreshHint(mainKey, subKey, showNext, showDone) {
    if (!this._hintEl) return;
    const sig = [mainKey, subKey || '', showNext ? 1 : 0, showDone ? 1 : 0].join('|');
    if (sig !== this._lastHintSig) {
      this._lastHintSig = sig;
      const wasHidden = this._hintEl.classList.contains('hidden');
      this._applyHintChange(() => {
        this._textEl.innerHTML = this._fmt(I18N.t(mainKey));
        if (subKey) {
          this._subEl.innerHTML = this._fmt(I18N.t(subKey));
          this._subEl.classList.remove('hidden');
        } else {
          this._subEl.innerHTML = '';
          this._subEl.classList.add('hidden');
        }
        if (showNext) this._nextBtn.textContent = I18N.t('Tutorial/Next');
        if (showDone) this._doneBtn.textContent = I18N.t('Tutorial/Done');
        this._nextBtn.classList.toggle('on', showNext);
        this._doneBtn.classList.toggle('on', showDone);
        if (this._actEl) this._actEl.classList.toggle('on', showNext || showDone);
      }, wasHidden);
    }
    this._hintEl.classList.remove('hidden');
  },

  // 提示框内容 / 按钮变化时平滑改尺寸：量旧尺寸 -> 换内容 -> 量新尺寸 -> 从旧宽高过渡到新宽高。
  // 过渡结束后恢复 auto，窗口/字号变化时盒子仍能自然适配。
  _applyHintChange(applyFn, wasHidden) {
    const el = this._hintEl;
    if (!el) { applyFn(); return; }
    const r0 = el.getBoundingClientRect();
    el.style.width = '';
    el.style.height = '';
    el.classList.add('tut-measure');
    applyFn();
    const r1 = el.getBoundingClientRect();
    el.classList.remove('tut-measure');
    if (wasHidden || !(r0.width > 1)) return;     // 首次出现不需要尺寸动画
    const w1 = Math.ceil(r1.width), h1 = Math.ceil(r1.height);
    if (!(w1 > 0 && h1 > 0)) return;
    el.style.width = Math.round(r0.width) + 'px';
    el.style.height = Math.round(r0.height) + 'px';
    void el.offsetWidth;                          // 提交起点尺寸，下一步才能触发过渡
    el.style.width = w1 + 'px';
    el.style.height = h1 + 'px';
    clearTimeout(this._hintResizeT);
    this._hintResizeT = setTimeout(() => {
      if (!this._hintEl) return;
      this._hintEl.style.width = '';
      this._hintEl.style.height = '';
    }, 260);
  },

  _hideAll() {
    if (this._hintEl) this._hintEl.classList.add('hidden');
    if (this._ringEl) this._ringEl.classList.add('hidden');
    this._lastHintSig = '';
  },

  _visible(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (!(r.width > 1 && r.height > 1)) return false;
    try {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    } catch (e) { /* ignore */ }
    return true;
  },

  _connectBtnEl() {
    const btn = document.getElementById('connectBtn');
    const ready = document.getElementById('connectReady');
    if (!btn || !ready) return null;
    if (typeof UI !== 'undefined' && (UI._connectJoining || !UI._connectShown)) return null;
    if (ready.classList.contains('hidden') || btn.disabled) return null;
    return this._visible(btn) ? btn : null;
  },

  _quitBtnEl() {
    const el = (typeof UI !== 'undefined' && UI.refs) ? UI.refs.quitBtn : document.getElementById('quitBtn');
    if (!el || !el.classList.contains('on')) return null;
    return this._visible(el) ? el : null;
  },

  _slotEl(row, idx) {
    const rowEl = document.getElementById(row === 'subslot' ? 'subRow' : 'slotRow');
    if (!rowEl) return null;
    const cell = rowEl.children && rowEl.children[idx];
    if (!cell) return null;
    return this._visible(cell) ? cell : null;
  },

  // 元素可见且（可选）与某个滚动/裁剪容器有交集
  _inClip(el, clipEl) {
    if (!this._visible(el)) return false;
    if (!clipEl) return true;
    const a = el.getBoundingClientRect();
    const b = clipEl.getBoundingClientRect();
    if (!(b.width > 1 && b.height > 1)) return false;
    return a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom;
  },

  _stepTarget(step, g, p) {
    if (step === 'ach3') {
      // 刚收集的花瓣：优先标它在快捷栏里的位置（自动落入空槽），否则标背包按钮/背包里那张卡
      const pk = this._lastPick;
      if (p && pk) {
        const hit = (arr, row) => {
          for (let i = 0; i < (arr || []).length; i++) {
            const c = arr[i];
            if (c && c.type && c.type.key === pk.key && c.rarity === pk.rarity) {
              const el = this._slotEl(row, i);
              if (el) return el;
            }
          }
          return null;
        };
        const a = hit(p.slots, 'slot') || hit(p.subSlots, 'subslot');
        if (a) return a;
      }
      if (typeof UI === 'undefined' || !UI.isBagVisible || !UI.isBagVisible()) {
        return UI && UI.refs ? UI.refs.bagBtn : null;
      }
      const gallery = document.getElementById('invGallery');
      if (pk && UI._invCells) {
        const rec = UI._invCells.get(pk.key + '|' + pk.rarity);
        if (rec && this._inClip(rec.cell, gallery)) return rec.cell;
      }
      const cells = document.querySelectorAll('#invGallery .cardcell');
      for (let i = 0; i < cells.length; i++) if (this._inClip(cells[i], gallery)) return cells[i];
      return (UI && UI.refs) ? UI.refs.bagBtn : null;
    }
    if (step === 'ach6') {
      if (typeof TalentsUI !== 'undefined' && TalentsUI.isOpen && TalentsUI.isOpen()) {
        const vp = document.getElementById('talViewport');
        const nodes = document.querySelectorAll('#talents .tal-node.next');
        let first = null;
        for (let i = 0; i < nodes.length; i++) {
          if (!first && this._visible(nodes[i])) first = nodes[i];
          if (this._inClip(nodes[i], vp)) return nodes[i];
        }
        return first;
      }
      return (typeof UI !== 'undefined' && UI.refs) ? UI.refs.talentsBtn : null;
    }
    if (step === 'ach8') {
      if (typeof UI !== 'undefined' && UI.isCraftVisible && UI.isCraftVisible()) {
        const go = UI.refs ? UI.refs.craftGo : document.getElementById('craftGo');
        if (go && !go.disabled && this._visible(go)) return go;
        // 还没装够 5 张：标合成窗口里的材料列表（优先标能点的那一格）
        const list = document.getElementById('craftList');
        const on = document.querySelectorAll('#craftList .craft-cell.on');
        for (let i = 0; i < on.length; i++) if (this._inClip(on[i], list)) return on[i];
        const cells = document.querySelectorAll('#craftList .craft-cell');
        for (let i = 0; i < cells.length; i++) if (this._inClip(cells[i], list)) return cells[i];
        return list || (UI.refs ? UI.refs.craftList : null);
      }
      return (typeof UI !== 'undefined' && UI.refs) ? UI.refs.craftBtn : null;
    }
    return null;
  },

  // 目标元素所在的根层 z-index：取最外层带 z-index 的定位祖先（#ui 自身不建层，子元素 z 直接参与根层）。
  // 光圈与按钮同一层（+1 压在按钮上），不再固定置顶：窗口/弹窗/死亡界面按各自层级正常遮挡它。
  _layerOf(el) {
    let layer = 0;
    let n = el;
    while (n && n !== document.body && n.nodeType === 1) {
      const cs = getComputedStyle(n);
      const z = cs.zIndex;
      if (z !== 'auto' && z !== '' && isFinite(+z)) {
        const pos = cs.position;
        const par = n.parentElement;
        const flexItem = par && /flex|grid/.test(getComputedStyle(par).display || '');
        if (pos !== 'static' || flexItem) layer = +z;   // 越往上越外层，最后留下根层那一档
      }
      n = n.parentElement;
    }
    return layer;
  },

  _updateRing(target) {
    const ring = this._ringEl;
    if (!ring) return;
    if (!target || !this._visible(target)) { ring.classList.add('hidden'); return; }
    const r = target.getBoundingClientRect();
    const pad = 5;
    ring.style.left = Math.round(r.left - pad) + 'px';
    ring.style.top = Math.round(r.top - pad) + 'px';
    ring.style.width = Math.round(r.width + pad * 2) + 'px';
    ring.style.height = Math.round(r.height + pad * 2) + 'px';
    ring.style.zIndex = String(this._layerOf(target) + 1);
    ring.classList.remove('hidden');
  },
};

if (typeof window !== 'undefined') window.Tutorial = Tutorial;
