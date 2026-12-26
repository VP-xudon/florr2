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
  _rot: 0,             // 展开器转角（rad；只在 [_rotMin, _rotMax] 内，越界部分是橡皮筋过冲）
  _vel: 0,             // 角速度（rad/s）
  _overVel: 0,         // 越界回弹的弹簧速度（rad/s）
  _wheelAt: 0,         // 最近一次滚轮输入的时间（ms）；松手超过 140ms 才开始回弹
  _spinRaf: 0,         // 惯性/回弹 rAF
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

  // ---------------- 天赋树（按官方前置关系建图） ----------------
  // 官方的连线不是"每级都连上一级"的假链，而是【每一级真实的前置】：
  //   · 链式天赋（Petal Health / Health / Sharp Edges ...）：L1→L2→...→L9；
  //   · 星式天赋（Poison）：L1→L2→L3，L4..L9 的前置都是 L3（围绕 hub 成扇形）；
  //   · 跨天赋前置（Concentrated Poison 需要 Poison:3）：从【前置那一级】分叉出去；
  //   · 没有前置的 L1 从根（花）发出，共 10 条根分支。
  // 每个节点记录真实父节点 parent（-1 = 根），连线 = 这些父子边（官方虚线就是它们）。
  _treeGraph() {
    if (this._tg) return this._tg;
    const nodes = [], idx = {}, edges = [], rootKids = [];
    for (const t of TALENTS) {
      for (let lv = 1; lv <= t.tiers.length; lv++) {
        idx[t.key + ':' + lv] = nodes.length;
        nodes.push({ key: t.key, lv, kids: [], parent: -1 });
      }
    }
    for (const t of TALENTS) {
      for (let lv = 1; lv <= t.tiers.length; lv++) {
        const me = idx[t.key + ':' + lv];
        const tier = t.tiers[lv - 1];
        const r = tier.req;
        const pre = r ? Talents.byKey(r.key) : null;
        const p = (r && pre) ? idx[r.key + ':' + Math.min(r.level, pre.tiers.length)] : undefined;
        if (p !== undefined) {
          nodes[me].parent = p;
          nodes[p].kids.push(me);
          edges.push({ a: p, b: me, kind: (r.key === t.key ? 'chain' : 'cross'), d: t.key + ':' + lv });
        } else if (lv === 1) {
          nodes[me].parent = -1;
          rootKids.push(t.key);
          edges.push({ a: -1, b: me, kind: 'root', d: t.key + ':1' });
        } else {
          // 数据缺 req 的兜底：挂到上一级，保证每个节点都连得上
          const prev = idx[t.key + ':' + (lv - 1)];
          nodes[me].parent = prev;
          nodes[prev].kids.push(me);
          edges.push({ a: prev, b: me, kind: 'chain', d: t.key + ':' + lv });
        }
      }
    }
    this._tg = { nodes, idx, edges, rootKids };
    return this._tg;
  },

  // 【官方径向拉伸】录屏逐帧拟合（255 帧 / 126 条轨迹，平均误差 ≈1px）：
  //   节点屏幕极角 a = 基准角 φ + 旋转角 θ；到根的距离 r = r0 * G(a)，
  //   G(|a|) 在 |a| ≤ 34.5° 恒为 1，之后随 |a| 增大：60°≈1.07、75°≈1.20、90°≈1.41、95°≈1.49，
  //   公式 G = 1 + 0.59 * clamp((|a|-34.5)/65.5, 0, 1)^2.3（角度制）。
  //   效果：节点转到左右水平方向被向外拉远 → 越靠近左右/左下 45° 间距越大（官方观感）；
  //   顶部 a=0 时 G=1，不破坏"顶部不溢出"（r0 ≤ Rmax ⇒ 最高点永不越界）。
  _radialG(aDeg) {
    const x = Math.min(1, Math.max(0, (Math.abs(aDeg) - 34.5) / 65.5));
    return 1 + 0.59 * Math.pow(x, 2.3);
  },

  // ---------------- 布局：基准极坐标圆盘（供“展开器”轮盘映射使用，不重叠、顶部不溢出） ----------------
  // 约束（用户口径 + 官方录屏拟合）：
  //   · 根钉在窗口下底边中心稍上；节点在基准平面里做 360° 排布，得到固定基准极坐标 (r0, phi)；
  //   · 旋转时由 _place 做“展开器”映射：分支只在 左下45°~右下45°（±135°）范围内滑动，
  //     中间（正上方）最快、越靠两端越慢，到压缩点停住堆叠；同时 r = r0 * G(|a|) 径向拉伸；
  //   · r0 ≤ Rmax = cy - PAD，且 a=0 时 G=1 ⇒ 最高点永不越出窗口上沿（【顶部永不溢出】）；
  //   · 左右/下方不夹取：节点可跑到窗口视野外，由 .tal-viewport 的 overflow 裁剪；
  //   · 可见区里展开映射的导数 ≥1 且 G ≥1，所以基准布局的两两间距在屏幕上只会变大不会变小。
  // 算法（只依赖窗口尺寸，结果缓存）：
  //   1. 按子树大小把 10 个根分支分到 360° 扇区，深度 → 半径，奇数/偶数层左右折出之字形；
  //   2. 确定性排斥松弛：两两 ≥ MIN_D（圆 64 + 间隙）、边 ≤ EDGE_MAX、径向夹在 [R0, Rmax]；
  //   3. 转成相对"正上"的极坐标 (r0, phi)；旋转映射在 _place 里做。
  _treeLayout(W, H) {
    const key = W + 'x' + H;
    if (this._tl && this._tlKey === key) return this._tl;
    const g = this._treeGraph();
    const nodes = g.nodes, idx = g.idx, rootKids = g.rootKids;
    const cy = H - 60, PAD = 36;
    const Rmax = Math.max(140, cy - PAD);   // 顶部上限：根到上沿的距离（再留 2px 边距）
    const MAXD = 9;
    const R0 = Math.min(100, Rmax * 0.26);  // 内圈：根半径 65 + 节点半径 32 = 97，取 100
    const DR = (Rmax - R0) / (MAXD - 1);
    const MIN_D = 73, EDGE_MAX = 140, EDGE_PULL = 0.05;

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

    // 1) 初值：每个根分支分到独立扇区（扇区之间留空隙，分支互不交叉），
    //    分支内部按子树大小递归细分角度区间 [lo, hi]，深度 → 半径（角度 0 = 正上，顺时针）。
    //    [lo, hi] 在后续松弛中作为【硬约束】：节点只能在自己的角度区间里滑动，
    //    因此任意两个分支永远干净分开、同分支的父子连线也不会互相穿插。
    const place = (i, depth, a0, a1, side) => {
      const n = nodes[i];
      const r = R0 + (depth - 1) * DR;
      n.lo = a0; n.hi = a1; n.side = side || 0;
      const mid = (a0 + a1) / 2;
      // 链式节点严格左右交替（side=±1 各占扇区的一半）→ 之字形连线永不自我交叉
      n.phi = n.side < 0 ? (a0 + mid) / 2 : (n.side > 0 ? (mid + a1) / 2 : mid);
      n.dx = Math.sin(n.phi) * r;
      n.dy = -Math.cos(n.phi) * r;
      const kk = n.kids;
      if (kk.length === 1) {
        place(kk[0], depth + 1, a0, a1, n.side > 0 ? -1 : 1);
        return;
      }
      let cur = a0;
      for (const c of kk) {
        const w = (a1 - a0) * (size[c] / size[i]);
        place(c, depth + 1, cur, cur + w, 0);
        cur += w;
      }
    };
    const BRANCH_GAP = 2 * Math.PI / 180;            // 相邻根分支扇区之间的空隙（共 20°）
    const usable = Math.PI * 2 - BRANCH_GAP * rootKids.length;
    let a = 0;
    for (const k of rootKids) {
      const i = idx[k + ':1'];
      const w = usable * (size[i] / total);
      place(i, 1, a, a + w, 0);
      a += w + BRANCH_GAP;
    }

    // 2) 扇区内排斥松弛（确定性）：推开重叠、压住过长的边；角度夹在 [lo, hi]、半径夹在 [R0, Rmax]
    for (let it = 0; it < 1200; it++) {
      for (let i = 0; i < nodes.length; i++) {
        const A = nodes[i];
        for (let j = i + 1; j < nodes.length; j++) {
          const B = nodes[j];
          let dx = B.dx - A.dx, dy = B.dy - A.dy;
          let d = Math.hypot(dx, dy);
          if (d < 1e-4) { dx = Math.cos(i * 1.7 + j); dy = Math.sin(i * 1.7 + j); d = 1; }
          if (d < MIN_D) {
            const push = (MIN_D - d) * 0.4;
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
        let r = Math.hypot(n.dx, n.dy);
        if (r > Rmax) r = Rmax; else if (r < R0) r = R0;
        if (r < 1e-4) {
          const am = (n.lo + n.hi) / 2;
          n.dx = Math.sin(am) * R0; n.dy = -Math.cos(am) * R0;
          continue;
        }
        let ang = Math.atan2(n.dx, -n.dy);
        if (ang < 0) ang += Math.PI * 2;
        const pad = Math.min(0.015, (n.hi - n.lo) * 0.12);
        const mid = (n.lo + n.hi) / 2;
        let lo = n.lo + pad, hi = n.hi - pad;
        if (n.side < 0) hi = Math.min(hi, mid - pad);
        else if (n.side > 0) lo = Math.max(lo, mid + pad);
        if (ang < lo) ang = lo; else if (ang > hi) ang = hi;
        n.dx = Math.sin(ang) * r; n.dy = -Math.cos(ang) * r;
      }
    }

    // 3) 转成极坐标（基准半径 r0、基准角 phi 相对正上）；不保留平面坐标，防止旋转时误用
    for (const n of nodes) {
      n.r = Math.min(Rmax, Math.hypot(n.dx, n.dy));
      n.phi = Math.atan2(n.dx, -n.dy);
      if (n.phi < 0) n.phi += Math.PI * 2;
      delete n.dx; delete n.dy; delete n.lo; delete n.hi; delete n.side;
    }
    // 展开器行程（有限，不是无限转盘）：
    //   窗口可见区 = 展开器坐标 s ∈ [-FAN, FAN]（±135°，共 270°）；内容 = 所有节点的基准角 phi ∈ [phiMin, phiMax]。
    //   把"窗口"沿内容滑动（内容跨度 span = phiMax - phiMin，本树≈358° > 270°）：
    //     rotMin = FAN - phiMax：窗口右沿 = 最后一个分支（phiMax 在右压缩点 +FAN），前面多出的压在左压缩点；
    //     rotMax = -FAN - phiMin：窗口左沿 = 第一个分支（phiMin 在左压缩点 -FAN），后面多出的压在右压缩点。
    //   滚轮只能在这个区间里滑动，到端点就是"最后一个分支/第一个分支到了"，再滚只有橡皮筋过冲。
    let phiMin = Math.PI * 2, phiMax = -Math.PI * 2;
    for (const n of nodes) {
      if (n.phi < phiMin) phiMin = n.phi;
      if (n.phi > phiMax) phiMax = n.phi;
    }
    const FAN = 135 * Math.PI / 180;
    let rotMin = FAN - phiMax, rotMax = -FAN - phiMin;
    if (rotMax - rotMin < 0.05) {           // 内容比窗口还窄时至少留一点行程，避免除零/抖动
      const c = (rotMin + rotMax) / 2;
      rotMin = c - 0.025; rotMax = c + 0.025;
    }
    this._tl = { nodes, edges: g.edges, Rmax, rotMin, rotMax };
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
    const R = 32;
    this._nodeR = R;

    // 【官方轮盘 / 展开器】每个节点有基准极坐标 (r0, phi)，滚轮只改总转角 rot（有限行程，见 _treeLayout）：
    //   1) s = phi + rot（【不回绕】：内容是一条有限长的"带子"，滚到两端就没了，不是无限转盘）。
    //   2) 分支转动范围 = 左下 45° ~ 右下 45°（±135°）：|s| > 135° 的分支被压在两端
    //      压缩点（±135°，窗口左下/右下角外侧，堆叠停住）；中间是可见的展开区。
    //   3) 展开映射 a = 135° · sin(π·s / 270°)：s=0（正中间）处角速度最快（×π/2≈1.57），
    //      越靠近两端越慢，到 ±135° 时速度为 0（到压缩点停下）；分支依次从左边出场、
    //      滑过顶部落到右边压缩点（反向滚动则反过来）。
    //   4) 屏幕半径 r = r0 · G(|a|)（见 _radialG）：越靠近左右水平被向外拉远（间距变大）。
    //      a=0 时 G=1 ⇒ r0 ≤ Rmax 保证顶部永不溢出；超出窗口的部分由 overflow 裁剪。
    const FAN = 135 * Math.PI / 180;          // 半展开角：±135°（左下/右下 45°）
    const scr = new Array(lay.nodes.length);
    for (let i = 0; i < lay.nodes.length; i++) {
      const n = lay.nodes[i];
      const sAng = n.phi + rot;
      // 压缩点：超过 ±135° 的部分全部压在边界上（停住、堆叠）
      const sc = sAng > FAN ? FAN : (sAng < -FAN ? -FAN : sAng);
      // 展开器映射：中间快、两端慢（导数 = (π/2)·cos(π·s/(2·FAN))，中心 1.57、端点 0）
      const a = FAN * Math.sin(Math.PI * sc / (2 * FAN));
      const rr = n.r * this._radialG(a * 180 / Math.PI);
      const x = cx + Math.sin(a) * rr;
      const y = cy - Math.cos(a) * rr;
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
      el.style.setProperty('--cost-size', '21px');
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

  // 展开器行程（rad）：布局没算出来前视为无限制（只会发生在首帧 _place 之前）。
  _limits() {
    const tl = this._tl;
    if (tl && typeof tl.rotMin === 'number' && typeof tl.rotMax === 'number') return { min: tl.rotMin, max: tl.rotMax };
    return { min: -Infinity, max: Infinity };
  },

  _queuePlace() {
    if (this._placeQueued) return;
    this._placeQueued = true;
    requestAnimationFrame(() => this._place());
  },

  // ---------------- 输入：滚轮 = 展开器滑动（惯性 + 指数摩擦 + 端点橡皮筋） ----------------
  // 录屏逐帧拟合（255 帧）：滚轮每档给一个角速度冲量，松手后角速度按指数衰减
  //   ω(t) = ω0 * e^(-k t)，k ≈ 3.2 /s（每 0.1s 衰减到 ~0.73 倍），约 0.8~1.0s 停稳；
  //   峰值角速度 60~180°/s；正反两个方向都成立。
  // 有限行程（用户口径：展开器不是无限转盘）：走到 [_rotMin, _rotMax] 端点后，
  //   再往外的滚轮只产生【很吃力的橡皮筋过冲】（最多 OVER_MAX），松手 140ms 后弹簧弹回端点。
  SPIN_FRICTION: 3.2,     // 角速度指数摩擦（1/s）
  WHEEL_K: 0.0075,        // 每单位 deltaY 注入的角速度（rad/s）；一格滚轮(≈100) ≈ 43°/s
  SPIN_MAX: 6.5,          // 角速度上限（rad/s ≈ 372°/s）
  OVER_MAX: 0.16,         // 端点橡皮筋最多越界 ~9°
  _bindInput() {
    const vp = this.refs.viewport;
    vp.addEventListener('wheel', (e) => {
      e.preventDefault();
      const d = (e.deltaY || 0) + (e.deltaX || 0);
      if (!d) return;
      const push = d * this.WHEEL_K;
      const lim = this._limits();
      const r = this._rot || 0;
      this._wheelAt = performance.now();
      // 顶到端点还继续往外推 → 橡皮筋：阻力随越界量增大（越拉越吃力），只挪一点点
      const atMax = r >= lim.max - 1e-4 && push > 0;
      const atMin = r <= lim.min + 1e-4 && push < 0;
      if (atMax || atMin) {
        const over = atMax ? (r - lim.max) : (lim.min - r);
        const resist = 0.05 / (1 + Math.max(0, over) / 0.03);
        let nr = r + push * resist;
        nr = atMax ? Math.min(lim.max + this.OVER_MAX, nr) : Math.max(lim.min - this.OVER_MAX, nr);
        this._rot = nr;
        this._vel = 0;
        this._overVel = 0;
        this._startSpin();
        return;
      }
      // 正在过冲里往回滚：先把过冲收回来，剩下的冲量再进正常速度（不会立刻跳回端点）
      if ((r > lim.max && push < 0) || (r < lim.min && push > 0)) {
        const back = (r > lim.max) ? (r - lim.max) : (lim.min - r);
        const stepBack = Math.min(back, Math.abs(push) * 1.2);
        this._rot = r + Math.sign(push) * stepBack;
        const rest = Math.abs(push) - stepBack / 1.2;
        if (rest > 0) this._vel = Math.max(-this.SPIN_MAX, Math.min(this.SPIN_MAX, (this._vel || 0) + Math.sign(push) * rest));
        this._overVel = 0;
        this._startSpin();
        return;
      }
      const v = (this._vel || 0) + push;
      this._vel = Math.max(-this.SPIN_MAX, Math.min(this.SPIN_MAX, v));
      this._startSpin();
    }, { passive: false });
  },

  // 惯性/回弹循环：每帧积分角速度并乘指数摩擦；撞到端点清掉朝外速度；
  // 越界过冲在松手 140ms 后按弹簧弹回端点（略欠阻尼，回弹顺滑），停稳后不再占 rAF。
  _startSpin() {
    if (this._spinRaf) return;
    let last = performance.now();
    const step = (now) => {
      if (!this.open_) { this._spinRaf = 0; return; }
      const dt = Math.min(0.05, Math.max(0, (now - last) / 1000));
      last = now;
      const lim = this._limits();
      let r = this._rot || 0;
      let v = this._vel || 0;
      if (v) {
        r += v * dt;
        v *= Math.exp(-this.SPIN_FRICTION * dt);
        if (Math.abs(v) < 0.012) v = 0;
        // 撞到端点：截在端点、清掉朝外速度（不反弹；越界只来自滚轮橡皮筋）
        if (r > lim.max) { if (v > 0) v = 0; r = Math.min(r, lim.max); }
        else if (r < lim.min) { if (v < 0) v = 0; r = Math.max(r, lim.min); }
      }
      // 越界过冲回弹：松手（140ms 无滚轮输入）后弹簧拉回端点
      if ((r > lim.max || r < lim.min) && (now - (this._wheelAt || 0)) > 140) {
        const bound = r > lim.max ? lim.max : lim.min;
        this._overVel = (this._overVel || 0) + ((bound - r) * 260 - (this._overVel || 0) * 22) * dt;
        r += this._overVel * dt;
        if (r > lim.max) r = lim.max;
        if (r < lim.min) r = lim.min;
        if (Math.abs(r - bound) < 0.0008 && Math.abs(this._overVel) < 0.01) { r = bound; this._overVel = 0; }
      } else if (r >= lim.min && r <= lim.max) {
        this._overVel = 0;
      }
      this._rot = r;
      this._vel = v;
      this._place();
      const settled = !v && !this._overVel && r >= lim.min && r <= lim.max;
      if (settled) { this._vel = 0; this._overVel = 0; this._spinRaf = 0; return; }
      this._spinRaf = requestAnimationFrame(step);
    };
    this._spinRaf = requestAnimationFrame(step);
  },

  _stopSpin() {
    if (this._spinRaf) { cancelAnimationFrame(this._spinRaf); this._spinRaf = 0; }
    this._vel = 0;
    this._overVel = 0;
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
        // 【暂未实装的天赋（disabled，如 Duplicator）】：强制灰色锁定、不可购买（用户口径：先强制灰色，后面实装）
        const dis = !!t.disabled;
        const owned = lv <= cur;
        // 【可以点的都要亮】：任意未解锁等级，只要 TP 够"买下它 + 补齐它的全部前置"
        // （同天赋低级 + 跨天赋前置，递归累加）就亮成 next 态；
        // 此时长按/点击会自动连带所有前置一起买（服务端 talentsBuy 的 raise 同一口径）。
        const need = (owned || dis) ? 0 : this._buyCost(t.key, lv, levels);
        const canBuy = !dis && !owned && need <= avail;
        el.classList.toggle('owned', owned && !dis);
        el.classList.toggle('next', canBuy);
        el.classList.toggle('locked', dis || (!owned && !canBuy));
        // 连"自己和前置"都买不起 -> 角标数字变淡红（用户口径）
        el.classList.toggle('cant', !dis && !owned && need > avail);
        // 【官方三态配色】owned = 满色；next（可买）= 降饱和压暗（官方实测 saturate .45/brightness .72）；
        // locked（买不起/前置未满足/暂未实装）= 统一灰（#777 / 环 #606060，见 CSS）。
        const col = this._rarityColor(tier.rarity);
        const ring = this._shade(col, 0.8);              // 官方环 = 填充 ×0.8（#7eef6d -> #66c258）
        if (owned && !dis) {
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
    if (t && t.disabled) return;                 // 暂未实装：不可长按购买/退款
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
    if (t && t.disabled) { this._flashHint(I18N.t('UI/Talents/NotWired')); return; }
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
    const map = { no_tp: 'UI/Talents/Err/NoTP', need_prereq: 'UI/Talents/Err/Prereq', no_change: 'UI/Talents/Err/NoChange', disabled: 'UI/Talents/NotWired' };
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
    if (t.disabled) {
      lines.push(I18N.t('UI/Talents/NotWired'));   // 暂未实装：只显示描述 + 未接入提示，不显示花费/前置
    } else if (!owned) {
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
    if (!t.wired && !t.disabled) lines.push(I18N.t('UI/Talents/NotWired'));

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
    this._stopSpin();
    this._rot = 0;
    this._place();
    // 初始位置落在行程起点：滚轮向下（rot 增大）时分支从左侧压缩点依次进场、向右滑到右侧压缩点，
    // 走完整个行程才顶到终点；打开时不会一滚就撞终点。
    const lim = this._limits();
    this._rot = lim.min;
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
    this._stopSpin();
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
