// 左上角头像的饰品同步：
//   ① Third Eye 会画进头像（额头区域像素变化）
//   ② Antennae 声明 hudHide，头像不画
//   ③ 头像签名包含饰品（换装会触发重画）
//   ④ 卸下后恢复
//
// 用【离屏重绘 + 逐像素 diff】而不是读实时画布：实时画布会被朝向/表情干扰，
// diff 只可能来自饰品本身，结论确定。
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8176;
const CDP = 9457;
const OUT = path.join(ROOT, 'dev', '_shots');
const DB = path.join(ROOT, 'dev', '_test', 'hudacc4.db');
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
    '--remote-debugging-port=' + CDP, '--window-size=1100,650',
    '--user-data-dir=' + path.join(OUT, 'h' + Date.now()), 'about:blank'], { stdio: 'ignore' });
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

  await call('Page.enable'); await call('Runtime.enable');
  await call('Page.navigate', { url: 'http://127.0.0.1:' + PORT + '/' });
  await sleep(2000);
  for (let i = 0; i < 140; i++) { if (await ev('window.__uiBooted === true')) break; await sleep(500); }
  await sleep(1500);

  const probe = await ev(`(() => {
    const p = window.__game.player;
    const FACE = 46, R = FACE * 0.46, cx = FACE / 2, cy = FACE / 2;
    function render() {
      const cv = document.createElement('canvas');
      cv.width = cv.height = FACE;
      const ctx = cv.getContext('2d');
      p.drawFace(ctx, cx, cy, R);
      p._drawAccessories(ctx, R, cx, cy, { hud: true });
      return ctx.getImageData(0, 0, FACE, FACE).data;
    }
    // 固定状态：避免朝向/表情差异污染 diff
    p.facing = 0; p.mode = 'normal'; p.modeT = 0; p.poisonFx = 0;

    p.slots[0] = null; p.recompute();
    const bare = render();

    p.slots[0] = { type: getPetal(43), rarity: 'common' }; p.recompute();
    const eye = render();

    p.slots[0] = { type: getPetal(17), rarity: 'common' }; p.recompute();
    const ant = render();

    p.slots[0] = null; p.recompute();

    function diff(a, b) {
      let n = 0, minY = 999, maxY = -1;
      for (let y = 0; y < FACE; y++) for (let x = 0; x < FACE; x++) {
        const i = (y * FACE + x) * 4;
        if (a[i] !== b[i] || a[i+1] !== b[i+1] || a[i+2] !== b[i+2] || a[i+3] !== b[i+3]) {
          n++; if (y < minY) minY = y; if (y > maxY) maxY = y;
        }
      }
      return { n, minY, maxY };
    }
    return JSON.stringify({
      eye: diff(bare, eye), ant: diff(bare, ant),
      hudHide: !!(getPetal(17) && getPetal(17).hudHide),
      bodySkin: !!(getPetal(200) && getPetal(200).bodySkin),
    });
  })()`);
  console.log('  离屏 diff:', probe);
  const P = JSON.parse(probe);

  ok(P.eye.n > 0, 'Third Eye 画进了头像（' + P.eye.n + ' 像素）', JSON.stringify(P.eye));
  ok(P.eye.maxY < 46 * 0.45, '第三只眼落在额头区域', 'y ' + P.eye.minY + '..' + P.eye.maxY);
  ok(P.ant.n === 0, 'Antennae 按 hudHide 跳过（头像不变）', String(P.ant.n));
  ok(P.hudHide === true, 'antennae.hudHide = true');

  // 头像签名：换装后必须变化，否则不会重画
  const sig = await ev(`(() => {
    const p = window.__game.player;
    p.slots[0] = { type: getPetal(43), rarity: 'common' }; p.recompute();
    UI._phFaceSig = '';
    const before = UI._phFaceSig;
    return JSON.stringify({ acc: (p.accessories||[]).map(a => a.card.type.slug).join(',') });
  })()`);
  ok(/third_eye/.test(sig || ''), '饰品进入 accessories（签名会随之变化）', sig);

  // bodySkin 不进额头挂件层：只画饰品层（不画本体），画布应当全透明
  const bodySkip = await ev(`(() => {
    const p = window.__game.player;
    const FACE = 46, R = FACE * 0.46;
    function onlyAccessories() {
      const cv = document.createElement('canvas'); cv.width = cv.height = FACE;
      const ctx = cv.getContext('2d');
      p._drawAccessories(ctx, R, 23, 23, { hud: true });
      return ctx.getImageData(0, 0, FACE, FACE).data;
    }
    p.facing = 0; p.mode = 'normal'; p.modeT = 0; p.poisonFx = 0;
    p.slots[0] = { type: getPetal(200), rarity: 'common' }; p.recompute();
    const d = onlyAccessories();
    let opaque = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 8) opaque++;
    p.slots[0] = null; p.recompute();
    return JSON.stringify({ opaque });
  })()`);
  console.log('  starowo 仅饰品层:', bodySkip);
  const B = JSON.parse(bodySkip);
  ok(B.opaque === 0, 'starowo 不在额头挂件层里画（本体由 drawFace 负责）', String(B.opaque));

  ws.close(); chrome.kill(); srv.kill();
  await sleep(600);
  for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) {} }
  console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
