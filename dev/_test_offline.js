// 静态托管（python -m http.server）回归：没有账户系统时必须是"管理员权限的测试游客"，
// 且界面上不出现账户按钮。用法：node dev/_test_offline.js
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8095;
const CDP = 9341;
const PAGE = 'http://127.0.0.1:' + PORT + '/';
const PROFILE = path.join(ROOT, 'dev', '_test', 'offline-profile-' + Date.now());
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failed = 0;
function check(name, cond, extra) {
  if (!cond) failed++;
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ('  -> ' + JSON.stringify(extra))));
}

let py = null, chrome = null, ws = null;

async function main() {
  py = spawn('python', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: ROOT, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(PAGE); if (r.ok) break; } catch (e) { /* 还没起来 */ }
    await sleep(200);
  }

  chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + CDP,
    '--user-data-dir=' + PROFILE, '--disable-gpu', '--no-first-run',
    '--window-size=1280,760', PAGE], { stdio: 'ignore' });

  let page = null;
  for (let i = 0; i < 80; i++) {
    try {
      const l = await (await fetch('http://127.0.0.1:' + CDP + '/json/list')).json();
      page = l.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) break;
    } catch (e) { /* 还没起来 */ }
    await sleep(250);
  }
  if (!page) throw new Error('没有拿到页面 target');

  ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const waiters = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); }
  };
  const call = (method, params) => new Promise((res) => {
    const n = ++id;
    waiters.set(n, res);
    ws.send(JSON.stringify({ id: n, method, params: params || {} }));
  });
  await new Promise((r) => { ws.onopen = r; });
  const evalJs = async (expr) => {
    const r = await call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.text);
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  const t0 = Date.now();
  let ok = false;
  while (Date.now() - t0 < 240000) {
    try { if (await evalJs("!!(window.__uiBooted && typeof Account !== 'undefined' && Account.ready)")) { ok = true; break; } } catch (e) { /* 加载中 */ }
    await sleep(400);
  }
  check('静态托管页面能启动', ok, null);
  if (!ok) return;

  const s = await evalJs(`({
    offline: Account.offline,
    admin: Account.isAdmin(),
    btn: !!document.getElementById('accBtn'),
    win: !!document.getElementById('account'),
    dbg: !!window.__debug,
    cmds: Chat._allCommands(),
  })`);
  check('静态托管判定为离线', s.offline === true, s);
  check('离线视为管理员', s.admin === true, s);
  check('静态托管不出账户按钮', s.btn === false && s.win === false, s);
  check('离线调试模式默认开启', s.dbg === true, s);
  check('离线指令提示含管理员指令', s.cmds.indexOf('summon') >= 0 && s.cmds.indexOf('give') >= 0, s.cmds);

  const f3 = await evalJs(`(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F3', code: 'F3', bubbles: true }));
    const on = typeof DebugScreen !== 'undefined' && !!DebugScreen.on;
    if (on) DebugScreen.toggle();
    return on;
  })()`);
  check('离线按 F3 打开调试屏幕', f3 === true, f3);

  // 入服（本地回退 LocalNet）后仍然是管理员。Ready 按钮是连接完成后才出现的，
  // 直接点会在监听器挂上之前就点空，所以先等它真的可点。
  const readyAt = Date.now();
  let ready = false;
  while (Date.now() - readyAt < 60000) {
    try {
      const v = await evalJs("(() => { const b = document.querySelector('#connectBtn'); return !!b && !b.classList.contains('hidden') && !b.disabled; })()");
      if (v) { ready = true; break; }
    } catch (e) { /* ignore */ }
    await sleep(300);
  }
  check('准备页出现 Ready 按钮', ready, null);
  await evalJs("document.querySelector('#connectBtn').click(); true");
  const joined = await (async () => {
    const t = Date.now();
    while (Date.now() - t < 60000) {
      try { if (await evalJs("!!(window.__game && window.__game.joined)")) return true; } catch (e) { /* ignore */ }
      await sleep(400);
    }
    return false;
  })();
  check('静态托管能本地入服', joined, null);
  const j = await evalJs("({local: !!window.__game.netLocal, admin: window.__game.isAdmin(), name: window.__game.player.name})");
  check('本地入服走 LocalNet 且是管理员', j.local === true && j.admin === true, j);

  console.log(failed ? ('\n失败 ' + failed + ' 项') : '\n全部通过');
}

main().catch((e) => { console.error(e); failed++; }).finally(async () => {
  try { if (ws) ws.close(); } catch (e) { /* ignore */ }
  try { chrome.kill(); } catch (e) { /* ignore */ }
  try { py.kill(); } catch (e) { /* ignore */ }
  await sleep(600);
  process.exit(failed ? 1 : 0);
});
