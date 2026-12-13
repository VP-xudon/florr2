// js/ui/talents-ui.js — 天赋窗口
//
// 形态（用户口径，逐条对应）：
//   · 标准窗口：.window + .win-head + .win-close，和背包/合成/公会同一套引擎；
//   · 【圆形树】：根节点钉在窗口【下底边中心】，天赋沿圆周分布，等级沿【径向】向外；
//   · 【滚轮 / 拖拽 = 旋转】（不是平移）：整个圆盘绕圆心转，根不动；
//   · 每个等级一个圆；长按 3 秒解锁；解锁时爆一圈粒子 + 整个窗口震动。
//
// 数据：TALENTS（js/talents-data.js，x/y 不再用于布局，只留作数据）
// 状态：服务端 req('talents')
'use strict';

const TalentsUI = {
  game: null,
  refs: null,
  open_: false,
  info: null,
  _rot: 0,             // 圆盘旋转角（左右拖 = 转盘）
  _drag: null,
  _nodes: null,
  _busy: false,
  _tip: null,
  _tick: null,
  _placeQueued: false,
  _holdT: null,
  _hold: null,
  _fx: null,
  _fxRaf: 0,

  HOLD_MS: 1500,       // 长按解锁时长（用户口径：1.5 秒）
  // 圆周半径：圆直径变成 88 之后，21 个均分 360° 需要弧长 ≥ 96px，
  // 所以 R0 ≥ 96*21/(2π) ≈ 321。取 340 留余量（内圈不叠）。
  // R0 / GAP 现在全部由 _place 按窗口尺寸算（见 _place 里的 avail）。
  // 这里只留一个兜底默认值，给 _playSpawn 在首次 _place 之前调用时用。
  R0: 90,
  ROOT_GAP: 30,        // 根节点离窗口下底边的距离
  NODE_R: 30,          // 兜底圆半径；实际由 _place 按 GAP 算（见 _place 里的 nodeR）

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
          <img src="assets/ui/btn-close.svg?v=6" alt="">
        </button>
      </div>
      <div class="tal-viewport" id="talViewport">
        <canvas class="tal-fx" id="talFx"></canvas>
        <svg class="tal-links" id="talLinks"></svg>
        <div class="tal-root" id="talRoot"><span>✿</span></div>
      </div>
      <div class="tal-tp"><b id="talTp">0</b><span>TP</span></div>
      <div class="tal-body" id="talBody">
        <div class="tal-body-row"><span class="tal-body-k" id="talBodyDmgK"></span><b class="tal-body-v dmg" id="talBodyDmg">0</b></div>
        <div class="tal-body-row"><span class="tal-body-k" id="talBodyHpK"></span><b class="tal-body-v hp" id="talBodyHp">0</b></div>
      </div>
      <button class="tal-reset" id="talReset"></button>
      <div class="tal-hint" id="talHint"></div>`;
    document.body.appendChild(root);
    this.refs = {
      root,
      viewport: root.querySelector('#talViewport'),
      links: root.querySelector('#talLinks'),
      rootNode: root.querySelector('#talRoot'),
      tp: root.querySelector('#talTp'),
      reset: root.querySelector('#talReset'),
      hint: root.querySelector('#talHint'),
      title: root.querySelector('.win-title'),
      fx: root.querySelector('#talFx'),
      bodyDmg: root.querySelector('#talBodyDmg'),
      bodyHp: root.querySelector('#talBodyHp'),
      bodyDmgK: root.querySelector('#talBodyDmgK'),
      bodyHpK: root.querySelector('#talBodyHpK'),
    };
    this._build();
    this._bindInput();
    this.refs.reset.addEventListener('click', () => this._reset());
    window.addEventListener('resize', () => { if (this.open_) this._place(); });
  },

  _localize() {
    if (this.refs.title) this.refs.title.textContent = I18N.t('UI/Talents/Title');
    if (this.refs.reset) this.refs.reset.textContent = I18N.t('UI/Talents/Reset');
    // 左下角两个属性：和卡面悬浮框一样是 "名称: 数值"（冒号同色，数值用各自的色）
    if (this.refs.bodyDmgK) this.refs.bodyDmgK.textContent = I18N.t('UI/Talents/BodyDamage') + ':';
    if (this.refs.bodyHpK) this.refs.bodyHpK.textContent = I18N.t('UI/Talents/BodyHealth') + ':';
  },

  // 玩家本体的数值（服务端 recompute 算出来的，含天赋加成），实时刷
  _syncBody() {
    const p = this.game && this.game.player;
    if (!p) return;
    const dmg = Math.round(p.bodyDmg || 0);
    const hp = Math.round(p.maxHp || 0);
    if (this.refs.bodyDmg && this.refs.bodyDmg.textContent !== String(dmg)) {
      this.refs.bodyDmg.textContent = String(dmg);
    }
    if (this.refs.bodyHp && this.refs.bodyHp.textContent !== String(hp)) {
      this.refs.bodyHp.textContent = String(hp);
    }
  },

  // ---------------- 建节点（只建一次；位置由 _place 负责） ----------------
  _build() {
    const vp = this.refs.viewport;
    this._nodes = Object.create(null);
    const NODE_R = this.NODE_R;
    this._nodeR = NODE_R;

    // 根节点
    const rootEl = this.refs.rootNode;

    for (const t of TALENTS) {
      for (let lv = 1; lv <= t.tiers.length; lv++) {
        const tier = t.tiers[lv - 1];
        const el = document.createElement('button');
        el.className = 'tal-node';
        el.dataset.key = t.key;
        el.dataset.level = String(lv);
        el.dataset.rarity = tier.rarity;
        // 【用维基原版图标】：assets/ui/talents/<key>.svg 是从 fandom 的 PNG
        // 经 tools/vectorize.py 转出来的（dev/_fetch_talent_icons.js 生成）。
        // 万一某个图标没转成功（404），退回内置的几何 SVG，不至于空白。
        el.innerHTML = `<img class="tal-glyph" alt="" src="assets/ui/talents/${t.key}.svg?v=6">`
          + `<span class="tal-cost">${tier.cost}</span>`;
        const img = el.querySelector('.tal-glyph');
        if (img) {
          img.addEventListener('error', () => {
            if (img.dataset.fallback) return;
            img.dataset.fallback = '1';
            const span = document.createElement('span');
            span.className = 'tal-glyph tal-glyph-fb';
            span.innerHTML = `<svg viewBox="-12 -12 24 24">${this.GLYPH[t.key] || '<circle r="6"/>'}</svg>`;
            img.replaceWith(span);
          });
        }
        el.style.width = el.style.height = (NODE_R * 2) + 'px';
        el.style.margin = (-NODE_R) + 'px 0 0 ' + (-NODE_R) + 'px';
        el.addEventListener('pointerdown', (e) => {
          e.stopPropagation();
          if (e.button != null && e.button !== 0 && e.pointerType === 'mouse') return;
          this._beginHold(t, lv, el);
        });
        el.addEventListener('pointerup', (e) => { e.stopPropagation(); this._endHold(); });
        el.addEventListener('pointercancel', () => this._endHold());
        el.addEventListener('pointerleave', () => { this._endHold(); this._hideTip(); });
        el.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); this._onRefund(t); });
        el.addEventListener('pointerenter', () => this._showTip(t, lv, el));
        vp.appendChild(el);
        this._nodes[t.key + ':' + lv] = el;
      }
    }
    rootEl.style.width = rootEl.style.height = '64px';
    rootEl.style.margin = '-32px 0 0 -32px';
  },

  // ---------------- 布局：自动（不硬编码任何位置） ----------------
  // 用户口径："别硬编码位置了" + "和根节点的距离尽可能缩短" + "整张图柔性、不溢出"。
  //
  // 算法：
  //   ① 依赖图 -> DFS 顺序：父节点后面紧跟它的子节点，所以【有依赖的天赋角度必然相邻】
  //      （相邻就不会跨扇区，也就不会有交叉）；
  //   ② depth（跨天赋依赖深度）决定起始半径，深一层往外一格；
  //   ③ R0 / GAP 全部按窗口尺寸算出来，让最长的分支刚好落在窗口内 —— 不硬编码。
  _depths() {
    if (this._depthCache) return this._depthCache;
    const pre = {};
    for (const t of TALENTS) {
      const r = t.tiers[0].req;
      pre[t.key] = (r && Talents.byKey(r.key)) ? r.key : null;
    }
    const d = {};
    const calc = (k, guard) => {
      if (d[k] != null) return d[k];
      if (guard > 32) return 0;
      const p = pre[k];
      d[k] = p ? (calc(p, guard + 1) + 1) : 0;
      return d[k];
    };
    for (const t of TALENTS) calc(t.key, 0);
    this._depthCache = d;
    return d;
  },

  // DFS 顺序：无前置的先来，然后深度优先展开子节点
  _order() {
    if (this._orderCache) return this._orderCache;
    const pre = {};
    for (const t of TALENTS) {
      const r = t.tiers[0].req;
      pre[t.key] = (r && Talents.byKey(r.key)) ? r.key : null;
    }
    const kids = {};
    for (const t of TALENTS) {
      const p = pre[t.key];
      if (p) (kids[p] = kids[p] || []).push(t.key);
    }
    const out = [];
    const seen = new Set();
    const visit = (k) => {
      if (seen.has(k)) return;
      seen.add(k);
      out.push(k);
      const ks = kids[k] || [];
      for (const c of ks) visit(c);
    };
    for (const t of TALENTS) if (!pre[t.key]) visit(t.key);
    for (const t of TALENTS) visit(t.key);      // 兜底（理论上不会走到）
    this._orderCache = out;
    return out;
  },

  _place() {
    this._placeQueued = false;
    const vp = this.refs.viewport;
    if (!vp) return;
    const W = vp.clientWidth, H = vp.clientHeight;
    if (!W || !H) return;

    // 【根节点钉在下底边中心】（用户反复强调，别再动）
    const cx = W / 2;
    const cy = H - 34;
    const rootPos = { x: cx, y: cy };
    this._rootPos = rootPos;

    const order = this._order();
    const depths = this._depths();
    const N = TALENTS.length;
    const idxOf = {};
    order.forEach((k, i) => { idxOf[k] = i; });

    // 【视野内展开 / 视野外压缩】—— 正版 florr 的做法：
    // 每条分支的径向间距按"它离视野正上方有多偏"自适应。
    //   正上方（面向玩家）= 完全展开；两侧 = 压到最短（重叠也无所谓，反正看不全）。
    // 旋转时角度连续变化 -> k 连续变化 -> 位置平滑过渡，不会跳。
    // 【R0 保持小】（用户明确："R0 不准加大"）—— 分支靠近根，多余的挤在屏幕外。
    // 视野内的分支靠【角度展开】拉开，不靠加大半径。
    const R0_MIN = Math.max(46, Math.min(W, H) * 0.10);
    // 视野内的第一级要拉开到"相邻两条弧长 >= 圆直径"：18 条铺满 360° 后间隔 20°，
    // 20°*π/180*R0 >= 22 -> R0 >= 63。R0_MAX 就取这个量级（R0_MIN 保持小，用户要求）。
    const R0_MAX = Math.max(64, R0_MIN * 1.7);
    const GAP_MIN = Math.max(20, Math.min(W, H) * 0.040);
    const GAP_MAX = GAP_MIN * 3.0;
    const DEPTH_STEP = Math.min(22, GAP_MIN * 0.8);
    const nodeR = Math.max(11, Math.min(26, GAP_MAX * 0.42));
    this._nodeR = nodeR;
    this._R0 = R0_MAX; this._GAP = GAP_MAX;
    this._geo = { cx, cy, W, H, R0_MIN, R0_MAX, GAP_MIN, GAP_MAX, DEPTH_STEP, nodeR };

    // 【角度分布：中间展开、两端挤死】
    // t 是分支在 0..1 上的位置（0.5 = 正上方）。用 a = -π + π*(t - A*sin(2πt))：
    //   导数 = 1 - 2πA*cos(2πt)  ->  t=0.5（正上方）斜率最大（展开），
    //   t=0 / 1（两侧）斜率最小（几乎不占角度 -> 挤成一团、跑到屏幕外）。
    // 这样视野内只有少数几条分支、彼此拉得开；剩下的全挤在两侧，转过来才看得到。
    // 【A 必须 < 1/(2π) ≈ 0.159】：导数是 1 - 2πA*cos(2πt)，A 再大两端导数就变负，
    // 角度会反向 -> 两侧分支重叠成一团。0.145 是"中间够展开、两端够挤"的临界值。
    const A_SPREAD = 0.145;
    const angleOf = (i) => {
      const t = (i + 0.5) / N;
      const u = t - A_SPREAD * Math.sin(TAU * t);
      // 【铺满 360°】：根在下底边，只有上半圆在窗口里。
      // 上半圆的分支展开、下半圆的挤成一团（在窗口外，转过来才看到）。
      // 只铺 180° 的话 18 条分支全挤在可见区，怎么调都会重叠。
      // 以【正上方】为 t=0.5 的中心：t=0/1 落在正下方（窗口外），
      // 所以被压缩的那一端正好挤出屏幕，而不是压在左右两侧的可见区。
      return -Math.PI / 2 + TAU * (u - 0.5) + this._rot;
    };

    // 分支 i 的"朝向系数"：1 = 正对视野（正上方），0 = 背对
    const facing = (a) => {
      let d = a - (-Math.PI / 2);           // 与正上方的夹角
      while (d > Math.PI) d -= TAU;
      while (d < -Math.PI) d += TAU;
      return Math.max(0, Math.cos(d));       // 0..1
    };

    const pos = (key, lv) => {
      const i = idxOf[key] | 0;
      const a = angleOf(i);
      const k = facing(a);
      const r0 = R0_MIN + (R0_MAX - R0_MIN) * k;
      const gap = GAP_MIN + (GAP_MAX - GAP_MIN) * k;
      const r = r0 + (depths[key] || 0) * DEPTH_STEP * k + (lv - 1) * gap;
      return { x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r, a, k };
    };

    for (const t of TALENTS) {
      for (let lv = 1; lv <= t.tiers.length; lv++) {
        const el = this._nodes[t.key + ':' + lv];
        if (!el) continue;
        const p = pos(t.key, lv);
        el.style.left = p.x + 'px';
        el.style.top = p.y + 'px';
        el.style.width = el.style.height = (nodeR * 2) + 'px';
        el.style.margin = (-nodeR) + 'px 0 0 ' + (-nodeR) + 'px';
        el.style.setProperty('--glyph-size', Math.round(nodeR * 1.7) + 'px');
      }
    }
    this.refs.rootNode.style.left = rootPos.x + 'px';
    this.refs.rootNode.style.top = rootPos.y + 'px';

    // ---- 连线：天赋内直线（同一条射线）+ 跨天赋柔性曲线 ----
    const R = nodeR;
    const segs = [];
    const seg = (x1, y1, x2, y2, cls, d) => {
      segs.push(`<line class="${cls}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"${d ? ' data-d="' + d + '"' : ''}/>`);
    };
    const curve = (a, b, cls, d) => {
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const dx0 = mx - rootPos.x, dy0 = my - rootPos.y;
      const l0 = Math.hypot(dx0, dy0) || 1;
      const bow = Math.min(30, Math.hypot(b.x - a.x, b.y - a.y) * 0.2);
      const cx0 = mx + dx0 / l0 * bow, cy0 = my + dy0 / l0 * bow;
      segs.push(`<path class="${cls}" data-d="${d}" d="M ${a.x} ${a.y} Q ${cx0} ${cy0} ${b.x} ${b.y}"/>`);
    };

    for (const t of TALENTS) {
      for (let lv = 1; lv < t.tiers.length; lv++) {
        const a = pos(t.key, lv), b = pos(t.key, lv + 1);
        const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
        seg(a.x + dx / len * R, a.y + dy / len * R, b.x - dx / len * R, b.y - dy / len * R, 'tal-link', t.key + ':' + (lv + 1));
      }
      const first = t.tiers[0];
      const p1 = pos(t.key, 1);
      if (first.req && Talents.byKey(first.req.key)) {
        const pre = Talents.byKey(first.req.key);
        const from = pos(pre.key, Math.min(first.req.level, pre.tiers.length));
        const dx = p1.x - from.x, dy = p1.y - from.y, len = Math.hypot(dx, dy) || 1;
        curve({ x: from.x + dx / len * R, y: from.y + dy / len * R },
          { x: p1.x - dx / len * R, y: p1.y - dy / len * R }, 'tal-link tal-link-curve', t.key + ':1');
      } else {
        const dx = p1.x - rootPos.x, dy = p1.y - rootPos.y, len = Math.hypot(dx, dy) || 1;
        seg(rootPos.x + dx / len * 28, rootPos.y + dy / len * 28,
          p1.x - dx / len * R, p1.y - dy / len * R, 'tal-link tal-link-root', t.key + ':1');
      }
    }
    this.refs.links.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    this.refs.links.setAttribute('width', W);
    this.refs.links.setAttribute('height', H);
    this.refs.links.innerHTML = segs.join('');
    this._applyLinkState();
  },

  _applyLinkState() {
    const levels = (this.info && this.info.levels) || {};
    const links = this.refs.links.querySelectorAll('[data-d]');
    for (const ln of links) {
      const parts = String(ln.getAttribute('data-d')).split(':');
      const need = parseInt(parts[1], 10) || 1;
      ln.classList.toggle('on', (levels[parts[0]] | 0) >= need);
    }
  },

  // 视野最多能推多远：最外一级的半径 + 一点余量，再减掉窗口半高
  // （推到再远就只剩空白了，没意义）。
  // 【展开动画】：打开窗口时天赋从根节点向外"长"出来（按半径延迟，近的先出）。
  // 只在 open 时播一次；拖动/旋转重排不会重播（否则每次转都闪）。
  _playSpawn() {
    const vp = this.refs.viewport;
    if (!vp) return;
    vp.classList.remove('spawning');
    void vp.offsetWidth;
    // 每个节点的延迟按它到根的距离算（最多 0.5s）
    for (const key of Object.keys(this._nodes)) {
      const el = this._nodes[key];
      const parts = key.split(':');
      const t = Talents.byKey(parts[0]);
      if (!t) continue;
      const lv = parseInt(parts[1], 10) || 1;
      const r = (this._R0 || 90) + Math.max(0, lv - 1) * (this._GAP || 50);
      el.style.setProperty('--spawn-delay', Math.min(500, Math.round(r * 0.5)) + 'ms');
    }
    vp.classList.add('spawning');
    clearTimeout(this._spawnT);
    this._spawnT = setTimeout(() => vp.classList.remove('spawning'), 1200);
  },

  _queuePlace() {
    if (this._placeQueued) return;
    this._placeQueued = true;
    requestAnimationFrame(() => this._place());
  },

  // ---------------- 输入：拖拽 / 滚轮 = 旋转 ----------------
  _bindInput() {
    const vp = this.refs.viewport;
    // 【拖拽已取消】：整张图按窗口自适应、不溢出，不需要再拖视野。
    // 只保留滚轮旋转（根在圆心，转的时候它相对位置不变）。
    vp.addEventListener('wheel', (e) => {
      e.preventDefault();
      this._rot += (e.deltaY + e.deltaX) * 0.0016;
      this._queuePlace();
    }, { passive: false });
  },

  // ---------------- 与服务端同步 ----------------
  async refresh() {
    const g = this.game;
    if (!g || !g.net) return;
    try {
      const r = await g.net.request('talents', { op: 'info' });
      if (r && !r.error) this._apply(r);
    } catch (e) { /* 离线 */ }
  },

  _apply(info) {
    // 天赋摘要同时驱动客户端预测副本；窗口只更新 UI 而不更新 Player 会造成显示已购买、玩法仍是旧值。
    const levels = (info && info.levels && typeof info.levels === 'object') ? info.levels : {};
    const p = this.game && this.game.player;
    if (p && typeof Talents !== 'undefined') {
      const owned = {};
      for (const t of Talents.list) {
        const level = Math.max(0, Math.min(t.tiers.length, Math.floor(Number(levels[t.key]) || 0)));
        if (level > 0) owned[t.key] = level;
      }
      if (JSON.stringify(p.talents || {}) !== JSON.stringify(owned)) {
        p.talents = owned;
        if (typeof p.recompute === 'function') p.recompute();
        if (typeof this.game._resizeSlots === 'function') this.game._resizeSlots();
      }
    }
    // 数据没变就不动 DOM（tooltip 引擎"锚点位移 > 0.5px 就隐藏"，每次重排都会把悬浮框弄没）
    const sig = JSON.stringify([levels, info && info.available]);
    if (sig === this._lastSig) return;
    this._lastSig = sig;
    const keep = (this._tipOpen && this._tipKey) ? this._tipKey : null;
    this.info = info;
    if (this.refs.tp) this.refs.tp.textContent = String(info.available | 0);
    const avail = info.available | 0;
    for (const t of TALENTS) {
      const cur = levels[t.key] | 0;
      for (let lv = 1; lv <= t.tiers.length; lv++) {
        const el = this._nodes[t.key + ':' + lv];
        if (!el) continue;
        const tier = t.tiers[lv - 1];
        const owned = lv <= cur;
        const isNext = (lv === cur + 1);
        const prereqOk = isNext ? Talents.reqMet(t.key, lv, levels) : false;
        const canBuy = isNext && prereqOk && tier.cost <= avail;
        el.classList.toggle('owned', owned);
        el.classList.toggle('next', canBuy);
        el.classList.toggle('locked', !owned && !canBuy);
        // 天赋点不够买这一级 -> 角标数字变淡红（用户口径）
        el.classList.toggle('cant', !owned && tier.cost > avail);
        const col = this._rarityColor(tier.rarity);
        el.style.setProperty('--tal-color', col);
        el.style.setProperty('--tal-edge', this._shade(col, 0.62));
      }
    }
    this._applyLinkState();
    if (this.game && typeof this.game._resizeSlots === 'function') {
      try { this.game._resizeSlots(); } catch (e) { /* 还没进游戏 */ }
    }
    if (keep) {
      const parts = keep.split(':');
      const t = Talents.byKey(parts[0]);
      const el = this._nodes[keep];
      if (t && el && el.isConnected) this._showTip(t, parseInt(parts[1], 10) || 1, el);
    }
  },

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

  _rarityName(r) {
    const map = { common: 'Common', unusual: 'Unusual', rare: 'Rare', epic: 'Epic', legendary: 'Legendary',
      mythic: 'Mythic', ultra: 'Ultra', super: 'Super', eternal: 'Eternal' };
    return map[r] || r;
  },

  // ---------------- 长按 3 秒解锁 ----------------
  _beginHold(t, lv, el) {
    this._endHold();
    const cur = (this.info && this.info.levels && this.info.levels[t.key]) | 0;
    const action = (lv <= cur) ? 'refund' : 'buy';
    el.classList.add('holding');
    el.style.setProperty('--hold-ms', this.HOLD_MS + 'ms');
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

  _endHold() {
    if (this._holdT) { clearTimeout(this._holdT); this._holdT = null; }
    if (this._hold && this._hold.el) this._hold.el.classList.remove('holding');
    this._hold = null;
  },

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

  async _onRefund(t) {
    if (this._busy) return;
    const cur = (this.info && this.info.levels && this.info.levels[t.key]) | 0;
    if (cur <= 0) return;
    this._busy = true;
    try {
      const r = await this.game.net.request('talents', { op: 'refund', key: t.key });
      if (r && !r.error) this._apply(r);
    } catch (e) { /* ignore */ } finally { this._busy = false; this._hideTip(); }
  },

  async _reset() {
    if (this._busy) return;
    // 不弹确认框（用户口径）：重置就是全退，误点也只是回到"没点过天赋"。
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

  // ---------------- 解锁反馈：粒子 + 窗口震动 ----------------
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
    // 节点位置：直接用 style.left/top（已经是视口坐标，不受 zoom/rect 影响）
    const cx = parseFloat(el.style.left) || 0;
    const cy = parseFloat(el.style.top) || 0;
    if (!this._fx) this._fx = [];
    // 数量与速度对齐"合卡"那种爆感：80 颗、两档速度（慢的铺开、快的飞散）
    const N = 80;
    for (let i = 0; i < N; i++) {
      const a = Math.random() * TAU;
      const sp = (i % 3 === 0 ? 300 : 150) + Math.random() * 240;
      this._fx.push({
        x: cx, y: cy,
        vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
        s: 3 + Math.random() * 5,
        life: 0.45 + Math.random() * 0.45, max: 0.9,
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
    const decay = Math.pow(0.05, dt);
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

  // ---------------- 悬浮框：复用卡面/生物那个 canvas 引擎 ----------------
  _showTip(t, lv, el) {
    if (typeof UI === 'undefined' || !UI._drawTip) return;
    const info = this.info || { levels: {}, available: 0 };
    const cur = (info.levels[t.key] | 0);
    const tier = t.tiers[lv - 1];
    if (!tier) return;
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

    UI._tipSlide = !!(UI._tipOn || (performance.now() - (UI._tipHideAt || 0) < 120));
    if (UI._tipSlide) UI._tipAlpha = 1;
    this._tipOpen = true;
    this._tipKey = t.key + ':' + lv;
    UI._tipSticky = true;          // 见 tooltip.js 的 _hideTip：天赋的框不被重排干掉
    UI._tip = {
      name: t.name,
      rarity: tier.rarity,
      rarityColor: this._rarityColor(tier.rarity),
      rarityName: this._rarityName(tier.rarity),
      desc: lines.join('\n'),
      stats: [],
      anchor: el,
    };
    UI._tipOn = true;
  },

  _hideTip() {
    this._tipOpen = false;
    this._tipKey = null;
    if (typeof UI === 'undefined') return;
    UI._tipSticky = false;
    UI._tipOn = false;
    UI._tipHideAt = performance.now();
  },

  // ---------------- 开关 ----------------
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
    this._place();
    this._playSpawn();
    this.refresh();
    setTimeout(() => this._place(), 30);
    setTimeout(() => this._place(), 120);
    this._syncBody();
    this._stopTick();
    this._tick = setInterval(() => {
      if (!this.open_) return;
      this.refresh();
      this._syncBody();          // 血量/伤害随装备与天赋实时变
    }, 1500);
  },

  _stopTick() { if (this._tick) { clearInterval(this._tick); this._tick = null; } },

  close() {
    if (!this.open_) return;
    this.open_ = false;
    this._stopTick();
    this._endHold();
    this._fx = [];
    if (this._fxRaf) { cancelAnimationFrame(this._fxRaf); this._fxRaf = 0; }
    this.refs.root.classList.add('hidden');
    this._hideTip();
  },
};
