// 安全加固测试：静态路径封锁 / 安全头 / API 入口校验 / 会话凭证 / 装备归属 / rev 冲突。
// 用法：node dev/_test_security.js
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AccountStore } = require('../server/db');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8095;
const DB = path.join(ROOT, 'dev', '_test', 'sec.db');
const ADMIN_PASS = 'sec-admin-7d21';
const BASE = 'http://127.0.0.1:' + PORT;
const WSURL = 'ws://127.0.0.1:' + PORT + '/ws';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newKey = () => crypto.randomBytes(32).toString('base64url');

let srv = null;
let log = '';
let failed = 0;
function check(name, cond, extra) {
  if (!cond) failed++;
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ('  -> ' + JSON.stringify(extra))));
}

async function api(p, body, opts) {
  const o = opts || {};
  const headers = Object.assign({ 'Content-Type': 'application/json' }, o.headers || {});
  const r = await fetch(BASE + p, { method: 'POST', headers, body: JSON.stringify(body) });
  let j = null;
  try { j = await r.json(); } catch (e) { j = null; }
  return { status: r.status, body: j };
}

async function get(p) {
  const r = await fetch(BASE + p, { redirect: 'manual' });
  let text = '';
  try { text = await r.text(); } catch (e) { /* ignore */ }
  return { status: r.status, headers: r.headers, text };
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

// 极简 WS 客户端：可自定义 join 载荷，收集下行事件
function connect(joinPayload) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WSURL);
    const pending = new Map();
    const events = [];
    let nextId = 1;
    let joined = null;
    const c = {
      ws,
      events,
      req(kind, payload) {
        const id = nextId++;
        return new Promise((res, rej) => {
          pending.set(id, { res, rej });
          ws.send(JSON.stringify({ t: 'req', id, kind, payload }));
          setTimeout(() => { if (pending.delete(id)) rej(new Error('timeout ' + kind)); }, 6000);
        });
      },
      send(msg) { ws.send(JSON.stringify(msg)); },
      close() { try { ws.close(); } catch (e) { /* ignore */ } },
      joined: () => joined,
    };
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.t === 'joined') { joined = m; resolve(c); return; }
      if (m.t === 'evt') { (m.evs || [m.ev]).forEach((x) => x && events.push(x)); return; }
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

async function main() {
  fs.mkdirSync(path.dirname(DB), { recursive: true });
  for (const f of [DB, DB + '-wal', DB + '-shm']) fs.rmSync(f, { force: true });
  srv = spawn(process.execPath, ['server.js', '--port', String(PORT), '--db', DB,
    '--admin-pass', ADMIN_PASS, '--no-restart'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', (d) => { log += d.toString(); });
  srv.stderr.on('data', (d) => { log += d.toString(); });
  if (!await waitUp(90000)) throw new Error('服务器没起来：\n' + log);

  // ---------- 1) 静态托管不得泄露数据库与源码 ----------
  const dbGet = await get('/data/online.db');
  check('GET /data/online.db 被拒', dbGet.status === 403, dbGet.status);
  const walGet = await get('/data/online.db-wal');
  check('GET /data/online.db-wal 被拒', walGet.status === 403, walGet.status);
  const devGet = await get('/dev/_test_security.js');
  check('GET /dev/ 下的脚本被拒', devGet.status === 403, devGet.status);
  const gitGet = await get('/.git/config');
  check('GET /.git/config 被拒', gitGet.status === 403, gitGet.status);
  const srvGet = await get('/server/db.js');
  check('GET /server/db.js 被拒', srvGet.status === 403, srvGet.status);
  const idx = await get('/');
  check('GET / 正常', idx.status === 200, idx.status);
  check('首页带 CSP', /default-src 'self'/.test(String(idx.headers.get('content-security-policy') || '')),
    idx.headers.get('content-security-policy'));
  check('首页带 X-Frame-Options: DENY', idx.headers.get('x-frame-options') === 'DENY',
    idx.headers.get('x-frame-options'));
  check('首页带 nosniff', idx.headers.get('x-content-type-options') === 'nosniff',
    idx.headers.get('x-content-type-options'));
  const asset = await get('/js/util.js');
  check('正常静态资源仍可访问', asset.status === 200, asset.status);

  // ---------- 2) API 入口校验 ----------
  const wrongType = await fetch(BASE + '/api/auth', {
    method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{"key":"aaaaaaaaaaaaaaaa"}',
  });
  check('非 JSON Content-Type 被拒', wrongType.status === 415, wrongType.status);
  const evilOrigin = await api('/api/auth', { key: newKey() }, { headers: { Origin: 'http://evil.example' } });
  check('跨站 Origin 被拒', evilOrigin.status === 403, evilOrigin.status);
  const sameOrigin = await api('/api/auth', { key: newKey() },
    { headers: { Origin: BASE } });
  check('同源 Origin 放行', sameOrigin.status === 200 && sameOrigin.body.ok, sameOrigin.status);

  // ---------- 3) 会话凭证（重连不能只靠自增 id） ----------
  const keyA = newKey();
  const authA = await api('/api/auth', { key: keyA });
  const accA = authA.body.account;
  const a = await connect({ t: 'join', key: keyA, name: 'Tester' });
  const sid = a.joined().id;
  const rt = a.joined().rt;
  check('入服下发会话凭证', typeof rt === 'string' && rt.length >= 16, rt);
  // 先断开：只有"掉线保留中"的会话才允许重连（在线会话不能被顶掉）
  a.close();
  await sleep(300);

  const badResume = await connect({ t: 'join', key: keyA, resume: sid, rt: 'x'.repeat(24) });
  check('凭证错误的 resume 不能接回原会话', badResume.joined().resumed === false && badResume.joined().id !== sid,
    badResume.joined());
  badResume.close();
  await sleep(100);

  const goodResume = await connect({ t: 'join', key: keyA, resume: sid, rt });
  check('凭证正确的 resume 能接回原会话', goodResume.joined().resumed === true && goodResume.joined().id === sid,
    goodResume.joined());
  // 接回之后旧凭证作废（每次入服重发）
  check('重连后凭证已轮换', goodResume.joined().rt && goodResume.joined().rt !== rt, goodResume.joined().rt);
  goodResume.close();
  await sleep(100);

  // ---------- 4) 聊天长度上限（超长消息不广播） ----------
  const b = await connect({ t: 'join', key: newKey(), name: 'Listener' });
  const a2 = await connect({ t: 'join', key: keyA, name: 'Tester' });
  a2.send({ t: 'chat', channel: 'local', text: 'x'.repeat(5000) });
  await sleep(400);
  const gotLong = b.events.some((e) => e.kind === 'chat' && typeof e.text === 'string' && e.text.length > 200);
  check('超长聊天不会广播出去', !gotLong, b.events.filter((e) => e.kind === 'chat').length);
  a2.send({ t: 'chat', channel: 'local', text: 'hello' });
  await sleep(400);
  check('正常聊天照常送达', b.events.some((e) => e.kind === 'chat' && e.text === 'hello'), b.events.length);

  // ---------- 5) 装备归属：凭空装备被拒，正常取卡后能装 ----------
  const before = await a2.req('profile');
  const beforeSlots = (before.state.slots || []).map((c) => (c ? c.key + '|' + c.rarity : null));
  // 拿真实卡种做"凭空升档"：把第一张 common 说成 eternal
  const baseKey = (before.state.slots[0] && before.state.slots[0].key) || 'p1';
  const cheat = (before.state.slots || []).slice();
  cheat[0] = { key: baseKey, rarity: 'eternal' };
  a2.send({ t: 'loadout', slots: cheat });
  await sleep(400);
  const afterCheat = await a2.req('profile');
  const cheatSlots = (afterCheat.state.slots || []).map((c) => (c ? c.key + '|' + c.rarity : null));
  check('凭空装备 eternal 被拒（装备未变）',
    JSON.stringify(cheatSlots) === JSON.stringify(beforeSlots), { beforeSlots, cheatSlots });

  // 正常路径：管理端发一张卡（服务端唯一允许凭空加数的入口）-> take -> 装备
  const adminKey = newKey();
  await api('/api/login', { key: adminKey, name: 'Admin', password: ADMIN_PASS });
  const invKey = baseKey + '|common';
  await api('/api/admin/inventory', {
    key: adminKey, id: accA.id, op: 'add', petal: baseKey, rarity: 'common', n: 1,
  });
  await sleep(500);
  const inv0 = await a2.req('inv', { op: 'get' });
  check('管理端发卡进了在线会话的背包', (inv0.inventory[invKey] || 0) >= 1, inv0.inventory);
  if ((inv0.inventory[invKey] || 0) >= 1) {
    await a2.req('inv', { op: 'take', key: invKey, n: 1 });
    const bar = invKey.indexOf('|');
    const slotCard = { key: invKey.slice(0, bar), rarity: invKey.slice(bar + 1) };
    const slots = (afterCheat.state.slots || []).slice();
    slots[slots.length - 1] = slotCard;
    a2.send({ t: 'loadout', slots });
    await sleep(400);
    const afterOk = await a2.req('profile');
    const okSlots = (afterOk.state.slots || []).map((c) => (c ? c.key + '|' + c.rarity : null));
    check('取卡后装备同一张卡被接受', okSlots[okSlots.length - 1] === invKey, { okSlots, invKey });
  } else {
    check('取卡后装备同一张卡被接受（跳过：背包为空）', false, inv0.inventory);
  }

  // 客户端不能自己发 add 造卡
  const forge = await a2.req('inv', { op: 'add', key: baseKey + '|eternal', n: 99 }).catch((e) => ({ error: String(e.message) }));
  check('客户端 add 不能凭空造卡', !!(forge && forge.error), forge);
  const invAfterForge = await a2.req('inv', { op: 'get' });
  check('凭空造出来的卡没有进背包', !invAfterForge.inventory[baseKey + '|eternal'], invAfterForge.inventory);

  // ---------- 6) rev 冲突：库被外部改过 -> 以库为准 ----------
  const ext = new AccountStore(DB).open({ adminPass: ADMIN_PASS });
  const st = ext.loadState(accA.id);
  ext.saveState(accA.id, st.state, 77, st.xp);      // 无条件写 = rev+1
  ext.close();
  // 触发一次写穿（take 一张卡），应当撞上 rev 冲突并回读库
  await a2.req('inv', { op: 'take', key: invKey, n: 1 }).catch(() => null);
  await sleep(600);
  const afterConflict = await a2.req('profile');
  check('库被外部改过后以库为准（等级变成 77）', afterConflict.level === 77, afterConflict.level);
  check('服务端记录了 rev 冲突', /rev 冲突/.test(log), log.slice(-400));

  // ---------- 7) 密码策略 ----------
  const regWeak = await api('/api/register', {
    key: keyA, name: 'WeakPassUser', password: 'abc123', password2: 'abc123',
  });
  check('6 位密码被拒（最短 8 位）', regWeak.status === 400 && regWeak.body.error === 'pass_len', regWeak.body);

  a.close(); a2.close(); b.close();
}

main().then(() => {
  if (srv) srv.kill();
  console.log(failed ? ('\n有 ' + failed + ' 项失败') : '\n全部通过');
  process.exit(failed ? 1 : 0);
}).catch((e) => {
  console.error(e && e.stack || e);
  if (srv) srv.kill();
  process.exit(1);
});
