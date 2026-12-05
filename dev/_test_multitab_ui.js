// 多窗口登录状态同步（真浏览器，两个标签页共享 localStorage/key）
//   ① 两窗口拿到同一个账户
//   ② 窗口A 注册 -> 窗口B 自动变成同一个正式号
//   ③ 窗口A 退登 -> 窗口B 自动变成新游客（且与刚才的正式号不同）
//   ④ 两窗口准备页上的玩家名始终一致
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8141;
const CDP = 9441;
const OUT = path.join(ROOT, 'dev', '_shots');
const DB = path.join(ROOT, 'dev', '_test', 'mtui.db');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x ? ' -> ' + x : '')); } };

// 连一个 page target，返回 { ev, shot, close }
async function attach(targetWs) {
  const ws = new WebSocket(targetWs);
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
  return { call, ev, shot, close: () => { try { ws.close(); } catch (e) {} } };
}

(async () => {
  fs.mkdirSync(path.dirname(DB), { recursive: true });
  for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) {} }
  const srv = spawn(process.execPath, ['server.js', '--port', String(PORT), '--db', DB], { cwd: ROOT, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try { await fetch('http://127.0.0.1:' + PORT + '/api/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"key":"x"}' }); break; } catch (e) { await sleep(300); }
  }

  const bins = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].filter((p) => fs.existsSync(p));
  const chrome = spawn(bins[0], ['--headless=new', '--disable-gpu', '--hide-scrollbars',
    '--remote-debugging-port=' + CDP, '--window-size=1200,700',
    '--user-data-dir=' + path.join(OUT, 'mt' + Date.now()), 'about:blank'], { stdio: 'ignore' });

  // 浏览器级 endpoint（用于 Target.createTarget）
  let ver = null;
  for (let i = 0; i < 60; i++) {
    try { ver = await (await fetch('http://127.0.0.1:' + CDP + '/json/version')).json(); break; } catch (e) {}
    await sleep(250);
  }
  const bws = new WebSocket(ver.webSocketDebuggerUrl);
  let bid = 0; const bw = new Map();
  bws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && bw.has(m.id)) { bw.get(m.id)(m); bw.delete(m.id); } };
  const bcall = (m, p) => new Promise((r) => { const n = ++bid; bw.set(n, r); bws.send(JSON.stringify({ id: n, method: m, params: p || {} })); });
  await new Promise((r) => { bws.onopen = r; });

  const openTab = async (url) => {
    const t = await bcall('Target.createTarget', { url: 'about:blank' });
    const targetId = t.result.targetId;
    // 找到这个 target 的 page ws
    let page = null;
    for (let i = 0; i < 40; i++) {
      const list = await (await fetch('http://127.0.0.1:' + CDP + '/json/list')).json();
      page = list.find((x) => x.id === targetId && x.webSocketDebuggerUrl);
      if (page) break;
      await sleep(200);
    }
    const tab = await attach(page.webSocketDebuggerUrl);
    await tab.call('Page.enable');
    await tab.call('Runtime.enable');
    await tab.call('Page.navigate', { url });
    return tab;
  };

  const bootWait = async (tab) => {
    await sleep(1500);
    for (let i = 0; i < 120; i++) {
      if (await tab.ev('window.__uiBooted === true')) break;
      await sleep(500);
    }
    await sleep(1200);
  };

  const URL = 'http://127.0.0.1:' + PORT + '/';
  const A = await openTab(URL);
  await bootWait(A);
  const a1 = await A.ev('JSON.stringify(Account.me)');
  ok(!!a1 && a1 !== 'null', '窗口A 拿到账户', a1);
  const A0 = JSON.parse(a1);

  const B = await openTab(URL);
  await bootWait(B);
  const b1 = await B.ev('JSON.stringify(Account.me)');
  const B0 = JSON.parse(b1);
  ok(B0 && B0.id === A0.id, '窗口B 是同一个账户', A0.id + ' vs ' + (B0 && B0.id));

  // 两窗口准备页名字一致
  const nameA = await A.ev(`(document.querySelector('#connectName')||{}).textContent`);
  const nameB = await B.ev(`(document.querySelector('#connectName')||{}).textContent`);
  ok(!!nameA && nameA === nameB, '准备页玩家名一致', nameA + ' vs ' + nameB);

  // ---- 窗口A 注册 ----
  console.log('\n[窗口A 注册 -> 窗口B 跟随]');
  const uname = 'MT' + (Date.now() % 100000);
  const regRes = await A.ev(`(async () => {
    const r = await Account.register(${JSON.stringify(uname)}, 'pass1234', 'pass1234');
    return JSON.stringify(r);
  })()`);
  ok(/ok":true/.test(regRes || ''), '窗口A 注册成功', regRes);

  await sleep(2500);   // 等广播 + 另一窗口重新鉴权
  const a2 = JSON.parse(await A.ev('JSON.stringify(Account.me)'));
  const b2raw = await B.ev('JSON.stringify(Account.me)');
  const b2 = JSON.parse(b2raw);
  ok(a2 && a2.name === uname, '窗口A 已是新账户', a2 && a2.name);
  ok(b2 && b2.name === uname, '窗口B 自动变成同一账户', b2 && b2.name);
  ok(b2 && b2.id === a2.id, '窗口B 的账户 id 与 A 一致', (b2 && b2.id) + ' vs ' + (a2 && a2.id));
  ok(b2 && b2.kind === 'user', '窗口B 的账户类型也更新了', b2 && b2.kind);

  const nameB2 = await B.ev(`(document.querySelector('#connectName')||{}).textContent`);
  ok(nameB2 === uname, '窗口B 准备页名字同步', nameB2);
  await B.shot('mt_after_register.png');

  // ---- 窗口A 退登 ----
  console.log('\n[窗口A 退登 -> 窗口B 跟随]');
  // 与真实流程一致：AccountUI._logout 退登后会调 _backToStart，
  // 而 _backToStart 在 me 为空时会 refresh 让服务端补一个新游客。
  const loRes = await A.ev(`(async () => {
    const r = await Account.logout();
    if (!Account.me && Account.refresh) await Account.refresh();
    return JSON.stringify(r);
  })()`);
  ok(/ok":true/.test(loRes || ''), '窗口A 退登成功', loRes);
  await sleep(2500);

  const a3 = JSON.parse(await A.ev('JSON.stringify(Account.me)'));
  const b3 = JSON.parse(await B.ev('JSON.stringify(Account.me)'));
  // 退登后两窗口都会被分配新游客（同一个 key -> 同一个游客）
  ok(a3 && a3.kind === 'guest', '窗口A 回到游客', a3 && a3.kind);
  ok(b3 && b3.kind === 'guest', '窗口B 也回到游客', b3 && b3.kind);
  ok(!a3 || a3.id !== a2.id, '窗口A 不再是刚才那个正式号', a3 && a3.id);
  ok(!b3 || b3.id !== a2.id, '窗口B 也不再是刚才那个正式号', b3 && b3.id);

  A.close(); B.close(); bws.close();
  chrome.kill(); srv.kill();
  await sleep(600);
  for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) {} }
  console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
