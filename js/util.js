// util.js — 数学/随机/角度工具
'use strict';
const TAU = Math.PI * 2;

// 素材版本号：只要 assets/ 下的图片/SVG 内容变了（文件名不变），就把它 +1。
// 浏览器会按 URL 缓存这些素材，不加版本号时改动可能不生效（表现为"还在用旧素材"）。
const ASSET_VER = 39;  // 22: 同步官方新版瓦片/地图（i18n maps.txt 更新）；21: 岩石艺术重生成

function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

// 【UI 整体缩放系数】就是用 uiZoom()（见下面那个函数的注释）：#ui 上挂了 CSS zoom，
// 但 canvas 的后备缓冲区【不会】跟着放大 —— 结果是装备栏/背包/合成里的卡面、小地图、
// 各种 HUD 画布被拉伸 1.x 倍，看着糊。凡是"按 CSS 像素算后备尺寸"的画布，
// 都必须再把 dpr 乘上这个系数。
// 画布后备缓冲的像素倍率 = 设备像素 × UI 缩放。各处 canvas 建缓冲时统一用它。
function canvasPix(max) {
  const d = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  // 优先读 :root 上的 inline --ui-k（Game._resize 写的，读 inline 不触发样式重算）；
  // 读不到才退回 uiZoom()（会走 getComputedStyle）。卡面绘制是每帧批量调用的，
  // 这里不能每次都强制重算样式。
  let z = 1;
  try {
    const inline = document.documentElement.style.getPropertyValue('--ui-k');
    z = inline ? (parseFloat(inline) || 1) : ((typeof uiZoom === 'function') ? uiZoom() : 1);
  } catch (e) { z = 1; }
  if (!(z > 0.05 && z < 5)) z = 1;
  return Math.min(max || 4, Math.max(1, d * z));
}

// 焦点是否落在"能打字"的控件上。
// 所有全局快捷键（WASD 移动、C/Z/R/M、1~0、空格、Enter）都必须先问这一句：
// 否则在输入框里按 w 会被 e.preventDefault() 吃掉，表现为"某些字母打不出来"。
function isTypingTarget(el) {
  if (!el) return false;
  const tag = (el.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return !!el.isContentEditable;
}

// ---------------- 用户设置（Cookie 持久化） ----------------
// 语言重启后生效；其余选项（移动方式 / 调试 / 图像开关）当场生效。
// 之所以用 Cookie 而不是 URL 参数：这些是用户偏好，不该每次开游戏都拼一遍查询串。
// 读取时机必须早于 lang.js（语言包要在 data.js 之前定下来），所以放在最靠前的 util.js。
// 当前 UI 的缩放系数（--ui-k，由 js/game.js 的 _resize 按【浏览器窗口视口】大小写进 :root）。
// 【为什么必须统一读它】：#ui 上挂了 zoom，于是同一块元素有两种坐标空间 ——
//   · el.clientWidth / offsetLeft 是【布局空间】（zoom 之前的值，canvas 内部就用这个）；
//   · el.getBoundingClientRect() 返回【渲染空间】（已经乘过 zoom）。
// 两者混用就会出现"粒子整体偏移、越靠边偏得越多"（合成窗口那个 bug）。
// 需要跨空间换算的地方一律除以这个系数。
function uiZoom() {
  try {
    const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-k'));
    return (v > 0.05 && v < 5) ? v : 1;
  } catch (e) { return 1; }
}

// ================= Canvas 2D 上下文丢失自愈 =================
// 现象（用户报障）：屏幕突然闪黑/闪白一下，之后地图瓦片、昆虫贴图、背包卡面全没了，
// 只剩每帧重绘的矢量内容（蜘蛛腿、瓢虫轮廓/斑点）。原因是 GPU 进程重启 / 驱动重置 /
// 浏览器在后台回收显存时，所有 2D canvas 的上下文一起丢失：画布内容被清空，恢复后
// 浏览器不会替我们重画 —— 每帧重绘的主画布自己回来了，但"只画一次就缓存起来"的
// 离屏画布（瓦片位图、生物贴图、卡面、小地图位图、掉落卡面）永远停在空白状态。
// 这里统一监听 contextlost / contextrestored，并定时用一张哨兵画布自检；
// 一旦发现丢失/恢复，就通知各模块清空离屏缓存并重画可见画布（见各处 onRecover 注册）。
const CanvasGuard = {
  _cbs: [],
  _timer: 0,
  _sent: null,
  _sentCtx: null,
  _inited: false,
  _checkT: 0,
  onRecover(fn) { if (typeof fn === 'function') this._cbs.push(fn); },
  watch(cv) {
    if (!cv || cv._cgWatch || typeof cv.addEventListener !== 'function') return cv;
    cv._cgWatch = true;
    cv.addEventListener('contextlost', () => this._schedule());
    cv.addEventListener('contextrestored', () => this._schedule());
    return cv;
  },
  _init() {
    if (this._inited) return;
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    this._inited = true;
    try {
      const c = document.createElement('canvas');
      c.width = c.height = 2;
      this._sent = c;
      this._sentCtx = c.getContext('2d');
      this._paintSentinel();
      this.watch(c);
      // 切回前台 / 窗口重新获得焦点：立刻自检一次（后台回收通常没有事件）
      document.addEventListener('visibilitychange', () => { if (!document.hidden) this.verify(); });
      window.addEventListener('focus', () => this.verify());
      // 定时兜底自检（1×1 像素读回，开销极小）
      this._checkT = setInterval(() => { if (!document.hidden) this.verify(); }, 4000);
    } catch (e) { /* 无 DOM（服务端 vm）：跳过 */ }
  },
  _paintSentinel() {
    if (!this._sentCtx) return;
    if (this._sentCtx.isContextLost && this._sentCtx.isContextLost()) return;
    try { this._sentCtx.fillStyle = '#123456'; this._sentCtx.fillRect(0, 0, 2, 2); } catch (e) { /* ignore */ }
  },
  // 哨兵画布内容没了 = 离屏画布已被浏览器清空 -> 触发恢复
  verify() {
    if (!this._inited) this._init();
    if (!this._sentCtx) return;
    if (this._sentCtx.isContextLost && this._sentCtx.isContextLost()) return;   // 还没恢复，等 contextrestored
    let ok = true;
    try {
      const d = this._sentCtx.getImageData(0, 0, 1, 1).data;
      ok = d[3] > 0 && d[0] === 0x12 && d[1] === 0x34 && d[2] === 0x56;
    } catch (e) { ok = true; }
    if (!ok) { this._paintSentinel(); this._schedule(); }
  },
  _schedule() {
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = 0;
      this._paintSentinel();
      this.recover();
    }, 80);
  },
  recover() {
    if (this._sentCtx) {
      // 恢复后哨兵可能也是空的：先补画，再通知各模块重建
      this._paintSentinel();
    }
    for (const fn of this._cbs) {
      try { fn(); } catch (e) { console.warn('[CanvasGuard] 恢复回调失败:', e); }
    }
  },
};
if (typeof document !== 'undefined') {
  try { CanvasGuard._init(); } catch (e) { /* ignore */ }
}

window.Settings = (function () {
  const KEY = 'florr_settings';
  const DEFAULTS = {
    lang: 'en_US',        // 语言包代码（= assets/static/i18n/<code>/ 目录名，直接读该目录下的 *.txt）
    keyboardMove: false,  // false = 鼠标移动（默认），true = 键盘移动
    // 触控模式：一整套独立的输入（摇杆 + A/B），开启后键盘鼠标【完全退出】。
    // 默认 false —— 既有触屏又有键盘的新式设备按"经典键盘设备"对待，
    // 需要时由玩家在设置里手动切过来（切过去时 keyboardMove 自动归 false）。
    touchMode: false,
    debug: false,         // 开发者模式（原 ?mode=debug）
    showMobHpBar: true,   // 图像：显示生物血量条（含顶部 Boss 血条）
    showFeedback: true,   // 图像：显示反馈数值（伤害 / 回血飘字）
    autoJoinSquads: false, // 游戏：靠近等级相近的玩家时自动组队（官方 Auto-join squads）
    // 游戏：接收小队邀请（官方 UI/Settings/ReceiveSquadInvites）。关掉之后别人邀请你时
    // 服务端直接回「无法加入」（见 server.js 的 squad-invite），不会在屏幕中间弹邀请框。
    receiveSquadInvites: true
  };
  function load() {
    let raw = '';
    try {
      const m = document.cookie.match(new RegExp('(?:^|; )' + KEY + '=([^;]*)'));
      raw = m ? decodeURIComponent(m[1]) : '';
    } catch (e) { raw = ''; }
    let obj = {};
    if (raw) { try { obj = JSON.parse(raw) || {}; } catch (e) { obj = {}; } }
    return obj;
  }
  // explicit = 用户真正设置过的键（不含默认值）。用来区分"没设置过"与"设置成 false"，
  // 例如管理员默认开调试模式，但玩家自己关掉之后不能被重新打开。
  let explicit = load();
  let data = Object.assign({}, DEFAULTS, explicit);
  function persist() {
    try {
      document.cookie = KEY + '=' + encodeURIComponent(JSON.stringify(data)) +
        '; path=/; max-age=' + (60 * 60 * 24 * 365) + '; SameSite=Lax';
    } catch (e) { /* Cookie 不可用（file:// 等）：本次会话内仍然生效 */ }
  }
  return {
    DEFAULTS,
    get(k) { return data[k]; },
    has(k) { return Object.prototype.hasOwnProperty.call(explicit, k); },
    set(k, v) { data[k] = v; explicit[k] = v; persist(); },
    all() { return Object.assign({}, data); }
  };
})();

// ---------------- 数值显示：欧美小游戏风格压缩记法 ----------------
// 只影响"显示"，底层数值永远保持精确原值。
//   < 1000  -> 原样（整数照原样；小数最多保留一位）
//   >= 1000 -> 一位小数（四舍五入）+ 单位：k / m / b / t
//   例：999 -> 999 ；1200 -> 1.2k ；8900 -> 8.9k ；56300 -> 56.3k
//       1.2e6 -> 1.2m ；3.2e9 -> 3.2b ；999999 -> 1.0m（进位自动换档）
const NUM_UNITS = [[1e12, 't'], [1e9, 'b'], [1e6, 'm'], [1e3, 'k']];
function fmtNum(n) {
  if (n == null || !isFinite(n)) return '0';
  const sign = n < 0 ? '-' : '';
  const v = Math.abs(n);
  if (v < 1000) {
    if (Number.isInteger(v)) return sign + String(v);
    return sign + String(Math.round(v * 10) / 10);
  }
  let idx = NUM_UNITS.length - 1;
  while (idx > 0 && v < NUM_UNITS[idx][0]) idx--;
  const one = (i) => (Math.round((v / NUM_UNITS[i][0]) * 10) / 10).toFixed(1);
  let str = one(idx);
  // 四舍五入后跨档（999.96k -> 1.0m）
  if (parseFloat(str) >= 1000 && idx > 0) { idx -= 1; str = one(idx); }
  return sign + str + NUM_UNITS[idx][1];
}

// 装填时间（秒）显示：普通值沿用 fmtNum（1 位小数）；
// 但 < 0.1s 的极短装填（如 Rice：官方 0.05s，按 25Hz tick 存 1 tick = 0.04s）
// 若按 1 位小数四舍五入会变成 "0s"（看起来像零冷却）。这类值保留两位小数显示。
function fmtReloadSec(v) {
  if (!(v > 0)) return '';
  if (v < 0.1) return (Math.round(v * 100) / 100).toFixed(2).replace(/0$/, '') + 's';
  return fmtNum(v) + 's';
}

// ---------------- 卡槽数量 ----------------
// 基础 5 格（官方口径，别改：起手 4 张 Basic + 1 张 Rose 装满这 5 格，
// 第 5 张 Basic 在背包里，见 STARTER_BASIC_N / STARTER_INV_KEY）。
// 第 6~10 格【只来自 Loadout 天赋】，每级 +1（wiki 口径）。
//
// 【不再有"管理员/调试模式 10 格"】：那是看起来像 bug 的特权 ——
// 一进游戏就比别的玩家多一倍槽位，而且和天赋系统完全脱钩。
// 现在所有人都是 5 起步，想要更多就去点 Loadout（管理员也一样，要测试就给自己 TP/等级）。
//
// 参数 p：调用方有 player 就传进来（服务端 vm 里没有 window.__game）。
function slotCount(p) {
  const pl = p || (typeof window !== 'undefined' && window.__game && window.__game.player);
  const extra = (pl && pl.talentExtraSlots) | 0;
  return 5 + Math.max(0, Math.min(5, extra));
}
function emptySlots(p) { return new Array(slotCount(p)).fill(null); }

function lerp(a, b, t) { return a + (b - a) * t; }
function rand(a = 1, b) { if (b === undefined) { b = a; a = 0; } return a + Math.random() * (b - a); }
function randInt(a, b) { return Math.floor(rand(a, b + 1)); }
function dist2(ax, ay, bx, by) { const dx = ax - bx, dy = ay - by; return dx * dx + dy * dy; }
function dist(ax, ay, bx, by) { return Math.sqrt(dist2(ax, ay, bx, by)); }
function angleTo(ax, ay, bx, by) { return Math.atan2(by - ay, bx - ax); }

// 角度插值（按最短弧）
function lerpAngle(a, b, t) {
  let d = b - a;
  while (d > Math.PI) d -= TAU;
  while (d < -Math.PI) d += TAU;
  return a + d * t;
}

// 角度归一化到 (-PI, PI]。
// lerpAngle 只是 a + d*t，本身不会把 a 拉回区间：一直朝同一方向转（绕圈 / 鼠标绕人转）
// 时朝向会一路累加到几千度 —— F3 上的 "Facing" 就会显示出天文数字。
// 所有"朝向"字段写回时都要过这一道。
function wrapAngle(a) {
  if (!isFinite(a)) return 0;
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
}

// 指数平滑（帧率无关）
function damp(cur, target, rate, dt) {
  return lerp(cur, target, 1 - Math.exp(-rate * dt));
}
