// js/ui/talents-ui.js — 天赋窗口
//
// 形态（用户口径）：
//   · 就是一个【标准窗口】：.window + .win-head + .win-close，和背包/合成/公会完全同一套引擎
//     （入场方向、互斥、点空白关闭、关闭按钮位置全部继承，不再自己写一套）；
//   · 窗口里是一张可拖动的平面图；
//   · 【每个等级是单独一个圆】，同一个天赋的等级沿一条竖线往下排；
//   · 天赋之间只用水平/垂直/45° 线段连接，从顶部的根节点（天赋窗口图标）往下长成一棵树。
//
// 数据：TALENTS（js/talents-data.js，x/y = 该天赋【第 1 级】的位置，每级向下 +Talents.LEVEL_GAP）
// 状态：服务端 req('talents')（已买等级 + TP，服务端权威）
'use strict';

const TalentsUI = {
  game: null,
  refs: null,
  open_: false,
  info: null,
  _drag: null,
  _pan: { x: 0, y: 0 },
  _nodes: null,       // "key:level" -> DOM
  _busy: false,
  _tip: null,
  _tick: null,

  GLYPH: {
    health: '♥', petalHealth: '✿', sharpEdges: '⚔', reach: '➶',
    loadout: '▦', antennae: '👁', duplicator: '⧉', magnetism: '◎',
    reload: '⟳', petalRotation: '↻', secondChance: '✚', medic: '✜',
    summoner: '✦', luck: '✧', poison: '☠', concentratedPoison: '☣',
    bodyToxicity: '☢', crafting: '⚒', talentedCrafting: '⚛',
    salvaging: '♻', rigidBody: '⬢',
  },

  init(game) {
    this.game = game;
    const root = document.createElement('div');
    root.id = 'talents';
    root.className = 'window hidden';
    root.innerHTML = `
      <div class="win-head">
        <span class="win-title"></span>
        <button class="win-close" data-close="talents">
          <img src="assets/ui/btn-close.svg?v=2" alt="">
        </button>
      </div>
      <div class="tal-viewport" id="talViewport">
        <div class="tal-plane" id="talPlane">
          <svg class="tal-links" id="talLinks"></svg>
          <div class="tal-root" id="talRoot"><span>✿</span></div>
        </div>
      </div>
      <div class="tal-tp"><b id="talTp">0</b><span>TP</span></div>
      <button class="tal-reset" id="talReset"></button>
      <div class="tal-hint" id="talHint"></div>`;
    document.body.appendChild(root);
    this.refs = {
      root,
      viewport: root.querySelector('#talViewport'),
      plane: root.querySelector('#talPlane'),
      links: root.querySelector('#talLinks'),
      rootNode: root.querySelector('#talRoot'),
      tp: root.querySelector('#talTp'),
      reset: root.querySelector('#talReset'),
      hint: root.querySelector('#talHint'),
      title: root.querySelector('.win-title'),
    };
    this._build();
    this._bindPan();
    this.refs.reset.addEventListener('click', () => this._reset());
    // 关闭按钮统一由 UI 的 data-close 机制处理（与其它窗口同一个入口）
  },

  // 窗口是懒建的，init 时语言包可能还没加载完，所以每次打开刷一次文案
  _localize() {
    if (this.refs.title) this.refs.title.textContent = I18N.t('UI/Talents/Title');
    if (this.refs.reset) this.refs.reset.textContent = I18N.t('UI/Talents/Reset');
  },

  // ---------------- 构建（只做一次；之后只改状态色） ----------------
  _build() {
    const plane = this.refs.plane;
    const links = this.refs.links;
    this._nodes = Object.create(null);
    const GAP = Talents.LEVEL_GAP;
    const NODE_R = 26;

    // 平面尺寸：按所有"第 N 级"的实际坐标算外接框
    let minX = 0, maxX = 0, minY = 0, maxY = 0;
    const posOf = (t, lv) => ({ x: t.x, y: t.y + (lv - 1) * GAP });
    for (const t of TALENTS) {
      for (let lv = 1; lv <= t.tiers.length; lv++) {
        const p = posOf(t, lv);
        minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
        minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
      }
    }
    const PADX = 130, PADY = 130, ROOT_H = 150;
    const W = (maxX - minX) + PADX * 2;
    const H = (maxY - minY) + PADY * 2 + ROOT_H;
    this._origin = { x: -minX + PADX, y: -minY + PADY + ROOT_H };
    plane.style.width = W + 'px';
    plane.style.height = H + 'px';
    links.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    links.setAttribute('width', W);
    links.setAttribute('height', H);

    const at = (t, lv) => {
      const p = posOf(t, lv);
      return { x: this._origin.x + p.x, y: this._origin.y + p.y };
    };

    // ---- 连线：只用水平 / 垂直 / 45° ----
    // ① 天赋内：L(n) -> L(n+1)，纯垂直线
    // ② 跨天赋：前置的 L(req.level) -> 本天赋 L1，"水平 → 45° → 垂直"
    // ③ 根节点 -> 没有跨天赋前置的 L1，"垂直 → 水平 → 垂直"
    const rootPos = { x: this._origin.x, y: this._origin.y - ROOT_H + 40 };
    this._rootPos = rootPos;
    const segs = [];
    const line = (x1, y1, x2, y2, cls, d) => {
      segs.push(`<line class="${cls}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"${d ? ' data-d="' + d + '"' : ''}/>`);
    };

    for (const t of TALENTS) {
      // ① 内部竖线
      for (let lv = 1; lv < t.tiers.length; lv++) {
        const a = at(t, lv), b = at(t, lv + 1);
        line(a.x, a.y + NODE_R, b.x, b.y - NODE_R, 'tal-link', t.key + ':' + (lv + 1));
      }
      // ② / ③
      const first = t.tiers[0];
      if (first.req) {
        const pre = Talents.byKey(first.req.key);
        if (pre) {
          const from = at(pre, Math.min(first.req.level, pre.tiers.length));
          const to = at(t, 1);
          const dir = (to.x >= from.x) ? 1 : -1;
          const midX = from.x + dir * Math.abs(to.x - from.x) * 0.5;
          const midY = to.y - NODE_R - Math.abs(to.x - midX);
          segs.push(`<path class="tal-link" data-d="${t.key}:1" d="M ${from.x + dir * NODE_R} ${from.y} H ${midX} L ${to.x} ${midY} V ${to.y - NODE_R}"/>`);
        }
      } else {
        const to = at(t, 1);
        const busY = rootPos.y + 46;
        segs.push(`<path class="tal-link tal-link-root" data-d="${t.key}:1" d="M ${rootPos.x} ${rootPos.y + NODE_R} V ${busY} H ${to.x} V ${to.y - NODE_R}"/>`);
      }
    }
    links.innerHTML = segs.join('');

    this.refs.rootNode.style.left = rootPos.x + 'px';
    this.refs.rootNode.style.top = rootPos.y + 'px';

    // ---- 每个等级一个圆 ----
    for (const t of TALENTS) {
      for (let lv = 1; lv <= t.tiers.length; lv++) {
        const p = at(t, lv);
        const tier = t.tiers[lv - 1];
        const el = document.createElement('button');
        el.className = 'tal-node';
        el.style.left = p.x + 'px';
        el.style.top = p.y + 'px';
        el.dataset.key = t.key;
        el.dataset.level = String(lv);
        el.dataset.rarity = tier.rarity;
        el.innerHTML = `<span class="tal-glyph">${this.GLYPH[t.key] || '◆'}</span>`;
        el.addEventListener('pointerdown', (e) => e.stopPropagation());
        el.addEventListener('click', (e) => { e.stopPropagation(); this._onClick(t, lv); });
        el.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); this._onRefund(t); });
        el.addEventListener('pointerenter', () => this._showTip(t, lv, el));
        el.addEventListener('pointerleave', () => this._hideTip());
        plane.appendChild(el);
        this._nodes[t.key + ':' + lv] = el;
      }
      // 天赋名贴在 L1 上方（只一个，避免 9 个名字重叠）
      const p1 = at(t, 1);
      const nameEl = document.createElement('div');
      nameEl.className = 'tal-col-name';
      nameEl.textContent = t.name;
      nameEl.style.left = p1.x + 'px';
      nameEl.style.top = (p1.y - NODE_R - 26) + 'px';
      plane.appendChild(nameEl);
    }
  },

  _pos(key, lv) {
    const t = Talents.byKey(key);
    if (!t) return null;
    return { x: this._origin.x + t.x, y: this._origin.y + t.y + (lv - 1) * Talents.LEVEL_GAP };
  },

  // ---------------- 拖动 ----------------
  _bindPan() {
    const vp = this.refs.viewport;
    vp.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      this._drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: this._pan.x, oy: this._pan.y };
      vp.classList.add('dragging');
      try { vp.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      e.preventDefault();
    });
    vp.addEventListener('pointermove', (e) => {
      if (!this._drag || e.pointerId !== this._drag.id) return;
      this._setPan(this._drag.ox + (e.clientX - this._drag.sx), this._drag.oy + (e.clientY - this._drag.sy));
    });
    const end = (e) => {
      if (!this._drag || e.pointerId !== this._drag.id) return;
      this._drag = null;
      vp.classList.remove('dragging');
      try { vp.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    };
    vp.addEventListener('pointerup', end);
    vp.addEventListener('pointercancel', end);
    vp.addEventListener('wheel', (e) => {
      e.preventDefault();
      const k = e.shiftKey ? 1 : 0.7;
      this._setPan(this._pan.x - e.deltaX * k, this._pan.y - e.deltaY * k);
    }, { passive: false });
  },

  _setPan(x, y) {
    const vp = this.refs.viewport;
    const plane = this.refs.plane;
    const minX = Math.min(0, vp.clientWidth - plane.offsetWidth);
    const minY = Math.min(0, vp.clientHeight - plane.offsetHeight);
    this._pan.x = Math.max(minX, Math.min(0, x));
    this._pan.y = Math.max(minY, Math.min(0, y));
    plane.style.transform = 'translate(' + this._pan.x + 'px,' + this._pan.y + 'px)';
  },

  // 打开时：根节点水平居中、贴近顶部（树是往下长的，先看树根）
  _center() {
    const vp = this.refs.viewport;
    if (!this._rootPos) return;
    this._setPan(vp.clientWidth / 2 - this._rootPos.x, 24 - (this._rootPos.y - 60));
  },

  // ---------------- 与服务端同步 ----------------
  async refresh() {
    const g = this.game;
    if (!g || !g.net) return;
    try {
      const r = await g.net.request('talents', { op: 'info' });
      if (r && !r.error) this._apply(r);
    } catch (e) { /* 离线：保持上一次显示 */ }
  },

  _apply(info) {
    this.info = info;
    if (this.refs.tp) this.refs.tp.textContent = String(info.available | 0);
    const levels = info.levels || {};
    const avail = info.available | 0;
    for (const t of TALENTS) {
      const cur = levels[t.key] | 0;
      for (let lv = 1; lv <= t.tiers.length; lv++) {
        const el = this._nodes[t.key + ':' + lv];
        if (!el) continue;
        const tier = t.tiers[lv - 1];
        const owned = lv <= cur;
        // 下一个可买的等级：只看"紧接着的那一级"，再往后都是灰的（还没轮到）
        const isNext = (lv === cur + 1);
        const prereqOk = isNext ? Talents.reqMet(t.key, lv, levels) : false;
        const canBuy = isNext && prereqOk && tier.cost <= avail;
        el.classList.toggle('owned', owned);
        el.classList.toggle('next', canBuy);
        el.classList.toggle('locked', !owned && !canBuy);
        el.style.setProperty('--tal-color', this._rarityColor(tier.rarity));
      }
    }
    const links = this.refs.links.querySelectorAll('[data-d]');
    for (const ln of links) {
      const parts = String(ln.getAttribute('data-d')).split(':');
      const need = parseInt(parts[1], 10) || 1;
      const on = (levels[parts[0]] | 0) >= need;
      ln.classList.toggle('on', on);
    }
  },

  _rarityColor(rarity) {
    if (typeof CardRenderer !== 'undefined' && CardRenderer.rarityColor) {
      try { return CardRenderer.rarityColor(rarity); } catch (e) { /* 兜底 */ }
    }
    const F = {
      common: '#7eef6d', unusual: '#ffe65d', rare: '#4a76ff', epic: '#bf5cff',
      legendary: '#ff2d55', mythic: '#2affd5', ultra: '#ff8a2b', super: '#1c1c1c',
      eternal: '#b6f7ff',
    };
    return F[rarity] || '#cccccc';
  },

  // ---------------- 交互 ----------------
  async _onClick(t, lv) {
    if (this._busy) return;
    const cur = (this.info && this.info.levels && this.info.levels[t.key]) | 0;
    // 点已买的圆 = 退一级（wiki：点已解锁即 refund）
    if (lv <= cur) { this._onRefund(t); return; }
    // 只能买"下一级"，跳级不算（前置链会拦住，这里也挡一下，避免无意义请求）
    if (lv !== cur + 1) { this._flashHint(I18N.t('UI/Talents/Err/Prereq')); return; }
    this._busy = true;
    try {
      const r = await this.game.net.request('talents', { op: 'buy', key: t.key, level: lv });
      if (r && !r.error) this._apply(r);
      else this._flashHint(this._errText(r && r.error));
    } catch (e) { this._flashHint(I18N.t('UI/Talents/Err/Generic')); } finally {
      this._busy = false;
      this._showTip(t, lv, this._nodes[t.key + ':' + lv]);
    }
  },

  async _onRefund(t) {
    if (this._busy) return;
    const cur = (this.info && this.info.levels && this.info.levels[t.key]) | 0;
    if (cur <= 0) return;
    this._busy = true;
    try {
      const r = await this.game.net.request('talents', { op: 'refund', key: t.key });
      if (r && !r.error) this._apply(r);
    } catch (e) { /* ignore */ } finally {
      this._busy = false;
      this._hideTip();
    }
  },

  async _reset() {
    if (this._busy) return;
    if (!window.confirm(I18N.t('UI/Talents/ResetConfirm'))) return;
    this._busy = true;
    try {
      const r = await this.game.net.request('talents', { op: 'reset' });
      if (r && !r.error) this._apply(r);
    } catch (e) { /* ignore */ } finally { this._busy = false; }
  },

  _errText(code) {
    const map = { no_tp: 'UI/Talents/Err/NoTP', need_prereq: 'UI/Talents/Err/Prereq', no_change: 'UI/Talents/Err/NoChange' };
    return I18N.t(map[code] || 'UI/Talents/Err/Generic');
  },

  _flashHint(text) {
    const h = this.refs.hint;
    if (!h) return;
    h.textContent = text;
    h.classList.add('on');
    clearTimeout(this._hintT);
    this._hintT = setTimeout(() => h.classList.remove('on'), 1600);
  },

  // ---------------- 悬浮框 ----------------
  _showTip(t, lv, el) {
    const info = this.info || { levels: {}, available: 0 };
    const cur = (info.levels[t.key] | 0);
    const tier = t.tiers[lv - 1];
    const owned = lv <= cur;
    const rows = [];
    rows.push('<div class="tal-tip-name">' + t.name + '</div>');
    rows.push('<div class="tal-tip-lv">'
      + I18N.tf('UI/Talents/TipLevel', { 0: lv, 1: t.tiers.length })
      + ' · ' + this._rarityName(tier.rarity) + '</div>');
    rows.push('<div class="tal-tip-cur">' + this._esc(tier.desc) + '</div>');
    if (!owned) {
      rows.push('<div class="tal-tip-cost">' + tier.cost + ' TP</div>');
      if (tier.req) {
        const pre = Talents.byKey(tier.req.key);
        const ok = (info.levels[tier.req.key] | 0) >= tier.req.level;
        rows.push('<div class="tal-tip-req' + (ok ? '' : ' bad') + '">'
          + I18N.tf('UI/Talents/TipReq', { 0: pre ? pre.name : tier.req.key, 1: tier.req.level }) + '</div>');
      }
    } else {
      rows.push('<div class="tal-tip-max">' + I18N.t('UI/Talents/Owned') + '</div>');
    }
    if (!t.wired) rows.push('<div class="tal-tip-warn">' + I18N.t('UI/Talents/NotWired') + '</div>');

    let tip = this._tip;
    if (!tip) {
      tip = document.createElement('div');
      tip.className = 'talents-tip';
      document.body.appendChild(tip);
      this._tip = tip;
    }
    tip.innerHTML = rows.join('');
    tip.classList.add('on');
    const r = el.getBoundingClientRect();
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    let x = r.right + 12, y = r.top - 6;
    if (x + tw > window.innerWidth - 8) x = r.left - tw - 12;
    if (y + th > window.innerHeight - 8) y = window.innerHeight - th - 8;
    if (y < 8) y = 8;
    tip.style.left = Math.round(x) + 'px';
    tip.style.top = Math.round(y) + 'px';
  },

  _rarityName(r) {
    const map = { common: 'Common', unusual: 'Unusual', rare: 'Rare', epic: 'Epic', legendary: 'Legendary',
      mythic: 'Mythic', ultra: 'Ultra', super: 'Super', eternal: 'Eternal' };
    return map[r] || r;
  },

  _hideTip() { if (this._tip) this._tip.classList.remove('on'); },

  _esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  },

  // ---------------- 开关（由 UI.setWindow 驱动，与其它窗口同一个入口） ----------------
  isOpen() { return this.open_; },

  toggle() {
    if (typeof UI !== 'undefined' && UI.setWindow) UI.setWindow('talents', !UI.isWindowOpen('talents'));
    else if (this.open_) this.close(); else this.open();
  },

  open() {
    if (this.open_) return;
    this.open_ = true;
    this._localize();
    this.refs.root.classList.remove('hidden');
    this.refresh().then(() => this._center());
    setTimeout(() => this._center(), 30);
    // 窗口开着时低频刷新：等级变化（升级 / 管理端给等级）TP 立刻跟上
    this._stopTick();
    this._tick = setInterval(() => { if (this.open_) this.refresh(); }, 1500);
  },

  _stopTick() { if (this._tick) { clearInterval(this._tick); this._tick = null; } },

  close() {
    if (!this.open_) return;
    this.open_ = false;
    this._stopTick();
    this.refs.root.classList.add('hidden');
    this._hideTip();
  },
};
