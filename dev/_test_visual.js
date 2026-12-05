// 验证：① 位图卡面铺满、居中、不上移 ② Starowo 改名 ③ 召唤物金色光环
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8200;
const CDP = 9461;
const OUT = path.join(ROOT, 'dev', '_shots');
const DB = path.join(ROOT, 'dev', '_test', 'vis.db');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x ? ' -> ' + x : '')); } };

(async () => {
  fs.mkdirSync(path.dirname(DB), { recursive: true });
  for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) {} }
  const srv = spawn(process.execPath, ['server.js', '--port', String(PORT), '--db', DB], { cwd: ROOT, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try { await fetch('http://127.0.0.1:' + PORT + '/api/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"key":"x"}' }); break; } catch (e) { await sleep(300); }
  }
  const bins = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].filter((p) => fs.existsSync(p));
  const chrome = spawn(bins[0], ['--headless=new', '--disable-gpu', '--hide-scrollbars',
    '--remote-debugging-port=' + CDP, '--window-size=1250,700',
    '--user-data-dir=' + path.join(OUT, 'v' + Date.now()), 'about:blank'], { stdio: 'ignore' });
  let page = null;
  for (let i = 0; i < 60; i++) {
    try { const l = await (await fetch('http://127.0.0.1:' + CDP + '/json/list')).json(); page = l.find((t) => t.type === 'page' && t.webSocketDebuggerUrl); if (page) break; } catch (e) {}
    await sleep(250);
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const w = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && w.has(m.id)) { w.get(m.id)(m); w.delete(m.id); } };
  const call = (m, p) => new Promise((r) => { const n = ++id; w.set(n, r); ws.send(JSON.stringify({ id: n, method: m, params: p || {} })); });
  await new Promise((r) => { ws.onopen = r; });
  const ev = async (x) => {
    const r = await call('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true });
    if (r.result && r.result.exceptionDetails) return 'EXC: ' + JSON.stringify(r.result.exceptionDetails.exception || r.result.exceptionDetails.text);
    return r.result && r.result.result ? r.result.result.value : null;
  };
  const shot = async (n) => { const s = await call('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, n), Buffer.from(s.result.data, 'base64')); };

  await call('Page.enable'); await call('Runtime.enable');
  await call('Page.navigate', { url: 'http://127.0.0.1:' + PORT + '/' });
  await sleep(2000);
  for (let i = 0; i < 140; i++) { if (await ev('window.__uiBooted === true')) break; await sleep(500); }
  await sleep(1500);

  // ---- ① 卡面：位图铺满内板、居中 ----
  console.log('\n[① 位图卡面]');
  const card = await ev(`(() => {
    const t = getPetal(200);
    const cv = CardRenderer.createCard({ svg: 200, rarity: 'common', size: 128 });
    cv.id = 'starowoTestCard';
    document.body.appendChild(cv);
    cv.style.position = 'fixed'; cv.style.left = '20px'; cv.style.top = '120px'; cv.style.zIndex = '9999';
    return JSON.stringify({ name: t.name, slug: t.slug });
  })()`);
  console.log('  type:', card);
  const C = JSON.parse(card);
  ok(C.name === 'Starowo', '名称 = Starowo', C.name);
  ok(C.slug === 'starowo', 'slug 仍是 starowo（i18n 键不变）', C.slug);

  await sleep(1200);
  // 采样卡面：中心应是图片颜色；四角应是卡牌底色（不是图片）
  const px = await ev(`(() => {
    const cv = document.getElementById('starowoTestCard');
    if (!cv) return 'no card';
    const ctx = cv.getContext('2d');
    const W = cv.width;
    const at = (x, y) => { const d = ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data; return [d[0], d[1], d[2], d[3]]; };
    const pad = Math.round(W * 0.09);
    return JSON.stringify({
      W,
      center: at(W / 2, W / 2),
      innerTopLeft: at(pad + 2, pad + 2),
      innerTopRight: at(W - pad - 2, pad + 2),
      innerBottomLeft: at(pad + 2, W - pad - 2),
      outerCorner: at(2, 2),
    });
  })()`);
  console.log('  像素:', px);
  const P = JSON.parse(px);
  // 图片四角应当是"非纯色底板"（图片本身有内容），而卡牌外角是稀有度底色
  const isGreen = (c) => Math.abs(c[0] - 0x6d) < 40 && c[1] > 0x90 && c[2] < 0x90;
  ok(P.center[3] === 255, '中心有内容', P.center.join(','));
  ok(!isGreen(P.innerTopLeft) && !isGreen(P.innerTopRight), '内板左上/右上被图片铺满（不是纯色）',
    P.innerTopLeft.join(',') + ' / ' + P.innerTopRight.join(','));
  ok(!isGreen(P.innerBottomLeft), '内板左下也被图片铺满', P.innerBottomLeft.join(','));
  await shot('vis_card.png');

  // ---- ② 召唤物光环 ----
  console.log('\n[② 召唤物光环]');
  const halo = await ev(`(() => {
    const g = window.__game;
    const SIZE = 120, C = SIZE / 2;
    function draw(list, tOffset) {
      const cv = document.createElement('canvas');
      cv.width = cv.height = SIZE;
      const ctx = cv.getContext('2d');
      // 固定时间基准不方便（_drawSummonHalos 用 performance.now），这里直接调两次看粗细变化
      g._drawSummonHalos(ctx, list);
      return ctx.getImageData(0, 0, SIZE, SIZE).data;
    }
    const mk = (lv, seed, sum) => ({ isSummon: sum !== false, dead: false, x: C, y: C, r: 12, level: lv, seed });
    // 半径外一点：光环应该在 r*1.5 附近
    function ringPixels(data) {
      let n = 0, minR = 999, maxR = -1;
      for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
        const i = (y * SIZE + x) * 4;
        if (data[i + 3] > 10) {
          const d = Math.hypot(x - C, y - C);
          n++; if (d < minR) minR = d; if (d > maxR) maxR = d;
        }
      }
      return { n, minR: Math.round(minR), maxR: Math.round(maxR) };
    }
    const lv1 = ringPixels(draw([mk(1, 7)]));
    const lv20 = ringPixels(draw([mk(20, 7)]));
    const notSummon = ringPixels(draw([mk(1, 7, false)]));
    const two = ringPixels(draw([mk(1, 7), mk(1, 99)]));
    return JSON.stringify({ lv1, lv20, notSummon, two });
  })()`);
  console.log('  光环:', halo);
  const H = JSON.parse(halo);
  ok(H.lv1.n > 0, '光环画出来了', String(H.lv1.n));
  ok(H.lv1.minR >= 14 && H.lv1.maxR <= 24, '半径 ≈ 本体 r×1.5（12→18）', H.lv1.minR + '..' + H.lv1.maxR);
  ok(H.lv20.maxR > H.lv1.maxR, '等级越高光环越大', H.lv1.maxR + ' -> ' + H.lv20.maxR);
  ok(H.notSummon.n === 0, '非召唤物不画光环', String(H.notSummon.n));

  // 粗细随时间变化：两次采样间隔 ~0.4s，环的像素数应当不同
  const thick = await ev(`(async () => {
    const g = window.__game;
    const SIZE = 120, C = SIZE / 2;
    const mob = { isSummon: true, dead: false, x: C, y: C, r: 12, level: 1, seed: 7 };
    function count() {
      const cv = document.createElement('canvas'); cv.width = cv.height = SIZE;
      const ctx = cv.getContext('2d');
      g._drawSummonHalos(ctx, [mob]);
      const d = ctx.getImageData(0, 0, SIZE, SIZE).data;
      let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 10) n++;
      return n;
    }
    const a = count();
    await new Promise(r => setTimeout(r, 420));
    const b = count();
    return JSON.stringify({ a, b });
  })()`);
  console.log('  粗细:', thick);
  const T = JSON.parse(thick);
  ok(T.a !== T.b, '粗细随时间变化（缓慢起伏）', T.a + ' vs ' + T.b);

  console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
  ws.close(); chrome.kill(); srv.kill();
  await sleep(600);
  for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) {} }
  process.exit(fail ? 1 : 0);
})();
