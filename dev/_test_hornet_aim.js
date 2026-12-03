// dev/_test_hornet_aim.js —— Hornet 弹幕预判（纯数学，不需要服务端/浏览器）。
//
// 被测代码直接从 js/mob-fx.js 里切出来（HORNET_OMEGA_MAX 到 MobFX.register('hornet') 之间），
// 因此测的就是线上那一份实现，不是复制品。注入的只有三个依赖：
// HORNET_MISSILE_SPEED_K / PLAYER_BASE_SPEED（js/sim/constants.js）与 clamp（js/util.js）。
//
// 要验证的口径（用户要求）：
//   · 目标【保持一个方向匀速跑】   -> 预判点必须落在它的真实路径上（必中）
//   · 目标【规律转向 / 匀速绕圈】  -> 圆弧外推要贴合它（必中）
//   · 目标【来回迂回】（方向反复突变）-> 外推点允许偏离（这才是唯一能躲的方式）
//
// 用法：node dev/_test_hornet_aim.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'js', 'mob-fx.js'), 'utf8');
const a = src.indexOf('const HORNET_OMEGA_MAX');
const b = src.indexOf("MobFX.register('hornet'");
if (a < 0 || b < 0 || b < a) {
  console.error('无法从 js/mob-fx.js 切出预判实现（函数被改名或移动了？）');
  process.exit(1);
}
const ctx = {
  console, Math,
  TAU: Math.PI * 2,
  HORNET_MISSILE_SPEED_K: 1.3,
  PLAYER_BASE_SPEED: 232,
  clamp: (v, lo, hi) => (v < lo ? lo : (v > hi ? hi : v)),
};
vm.createContext(ctx);
vm.runInContext(src.slice(a, b), ctx, { filename: 'hornet-aim.js' });

const SPEED = ctx.HORNET_MISSILE_SPEED_K * ctx.PLAYER_BASE_SPEED;
let pass = 0, fail = 0;
function check(name, ok, extra) {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  << ' + extra : '')); }
}
const ang = (dx, dy) => Math.atan2(dy, dx);
const deg = (r) => r * 180 / Math.PI;

// 一个静止的 Hornet 放在 (mx,my)，目标在 (px,py) 以 (vx,vy) 匀速运动。
// 返回预判角与"直射角"（不预判）的差 —— 这就是旧实现的系统误差。
function aimError(mx, my, px, py, vx, vy, omega) {
  const st = { track: null, omega: 0 };
  // 先把角速度喂进去（hornetTrackOmega 需要两次采样，这里直接写入稳定值）
  st.omega = omega || 0;
  const mob = { x: mx, y: my };
  const tgt = { x: px, y: py, vx, vy };
  const p = ctx.hornetAimPoint(mob, st, tgt, 1 / 25);
  const pred = ang(p.x - mx, p.y - my);
  const naive = ang(px - mx, py - my);
  return { pred, naive, diff: Math.abs(deg(pred - naive)), point: p };
}

// 真正的拦截时间（沿预判点直线飞过去能否刚好撞上）：t 满足 |pred(T) - mob| = SPEED*T
function interceptTime(mx, my, px, py, vx, vy) {
  let T = Math.hypot(px - mx, py - my) / SPEED;
  for (let i = 0; i < 40; i++) T = Math.hypot(px + vx * T - mx, py + vy * T - my) / SPEED;
  return T;
}

console.log('Hornet 预判（尾针速度 ' + SPEED.toFixed(1) + ' px/s）');

// ---- ① 直线匀速：预判点必须正好是"拦截点" ----
{
  const mx = 0, my = 0, px = 300, py = 0, vx = 0, vy = 232;
  const r = aimError(mx, my, px, py, vx, vy, 0);
  const T = interceptTime(mx, my, px, py, vx, vy);
  const ideal = ang(px + vx * T - mx, py + vy * T - my);
  check('直线匀速：预判角 = 拦截角（误差 < 0.5°）',
    Math.abs(deg(r.pred - ideal)) < 0.5,
    'pred=' + deg(r.pred).toFixed(1) + '° ideal=' + deg(ideal).toFixed(1) + '°');
  check('直线匀速：确实打了提前量（与直射角差 > 20°）', r.diff > 20,
    'diff=' + r.diff.toFixed(1) + '°');
}

// ---- ② 目标静止：预判点 = 当前位置 ----
{
  const r = aimError(0, 0, 300, 0, 0, 0, 0);
  check('静止目标：预判角 = 直射角', r.diff < 1e-6, 'diff=' + r.diff);
}

// ---- ③ 规律绕圈：圆弧外推要贴合圆轨迹 ----
// 目标在半径 R 的圆上以 ω 匀速转，起点 (R,0)，切向速度 (0, ωR)。
{
  const R = 200, w = 1.2;
  const vx = 0, vy = w * R;
  const mx = -400, my = 0;         // Hornet 在圆外
  const st = { track: null, omega: 0 };
  const mob = { x: mx, y: my };
  const tgt = { x: R, y: 0, vx, vy };
  let p = null;
  // 反复调用让 ω 收敛到真实角速度（模拟连续帧）
  for (let i = 0; i < 60; i++) {
    const t = (i + 1) / 25;
    const th = w * t;
    tgt.x = R * Math.cos(th); tgt.y = R * Math.sin(th);
    tgt.vx = -w * R * Math.sin(th); tgt.vy = w * R * Math.cos(th);
    // 同一帧内只算一次：多算一次会用"没变的速度"把 ω 拉回 0
    p = ctx.hornetAimPoint(mob, st, tgt, 1 / 25);
  }
  const wEst = st.omega;
  check('绕圈目标：估出的角速度 ≈ 真实值（±15%）', Math.abs(wEst - w) < w * 0.15,
    'est=' + wEst.toFixed(3) + ' real=' + w);
  // 预判点应落在圆上（圆弧外推的性质：终点仍在同一圆上）
  const rErr = Math.abs(Math.hypot(p.x, p.y) - R);
  check('绕圈目标：预判点仍落在目标所在的圆上（< 3px）', rErr < 3,
    'r=' + Math.hypot(p.x, p.y).toFixed(1) + ' want=' + R);
}

// ---- ④ 来回迂回：方向突变时角速度估计必须被钳制（预判不会失控） ----
// 目标突然把速度反向 —— 相邻两帧的速度夹角是 180°，原始 ω 会算出几十 rad/s。
{
  const st = { track: null, omega: 0 };
  const mob = { x: 0, y: 0 };
  const tgt = { x: 300, y: 0, vx: 0, vy: 232 };
  for (let i = 0; i < 10; i++) ctx.hornetAimPoint(mob, st, tgt, 1 / 25);   // 先跑几帧建立速度
  tgt.vy = -232;                                                          // 突然反向
  const p = ctx.hornetAimPoint(mob, st, tgt, 1 / 25);
  check('来回迂回：角速度被钳制在 ±3.5 rad/s', Math.abs(st.omega) <= 3.5 + 1e-9,
    'omega=' + st.omega.toFixed(2));
  // 钳制后圆弧半径 = v/ω ≈ 66px，预判点不会飞到天上
  check('来回迂回：预判点有界（离目标 < 300px）',
    Math.hypot(p.x - tgt.x, p.y - tgt.y) < 300,
    'off=' + Math.hypot(p.x - tgt.x, p.y - tgt.y).toFixed(1));
}

// ---- ⑤ 拦截时间钳制：目标比尾针还快时不能发散 ----
{
  const st = { track: null, omega: 0 };
  const p = ctx.hornetAimPoint({ x: 0, y: 0 }, st, { x: 100, y: 0, vx: 600, vy: 0 }, 1 / 25);
  check('目标比尾针快：预判点有界（不产生 NaN/Infinity）',
    Number.isFinite(p.x) && Number.isFinite(p.y) && Math.hypot(p.x, p.y) < 5000,
    'p=' + p.x.toFixed(1) + ',' + p.y.toFixed(1));
}

console.log('\n结果：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
