// ui/transition.js — 准备页 <-> 主游戏 的圆形转场
//
// 正向（准备页 -> 游戏）：整屏黑幕，屏幕中心一个圆孔逐渐变大，孔里露出的是已经跑起来的
//   游戏画面；圆孔大到盖住整屏时撤掉黑幕与准备页，转场结束。
// 反向（游戏 -> 准备页）：准备页以"圆孔之外"的形状出现，圆孔从屏幕外收缩到主人物身上，
//   收到 0 时整屏都是准备页。圆心用主角色的屏幕坐标 —— 贴地图边缘时它不在正中。
//
// 反向为什么不用黑幕：反向要保留的是游戏画面（在圆孔里），要露出的是准备页（在圆孔外），
// 所以遮罩不是黑色，而是准备页自身 —— 用 SVG clipPath 的 evenodd（整屏矩形 - 圆）挖洞。
'use strict';

const Transition = {
  DUR_OPEN: 720,     // ms
  DUR_CLOSE: 700,    // ms
  Z: 700,            // 高于窗口(100)/F3(80)/准备页(48)，低于 Loading 蒙版(900)

  _cv: null,
  _svg: null,
  _path: null,

  // 缓出：起手快、收尾稳，圆孔不会在最后几帧突然停住
  _ease(k) { return 1 - Math.pow(1 - k, 3); },

  // 黑幕画布（懒建；转场结束只隐藏不销毁）
  _canvas() {
    if (this._cv && this._cv.isConnected) return this._cv;
    const cv = document.createElement('canvas');
    cv.id = 'iris';
    cv.style.cssText = 'position:fixed;left:0;top:0;width:100%;height:100%;' +
      'z-index:' + this.Z + ';pointer-events:none;display:none';
    document.body.appendChild(cv);
    this._cv = cv;
    return cv;
  },

  // 挖洞用的 SVG clipPath：一个整屏矩形 + 一个圆，evenodd 下圆就是洞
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

  // 整屏矩形减去圆 -> 只剩"圆外"可见
  _setHole(W, H, cx, cy, r) {
    const rr = Math.max(0.01, r);
    const d = 'M0 0H' + W + 'V' + H + 'H0Z' +
      'M' + (cx - rr) + ' ' + cy +
      'A' + rr + ' ' + rr + ' 0 1 0 ' + (cx + rr) + ' ' + cy +
      'A' + rr + ' ' + rr + ' 0 1 0 ' + (cx - rr) + ' ' + cy + 'Z';
    this._path.setAttribute('d', d);
  },

  // 正向：黑幕 + 中心圆孔放大。resolve 时整屏都是游戏画面（黑幕已隐藏）。
  // opts.hide = 黑幕画好之后要撤掉的元素（准备页）：必须等第一帧黑幕真的画上去再撤，
  // 撤早了会闪一帧游戏画面；撤晚了圆孔里露出的会是准备页而不是游戏。
  irisOpen(opts) {
    const dur = (opts && opts.duration) || this.DUR_OPEN;
    const cv = this._canvas();
    const W = Math.max(1, window.innerWidth), H = Math.max(1, window.innerHeight);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(H * dpr);
    const ctx = cv.getContext('2d');
    const cx = W / 2, cy = H / 2;
    const maxR = Math.hypot(W, H) / 2 + 8;      // 盖住四角
    const paint = (k) => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, W, H);
      ctx.globalCompositeOperation = 'destination-out';
      ctx.beginPath();
      ctx.arc(cx, cy, Math.max(0.01, maxR * this._ease(k)), 0, TAU);
      ctx.fill();
      ctx.globalCompositeOperation = 'source-over';
    };
    cv.style.display = 'block';
    paint(0);                                   // 先同步画成"全黑、孔为 0"
    if (opts && opts.hide) opts.hide.style.display = 'none';
    return new Promise((resolve) => {
      const t0 = performance.now();
      const frame = (now) => {
        const k = Math.min(1, (now - t0) / dur);
        paint(k);
        if (k < 1) { requestAnimationFrame(frame); return; }
        cv.style.display = 'none';
        resolve();
      };
      requestAnimationFrame(frame);
    });
  },

  // 反向：el（准备页）从"圆孔之外"收束，圆孔由屏幕外缩到 (cx,cy) 的 0。
  // 返回的 Promise 在准备页完整铺满、clip 已撤掉时 resolve。
  irisClose(el, cx, cy, opts) {
    if (!el) return Promise.resolve();
    const dur = (opts && opts.duration) || this.DUR_CLOSE;
    this._clipSvg();
    const W = Math.max(1, window.innerWidth), H = Math.max(1, window.innerHeight);
    // 起始半径要盖住屏幕四角：圆心不在正中（贴地图边缘）时按较远的那条边算
    const maxR = Math.hypot(Math.max(cx, W - cx), Math.max(cy, H - cy)) + 24;
    el.style.pointerEvents = 'none';
    el.style.zIndex = String(this.Z);
    el.style.clipPath = 'url(#irisHole)';
    el.style.webkitClipPath = 'url(#irisHole)';
    return new Promise((resolve) => {
      const t0 = performance.now();
      const frame = (now) => {
        const k = Math.min(1, (now - t0) / dur);
        this._setHole(W, H, cx, cy, maxR * (1 - this._ease(k)));
        if (k < 1) { requestAnimationFrame(frame); return; }
        el.style.clipPath = '';
        el.style.webkitClipPath = '';
        el.style.zIndex = '';
        el.style.pointerEvents = '';
        resolve();
      };
      requestAnimationFrame(frame);
    });
  },
};
