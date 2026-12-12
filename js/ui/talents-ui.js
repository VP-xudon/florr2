// js/ui/talents-ui.js — 天赋窗口
//
// 形态（用户口径）：一张很大的平面图，天赋图标按坐标铺在上面，按住空白处拖动查看。
// 不是列表、不是分页 —— 就是一整张图。
//
// 数据流：
//   · 静态数据 TALENTS（js/talents-data.js）：名字、坐标、每级花费/前置/说明；
//   · 动态状态走服务端 req('talents')：已买等级 + TP（服务端权威，客户端不算账）。
//
// 颜色规则（用户口径）：
//   · 已买         = 该级稀有度的标志色（满色）
//   · 买得起未买   = 标志色偏暗（还能看出是什么颜色）
//   · 买不起       = 完全灰
//   另外：前置没满足的也按"完全灰"处理（点了也没用）。
'use strict';

const TalentsUI = {
  game: null,
  refs: null,
  open_: false,
  info: null,          // 服务端摘要 { levels, tp, spent, available, level }
  _drag: null,
  _pan: { x: 0, y: 0 },
  _nodes: null,        // key -> DOM 节点
  _busy: false,
  _tip: null,

  // 每个天赋一个图标符号（不引外部图片：素材里没有天赋图标，用符号最稳）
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
    root.id = 'talentsWin';
    root.className = 'talents-win hidden';
    root.innerHTML = `
      <div class="talents-mask"></div>
      <div class="talents-shell">
        <div class="talents-viewport" id="talViewport">
          <div class="talents-plane" id="talPlane">
            <svg class="talents-links" id="talLinks"></svg>
            <div class="talents-core" id="talCore"><span>✿</span></div>
          </div>
        </div>
        <div class="talents-tp">
          <b id="talTp">0</b><span>TP</span>
        </div>
        <div class="talents-hint" id="talHint"></div>
        <button class="talents-reset" id="talReset">RESET</button>
        <button class="talents-close" id="talClose">✕</button>
      </div>`;
    document.body.appendChild(root);
    this.refs = {
      root,
      viewport: root.querySelector('#talViewport'),
      plane: root.querySelector('#talPlane'),
      links: root.querySelector('#talLinks'),
      core: root.querySelector('#talCore'),
      tp: root.querySelector('#talTp'),
      reset: root.querySelector('#talReset'),
      close: root.querySelector('#talClose'),
      hint: root.querySelector('#talHint'),
    };
    this._build();
    this._bindPan();
    this.refs.close.addEventListener('click', () => this.close());
    this.refs.root.querySelector('.talents-mask').addEventListener('click', () => this.close());
    this.refs.reset.addEventListener('click', () => this._reset());
  },

  // ---------------- 构建大图（只做一次，之后只改颜色/数字） ----------------
  _build() {
    const plane = this.refs.plane;
    const links = this.refs.links;
    this._nodes = Object.create(null);
    // 平面尺寸：按所有坐标的外接框 + 余量（加天赋不用改这里）
    let minX = 0, maxX = 0, minY = 0, maxY = 0;
    for (const t of TALENTS) {
      minX = Math.min(minX, t.x); maxX = Math.max(maxX, t.x);
      minY = Math.min(minY, t.y); maxY = Math.max(maxY, t.y);
    }
    const PAD = 260;
    const W = (maxX - minX) + PAD * 2;
    const H = (maxY - minY) + PAD * 2;
    this._origin = { x: -minX + PAD, y: -minY + PAD };
    plane.style.width = W + 'px';
    plane.style.height = H + 'px';
    links.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    links.setAttribute('width', W);
    links.setAttribute('height', H);

    // 前置连线：从"前置天赋"连到"依赖它的天赋"
    const paths = [];
    for (const t of TALENTS) {
      for (const tier of t.tiers) {
        if (!tier.req) continue;
        const pre = Talents.byKey(tier.req.key);
        if (!pre) continue;
        const a = this._pos(pre), b = this._pos(t);
        paths.push(`<line class="tal-link" data-from="${pre.key}" data-to="${t.key}" x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}"/>`);
      }
    }
    links.innerHTML = paths.join('');

    // 花心
    const c = this._pos({ x: 0, y: 0 });
    this.refs.core.style.left = c.x + 'px';
    this.refs.core.style.top = c.y + 'px';

    // 图标
    for (const t of TALENTS) {
      const p = this._pos(t);
      const el = document.createElement('button');
      el.className = 'tal-node';
      el.style.left = p.x + 'px';
      el.style.top = p.y + 'px';
      el.dataset.key = t.key;
      el.innerHTML = `<span class="tal-glyph">${this.GLYPH[t.key] || '◆'}</span>`
        + `<span class="tal-lv"></span>`
        + `<span class="tal-name">${t.name}</span>`;
      el.addEventListener('pointerdown', (e) => { e.stopPropagation(); });   // 不触发拖动
      el.addEventListener('click', (e) => { e.stopPropagation(); this._onClick(t, e); });
      el.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); this._onRefund(t); });
      el.addEventListener('pointerenter', () => this._showTip(t, el));
      el.addEventListener('pointerleave', () => this._hideTip());
      plane.appendChild(el);
      this._nodes[t.key] = el;
    }
  },

  _pos(t) {
    return { x: this._origin.x + t.x, y: this._origin.y + t.y };
  },

  // ---------------- 拖动 ----------------
  _bindPan() {
    const vp = this.refs.viewport;
    const plane = this.refs.plane;
    vp.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      this._drag = {
        id: e.pointerId,
        sx: e.clientX, sy: e.clientY,
        ox: this._pan.x, oy: this._pan.y,
      };
      vp.classList.add('dragging');
      try { vp.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      e.preventDefault();
    });
    vp.addEventListener('pointermove', (e) => {
      if (!this._drag || e.pointerId !== this._drag.id) return;
      const dx = e.clientX - this._drag.sx;
      const dy = e.clientY - this._drag.sy;
      this._setPan(this._drag.ox + dx, this._drag.oy + dy);
    });
    const end = (e) => {
      if (!this._drag || e.pointerId !== this._drag.id) return;
      this._drag = null;
      vp.classList.remove('dragging');
      try { vp.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    };
    vp.addEventListener('pointerup', end);
    vp.addEventListener('pointercancel', end);
    // 滚轮也能平移（触控板习惯），横向用 shift
    vp.addEventListener('wheel', (e) => {
      e.preventDefault();
      const k = e.shiftKey ? 1 : 0.6;
      this._setPan(this._pan.x - e.deltaX * k, this._pan.y - e.deltaY * k);
    }, { passive: false });
  },

  _setPan(x, y) {
    const vp = this.refs.viewport;
    const plane = this.refs.plane;
    // 夹住：图比视口大时不许拖出边界；图比视口小时居中
    const maxX = 0, maxY = 0;
    const minX = Math.min(0, vp.clientWidth - plane.offsetWidth);
    const minY = Math.min(0, vp.clientHeight - plane.offsetHeight);
    this._pan.x = Math.max(minX, Math.min(maxX, x));
    this._pan.y = Math.max(minY, Math.min(maxY, y));
    plane.style.transform = 'translate(' + this._pan.x + 'px,' + this._pan.y + 'px)';
  },

  // 打开时把花心放到视口中央
  _center() {
    const vp = this.refs.viewport;
    const plane = this.refs.plane;
    const c = this._pos({ x: 0, y: 0 });
    this._setPan(vp.clientWidth / 2 - c.x, vp.clientHeight / 2 - c.y);
  },

  // ---------------- 与服务端同步 ----------------
  async refresh() {
    const g = this.game;
    if (!g || !g.net) return;
    try {
      const r = await g.net.request('talents', { op: 'info' });
      if (r && !r.error) this._apply(r);
    } catch (e) { /* 离线/单机：保持上一次的显示 */ }
  },

  _apply(info) {
    this.info = info;
    if (this.refs.tp) this.refs.tp.textContent = String(info.available | 0);
    const levels = info.levels || {};
    // 图标三态着色
    for (const t of TALENTS) {
      const el = this._nodes[t.key];
      if (!el) continue;
      const lv = levels[t.key] | 0;
      const max = t.tiers.length;
      const lvEl = el.querySelector('.tal-lv');
      lvEl.textContent = lv > 0 ? (lv + '/' + max) : '';
      // 下一级（已满级就看当前级）的稀有度决定颜色
      const showIdx = Math.min(max, lv > 0 ? lv : 1) - 1;
      const rarity = t.tiers[Math.max(0, showIdx)].rarity;
      const nextTier = (lv < max) ? t.tiers[lv] : null;
      const afford = nextTier ? (nextTier.cost <= (info.available | 0)) : false;
      const prereq = nextTier ? Talents.reqMet(t.key, lv + 1, levels) : true;
      el.classList.toggle('owned', lv > 0);
      el.classList.toggle('afford', !!(nextTier && afford && prereq));
      el.classList.toggle('poor', !!(nextTier && (!afford || !prereq)));
      el.classList.toggle('maxed', lv >= max);
      el.dataset.rarity = rarity;
      el.style.setProperty('--tal-color', this._rarityColor(rarity));
    }
    // 连线：两端都买过 = 亮
    const links = this.refs.links.querySelectorAll('.tal-link');
    for (const ln of links) {
      const on = (levels[ln.dataset.from] | 0) > 0 && (levels[ln.dataset.to] | 0) > 0;
      ln.classList.toggle('on', on);
    }
  },

  _rarityColor(rarity) {
    // 与卡面同一套稀有度色（CardRenderer.rarityColor），拿不到时退回一张表
    if (typeof CardRenderer !== 'undefined' && CardRenderer.rarityColor) {
      try { return CardRenderer.rarityColor(rarity); } catch (e) { /* 往下兜底 */ }
    }
    const F = {
      common: '#7eef6d', unusual: '#ffe65d', rare: '#4a76ff', epic: '#bf5cff',
      legendary: '#ff2d55', mythic: '#2affd5', ultra: '#ff8a2b', super: '#1c1c1c',
      eternal: '#b6f7ff',
    };
    return F[rarity] || '#cccccc';
  },

  // ---------------- 交互 ----------------
  async _onClick(t, e) {
    if (this._busy) return;
    const lv = (this.info && this.info.levels && this.info.levels[t.key]) | 0;
    const max = t.tiers.length;
    if (lv >= max) {
      // 满级：点一下退一级（与 wiki"点已解锁即 refund"一致，右键也能退）
      this._onRefund(t);
      return;
    }
    // 一次买一级：wiki 允许"按住一次买多级"，但那是长按；单击就一级，最不容易误操作
    this._busy = true;
    try {
      const r = await this.game.net.request('talents', { op: 'buy', key: t.key, level: lv + 1 });
      if (r && !r.error) this._apply(r);
      else this._flashHint(this._errText(r && r.error));
    } catch (err) {
      this._flashHint('network');
    } finally {
      this._busy = false;
      this._showTip(t, this._nodes[t.key]);
    }
  },

  async _onRefund(t) {
    if (this._busy) return;
    const lv = (this.info && this.info.levels && this.info.levels[t.key]) | 0;
    if (lv <= 0) return;
    this._busy = true;
    try {
      const r = await this.game.net.request('talents', { op: 'refund', key: t.key });
      if (r && !r.error) this._apply(r);
    } catch (e) { /* ignore */ } finally {
      this._busy = false;
      this._showTip(t, this._nodes[t.key]);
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
    const map = {
      no_tp: 'UI/Talents/Err/NoTP',
      need_prereq: 'UI/Talents/Err/Prereq',
      no_change: 'UI/Talents/Err/NoChange',
    };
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
  _showTip(t, el) {
    const info = this.info || { levels: {}, available: 0 };
    const lv = (info.levels[t.key] | 0);
    const max = t.tiers.length;
    const next = (lv < max) ? t.tiers[lv] : null;
    const cur = lv > 0 ? t.tiers[lv - 1] : null;
    const rows = [];
    rows.push('<div class="tal-tip-name">' + t.name + '</div>');
    rows.push('<div class="tal-tip-lv">'
      + I18N.tf('UI/Talents/TipLevel', { 0: lv, 1: max }) + '</div>');
    // 当前级效果
    if (cur) rows.push('<div class="tal-tip-cur">' + this._esc(cur.desc) + '</div>');
    // 下一级
    if (next) {
      rows.push('<div class="tal-tip-next">' + I18N.t('UI/Talents/TipNext') + ' '
        + this._esc(next.desc) + '</div>');
      rows.push('<div class="tal-tip-cost">' + next.cost + ' TP</div>');
      if (next.req) {
        const pre = Talents.byKey(next.req.key);
        const ok = (info.levels[next.req.key] | 0) >= next.req.level;
        rows.push('<div class="tal-tip-req' + (ok ? '' : ' bad') + '">'
          + I18N.tf('UI/Talents/TipReq', { 0: pre ? pre.name : next.req.key, 1: next.req.level })
          + '</div>');
      }
    } else {
      rows.push('<div class="tal-tip-max">' + I18N.t('UI/Talents/TipMax') + '</div>');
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
    // 定位：图标右侧；贴边就翻到左侧
    const r = el.getBoundingClientRect();
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    let x = r.right + 12, y = r.top - 6;
    if (x + tw > window.innerWidth - 8) x = r.left - tw - 12;
    if (y + th > window.innerHeight - 8) y = window.innerHeight - th - 8;
    if (y < 8) y = 8;
    tip.style.left = Math.round(x) + 'px';
    tip.style.top = Math.round(y) + 'px';
  },

  _hideTip() {
    if (this._tip) this._tip.classList.remove('on');
  },

  _esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  },

  // ---------------- 开关 ----------------
  isOpen() { return this.open_; },

  toggle() { if (this.open_) this.close(); else this.open(); },

  open() {
    if (this.open_) return;
    this.open_ = true;
    this.refs.root.classList.remove('hidden');
    // 打开时重新拉一次：等级可能刚变过（升级 / 管理端给等级）
    this.refresh().then(() => this._center());
    setTimeout(() => this._center(), 30);   // 首帧 clientWidth 可能还是 0
    // 【窗口开着时的实时刷新】：用户要求"等级变化 -> TP 立刻对应"。
    // 升级/管理端给等级都发生在服务端，没有专门的推送事件，这里用低频轮询兜住
    // （1.5s 一次、只发一个小 req；窗口关掉立刻停，不常驻）。
    this._stopTick();
    this._tick = setInterval(() => { if (this.open_) this.refresh(); }, 1500);
  },

  _stopTick() {
    if (this._tick) { clearInterval(this._tick); this._tick = null; }
  },

  close() {
    if (!this.open_) return;
    this.open_ = false;
    this._stopTick();
    this.refs.root.classList.add('hidden');
    this._hideTip();
  },
};
