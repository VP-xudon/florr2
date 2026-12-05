// 两窗口都点 Ready：后进的那个接管，先进的那个干净退回准备页（不出现"两个自己"）
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8142;
const CDP = 9442;
const OUT = path.join(ROOT, 'dev', '_shots');
const DB = path.join(ROOT, 'dev', '_test', 'mtjoin.db');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x ? ' -> ' + x : '')); } };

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

const clickReady = `(() => {
  const all = [...document.querySelectorAll('button')];
  const b = all.find(e => /^ready/i.test((e.textContent||'').trim()) && e.offsetParent);
  if (!b) return 'not found';
  b.click();
  return 'clicked';
})()`;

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
    '--user-data-dir=' + path.join(OUT, 'j' + Date.now()), 'about:blank'], { stdio: 'ignore' });

  let ver = null;
  for (let i = 0; i < 60; i++) { try { ver = await (await fetch('http://127.0.0.1:' + CDP + '/json/version')).json(); break; } catch (e) {} await sleep(250); }
  const bws = new WebSocket(ver.webSocketDebuggerUrl);
  let bid = 0; const bw = new Map();
  bws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && bw.has(m.id)) { bw.get(m.id)(m); bw.delete(m.id); } };
  const bcall = (m, p) => new Promise((r) => { const n = ++bid; bw.set(n, r); bws.send(JSON.stringify({ id: n, method: m, params: p || {} })); });
  await new Promise((r) => { bws.onopen = r; });

  const openTab = async (url) => {
    const t = await bcall('Target.createTarget', { url: 'about:blank' });
    const targetId = t.result.targetId;
    let page = null;
    for (let i = 0; i < 40; i++) {
      const list = await (await fetch('http://127.0.0.1:' + CDP + '/json/list')).json();
      page = list.find((x) => x.id === targetId && x.webSocketDebuggerUrl);
      if (page) break;
      await sleep(200);
    }
    const tab = await attach(page.webSocketDebuggerUrl);
    await tab.call('Page.enable'); await tab.call('Runtime.enable');
    await tab.call('Page.navigate', { url });
    await sleep(1500);
    for (let i = 0; i < 120; i++) { if (await tab.ev('window.__uiBooted === true')) break; await sleep(500); }
    await sleep(1200);
    return tab;
  };

  const URL = 'http://127.0.0.1:' + PORT + '/';
  const A = await openTab(URL);
  const B = await openTab(URL);

  console.log('\n[窗口A 先进游戏]');
  ok((await A.ev(clickReady)) === 'clicked', 'A 点击 Ready');
  await sleep(3500);
  const aJoined = await A.ev('!!(window.__game && window.__game.joined)');
  ok(aJoined === true, 'A 已入服');
  const aName = await A.ev('window.__game && window.__game.player && window.__game.player.name');
  console.log('  A 的角色名:', aName);

  console.log('\n[窗口B 随后进游戏]');
  ok((await B.ev(clickReady)) === 'clicked', 'B 点击 Ready');
  await sleep(4500);
  const bJoined = await B.ev('!!(window.__game && window.__game.joined)');
  ok(bJoined === true, 'B 已入服');

  // A 应当被"同 key 接管"踢回准备页，且世界里不能同时有两个自己。
  // 【必须先把 A 切到前台】：后台标签页的 requestAnimationFrame 会被浏览器节流，
  // 收场转场（irisClose）不推进，页面会停在半路 —— 那是测试环境假象，不是产品行为。
  await A.call('Page.bringToFront');
  await sleep(2000);
  const aAfter = await A.ev(`JSON.stringify({
    joined: !!(window.__game && window.__game.joined),
    connectShown: !!(UI && UI._connectShown),
    ban: (() => { const e = document.getElementById('banScreen'); return e ? getComputedStyle(e).display : 'none'; })(),
  })`);
  console.log('  A 状态:', aAfter);
  const S = JSON.parse(aAfter);
  ok(S.joined === false, 'A 已退出世界');
  ok(S.connectShown === true, 'A 回到准备页');
  ok(S.ban === 'none', 'A 没有被误判成封禁');
  await A.shot('mt_a_kicked.png');

  // 世界里只有一个该账户的玩家
  const players = await B.ev(`(() => {
    const list = [];
    if (window.__game && window.__game.player) list.push(window.__game.player.name);
    if (window.__game && window.__game.remotePlayers) for (const v of window.__game.remotePlayers.values()) list.push(v.name);
    return JSON.stringify(list);
  })()`);
  console.log('  B 看到的名字列表:', players);
  const names = JSON.parse(players);
  const dup = names.filter((n) => n === aName).length;
  ok(dup <= 1, '世界里没有两个自己', 'count=' + dup);

  A.close(); B.close(); bws.close();
  chrome.kill(); srv.kill();
  await sleep(600);
  for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) {} }
  console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
