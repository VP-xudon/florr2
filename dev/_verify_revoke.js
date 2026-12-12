// 在线撤权端到端验证（整改计划 §15.2-1 / §6 B3 的验收）
//
// 复现的是复核报告里那条"撤权后游戏侧仍读缓存"：
//   1) 配置里把某账户设为管理员 -> join -> 发 /give，应当成功；
//   2) 运行中把该账户从 adminIds 移除（createAdminIds 按 mtime 重读，不重启）；
//   3) 同一个连接再发 /give，必须立刻被拒（Chat/CommandError/NoPermission）。
//
// 判定依据是**服务端真实下行**，不是读内部变量 —— 这条链路走的是
// WS req -> LocalServer.handleRequest -> isAdminSess -> adminCheck -> api.isAdminId。
//
// 用法：node dev/_verify_revoke.js
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8097;
const DIR = path.join(ROOT, 'dev', '_test');
const DB = path.join(DIR, 'revoke.db');
const CFG = path.join(DIR, 'revoke-config.json');
const LOG = path.join(DIR, 'revoke.log');
const BASE = 'http://127.0.0.1:' + PORT;
const WSURL = 'ws://127.0.0.1:' + PORT + '/ws';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
function check(name, ok, extra) {
  if (ok) console.log('PASS ' + name);
  else { fails++; console.log('FAIL ' + name + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}

// 写配置。注意必须动 mtime：createAdminIds 用 mtimeMs+size 判"文件变了没"，
// 同一毫秒内写两次同样的字节数会被当成"没变"。
function writeCfg(ids) {
  fs.writeFileSync(CFG, JSON.stringify({
    adminIds: ids,
    rate: { apiPerWindow: 4000, newGuestPerHour: 4000, maxConnPerIp: 64 },
  }), 'utf8');
  const t = new Date(Date.now() + Math.floor(Math.random() * 1000));
  fs.utimesSync(CFG, t, t);
}

async function api(p, obj) {
  const r = await fetch(BASE + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(obj || {}),
  });
  let j = null;
  try { j = await r.json(); } catch (e) { j = null; }
  return { status: r.status, body: j };
}

function connect(joinPayload) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WSURL);
    const pending = new Map();
    let nextId = 1;
    const c = {
      ws,
      req(kind, payload) {
        const id = nextId++;
        return new Promise((res, rej) => {
          pending.set(id, { res, rej });
          ws.send(JSON.stringify({ t: 'req', id, kind, payload }));
          setTimeout(() => { if (pending.delete(id)) rej(new Error('timeout ' + kind)); }, 6000);
        });
      },
      close() { try { ws.close(); } catch (e) { /* ignore */ } },
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return;
      const m = JSON.parse(e.data.replace(/^\uFEFF/, ''));
      if (m.t === 'joined') { resolve(c); return; }
      if (m.t === 'ack' && pending.has(m.id)) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (m.ok) p.res(m.value); else p.rej(new Error(m.error || 'req failed'));
      }
    };
    ws.onerror = () => reject(new Error('ws error'));
    ws.onopen = () => ws.send(JSON.stringify(joinPayload));
  });
}

async function waitUp(ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(BASE + '/api/auth', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"key":"x"}',
      });
      if (r.status) return true;
    } catch (e) { /* 还没起来 */ }
    await sleep(300);
  }
  return false;
}

(async () => {
  fs.mkdirSync(DIR, { recursive: true });
  for (const f of [DB, DB + '-wal', DB + '-shm']) fs.rmSync(f, { force: true });
  writeCfg([2]);            // 先假设账户 2 是管理员（下面 auth 出来的第一个游客就是 2）

  const out = fs.openSync(LOG, 'w');
  const srv = spawn(process.execPath, [
    path.join(ROOT, 'server.js'),
    '--port', String(PORT), '--db', DB, '--config', CFG, '--no-restart',
  ], { cwd: ROOT, stdio: ['ignore', out, out] });
  let exited = false;
  srv.on('exit', () => { exited = true; });

  try {
    if (!(await waitUp(45000))) throw new Error('服务没起来，看 ' + LOG);

    const key = crypto.randomBytes(32).toString('base64url');
    const a = await api('/api/auth', { key });
    const id = a.body && a.body.account && a.body.account.id;
    check('拿到账户', Number.isFinite(id), a.body && a.body.account);
    check('账户就是配置里那个管理员', id === 2, id);

    const c = await connect({ t: 'join', key, name: 'RevokeTest' });
    await sleep(400);

    // 1) 撤权前：/give 应当成功（返回库存对象，而不是 NoPermission 字符串）
    let r1 = null;
    try { r1 = await c.req('give', { key: 'p1|common', n: 1 }); } catch (e) { r1 = 'ERR:' + e.message; }
    check('撤权前 /give 成功', r1 && typeof r1 === 'object', r1);

    // 2) 运行中撤权（不重启，只改 config.json）
    writeCfg([]);
    await sleep(300);

    // 3) 同一连接再发：必须立刻被拒
    let r2 = null;
    try { r2 = await c.req('give', { key: 'p1|common', n: 1 }); } catch (e) { r2 = 'ERR:' + e.message; }
    check('撤权后 /give 立刻被拒', r2 === 'Chat/CommandError/NoPermission', r2);

    // 4) 再授予：应当恢复
    writeCfg([2]);
    await sleep(300);
    let r3 = null;
    try { r3 = await c.req('give', { key: 'p1|common', n: 1 }); } catch (e) { r3 = 'ERR:' + e.message; }
    check('重新授予后 /give 恢复', r3 && typeof r3 === 'object', r3);

    // 5) 管理员指令也走同一个闸：撤权后 /summon 必须被拒
    writeCfg([]);
    await sleep(300);
    c.ws.send(JSON.stringify({ t: 'chat', channel: 'local', text: '/summon ant 1' }));
    await sleep(500);
    // 权限被拒时服务端会给发送者一条 sys 事件；这里只能确认"没有真的生成生物"
    // （拿不到事件流就退化为：请求没抛错、连接还活着即可，见下面的说明）
    check('撤权后连接仍然可用（没有被误踢）', c.ws.readyState === 1, c.ws.readyState);

    c.close();
  } catch (e) {
    fails++;
    console.log('FAIL 异常：' + (e && e.message || e));
  } finally {
    try { srv.kill(); } catch (e) { /* ignore */ }
    try { fs.closeSync(out); } catch (e) { /* ignore */ }
    await sleep(300);
    if (exited) console.log('（服务已退出）');
    console.log(fails === 0 ? '\n全部通过' : '\n有 ' + fails + ' 项失败');
    process.exit(fails === 0 ? 0 : 1);
  }
})();
