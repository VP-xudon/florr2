// 截图：管理端「玩家详情」大弹窗（改完 UI 后自查布局用）
// 用法：node dev/_shot_modal.js [out.png]
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8093, CDP = 9341;
const OUT = process.argv[2] || path.join(ROOT, 'dev', '_modal_shot.png');
const DB = path.join(ROOT, 'dev', '_test', 'shot.db');
const PASS = 'shot-admin-1234';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  fs.mkdirSync(path.dirname(DB), { recursive: true });
  for (const f of fs.readdirSync(path.dirname(DB))) {
    if (f.startsWith('shot.db')) fs.rmSync(path.join(path.dirname(DB), f), { force: true });
  }
  const srv = spawn(process.execPath, ['server.js', '--port', String(PORT), '--db', DB,
    '--admin-pass', PASS, '--no-restart'], { cwd: ROOT, stdio: 'ignore' });
  for (let i = 0; i < 300; i++) {
    try { const r = await fetch('http://127.0.0.1:' + PORT + '/'); if (r.ok) break; } catch (e) { /* boot */ }
    await sleep(300);
  }
  const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + CDP,
    '--user-data-dir=' + path.join(os.tmpdir(), 'florr-shot-modal-' + Date.now()),
    '--disable-gpu', '--no-first-run', '--window-size=1440,900',
    'http://127.0.0.1:' + PORT + '/'], { stdio: 'ignore' });

  let page = null;
  for (let i = 0; i < 80; i++) {
    try {
      const list = await (await fetch('http://127.0.0.1:' + CDP + '/json/list')).json();
      page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) break;
    } catch (e) { /* boot */ }
    await sleep(250);
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const waiters = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); } };
  const call = (method, params) => new Promise((res) => { const n = ++id; waiters.set(n, res); ws.send(JSON.stringify({ id: n, method, params: params || {} })); });
  await new Promise((r) => { ws.onopen = r; });
  const evalJs = async (expr) => {
    const r = await call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails.text));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const waitFor = async (expr, ms) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (await evalJs(expr)) return true; } catch (e) { /* reloading */ }
      await sleep(300);
    }
    return false;
  };

  if (!await waitFor("!!(typeof Account !== 'undefined' && Account.ready && window.__game)", 240000)) throw new Error('boot timeout');
  await waitFor("!!document.getElementById('connectBtn') && !document.getElementById('connectBtn').classList.contains('hidden')", 120000);

  // 登录管理员
  await evalJs(`(() => {
    document.getElementById('accBtn').click();
    const w = document.getElementById('account');
    w.querySelector('[data-tab="login"]').click();
    w.querySelector('#accLoginName').value = 'Admin';
    w.querySelector('#accLoginPass').value = ${JSON.stringify(PASS)};
    w.querySelector('#accLoginBtn').click();
    return true;
  })()`);
  await waitFor("Account.me && Account.me.isAdmin === true", 30000);
  await waitFor("!!document.getElementById('connectBtn') && !document.getElementById('connectBtn').classList.contains('hidden')", 60000);
  await evalJs("document.getElementById('connectBtn').click(); true");
  await waitFor("window.__game && window.__game.joined === true", 60000);
  await sleep(1200);

  // 打开管理面板 -> 点第一行（Admin）
  await evalJs(`(() => {
    document.getElementById('accBtn').click();
    document.querySelector('#account [data-tab="admin"]').click();
    return true;
  })()`);
  await waitFor("document.querySelectorAll('#accList .acc-item').length >= 1", 15000);
  await evalJs("document.querySelector('#accList .acc-item').click(); true");
  await waitFor("!!document.querySelector('.amodal-lv')", 15000);
  await sleep(600);

  // 往背包里加几张，让左栏不是空的
  await evalJs(`(async () => {
    const cells = Array.from(document.querySelectorAll('.amodal-all .amodal-cell'));
    for (let i = 0; i < 7 && i < cells.length; i++) {
      cells[i].click();
      await new Promise(r => setTimeout(r, 120));
    }
    // 换到 rare 再加两张，让左栏有不同稀有度
    const rb = Array.from(document.querySelectorAll('.amodal-rar')).find(b => b.dataset.rarity === 'rare');
    if (rb) rb.click();
    await new Promise(r => setTimeout(r, 200));
    const c2 = Array.from(document.querySelectorAll('.amodal-all .amodal-cell'));
    for (let i = 0; i < 3 && i < c2.length; i++) { c2[i].click(); await new Promise(r => setTimeout(r, 120)); }
    return true;
  })()`);
  await sleep(900);

  const shot = await call('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
  console.log('saved ' + OUT);

  // 关掉弹窗再拍一张：看管理列表与两栏标签
  await evalJs("document.querySelector('.amodal-x').click(); true");
  await sleep(500);
  const shot2 = await call('Page.captureScreenshot', { format: 'png' });
  const OUT2 = OUT.replace(/\.png$/, '_list.png');
  fs.writeFileSync(OUT2, Buffer.from(shot2.result.data, 'base64'));
  console.log('saved ' + OUT2);
  try { ws.close(); } catch (e) { /* ignore */ }
  try { chrome.kill(); } catch (e) { /* ignore */ }
  try { srv.kill('SIGTERM'); } catch (e) { /* ignore */ }
  await sleep(500);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
