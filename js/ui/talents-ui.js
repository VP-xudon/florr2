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
        <canvas class="tal-fx" id="talFx"></canvas>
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
      fx: root.querySelector('#talFx'),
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

    // 【极坐标】：每个天赋占一条射线，第 n 级在半径 r0 + (n-1)*GAP 处。
    // 用极坐标而不是 x/y + 垂直偏移：这样等级是沿射线【向外】长的，
    // 一圈天赋像太阳光芒一样散开，相邻射线之间不会互相压到。
    const posOf = (t, lv) => {
      const r = (t.r0 != null ? t.r0 : 250) + (lv - 1) * GAP;
      const a = (t.angle != null ? t.angle : 0);
      return { x: Math.cos(a) * r, y: Math.sin(a) * r };
    };
    // 平面尺寸：最远一级的半径 + 圆与名字的余量
    let maxR = 0;
    for (const t of TALENTS) {
      const p = posOf(t, t.tiers.length);
      maxR = Math.max(maxR, Math.hypot(p.x, p.y));
    }
    const PAD = 110;
    const R = maxR + PAD;
    const W = R * 2, H = R * 2;
    this._origin = { x: R, y: R };
    plane.style.width = W + 'px';
    plane.style.height = H + 'px';
    // 缓存尺寸：_setPan 每帧都要用它做夹取，读 offsetWidth 会强制 reflow，
    // 在 zoom 环境下还会因为亚像素取整让画面左右微抖（用户报的"拖动时摇晃"）。
    this._planeSize = { w: W, h: H };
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
    const rootPos = { x: this._origin.x, y: this._origin.y };   // 根 = 圆心
    this._rootPos = rootPos;
    const segs = [];
    const line = (x1, y1, x2, y2, cls, d) => {
      segs.push(`<line class="${cls}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"${d ? ' data-d="' + d + '"' : ''}/>`);
    };

    // ---- 连线的三种画法（目标：零交叉） ----
    //   ① 天赋内 L(n)->L(n+1)：径向直线（两点同角度，天然只在自己那条射线上）
    //   ② 根 -> L1：径向直线（从圆心沿射线出去）
    //   ③ 跨天赋：前置的 L(req) --径向--> R0 圆环 --圆弧--> 后继角度 --径向--> L1
    //     因为【所有天赋的 L1 都在同一个 R0 上】，第 ③ 种只在"自己的射线"和"R0 圆环"上走，
    //     绝不会横穿别人的射线。这是圆形布局能做到零交叉的唯一办法 ——
    //     直接连斜线（上一版）会因为前置和后继半径不同而跨好几个扇区。
    const radial = (a, b, cls, d) => {
      const dx = b.x - a.x, dy = b.y - a.y;
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len, uy = dy / len;
      segs.push(`<line class="${cls}" x1="${a.x + ux * NODE_R}" y1="${a.y + uy * NODE_R}" `
        + `x2="${b.x - ux * NODE_R}" y2="${b.y - uy * NODE_R}" data-d="${d}"/>`);
    };
    const R0 = (TALENTS[0] && TALENTS[0].r0) || 250;
    for (const t of TALENTS) {
      for (let lv = 1; lv < t.tiers.length; lv++) {
        radial(at(t, lv), at(t, lv + 1), 'tal-link', t.key + ':' + (lv + 1));
      }
      const first = t.tiers[0];
      if (first.req) {
        const pre = Talents.byKey(first.req.key);
        if (pre) {
          const reqLv = Math.min(first.req.level, pre.tiers.length);
          const from = at(pre, reqLv);
          const aPre = pre.angle || 0, aTo = t.angle || 0;
          // 前置那一级可能不在 R0 上（req.level > 1）：先沿它自己的射线径向回到 R0
          const pA = { x: Math.cos(aPre) * R0, y: Math.sin(aPre) * R0 };
          const pB = { x: Math.cos(aTo) * R0, y: Math.sin(aTo) * R0 };
          // 圆弧方向：沿角度差较小的那一侧（避免绕大半圈）
          let dAng = aTo - aPre;
          while (dAng > Math.PI) dAng -= Math.PI * 2;
          while (dAng < -Math.PI) dAng += Math.PI * 2;
          const sweep = dAng > 0 ? 1 : 0;
          // 弧的两端各缩一个圆心角，线头不扎进圆里
          const pad = NODE_R / R0;
          const sA = aPre + (dAng > 0 ? pad : -pad);
          const sB = aTo - (dAng > 0 ? pad : -pad);
          const qA = { x: Math.cos(sA) * R0, y: Math.sin(sA) * R0 };
          const qB = { x: Math.cos(sB) * R0, y: Math.sin(sB) * R0 };
          const big = Math.abs(dAng) > Math.PI ? 1 : 0;
          // 径向段（L(req) -> R0）只在 req.level > 1 时才有长度
          const radialPart = (Math.abs(Math.hypot(from.x, from.y) - R0) > 1)
            ? `M ${from.x} ${from.y} L ${pA.x} ${pA.y} ` : `M ${pA.x} ${pA.y} `;
          segs.push(`<path class="tal-link" data-d="${t.key}:1" `
            + `d="${radialPart}A ${R0} ${R0} 0 ${big} ${sweep} ${qB.x} ${qB.y}"/>`);
        }
      } else {
        radial(rootPos, at(t, 1), 'tal-link tal-link-root', t.key + ':1');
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
        // 【长按解锁】（用户口径）：按下不松手、满 HOLD_MS 才买。
        // 单击什么都不做 —— 天赋树上一格挨一格，误触一下就把点数花掉是不可接受的。
        el.addEventListener('pointerdown', (e) => {
          e.stopPropagation();
          if (e.button != null && e.button !== 0 && e.pointerType === 'mouse') return;
          this._beginHold(t, lv, el);
        });
        el.addEventListener('pointerup', (e) => { e.stopPropagation(); this._endHold(false); });
        el.addEventListener('pointercancel', () => this._endHold(false));
        el.addEventListener('pointerleave', () => { this._endHold(false); this._hideTip(); });
        el.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); this._onRefund(t); });
        el.addEventListener('pointerenter', () => this._showTip(t, lv, el));
        plane.appendChild(el);
        this._nodes[t.key + ':' + lv] = el;
      }
      // 【不在图上写天赋名】：圆形布局里相邻射线只隔 17°，
      // 名字（"Concentrated Poison" 这种）必然压到邻居。名字已经在悬浮框里，
      // 图上只留图标 —— 这也是官方天赋树的做法。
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
    const sz = this._planeSize || { w: plane.offsetWidth, h: plane.offsetHeight };
    const minX = Math.min(0, vp.clientWidth - sz.w);
    const minY = Math.min(0, vp.clientHeight - sz.h);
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
        const col = this._rarityColor(tier.rarity);
        el.style.setProperty('--tal-color', col);
        // 描边 = 同色的深色版（不是纯黑）：黑色描边在深色稀有度（super 是近黑）上会糊成一块，
        // 而且和卡面那种"同色系加深"的观感不一致。
        el.style.setProperty('--tal-edge', this._shade(col, 0.62));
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

  // 把十六进制颜色按比例压暗（0 = 不变，1 = 全黑）。用于描边。
  _shade(hex, k) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
    if (!m) return '#2b2b33';
    const v = parseInt(m[1], 16);
    const r = Math.round(((v >> 16) & 255) * k);
    const g = Math.round(((v >> 8) & 255) * k);
    const b = Math.round((v & 255) * k);
    return '#' + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1);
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

  // ---------------- 长按解锁 ----------------
  HOLD_MS: 420,

  _beginHold(t, lv, el) {
    this._endHold(true);                 // 清掉上一个（换节点时）
    const cur = (this.info && this.info.levels && this.info.levels[t.key]) | 0;
    // 已解锁的节点长按 = 退款（wiki 的"点已解锁即 refund"），未解锁 = 买
    const action = (lv <= cur) ? 'refund' : 'buy';
    el.classList.add('holding');
    this._hold = { t, lv, el, action };
    this._holdT = setTimeout(() => {
      const h = this._hold;
      this._hold = null;
      this._holdT = null;
      if (!h) return;
      h.el.classList.remove('holding');
      if (h.action === 'refund') this._onRefund(h.t);
      else this._buy(h.t, h.lv, h.el);
    }, this.HOLD_MS);
  },

  _endHold(silent) {
    if (this._holdT) { clearTimeout(this._holdT); this._holdT = null; }
    if (this._hold && this._hold.el) this._hold.el.classList.remove('holding');
    if (!silent) this._hold = null;
  },

  // 买一级；成功后在该节点位置爆一圈【该稀有度颜色】的粒子
  async _buy(t, lv, el) {
    if (this._busy) return;
    const cur = (this.info && this.info.levels && this.info.levels[t.key]) | 0;
    if (lv !== cur + 1) { this._flashHint(I18N.t('UI/Talents/Err/Prereq')); return; }
    this._busy = true;
    try {
      const r = await this.game.net.request('talents', { op: 'buy', key: t.key, level: lv });
      if (r && !r.error) {
        this._apply(r);
        this._burst(el, this._rarityColor(t.tiers[lv - 1].rarity));
      } else this._flashHint(this._errText(r && r.error));
    } catch (e) { this._flashHint(I18N.t('UI/Talents/Err/Generic')); } finally {
      this._busy = false;
    }
  },

  // ---------------- 粒子（解锁反馈） ----------------
  // 复用合成窗口那套"方形粒子 + 指数衰减"的观感，只是画在天赋窗口自己的画布上。
  // 坐标空间：画布是 viewport 的子元素、尺寸 = viewport 的 CSS 像素，
  // 所以把节点的 rect 减去 viewport 的 rect 再除以 uiZoom() 就得到画布坐标。
  _burst(el, color) {
    const cv = this.refs.fx;
    const vp = this.refs.viewport;
    if (!cv || !vp || !el) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = vp.clientWidth, h = vp.clientHeight;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
      cv.style.width = w + 'px';
      cv.style.height = h + 'px';
    }
    const zk = (typeof uiZoom === 'function') ? uiZoom() : 1;
    const nr = el.getBoundingClientRect();
    const vr = vp.getBoundingClientRect();
    const cx = (nr.left + nr.width / 2 - vr.left) / zk;
    const cy = (nr.top + nr.height / 2 - vr.top) / zk;
    if (!this._fx) this._fx = [];
    const N = 26;
    for (let i = 0; i < N; i++) {
      const a = Math.random() * TAU, sp = 60 + Math.random() * 190;
      this._fx.push({
        x: cx, y: cy,
        vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
        s: 3 + Math.random() * 4,
        life: 0.32 + Math.random() * 0.35, max: 0.67,
        color,
      });
    }
    this._fxStart();
  },

  _fxStart() {
    if (this._fxRaf) return;
    let last = performance.now();
    const step = (now) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      this._fxTick(dt);
      if (this._fx && this._fx.length) this._fxRaf = requestAnimationFrame(step);
      else { this._fxRaf = 0; this._fxTick(0); }
    };
    this._fxRaf = requestAnimationFrame(step);
  },

  _fxTick(dt) {
    const cv = this.refs.fx;
    if (!cv) return;
    const ctx = cv.getContext('2d');
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cv.width / dpr, cv.height / dpr);
    const list = this._fx || [];
    const decay = Math.pow(0.06, dt);
    for (let i = list.length - 1; i >= 0; i--) {
      const p = list[i];
      p.life -= dt;
      if (p.life <= 0) { list.splice(i, 1); continue; }
      p.x += p.vx * dt; p.y += p.vy * dt;
      p.vx *= decay; p.vy *= decay;
      ctx.globalAlpha = Math.min(1, p.life / p.max);
      ctx.fillStyle = p.color;
      ctx.fillRect(p.x - p.s / 2, p.y - p.s / 2, p.s, p.s);
    }
    ctx.globalAlpha = 1;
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

  // ---------------- 悬浮框：直接复用卡面/生物那个 canvas 引擎 ----------------
  // 用户口径：不要另画一套 DOM 悬浮框。这里构造一个与卡牌 tip 同构的对象，
  // 交给 UI._drawTip 去画 —— 底色、阴影、圆角、白字黑描边、定位、淡入淡出
  // 全部与卡面完全一致，因为它们本来就是同一段代码。
  // desc 支持 \n 分段（tooltip.js 里 split(/<n\/?>|\r?\n/)），
  // 所以花费/前置直接并进 desc，不用给引擎加新字段。
  _showTip(t, lv, el) {
    if (typeof UI === 'undefined' || !UI._drawTip) return;
    const info = this.info || { levels: {}, available: 0 };
    const cur = (info.levels[t.key] | 0);
    const tier = t.tiers[lv - 1];
    const owned = lv <= cur;
    const lines = [String(tier.desc || '')];
    if (!owned) {
      lines.push(I18N.tf('UI/Talents/TipCost', { 0: tier.cost }));
      if (tier.req) {
        const pre = Talents.byKey(tier.req.key);
        const ok = (info.levels[tier.req.key] | 0) >= tier.req.level;
        lines.push(I18N.tf('UI/Talents/TipReq', { 0: pre ? pre.name : tier.req.key, 1: tier.req.level })
          + (ok ? '' : '  ✗'));
      }
    } else {
      lines.push(I18N.t('UI/Talents/Owned'));
    }
    if (!t.wired) lines.push(I18N.t('UI/Talents/NotWired'));

    // 与卡牌 tip 同构：name / rarity / rarityColor / rarityName / desc / anchor
    UI._tipSlide = !!(UI._tipOn || (performance.now() - (UI._tipHideAt || 0) < 120));
    if (UI._tipSlide) UI._tipAlpha = 1;
    UI._tip = {
      name: t.name,
      rarity: tier.rarity,
      rarityColor: this._rarityColor(tier.rarity),
      rarityName: this._rarityName(tier.rarity),
      desc: lines.join('\n'),
      stats: [],                 // 天赋没有卡面那种数值行，给空数组防布局取空
      anchor: el,
    };
    UI._tipOn = true;
  },

  _hideTip() {
    if (typeof UI !== 'undefined' && UI._hideTip) UI._hideTip();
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
    this._endHold(true);
    this._fx = [];
    if (this._fxRaf) { cancelAnimationFrame(this._fxRaf); this._fxRaf = 0; }
    this.refs.root.classList.add('hidden');
    this._hideTip();
  },
};
