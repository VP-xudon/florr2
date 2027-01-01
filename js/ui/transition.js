// ui/transition.js — 准备页 <-> 主游戏 的圆形转场
//
// 【两个方向只有一件事不同：半径怎么动】
//   · 正向（准备页 -> 游戏）：圆孔半径 0 -> 盖住四角。孔外的准备页被"推"到屏幕外，
//     孔里露出已经跑起来的游戏画面。
//   · 反向（游戏 -> 准备页）：圆孔半径 盖住四角 -> 0。准备页从屏幕四周收拢进来，
//     最后铺满整屏。
//
// 【分层与裁剪口径（两个方向完全一致，这是唯一正确的一组）】
//   z = Z+2  黑边 #irisRing      —— 圆孔边界
//   z = Z+1  准备页              —— clipPath = url(#irisHole)：只保留【圆外】
//   z = Z    纯色遮罩 #irisVeil  —— 同样 clipPath = url(#irisHole)：只保留【圆外】，垫在准备页下面
//   游戏 canvas                  —— 不加任何遮罩，圆内直接露出来
//
// 关键点：**遮罩也只保留圆外**。遮罩若铺满整屏（不裁剪），圆内就会被纯色盖住，
// 表现就是"转场时整个圆是绿幕、游戏画面根本看不见"。它在这里只是准备页的兜底背景
// （页面万一有半透明/圆角区域，露出来的是纯色而不是突兀的游戏画面），绝不参与圆内。
//
// 为什么两个元素都要 clipPath，而不是只在准备页上挖洞：
//   准备页背景与游戏是同一张 grass_c_0.svg（#1ea761）、同样 288px 平铺 ——
//   如果圆外什么都不铺，圆内外的草地像素级一致，只能靠那道黑边分辨。
//   保留准备页本体（它的标题/按钮/装饰都在）才能一眼看出"圆外还是原来那一页"。
'use strict';

const Transition = {
  DUR_OPEN: 720,     // ms
  DUR_CLOSE: 700,    // ms
  Z: 700,            // 高于窗口(100)/F3(80)/准备页(48)，低于 Loading 蒙版(900)
  // 遮罩色：取准备页草地的【压暗版】，只在准备页有透明区域时作为兜底露出。
  VEIL: '#125c37',

  _svg: null,
  _path: null,
  _ring: null,
  _veil: null,
  _seq: 0,           // 转场序号：只有最新一次能收尾（见 _run）
  // 【全黑屏标记】：传送门收圆完成 → 散开之前的黑屏等待期间为 true。
  // Game.render 看到它就直接跳过世界渲染：画面已被纯黑遮罩完全盖住，
  // 继续画只会白烧 CPU/GPU、拖慢黑屏期间的地图加载（瓦片预热要 yield rAF）。
  _blackout: false,

  // 缓出：起手快、收尾稳，圆孔不会在最后几帧突然停住
  _ease(k) { return 1 - Math.pow(1 - k, 3); },

  // 挖洞用的 SVG clipPath：一个整屏矩形 + 一个圆，evenodd 下圆就是洞。
  // 页面与遮罩共用这同一条 path —— 两者的裁剪区域必须逐像素一致，
  // 否则会在边界处露出一条"既不是页面也不是纯色"的缝。
  _clipSvg() {
    if (this._svg && this._svg.isConnected) return this._svg;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.id = 'irisSvg';
    svg.setAttribute('width', '0');
    svg.setAttribute('height', '0');
    svg.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;pointer-events:none';
    const defs = document.createElementNS(ns, 'defs');
    const cp = document.createElementNS(ns, 'clipPath');
    cp.setAttribute('id', 'irisHole');
    cp.setAttribute('clipPathUnits', 'userSpaceOnUse');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('clip-rule', 'evenodd');
    cp.appendChild(path);
    defs.appendChild(cp);
    svg.appendChild(defs);
    document.body.appendChild(svg);
    this._svg = svg;
    this._path = path;
    return svg;
  },

  // 圆孔边缘的那道黑边：展开和收场共用同一个元素，两个方向看起来才一致。
  // 用"绝对定位的圆 div + 粗边框"，比在 canvas 里描边简单，且不受 dpr 影响。
  _ringEl() {
    if (this._ring && this._ring.isConnected) return this._ring;
    const d = document.createElement('div');
    d.id = 'irisRing';
    d.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;box-sizing:border-box;' +
      'border:3px solid #000;border-radius:50%;pointer-events:none;display:none;' +
      // Z+2：压在准备页(Z+1)与遮罩(Z)之上，两个方向都得看得见同一道边。
      'z-index:' + (this.Z + 2);
    document.body.appendChild(d);
    this._ring = d;
    return d;
  },
  _showRing(cx, cy, r) {
    const el = this._ringEl();
    if (!(r > 0.5)) { el.style.display = 'none'; return; }
    el.style.display = 'block';
    el.style.left = (cx - r) + 'px';
    el.style.top = (cy - r) + 'px';
    el.style.width = (r * 2) + 'px';
    el.style.height = (r * 2) + 'px';
  },
  _hideRing() { if (this._ring) this._ring.style.display = 'none'; },

  // 纯色遮罩：永远只保留【圆外】（与准备页同一个洞）。
  // 它不参与圆内 —— 圆内必须完全空出来，游戏画面才透得过去。
  _veilEl() {
    if (this._veil && this._veil.isConnected) return this._veil;
    const d = document.createElement('div');
    d.id = 'irisVeil';
    d.style.cssText = 'position:fixed;left:0;top:0;width:100%;height:100%;' +
      'background:' + this.VEIL + ';pointer-events:none;display:none;' +
      'z-index:' + this.Z;
    document.body.appendChild(d);
    this._veil = d;
    return d;
  },
  _showVeil(color) {
    const el = this._veilEl();
    el.style.display = 'block';
    el.style.background = color || this.VEIL;
    el.style.zIndex = String(this.Z);
    el.style.clipPath = 'url(#irisHole)';
    el.style.webkitClipPath = 'url(#irisHole)';
    return el;
  },
  _hideVeil() {
    this._blackout = false;
    const el = this._veil;
    if (!el) return;
    el.style.display = 'none';
    el.style.clipPath = '';
    el.style.webkitClipPath = '';
  },

  // 整屏矩形减去圆 -> 只剩"圆外"可见。页面与遮罩都读这一条。
  _setHole(W, H, cx, cy, r) {
    const rr = Math.max(0.01, r);
    const d = 'M0 0H' + W + 'V' + H + 'H0Z' +
      'M' + (cx - rr) + ' ' + cy +
      'A' + rr + ' ' + rr + ' 0 1 0 ' + (cx + rr) + ' ' + cy +
      'A' + rr + ' ' + rr + ' 0 1 0 ' + (cx - rr) + ' ' + cy + 'Z';
    this._path.setAttribute('d', d);
  },

  // 把准备页摆成"只保留圆外"的层。两个方向共用，只有半径的动画方向不同。
  _placePage(el) {
    el.style.pointerEvents = 'none';
    el.style.transition = 'none';
    el.style.opacity = '1';
    el.style.display = '';
    el.style.zIndex = String(this.Z + 1);      // 压在遮罩之上：圆外看到的是页面本体
    el.style.clipPath = 'url(#irisHole)';
    el.style.webkitClipPath = 'url(#irisHole)';
  },
  _restorePage(el) {
    el.style.opacity = '';
    el.style.transition = '';
    el.style.pointerEvents = '';
    el.style.zIndex = '';
    el.style.clipPath = '';
    el.style.webkitClipPath = '';
  },

  // 统一的动画骨架：r 从 r0 变到 r1，每帧同步写洞与黑边。
  // onDone 在最后一帧之后调用（撤遮罩 / 黑边 / 恢复准备页）。
  // opts.keep = true：结束时【保留】遮罩（传送门的"黑屏加载"要它一直在）。
  _run(W, H, cx, cy, r0, r1, dur, onDone, opts) {
    this._clipSvg();
    this._blackout = false;                     // 动画期间需要正常渲染（孔里要露出画面）
    const keep = !!(opts && opts.keep);
    // 序号：遮罩与黑边是【全局单例】。旧动画晚到时不能把它们藏掉 ——
    // 那会把正在跑的新动画的底板一起抹掉（表现为转场突然变成纯画面切换）。
    const mySeq = (this._seq = (this._seq || 0) + 1);
    const paint = (r) => {
      this._setHole(W, H, cx, cy, r);
      this._showRing(cx, cy, r);
    };
    paint(r0);                                  // 先同步画出起始帧，避免第一帧闪一下旧状态
    return new Promise((resolve) => {
      const t0 = performance.now();
      const frame = (now) => {
        const k = Math.min(1, (now - t0) / dur);
        const r = r0 + (r1 - r0) * this._ease(k);
        paint(r);
        if (k < 1) { requestAnimationFrame(frame); return; }
        if (!keep && this._seq === mySeq) { this._hideVeil(); this._hideRing(); }
        onDone();
        resolve();
      };
      requestAnimationFrame(frame);
    });
  },

  // 正向：圆孔 0 -> 盖住四角。孔外一直是准备页，孔里是已经跑起来的游戏画面。
  // opts.hide = 要撤掉的准备页元素（转场结束时把它移出布局）。
  irisOpen(opts) {
    const el = opts && opts.hide;
    const dur = (opts && opts.duration) || this.DUR_OPEN;
    const W = Math.max(1, window.innerWidth), H = Math.max(1, window.innerHeight);
    const cx = W / 2, cy = H / 2;
    const maxR = Math.hypot(W, H) / 2 + 8;      // 盖住四角
    if (el) this._placePage(el);
    this._showVeil();
    return this._run(W, H, cx, cy, 0.01, maxR, dur, () => {
      if (!el) return;
      this._restorePage(el);
      el.style.display = 'none';
    });
  },

  // 反向：圆孔 盖住四角 -> 0。准备页从四周收拢进来，最后铺满整屏。
  // 圆心用主角色的屏幕坐标 —— 贴地图边缘时它不在正中。
  irisClose(el, cx, cy, opts) {
    if (!el) return Promise.resolve();
    const dur = (opts && opts.duration) || this.DUR_CLOSE;
    const W = Math.max(1, window.innerWidth), H = Math.max(1, window.innerHeight);
    // 起始半径要盖住屏幕四角：圆心不在正中（贴地图边缘）时按较远的那条边算
    const maxR = Math.hypot(Math.max(cx, W - cx), Math.max(cy, H - cy)) + 24;
    this._placePage(el);
    this._showVeil();
    return this._run(W, H, cx, cy, maxR, 0.01, dur, () => {
      // 收到 0：整屏都是准备页，恢复成普通全屏元素
      this._restorePage(el);
    });
  },

  // ---------------- 传送门：黑屏换图 ----------------
  // 与准备页转场共用同一套圆孔/遮罩，只有两处不同：
  //   ① 遮罩是【纯黑】，圆外是黑的（准备页那边是草地绿）；
  //   ② 圆内没有任何"页面"，直接露出正在跑的游戏画面。
  // 分两段：beginWarp 收圆到主角身上（屏幕全黑，保持黑）→ 加载新地图 →
  //        endWarp 从主角在新地图里的位置把黑幕散开。
  // 黑屏保持时长按【完全变黑之后】起算，至少 2 秒；地图缓存命中时也不会一闪而过。
  WARP_VEIL: '#000',
  DUR_WARP_IN: 460,
  DUR_WARP_OUT: 520,
  WARP_MIN_BLACK_MS: 2000,

  beginWarp(cx, cy) {
    const W = Math.max(1, window.innerWidth), H = Math.max(1, window.innerHeight);
    const maxR = Math.hypot(Math.max(cx, W - cx), Math.max(cy, H - cy)) + 24;
    this._warpBlackAt = 0;
    this._blackout = false;
    this._showVeil(this.WARP_VEIL);
    return this._run(W, H, cx, cy, maxR, 0.01, this.DUR_WARP_IN, () => {
      // 收圆最后一帧 = 屏幕第一次完全变黑，从这一刻开始计至少 2s 的黑屏。
      this._warpBlackAt = performance.now();
      this._blackout = true;
    }, { keep: true });
  },

  async endWarp(cx, cy) {
    // 地图加载可能比黑屏最短时长更快（缓存命中）：不足 2s 就补等剩余时间再散开。
    if (this._warpBlackAt) {
      const left = this.WARP_MIN_BLACK_MS - (performance.now() - this._warpBlackAt);
      if (left > 0) await new Promise((r) => setTimeout(r, left));
      this._warpBlackAt = 0;
    }
    this._blackout = false;               // 散开前恢复世界渲染（孔里要露出新地图）
    const W = Math.max(1, window.innerWidth), H = Math.max(1, window.innerHeight);
    const maxR = Math.hypot(Math.max(cx, W - cx), Math.max(cy, H - cy)) + 24;
    this._showVeil(this.WARP_VEIL);
    return this._run(W, H, cx, cy, 0.01, maxR, this.DUR_WARP_OUT, () => {});
  },
};
