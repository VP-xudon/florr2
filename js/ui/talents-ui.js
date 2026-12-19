// js/ui/talents-ui.js — 天赋窗口
//
// 形态（按官方天赋窗口截图 + wiki 还原）：
//   · 标准窗口：.window + .win-head + .win-close，红底 #db5a5a / 边 #b14949；
//   · 【树形排布】：根（玩家本体 drawFace 实时画在 canvas 上）钉在窗口下底边中心，
//     每个天赋是一条链（等级沿链向外），跨天赋前置从前置那一级旁边分叉出去；
//     10 个根分支按子树大小铺满 360°，弹簧+排斥松弛一次 → 边长≈84、两两≥70；
//   · 视野外的节点【不隐藏】，由 viewport overflow 自然裁掉（边缘能看到被切掉一半的圆
//     和根部密集的虚线，和官方一致）；拖拽/滚轮平移整棵树查看屏幕外的部分；
//   · 每个等级一个圆（直径 64、环厚 5、白符号 45.4%）；长按 1.5 秒解锁；解锁爆粒子。
//
// 数据：TALENTS（js/talents-data.js）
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
  NODE_R: 32,          // 圆半径（直径 64 = 官方 75/660 比例）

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
          <img src="assets/ui/btn-close.svg?v=7" alt="">
        </button>
      </div>
      <div class="tal-viewport" id="talViewport">
        <canvas class="tal-fx" id="talFx"></canvas>
        <svg class="tal-links" id="talLinks"></svg>
        <div class="tal-root" id="talRoot"><canvas class="tal-root-cv" id="talRootCv" width="120" height="120"></canvas></div>
      </div>
      <div class="tal-tp"><b id="talTp">0</b><span id="talTpLabel"></span></div>
      <div class="tal-body" id="talBody">
        <div class="tal-body-row"><span class="tal-body-k hp" id="talBodyHpK"></span><b class="tal-body-v" id="talBodyHp">0</b></div>
        <div class="tal-body-row"><span class="tal-body-k dmg" id="talBodyDmgK"></span><b class="tal-body-v" id="talBodyDmg">0</b></div>
        <div class="tal-body-row hidden" id="talBodyPoisonRow"><span class="tal-body-k poison" id="talBodyPoisonK"></span><b class="tal-body-v" id="talBodyPoison">0</b></div>
      </div>
      <button class="tal-reset" id="talReset"></button>
      <div class="tal-hint" id="talHint"></div>`;
    document.body.appendChild(root);
    this.refs = {
      root,
      viewport: root.querySelector('#talViewport'),
      links: root.querySelector('#talLinks'),
      rootNode: root.querySelector('#talRoot'),
      rootCv: root.querySelector('#talRootCv'),
      tpLabel: root.querySelector('#talTpLabel'),
      tp: root.querySelector('#talTp'),
      reset: root.querySelector('#talReset'),
      hint: root.querySelector('#talHint'),
      title: root.querySelector('.win-title'),
      fx: root.querySelector('#talFx'),
      bodyDmg: root.querySelector('#talBodyDmg'),
      bodyHp: root.querySelector('#talBodyHp'),
      bodyDmgK: root.querySelector('#talBodyDmgK'),
      bodyHpK: root.querySelector('#talBodyHpK'),
      bodyPoison: root.querySelector('#talBodyPoison'),
      bodyPoisonK: root.querySelector('#talBodyPoisonK'),
      bodyPoisonRow: root.querySelector('#talBodyPoisonRow'),
    };
    this._build();
    this._bindInput();
    this.refs.reset.addEventListener('click', () => this._reset());
    window.addEventListener('resize', () => { if (this.open_) this._place(); });
  },

  _localize() {
    if (this.refs.title) this.refs.title.textContent = I18N.t('UI/Talents/Title');
    if (this.refs.reset) this.refs.reset.textContent = I18N.t('UI/Talents/Reset');
    if (this.refs.tpLabel) this.refs.tpLabel.textContent = I18N.t('UI/Talents/TP');
    // 左下角两个属性：和卡面悬浮框一样是 "名称: 数值"（冒号同色，数值用各自的色）
    if (this.refs.bodyDmgK) this.refs.bodyDmgK.textContent = I18N.t('UI/Talents/BodyDamage') + ':';
    if (this.refs.bodyHpK) this.refs.bodyHpK.textContent = I18N.t('UI/Talents/BodyHealth') + ':';
    if (this.refs.bodyPoisonK) this.refs.bodyPoisonK.textContent = I18N.t('UI/Talents/BodyPoison') + ':';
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
    // Body Poison：只有点了 Body Toxicity 天赋才显示（wiki 口径）
    const bt = p.talentBodyToxicity || 0;
    if (this.refs.bodyPoisonRow) {
      this.refs.bodyPoisonRow.classList.toggle('hidden', !(bt > 0));
      if (bt > 0) {
        const bv = Math.round(dmg * bt * (p.talentPoisonMul || 1));
        if (this.refs.bodyPoison && this.refs.bodyPoison.textContent !== String(bv)) {
          this.refs.bodyPoison.textContent = String(bv);
        }
      }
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
        el.innerHTML = `<img class="tal-glyph" alt="" src="assets/ui/talents/${t.key}.svg?v=7">`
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
    rootEl.style.width = rootEl.style.height = '120px';
    rootEl.style.margin = '-60px 0 0 -60px';
  },

  // ---------------- 布局：树形（参考官方天赋排布） ----------------
  // 官方天赋盘 = 一棵以花为根的树：每个天赋是一条链（等级沿链向外），
  // 跨天赋前置从【前置的那一级】旁边分叉出去（不是所有天赋都从根发射）。
  //   · 根 10 个一级天赋，按子树大小分角度铺满 360°（下方/两侧的出屏幕被裁掉）；
  //   · 初始用弹簧+排斥做一次松弛：边长 ≈ 84（根边 112），任意两节点 ≥ 70 —— 距离平均、不挤；
  //   · 结果只算一次并缓存（坐标相对根），窗口变化只改平移。
  _treeGraph() {
    if (this._tg) return this._tg;
    const nodes = [], idx = {}, edges = [], kids = {}, rootKids = [];
    for (const t of TALENTS) {
      for (let lv = 1; lv <= t.tiers.length; lv++) {
        idx[t.key + ':' + lv] = nodes.length;
        nodes.push({ key: t.key, lv, x: 0, y: 0, ix: 0, iy: 0 });
      }
    }
    for (const t of TALENTS) {
      for (let lv = 1; lv < t.tiers.length; lv++) {
        edges.push({ a: idx[t.key + ':' + lv], b: idx[t.key + ':' + (lv + 1)], len: 84, kind: 'chain', d: t.key + ':' + (lv + 1) });
      }
      const r = t.tiers[0].req;
      if (r && Talents.byKey(r.key)) {
        const pre = Talents.byKey(r.key);
        const plv = Math.min(r.level, pre.tiers.length);
        edges.push({ a: idx[pre.key + ':' + plv], b: idx[t.key + ':1'], len: 84, kind: 'cross', d: t.key + ':1' });
        (kids[pre.key] = kids[pre.key] || []).push(t.key);
      } else {
        rootKids.push(t.key);
        edges.push({ a: -1, b: idx[t.key + ':1'], len: 112, kind: 'root', d: t.key + ':1' });
      }
    }
    this._tg = { nodes, idx, edges, kids, rootKids };
    return this._tg;
  },

  _treeLayout() {
    if (this._tl) return this._tl;
    const g = this._treeGraph();
    const nodes = g.nodes, edges = g.edges, kids = g.kids;
    // 子树权重（节点数）→ 决定每个根分支占多少角度，保证各支有空间、不挤
    const weight = {};
    const w = (k) => {
      if (weight[k] != null) return weight[k];
      let s = Talents.byKey(k).tiers.length;
      for (const c of (kids[k] || [])) s += w(c);
      return (weight[k] = s);
    };
    const total = g.rootKids.reduce((s, k) => s + w(k), 0);
    const hash = (s) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return h; };
    // 初始摆放：链沿角度向外，每级带一点固定弯度（不僵硬）
    const place = (key, ox, oy, ang, step) => {
      const t = Talents.byKey(key);
      const bend = (((hash(key) % 7) - 3) * 0.012);
      let px = ox, py = oy;
      for (let lv = 1; lv <= t.tiers.length; lv++) {
        const a = ang + bend * (lv - 1);
        const d = (lv === 1) ? step : 84;
        px += Math.cos(a) * d; py += Math.sin(a) * d;
        const n = nodes[g.idx[key + ':' + lv]];
        n.x = px; n.y = py; n.ix = px; n.iy = py;
        // 挂在这一级上的跨天赋子分支（左右交替分叉）
        const cs = (kids[key] || []).filter((c) => {
          const r = Talents.byKey(c).tiers[0].req;
          return r && r.key === key && Math.min(r.level, t.tiers.length) === lv;
        });
        cs.forEach((c, ci) => {
          const side = (ci % 2 === 0) ? 1 : -1;
          const off = side * (0.55 + 0.12 * Math.floor(ci / 2));
          place(c, px, py, a + off, 84);
        });
      }
    };
    let cum = 0;
    for (const k of g.rootKids) {
      const ww = w(k);
      const frac = (cum + ww / 2) / total;
      const ang = -Math.PI / 2 + (frac - 0.5) * TAU;   // frac=0.5 正上方，0/1 正下方（屏幕外）
      cum += ww;
      place(k, 0, 0, ang, 112);
    }
    // 松弛：弹簧保持边长（84/112）+ 两两排斥保持 ≥ 70 + 轻微回拉锚点（保持树形不飘）
    const root = { x: 0, y: 0 };
    const MIN_D = 70;
    for (let it = 0; it < 120; it++) {
      for (const e of edges) {
        const a = e.a < 0 ? root : nodes[e.a];
        const b = nodes[e.b];
        let dx = b.x - a.x, dy = b.y - a.y;
        const d = Math.hypot(dx, dy) || 1;
        const diff = ((d - e.len) / d) * 0.5 * 0.25;
        if (e.a >= 0) { a.x += dx * diff; a.y += dy * diff; }
        b.x -= dx * diff; b.y -= dy * diff;
      }
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const a = nodes[i], b = nodes[j];
          const dx = b.x - a.x, dy = b.y - a.y;
          const d = Math.hypot(dx, dy) || 0.01;
          if (d < MIN_D) {
            const push = ((MIN_D - d) / d) * 0.5 * 0.5;
            a.x -= dx * push; a.y -= dy * push;
            b.x += dx * push; b.y += dy * push;
          }
        }
      }
      for (const n of nodes) { n.x += (n.ix - n.x) * 0.01; n.y += (n.iy - n.y) * 0.01; }
    }
    this._tl = { nodes, edges };
    return this._tl;
  },

  _place() {
    this._placeQueued = false;
    const vp = this.refs.viewport;
    if (!vp) return;
    const W = vp.clientWidth, H = vp.clientHeight;
    if (!W || !H) return;

    // 根节点（花）钉在窗口下底边中心；平移量由拖拽/滚轮改
    const cx = W / 2;
    const cy = H - 58;
    this._geo = { cx, cy, W, H };
    const pan = this._pan || { x: 0, y: 0 };
    const lay = this._treeLayout();
    const nodeR = 32;                    // 圆直径 64（官方 75/660 比例）
    this._nodeR = nodeR;
    const R = nodeR;

    // 全部节点都摆（视野外的由 viewport overflow:hidden 自然裁掉，不再 display:none）
    for (const n of lay.nodes) {
      const el = this._nodes[n.key + ':' + n.lv];
      if (!el) continue;
      el.style.left = (cx + pan.x + n.x) + 'px';
      el.style.top = (cy + pan.y + n.y) + 'px';
      el.style.width = el.style.height = (nodeR * 2) + 'px';
      el.style.margin = (-nodeR) + 'px 0 0 ' + (-nodeR) + 'px';
      el.style.setProperty('--glyph-size', Math.round(nodeR * 2 * 0.454) + 'px');
    }
    const rx = cx + pan.x, ry = cy + pan.y;
    this.refs.rootNode.style.left = rx + 'px';
    this.refs.rootNode.style.top = ry + 'px';
    this._rootPos = { x: rx, y: ry };

    // 连线：全部虚线（链边 + 跨天赋边 + 根边），端点各让出圆的半径
    const P = (i) => ({ x: cx + pan.x + lay.nodes[i].x, y: cy + pan.y + lay.nodes[i].y });
    const segs = [];
    for (const e of lay.edges) {
      const a = e.a < 0 ? { x: rx, y: ry } : P(e.a);
      const b = P(e.b);
      const ra = e.a < 0 ? 42 : R;
      const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
      const x1 = a.x + dx / len * ra, y1 = a.y + dy / len * ra;
      const x2 = b.x - dx / len * R, y2 = b.y - dy / len * R;
      segs.push(`<line class="tal-link${e.kind === 'root' ? ' tal-link-root' : ''}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" data-d="${e.d}"/>`);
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

  // 【展开动画】：打开窗口时天赋从根向外依次"长"出来（按到根的距离延迟，近的先出）。
  _playSpawn() {
    const vp = this.refs.viewport;
    if (!vp) return;
    vp.classList.remove('spawning');
    void vp.offsetWidth;
    const lay = this._treeLayout();
    for (const n of lay.nodes) {
      const el = this._nodes[n.key + ':' + n.lv];
      if (!el) continue;
      const r = Math.hypot(n.x, n.y);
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

  // ---------------- 输入：拖拽 / 滚轮 = 平移整棵树 ----------------
  _bindInput() {
    const vp = this.refs.viewport;
    const clampPan = () => {
      const g = this._geo || { W: 560, H: 380 };
      const limX = Math.max(400, g.W * 0.9);
      const limY = Math.max(500, g.H * 1.2);
      if (!this._pan) this._pan = { x: 0, y: 0 };
      this._pan.x = Math.max(-limX, Math.min(limX, this._pan.x));
      this._pan.y = Math.max(-limY, Math.min(limY, this._pan.y));
    };
    vp.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      this._drag = {
        id: e.pointerId, x: e.clientX, y: e.clientY,
        panX: (this._pan && this._pan.x) || 0,
        panY: (this._pan && this._pan.y) || 0,
        moved: false,
      };
      try { vp.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    });
    vp.addEventListener('pointermove', (e) => {
      if (!this._drag || e.pointerId !== this._drag.id) return;
      const dx = e.clientX - this._drag.x;
      const dy = e.clientY - this._drag.y;
      // 6px 死区：按住不动（长按解锁/看悬浮框）时画面完全静止
      if (!this._drag.moved) {
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
        this._drag.moved = true;
        vp.classList.add('dragging');
      }
      if (!this._pan) this._pan = { x: 0, y: 0 };
      this._pan.x = this._drag.panX + dx;
      this._pan.y = this._drag.panY + dy;
      clampPan();
      this._queuePlace();
    });
    const end = (e) => {
      if (!this._drag || (e && e.pointerId !== this._drag.id)) return;
      this._drag = null;
      vp.classList.remove('dragging');
    };
    vp.addEventListener('pointerup', end);
    vp.addEventListener('pointercancel', end);
    vp.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (!this._pan) this._pan = { x: 0, y: 0 };
      this._pan.x -= (e.deltaX || 0) * 0.8;
      this._pan.y -= (e.deltaY || 0) * 0.8;
      clampPan();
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
        // 【官方三态配色】owned = 满色；next（可买）= 降饱和压暗（官方实测 saturate .45/brightness .72）；
        // locked（买不起/前置未满足）= 统一灰（#777 / 环 #606060，见 CSS）。
        const col = this._rarityColor(tier.rarity);
        const ring = this._shade(col, 0.8);              // 官方环 = 填充 ×0.8（#7eef6d -> #66c258）
        if (owned) {
          el.style.setProperty('--tal-fill', col);
          el.style.setProperty('--tal-ring', ring);
        } else if (canBuy) {
          el.style.setProperty('--tal-fill', this._dim(col));
          el.style.setProperty('--tal-ring', this._dim(ring));
        } else {
          el.style.removeProperty('--tal-fill');
          el.style.removeProperty('--tal-ring');
        }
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

  // 官方 next（可买但未买）态：saturate(.45) brightness(.72)（从截图实测反推：
  // common #7eef6d -> #74996e ≈ 官方 #799b74；unusual #ffe65d -> #9f986f 完全吻合）
  _dim(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
    if (!m) return '#777777';
    const v = parseInt(m[1], 16);
    const r = (v >> 16) & 255, g = (v >> 8) & 255, b = v & 255;
    const gray = 0.299 * r + 0.587 * g + 0.114 * b;
    const f = (c) => Math.round(Math.max(0, Math.min(255, (c * 0.45 + gray * 0.55) * 0.72)));
    const out = (f(r) << 16) | (f(g) << 8) | f(b);
    return '#' + ((1 << 24) | out).toString(16).slice(1);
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
    if (lv <= cur) return;
    // 允许长按任意未解锁的等级：服务端会连带前置一起买（wiki 口径），TP 不够时回 no_tp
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
    this._pan = { x: 0, y: 0 };
    this._place();
    this._playSpawn();
    this._startFace();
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
    this._stopFace();
    this.refs.root.classList.add('hidden');
    this._hideTip();
  },

  // ---------------- 根节点花图标：直接画主人物本体（drawFace + 饰品） ----------------
  // 和世界里的本体/HUD 头像共用同一份 Player.drawFace：眼睛/表情/朝向/中毒/死亡都实时同步，
  // 不是自己另画一张脸。
  _drawRootFace() {
    const cv = this.refs && this.refs.rootCv;
    const p = this.game && this.game.player;
    if (!cv || !p || typeof p.drawFace !== 'function') return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    const S = cv.width;
    ctx.clearRect(0, 0, S, S);
    const cx = S / 2, cy = S / 2, R = 38;
    ctx.save();
    p.drawFace(ctx, cx, cy, R);
    if (!p.dead && typeof p._drawAccessories === 'function') {
      try { p._drawAccessories(ctx, R, cx, cy, {}); } catch (e) { /* 素材未就绪 */ }
    }
    ctx.restore();
  },

  _startFace() {
    this._stopFace();
    const step = () => {
      if (!this.open_) { this._faceRaf = 0; return; }
      this._drawRootFace();
      this._faceRaf = requestAnimationFrame(step);
    };
    this._faceRaf = requestAnimationFrame(step);
  },

  _stopFace() {
    if (this._faceRaf) { cancelAnimationFrame(this._faceRaf); this._faceRaf = 0; }
  },
};
