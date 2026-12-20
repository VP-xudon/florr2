// js/ui/talents-ui.js — 天赋窗口
//
// 形态（按官方天赋窗口截图 + wiki 还原）：
//   · 标准窗口：.window + .win-head + .win-close，红底 #db5a5a / 边 #b14949；
//   · 【360° 圆盘】：根（玩家本体 drawFace 实时画在 canvas 上）钉在窗口下底边中心稍上，
//     整棵树以根为圆心做 360° 极坐标排布（每节点到根的距离 r 固定、极角 phi 随滚轮整体旋转）；
//     所有节点 r ≤ 根到窗口上沿的距离 ⇒ 顶部永不溢出；左右/下方允许跑到窗口视野外，
//     由 viewport 的 overflow 裁剪（被边框阻拦）。间距靠排斥松弛保证（≥ 77px，圆直径 68）；
//   · 滚轮 = 转盘刚体旋转（根不动），r 不变所以永远不重合；按钮固定 68px；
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
    // 【必须挂在 #ui 里】：#ui 上有 zoom: var(--ui-k)，窗口/节点才会和其它窗口一起随窗口大小等比缩放。
    // （挂 body 时天赋窗口永远 560px 不缩放，看起来就是"别的 UI 在缩、它不动"。）
    (document.getElementById('ui') || document.body).appendChild(root);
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
    if (typeof CanvasGuard !== 'undefined' && this.refs.fx) CanvasGuard.watch(this.refs.fx);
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
    rootEl.style.width = rootEl.style.height = '130px';
    rootEl.style.margin = '-65px 0 0 -65px';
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
        nodes.push({ key: t.key, lv, kids: [] });
      }
    }
    for (const t of TALENTS) {
      for (let lv = 1; lv < t.tiers.length; lv++) {
        const a = idx[t.key + ':' + lv], b = idx[t.key + ':' + (lv + 1)];
        edges.push({ a, b, len: 84, kind: 'chain', d: t.key + ':' + (lv + 1) });
        nodes[a].kids.push(b);
      }
      const r = t.tiers[0].req;
      if (r && Talents.byKey(r.key)) {
        const pre = Talents.byKey(r.key);
        const plv = Math.min(r.level, pre.tiers.length);
        const a = idx[pre.key + ':' + plv], b = idx[t.key + ':1'];
        edges.push({ a, b, len: 84, kind: 'cross', d: t.key + ':1' });
        nodes[a].kids.push(b);
        (kids[pre.key] = kids[pre.key] || []).push(t.key);
      } else {
        rootKids.push(t.key);
        edges.push({ a: -1, b: idx[t.key + ':1'], len: 112, kind: 'root', d: t.key + ':1' });
      }
    }
    this._tg = { nodes, idx, edges, kids, rootKids };
    return this._tg;
  },

  // ---------------- 布局：360° 极坐标圆盘（固定半径、刚体旋转、永不重叠） ----------------
  // 约束（用户口径）：
  //   · 根钉在窗口下底边中心稍上；整张盘以根为圆心做 360° 排布；
  //   · 每个节点到根的距离 r 在布局时定死 —— 滚轮只把极角整体加旋转角，r 不变，
  //     所以任意两节点的间距永远不变（怎么转都不会重新挤在一起）；
  //   · 所有节点 r ≤ Rmax = cy - PAD（根到窗口上沿内边界的距离）⇒ 无论转到哪，
  //     最高点也在窗口上沿以内（【顶部永不溢出】）；
  //   · 左右/下方不夹取：节点可以跑到窗口视野外，由 .tal-viewport 的 overflow 裁剪
  //     （"被边框阻拦"）。允许左右溢出后可用面积翻倍，间距才拉得开（不再挤成一团）。
  // 算法（只依赖窗口尺寸，结果缓存）：
  //   1. 按子树大小把 10 个根分支分到 360° 扇区，深度 → 半径，奇数/偶数层左右折出之字形；
  //   2. 确定性排斥松弛：两两 ≥ MIN_D（圆 68 + 间隙）、边 ≤ EDGE_MAX、径向夹在 [R0, Rmax]；
  //   3. 转成相对"正上"的极坐标 (r, phi)；旋转时只做 ang = phi + rot。
  _treeLayout(W, H) {
    const key = W + 'x' + H;
    if (this._tl && this._tlKey === key) return this._tl;
    const g = this._treeGraph();
    const nodes = g.nodes, idx = g.idx, rootKids = g.rootKids;
    const cy = H - 60, PAD = 36;
    const Rmax = Math.max(140, cy - PAD);   // 顶部上限：根到上沿的距离（再留 2px 边距）
    const MAXD = 9;
    const R0 = Math.min(102, Rmax * 0.26);  // 内圈：根半径 65 + 节点半径 34 = 99，取 102
    const DR = (Rmax - R0) / (MAXD - 1);
    const MIN_D = 80, EDGE_MAX = 160, EDGE_PULL = 0.04;

    // 子树大小（含自身）——根分支的扇区宽度按它分配
    const size = new Array(nodes.length).fill(0);
    const calc = (i) => {
      let s = 1;
      for (const c of nodes[i].kids) s += calc(c);
      size[i] = s;
      return s;
    };
    for (const k of rootKids) calc(idx[k + ':1']);
    let total = 0;
    for (const k of rootKids) total += size[idx[k + ':1']];

    // 1) 初值：扇区 + 深度半径 + 左右折叠（角度 0 = 正上，顺时针）
    const place = (i, depth, a0, a1, sign) => {
      const n = nodes[i];
      const r = R0 + (depth - 1) * DR;
      const fold = Math.min(0.30, Math.asin(Math.min(0.95, (0.5 * MIN_D) / r)));
      n.phi = (a0 + a1) / 2 + sign * fold;
      n.dx = Math.sin(n.phi) * r;
      n.dy = -Math.cos(n.phi) * r;
      let cur = a0;
      for (const c of n.kids) {
        const w = (a1 - a0) * (size[c] / size[i]);
        place(c, depth + 1, cur, cur + w, -sign);
        cur += w;
      }
    };
    let a = 0;
    for (const k of rootKids) {
      const i = idx[k + ':1'];
      const w = Math.PI * 2 * (size[i] / total);
      place(i, 1, a, a + w, 1);
      a += w;
    }

    // 2) 排斥松弛（确定性）：推开重叠、压住过长的边、径向夹在 [R0, Rmax]
    for (let it = 0; it < 1500; it++) {
      for (let i = 0; i < nodes.length; i++) {
        const A = nodes[i];
        for (let j = i + 1; j < nodes.length; j++) {
          const B = nodes[j];
          let dx = B.dx - A.dx, dy = B.dy - A.dy;
          let d = Math.hypot(dx, dy);
          if (d < 1e-4) { dx = Math.cos(i * 1.7 + j); dy = Math.sin(i * 1.7 + j); d = 1; }
          if (d < MIN_D) {
            const push = (MIN_D - d) * 0.5;
            dx /= d; dy /= d;
            A.dx -= dx * push; A.dy -= dy * push;
            B.dx += dx * push; B.dy += dy * push;
          }
        }
      }
      for (const e of g.edges) {
        const A = e.a < 0 ? null : nodes[e.a];
        const B = nodes[e.b];
        let dx = B.dx - (A ? A.dx : 0), dy = B.dy - (A ? A.dy : 0);
        const d = Math.hypot(dx, dy) || 1;
        if (d > EDGE_MAX) {
          const pull = (d - EDGE_MAX) * EDGE_PULL;
          dx /= d; dy /= d;
          if (A) { A.dx += dx * pull; A.dy += dy * pull; }
          B.dx -= dx * pull; B.dy -= dy * pull;
        }
      }
      for (const n of nodes) {
        const r = Math.hypot(n.dx, n.dy);
        if (r > Rmax) { const t = Rmax / r; n.dx *= t; n.dy *= t; }
        else if (r < R0) {
          if (r < 1e-4) { n.dx = 0; n.dy = -R0; }
          else { const t = R0 / r; n.dx *= t; n.dy *= t; }
        }
      }
    }

    // 3) 转成极坐标（r 固定、phi 相对正上）；不保留平面坐标，防止旋转时误用
    for (const n of nodes) {
      n.r = Math.min(Rmax, Math.hypot(n.dx, n.dy));
      n.phi = Math.atan2(n.dx, -n.dy);
      delete n.dx; delete n.dy;
    }
    this._tl = { nodes, edges: g.edges, Rmax };
    this._tlKey = key;
    return this._tl;
  },

  _place() {
    this._placeQueued = false;
    const vp = this.refs.viewport;
    if (!vp) return;
    // 【窗口尺寸按布局像素固定 560×560】（在 #ui 的 zoom 里会随 --ui-k 等比缩放）。
    // CSS 里的 min(560px, calc(100vh - 80px)) 是未缩放口径：小窗口时会把布局高度压扁，
    // 圆盘可用面积变小 → 节点重新挤在一起。这里改成按"视觉尺寸不超出视口"来限：
    // 只有视觉上真的放不下时才缩布局尺寸，正常窗口永远保持完整的 560×560 圆盘。
    const zk = (typeof uiZoom === 'function') ? (uiZoom() || 1) : 1;
    const tw = Math.min(560, Math.floor((window.innerWidth - 24) / zk));
    const th = Math.min(560, Math.floor((window.innerHeight - 24) / zk));
    const winEl = this.refs.root;
    if (winEl && this._winW !== tw) { winEl.style.width = tw + 'px'; this._winW = tw; }
    if (winEl && this._winH !== th) { winEl.style.height = th + 'px'; this._winH = th; }
    const W = vp.clientWidth, H = vp.clientHeight;
    if (!W || !H) return;

    // 根节点钉在下底边正中心、稍微往上一点（底部留 60px）
    const cx = W / 2;
    const cy = H - 60;
    this._geo = { cx, cy, W, H };
    const lay = this._treeLayout(W, H);
    const rot = this._rot || 0;
    const R = 34;
    this._nodeR = R;

    // 【刚体旋转】每个节点到根的距离 r 是布局时定死的：滚轮只把极角整体加 rot，
    // 不夹取、不缩放 —— 任意两节点间距恒定（永不重合）；r ≤ cy - PAD 保证顶部永不溢出；
    // 左右/下方超出视口的部分由 .tal-viewport 的 overflow 裁剪（被边框阻拦）。
    const scr = new Array(lay.nodes.length);
    for (let i = 0; i < lay.nodes.length; i++) {
      const n = lay.nodes[i];
      const ang = n.phi + rot;
      const x = cx + Math.sin(ang) * n.r;
      const y = cy - Math.cos(ang) * n.r;
      scr[i] = { x, y, r: R };
      const el = this._nodes[n.key + ':' + n.lv];
      if (!el) continue;
      el.style.display = '';
      el.style.left = x + 'px';
      el.style.top = y + 'px';
      el.style.width = el.style.height = (R * 2) + 'px';
      el.style.margin = (-R) + 'px 0 0 ' + (-R) + 'px';
      el.style.borderWidth = '5px';
      el.style.setProperty('--glyph-size', Math.round(R * 2 * 0.454) + 'px');
      el.style.setProperty('--cost-size', '22px');
    }
    const rx = cx, ry = cy;
    this.refs.rootNode.style.left = rx + 'px';
    this.refs.rootNode.style.top = ry + 'px';
    this._rootPos = { x: rx, y: ry };

    const segs = [];
    for (const e of lay.edges) {
      const a = e.a < 0 ? { x: rx, y: ry, r: 46 } : scr[e.a];
      const b = scr[e.b];
      const ra = e.a < 0 ? 46 : a.r;
      const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
      const x1 = a.x + dx / len * ra, y1 = a.y + dy / len * ra;
      const x2 = b.x - dx / len * b.r, y2 = b.y - dy / len * b.r;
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
    const lay = this._treeLayout(vp.clientWidth || 552, vp.clientHeight || 512);
    for (const n of lay.nodes) {
      const el = this._nodes[n.key + ':' + n.lv];
      if (!el) continue;
      const dist = n.r || 0;
      el.style.setProperty('--spawn-delay', Math.min(500, Math.round(dist * 0.5)) + 'ms');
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

  // ---------------- 输入：滚轮 = 转盘旋转（不拖拽） ----------------
  _bindInput() {
    const vp = this.refs.viewport;
    vp.addEventListener('wheel', (e) => {
      e.preventDefault();
      // 转盘：滚动 = 整张圆盘绕根刚体旋转（根在圆心/下底边中心不动）
      const twoPi = Math.PI * 2;
      this._rot = (((this._rot || 0) + (e.deltaY + e.deltaX) * 0.0016) % twoPi + twoPi) % twoPi;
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
    // 左下角 Body Damage / Flower Health / Body Poison 立即跟着新等级刷新（不等 1.5s 轮询）
    this._syncBody();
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
        // 【可以点的都要亮】：任意未解锁等级，只要 TP 够"买下它 + 补齐它的全部前置"
        // （同天赋低级 + 跨天赋前置，递归累加）就亮成 next 态；
        // 此时长按/点击会自动连带所有前置一起买（服务端 talentsBuy 的 raise 同一口径）。
        const need = owned ? 0 : this._buyCost(t.key, lv, levels);
        const canBuy = !owned && need <= avail;
        el.classList.toggle('owned', owned);
        el.classList.toggle('next', canBuy);
        el.classList.toggle('locked', !owned && !canBuy);
        // 连"自己和前置"都买不起 -> 角标数字变淡红（用户口径）
        el.classList.toggle('cant', !owned && need > avail);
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

  // 买到 key 的 lv 级（含所有尚未满足的前置）一共要花多少 TP；数据缺失返回 Infinity。
  // 口径与服务端 TalentSystem.talentsBuy 里的 raise() 逐行一致（同天赋低级 + 跨天赋前置递归累加），
  // 保证"客户端亮不亮"和"服务端让不让买"永远同一个答案。
  _buyCost(key, lv, levels) {
    const work = Object.assign({}, levels);
    let cost = 0;
    const raise = (k, target) => {
      const tt = Talents.byKey(k);
      if (!tt) return false;
      const cur = work[k] | 0;
      if (target <= cur) return true;
      for (let l = cur + 1; l <= target; l++) {
        const tier = tt.tiers[l - 1];
        if (!tier) return false;
        if (tier.req && !raise(tier.req.key, tier.req.level)) return false;
        work[k] = l;
        cost += tier.cost || 0;
      }
      return true;
    };
    return raise(key, lv) ? cost : Infinity;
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

  // ---------------- 长按 1.5 秒解锁 ----------------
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
    const dpr = (typeof canvasPix === 'function') ? canvasPix(3) : Math.min(window.devicePixelRatio || 1, 2);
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
    const dpr = (typeof canvasPix === 'function') ? canvasPix(3) : Math.min(window.devicePixelRatio || 1, 2);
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
      // 前置没补齐时，长按会把前置一起买：把"含前置总花费"也写出来，避免看到角标小数字误会
      const need = this._buyCost(t.key, lv, info.levels || {});
      if (isFinite(need) && need > (tier.cost | 0)) lines.push(I18N.tf('UI/Talents/TipTotal', { 0: need }));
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
    this._rot = 0;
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
    // 窗口在 #ui 的 zoom 里：后备缓冲按 canvasPix（含 --ui-k）放大，缩放后依然清晰
    const dpr = (typeof canvasPix === 'function') ? canvasPix(2) : 1;
    const S0 = 120, S = Math.round(S0 * dpr);
    if (cv.width !== S) { cv.width = S; cv.height = S; }
    const k = S / S0;
    ctx.clearRect(0, 0, S, S);
    const cx = S / 2, cy = S / 2, R = 42 * k;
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

  // Canvas 上下文丢失恢复（见 util.js 的 CanvasGuard）：粒子画布作废重建；
  // 根节点 canvas 每帧重画不用管。
  onCanvasRecover() {
    this._fx = [];
    const cv = this.refs && this.refs.fx;
    if (cv) { cv.width = 1; cv.height = 1; }
  },

  _stopFace() {
    if (this._faceRaf) { cancelAnimationFrame(this._faceRaf); this._faceRaf = 0; }
  },
};
