// ui.js — 全部 HUD/面板由 JS 动态生成（无静态 HTML 元素，便于后续动效）
// 卡牌统一走 CardRenderer（稀有度背景板 + 透明花瓣拼接）。
// 本版：
//   1) 背包改为「矢量窗口」（淡蓝底 + 红叉，和游戏素材风格统一），居中弹出，非右侧蒙版；
//   2) 窗口内陈列「所有花瓣 × 全部稀有度」：每个稀有度一组，组内按名称字典序、像桌面图标一样自动换行；
//      每组前有分割线，标对应颜色的稀有度名称；组间按稀有度依次向下；
//   3) 底部常驻快捷栏：独立灰框、无大框，可放任意稀有度卡牌；
//   4) 左下角淡蓝图标按钮（背包/图鉴），点按有明暗变化，悬浮显示官方名称；
//   5) 卡牌悬浮显示基本信息（像生物 nametag）；
//   6) 清理右键残留：卡牌只响应鼠标左键。
'use strict';

// 同色偏深（与 cards.js 内部 darken 同算法；cards.js 将其包在 IIFE 内不可全局引用，这里本地补一份供 _rarGroup 使用）
function darken(color, amt) {
  const hex = (color || '#888888').replace('#', '');
  const h = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
  const n = parseInt(h, 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  const f = (v) => Math.max(0, Math.round(v * (1 - amt)));
  return `rgb(${f(r)},${f(g)},${f(b)})`;
}

// 加载动画的 Worker 源码：在独立线程用 OffscreenCanvas 重绘 assets/custom/ui/spider_loading_sequenced.svg
// 的同一套几何与 4.8s 关键帧。主线程同步预热时不会冻住它。
const LOADING_SPIDER_WORKER = [
  "self.onmessage = function(e) {",
  "  var canvas = e.data.canvas, dpr = e.data.dpr || 1;",
  "  canvas.width = canvas.height = Math.round(120 * dpr);",
  "  var ctx = canvas.getContext('2d');",
  "  var VB = { x: 25.081, y: 23.756, w: 61.077, h: 62.402 };",
  "  var legs = [[6514,19334,3335,28975],[-1140,16960,-8212,27987],[-14727,4976,-25798,13608],[-19382,-10027,-27735,-9025],[19334,6514,28975,3335],[11908,-8613,22580,-18462],[4976,-14727,13608,-25798],[-2742,-18516,2488,-29060]];",
  "  var bf = [[0,0,.94,1.08],[3,1,1.09,.87],[8,-2.5,.93,1.13],[13,.8,1.14,.82],[17,-.55,.97,1.045],[21,.18,1.025,.98],[25,0,1,1],[100,0,1,1]];",
  "  var S = canvas.width, k = Math.min(S / VB.w, S / VB.h);",
  "  var ox = (S - VB.w * k) / 2 - VB.x * k, oy = (S - VB.h * k) / 2 - VB.y * k;",
  "  var t0 = null;",
  "  function next(cb) { if (self.requestAnimationFrame) self.requestAnimationFrame(cb); else setTimeout(function(){ cb(performance.now()); }, 16); }",
  "  function draw(ts) {",
  "    if (t0 === null) t0 = ts;",
  "    var pc = ((((ts - t0) % 4800) + 4800) % 4800) / 48;",
  "    ctx.setTransform(1,0,0,1,0,0); ctx.clearRect(0,0,S,S);",
  "    ctx.setTransform(k,0,0,k,ox,oy);",
  "    var i = 0; while (i < bf.length - 2 && pc >= bf[i + 1][0]) i++;",
  "    var a = bf[i], b = bf[i + 1], f = Math.max(0, Math.min(1, (pc - a[0]) / (b[0] - a[0])));",
  "    var ty = a[1] + (b[1] - a[1]) * f, sx = a[2] + (b[2] - a[2]) * f, sy = a[3] + (b[3] - a[3]) * f;",
  "    var u = 0;",
  "    if (pc >= 30 && pc <= 83) {",
  "      if (pc < 48) u = (pc - 30) / 18;",
  "      else if (pc <= 65) u = 1;",
  "      else u = 1 - (pc - 65) / 18;",
  "    }",
  "    ctx.strokeStyle = '#fff'; ctx.fillStyle = '#fff';",
  "    ctx.lineWidth = 3.2; ctx.lineCap = 'round'; ctx.lineJoin = 'round';",
  "    if (u > 0.001) {",
  "      for (var j = 0; j < legs.length; j++) {",
  "        var L = legs[j], x1 = 55 + L[0] / 1e3, y1 = 55 + L[1] / 1e3, x2 = 55 + L[2] / 1e3, y2 = 55 + L[3] / 1e3;",
  "        var q0x = 55 + (x1 - 55) * u, q0y = 55 + (y1 - 55) * u;",
  "        var q1x = x1 + (x2 - x1) * u, q1y = y1 + (y2 - y1) * u;",
  "        var rx = q0x + (q1x - q0x) * u, ry = q0y + (q1y - q0y) * u;",
  "        ctx.beginPath(); ctx.moveTo(55,55); ctx.quadraticCurveTo(q0x,q0y,rx,ry); ctx.stroke();",
  "      }",
  "    }",
  "    ctx.save();",
  "    ctx.translate(55, 55 + ty); ctx.scale(sx, sy); ctx.translate(-55, -55);",
  "    ctx.beginPath(); ctx.arc(55,55,11.5,0,Math.PI*2); ctx.fill();",
  "    ctx.restore();",
  "  }",
  "  var tick = function(ts) { draw(ts); next(tick); };",
  "  next(tick);",
  "};"
].join('\n');

// 圆角矩形路径统一由 render/render-util.js 提供：本文件加载更早，但调用发生在运行时。

// 卡牌数据悬浮框整体缩放（相对 info.png 基准尺寸）
const TIP_SCALE = 0.6;
// 拖拽幽灵尺寸（卡槽卡 54px × 1.3 × 0.6 × 1.2）与"飞入卡槽"时的目标缩放
const GHOST_SIZE = 54 * 1.3 * 0.6 * 1.2;   // 50.54
const GHOST_TO_SLOT = 54 / GHOST_SIZE;      // 飞进卡槽时放大回 54px
// 幽灵是 body 直属的 position:fixed（不在 #ui 的 zoom 里），而卡槽在 zoom 里 ——
// 所以幽灵边长要自己乘上 --ui-k，否则它比卡槽大一圈、"覆盖 ≥30%" 的吸附判定也跟着偏。
function ghostSize() {
  return GHOST_SIZE * (typeof uiZoom === 'function' ? uiZoom() : 1);
}
// 卡槽的实际边长（视口空间）= 54 × --ui-k
function slotSize() {
  return 54 * (typeof uiZoom === 'function' ? uiZoom() : 1);
}
// 跟随速率(1/s)：指数逼近系数 = 1-exp(-DRAG_FOLLOW*dt)，越大越紧跟指针（55 ≈ 每帧补上 60% 差距）
const DRAG_FOLLOW = 55;
const DRAG_PICK_MS = 200;                   // 拿起时"长出"的放大时长
const SWAP_DUR = '0.5s';                    // 主/副槽行互换动画时长

// 属性标签：取官方 i18N 键（自带本地化）。官方值形如
//   "<c val=\"{#Colors/health}\">Health:</c> {0:tooltip}"
// 悬浮框里标签与数值是分开绘制的（标签彩色、数值白色），用不到那个占位符，
// 所以要把末尾的 {0:tooltip} / {0} 之类的占位去掉，只留纯文本标签。
function statLabel(key, fallback) {
  let s = String(I18N.t(key, fallback) || '');
  // ① 先兜底清掉颜色标签（某些官方值里 <c val="…"> 会残留半截）
  s = s.replace(/<c\b[^>]*>/gi, '').replace(/<\/c>/gi, '');
  // ② 再清任意 {#…} 引用：占位符里可能还有嵌套花括号（如 {#Rarities/{0}/NameColored}），
  //    普通 /\{[^{}]*\}/ 剥不干净，会留下 "/NameColored}" 之类的碎片。
  s = s.replace(/\{#[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g, '');
  // ③ 标签部分一定在第一个 { 之前（{0:tooltip} / {0} 等占位都在末尾）
  const i = s.indexOf('{');
  if (i >= 0) s = s.slice(0, i);
  return s.trim();
}

// 属性行（标签 + 数值）：官方模板形如
//   "<c val=\"{#Colors/poison}\">Poison:</c> {0:tooltip} ({1:tooltip}/s)"
// 悬浮框里标签与数值是分开绘制的（标签彩色、数值白色），所以这里把模板拆成两段：
//   标签 = 第一个 { 之前的纯文本；数值 = 剩下的模板把占位符换成本地化数字。
// 这样"数值自带单位/副数值"的属性（中毒 = 总量 + 每秒速率）也能完整本地化
// （中文官方模板写的是「/秒」，不能写死英文 "/s"）。
function statParts(key, fallback, values) {
  let s = String(I18N.t(key, fallback) || '');
  s = s.replace(/<c\b[^>]*>/gi, '').replace(/<\/c>/gi, '');
  s = s.replace(/\{#[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g, '');
  const i = s.indexOf('{');
  if (i < 0) return { label: s.trim(), value: '' };
  const label = s.slice(0, i).trim();
  const value = s.slice(i).replace(/\{(\d+)(?::[^}]*)?\}/g, (m, n) => {
    const v = values[parseInt(n, 10)];
    return (v == null) ? '' : String(v);
  }).trim();
  return { label, value };
}

// 掉落概率文本：显示【绝对掉率】，精度到 0.001%（如 0.003% 的隐藏掉率也能看清）。
//   0.598  -> "59.8%"      整数补 .0（用户要求：整数也要带一位小数）
//   0.00003-> "0.003%"
// 规则：先按 3 位小数取值，再去掉多余的尾零，但至少保留 1 位小数。
function fmtChance(v) {
  const p = (Number(v) || 0) * 100;
  let s = p.toFixed(3);
  s = s.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '.0');   // 去尾零，纯整数补 .0
  return s + '%';
}

// ================= 通用补间动画播放器 =================
// 所有 UI 动画（卡槽互换、幽灵飞入、飞回背包…）都走这里：
//   · 多个动画可在不同元素上【同时】播放，互不打断（同一元素上新动画会替换旧的）；
//   · 单一 rAF 循环驱动全部活跃动画，帧率无关；
//   · from/to 可以是任意含数值字段的对象，按字段逐个插值；
//   · apply(el, state) 由调用方给出；默认实现把元素按「中心点 + 视觉尺寸」精确落位
//     （左上角 = 中心 - 尺寸/2，缩放用 transform-origin:0 0 的 scale，基准尺寸 base），
//     因此起点/终点都与目标严格同心，不会出现"到位后还斜一点"的残留偏移。
const Anim = {
  _acts: [],
  _raf: 0,
  ease: {
    linear: (t) => t,
    out: (t) => 1 - Math.pow(1 - t, 3),
    inOut: (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2)
  },
  // 精确落位：把元素中心摆到 (s.x, s.y)、视觉尺寸放到 (s.w, s.h)
  place(el, s, base) {
    const b = base || el._animBase || el.offsetWidth || 50.54;
    el.style.transformOrigin = '0 0';
    el.style.left = (s.x - s.w / 2) + 'px';
    el.style.top = (s.y - s.h / 2) + 'px';
    el.style.transform = 'scale(' + (s.w / b).toFixed(4) + ')';
    if (s.a != null) el.style.opacity = String(s.a);
  },
  play(el, o) {
    if (!el || !o) return null;
    Anim.stop(el);
    const a = {
      el, from: o.from, to: o.to, dur: Math.max(0.001, o.dur || 0.3),
      ease: o.ease || Anim.ease.inOut, apply: o.apply, onDone: o.onDone,
      base: o.base, t: 0, aborted: false
    };
    el._anim = a;
    Anim._acts.push(a);
    Anim._start();
    return a;
  },
  stop(el) {
    if (!el) return;
    const i = Anim._acts.findIndex((x) => x.el === el);
    if (i >= 0) Anim._acts.splice(i, 1);
    if (el._anim) { el._anim.aborted = true; el._anim = null; }
  },
  _start() {
    if (Anim._raf) return;
    let last = performance.now();
    const step = (now) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      for (let i = Anim._acts.length - 1; i >= 0; i--) {
        const a = Anim._acts[i];
        a.t += dt;
        const k = Math.min(1, a.t / a.dur);
        const e = a.ease(k);
        const st = {};
        for (const key in a.to) {
          const f = (a.from && a.from[key] != null) ? a.from[key] : a.to[key];
          st[key] = f + (a.to[key] - f) * e;
        }
        if (a.apply) a.apply(a.el, st);
        else Anim.place(a.el, st, a.base);
        if (k >= 1) {
          Anim._acts.splice(i, 1);
          a.el._anim = null;
          if (a.onDone && !a.aborted) a.onDone(a.el);
        }
      }
      Anim._raf = Anim._acts.length ? requestAnimationFrame(step) : 0;
    };
    Anim._raf = requestAnimationFrame(step);
  }
};


const UI = {
  root: null,
  refs: {},
  onBagToggle: null,
  onTalentsToggle: null,
  onDexToggle: null,
  onSlotClick: null,
  onInvBarClick: null,
  onGalleryCardClick: null,
  onDrop: null,
  _drag: null,
  _invBuilt: false,   // 画廊内容静态：只构建一次（现已改为每次重建以反映数量）
  _dexBuilt: false,
  _connectShown: false,    // 准备页正在显示（等玩家点 Ready）
  _connectJoining: false,  // 玩家已点 Ready、入服转场进行中（准备页正在被吃掉）
  _gc: null,          // 画廊卡数量（key = type.key|rarity）
  _rowsVer: 0,        // 卡槽行版本号：renderInvBar 重建 / 窗口尺寸变化时 +1（失效矩形缓存）
  _tip: null,         // 当前悬浮框数据（canvas 绘制）
  _tipOn: false,
  _tipAlpha: 0,
  onCloseAll: null,   // 拖拽开始时关闭所有窗口

  init() {
    const root = document.createElement('div');
    root.id = 'ui';
    root.innerHTML = `
      <div id="hud"></div>

      <!-- 左下角图标列：背包 / 天赋 / 合成（自上而下；列从底部向上堆叠，
           所以背包始终在最上面一格，天赋插在两者中间） -->
      <div id="dockBtns">
        <button id="bagBtn" class="dockbtn">
          <img src="assets/custom/ui/btn-bag.svg?v=2" alt="">
        </button>
        <button id="talentsBtn" class="dockbtn">
          <img src="assets/custom/ui/btn-spiral.svg?v=3" alt="">
        </button>
        <button id="craftBtn" class="dockbtn">
          <img src="assets/custom/ui/btn-party.svg?v=2" alt="">
        </button>
      </div>
      <!-- 左上角按钮组：设置（最左）+ 公会（齿轮右边）+ 生物图鉴 -->
      <div id="topBtns">
        <!-- 设置按钮：内联 SVG（而非 <img>），这样才能只让中间那个白色齿轮旋转 -->
        <button id="setBtn" class="dockbtn">
          <svg class="setbtn-svg" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
            <path fill="#8c8c8c" fill-rule="evenodd" d="M9.50 2.00 5.44 3.56 2.94 6.38 2.00 9.19 2.00 54.81 3.56 58.56 7.00 61.38 9.50 62.00 54.19 62.00 58.56 60.44 61.38 57.00 62.00 54.19 62.00 9.50 60.44 5.44 57.62 2.94 54.81 2.00ZM9.19 6.06 54.81 6.06 57.62 7.94 57.94 55.12 56.06 57.62 9.19 57.94 6.38 56.06 6.06 9.19 7.00 7.00Z"/>
            <path fill="#aaaaaa" fill-rule="evenodd" d="M9.50 6.06 7.00 7.00 6.06 9.19 6.38 56.06 9.19 57.94 56.06 57.62 57.94 55.12 57.62 7.94 54.81 6.06Z"/>
            <g class="gear">
              <path fill="#aaaaaa" fill-rule="evenodd" d="M29.50 12.94 35.75 13.56 36.69 14.81 36.69 17.94 37.94 18.88 40.44 16.69 43.56 16.69 47.62 20.75 47.62 22.94 45.12 26.38 45.75 27.31 49.19 27.31 50.75 28.88 50.75 34.81 50.12 36.06 45.75 36.69 45.12 38.25 47.62 40.75 47.62 43.25 42.31 47.94 40.75 47.62 38.56 45.12 37.00 45.44 36.69 49.19 34.81 50.75 28.25 50.44 27.31 49.19 27.31 45.75 26.38 45.12 25.44 45.12 23.25 47.62 20.75 47.62 19.50 46.69 16.38 42.94 16.69 40.44 18.88 38.56 18.56 37.00 14.81 36.69 12.94 34.19 13.25 28.56 14.81 27.31 18.56 27.31 18.88 26.69 18.88 25.44 17.62 24.81 16.38 22.62 17.62 19.19 21.38 16.38 23.56 16.69 25.44 18.88 27.31 18.56 27.31 14.50ZM31.06 27.31 27.94 29.50 27.31 33.25 29.81 36.06 32.62 36.69 35.44 35.12 36.69 31.38 34.50 27.94Z"/>
              <path fill="#fefefe" fill-rule="evenodd" d="M29.81 12.94 27.31 14.50 27.31 18.56 25.44 18.88 23.56 16.69 21.38 16.38 17.62 19.19 16.38 22.62 17.62 24.81 18.88 25.44 18.88 26.69 18.56 27.31 14.81 27.31 13.25 28.56 12.94 34.19 14.19 36.38 18.56 37.00 18.88 38.56 16.69 40.44 16.38 42.94 19.50 46.69 20.75 47.62 23.25 47.62 25.44 45.12 26.38 45.12 27.31 45.75 27.31 49.19 28.25 50.44 34.81 50.75 36.69 49.19 37.00 45.44 38.56 45.12 40.75 47.62 42.31 47.94 47.62 43.25 47.62 40.75 45.12 38.25 45.75 36.69 50.12 36.06 50.75 34.81 50.75 28.88 49.19 27.31 45.75 27.31 45.12 26.38 47.62 22.94 47.62 20.75 44.81 17.62 42.94 16.38 41.38 16.38 37.94 18.88 36.69 17.94 36.69 14.81 35.75 13.56ZM30.75 27.31 34.50 27.94 36.38 30.44 36.38 33.56 33.88 36.38 30.44 36.38 27.31 33.25 27.94 29.50Z"/>
            </g>
          </svg>
        </button>
        <!-- 公会按钮：青色底 + 白色国际象棋「车（rook）」图标，紧跟设置齿轮右边。
             点开的是贴右上角的青色公会浮层（见 js/ui/guild-ui.js）。 -->
        <button id="guildBtn" class="dockbtn" aria-label="Guild">
          <img src="assets/custom/ui/btn-castle.svg?v=2" alt="">
        </button>
        <button id="dexBtn" class="dockbtn">
          <img src="assets/custom/ui/btn-bee.svg?v=2" alt="">
        </button>
        <!-- 社区按钮：QQ 群（QQ9 彩底白色企鹅，外链 qm.qq.com）/ 论坛（黑底白蜘蛛，外链 flocn.flarum.cloud；
             只在未入服时显示 —— 见 #topBtns.mode-game #forumBtn） -->
        <button id="qqBtn" class="dockbtn" aria-label="QQ">
          <img src="assets/custom/ui/btn-qq.png?v=1" alt="">
        </button>
        <button id="forumBtn" class="dockbtn" aria-label="Forum">
          <img src="assets/custom/ui/btn-forum-spider.png?v=1" alt="">
        </button>
        <!-- 退出服务器：外观与窗口右上角的 ✕ 同款，但整颗按钮【一半大小】、排在最右。
             order:99 是必须的 —— 账户齿轮是 AccountUI 之后动态追加的，DOM 顺序保证不了位置。 -->
        <button id="quitBtn" class="dockbtn">
          <img src="assets/custom/ui/btn-close.svg?v=2" alt="">
        </button>
      </div>

      <!-- 底部常驻快捷栏：上行 = 当前装备的卡（主槽），下行 = 副槽（临时存储，按 R 整排互换） -->
      <div id="quickbar">
        <!-- 状态效果条：位于卡槽正上方，按获得顺序排列（圆形小图标，见 renderStatus） -->
        <div id="statusRow" class="status-row hidden"></div>
        <div id="slotRow" class="quickrow"></div>
        <!-- [R] 提示用绝对定位挂在 .subwrap 上，不参与副槽行的居中计算 -->
        <div class="subwrap">
          <div id="subRow" class="quickrow"></div>
          <div class="qkey">[R]</div>
        </div>
      </div>

      <!-- 背包窗口：所有花瓣 × 全部稀有度 -->
      <div id="inventory" class="window hidden">
        <div class="win-head">
          <span class="win-title">${I18N.t('UI/Inventory/Title')}</span>
          <div class="win-subtitle">${I18N.t('UI/Inventory/Instructions')}</div>
          <button class="win-close" data-close="bag">
            <img src="assets/custom/ui/btn-close.svg?v=2" alt="">
          </button>
        </div>
        <div class="win-body">
          <div id="invGallery" class="gallery"></div>
        </div>
      </div>

      <!-- 合成窗口：上半 = 5 个材料槽 + 合成按钮，下半 = 背包卡按种类排列（与图鉴同一套行样式） -->
      <div id="craft" class="window hidden">
        <div class="win-head">
          <span class="win-title">${I18N.t('UI/Craft/Title')}</span>
          <button class="win-close" data-close="craft">
            <img src="assets/custom/ui/btn-close.svg?v=2" alt="">
          </button>
        </div>
        <div class="win-body craft-body">
          <div class="craft-top">
            <div class="craft-stage" id="craftStage"></div>
            <div class="craft-side">
              <button id="craftGo" class="craft-btn" disabled></button>
              <div id="craftChance" class="craft-chance"></div>
            </div>
          </div>
          <div class="craft-note" id="craftNote"></div>
          <div class="craft-list" id="craftList"></div>
        </div>
      </div>

      <!-- 图鉴窗口（同一矢量风格） -->
      <div id="dex" class="window hidden">
        <div class="win-head">
          <span class="win-title">${I18N.t('UI/MobGallery/Title')}</span>
          <span id="dexCount" class="win-count"></span>
          <button class="win-close" data-close="dex">
            <img src="assets/custom/ui/btn-close.svg?v=2" alt="">
          </button>
        </div>
        <div class="win-body"><div id="dexBody" class="dex-grid"></div></div>
      </div>

      <!-- 设置窗口（主色 = 设置按钮主色 #aaaaaa，描边 #8c8c8c） -->
      <div id="settings" class="window hidden">
        <div class="win-head">
          <span class="win-title">${I18N.t('UI/Settings/Title')}</span>
          <button class="win-close" data-close="settings">
            <img src="assets/custom/ui/btn-close.svg?v=2" alt="">
          </button>
        </div>
        <!-- 分栏顺序：Game / Controls / Graphics / Credits（Credits 放最后一栏） -->
        <div class="set-tabs">
          <button class="set-tab on" data-tab="game">${I18N.t('UI/Settings/Tab/Game')}</button>
          <button class="set-tab" data-tab="controls">${I18N.t('UI/Settings/Tab/Controls')}</button>
          <button class="set-tab" data-tab="graphics">${I18N.t('UI/Settings/Tab/Graphics')}</button>
          <button class="set-tab" data-tab="credits">${I18N.t('UI/Settings/Tab/Credits')}</button>
        </div>
        <div class="win-body">
          <div class="set-panel" data-panel="game">
            <label class="set-row">
              <span>${I18N.t('UI/Settings/Language')}</span>
              <select id="setLang">
                <option value="en_US">English</option>
                <option value="zh_CN">简体中文</option>
              </select>
            </label>
            <div class="set-note">${I18N.t('UI/Settings/Restart')}</div>
            <label class="set-row">
              <span>${I18N.t('UI/Settings/Debug')}</span>
              <!-- 通用勾选框（与聊天面板同款，见 CSS .set-check） -->
              <span class="set-check" id="setDebug"><i class="set-box"><b class="set-fill"></b></i></span>
            </label>
          </div>
          <div class="set-panel hidden" data-panel="controls">
            <!-- 触控模式：独立的一整套输入（摇杆 + A/B），开启后键盘鼠标一律不参与。
                 触屏笔记本这类"既有触控又有键盘"的设备默认走键盘，需要时再手动切过来。 -->
            <label class="set-row">
              <span>${I18N.t('UI/Settings/TouchMode')}</span>
              <span class="set-check" id="setTouch"><i class="set-box"><b class="set-fill"></b></i></span>
            </label>
            <label class="set-row" id="rowKeyboard">
              <span>${I18N.t('UI/Settings/KeyboardMove')}</span>
              <span class="set-check" id="setKeyboard"><i class="set-box"><b class="set-fill"></b></i></span>
            </label>
            <!-- 官方 Auto-join squads：靠近等级相近的玩家时自动组队（服务端权威判定） -->
            <label class="set-row">
              <span>${I18N.t('UI/Settings/AutoJoinSquads')}</span>
              <span class="set-check" id="setAutoSquad"><i class="set-box"><b class="set-fill"></b></i></span>
            </label>
            <!-- 官方 Receive squad invites：关掉之后别人邀请不到你（服务端直接回 CannotJoin） -->
            <label class="set-row">
              <span>${I18N.t('UI/Settings/ReceiveSquadInvites')}</span>
              <span class="set-check" id="setRecvSquadInv"><i class="set-box"><b class="set-fill"></b></i></span>
            </label>
            <div class="set-note">${I18N.t('UI/Settings/MouseNote')}</div>
          </div>
          <div class="set-panel hidden" data-panel="graphics">
            <label class="set-row">
              <span>${I18N.t('UI/Settings/ShowMobHpBar')}</span>
              <span class="set-check" id="setShowHpBar"><i class="set-box"><b class="set-fill"></b></i></span>
            </label>
            <label class="set-row">
              <span>${I18N.t('UI/Settings/ShowFeedback')}</span>
              <span class="set-check" id="setShowFeedback"><i class="set-box"><b class="set-fill"></b></i></span>
            </label>
            <div class="set-note">${I18N.t('UI/Settings/ApplyNow')}</div>
          </div>
          <div class="set-panel hidden" data-panel="credits">
            <div class="set-credits">
              ${I18N.t('UI/Settings/CreditsBy')}<br>
              <a href="https://sqrt404.top" target="_blank" rel="noopener noreferrer">https://sqrt404.top</a><br>
              <a href="https://www.luogu.com.cn/user/794507" target="_blank" rel="noopener noreferrer">https://www.luogu.com.cn/user/794507</a><br>
              <a href="https://github.com/VP-xudon/florr2" target="_blank" rel="noopener noreferrer">${I18N.t('UI/Settings/CreditsGithub')}</a>
            </div>
          </div>
        </div>
      </div>

      <div id="loading"><div id="loadAnim"></div><span id="loadText">${I18N.t('UI/Title/Loading')}</span><div id="studioLogo" class="hidden"></div></div>
    `;
    document.body.appendChild(root);
    this.root = root;

    const $ = (id) => root.querySelector('#' + id);
    this.refs = {
      bagBtn: $('bagBtn'), talentsBtn: $('talentsBtn'), dexBtn: $('dexBtn'), setBtn: $('setBtn'), quitBtn: $('quitBtn'),
      qqBtn: $('qqBtn'), forumBtn: $('forumBtn'),
      topBtns: $('topBtns'),
      guildBtn: $('guildBtn'),
      craftBtn: $('craftBtn'),
      inv: $('inventory'), invGallery: $('invGallery'),
      craft: $('craft'), craftStage: $('craftStage'), craftGo: $('craftGo'),
      craftChance: $('craftChance'), craftNote: $('craftNote'), craftList: $('craftList'),
      dex: $('dex'), dexBody: $('dexBody'), dexCount: $('dexCount'),
      settings: $('settings'),
      setLang: $('setLang'), setDebug: $('setDebug'), setKeyboard: $('setKeyboard'),
      setTouch: $('setTouch'), rowKeyboard: $('rowKeyboard'),
      setShowHpBar: $('setShowHpBar'), setShowFeedback: $('setShowFeedback'), setAutoSquad: $('setAutoSquad'),
      setRecvSquadInv: $('setRecvSquadInv'),
      slotRow: $('slotRow'), subRow: $('subRow'), statusRow: $('statusRow'),
      loading: $('loading'), loadAnim: $('loadAnim'), loadText: $('loadText'),
      studioLogo: $('studioLogo')
    };
    this._initLoadAnim();
    this._studioLogoSvg();   // 预取：加载完成后的退场序列要用（不阻塞 Loading）
    this._initOverlay();   // 悬浮框 / 卡牌覆盖层：纯 canvas
    this._mmInit();        // 小地图三档模式 + 地图名标签
    // 全局聊天：DOM 由 chat.js 建（挂在 #ui 下）；Enter 热键在这里统一管理
    if (typeof Chat !== 'undefined') Chat.init(null);
    this._initChatKeys();

    this.refs.bagBtn.addEventListener('click', () => { if (this.onBagToggle) this.onBagToggle(); });
    // 天赋按钮与 X 热键共用 Game.toggleTalents，再由窗口表处理互斥与打开/关闭生命周期。
    if (this.refs.talentsBtn) {
      this.refs.talentsBtn.addEventListener('click', () => {
        if (this.onTalentsToggle) this.onTalentsToggle();
      });
    }
    this.refs.craftBtn.addEventListener('click', () => { if (this.onCraftToggle) this.onCraftToggle(); });
    this.refs.craftGo.addEventListener('click', () => this._craftStart());
    this.refs.dexBtn.addEventListener('click', () => { if (this.onDexToggle) this.onDexToggle(); });
    this.refs.setBtn.addEventListener('click', () => { if (this.onSettingsToggle) this.onSettingsToggle(); });
    // 公会按钮：面板本身由 ui/guild-ui.js 建（窗口互斥已登记进 _windowTable）
    if (this.refs.guildBtn) {
      this.refs.guildBtn.addEventListener('click', () => {
        if (typeof GuildUI !== 'undefined' && GuildUI.toggle) GuildUI.toggle();
      });
    }
    // 社区按钮：新标签页打开外链（悬浮提示只有中文，不走 i18n —— 用户口径）
    if (this.refs.qqBtn) {
      this.refs.qqBtn.addEventListener('click', () => {
        try { window.open('https://qm.qq.com/q/TRWhDOXnuU', '_blank', 'noopener,noreferrer'); } catch (e) { /* ignore */ }
      });
    }
    if (this.refs.forumBtn) {
      this.refs.forumBtn.addEventListener('click', () => {
        try { window.open('https://flocn.flarum.cloud/', '_blank', 'noopener,noreferrer'); } catch (e) { /* ignore */ }
      });
    }
    // 退出服务器：主动断开、回主界面（走 Game.leaveServer 的完整流程，不是掉线）。
    // 还没入服时点了没意义，直接忽略（准备页上这排按钮也在，别让它把人踢回自己）。
    if (this.refs.quitBtn) {
      this.refs.quitBtn.addEventListener('click', () => {
        const g = window.__game;
        if (!g || !g.joined) return;
        if (this.onQuitToggle) this.onQuitToggle();
        else if (typeof g.returnToStartScreen === 'function') g.returnToStartScreen();
      });
    }
    // 硬窗口风格：左下角按钮不接收键盘焦点，避免按空格（reach）误触发其默认 click /
    // 回车等，导致非主动的焦点交互（如空格开关 Mob Gallery）。鼠标点击不受影响。
    [this.refs.bagBtn, this.refs.talentsBtn, this.refs.craftBtn, this.refs.dexBtn, this.refs.setBtn, this.refs.quitBtn,
      this.refs.guildBtn, this.refs.qqBtn, this.refs.forumBtn]
      .forEach(b => { if (b) b.tabIndex = -1; });
    // 按钮悬浮提示：使用与卡牌同款式的 canvas 悬浮框，不用原生 title
    this._bindSimpleTip(this.refs.bagBtn, () => I18N.t('UI/Inventory/Title'));
    this._bindSimpleTip(this.refs.talentsBtn, () => I18N.t('UI/Talents/Title'));
    this._bindSimpleTip(this.refs.craftBtn, () => I18N.t('UI/Craft/Title'));
    this._bindSimpleTip(this.refs.dexBtn, () => I18N.t('UI/MobGallery/Title'));
    if (this.refs.guildBtn) this._bindSimpleTip(this.refs.guildBtn, () => I18N.t('UI/Guild/Btn'));
    if (this.refs.quitBtn) this._bindSimpleTip(this.refs.quitBtn, () => I18N.t('UI/Quit/Title'));
    // 社区按钮提示：QQ 群固定中文（用户口径：只有中文，不英化）；论坛走 i18n（en_US / zh_CN 两个语言包各一份）
    if (this.refs.qqBtn) this._bindSimpleTip(this.refs.qqBtn, () => '加入我们的QQ群！');
    if (this.refs.forumBtn) this._bindSimpleTip(this.refs.forumBtn, () => I18N.t('UI/Community/Forum'));
    this.setTopBtnsMode('menu');
    this._bindSimpleTip(this.refs.setBtn, () => I18N.t('UI/Settings/Title'));
    this._initSettings();
    // 红色矢量叉 -> 关闭对应窗口
    // 【关闭按钮只走 setWindow】：以前是一条 if-else 链，只认 bag/craft/dex/settings ——
    // 公会窗口（guild-ui.js 建的）和天赋窗口都不在链上，于是各自又绑了一遍自己的关闭逻辑，
    // 位置/行为就慢慢分叉了。现在只要元素带 data-close="<窗口名>"，
    // 并且窗口登记进了 _windowTable，就自动能关；新增窗口不需要再改这里。
    // 注意用 root.querySelectorAll 会漏掉【后建】的窗口（公会/天赋/账户都在 init 之后 append
    // 到 body），所以挂在 document 上做一次委托。
    document.addEventListener('click', (e) => {
      const b = e.target && e.target.closest ? e.target.closest('.win-close[data-close]') : null;
      if (!b) return;
      const t = b.dataset.close;
      if (!t) return;
      // 只关"当前开着"的那个：重复点不会把别的窗口顺手打开
      if (this.isWindowOpen(t)) this.setWindow(t, false);
    });
    // 兜底：窗口失焦/右键菜单时，清掉可能残留的拖拽幽灵
    window.addEventListener('blur', () => this._removeGhost());
    root.addEventListener('contextmenu', (e) => { this._removeGhost(); e.preventDefault(); });
    // ---- 焦点保护 ----
    // <button> 被点击后会保持 focus，之后按空格 / 回车时浏览器会把它当成"再次点击"，
    // 于是游戏里的空格（reach）与 UI 按钮各执行一次 —— 窗口开了又关、关了又开。
    // 两条规则同时生效：
    //   ① 指针按下 UI 元素后主动 blur（焦点不留在按钮上，不影响点击本身）；
    //   ② 万一焦点已在 UI 里（Tab 导航 / 浏览器行为），捕获阶段吞掉空格与回车，
    //      既不触发按钮的默认激活，也不让它冒泡给游戏。
    const UI_ROOT_SEL = '#ui, .window, #quickbar, #touchLayer';
    // 注：#ui 就是全部 HUD / dock / 窗口的根（以前这里写 #hud，那个 id 早就不存在了，
    // 于是「点了按钮再按空格」的焦点保护一直没生效）。
    document.addEventListener('pointerdown', (e) => {
      const t = e.target;
      const el = (t && t.closest) ? t.closest('button, .dockbtn, .set-check, .cardcell, .qslot') : null;
      if (el && el.blur) setTimeout(() => el.blur(), 0);
    }, true);
    document.addEventListener('keydown', (e) => {
      const k = e.key;
      if (k !== ' ' && k !== 'Spacebar' && k !== 'Enter') return;
      const a = document.activeElement;
      // 输入框（账户 / 管理面板 / 聊天）里的空格与回车是正常打字与提交，不能吞
      if (isTypingTarget(a)) return;
      if (!a || a === document.body || !a.closest || !a.closest(UI_ROOT_SEL)) return;
      e.preventDefault();
      e.stopPropagation();
      if (a.blur) a.blur();
    }, true);
    // ---- 点击空白处关闭窗口 ----
    // 官方口径：这些窗口都不是模态，点一下世界（游戏画布 / 页面留白）就收起来。
    // 只有真正点在「空白」上才关：游戏画布本身或页面根节点。
    // 其余一切（dock 按钮、窗口、快捷栏、HUD、聊天、小地图、调试屏、管理弹窗、死亡遮罩）一律不算 ——
    // 用白名单反向排除会漏（#hud 早就改名成 #ui 了），而「点在画布 / body 上」这件事永远只有空白处成立。
    // 不用 click 而用 pointerdown（捕获阶段）：与拖拽起手同一个时机，拖卡出门不会先关窗口。
    document.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;                       // 只认左键 / 触摸
      if (!this.isAnyWindowOpen || !this.isAnyWindowOpen()) return;
      const t = e.target;
      // 注意：#game 画布在 #ui 之外，refs 里那套 $() 是 root.querySelector，取不到它 ——
      // 所以这里直接按 id 拿（缓存一次）。
      const cv = this._gameCanvas();
      if (t !== cv && t !== document.body && t !== document.documentElement) return;
      this._closeWindowsByClick();
    }, true);
    // 任何元素发生滚动（含背包窗口内容 .win-body）-> 悬浮栏立刻渐隐，
    // 绝不能跟着内容一起滑走（scroll 不冒泡，用捕获阶段监听）
    window.addEventListener('scroll', () => { if (this._tipOn) this._hideTip(); }, true);
    // 公会面板 + 小队面板（DOM 建在 #ui 里；窗口互斥靠上面那张表）
    if (typeof GuildUI !== 'undefined' && GuildUI.init) GuildUI.init();
  },

  // 游戏画布（世界本身）：在 #ui 之外，refs 那套 $() 取不到，单独按 id 缓存。
  _gameCanvas() {
    if (!this._gameCv) this._gameCv = document.getElementById('game');
    return this._gameCv;
  },

  // 点空白处关闭所有窗口：走 setWindow(k, false)，与「玩家主动关窗口」完全同一条路
  //（会清掉 _autoClosed 记忆、收起悬浮框），不另写一套隐藏逻辑。
  _closeWindowsByClick() {
    const t = this._windowTable();
    for (const k in t) {
      const w = t[k];
      const el = w && w.el();
      if (el && !el.classList.contains('hidden')) this.setWindow(k, false);
    }
  },

  // ---------- 窗口（背包 / 合成 / 图鉴 / 设置）----------
  // 窗口表：新增一个窗口 = 这里加一行 + DOM 里加一个 .window 节点。
  // 显示/隐藏、关闭时收悬浮框、打开时刷新、isAnyWindowOpen 全部走这张表，不再各写一遍。
  _windowTable() {
    if (this._windows) return this._windows;
    this._windows = {
      bag: {
        el: () => this.refs.inv,
        // 打开时同步一次权威库存镜像，再只对当前可见卡牌播放入场动画。
        onOpen: () => {
          this.renderInventory();
          if (this._playInventoryEnter) this._playInventoryEnter();
        }
      },
      craft: {
        el: () => this.refs.craft,
        onOpen: () => { this.renderCraft(); this._craftEnter(); }
      },
      // 图鉴内容是按需渲染的：只有走 toggleDex 才会调 renderDex，
      // 别的路径（调试/脚本/以后的新调用方）setWindow('dex', true) 会得到一个空窗口。
      // 登记 onOpen 之后，任何打开方式都能正确出内容。
      dex: { el: () => this.refs.dex, onOpen: () => { const g = window.__game; if (g && this.renderDex) this.renderDex(g); } },
      settings: { el: () => this.refs.settings },
      // 公会面板：由 ui/guild-ui.js 建（青色浮层贴右上角），登记在这里就自动获得互斥/点空白关闭。
      // GuildUI 还没 init 时 el() 返回 null，setWindow 会安全地什么都不做。
      guild: {
        el: () => ((typeof GuildUI !== 'undefined' && GuildUI.refs) ? GuildUI.refs.win : null),
        onOpen: () => { if (typeof GuildUI !== 'undefined') { GuildUI._render(); GuildUI._pullInfo(); } }
      },
      // 天赋：和别的窗口同一套引擎（互斥 / 点空白关闭 / data-close 关闭 / 左侧划入）。
      // 之前它自己管开关、自己画叉叉，所以叉叉位置和入场方向都和别的不一样。
      talents: {
        el: () => ((typeof TalentsUI !== 'undefined' && TalentsUI.refs) ? TalentsUI.refs.root : null),
        onOpen: () => { if (typeof TalentsUI !== 'undefined') TalentsUI.open(); },
        onClose: () => { if (typeof TalentsUI !== 'undefined') TalentsUI.close(); }
      }
    };
    return this._windows;
  },
  // 打开任意窗口时先关掉其它窗口：全游戏同一时刻只允许一个窗口。
  // 各窗口的 toggle 只需 setWindow(name, !isWindowOpen(name))，不用自己写互斥，
  // 新窗口（如账户）登记进 _windowTable 就自动获得这个行为。
  // ---- 自动关闭 vs 玩家主动关闭 ----
  // 唯一规则：**只要不是玩家自己关的，窗口就该回来**。
  // · 代码为了拖拽/动画临时关窗口时，先 rememberAutoClose()（记住关之前开着哪一个），
  //   收尾时 restoreAutoClosed() 原样恢复；
  // · 玩家主动关闭（Z / C / Esc / 点背包按钮 / 互斥切到另一个窗口）会清掉这份记忆，
  //   —— 靠 _autoClosing 这个临时标记区分：只有"自动关闭"通道里的 setWindow(false)
  //   才不会撤销记忆，其它任何 false 都算玩家意图。
  _autoClosed: null,
  _autoClosing: false,
  rememberAutoClose() {
    const out = [];
    for (const k in this._windowTable()) if (this.isWindowOpen(k)) out.push(k);
    if (out.length) this._autoClosed = out;      // 全关着时不动记忆（别把上一份清掉）
    return this._autoClosed;
  },
  restoreAutoClosed() {
    const list = this._autoClosed;
    this._autoClosed = null;
    if (!list || !list.length) return;
    for (const k of list) {
      if (!this.isWindowOpen(k)) { this.setWindow(k, true); return; }   // 同一时刻只有一个窗口
    }
  },
  setWindow(name, v) {
    const t = this._windowTable();
    const w = t[name];
    const el = w && w.el();
    if (!el) return;
    // 任何非自动关闭的关闭动作 = 玩家意图 -> 撤销"待恢复"
    if (!v && !this._autoClosing) this._autoClosed = null;
    if (v) {
      let hid = false;
      for (const k in t) {
        if (k === name) continue;
        const o = t[k];
        const oe = o && o.el();
        if (oe && !oe.classList.contains('hidden')) {
          oe.classList.add('hidden');
          if (o.onClose) o.onClose();
          hid = true;
        }
      }
      if (hid) this._hideTip();       // 被关掉的窗口里的悬浮框不能留在屏幕上
    }
    el.classList.toggle('hidden', !v);
    // 关闭时通知窗口自己收尾（天赋要停掉低频刷新定时器、收悬浮框）。
    // 少了这一步，setWindow(false) 只是把元素藏起来，窗口内部状态还以为自己开着。
    if (!v) { this._hideTip(); if (w.onClose) w.onClose(); return; }
    if (w.onOpen) w.onOpen();
  },
  isWindowOpen(name) {
    const w = this._windowTable()[name];
    const el = w && w.el();
    return !!el && !el.classList.contains('hidden');
  },

  setBagVisible(v) { this.setWindow('bag', v); },
  isBagVisible() { return this.isWindowOpen('bag'); },
  toggleBag() { if (this.onBagToggle) this.onBagToggle(); },

  setDexVisible(v) { this.setWindow('dex', v); },
  isDexVisible() { return this.isWindowOpen('dex'); },
  toggleDex() { if (this.onDexToggle) this.onDexToggle(); },

  setCraftVisible(v) { this.setWindow('craft', v); },
  isCraftVisible() { return this.isWindowOpen('craft'); },
  toggleCraft() { if (this.onCraftToggle) this.onCraftToggle(); },

  setSettingsVisible(v) { this.setWindow('settings', v); },
  isSettingsVisible() { return this.isWindowOpen('settings'); },
  toggleSettings() { if (this.onSettingsToggle) this.onSettingsToggle(); },

  // 账户窗口由 AccountUI 在 init() 时登记进 _windowTable；静态托管（无账户体系）时不存在。
  setAccountVisible(v) { this.setWindow('account', v); },
  isAccountVisible() { return this.isWindowOpen('account'); },

  // 是否有【任意窗口】打开。所有"窗口打开时应当暂停"的逻辑都走这一个入口，
  // 新增窗口只要进 _windowTable 就自动生效。
  isAnyWindowOpen() {
    const t = this._windowTable();
    for (const k in t) if (this.isWindowOpen(k)) return true;
    return false;
  },

  // 关闭所有已登记窗口：遍历 _windowTable()，以后新增的窗口自动覆盖，不再维护一份手写名单。
  // 每个窗口都走 setWindow(k, false)，确保 onClose（停定时器/收悬浮框/内部状态）一并执行。
  closeAllWindows() {
    // 场景切换/主动关闭：撤销"拖拽临时关闭后恢复"的记忆，避免新场景里又把旧窗口弹回来。
    if (!this._autoClosing) this._autoClosed = null;
    const t = this._windowTable();
    for (const k in t) {
      if (this.isWindowOpen(k)) this.setWindow(k, false);
    }
  },

  // 窗口视口尺寸或 UI 缩放变化后的统一收尾（由 Game._resize 在写完 --ui-k 后调用）：
  // 缩放变了但布局尺寸（clientWidth）不变，ResizeObserver 不会触发，必须主动更新各画布后备缓冲。
  onViewportResize() {
    this._rowsVer++;                          // 卡槽矩形缓存失效
    if (typeof this._hideTip === 'function') this._hideTip();
    if (typeof this._resizeOverlay === 'function') this._resizeOverlay();
    if (typeof CardRenderer !== 'undefined' && CardRenderer.repaintAll) CardRenderer.repaintAll();
    if (typeof this._craftFxResize === 'function') this._craftFxResize();
    if (typeof this.sizePlayerHudForDpr === 'function') this.sizePlayerHudForDpr();
    if (typeof this._connectBgResize === 'function') this._connectBgResize();
    this._mmFullPxV = 0;                      // 小地图位图倍率随 uiZoom 变，清掉全图位图缓存
  },

  // 【Canvas 上下文丢失恢复】（见 util.js 的 CanvasGuard）：
  // GPU 重置后所有 2D 画布被清空 —— 可见 UI 画布重建后备缓冲并重画，
  // 各类离屏缓存（SpriteStore / CardRenderer / 地图 / 掉落卡面）由各自注册的回调清空。
  onCanvasRecover() {
    try { if (typeof this._resizeOverlay === 'function') this._resizeOverlay(); } catch (e) { /* ignore */ }
    try { if (typeof this.sizePlayerHudForDpr === 'function') this.sizePlayerHudForDpr(); } catch (e) { /* ignore */ }
    try { if (typeof this._craftFxResize === 'function') this._craftFxResize(); } catch (e) { /* ignore */ }
    try { if (typeof this._connectBgResize === 'function') this._connectBgResize(); } catch (e) { /* ignore */ }
    this._dc = {};                             // 悬浮框里的掉落卡面缓存
    this._mmFullPxV = 0;
    try { if (typeof CardRenderer !== 'undefined' && CardRenderer.repaintAll) CardRenderer.repaintAll(); } catch (e) { /* ignore */ }
    try {
      if (typeof DexUI !== 'undefined' && this.isWindowOpen && this.isWindowOpen('dex') && this.refs && this.refs.dexBody) {
        this.renderDex(window.__game);
      }
    } catch (e) { /* ignore */ }
    try { if (typeof TalentsUI !== 'undefined' && TalentsUI.onCanvasRecover) TalentsUI.onCanvasRecover(); } catch (e) { /* ignore */ }
  },

  // 分栏切换 + 设置项（写 Cookie；除语言外都当场生效）
  _initSettings() {
    const r = this.refs;
    // 分栏：Game / Controls / Graphics / Credits
    this.root.querySelectorAll('.set-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        const name = tab.dataset.tab;
        this.root.querySelectorAll('.set-tab').forEach((t) => t.classList.toggle('on', t === tab));
        this.root.querySelectorAll('.set-panel').forEach((p) => {
          p.classList.toggle('hidden', p.dataset.panel !== name);
        });
      });
    });
    if (!r.setLang) return;
    // 初始值 = 当前设置
    const cur = (typeof Settings !== 'undefined')
      ? Settings.all()
      : { lang: 'en_US', debug: false, keyboardMove: false, touchMode: false, showMobHpBar: true, showFeedback: true };
    r.setLang.value = cur.lang || 'en_US';
    r.setLang.addEventListener('change', () => this._setSetting('lang', r.setLang.value));
    // 勾选框：与聊天面板同款（黑描边外框 + 内部填充块）
    this._bindCheck(r.setDebug, !!cur.debug, (v) => this._setSetting('debug', v));
    // 触控模式：开启后键盘鼠标完全退出（摇杆 + A/B 独立一套），
    // 同时"键盘移动"这一行自动禁用且归 false —— 两者互斥，不能同时开。
    this._bindCheck(r.setTouch, !!cur.touchMode, (v) => this._setSetting('touchMode', v));
    this._bindCheck(r.setKeyboard, !!cur.keyboardMove, (v) => this._setSetting('keyboardMove', v));
    if (r.rowKeyboard) {
      const lock = !!cur.touchMode;
      r.rowKeyboard.style.opacity = lock ? '0.45' : '';
      r.rowKeyboard.style.pointerEvents = lock ? 'none' : '';
    }
    // 图像开关：默认开启；老存档缺键时 !== false 同样视为开，切换立即由绘制层读取
    this._bindCheck(r.setShowHpBar, cur.showMobHpBar !== false, (v) => this._setSetting('showMobHpBar', v));
    // 自动组队：设置一变就上行给服务端（真正的判定在服务端，客户端只报意愿）
    this._bindCheck(r.setAutoSquad, !!cur.autoJoinSquads, (v) => {
      this._setSetting('autoJoinSquads', v);
      if (window.__game && window.__game.sendSquadAuto) window.__game.sendSquadAuto(v);
    });
    // 接收小队邀请：同样只上行意愿，拒绝的逻辑在服务端（邀请时直接回 CannotJoin）
    this._bindCheck(r.setRecvSquadInv, cur.receiveSquadInvites !== false, (v) => {
      this._setSetting('receiveSquadInvites', v);
      if (window.__game && window.__game.sendSquadInv) window.__game.sendSquadInv(v);
    });
    this._bindCheck(r.setShowFeedback, cur.showFeedback !== false, (v) => this._setSetting('showFeedback', v));
  },

  // 单个设置项变更：写 Cookie + 立刻通知 Game 应用（不再需要重启）
  _setSetting(key, value) {
    if (typeof Settings !== 'undefined') Settings.set(key, value);
    if (this.onSettingChange) this.onSettingChange(key, value);
  },

  // 账户鉴权完成后调用：调试模式只对管理员可见（普通玩家连这一行都看不到），
  // 并把当前生效值同步到勾选框（管理员默认开启，但玩家自己关掉过就保持关）。
  applyAccountPermissions(isAdmin) {
    const el = this.refs && this.refs.setDebug;
    const row = el && el.closest ? el.closest('.set-row') : null;
    if (row) row.classList.toggle('hidden', !isAdmin);
    if (el) el.classList.toggle('on', isAdmin && !!window.__debug);
  },

  // 通用勾选框：点击切换 + 复用聊天面板的 cbx-check / cbx-uncheck 动画
  //   el = <span class="set-check"><i class="set-box"><b class="set-fill"></b></i></span>
  _bindCheck(el, initial, onChange) {
    if (!el) return null;
    const fill = el.querySelector('.set-fill');
    const apply = (v, anim) => {
      el.classList.toggle('on', v);
      if (!anim || !fill) return;
      fill.classList.remove('cbx-checking', 'cbx-unchecking');
      void fill.offsetWidth;               // 强制重排：保证同一动画能重复播放
      fill.classList.add(v ? 'cbx-checking' : 'cbx-unchecking');
      setTimeout(() => fill.classList.remove('cbx-checking', 'cbx-unchecking'), 400);
    };
    const toggle = () => { const v = !el.classList.contains('on'); apply(v, true); onChange(v); };
    apply(initial, false);
    el.addEventListener('click', (e) => { e.preventDefault(); toggle(); });
    // 整行也能点（但下拉框/输入框/勾选框自身的点击不重复触发）
    const row = el.closest ? el.closest('.set-row') : null;
    if (row && row !== el) {
      row.addEventListener('click', (e) => {
        if (el.contains(e.target)) return;
        if (e.target.closest && e.target.closest('select, input, textarea')) return;
        toggle();
      });
    }
    return el;
  },

  // ---------------- 死亡界面 ----------------
  // 半透明灰色蒙版渐显 + 面板从屏幕下方滑入渐显（退出反向），符合全 UI 平滑过渡要求。
  // 结构：死亡标题（i18N UI/Death/Title）换行 死因（文案键，本地化由本层做）
  //       + 绿色 Continue 按钮（UI/Death/Continue）→ onRespawn 回调重生。
  // ---------------- 全屏径向晕影（死亡 / 濒死共用） ----------------
  // 按【到屏幕中心的归一化椭圆距离】逐像素写 alpha：中心淡、四周深、各向同性（不是方框）。
  // 纯色像素 rgb(8,8,8) + 变化的 alpha；不用任何 gradient API，也不依赖 box-shadow。
  // 画布按视口一半分辨率绘制（暗角很柔，半分辨率放大后完全看不出），窗口 resize 时重画。
  _paintVignette(cv, baseA, edgeA) {
    const w = Math.max(2, Math.round((window.innerWidth || 800) / 2));
    const h = Math.max(2, Math.round((window.innerHeight || 600) / 2));
    if (cv.width !== w) cv.width = w;
    if (cv.height !== h) cv.height = h;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    const img = ctx.createImageData(w, h);
    const d = img.data;
    const rx = w / 2, ry = h / 2, iw = 1 / rx, ih = 1 / ry;
    let p = 0;
    for (let y = 0; y < h; y++) {
      const dy = (y + 0.5 - ry) * ih, dy2 = dy * dy;
      for (let x = 0; x < w; x++) {
        const dx = (x + 0.5 - rx) * iw;
        const dist = Math.sqrt(dx * dx + dy2);       // 0=中心 1=边中 √2=角
        let t = (dist - 0.30) / 0.90;                // 中心 30% 保持均匀淡底，之后平滑加深
        if (t < 0) t = 0; else if (t > 1) t = 1;
        t = t * t * (3 - 2 * t);
        d[p] = 8; d[p + 1] = 8; d[p + 2] = 8;
        d[p + 3] = Math.round((baseA + (edgeA - baseA) * t) * 255);
        p += 4;
      }
    }
    ctx.putImageData(img, 0, 0);
  },
  _newVignette(className, baseA, edgeA) {
    if (!this._vigResizeBound) {
      this._vigResizeBound = true;
      window.addEventListener('resize', () => {
        const list = this._vignettes;
        if (!list) return;
        for (let i = list.length - 1; i >= 0; i--) {
          const it = list[i];
          if (!it.cv.isConnected) { list.splice(i, 1); continue; }
          this._paintVignette(it.cv, it.baseA, it.edgeA);
        }
      });
    }
    const list = this._vignettes || (this._vignettes = []);
    for (let i = list.length - 1; i >= 0; i--) if (!list[i].cv.isConnected) list.splice(i, 1);
    const cv = document.createElement('canvas');
    cv.className = className;
    this._paintVignette(cv, baseA, edgeA);
    list.push({ cv, baseA, edgeA });
    return cv;
  },

  showDeathScreen(cause) {
    if (this._deathEl) return;
    const t = (typeof I18N !== 'undefined') ? I18N.t : (k, fb) => fb;
    // ① 晕影层：全屏径向暗角 canvas（UI._newVignette），置于所有 UI 之下、不挡交互（.death-vignette）
    const vig = this._newVignette('death-vignette', 0.18, 0.94);
    document.body.appendChild(vig);
    // ② 死亡面板：标题 + 死因 + Continue；容器不挡交互，仅按钮可点
    const wrap = document.createElement('div');
    wrap.className = 'death-overlay';
    const panel = document.createElement('div');
    panel.className = 'death-panel';
    const title = document.createElement('div');
    title.className = 'death-title';
    title.textContent = t('UI/Death/Title', 'You were destroyed by:');
    const reason = document.createElement('div');
    reason.className = 'death-cause';
    // cause 是【文案键】（服务端下发，见 sim/player.js 的 deathCauseOf）。
    // I18N.t 的第二个参数是兜底：不是已知键的普通字符串（旧存档 / 自定义死因）原样显示。
    reason.textContent = cause ? t(cause, cause) : t('UI/Death/NoSource', 'A mysterious entity');
    const btn = document.createElement('button');
    btn.className = 'death-continue';
    btn.textContent = t('UI/Death/Continue', 'Continue');
    panel.appendChild(title);
    panel.appendChild(reason);
    panel.appendChild(btn);
    wrap.appendChild(panel);
    document.body.appendChild(wrap);
    this._deathEl = wrap;
    this._deathVig = vig;
    // 双 rAF 后再加 .on：确保初始样式先完成一帧渲染，transition 才会播放
    requestAnimationFrame(() => requestAnimationFrame(() => { vig.classList.add('on'); wrap.classList.add('on'); }));
    btn.addEventListener('click', () => {
      this.hideDeathScreen();
      if (this.onRespawn) this.onRespawn();
    });
  },
  hideDeathScreen() {
    const wrap = this._deathEl;
    const vig = this._deathVig;
    this._deathEl = null;
    this._deathVig = null;
    // 淡出这 0.3~0.4s 里面板还在屏幕上：必须【当场】断掉交互，
    // 否则回到准备页的瞬间还能点到 Continue（那会去 respawn 一个已关掉的会话）。
    if (wrap) {
      wrap.classList.remove('on');
      wrap.style.pointerEvents = 'none';
      const btn = wrap.querySelector('.death-continue');
      if (btn) { btn.disabled = true; btn.style.pointerEvents = 'none'; }
      setTimeout(() => wrap.remove(), 400);
    }
    if (vig) { vig.classList.remove('on'); setTimeout(() => vig.remove(), 450); }
  },

  // 退出按钮（左上角红叉）的显隐：只有【真正进入游戏后】才出现。
  // 由 Game.joinServer() 打开、Game.returnToStartScreen() 关闭（两处各一句）。
  // 左上角按钮的【两套阵容】：
  //   准备页（还没进游戏） = 设置 + 账户
  //   游戏内               = 设置 + 公会 + 图鉴
  // 退出按钮跟着"进没进游戏"走，所以这里用同一个入口一起切（setQuitVisible 是
  // 入服/退出时唯一会被调到的地方）。切换用 CSS 过渡 + 逐颗延迟，见 #topBtns .dockbtn。
  setQuitVisible(v) {
    const b = this.refs && this.refs.quitBtn;
    if (b) b.classList.toggle('on', !!v);
    this.setTopBtnsMode(v ? 'game' : 'menu');
  },

  setTopBtnsMode(mode) {
    const row = this.refs && this.refs.topBtns;
    if (!row || this._topMode === mode) return;
    this._topMode = mode;
    row.classList.toggle('mode-menu', mode !== 'game');
    row.classList.toggle('mode-game', mode === 'game');
  },

  // 加载完成后的退场序列（蒙版【先不撤】）：
  //   ① 蜘蛛动画 + Loading 文案整体渐隐；
  //   ② 播放一次映界 studio logo（适当缩放，内部关键帧随插入自动播一次）；
  //   ③ 停留 0.6s（原 2s，开屏太长）；
  //   ④ 最后才撤蒙版（蒙版自身渐隐，露出已经跑起来的游戏画面）。
  async hideLoading() {
    if (this._loadingHiding) return;
    this._loadingHiding = true;
    this.hideLoadingWarn();
    const el = this.refs.loading;
    if (!el) return;
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const logo = this.refs.studioLogo;
    // 从微软授权页跳回来（?ms=...）时整页会重新加载：这一次【直接进准备页】，
    // 不再重播 5s Loading + logo 动画 —— 用户刚点过按钮，让他等半分钟不合理。
    const fast = /[?&]ms=/.test(String((typeof location !== 'undefined' && location.search) || ''));
    if (fast) {
      el.classList.add('gone');
      setTimeout(() => { el.style.display = 'none'; }, 20);
      this._stopLoadAnim();
      this._loadingHiding = true;
      return;
    }
    const html = await this._studioLogoSvg();
    el.classList.add('fade-out');           // 现有内容先渐隐
    await wait(450);
    if (logo && html) {
      logo.innerHTML = this._studioLogoSpeed(html);   // 时长按倍速缩短（见 _studioLogoSpeed）
      logo.classList.remove('hidden');
      void logo.offsetWidth;                // 强制重排：opacity 过渡与内部动画都要从头播
      logo.classList.add('on');
      await this._studioLogoPlayed(logo);   // 等最后一笔（太阳升起）画完
      await wait(600);                      // 停留 0.6s（原 2s，开屏太长）
      logo.classList.remove('on');
    }
    el.classList.add('gone');               // 撤蒙版 = 整块渐隐后移出布局
    await wait(450);
    el.style.display = 'none';
    this._stopLoadAnim();                   // 终止后台 60fps 的加载动画 Worker（见 _stopLoadAnim）
  },

  // ---------------- 断线悬浮框 ----------------
  // 与服务端脱节时显示在屏幕【上半部分中央】（不是贴顶边缘）；重连成功立刻消失。
  // 文案固定英文（用户口径："Connection Lost, Reconnecting..."）。
  setNetLost(on) {
    let el = this._netLostEl;
    if (!el) {
      el = document.createElement('div');
      el.id = 'netLost';
      el.textContent = 'Connection Lost, Reconnecting...';
      el.classList.add('hidden');
      document.body.appendChild(el);
      this._netLostEl = el;
    }
    el.classList.toggle('hidden', !on);
  },

  // ---------------- 左上角玩家状态框 ----------------
  // 三层画布（自下而上）：粒子 < 血条/等级条 < 头像。
  // · 血条 = 游戏内通用血条的同一套画法：黑框 #2b2b33 + 灰色残影(ghostHp) +
  //   纯色主条(hpBarColor(dispHp))，长度按阻尼平滑变化，绝无渐变。
  // · 血条的横向轴线 = 头像的轴线（同一条水平中心线），左端被头像压住一点。
  // · 等级条在黑框里，位于血条正下方、更短（从头像右缘开始，不被覆盖）。
  // · 头像用主人物同一份 drawFace（状态实时跟随）。
  // 尺寸（CSS px，整体 0.6×）：面板 184×55 / 头像 46 / 血条 156×23 / 等级条 116×9.5。
  // 血条黑框从 hpX 起（被头像压住一段），但【填充】只从 hpFillX（头像右缘）开始 —— 滑动部分不被遮挡。
  // 等级条左缘比血条填充起点再收回 4px（lvX 56），右缘与血条右缘对齐（W）。
  // fx 画布比面板高（上下各留出空间），粒子才不会一出条就飞出裁剪区。
  // cvPad：条画布四周多留的像素 —— 条的右缘正好落在 W 上，外描边有一半在画布外会被裁掉，
  //        表现就是"右端圆角被切平"。多留 2px 就够（描边最粗 1.5）。
  _PH: { W: 184, H: 55, face: 46, hpX: 28, hpH: 23, hpFillX: 52,
         lvX: 56, lvW: 116, lvH: 9.5, gap: 3, cvPad: 2,
         fxTop: -30, fxH: 120 },

  // HUD 后备缓冲按【当前】dpr 重建。
  // 显示尺寸是常量（CSS 定死），所以这里只重设 width/height 与 2d 变换，并作废绘制签名
  // 让下一帧按新倍率重画。dpr 变化 = 浏览器缩放 / 换到另一块缩放比不同的显示器，
  // 只在 mountPlayerHud 里读一次会让头像与血条永久糊掉。
  sizePlayerHudForDpr() {
    const face = this._phFace, bars = this._phBars, fx = this._phFx;
    if (!face || !bars || !fx) return;
    const dpr = canvasPix(3);
    this._phDpr = dpr;
    const P0 = this._PH;
    // 尺寸直接取常量（不能用 cv.style.width：宽高来自 CSS，inline style 是空的）。
    // 条画布四周多留 cvPad：条的右缘正好落在 W 上，外描边有一半会画出画布外被裁掉
    // （表现就是"右端圆角被切平"）。多留 2px 后描边完整，圆角是圆的。
    const PAD = P0.cvPad || 0;
    const sizes = [[face, P0.face, P0.face, 0],
      [bars, P0.W + PAD * 2, P0.H + PAD * 2, PAD],
      [fx, P0.W, P0.fxH, 0]];
    for (const [cv, w, h, pad] of sizes) {
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
      const c = cv.getContext('2d');
      if (c) c.setTransform(dpr, 0, 0, dpr, pad * dpr, pad * dpr);
    }
    this._phBarsCtx = bars.getContext('2d');
    this._phFxCtx = fx.getContext('2d');
    this._phBarsSig = '';    // 签名作废 -> 下一帧按新 dpr 重画血条/等级
    this._phFaceSig = '';    // 同上：头像
  },

  mountPlayerHud() {
    if (this._phEl) return this._phEl;
    const el = document.createElement('div');
    el.id = 'playerHud';
    el.innerHTML =
      '<canvas id="phFx"></canvas>' +
      '<canvas id="phBars"></canvas>' +
      '<canvas id="phFace"></canvas>';
    // 挂在 #ui 内（与 topBtns / squad / chat 同一棵 zoom 树）：位置随 --ui-k 一起缩放，
    // 不会再出现"按钮缩放了、左上状态框没跟着走"的相对错位。
    (this.root || document.body).appendChild(el);
    this._phEl = el;
    this._phFace = el.querySelector('#phFace');
    this._phBars = el.querySelector('#phBars');
    this._phFx = el.querySelector('#phFx');
    if (typeof CanvasGuard !== 'undefined') {
      CanvasGuard.watch(this._phFace); CanvasGuard.watch(this._phBars); CanvasGuard.watch(this._phFx);
    }
    this.sizePlayerHudForDpr();
    this._phParticles = [];
    this._phHoverLevel = false;
    // 悬停等级条 -> 文字切换成"本级已有/本级需要"。
    // 容器本身 pointer-events:none（不挡游戏点击），所以监听挂在 document 上按矩形判定。
    if (!this._phHoverBound) {
      this._phHoverBound = true;
      document.addEventListener('mousemove', (e) => {
        const el2 = this._phEl;
        if (!el2) return;
        const r = el2.getBoundingClientRect();
        const P = this._PH;
        const lvY = (P.face - P.hpH) / 2 + P.hpH + P.gap;
        const x = e.clientX - r.left, y = e.clientY - r.top;
        const on = x >= P.lvX && x <= P.lvX + P.lvW && y >= lvY - 2 && y <= lvY + P.lvH + 2;
        if (on !== this._phHoverLevel) { this._phHoverLevel = on; this._phBarsSig = ''; }
      }, { passive: true });
    }
    return el;
  },

  // 头像 = 主角脸的放大版：直接调 Player.drawFace（世界里的本体走的是同一个方法）
  _drawHudFace(p) {
    const cv = this._phFace;
    if (!cv || !p || typeof p.drawFace !== 'function') return;
    // 死亡时头像要跟着尸体一起转：同一个 corpseT/deathRot，同一条 0.35s easeOutCubic 曲线
    // （见 Player._drawDeadBody），所以这两处签名必须包含它们，否则画面停在第一帧。
    // 装备的饰品也要进签名：换上/卸下饰品时头像必须跟着重画，否则一直停在旧样子。
    const accSig = (p.accessories || [])
      .map((a) => (a && a.card && a.card.type) ? a.card.type.slug : '').join(',');
    const sig = [p.mode, (p.modeT || 0).toFixed(2), (p.poisonFx || 0).toFixed(2),
      (p.facing || 0).toFixed(2), p.dead ? 1 : 0,
      p.dead ? (p.corpseT || 0).toFixed(2) : 0, p.dead ? (p.deathRot || 0).toFixed(3) : 0,
      accSig].join('|');
    // 饰品素材没就绪时不能缓存签名：否则这一帧画了个空白头像，之后再也不重画。
    const artReady = (typeof p._accessoryArtReady === 'function') ? p._accessoryArtReady() : true;
    if (this._phFaceSig === sig && artReady) return;
    this._phFaceSig = artReady ? sig : '';
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    const P = this._PH;
    ctx.clearRect(0, 0, P.face, P.face);
    const cx = P.face / 2, cy = P.face / 2;
    ctx.save();
    if (p.dead) {
      const rk = Math.min(1, (p.corpseT || 0) / 0.35);
      ctx.translate(cx, cy);
      ctx.rotate((p.deathRot || 0) * (1 - Math.pow(1 - rk, 3)));
      ctx.translate(-cx, -cy);
    }
    const R = P.face * 0.46;
    p.drawFace(ctx, cx, cy, R);
    // 饰品与世界用【同一份】绘制：传入头像自己的圆心，于是"戴了什么头像上就有什么"。
    // hud:true 让"头顶大装饰"（触角）自动跳过 —— 46px 的框装不下它。
    // 死亡时不画（尸体不该顶着挂件）。
    if (!p.dead && typeof p._drawAccessories === 'function') p._drawAccessories(ctx, R, cx, cy, { hud: true });
    ctx.restore();
  },

  // 血条 + 等级条（一条水平中心线与头像同轴）
  _drawHudBars(p) {
    const ctx = this._phBarsCtx;
    if (!ctx) return;
    const P = this._PH;
    const maxHp = p.maxHp > 0 ? p.maxHp : 1;
    const hpR = Math.max(0, Math.min(1, (p.dispHp == null ? p.hp : p.dispHp) / maxHp));
    const ghR = Math.max(0, Math.min(1, (p.ghostHp == null ? p.hp : p.ghostHp) / maxHp));
    const shR = Math.max(0, Math.min(1, (p.shield || 0) / maxHp));
    const need = p.xpNext > 0 ? p.xpNext : 0;
    const xpTarget = need > 0 ? Math.max(0, Math.min(1, (p.xp || 0) / need)) : 1;
    // 经验条长度【平滑变化】：用阻尼追随目标值（dispHp 那套口径）。
    // 由 updatePlayerHud 每帧推进，这里只读当前显示值。
    const xpR = (this._phXpDisp == null) ? xpTarget : this._phXpDisp;
    const lv = p.level || 1;
    const name = p.name || 'Guest';
    const hover = !!this._phHoverLevel;
    // 签名：只在视觉真的变化时重画
    // 无敌视觉（Second Chance 等）：血条插值到金色；invulnA 是平滑量，纳入签名才会逐帧重画
    const invA = Math.max(0, Math.min(1, p.invulnA || 0));
    const sig = [hpR.toFixed(3), ghR.toFixed(3), shR.toFixed(3), xpR.toFixed(3), invA.toFixed(2), lv, name, hover].join('|');
    if (this._phBarsSig === sig) return;
    this._phBarsSig = sig;

    const hpY = (P.face - P.hpH) / 2;                       // 与头像同一条水平轴线
    const hpW = P.W - P.hpX;
    const lvY = hpY + P.hpH + P.gap;
    const lvW = P.lvW;
    // 清整块画布（含 cvPad 留白）：用单位变换，否则只清到逻辑区域、留白里会残留上一帧
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.restore();

    // 血条：黑框被头像压住左端，填充从头像右缘开始（滑动部分不被遮挡），再内缩一点
    drawHpBar(ctx, {
      x: P.hpX, y: hpY, w: hpW, h: P.hpH,
      ratio: hpR, ghost: ghR, invulnA: invA, pad: 2.5, fillX: P.hpFillX, stroke: 1.5, radius: P.hpH / 2
    });
    // 护盾条（Amulet）：白色、独立、更窄，覆盖在血条填充区之上 —— 上下露出后方真实血量
    if (shR > 0) {
      const sPad = 2.5, fhS = P.hpH - sPad * 2;
      const sH = Math.max(4, fhS * 0.78);          // 加粗（原 0.56）
      const sY = hpY + (P.hpH - sH) / 2;
      const sX = P.hpFillX;
      const sW = Math.max(0, P.W - sPad - sX);
      if (sW > 0) {
        ctx.save();
        roundRectPath(ctx, sX, sY, Math.max(sH, sW * shR), sH, sH / 2);
        ctx.fillStyle = '#ffffff'; ctx.fill();     // 纯白、无黑描边
        ctx.restore();
      }
    }
    // 名字（压在血条上）：Ubuntu 800 + 纯黑描边（与生物名牌/卡面同款漫画字）
    ctx.save();
    ctx.font = '800 14.4px Ubuntu, "Noto Sans SC", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round'; ctx.miterLimit = 2;
    ctx.lineWidth = 2.8;
    ctx.strokeStyle = '#000';
    const nameCx = (P.hpFillX + P.W) / 2;                   // 可见段居中
    ctx.strokeText(name, nameCx, hpY + P.hpH / 2 + 0.5, P.W - P.hpFillX - 10);
    ctx.fillStyle = '#fff';
    ctx.fillText(name, nameCx, hpY + P.hpH / 2 + 0.5, P.W - P.hpFillX - 10);
    ctx.restore();

    // 等级条：同一套画法（固定黄色填充，同样内缩），更矮更短，左缘对齐血条可见段
    drawHpBar(ctx, {
      x: P.lvX, y: lvY, w: lvW, h: P.lvH,
      ratio: xpR, ghost: xpR, fill: '#cbd42c',
      pad: 1.2, stroke: 1, radius: P.lvH / 2
    });
    ctx.save();
    ctx.font = '800 7px Ubuntu, "Noto Sans SC", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round'; ctx.miterLimit = 2;
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = '#000';
    const txt = hover
      ? I18N.tf('UI/LevelBar/XP', { 0: this._phXpText(p), 1: this._phNum(need) })
      : I18N.tf('UI/LevelBar/Level', { 0: lv });
    ctx.strokeText(txt, P.lvX + lvW / 2, lvY + P.lvH / 2 + 0.5, lvW - 6);
    ctx.fillStyle = '#fff';
    ctx.fillText(txt, P.lvX + lvW / 2, lvY + P.lvH / 2 + 0.5, lvW - 6);
    ctx.restore();
  },

  // 经验数字：小于 1 万用一位小数（115.0），大了用 k/M 缩写，避免撑爆等级条
  _phNum(n) {
    if (typeof fmtNum === 'function') return fmtNum(n);
    return String(Math.round(n));
  },
  _phXpText(p) {
    const xp = p.xp || 0;
    const need = p.xpNext || 0;
    if (need >= 10000) return this._phNum(xp);
    return xp.toFixed(1);
  },

  // 升级：从等级条迸发黄色方块粒子（粒子层在最底下）。
  // 坐标在 fx 画布内：fx 画布比面板高（上下各留 fxTop 的余量），粒子才有空间飞出条外。
  burstXpParticles(count) {
    const el = this._phEl || this.mountPlayerHud();
    if (!el || !this._phFxCtx) return;
    const P = this._PH;
    const yOff = -P.fxTop;                                   // 面板坐标 -> fx 画布坐标
    const barCx = P.lvX + P.lvW / 2;
    const lvTop = (P.face - P.hpH) / 2 + P.hpH + P.gap;      // 等级条顶边（面板坐标）
    const spawnY = lvTop - 1 + yOff;                         // 从条的上边缘冒出来，先看到再被条挡住
    const halfW = P.lvW * 0.5;
    const n = Math.max(12, Math.min(90, count || 60));
    const arr = this._phParticles || (this._phParticles = []);
    for (let i = 0; i < n; i++) {
      // 以"向上炸开"为主，左右略散
      const a = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 1.15;
      const sp = 70 + Math.random() * 130;
      arr.push({
        x: barCx + (Math.random() - 0.5) * halfW * 1.8,
        y: spawnY + (Math.random() - 0.5) * 3,
        vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
        life: 0.75 + Math.random() * 0.65, age: 0,
        s: 3 + Math.random() * 3.5, rot: Math.random() * 6.28, vr: (Math.random() - 0.5) * 10
      });
    }
    if (arr.length > 260) arr.splice(0, arr.length - 260);
    this._phFxDirty = true;
  },

  _tickHudParticles(dt) {
    const arr = this._phParticles;
    const ctx = this._phFxCtx;
    if (!ctx) return;
    const P = this._PH;
    ctx.clearRect(0, 0, P.W, P.fxH);
    if (!arr || !arr.length) { this._phFxDirty = false; return; }
    for (let i = arr.length - 1; i >= 0; i--) {
      const q = arr[i];
      q.age += dt;
      if (q.age >= q.life) { arr.splice(i, 1); continue; }
      q.vy += 190 * dt;                 // 重力（比真实轻，保证在画布内走完弧线）
      q.vx *= 0.99; q.vy *= 0.99;
      q.x += q.vx * dt; q.y += q.vy * dt;
      q.rot += q.vr * dt;
      const k = 1 - q.age / q.life;
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, k * 1.35));
      ctx.translate(q.x, q.y);
      ctx.rotate(q.rot);
      ctx.fillStyle = (k > 0.5) ? '#ffe95a' : '#cbd42c';   // 纯色方块，无渐变
      ctx.fillRect(-q.s / 2, -q.s / 2, q.s, q.s);
      ctx.restore();
    }
    if (!arr.length) ctx.clearRect(0, 0, P.W, P.fxH);      // 最后一帧必须清掉，否则残留
  },

  // ---------------- 濒死晕影 ----------------
  // 血量 ≤ LOW_HP_RATIO(30%) 时，屏幕四周的暗角【逐渐出现】并随血量平滑加深；
  // 高于 30% 完全消失；死亡时到达 LOW_HP_VIG_MAX_OPACITY（与死亡晕影接力）。
  // 实现：UI._newVignette 的径向暗角画布（按椭圆距离算 alpha，均匀对称，不再是方框）。
  // 强度与 k 成正比、没有最低底座 —— 暗角永远从全透明开始长出来，不会突然出现。
  _lowHpEl: null,
  _lowHpK: 0,
  mountLowHpVignette() {
    if (this._lowHpEl) return this._lowHpEl;
    // 与死亡晕影同一套径向暗角画布（中心 0.08 -> 边缘 0.82；整体强度再由 opacity 缩放）
    const el = this._newVignette('lowhp-vignette', 0.08, 0.82);
    document.body.appendChild(el);
    this._lowHpEl = el;
    return el;
  },
  updateLowHpVignette(p, dt) {
    const el = this._lowHpEl || this.mountLowHpVignette();
    if (!el || !p) return;
    const maxHp = p.maxHp > 0 ? p.maxHp : 1;
    const ratio = Math.max(0, Math.min(1, p.hp / maxHp));
    // 目标强度：0 = 不显示；死亡直接拉满，与死亡晕影接力
    const target = p.dead ? 1
      : (ratio >= LOW_HP_RATIO ? 0 : (1 - ratio / LOW_HP_RATIO));
    // 阻尼：出现【快】（血量一掉立刻压上来），超过 30% 时【慢慢】消退 —— 两个方向不对称
    const rate = (target > (this._lowHpK || 0)) ? 5.5 : 3.2;
    const k = damp(this._lowHpK || 0, target, rate, Math.min(0.05, dt || 0.016));
    this._lowHpK = k;
    // 只改 opacity：暗角像素的 alpha 分布是画布内容，不动。
    // 强度必须【严格正比于 k】，不能加最低底座：一旦有底座，刚跌破 LOW_HP_RATIO 的
    // 那一帧就会从 0 跳到"底座"，看上去就是暗角突然出现而不是渐渐浮现。
    const op = (k < 0.004) ? 0 : Math.min(1, LOW_HP_VIG_MAX_OPACITY * k);
    el.style.opacity = op.toFixed(3);
  },

  // 每帧刷新（只在数值变化时重画）
  updatePlayerHud(p) {
    const el = this._phEl || this.mountPlayerHud();
    if (!el || !p) return;
    const now = performance.now();
    const dt = this._phLastT ? Math.min(0.05, (now - this._phLastT) / 1000) : 0.016;
    this._phLastT = now;
    // 经验条平滑：先推进阻尼再画（掉级/升级时也是连续收放，不会瞬跳）
    const need = p.xpNext > 0 ? p.xpNext : 0;
    const xpTarget = need > 0 ? Math.max(0, Math.min(1, (p.xp || 0) / need)) : 1;
    this._phXpDisp = (this._phXpDisp == null)
      ? xpTarget
      : damp(this._phXpDisp, xpTarget, 14, dt);
    this._drawHudFace(p);
    this._drawHudBars(p);
    this.updateLowHpVignette(p, dt);
    // 粒子用真实 dt 推进（粒子很少，代价可忽略）；最后一帧也要跑一次把画布清干净
    if ((this._phParticles && this._phParticles.length) || this._phFxDirty) {
      this._tickHudParticles(dt);
    }
    // 死亡不改变这块 UI 的观感：血条该空就空（由 Player._tickHpBar 把 dispHp/ghostHp 抽干），
    // 不再整块灰掉 —— 灰掉会让人以为血条里还留着一条灰血。
  },

  // ---------------- 准备页（Loading 之后、入服之前） ----------------
  // 背景 = 与真实游戏默认视野同尺寸(288px)的瓦片，边飘花瓣边缓慢平移（长周期 S 型）；
  // 标题 Flocn.cn 在上，下面一行是「Connecting」/「玩家名 + Ready」。
  // 只有点击 Ready 才真正入服，服务端也到那一刻才创建玩家实体。
  // 预挂载准备页（只建 DOM，不连接）：在 Loading 蒙版开始淡出【之前】调用。
  // 蒙版渐隐的 450ms 里画布已经可见，准备页必须已经在下面，
  // 否则会先露出游戏画面再出现 Connecting。z-index 低于 #loading（见 css/style.css），
  // 所以它不会盖住 Loading 与 studio logo。
  mountConnect() {
    if (this._connectEl && this._connectEl.parentNode) return this._connectEl;
    const el = document.createElement('div');
    el.id = 'connect';
    el.innerHTML = `
      <canvas id="connectPetals"></canvas>
      <div id="connectInner">
        <div id="connectTitle">Flocn.cn</div>
        <div id="connectStage">
          <div id="connectText">${I18N.t('UI/Connect/Connecting')}</div>
          <div id="connectReady" class="hidden">
            <button id="connectBtn" class="connect-btn guest"><i></i><span>${I18N.t('UI/Connect/Guest')}</span></button>
            <button id="connectGh" class="connect-btn gh hidden"><img src="assets/custom/ui/gh-logo.svg?v=${ASSET_VER}" alt=""><span>${I18N.t('UI/Connect/Gh')}</span></button>
            <button id="connectMs" class="connect-btn ms hidden"><img src="assets/custom/ui/ms-logo.svg?v=${ASSET_VER}" alt=""><span>${I18N.t('UI/Connect/Ms')}</span></button>
            <button id="connectCp" class="connect-btn cp hidden"><img src="assets/custom/ui/cp-logo.svg?v=${ASSET_VER}" alt=""><span>${I18N.t('UI/Connect/Cp')}</span></button>
            <button id="connectLg" class="connect-btn lg hidden"><img src="assets/custom/ui/lg-logo.png?v=${ASSET_VER}" alt=""><span>${I18N.t('UI/Connect/Lg')}</span></button>
            <div id="connectName" class="connect-note"></div>
          </div>
        </div>
      </div>`;
    document.body.appendChild(el);
    this._connectEl = el;
    this._refreshConnectName();
    this._connectBgInit(el);
    // 取名画面可能已经先弹了（绑定回来时 AccountUI.init 早于准备页挂载）：
    // 这里再确认一次，把准备页那层藏起来，别让「Play as guest」从后面透出来。
    if (typeof NameScreen !== 'undefined') {
      NameScreen.check((typeof Account !== 'undefined') ? Account.me : null);
    }
    return el;
  },

  // 准备页的按钮组与说明（官方口径：以游客身份游玩 / 登录选项 + 一行说明）。
  // 绑定状态一变（登录回来 / 换身份），说明文字与「登录」按钮都要跟着变，
  // 所以这里每次都重算，而不是只在挂载时写死。
  _refreshConnectName() {
    const el = this._connectEl;
    if (!el) return;
    const g = (typeof window !== 'undefined') ? window.__game : null;
    const nm = (typeof Account !== 'undefined' && Account.displayName)
      ? Account.displayName()
      : ((g && g.player && g.player.name) ? g.player.name : '');
    const me = (typeof Account !== 'undefined') ? Account.me : null;
    const ms = (typeof Account !== 'undefined' && Account.msLink) ? Account.msLink() : null;
    const gh = (typeof Account !== 'undefined' && Account.ghLink) ? Account.ghLink() : null;
    const cp = (typeof Account !== 'undefined' && Account.cpLink) ? Account.cpLink() : null;
    const lg = (typeof Account !== 'undefined' && Account.lgLink) ? Account.lgLink() : null;

    // 主按钮文案：游客阶段是「以游客身份游玩」；绑定过账号之后就是【这个人的名字】，
    // 点它 = 用这个身份进游戏（官方也是这么显示的，不会再写着"游客"）。
    // 名字缺失（极早期、账户还没拉回来）时退回游客文案，避免出现空按钮。
    const mainBtn = el.querySelector('#connectBtn');
    if (mainBtn) {
      const label = mainBtn.querySelector('span');
      if (label) {
        const boundName = (me && (me.kind === 'bound' || (me.links && me.links.length)))
          ? String(nm || '').trim() : '';
        label.textContent = boundName || I18N.t('UI/Connect/Guest');
      }
    }

    // 只写事实，不写解释：绑定了就显示那个账号，没绑定就显示游客名。
    // 三个 provider 都可能绑定（一个账户可以同时绑多个平台），按 GitHub -> 微软 -> CP 取第一个。
    const noteEl = el.querySelector('#connectName');
    if (noteEl) {
      const linked = gh || ms || cp || lg;
      const txt = linked
        ? String(linked.email || linked.name || linked.subject || '')
        : String(nm || '');
      noteEl.textContent = txt;
      noteEl.style.display = txt ? '' : 'none';
    }

    // 登录按钮只在【服务器配了这个 provider 且本机还没绑】时出现 ——
    // 官方也是这么做的（没登录方式就不给按钮，绝不摆一个点不动的假按钮）。
    // 已经绑了一个 provider 时另一个仍然可以绑（一个账户可以挂多个第三方身份）。
    // 文案跟着状态走：还没绑过任何平台 -> "Sign in with X"；已经绑了别的平台 ->
    // "Add X"（这时点它是【再加一个平台】，不是再登录一次）。
    // 账户窗口里的按钮用的是同一套口径（UI/Account/*/Bind vs */Add），
    // 两处文案必须一致，否则玩家会以为"我明明登录了，怎么还有登录按钮"。
    const anyBound = !!(ms || gh || cp || lg);
    const wire = (sel, enabled, link, url, labelKey, addKey) => {
      const btn = el.querySelector(sel);
      if (!btn) return;
      const can = !!enabled && !link;
      btn.classList.toggle('hidden', !can);
      if (can) {
        const sp = btn.querySelector('span');
        if (sp && labelKey) sp.textContent = I18N.t(anyBound ? addKey : labelKey);
      }
      if (can && !btn.dataset.bound) {
        btn.dataset.bound = '1';
        btn.addEventListener('click', () => {
          btn.disabled = true;
          // url() 现在返回 Promise（内部 POST 换授权地址再跳转）。
          // 失败要把按钮放回去，否则用户看到的是一个永远点不动的按钮。
          Promise.resolve()
            .then(() => url())
            .catch(() => { btn.disabled = false; });
        });
      }
    };
    wire('#connectGh', me && me.ghEnabled, gh, () => Account.startBind('github'),
      'UI/Connect/Gh', 'UI/Connect/Gh/Add');
    wire('#connectMs', me && me.msEnabled, ms, () => Account.startBind('microsoft'),
      'UI/Connect/Ms', 'UI/Connect/Ms/Add');
    wire('#connectCp', me && me.cpEnabled, cp, () => Account.startBind('cpoauth'),
      'UI/Connect/Cp', 'UI/Connect/Cp/Add');
    // 洛谷不跳转授权页：点它弹自己的窗口（云剪贴板取证，见 js/ui/luogu-ui.js）
    {
      const btn = el.querySelector('#connectLg');
      const can = !!(me && me.lgEnabled) && !lg;
      if (btn) {
        btn.classList.toggle('hidden', !can);
        if (can) {
          const sp = btn.querySelector('span');
          if (sp) sp.textContent = I18N.t(anyBound ? 'UI/Connect/Lg/Add' : 'UI/Connect/Lg');
        }
        if (can && !btn.dataset.bound) {
          btn.dataset.bound = '1';
          btn.addEventListener('click', () => {
            if (typeof LuoguUI !== 'undefined') LuoguUI.open();
          });
        }
      }
    }
  },

  // 准备页背景：瓦片滚动 + 前景花瓣。
  // 瓦片按【真实游戏默认视野】的边长 GARDEN_TILE(288px) 平铺，横向匀速左移
  // （= 摄像机向右），纵向叠一条周期 13.5s 的正弦 —— 合起来就是一条很长的 S 型。
  // 花瓣从屏幕左端飘到右端：直径 9.6~48px（最小 = 最大 × 0.2，48 ≈ Ready 按钮高度，写死），
  // 各自的自转速度/飞行速度/上下起伏都不同，大的画在小的之上。
  _connectBgInit(el) {
    const cv = el.querySelector('#connectPetals');
    if (!cv) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    let dpr = canvasPix(2);
    let vw = 0, vh = 0;
    const resize = () => {
      // 准备页内容层 #connectInner 挂了 CSS zoom（--ui-kb）：它的【布局盒子】= 视口 / zoom，
      // 所以画布绘制空间按布局算，后备缓冲再乘回 zoom；否则花瓣只铺满左上角一块。
      // 背景画布 #connectPetals 本身不在 zoom 层里，尺寸始终铺满整屏。
      const z = parseFloat(getComputedStyle(el.querySelector('#connectInner')).zoom) || 1;
      dpr = Math.min(3, (window.devicePixelRatio || 1) * z);
      vw = window.innerWidth / z; vh = window.innerHeight / z;
      cv.width = Math.max(1, Math.round(vw * dpr));
      cv.height = Math.max(1, Math.round(vh * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    this._connectBgResize = resize;
    resize();
    window.addEventListener('resize', resize);

    const TILE = 288;          // = GARDEN_TILE：与游戏里默认视野看到的瓦片同尺寸
    const SPEED_X = 26;        // px/s，瓦片左移（摄像机向右）
    const SWAY_AMP = 46;       // px，纵向正弦振幅
    const SWAY_PERIOD = 13.5;  // s，纵向周期（原 54s 的 4 倍速）
    // 【统一大小】：准备页飘的花瓣全都一样大、且偏小（用户口径）。
    // 想更大/更小只改 PETAL_D 这一个数（原来是在 9.6~48 之间随机）。
    const PETAL_D = 20;        // px，花瓣直径
    const PETAL_GAP = 0.42;    // s，平均多久飘出一片
    const PETAL_CAP = 16;      // 同屏上限
    // 种类列表每秒重算：入服后拿到库存（this._gc）自动扩展成"玩家拥有的所有花瓣"。
    let types = this._connectPetalTypes();
    const petals = [];
    let t = 0, last = 0, spawnAcc = 0, typeAcc = 0;

    const tick = (now) => {
      if (!el.parentNode) {
        window.removeEventListener('resize', resize);
        if (this._connectBgResize === resize) this._connectBgResize = null;
        return;
      }
      if (!last) last = now;
      const dt = Math.min(0.05, (now - last) / 1000) || 0.016;
      last = now;
      t += dt;
      // 瓦片：横向匀速 + 纵向慢正弦
      const bx = -((t * SPEED_X) % TILE);
      const by = Math.sin((t / SWAY_PERIOD) * TAU) * SWAY_AMP;
      el.style.backgroundPosition = bx.toFixed(1) + 'px ' + by.toFixed(1) + 'px';

      // 生成：素材还没解码好就跳过这一拍，下一拍再试（不占用配额）
      spawnAcc += dt;
      // 每秒重算一次可飘的花瓣种类（入服后库存才到，准备页可能一直挂着）
      typeAcc += dt;
      if (typeAcc >= 1) { typeAcc = 0; types = this._connectPetalTypes(); }
      if (spawnAcc >= PETAL_GAP && petals.length < PETAL_CAP && types.length) {
        const type = types[(Math.random() * types.length) | 0];
        const img = (typeof CardRenderer !== 'undefined' && CardRenderer.artImage)
          ? CardRenderer.artImage(type.svg) : null;
        if (img) {
          spawnAcc = 0;
        const d = PETAL_D;                        // 所有飘过的花瓣【统一大小】（用户口径：都小小的）
          // 上下起伏：振幅/周期/初相各自随机（周期 2.5~6s，慢到不会晃眼），
          // 与横向匀速叠加成一条随波逐流的曲线，而不是一条直线。
          const amp = 6 + Math.random() * 20;
          const period = 2.5 + Math.random() * 3.5;
          petals.push({
            img, d,
            x: -d,                                  // 从屏幕左端外飘进来
            y: 0,
            y0: amp + Math.random() * Math.max(1, vh - amp * 2),
            amp,
            w: TAU / period,
            ph: Math.random() * TAU,
            vx: 40 + Math.random() * 90,            // 快慢不同
            rot: Math.random() * TAU,
            vr: (Math.random() < 0.5 ? -1 : 1) * (0.5 + Math.random() * 1.6)
          });
        }
      }

      ctx.clearRect(0, 0, vw, vh);
      // 大的画在小的之上：按直径升序（同一帧内排序，绘制顺序即图层）
      petals.sort((a, b) => a.d - b.d);
      for (const p of petals) {
        p.x += p.vx * dt;
        p.rot += p.vr * dt;
        p.y = p.y0 + Math.sin(p.ph + t * p.w) * p.amp;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.drawImage(p.img, -p.d / 2, -p.d / 2, p.d, p.d);
        ctx.restore();
      }
      for (let i = petals.length - 1; i >= 0; i--) {
        if (petals[i].x - petals[i].d > vw) petals.splice(i, 1);
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  },

  // 准备页能飘的花瓣 = 【玩家拥有的所有花瓣种类】（不是只看初始那两张）。
  // 来源有两处，都要算：
  //   · 背包镜像 this._gc（服务端库存的客户端副本，key = "type.key|rarity"）；
  //   · 当前装备 player.slots / subSlots —— 装上的卡已经从库存里扣掉了，只看 _gc 会漏。
  // 库存还没拉到时（第一次进准备页、入服之前）退回两张起始卡的素材。
  // 该函数会被飘花瓣的循环每秒重算一次，所以入服后拿到库存会自动扩展。
  _connectPetalTypes() {
    const out = [], seen = new Set();
    const pushKey = (key) => {
      if (!key || seen.has(key) || typeof PETAL_TYPES === 'undefined') return;
      const t = PETAL_TYPES.find((p) => p.key === key);
      if (t && t.svg != null && !t.accessory) { seen.add(key); out.push(t); }
    };
    const gc = this._gc;
    if (gc) {
      for (const k in gc) {
        if ((gc[k] | 0) <= 0) continue;
        pushKey(String(k).split('|')[0]);
      }
    }
    const p = window.__game && window.__game.player;
    if (p) {
      for (const c of (p.slots || [])) if (c && c.type) pushKey(c.type.key);
      for (const c of (p.subSlots || [])) if (c && c.type) pushKey(c.type.key);
    }
    if (out.length) return out;
    // 兜底：初始库存固定（主槽 4×Basic + 1×Rose、背包 1×Basic，见 data.js 的 STARTER_*）
    const keys = [];
    if (typeof STARTER_BASIC_KEY !== 'undefined') keys.push(STARTER_BASIC_KEY);
    if (typeof STARTER_ROSE_KEY !== 'undefined') keys.push(STARTER_ROSE_KEY);
    for (const k of keys) {
      const t = (typeof PETAL_TYPES !== 'undefined') ? PETAL_TYPES.find((pp) => pp.key === k) : null;
      if (t && t.svg != null && !out.includes(t)) out.push(t);
    }
    return out;
  },

  async showConnect(connectFn, joinFn) {
    // 已经在准备页（还没点 Ready）：换身份后只需刷新玩家名，不能重挂 DOM，
    // 否则会丢掉正在等待点击的那个 Ready 按钮的 Promise。
    // 【正在入服的那一段不能算"已在准备页"】：那时准备页正被展开转场吃掉，
    // 复用它会得到一个正在消失的页面 —— 调用方（returnToStartScreen）靠
    // _connectJoining 判断要不要等，这里保持一致。
    if (this._connectShown && !this._connectJoining) { this._refreshConnectName(); return; }
    // 序号：只有【最新一次】showConnect 有资格在结束时清标记。
    // 旧的那次可能因为转场/节流晚到，它收尾时把新的标记清掉 = 准备页明明在却报告"没显示"。
    const mySeq = (this._connectSeq = (this._connectSeq || 0) + 1);
    this._connectShown = true;
    this._connectJoining = false;
    const el = this.mountConnect();
    const text = el.querySelector('#connectText');
    const btn = el.querySelector('#connectBtn');
    const row = el.querySelector('#connectReady');
    try {
      if (connectFn) await connectFn();
    } catch (e) {
      console.warn('[connect] 连接失败，使用本地模拟：', e);
    }
    // 连接完成：文字快速渐小 -> 玩家名 + 按钮快速渐大
    text.classList.add('shrink');
    await new Promise((r) => setTimeout(r, 280));
    text.classList.add('hidden');
    if (row) row.classList.remove('hidden');
    btn.classList.remove('hidden');
    try { btn.focus(); } catch (e) { /* ignore */ }
    await new Promise((resolve) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        // 从这里到转场结束，准备页正在被吃掉：这期间不能把它当"可复用"的
        if (this._connectSeq === mySeq) this._connectJoining = true;
        try { if (joinFn) await joinFn(); } catch (e) { console.error('[join]', e); }
        // 黑幕 + 中心圆孔放大：孔里是已经跑起来的游戏画面，放大到盖住整屏后再撤掉准备页
        if (typeof Transition !== 'undefined' && Transition.irisOpen) {
          await Transition.irisOpen({ hide: el });
          if (el.parentNode) el.parentNode.removeChild(el);
          if (this._connectEl === el) this._connectEl = null;
          resolve();
          return;
        }
        el.classList.add('gone');
        setTimeout(() => {
          if (el.parentNode) el.parentNode.removeChild(el);
          if (this._connectEl === el) this._connectEl = null;
          resolve();
        }, 450);
      }, { once: true });
    });
    if (this._connectSeq === mySeq) {
      this._connectJoining = false;
      this._connectShown = false;
    }
  },

  // studio logo 的 SVG 文本只取一次（init 时预取，hideLoading 直接用缓存）。
  _studioLogoSvg() {
    if (!this._studioLogoP) {
      this._studioLogoP = fetch('assets/custom/ui/studio-logo.svg?v=' + ASSET_VER)
        .then((r) => (r.ok ? r.text() : ''))
        .catch(() => '');
    }
    return this._studioLogoP;
  },

  // 等 logo 内部最长的一段动画（sunrise: delay 2.6s + 5.333s ≈ 7.93s）结束。
  // animationend 会从内部 rect 冒泡上来；prefers-reduced-motion / 动画被禁用时
  // 永远不会触发，所以再用一个略长的定时器兜底，绝不让蒙版挂死。
  // 【提速】整段动画按 1/2.2 倍速播放（约 3.6s 放完）：只改 <style> 里的时长/延迟数字，
  // 这样 animationend 也会相应提前触发，不用改素材本身。
  // ⚠️ 只能动 <style> 块：SVG 的 path d 里也有 "s"（平滑三次贝塞尔命令）紧跟数字，
  //    对整个 SVG 做正则会把路径坐标改坏 —— 表现就是"字母被拆成几段、笔画错位"。
  _studioLogoSpeed(html) {
    const k = 1 / 2.2;
    const scale = (css) => css.replace(/(\d*\.?\d+)(m?s)\b/g, (m, num, unit) => {
      const v = parseFloat(num);
      if (unit === 'ms') return Math.max(1, Math.round(v * k)) + 'ms';
      return (Math.round(v * k * 1000) / 1000) + 's';
    });
    return String(html).replace(/<style[\s\S]*?<\/style>/gi, (block) => scale(block));
  },
  _studioLogoPlayed(el) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        el.removeEventListener('animationend', onEnd);
        resolve();
      };
      const onEnd = (e) => { if (e.animationName === 'sunrise') finish(); };
      el.addEventListener('animationend', onEnd);
      setTimeout(finish, 4200);
    });
  },

  // 加载动画放在 Worker 的 OffscreenCanvas 上跑：主线程做同步预热时它照常 60fps。
  // 不支持 transferControlToOffscreen 的浏览器退回内联 SVG（关键帧仍会播放，只是会卡）。
  _initLoadAnim() {
    const el = this.refs.loadAnim;
    if (!el) return;
    const fallback = () => {
      fetch('assets/custom/ui/spider_loading_sequenced.svg?v=' + ASSET_VER)
        .then((r) => (r.ok ? r.text() : null))
        .then((txt) => { if (txt) { el.innerHTML = txt; el.style.filter = 'invert(1)'; } })
        .catch(() => { /* 动画失败不影响 Loading 文案 */ });
    };
    try {
      if (typeof Worker === 'undefined' || typeof HTMLCanvasElement === 'undefined' ||
          typeof HTMLCanvasElement.prototype.transferControlToOffscreen !== 'function') {
        fallback();
        return;
      }
      const cv = document.createElement('canvas');
      el.appendChild(cv);
      const url = URL.createObjectURL(new Blob([LOADING_SPIDER_WORKER], { type: 'text/javascript' }));
      const worker = new Worker(url);
      const off = cv.transferControlToOffscreen();
      worker.postMessage({ canvas: off, dpr: window.devicePixelRatio || 1 }, [off]);
      worker.addEventListener('error', () => { el.innerHTML = ''; fallback(); });
      this._loadAnimWorker = worker;
      this._loadAnimUrl = url;
    } catch (e) { el.innerHTML = ''; fallback(); }
  },

  // 停止加载动画 Worker。
  // 【必须显式终止】：Worker 里的 rAF 永远不会自己停，即使 #loading 已 display:none，
  // 它仍以 60fps 持续向合成器提交 OffscreenCanvas 帧（CanvasResourceDispatcher::DispatchFrame），
  // 把光栅/合成管线占满，游戏主画布反而被挤到几帧/秒 —— 这就是"进游戏后极卡"的底层原因之一。
  _stopLoadAnim() {
    const w = this._loadAnimWorker;
    if (w) {
      this._loadAnimWorker = null;
      try { w.terminate(); } catch (e) { /* ignore */ }
    }
    if (this._loadAnimUrl) {
      try { URL.revokeObjectURL(this._loadAnimUrl); } catch (e) { /* ignore */ }
      this._loadAnimUrl = null;
    }
    const el = this.refs.loadAnim;
    if (el) el.innerHTML = '';
  },

  // Loading 阶段一次性建好背包/合成窗口的 DOM、canvas 与事件绑定。
  // 两个渲染入口都有"窗口关着就早退"的保护（见 renderInventory / _craftSyncList），
  // 所以预热必须直接调底层构建函数；卡面素材此时已由 CardRenderer.prewarm 解码完毕。
  async prewarmWindows(yieldFn) {
    try {
      if (!this._invBuilt) await this._buildInventory(yieldFn);
      if (yieldFn) await yieldFn();
      this._syncInventoryCounts();
      this._craftBuildTop();
      if (yieldFn) await yieldFn();
      this._craftSyncList(true);
      // createCard 的 asset().then → schedulePaint 已在上面每次让帧时增量画完。
      // 不再 repaintAll：那会把 216 张卡一次性重画，又冻住加载动画一次。
      await Promise.resolve();
      if (yieldFn) await yieldFn();
      else await new Promise((r) => requestAnimationFrame(r));
    } catch (e) { console.error('[UI] 窗口预热失败：', e); }
  },

  // 加载过慢提示：定格于「正上方中央」的悬浮框（只提示，不影响后台继续加载）。
  // 文案一律从 i18N 提取（UI/Title/LoadingSlow），不硬编码。
  showLoadingWarn() {
    if (this._loadWarn) return;
    const el = document.createElement('div');
    el.id = 'loadWarn';
    el.textContent = I18N.t('UI/Title/LoadingSlow');
    document.body.appendChild(el);
    this._loadWarn = el;
  },
  hideLoadingWarn() {
    if (this._loadWarn) { this._loadWarn.remove(); this._loadWarn = null; }
  },



  async _buildInventory(yieldFn) {
    const g = this.refs.invGallery;
    if (!g) return;
    g.innerHTML = '';
    const rarName = (r) => I18N.t('Rarities/' + r + '/Name', r);
    const petals = PETAL_TYPES.slice().sort((a, b) => a.name.localeCompare(b.name));
    this._invCells = new Map();
    this._invGroups = new Map();
    for (const rar of [...RARITY_ORDER].reverse()) {   // 高稀有度在上、低稀有度在下
      const col = (RARITIES[rar] && RARITIES[rar].color) || '#fff';
      const grp = this._rarGroup(rarName(rar), col, petals, rar);
      if (!grp) continue;
      g.appendChild(grp);
      this._invGroups.set(rar, grp);
      if (yieldFn) await yieldFn();   // 一组一帧，卡面的 schedulePaint 也在帧间增量完成
    }
    this._invBuilt = true;
  },




  // ---------------- 合成窗口 ----------------
  // 客户端只负责发合成请求 + 播动画：库存增减、成功率判定、结果计算全在服务端。
  // _gc 是服务端库存的镜像；成功率表在 data.js 的 CRAFT_CHANCE，两端共用同一份。
  // 5 个材料槽：正五边形（一个顶点朝上），stage 内百分比坐标
  // 五边形材料槽的位置（%）：官方那种"张开的"正五边形。
  // 以前的 [50,16][69,41][62,76][38,76][31,41] 挤在一起（相邻边距只有 ~5px），
  // 现在按横向 26%~74%、纵向 14%~78% 铺开，相邻槽之间留 30px 以上。
  _CRAFT_SLOTS: [[50, 14], [74, 40], [64, 78], [36, 78], [26, 40]],
  _CRAFT_PILE: [50, 50],
  _CRAFT_OFF: [[-6, -4], [6, -3], [-5, 5], [5, 6], [0, -6]],
  // 聚拢周期固定 1.25s/次 = 原 0.5s ÷ 0.4（聚拢速度降为 0.4×，不随目标稀有度变化）；
  // 【次数】随稀有度变化：次数 = round(均值/3 / 1.25)，所以总时长仍 = 旧口径 1/3；
  // 末次聚拢后停留 ×1.6，结果在停留结束时展示。
  _CRAFT_CYCLE: 1.25,
  _CRAFT_LAST_K: 1.6,
  // state: idle（空）/ loaded（槽里有卡）/ anim（等服务端结果的聚拢张开循环）/ result
  // answer = 服务端合成回执；没收到就一直循环，收到且动画时长够了才进入末次停留并结算。
  _craft: {
    state: 'idle', kind: null, target: null, count: 0,
    n: 0, raf: 0, last: 0, acc: 0, close: 0,
    cycle: 0, cycT: 0, cycDur: 0.8, minCycles: 1,
    answer: null, reqSeq: 0, nextFinal: false, final: false,
    holdT: 0, holdDur: 0, err: null,
    fx: [], fxRaf: 0, fxLast: 0, fxCtx: null, fxCv: null
  },
  _craftBuilt: false,
  _craftSig: '',
  _craftRows: null,

















  // 装载材料：**以服务端回执为准**（成功才改 UI）。refund = 当前已装载、服务端会先返还的数量。
  // 旧版是"乐观改 UI + 失败再 abort"：服务端一拒绝，界面上的卡就先装进去再弹回背包
  // —— 看起来就是"点进去直接消失、又退回背包"。现在失败什么都不变，只提示 + 覆盖镜像。
  async _craftDec(kind, n, refund) {
    if (this._galleryCount(kind.key) + (refund || 0) < n) {
      this._craftFail('not enough');
      return false;
    }
    const r = await this._invRequest('load', kind.key, n);
    if (!r || r.error) {
      this._craftFail((r && r.error) || 'network');
      return false;
    }
    return true;
  },




  // 点击某格卡片：异种替换 / 同种补齐 / 满5继续叠加 / Shift 全部批量。
  // 全程 async：等【服务端确认装载】之后才改界面状态 —— 失败就什么都不变。
  async _craftLoad(k, opts) {
    opts = opts || {};
    const st = this._craft;
    if (st.state === 'anim') return;
    st.err = null;   // 新的一次装料：旧错误提示作废（失败时 _craftFail 会重新写）
    // 上一把结果还挂着：先收起结果并让 5 槽从中心张开（就是"点击下一拨"）
    if (st.state === 'result' || st.resultPending) this._craftTakeResult();
    const same = st.state === 'loaded' && st.kind && st.kind.key === k.key;
    const before = same ? st.count : 0;                  // 当前装载，服务端会先返还
    let avail = this._galleryCount(k.key) + before;      // 可用总数（含即将返还的）
    if (!(avail > 0)) return;

    if (opts.shift) {
      // 调试库存是 ∞：Shift 不能把 Infinity 发上去（服务端 craft 的 while 永远退不出去），
      // 统一按 5.0k 张的有限批次装载 —— 均摊到 5 个槽正好每槽 1.0k。
      if (!Number.isFinite(avail)) avail = 5000;
      if (avail < 5) return;
      if (!same) this._craftUnload();
      if (!(await this._craftDec(k, avail, same ? before : 0))) return;
      if (st.state === 'anim') return;                   // 等待期间状态被改：不再往下写
      st.kind = { key: k.key, type: k.type, rarity: k.rarity };
      st.target = this._craftTargetOf(k.rarity);
      st.count = avail;
      st.state = 'loaded';
      // Shift 只负责批量装料（不额外闪渐大）；**绝不自动开始**，必须自己点 Craft。
      this._craftSyncCards(false, 'seat');
      this._craftSyncTop();
      this._craftSyncList();
      return;
    }

    if (!same) {
      this._craftUnload();
      if (avail < 5) return;
      if (!(await this._craftDec(k, 5, 0))) return;
      if (st.state === 'anim') return;
      st.kind = { key: k.key, type: k.type, rarity: k.rarity };
      st.target = this._craftTargetOf(k.rarity);
      st.count = 5;
      st.state = 'loaded';
      this._craftSyncCards(true, 'seat');
    } else if (before < 5) {
      // 不足 5 张补齐：均摊后只有【原来为空】的槽是新卡，只给它们播渐大。
      if (avail < 5) return;
      if (!(await this._craftDec(k, 5, before))) return;
      if (st.state === 'anim') return;
      st.count = 5;
      const fresh = [];
      for (let i = before; i < 5; i++) fresh.push(i);
      this._craftSyncCards(true, 'seat', null, fresh);
    } else {
      // 【已满 5 张之后继续点】：加多少算多少（最多再补 5 张）。
      // 以前写死 `avail < before + 5` 就 return —— 手上有 7 张时，装上 5 张后剩 2 张
      // 再也点不上去（还因为"凑不齐一炉"被置灰）；而 Shift 一次装 7 张却可以。
      // 现在按 min(5, 剩余) 补，7 张就是 5 → 7（槽里显示 x2/x2/x1/x1/x1）。
      const add = Math.min(5, avail - before);
      if (add <= 0) return;
      if (!(await this._craftDec(k, before + add, before))) return;
      if (st.state === 'anim') return;
      st.count = before + add;
      // 同种继续叠加：只更新 xN 角标，不重播渐大；也绝不自动开始，必须点 Craft。
      this._craftSyncCards(false, 'seat');
    }
    this._craftSyncTop();
    this._craftSyncList();
  },












  // ---------------- 卡牌数据悬浮框：纯 canvas 绘制 ----------------
    // 排版在「参考空间」里算（宽 320，与 info.png 同比例），绘制时整体乘 TIP_SCALE(0.6)。
    // 结构：名称(左上) + 冷却(右上黄字) / 稀有度名 / 介绍(紧贴稀有度) / 间隔一小块 / Health、Damage 数值
    // 所有文字统一黑色描边（漫画字），数值字号与介绍一致。
    _bindTip(el, type, rarity) {
      el.addEventListener('mouseenter', () => this._showTip(type, rarity, el));
      el.addEventListener('mouseleave', () => this._hideTip());
    },
    _showTip(type, rarity, el) {
        // 元素所在窗口已关闭时不再响应（隐藏窗口内部元素理论上收不到事件，这是第二道保险）
        if (el && el.closest && el.closest('.window.hidden')) return;
        // 数值随稀有度换算：直接走 petalStatsFor（与装备、战斗、引擎加成完全同源，
        // 不再在这里手写一套倍率/整表分支，避免悬停框和实际效果对不上）
        // 显示口径再过一层 petalDisplayStats：合并显示的花瓣（Peas）显示整张卡合计，
        // 实体结算仍用数据表里的单体值 —— 显示与结算严格分开。
        const st = (typeof petalDisplayStats === 'function')
          ? petalDisplayStats(type, rarity)
          : petalStatsFor(type, rarity);
        const dmg = st.dmg, hp = st.hp, heal = st.heal;
        const slug = type.slug || String(type.name || '').toLowerCase().replace(/ /g, '_');
        // 从"刚离开的另一张卡"快速移来（120ms 宽限）：不做「上一个渐隐 + 下一个渐显」，
        // 直接保持不透明并把框平移过去 —— 任何时刻画面上只有一个悬浮框
        const now = performance.now();
        this._tipSlide = !!(this._tipOn || (now - (this._tipHideAt || 0) < 120));
        if (this._tipSlide) this._tipAlpha = 1;
        // 【悬浮框里的装填秒数 = 玩家实际要等的时间】：走 reloadTimeOf（= 该稀有度的
        // petalReloadOf × Reload 天赋倍率），与实体计时同一个入口。没有玩家（未入服 /
        // 纯数据展示）时退回 petalReloadOf 的基础值。
        const gTip = (typeof window !== 'undefined') ? window.__game : null;
        const plTip = gTip && gTip.player;
        const reloadShown = (plTip && typeof plTip.reloadTimeOf === 'function')
          ? plTip.reloadTimeOf({ type, rarity })
          : ((typeof petalReloadOf === 'function')
            ? petalReloadOf({ type, rarity })
            : ((type.reload != null) ? type.reload : Math.max(0, type.spd || 0)));
        this._tip = {
          // 悬浮框标题用【全名】（官方 i18n 的 FullName 键，如 Ant Egg），
          // 卡面上画的才是短名（Name = Egg）。没有 FullName 的花瓣回落 Name。
          name: I18N.t('Petals/' + slug + '/FullName', I18N.t('Petals/' + slug + '/Name', type.name || '')),
          rarityName: I18N.t('Rarities/' + rarity + '/Name', rarity),
          rarityColor: (RARITIES[rarity] && RARITIES[rarity].color) || '#fff',
          desc: I18N.t('Petals/' + slug + '/Description', ''),
          dmg: Math.round(dmg * 10) / 10,
          hp: Math.round(hp * 10) / 10,
          heal: Math.round(heal * 10) / 10,
          maxDamage: st.maxDamage || 0,
          // 伤害/体质类型（官方 Attribute 类型标注；只有 ultra 及以上才生效/显示）
          types: ((typeof combatTypeActive === 'function' && combatTypeActive(rarity)) ? (st.types || {}) : {}),
          // 持续回血的花瓣（healOverTime）治疗量是【每秒】计数单位，显示成 "3/s"；
          // Rose 等一次性治疗不显示 /s。
          healPerSec: !!type.healOverTime || !!type.healStance || (type.healBelow > 0) || !!type.monstera,
          // 装填秒数：按【该稀有度】取（Shovel：15.0s -> 2.0s）并乘上 Reload 天赋倍率 ——
          // 走 reloadTimeOf（与实体计时同一个入口），所以"卡面写多少就是多少"，
          // 点了 Reload 天赋这里的数字也立刻跟着变（以前这里读死 petalReloadOf，
          // 天赋点了数字不动 = 用户报的"reload 天赋没用"）。
          reload: reloadShown,
          // reloadText 只保留「+ X.Xs」的后半段（Pollen/Web 的滞留阶段、Shovel 的遁地阶段）：
          // 前面的装填秒数一律由 reloadShown 算，静态文案不会再把稀有度/天赋盖掉。
          reloadText: (function () {
            if (!(reloadShown > 0)) return null;
            const raw = type.reloadText ? String(type.reloadText) : '';
            const plus = raw.indexOf('+');
            if (plus >= 0) return reloadShown.toFixed(1) + 's ' + raw.slice(plus).trim();
            if (type.burrow) return reloadShown.toFixed(1) + 's + ' + (type.burrow.dur || 2).toFixed(1) + 's';
            return null;
          })(),
          // 装备加成类属性（0 = 没有这一项，整行不显示）：
          //   转速加成（Faster）、reach 额外伸距（Third Eye）—— 标签色同 Max Mob Rarity
          rotSpeed: st.rotSpeed || 0,
          attackRange: st.attackRange || 0,
          // 视野放大（Antennae）：0 = 没有这一项，整行不显示
          sight: st.sight || 0,
          // 环境幸运加成（Clover）/ 两次伤害的间隔（Glass）：0 = 没有这一项
          luck: st.luck || 0,
          interval: st.interval || 0,
          // ---- 新属性（ant_hell 花瓣）：0 / false = 没有这一项 ----
          armor: st.armor || 0,
          damageRange: st.damageRange || 0,
          damageRangeMax: st.damageRangeMax || 0,
          damagePlusPerPetal: st.damagePlusPerPetal || 0,
          damagePerTriangle: st.damagePerTriangle || 0,
          missiles: st.missiles || 0,
          missileHp: st.missileHp || 0,
          missileDmg: st.missileDmg || 0,
          overhealConversion: st.overhealConversion || 0,
          flowerHealthPerc: st.flowerHealthPerc || 0,
          broken: !!st.broken,
          // ---- ocean 扩展属性 ----
          extraDamage: st.extraDamage || 0,
          knockback: st.knockback || 0,
          lightning: st.lightning || 0,
          bounces: st.bounces || 0,
          period: st.period || 0,
          flowerHealthPercNeg: st.flowerHealthPercNeg || 0,
          damageHealed: st.damageHealed || 0,
          shield: st.shield || 0,
          pickUpRange: st.pickUpRange || 0,
          damageReflection: st.damageReflection || 0,
          petalHealthBonus: st.petalHealthBonus || 0,
          reloadPercInc: st.reloadPercInc || 0,
          // ---- Sewers 扩展属性 ----
          mobAggroRange: st.mobAggroRange || 0,
          flowerEvasion: st.flowerEvasion || 0,
          poisonResistance: st.poisonResistance || 0,
          flowerKnockback: st.flowerKnockback || 0,
          charges: st.charges || 0,
          // ---- Jungle 扩展属性 ----
          poison: st.poison || 0,
          poisonRate: st.poisonRate || 0,
          selfDamage: st.selfDamage || 0,
          armorDebuff: st.armorDebuff || 0,
          flowerArmor: st.flowerArmor || 0,
          limit: st.limit || 0,
          reloadPerc: st.reloadPerc || 0,
          // 附注行（官方 Petal/Attribute/ExtraDropChance）：目前只有【传奇】幸运草有这一项。
          // 文案与格式都取自官方语言包（含 <c> 颜色标签，I18N.t 会剥掉标签，颜色由 tooltip 定）。
          perkText: (st.extraDrop > 0)
            ? I18N.tf('Petal/Attribute/ExtraDropChance', { '0:perc': Math.round(st.extraDrop) })
            : null,
          // 回血增幅（Basil）：0 = 没有这一项，整行不显示
          healBonus: st.healBonus || 0,
          // Soil（泥土）：花朵生命上限（颜色同 Health）+ 额外半径（颜色同 Max Mob Rarity）
          flowerHp: st.flowerHp || 0,
          extraRadius: st.extraRadius || (type.soil && type.soil.radius) || 0,
          // 场地型（Web）：网半径 + 存在时长
          radius: st.radius || 0,
          duration: st.duration || 0,
          // 内容物（Ant Egg -> Soldier Ant）：显示 "4x Soldier Ant"。
          // 数量 = 这张卡【实际的子实体数】（lightSubCount），一个实体对应一个召唤物 ——
          // 所以以后任何一卡多体的召唤型花瓣都会自动显示正确的数量，不用改这里。
          contents: (() => {
            const sm = type.summon;
            if (!sm || !sm.slug) return null;
            const cnt = (typeof CardRenderer !== 'undefined' && CardRenderer.lightSubCount)
              ? CardRenderer.lightSubCount(type, rarity) : 1;
            const mt = (typeof MOB_TYPES !== 'undefined')
              ? MOB_TYPES.find((mm) => mm && mm.slug === sm.slug) : null;
            const nm = mt ? (mt.name || mt.slug) : sm.slug;
            return cnt + 'x ' + nm;
          })(),
          // 装备型饰品（Third Eye）：没有装填，右上角改画"淡灰圆 + 加号"
          accessory: !!type.accessory,
          // 不可堆叠（Third Eye）：右上角最右侧再加"灰色梯形 + 白 ×"图标
          noStack: type.stackable === false,
          // Honey 的 Max Mob Rarity：标签固定 #d2eb34，值用【被吸引稀有度自己的颜色】
          ...(() => {
            const mr = (typeof petalMaxMobRarity === 'function') ? petalMaxMobRarity(type, rarity) : null;
            if (!mr) return {};
            return {
              maxMobRarityName: I18N.t('Rarities/' + mr + '/Name', mr),
              maxMobRarityColor: (RARITIES[mr] && RARITIES[mr].color) || '#ffffff'
            };
          })(),
          anchor: el
        };
        this._tipOn = true;
      },
      // ---------------- 生物悬浮框（图鉴格子） ----------------
    // 与卡牌悬浮框同一块面板；右上角把"冷却文字 + 旋转图标"换成"菱形 + XP Reward 数值"。
    _bindMobTip(el, mob, rarity) {
      el.addEventListener('mouseenter', () => this._showMobTip(mob, rarity, el));
      el.addEventListener('mouseleave', () => this._hideTip());
    },
    _showMobTip(mob, rarity, el) {
      // 图鉴已关闭时不再弹（关闭后鼠标扫过原位置不应还有悬浮框）
      if (el && el.closest && el.closest('.window.hidden')) return;
      if (!this.isDexVisible()) return;
      const now = performance.now();
      this._tipSlide = !!(this._tipOn || (now - (this._tipHideAt || 0) < 120));
      if (this._tipSlide) this._tipAlpha = 1;
      const rs = (mob.rarityStats && mob.rarityStats[rarity]) || {};
      // 必须用 registry 里的【官方英文名】算 slug：mob.name 是当前语言的译文，
      // 拿它反推会得到 "瓢虫" 之类的键，简介永远查不到（这就是介绍不显示的原因）。
      const slug = mob.slug || String(mob.name || '').toLowerCase().replace(/ /g, '_');
      // 词条键走 species → 官方键的别名表（蚂蚁家族是 ant_* 前缀，见 data.js 的 mobI18nKey）
      const i18nSlug = (typeof mobI18nKey === 'function') ? mobI18nKey(slug) : slug;
      this._tip = {
        mob: true,
        name: mob.name || '',
        rarityName: I18N.t('Rarities/' + rarity + '/Name', rarity),
        rarityColor: (RARITIES[rarity] && RARITIES[rarity].color) || '#fff',
        // 简介可能缺条目：用 opt（缺失不显示 <键名>）
        desc: I18N.opt('Mobs/' + i18nSlug + '/Description', ''),
        xp: rs.exp || 0,
        // 数值：与花瓣悬浮框同款式（Health / Damage / Armor / Poison）
        // 口径：和卡牌一样 ——【有的属性才显示，没有就不显示】，不固定画 Health/Damage。
        hp: rs.hp || 0,
        dmg: rs.dmg || 0,
        armor: rs.armor || 0,
        evasion: rs.evasion || 0,
        types: ((typeof combatTypeActive === 'function' && combatTypeActive(rarity)) ? (rs.types || {}) : {}),
        // 中毒（蜘蛛等）：poison = 总量，poisonRate = 每秒伤害（0 = 没有这一项）
        poison: rs.poison || 0,
        poisonRate: rs.poisonRate || 0,
        missileHp: rs.missileHp || 0,
        missileDmg: rs.missileDmg || 0,
        // ---- Jungle 生物属性 ----
        mantisPeaHp: rs.mantisPeaHealth || 0,
        mantisPeaDmg: rs.mantisPeaDamage || 0,
        armorDebuff: rs.armorDebuff || 0,
        duration: rs.duration || 0,
        lightning: rs.lightning || 0,
        bounces: rs.bounces || 0,
        // 掉落物：一种花瓣一行，行内是该花瓣各掉落稀有度（卡面 + 下方概率）
        drops: (typeof mobDropRows === 'function') ? mobDropRows(mob.id, rarity) : [],
        anchor: el
      };
      this._tipOn = true;
    },

    // 【粘性悬浮框】：天赋窗口的节点会随转盘重排（left/top 每帧都可能变），
    // 而 _drawTip 有一条"锚点位移 > 0.5px 就立刻隐藏"的逻辑 —— 于是天赋的悬浮框
    // 一出现就被自己下一次重排干掉（用户看到的"闪一下就没"）。
    // 设 _tipSticky 后，外部调用只记录时间、不真正关闭；由窗口自己决定何时关。
    _hideTip() {
      if (this._tipOn) this._tipHideAt = performance.now();
      if (this._tipSticky) return;
      this._tipOn = false;
    },

};

// Canvas 上下文丢失恢复（见 util.js 的 CanvasGuard）：UI 画布重建 + 重画
if (typeof CanvasGuard !== 'undefined') {
  CanvasGuard.onRecover(() => { if (typeof UI !== 'undefined' && UI.onCanvasRecover) UI.onCanvasRecover(); });
}
