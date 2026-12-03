// 账户体系端到端测试（服务端 API + 持久化），不依赖浏览器。
// 用法：node dev/_test_accounts.js
// 会临时起一个 server.js（独立端口 + 临时数据库），跑完自动清理。
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8091;
const DB = path.join(ROOT, 'dev', '_test', 'accounts.db');
const ADMIN_PASS = 'test-admin-9f3a';
const BASE = 'http://127.0.0.1:' + PORT;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newKey = () => crypto.randomBytes(32).toString('base64url');

async function api(p, body) {
  const r = await fetch(BASE + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let j = null;
  try { j = await r.json(); } catch (e) { j = null; }
  return { status: r.status, body: j };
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

let srv = null;
let failed = 0;
function check(name, cond, extra) {
  if (!cond) failed++;
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ('  -> ' + JSON.stringify(extra))));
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

  // 1) 新 key -> 游客（号段 2..9999 内随机取号）
  const keyA = newKey();
  const a1 = await api('/api/auth', { key: keyA });
  const gid = a1.body && a1.body.account ? a1.body.account.id : -1;
  check('首次鉴权创建游客', a1.body && a1.body.ok && a1.body.isNew === true, a1);
  check('游客号落在 2..9999 号段且名字跟随 id',
    gid >= 2 && gid <= 9999 && a1.body.account.name === 'Guest #' + String(gid).padStart(4, '0'), a1.body);
  check('游客不是管理员', a1.body.account.isAdmin === false, a1.body.account);

  // 2) 同一个 key 再鉴权：还是同一个账户
  const a2 = await api('/api/auth', { key: keyA });
  check('同 key 复用账户', a2.body.account.id === gid && a2.body.isNew === false, a2.body);

  // 3) 注册：游客 -> 正式号段 10000
  const reg = await api('/api/register', { key: keyA, name: 'Alice', password: 'pass1234', password2: 'pass1234' });
  check('注册成功', reg.body && reg.body.ok && reg.body.account.id === 10000, reg.body);
  check('注册后名字生效', reg.body.account.name === 'Alice', reg.body.account);
  check('注册后变成正式账户', reg.body.account.kind === 'user', reg.body.account);

  // 4) 重名注册被拒（换一个新 key 的游客来试）
  const keyB = newKey();
  await api('/api/auth', { key: keyB });
  const dup = await api('/api/register', { key: keyB, name: 'alice', password: 'pass1234', password2: 'pass1234' });
  check('重名注册被拒（大小写不敏感）', dup.status === 400 && dup.body.error === 'name_taken', dup);

  // 5) 密码不一致
  const mismatch = await api('/api/register', { key: keyB, name: 'Bob', password: 'pass1234', password2: 'pass12345' });
  check('两次密码不一致被拒', mismatch.body.error === 'pass_mismatch', mismatch);

  // 6) 游客名/管理员名保留
  const reserved = await api('/api/register', { key: keyB, name: 'Guest #0007', password: 'pass1234', password2: 'pass1234' });
  check('不能伪装成游客名', reserved.body.error === 'name_reserved', reserved);
  const reserved2 = await api('/api/register', { key: keyB, name: 'Admin', password: 'pass1234', password2: 'pass1234' });
  check('不能占用 Admin 名', reserved2.body.error === 'name_reserved', reserved2);

  // 7) 注册 Bob（用 keyB 的游客号）
  const regB = await api('/api/register', { key: keyB, name: 'Bob', password: 'pass1234', password2: 'pass1234' });
  check('第二个正式账户 id=10001', regB.body.account.id === 10001, regB.body);

  // 8) 异地登录：新 key + 名字密码 -> 同一个账户
  const keyC = newKey();
  const login = await api('/api/login', { key: keyC, name: 'Alice', password: 'pass1234' });
  check('异地登录成功', login.body.ok && login.body.account.id === 10000, login.body);
  const aC = await api('/api/auth', { key: keyC });
  check('新 key 已绑定到 Alice', aC.body.account.id === 10000 && aC.body.isNew === false, aC.body);

  // 9) 密码错误
  const bad = await api('/api/login', { key: newKey(), name: 'Alice', password: 'wrong-pass' });
  check('密码错误被拒', bad.status === 401 && bad.body.error === 'bad_login', bad);
  const noUser = await api('/api/login', { key: newKey(), name: 'Nobody', password: 'wrong-pass' });
  check('不存在的用户返回同一错误码', noUser.body.error === 'bad_login', noUser);

  // 10) 退登：key 失效，再 auth 变成新游客
  const out = await api('/api/logout', { key: keyC });
  check('退登成功', out.body.ok === true, out.body);
  const afterOut = await api('/api/auth', { key: keyC });
  check('退登后旧 key 不再是 Alice', afterOut.body.account.id !== 10000, afterOut.body);

  // 11) 管理员接口：非管理员 403
  const forbidden = await api('/api/admin/list', { key: keyA });
  check('非管理员访问管理接口被拒', forbidden.status === 403 && forbidden.body.error === 'no_permission', forbidden);

  // 12) 管理员登录 + 列表
  const adminKey = newKey();
  const adminLogin = await api('/api/login', { key: adminKey, name: 'Admin', password: ADMIN_PASS });
  check('内置管理员可登录', adminLogin.body.ok && adminLogin.body.account.isAdmin === true, adminLogin.body);
  const list = await api('/api/admin/list', { key: adminKey });
  check('管理接口能列出账户', list.body.ok && list.body.total >= 3, list.body && list.body.total);
  check('列表带在线状态与统计', !!list.body.stats && list.body.rows.every((r) => 'online' in r), list.body.stats);

  // 13) 管理员改等级 / 加背包
  const upd = await api('/api/admin/update', { key: adminKey, id: 10000, patch: { level: 42, xp: 777 } });
  check('管理员改等级成功', upd.body.ok && upd.body.account.level === 42, upd.body);
  const inv = await api('/api/admin/inventory', { key: adminKey, id: 10000, op: 'add', petal: 'basic', rarity: 'super', n: 5 });
  check('管理员发背包物品成功', inv.body.ok && inv.body.inventory['basic|super'] === 5, inv.body);

  // 14) 改内置管理员密码/降权被拒
  const demote = await api('/api/admin/update', { key: adminKey, id: 1, patch: { isAdmin: false } });
  check('内置管理员不可降权', demote.body.ok === false && demote.body.error === 'protected', demote.body);
  const delSelf = await api('/api/admin/remove', { key: adminKey, id: 1 });
  check('内置管理员不可删除', delSelf.body.ok === false
    && (delSelf.body.error === 'protected' || delSelf.body.error === 'self'), delSelf.body);

  // 15) 删除账户后 key 失效
  const del = await api('/api/admin/remove', { key: adminKey, id: 10001 });
  check('删除账户成功', del.body.ok === true, del.body);
  const goneKey = await api('/api/auth', { key: keyB });
  check('被删账户的 key 变成新游客', goneKey.body.account.id !== 10001, goneKey.body);

  // 16) 数据落盘：重启后 Alice 的等级与背包还在
  const before = await api('/api/admin/get', { key: adminKey, id: 10000 });
  check('管理接口能读账户详情', before.body.ok && before.body.state && before.body.state.inventory['basic|super'] === 5, before.body && before.body.state);
  srv.kill('SIGTERM');
  await sleep(1500);
  srv = spawn(process.execPath, ['server.js', '--port', String(PORT), '--db', DB, '--admin-pass', ADMIN_PASS, '--no-restart'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  log = '';
  srv.stdout.on('data', (d) => { log += d.toString(); });
  srv.stderr.on('data', (d) => { log += d.toString(); });
  if (!await waitUp(90000)) throw new Error('重启后服务器没起来：\n' + log);
  const again = await api('/api/login', { key: newKey(), name: 'Alice', password: 'pass1234' });
  check('重启后账户还在', again.body.ok && again.body.account.id === 10000, again.body);
  check('重启后等级保留', again.body.account.level === 42, again.body.account);
  const st = await api('/api/admin/get', { key: adminKey, id: 10000 });
  check('重启后背包保留', st.body.state.inventory['basic|super'] === 5, st.body && st.body.state);

  // 17) 数据库文件确实存在
  check('数据库文件已生成', fs.existsSync(DB), DB);

  console.log(failed ? ('\n失败 ' + failed + ' 项') : '\n全部通过');
}

main().catch((e) => { console.error(e); failed++; }).finally(async () => {
  try { srv.kill('SIGTERM'); } catch (e) { /* ignore */ }
  await sleep(600);
  process.exit(failed ? 1 : 0);
});
