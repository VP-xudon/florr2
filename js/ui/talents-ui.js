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

  // 图标用【内联 SVG】而不是 Unicode 符号：
  // 符号靠字体渲染，headless / 缺字体的机器上会掉成 "×"（截图里就是这么发现的），
  // 而且字重和颜色都不受控（用户："太细、不是白色"）。SVG 用纯白填充 + 粗笔画，
  // 在任何机器上都一样。viewBox 统一 -12..12，按 26px 渲染。
  GLYPH: {
    health: '<path d="M0,-5.5 C-7,-12 -14,-3 0,9 C14,-3 7,-12 0,-5.5Z"/>',
    petalHealth: '<circle cx="0" cy="-5" r="3.6"/><circle cx="5" cy="2" r="3.6"/><circle cx="-5" cy="2" r="3.6"/><circle cx="0" cy="2" r="3.2"/>',
    sharpEdges: '<path d="M0,-9 L8,7 L-8,7Z"/>',
    reach: '<path d="M-9,0 H5 M2,-6 L9,0 L2,6" stroke="#fff" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/>',
    loadout: '<rect x="-8" y="-8" width="6.6" height="6.6"/><rect x="1.4" y="-8" width="6.6" height="6.6"/><rect x="-8" y="1.4" width="6.6" height="6.6"/><rect x="1.4" y="1.4" width="6.6" height="6.6"/>',
    antennae: '<path d="M-9,0 C-5,-7 5,-7 9,0 C5,7 -5,7 -9,0Z"/><circle cx="0" cy="0" r="3" fill="#1a1a1a"/>',
    duplicator: '<circle cx="-4" cy="0" r="6" fill="none" stroke="#fff" stroke-width="2.6"/><circle cx="4" cy="0" r="6" fill="none" stroke="#fff" stroke-width="2.6"/>',
    magnetism: '<circle cx="0" cy="0" r="8" fill="none" stroke="#fff" stroke-width="2.8"/><circle cx="0" cy="0" r="3"/>',
    reload: '<path d="M7,-4 A8,8 0 1 0 8,3" fill="none" stroke="#fff" stroke-width="2.8" stroke-linecap="round"/><path d="M7,-9 L7,-3 L1,-3" fill="none" stroke="#fff" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>',
    petalRotation: '<path d="M-7,-5 A8,8 0 1 1 -8,3" fill="none" stroke="#fff" stroke-width="2.8" stroke-linecap="round"/><path d="M-11,0 L-6,-5 L-4,1Z"/>',
    secondChance: '<path d="M-2.6,-8 H2.6 V-2.6 H8 V2.6 H2.6 V8 H-2.6 V2.6 H-8 V-2.6 H-2.6Z"/>',
    medic: '<rect x="-8" y="-8" width="16" height="16" rx="3" fill="none" stroke="#fff" stroke-width="2.4"/><path d="M-1.8,-5 H1.8 V-1.8 H5 V1.8 H1.8 V5 H-1.8 V1.8 H-5 V-1.8 H-1.8Z"/>',
    summoner: '<path d="M0,-9 L2.6,-2.6 L9,-2.6 L3.9,1.4 L5.9,8 L0,4 L-5.9,8 L-3.9,1.4 L-9,-2.6 L-2.6,-2.6Z"/>',
    luck: '<path d="M0,-9 C1,-3 3,-1 9,0 C3,1 1,3 0,9 C-1,3 -3,1 -9,0 C-3,-1 -1,-3 0,-9Z"/>',
    poison: '<circle cx="0" cy="-1" r="7.4"/><circle cx="-2.8" cy="-2.6" r="1.9" fill="#1a1a1a"/><circle cx="2.8" cy="-2.6" r="1.9" fill="#1a1a1a"/><rect x="-3.4" y="3.6" width="6.8" height="1.9" fill="#1a1a1a"/>',
    concentratedPoison: '<path d="M0,-9 L8,6 L-8,6Z"/><circle cx="0" cy="1" r="2.4" fill="#1a1a1a"/>',
    bodyToxicity: '<circle cx="0" cy="0" r="8" fill="none" stroke="#fff" stroke-width="2.6"/><path d="M0,-4.6 V4.6 M-4.6,0 H4.6 M-3.2,-3.2 L3.2,3.2 M3.2,-3.2 L-3.2,3.2" stroke="#fff" stroke-width="2.2" stroke-linecap="round"/>',
    crafting: '<path d="M-8,5 L-2,-1 M-2,-1 L-5,-4 M-2,-1 L1,2" stroke="#fff" stroke-width="3" fill="none" stroke-linecap="round"/><path d="M3,-9 L9,-3 L5,1 L-1,-5Z"/>',
    talentedCrafting: '<path d="M0,-9 L7.8,-4.5 V4.5 L0,9 L-7.8,4.5 V-4.5Z" fill="none" stroke="#fff" stroke-width="2.6"/><circle cx="0" cy="0" r="2.8"/>',
    salvaging: '<path d="M-6,-6 A8,8 0 0 1 6,-6" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round"/><path d="M-8,-9 L-6,-4 L-2,-7Z"/><path d="M6,6 A8,8 0 0 1 -6,6" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round"/><path d="M8,9 L6,4 L2,7Z"/>',
    rigidBody: '<rect x="-7.4" y="-7.4" width="14.8" height="14.8" rx="2.4" fill="none" stroke="#fff" stroke-width="2.8"/><rect x="-2.6" y="-2.6" width="5.2" height="5.2"/>',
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
    // 正交列树：x 由数据给，等级沿列垂直向下
    const posOf = (t, lv) => ({ x: t.x, y: t.y + (lv - 1) * GAP });
    let minX = 0, maxX = 0, minY = 0, maxY = 0;
    for (const t of TALENTS) {
      for (let lv = 1; lv <= t.tiers.length; lv++) {
        const p = posOf(t, lv);
        minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
        minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
      }
    }
    const PADX = 90, PADY = 70, TOP = 130;      // TOP = 根节点与总线占的高度
    const W = (maxX - minX) + PADX * 2;
    const H = (maxY - minY) + PADY * 2 + TOP;
    this._origin = { x: -minX + PADX, y: -minY + PADY + TOP };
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

    // ---- 连线：全部正交（垂直 / 水平），零斜线 ----
    //   ① 天赋内 L(n)->L(n+1)：垂直线
    //   ② 根 -> 每列 L1：先垂直到"总线"，再水平到该列 x，再垂直落到 L1
    //   ③ 跨天赋：从前置的 L(req) 水平到目标列 x，再垂直落到 L1
    // 正交线即使有交叉也像电路板，是"整齐"的；斜线（圆形布局）才会显得乱飞。
    const segs = [];
    const line = (x1, y1, x2, y2, cls, d) => {
      segs.push(`<line class="${cls}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"${d ? ' data-d="' + d + '"' : ''}/>`);
    };
    // 根节点：所有列的顶部中央（x 取所有列 x 的中点，y 在 TOP 区里）。
    // 【必须在 busY 之前定义】：const 有 TDZ，放到后面会 ReferenceError，
    // 整个 _build 抛异常 —— 表现就是"窗口里一个圆都没有"（截图验证过）。
    const midX = (minX + maxX) / 2;
    const rootPos = { x: this._origin.x + midX, y: this._origin.y - PADY - TOP + 46 };
    this._rootPos = rootPos;
    const busY = rootPos.y + 52;      // 横向总线的高度

    // 横向总线【只画一条】：以前每列都画一次 rootPos.x -> p1.x，21 条叠在一起，
    // 又粗又黑像一堵墙。现在从左端画到右端，各列只画"从总线垂落到 L1"那一段。
    if (TALENTS.length) {
      const xs = TALENTS.map((t) => at(t, 1).x);
      line(Math.min.apply(null, xs), busY, Math.max.apply(null, xs), busY, 'tal-link tal-link-bus', '');
      line(rootPos.x, rootPos.y + NODE_R, rootPos.x, busY, 'tal-link tal-link-root', '');
    }
    for (const t of TALENTS) {
      // ① 列内竖线
      for (let lv = 1; lv < t.tiers.length; lv++) {
        const a = at(t, lv), b = at(t, lv + 1);
        line(a.x, a.y + NODE_R, b.x, b.y - NODE_R, 'tal-link', t.key + ':' + (lv + 1));
      }
      const first = t.tiers[0];
      const p1 = at(t, 1);
      if (first.req) {
        // ③ 跨列：前置那一级 -> 水平 -> 垂直
        const pre = Talents.byKey(first.req.key);
        if (pre) {
          const from = at(pre, Math.min(first.req.level, pre.tiers.length));
          // 从圆边缘出发/落脚，避免线头扎进圆里
          line(from.x + (p1.x >= from.x ? NODE_R : -NODE_R), from.y, p1.x, from.y, 'tal-link', t.key + ':1');
          line(p1.x, from.y, p1.x, p1.y - NODE_R, 'tal-link', t.key + ':1');
        }
      } else {
        // ② 总线已经在上面画过了，这里只补"从总线垂落到 L1"
        line(p1.x, busY, p1.x, p1.y - NODE_R, 'tal-link tal-link-root', t.key + ':1');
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
        // 图标（SVG，纯白粗笔画）+ 右上角花费小圆
        el.innerHTML = `<svg class="tal-glyph" viewBox="-12 -12 24 24" aria-hidden="true">${this.GLYPH[t.key] || '<circle r="6"/>'}</svg>`
          + `<span class="tal-cost">${tier.cost}</span>`;
        el.dataset.cost = String(tier.cost);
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
    // 【只有真的变了才动 DOM】：tooltip 引擎在"锚点位置变化 > 0.5px"时会自动隐藏悬浮框，
    // 而 1.5 秒一次的轮询如果每次都 classList.toggle / setProperty，就会触发 reflow，
    // 锚点 rect 跟着动一点 -> 悬浮框闪一下消失（用户报的现象）。
    // 这里用一份签名做短路：数据没变就直接返回。
    const sig = JSON.stringify([info && info.levels, info && info.available]);
    if (sig === this._lastSig) return;
    this._lastSig = sig;
    // 悬浮框开着的话，重绘后把它按原来的节点重新挂一次（保持连续显示）
    const keep = (this._tipOpen && this._tipKey) ? this._tipKey : null;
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
    // Loadout 天赋可能刚改了槽位数量：立刻按新数量补槽（客户端侧的唯一入口）
    if (this.game && typeof this.game._resizeSlots === 'function') {
      try { this.game._resizeSlots(); } catch (e) { /* 还没进游戏 */ }
    }
    if (keep) {
      const el = this._nodes[keep];
      const t = keep.indexOf(':') > 0 ? Talents.byKey(keep.split(':')[0]) : null;
      const lv = parseInt(keep.split(':')[1], 10) || 1;
      if (el && t && el.isConnected) this._showTip(t, lv, el);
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
    this._tipOpen = true;
    this._tipKey = t.key + ':' + lv;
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
    this._tipOpen = false;
    this._tipKey = null;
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
