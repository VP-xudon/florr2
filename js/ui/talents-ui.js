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
  _camDist: 0,         // 视野中心到【圆心】的距离（上下拖 = 拉远/拉近）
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
  // 【柔性间距】：内圈（看得见的几级）拉开，外圈（要拖才看得到）压紧。
  // 用户口径："确保看到的部分每一个都不遮挡、没有莫名其妙的跨度，看不到的部分可以集中一点。"
  GAP_NEAR: 108,       // 前 3 级的径向间距（可见区，宽松）
  GAP_FAR: 76,         // 之后的径向间距（压缩，反正要拖才看得到）
  R0: 300,
  ROOT_GAP: 30,        // 根节点离窗口下底边的距离
  NODE_R: 35,          // 圆半径（直径 70 = 88 的 0.8x）；内部图标仍 34px 不变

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

  // ---------------- 布局：圆形，根在下底边中心 ----------------
  // 圆心 = 视口中心；天赋 i 的基准角 = -90° + i*360/N，实际角 = 基准 + _rot；
  // 第 n 级在半径 R0 + (n-1)*LEVEL_GAP 处（沿径向向外）。
  // 根节点【固定】在 (cx, H - ROOT_GAP)：它是树根，不参与旋转 —— 转的是圆盘。
  _place() {
    this._placeQueued = false;
    const vp = this.refs.viewport;
    if (!vp) return;
    const W = vp.clientWidth, H = vp.clientHeight;
    if (!W || !H) return;
    // 【圆盘 = 一个很大的圆，窗口只看到其中一块】
    //   圆心就是根节点；初始时圆心贴着窗口下底边中央（_camDist = 0），
    //   往上拖 -> _camDist 增大 -> 圆心被推上去 -> 看到更外圈。
    //   所以"根节点在下底边"和"拖拽改变到圆心的距离"是同一件事。
    // 视野中心 = 窗口中心；圆心在它【下方】camDist 处。
    //   camDist = H/2 - ROOT_GAP  -> 圆心正好落在窗口下底边（初始状态，根在底部）
    //   camDist 变大              -> 圆心继续往下走 -> 看到圆的上半部分（外圈）
    // 这就是"上下拖 = 拖视野到圆心的距离"。
    const cx = W / 2;
    const cy = H / 2 + this._camDist;
    const R0 = this.R0, GAP = Talents.LEVEL_GAP;
    const N = TALENTS.length;
    this._geo = { cx, cy, R0, GAP, W, H };
    this._rootPos = { x: cx, y: cy };

    // 第 lv 级的半径：前 3 级用 GAP_NEAR，之后用 GAP_FAR（柔性：内松外紧）
    const radiusOf = (t, lv) => {
      let r = R0 + (t.startOffset || 0);
      for (let k = 1; k < lv; k++) r += (k <= 3 ? this.GAP_NEAR : this.GAP_FAR);
      return r;
    };
    this._radiusOf = radiusOf;
    const pos = (i, lv) => {
      const t = TALENTS[i];
      const a = -Math.PI / 2 + (i / N) * TAU + this._rot;
      const r = radiusOf(t, lv);
      return { x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r, a };
    };

    for (let i = 0; i < N; i++) {
      const t = TALENTS[i];
      for (let lv = 1; lv <= t.tiers.length; lv++) {
        const el = this._nodes[t.key + ':' + lv];
        if (!el) continue;
        const p = pos(i, lv);
        el.style.left = p.x + 'px';
        el.style.top = p.y + 'px';
      }
    }
    const rp = this._rootPos;
    this.refs.rootNode.style.left = rp.x + 'px';
    this.refs.rootNode.style.top = rp.y + 'px';

    // ---- 连线：天赋内径向 + 根到 L1 + 跨天赋 ----
    const R = this._nodeR;
    const segs = [];
    // 直线段（天赋内的径向线、根到第一级）
    const seg = (x1, y1, x2, y2, cls, d) => {
      segs.push(`<line class="${cls}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"${d ? ' data-d="' + d + '"' : ''}/>`);
    };
    // 【柔性曲线】：跨天赋的连线用二次贝塞尔，控制点沿"从圆心向外"偏一点，
    // 形成向外鼓的弧。直线在两根相邻射线之间会显得很硬、也容易穿过别的圆；
    // 弧线会自然绕开，视觉上也短（用户："柔性线条…线条不会被过分拉长"）。
    const curve = (a, b, cls, d) => {
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const dx0 = mx - rp.x, dy0 = my - rp.y;
      const l0 = Math.hypot(dx0, dy0) || 1;
      const bow = Math.min(40, Math.hypot(b.x - a.x, b.y - a.y) * 0.22);
      const cx0 = mx + dx0 / l0 * bow, cy0 = my + dy0 / l0 * bow;
      segs.push(`<path class="${cls}" data-d="${d}" d="M ${a.x} ${a.y} Q ${cx0} ${cy0} ${b.x} ${b.y}"/>`);
    };
    const idxOf = (k) => TALENTS.findIndex((x) => x.key === k);

    for (let i = 0; i < N; i++) {
      const t = TALENTS[i];
      // ① 列内径向线
      for (let lv = 1; lv < t.tiers.length; lv++) {
        const a = pos(i, lv), b = pos(i, lv + 1);
        const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
        seg(a.x + dx / len * R, a.y + dy / len * R, b.x - dx / len * R, b.y - dy / len * R, 'tal-link', t.key + ':' + (lv + 1));
      }
      const p1 = pos(i, 1);
      const first = t.tiers[0];
      if (first.req) {
        const pi = idxOf(first.req.key);
        const pre = Talents.byKey(first.req.key);
        if (pi >= 0 && pre) {
          const from = pos(pi, Math.min(first.req.level, pre.tiers.length));
          const dx = p1.x - from.x, dy = p1.y - from.y, len = Math.hypot(dx, dy) || 1;
          // 两端各让出圆的半径，弧线不扎进圆里
          const a2 = { x: from.x + dx / len * R, y: from.y + dy / len * R };
          const b2 = { x: p1.x - dx / len * R, y: p1.y - dy / len * R };
          curve(a2, b2, 'tal-link tal-link-curve', t.key + ':1');
        }
      } else {
        // 根 -> L1：从根节点边缘出发
        const dx = p1.x - rp.x, dy = p1.y - rp.y, len = Math.hypot(dx, dy) || 1;
        seg(rp.x + dx / len * 32, rp.y + dy / len * 32, p1.x - dx / len * R, p1.y - dy / len * R, 'tal-link tal-link-root', t.key + ':1');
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
  // 初始视野：圆心贴着下底边（= 根节点在下底边中央）
  _homeCamDist() {
    const H = (this.refs.viewport && this.refs.viewport.clientHeight) || 480;
    return Math.max(0, H / 2 - this.ROOT_GAP);
  },

  // 最多能拉多远：推到最外一级之外一点点
  _maxCamDist() {
    let maxR = 0;
    for (const t of TALENTS) {
      let r = this.R0 + (t.startOffset || 0);
      for (let k = 1; k < t.tiers.length; k++) r += (k <= 3 ? this.GAP_NEAR : this.GAP_FAR);
      if (r > maxR) maxR = r;
    }
    return Math.max(this._homeCamDist(), maxR + 40);
  },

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
      const r = this.R0 + (t.startOffset || 0) + Math.max(0, lv - 1) * this.GAP_FAR;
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
    vp.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      this._drag = {
        id: e.pointerId, x: e.clientX, y: e.clientY,
        cam: this._camDist, moved: false,
      };
      try { vp.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      e.preventDefault();
    });
    vp.addEventListener('pointermove', (e) => {
      if (!this._drag || e.pointerId !== this._drag.id) return;
      const dx = e.clientX - this._drag.x;
      const dy = e.clientY - this._drag.y;
      // 【死区】：按下不动（长按看悬浮框）时，鼠标手抖 1~2px 不能让画面动 ——
      // 这就是"长按时整个窗口左右摇晃"的来源。超过 6px 才算真的在拖。
      if (!this._drag.moved) {
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
        this._drag.moved = true;
        vp.classList.add('dragging');
      }
      // 【只认上下】：左右拖不再有任何作用（用户口径：取消鼠标左右拖动）。
      // 往下拖（dy > 0）-> camDist 增大 -> 圆心下移 -> 看到外圈。
      const lo = this._homeCamDist(), hi = this._maxCamDist();
      this._camDist = Math.max(lo, Math.min(hi, this._drag.cam + dy));
      this._queuePlace();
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
      // 【滚轮 = 转盘】（用户口径）：根节点在圆心，旋转时它相对位置不变。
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
    // 数据没变就不动 DOM（tooltip 引擎"锚点位移 > 0.5px 就隐藏"，每次重排都会把悬浮框弄没）
    const sig = JSON.stringify([info && info.levels, info && info.available]);
    if (sig === this._lastSig) return;
    this._lastSig = sig;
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
        const isNext = (lv === cur + 1);
        const prereqOk = isNext ? Talents.reqMet(t.key, lv, levels) : false;
        const canBuy = isNext && prereqOk && tier.cost <= avail;
        el.classList.toggle('owned', owned);
        el.classList.toggle('next', canBuy);
        el.classList.toggle('locked', !owned && !canBuy);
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
    this._camDist = this._homeCamDist();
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
