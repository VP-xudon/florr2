// IP 封禁的两个边界：① WebSocket 握手前就拒绝 ② --unban-ip 停服解封
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8120;
const DB = path.join(ROOT, 'dev', '_test', 'ipws.db');
const ADMIN_PASS = 'test-ip-ws-8q4';
const BASE = 'http://127.0.0.1:' + PORT;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x ? ' -> ' + x : '')); } };

async function api(p, body, headers) {
  const r = await fetch(BASE + p, {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
    body: JSON.stringify(body),
  });
  let j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, body: j };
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

// 手工发 WebSocket 升级请求（带自定义头），看服务端是 101 还是 403
function wsUpgrade(ip) {
  return new Promise((resolve) => {
    const s = net.connect(PORT, '127.0.0.1', () => {
      s.write(
        'GET /ws HTTP/1.1\r\n' +
        'Host: 127.0.0.1:' + PORT + '\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Key: ' + crypto.randomBytes(16).toString('base64') + '\r\n' +
        'Sec-WebSocket-Version: 13\r\n' +
        'X-Forwarded-For: ' + ip + '\r\n' +
        '\r\n'
      );
    });
    let buf = '';
    const done = (v) => { try { s.destroy(); } catch (e) {} resolve(v); };
    s.setTimeout(4000, () => done({ timeout: true }));
    s.on('data', (d) => {
      buf += d.toString('latin1');
      if (buf.indexOf('\r\n\r\n') >= 0) done({ head: buf.split('\r\n')[0] });
    });
    s.on('error', () => done({ err: true }));
    s.on('close', () => done({ head: buf.split('\r\n')[0] || 'closed' }));
  });
}

(async () => {
  fs.mkdirSync(path.dirname(DB), { recursive: true });
  for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) {} }

  let srv = spawn(process.execPath, ['server.js', '--port', String(PORT), '--db', DB, '--admin-pass', ADMIN_PASS], { cwd: ROOT, stdio: 'ignore' });
  if (!(await waitUp(30000))) { console.log('服务未启动'); srv.kill(); process.exit(1); }

  try {
    const adminKey = crypto.randomBytes(32).toString('base64url');
    await api('/api/auth', { key: adminKey });
    await api('/api/login', { key: adminKey, name: 'Admin', password: ADMIN_PASS });

    // 未封禁的 IP 能升级
    let u = await wsUpgrade('198.51.100.1');
    ok(/101/.test(u.head || ''), '未封禁 IP 的 WS 握手成功', u.head);

    // 封禁后握手被拒
    await api('/api/admin/banip', { key: adminKey, ip: '198.51.100.1' });
    u = await wsUpgrade('198.51.100.1');
    ok(/403/.test(u.head || ''), '被封 IP 的 WS 握手被拒（升级前就挡）', u.head);

    // 其它 IP 不受影响
    u = await wsUpgrade('198.51.100.2');
    ok(/101/.test(u.head || ''), '其它 IP 握手正常', u.head);

    // 停服 -> 用 --unban-ip 解封
    srv.kill();
    await sleep(1200);
    srv = spawn(process.execPath, ['server.js', '--port', String(PORT), '--db', DB, '--admin-pass', ADMIN_PASS,
      '--unban-ip', '198.51.100.1'], { cwd: ROOT, stdio: 'ignore' });
    if (!(await waitUp(30000))) { console.log('重启失败'); srv.kill(); process.exit(1); }

    u = await wsUpgrade('198.51.100.1');
    ok(/101/.test(u.head || ''), '--unban-ip 生效：该 IP 恢复握手', u.head);

  } finally {
    srv.kill();
    await sleep(500);
    for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) {} }
  }

  console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
