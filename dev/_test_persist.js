// 存档往返测试：装备/背包/等级经服务端落库后，重新入服能否原样还原。
// 重点覆盖"把花瓣全卸了再进游戏不能白送初始花瓣"。
// 用法：node dev/_test_persist.js
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8094;
const DB = path.join(ROOT, 'dev', '_test', 'persist.db');
const ADMIN_PASS = 'persist-admin-31c7';
const BASE = 'http://127.0.0.1:' + PORT;
const WSURL = 'ws://127.0.0.1:' + PORT + '/ws';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newKey = () => crypto.randomBytes(32).toString('base64url');

let srv = null;
let failed = 0;
function check(name, cond, extra) {
  if (!cond) failed++;
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ('  -> ' + JSON.stringify(extra))));
}

async function api(p, body) {
  const r = await fetch(BASE + p, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  let j = null;
  try { j = await r.json(); } catch (e) { j = null; }
  return { status: r.status, body: j };
}

// 极简客户端：只实现 join / send / req 三件事，够验证协议层与持久化。
function connect(key) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WSURL);
    const pending = new Map();
    let nextId = 1;
    let joined = null;
    const c = {
      ws,
      req(kind, payload) {
        const id = nextId++;
        return new Promise((res, rej) => {
          pending.set(id, { res, rej });
          ws.send(JSON.stringify({ t: 'req', id, kind, payload }));
          setTimeout(() => { if (pending.delete(id)) rej(new Error('timeout ' + kind)); }, 5000);
        });
      },
      send(msg) { ws.send(JSON.stringify(msg)); },
      close() { try { ws.close(); } catch (e) { /* ignore */ } },
      joined: () => joined,
    };
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.t === 'joined') { joined = m; resolve(c); return; }
      if (m.t === 'ack' && pending.has(m.id)) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (m.ok) p.res(m.value); else p.rej(new Error(m.error || 'req failed'));
      }
    };
    ws.onerror = (e) => reject(new Error('ws error'));
    ws.onopen = () => ws.send(JSON.stringify({ t: 'join', key }));
  });
}

async function waitUp(ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { const r = await fetch(BASE + '/api/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"key":"probe"}' }); if (r.status) return true; } catch (e) { /* 还没起来 */ }
    await sleep(300);
  }
  return false;
}

async function main() {
  fs.mkdirSync(path.dirname(DB), { recursive: true });
  for (const f of [DB, DB + "-wal", DB + "-shm"]) fs.rmSync(f, { force: true });
  srv = spawn(process.execPath, ['server.js', '--port', String(PORT), '--db', DB, '--admin-pass', ADMIN_PASS, '--no-restart'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  srv.stdout.on('data', (d) => { log += d.toString(); });
  srv.stderr.on('data', (d) => { log += d.toString(); });
  if (!await waitUp(90000)) throw new Error('服务器没起来：\n' + log);

  const key = newKey();
  const auth = await api('/api/auth', { key });
  check('新 key 得到游客账户', auth.body && auth.body.ok && auth.body.account.kind === 'guest', auth.body);

  // 1) 入服 -> 服务端给初始花瓣
  let c = await connect(key);
  let prof = await c.req('profile');
  check('入服能拿到账户摘要', !!prof && prof.accountId === auth.body.account.id, prof && prof.accountId);
  const starters = (prof.state && prof.state.slots) || [];
  check('新账户有初始花瓣', starters.filter(Boolean).length === 5, starters);
  // 用服务端自己给出的 key 做后续断言：花瓣的 type.key 不一定等于它的 slug
  const PETAL = starters[0].key;
  c.close();
  await sleep(800);

  // 2) 装备换成一张 rare 花瓣 -> 落库 -> 重新入服应还原
  //    先由管理端发一张 rare 进背包，再 take + 上行装备 —— 与游戏里的真实流程一致
  //    （服务端不允许凭空装备一张自己没有的卡）
  const adminKey = newKey();
  await api('/api/login', { key: adminKey, name: 'Admin', password: ADMIN_PASS });
  const id = auth.body.account.id;
  await api('/api/admin/inventory', { key: adminKey, id, op: 'add', petal: PETAL, rarity: 'rare', n: 1 });
  c = await connect(key);
  await c.req('inv', { op: 'take', key: PETAL + '|rare', n: 1 });
  c.send({ t: 'loadout', hold: 0, slots: [{ key: PETAL, rarity: 'rare' }, null, null, null, null] });
  await sleep(600);
  prof = await c.req('profile');
  await sleep(2000);
  c.close();
  await sleep(800);

  c = await connect(key);
  prof = await c.req('profile');
  const s2 = prof.state.slots;
  check('重新入服还原装备', s2[0] && s2[0].key === PETAL && s2[0].rarity === 'rare', s2);
  check('其余槽位保持为空', s2.slice(1).every((x) => x === null), s2);

  // 2b) 副槽（临时存储）同样要落库；主槽 -> 副槽 属于"搬家"，不能把卡重复退进背包
  c.send({
    t: 'loadout', hold: 0,
    slots: [null, null, null, null, null],
    subSlots: [{ key: PETAL, rarity: 'rare' }, null, null, null, null],
  });
  await sleep(900);
  prof = await c.req('profile');
  check('主槽 -> 副槽 不会把卡退进背包', !prof.state.inventory[PETAL + '|rare'], prof.state.inventory);
  c.close();
  await sleep(800);
  c = await connect(key);
  prof = await c.req('profile');
  check('副槽内容跨会话保留',
    !!(prof.state.subSlots[0] && prof.state.subSlots[0].rarity === 'rare'), prof.state.subSlots);

  // 3) 全部卸空 -> 落库 -> 重新入服必须还是空的（不能白送初始花瓣）
  c.send({ t: 'loadout', hold: 0, slots: [null, null, null, null, null], subSlots: [null, null, null, null, null] });
  await sleep(2500);
  c.close();
  await sleep(800);

  c = await connect(key);
  prof = await c.req('profile');
  const s3 = prof.state.slots;
  check('卸空装备后不会被初始花瓣覆盖', s3.every((x) => x === null), s3);

  // 4) 背包同理：管理员发 5 张 -> 入服能看到；清空后不会复活
  const INV = PETAL + '|super';
  const addInv = await api('/api/admin/inventory', { key: adminKey, id, op: 'add', petal: PETAL, rarity: 'super', n: 3 });
  await sleep(300);
  c.close();
  await sleep(800);
  c = await connect(key);
  prof = await c.req('profile');
  check('管理员发放的物品入服可见', prof.state.inventory[INV] === 3, prof.state.inventory);
  await api('/api/admin/inventory', { key: adminKey, id, op: 'clear' });
  await sleep(300);
  c.close();
  await sleep(800);
  c = await connect(key);
  prof = await c.req('profile');
  check('清空背包后不会复活', Object.keys(prof.state.inventory).length === 0, prof.state.inventory);

  // 5) 管理员改等级 -> 重新入服保留
  const upd = await api('/api/admin/update', { key: adminKey, id, patch: { level: 37, xp: 123 } });
  c.close();
  await sleep(800);
  c = await connect(key);
  prof = await c.req('profile');
  check('等级经验跨会话保留', prof.level === 37 && prof.xp === 123, { level: prof.level, xp: prof.xp });
  c.close();

  console.log(failed ? ('\n失败 ' + failed + ' 项') : '\n全部通过');
}

main().catch((e) => { console.error(e); failed++; }).finally(async () => {
  try { srv.kill('SIGTERM'); } catch (e) { /* ignore */ }
  await sleep(600);
  process.exit(failed ? 1 : 0);
});
