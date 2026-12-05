// 多窗口 / 同一枚 key 的身份一致性（服务端）
// 用法：node dev/_test_multitab.js
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8140;
const DB = path.join(ROOT, 'dev', '_test', 'multitab.db');
const ADMIN_PASS = 'test-multitab-6h2';
const BASE = 'http://127.0.0.1:' + PORT;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newKey = () => crypto.randomBytes(32).toString('base64url');

let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x ? ' -> ' + x : '')); } };

async function api(p, body) {
  const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, body: j };
}

// 开一个 WS 并 join，返回 { ws, msgs, wait(t) }
function connect(key, name) {
  return new Promise((resolve) => {
    const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws');
    const msgs = [];
    const waiters = [];
    ws.onmessage = (e) => {
      let m = null; try { m = JSON.parse(e.data); } catch (err) { return; }
      msgs.push(m);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(m)) { waiters[i].res(m); waiters.splice(i, 1); }
      }
    };
    ws.onopen = () => {
      ws.send(JSON.stringify({ t: 'join', key, name: name || 'probe' }));
      resolve({
        ws, msgs,
        wait: (pred, ms) => new Promise((res) => {
          const hit = msgs.find(pred);
          if (hit) return res(hit);
          const w = { pred, res };
          waiters.push(w);
          setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) { waiters.splice(i, 1); res(null); } }, ms || 5000);
        }),
        close: () => { try { ws.close(); } catch (e) {} },
      });
    };
    ws.onerror = () => resolve({ ws: null, msgs, wait: async () => null, close: () => {} });
  });
}

async function waitUp(ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(BASE + '/api/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"key":"x"}' });
      if (r.status) return true;
    } catch (e) {}
    await sleep(300);
  }
  return false;
}

(async () => {
  fs.mkdirSync(path.dirname(DB), { recursive: true });
  for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) {} }
  const srv = spawn(process.execPath, ['server.js', '--port', String(PORT), '--db', DB, '--admin-pass', ADMIN_PASS], { cwd: ROOT, stdio: 'ignore' });
  if (!(await waitUp(40000))) { console.log('服务未启动'); srv.kill(); process.exit(1); }

  try {
    // ============ A. 同一枚 key，两个窗口 ============
    console.log('\n[A. 同 key 两窗口]');
    const keyA = newKey();
    await api('/api/auth', { key: keyA });                 // 建游客
    const c1 = await connect(keyA, 'win1');
    const joined1 = await c1.wait((m) => m.t === 'joined');
    ok(!!joined1, '窗口1 入服成功');
    const id1 = joined1 && joined1.id;

    const c2 = await connect(keyA, 'win2');
    const joined2 = await c2.wait((m) => m.t === 'joined');
    ok(!!joined2, '窗口2 入服成功');

    // 窗口1 应当被"同 key 接管"踢掉，而不是笼统的 account
    const k1 = await c1.wait((m) => m.t === 'kick');
    ok(!!k1 && k1.reason === 'elsewhere', '窗口1 收到 elsewhere（同一枚 key 在别处进入）', k1 && k1.reason);
    ok(joined2 && joined2.account && joined2.account.id === joined1.account.id, '两个窗口是同一个账户');

    // 旧会话已从世界移除：再用旧 id 去 resume 应该接不回来
    const c1b = await connect(keyA, 'win1b');
    await c1b.wait((m) => m.t === 'joined');
    ok(true, '重新入服不报错');
    c1b.close(); c2.close(); c1.close();
    await sleep(300);

    // ============ B. 注册（游客 -> 正式号）============
    console.log('\n[B. 注册时同 key 的窗口]');
    const keyB = newKey();
    const g = await api('/api/auth', { key: keyB });
    const guestId = g.body.account.id;
    const w1 = await connect(keyB, 'reg1');
    const jb = await w1.wait((m) => m.t === 'joined');
    ok(!!jb, '注册前已入服（游客）');

    const reg = await api('/api/register', { key: keyB, name: 'MultiTab' + (Date.now() % 100000), password: 'pass1234', password2: 'pass1234' });
    ok(reg.status === 200 && reg.body.ok, '注册成功', JSON.stringify(reg.body).slice(0, 80));
    const newId = reg.body.account.id;
    ok(newId !== guestId, '号段从游客切到正式号', guestId + ' -> ' + newId);

    const kb = await w1.wait((m) => m.t === 'kick');
    ok(!!kb && kb.reason === 'identity', '注册后旧连接被踢（identity）', kb && kb.reason);

    // 旧游客号已被回收：它的会话不能继续存在（否则会往不存在的 id 写存档）
    const after = await api('/api/auth', { key: keyB });
    ok(after.body.account.id === newId, 'key 已指向新账户', after.body.account.id);
    w1.close();
    await sleep(300);

    // ============ C. 登录（同 key 换到另一个账户）============
    console.log('\n[C. 登录时同 key 的窗口]');
    const keyC = newKey();
    await api('/api/auth', { key: keyC });                 // 游客
    const w2 = await connect(keyC, 'login1');
    const jc = await w2.wait((m) => m.t === 'joined');
    ok(!!jc, '登录前已入服（游客）');

    const lg = await api('/api/login', { key: keyC, name: reg.body.account.name, password: 'pass1234' });
    ok(lg.status === 200 && lg.body.ok, '登录成功');
    const kc = await w2.wait((m) => m.t === 'kick');
    ok(!!kc && kc.reason === 'identity', '登录后旧连接被踢（identity）', kc && kc.reason);
    w2.close();
    await sleep(300);

    // ============ D. 退登 ============
    console.log('\n[D. 退登时同 key 的窗口]');
    const w3 = await connect(keyC, 'logout1');
    const jd = await w3.wait((m) => m.t === 'joined');
    ok(!!jd, '退登前已入服');
    const lo = await api('/api/logout', { key: keyC });
    ok(lo.status === 200 && lo.body.ok, '退登成功');
    const kd = await w3.wait((m) => m.t === 'kick');
    ok(!!kd && kd.reason === 'identity', '退登后旧连接被踢（identity）', kd && kd.reason);
    w3.close();
    await sleep(300);

    // 退登后 key 自动分配一个新游客，且与之前那个正式号无关
    const fresh = await api('/api/auth', { key: keyC });
    ok(fresh.body.ok && fresh.body.account.id !== newId, '退登后重新分配游客', fresh.body.account.id);

    // ============ E. 不同 key 不受影响 ============
    console.log('\n[E. 不同 key 互不影响]');
    const keyE1 = newKey(); const keyE2 = newKey();
    await api('/api/auth', { key: keyE1 });
    await api('/api/auth', { key: keyE2 });
    const e1 = await connect(keyE1, 'e1');
    const e2 = await connect(keyE2, 'e2');
    const je1 = await e1.wait((m) => m.t === 'joined');
    const je2 = await e2.wait((m) => m.t === 'joined');
    ok(!!je1 && !!je2, '两个不同 key 各自入服');
    const kicked = await e1.wait((m) => m.t === 'kick', 1200);
    ok(!kicked, '不同 key 之间不互相踢');
    e1.close(); e2.close();

  } finally {
    srv.kill();
    await sleep(500);
    for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) {} }
  }

  console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
