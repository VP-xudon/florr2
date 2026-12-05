// 封禁体系 + 地区限制 端到端测试
// 用法：node dev/_test_ban.js
// 会临时起 server.js（独立端口 + 临时数据库），跑完自动清理。
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8095;
const DB = path.join(ROOT, 'dev', '_test', 'ban.db');
const ADMIN_PASS = 'test-admin-ban-7k2';
const BASE = 'http://127.0.0.1:' + PORT;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newKey = () => crypto.randomBytes(32).toString('base64url');

let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  -> ' + extra : '')); }
}

async function api(p, body, headers) {
  const r = await fetch(BASE + p, {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
    body: JSON.stringify(body),
  });
  let j = null;
  try { j = await r.json(); } catch (e) { j = null; }
  return { status: r.status, body: j };
}

async function get(p, headers) {
  const r = await fetch(BASE + p, { headers: headers || {} });
  const text = await r.text();
  return { status: r.status, text, headers: r.headers };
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

// 用 Node 自带 WebSocket 试入服，返回收到的 kick（或超时 null）
function tryJoin(key) {
  return new Promise((resolve) => {
    let ws;
    try { ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws'); } catch (e) { resolve({ err: String(e) }); return; }
    const done = (v) => { try { ws.close(); } catch (e) {} resolve(v); };
    const timer = setTimeout(() => done({ timeout: true }), 4000);
    ws.onopen = () => {
      ws.send(JSON.stringify({ t: 'join', key, name: 'probe' }));
    };
    ws.onmessage = (e) => {
      let m = null;
      try { m = JSON.parse(e.data); } catch (err) { return; }
      if (m.t === 'kick') { clearTimeout(timer); done({ kick: m }); }
    };
    ws.onerror = () => { clearTimeout(timer); done({ err: 'ws_error' }); };
    ws.onclose = (ev) => { clearTimeout(timer); done({ closed: ev.code }); };
  });
}

(async () => {
  fs.mkdirSync(path.dirname(DB), { recursive: true });
  for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) {} }

  const srv = spawn(process.execPath, ['server.js', '--port', String(PORT), '--db', DB, '--admin-pass', ADMIN_PASS],
    { cwd: ROOT, stdio: 'ignore' });
  if (!(await waitUp(30000))) { console.log('服务未启动'); srv.kill(); process.exit(1); }

  try {
    // ---- 准备账户 ----
    const adminKey = newKey();
    let r = await api('/api/auth', { key: adminKey });
    // 第一枚 key 建的是游客；用管理员名登录把 key 绑到 #1
    r = await api('/api/login', { key: adminKey, name: 'Admin', password: ADMIN_PASS });
    ok(r.status === 200 && r.body.ok && r.body.account.isAdmin, '管理员登录');

    const guestKey = newKey();
    r = await api('/api/auth', { key: guestKey });
    ok(r.status === 200 && r.body.ok, '游客创建');
    const gid = r.body.account.id;
    ok(r.body.account.banned === false, '新账户默认未封禁');

    // ---- 地区限制 ----
    console.log('\n[地区限制]');
    let g = await get('/', { 'cf-ipcountry': 'US' });
    ok(g.status === 451, 'US 请求返回 451', g.status);
    ok(g.text.indexOf('F49AA7') >= 0, 'US 页面使用马卡龙红背景');
    ok(/legal reasons|法律因素/.test(g.text), 'US 页面含法律声明');
    ok(g.text.indexOf('Flocn') < 0, 'US 页面不泄露任何站点内容');

    g = await get('/', { 'cf-ipcountry': 'PR' });
    ok(g.status === 451, 'PR（波多黎各）同样封锁', g.status);
    g = await get('/', { 'cf-ipcountry': 'GU' });
    ok(g.status === 451, 'GU（关岛）同样封锁', g.status);
    g = await get('/', { 'cf-ipcountry': 'BR' });
    ok(g.status === 451, 'BR（巴西）同样封锁', g.status);

    g = await get('/', { 'cf-ipcountry': 'DE' });
    ok(g.status === 200, 'DE 正常放行', g.status);
    g = await get('/', {});
    ok(g.status === 200, '无国家码（本地开发）放行', g.status);

    g = await get('/', { 'cf-ipcountry': 'US', 'accept-language': 'ja,en;q=0.9' });
    ok(/法的な理由/.test(g.text), 'Accept-Language 决定提示语言（ja）');
    g = await get('/', { 'cf-ipcountry': 'US', 'accept-language': 'zh-CN,zh;q=0.9' });
    ok(/法律因素/.test(g.text), 'Accept-Language 决定提示语言（zh）');

    // ---- 封禁 ----
    console.log('\n[封禁]');
    r = await api('/api/admin/ban', { key: adminKey, id: gid, amount: 2, unit: 'hour' });
    ok(r.status === 200 && r.body.ok, '封禁 2 小时', JSON.stringify(r.body));
    ok(r.body.account.banned === true, '封禁后 banned=true');
    const until = r.body.account.banUntil;
    const now = Math.floor(Date.now() / 1000);
    ok(Math.abs(until - (now + 7200)) <= 5, '解禁时刻 = 现在 + 2h', String(until - now));

    r = await api('/api/admin/ban', { key: adminKey, id: gid, amount: 3, unit: 'day' });
    ok(r.status === 409 && r.body.error === 'already_banned', '封禁中不允许改时长', JSON.stringify(r.body));

    // 客户端鉴权能拿到封禁信息
    r = await api('/api/auth', { key: guestKey });
    ok(r.body.account.banned === true && r.body.account.banUntil === until, '/api/auth 下发封禁状态');

    // 被封禁的 key 入服应被踢
    const j = await tryJoin(guestKey);
    ok(j.kick && j.kick.reason === 'banned', '封禁账户入服被踢', JSON.stringify(j));

    // 单位换算
    r = await api('/api/admin/unban', { key: adminKey, id: gid });
    ok(r.status === 200 && r.body.account.banned === false, '解禁');

    const units = [['minute', 60], ['hour', 3600], ['day', 86400], ['month', 30 * 86400], ['year', 365 * 86400]];
    for (const [u, sec] of units) {
      r = await api('/api/admin/ban', { key: adminKey, id: gid, amount: 1, unit: u });
      const d = r.body.account.banUntil - Math.floor(Date.now() / 1000);
      ok(r.status === 200 && Math.abs(d - sec) <= 5, '单位 ' + u + ' = ' + sec + 's', String(d));
      await api('/api/admin/unban', { key: adminKey, id: gid });
    }

    // 永久封禁
    r = await api('/api/admin/ban', { key: adminKey, id: gid, perm: true });
    ok(r.status === 200 && r.body.account.banned === true && r.body.account.banPerm === true, '永久封禁');
    ok(!r.body.account.banUntil, '永久封禁不带解禁时刻');
    r = await api('/api/auth', { key: guestKey });
    ok(r.body.account.banned === true && r.body.account.banPerm === true, '永久封禁对客户端可见');
    await api('/api/admin/unban', { key: adminKey, id: gid });

    // 参数校验
    r = await api('/api/admin/ban', { key: adminKey, id: gid, amount: 1, unit: 'century' });
    ok(r.status === 400 && r.body.error === 'bad_unit', '非法单位被拒');
    r = await api('/api/admin/ban', { key: adminKey, id: gid, amount: 0, unit: 'day' });
    ok(r.status === 400 && r.body.error === 'bad_amount', '非法数量被拒');
    r = await api('/api/admin/ban', { key: adminKey, id: gid, amount: 1000, unit: 'year' });
    ok(r.status === 400 && r.body.error === 'too_long', '超过 100 年被拒');
    r = await api('/api/admin/ban', { key: adminKey, id: 1, amount: 1, unit: 'day' });
    ok(r.status === 400 && r.body.error === 'protected', '不能封禁 #1');

    // 非管理员无权封禁
    const otherKey = newKey();
    await api('/api/auth', { key: otherKey });
    r = await api('/api/admin/ban', { key: otherKey, id: gid, amount: 1, unit: 'day' });
    ok(r.status === 403, '非管理员无权封禁', r.status);

    // ---- 到期自动解禁（纯逻辑：row() 按时间判定）----
    console.log('\n[到期自动解禁]');
    const { AccountStore } = require(path.join(ROOT, 'server', 'db.js'));
    const past = Math.floor(Date.now() / 1000) - 10;
    const future = Math.floor(Date.now() / 1000) + 100;
    const rowPast = AccountStore.row({ id: 5, ban_until: past, ban_perm: 0, ban_at: past });
    const rowFuture = AccountStore.row({ id: 5, ban_until: future, ban_perm: 0, ban_at: 0 });
    const rowPerm = AccountStore.row({ id: 5, ban_until: 0, ban_perm: 1, ban_at: 0 });
    ok(rowPast.banned === false, '解禁时刻已过 -> 自动不算封禁');
    ok(rowFuture.banned === true, '解禁时刻未到 -> 仍封禁');
    ok(rowPerm.banned === true, '永久封禁始终生效');

    // ---- IP 封禁（独立于账户封禁，一律永久）----
    console.log('\n[IP 封禁]');
    // 用 x-forwarded-for 模拟不同来源 IP（服务端按它取真实 IP，与反代部署一致）
    const H = (ip) => ({ 'x-forwarded-for': ip });

    // 自己的 IP 不能封（否则把自己锁在门外）
    r = await api('/api/admin/banip', { key: adminKey, ip: '127.0.0.1' });
    ok(r.status === 400 && r.body.error === 'self_ip', '不能封自己当前 IP', JSON.stringify(r.body));

    r = await api('/api/admin/banip', { key: adminKey, ip: '203.0.113.7' });
    ok(r.status === 200 && r.body.ok, '封禁 IP', JSON.stringify(r.body).slice(0, 80));
    ok(Array.isArray(r.body.ips) && r.body.ips.some((x) => x.ip === '203.0.113.7'), '封禁列表包含该 IP');
    ok(!('until' in (r.body.ips[0] || {})), 'IP 封禁没有到期字段（永久）');

    // 被封 IP 的请求一律 403
    let g2 = await get('/', H('203.0.113.7'));
    ok(g2.status === 403, '被封 IP 访问页面 -> 403', g2.status);
    ok(g2.text.indexOf('F49AA7') >= 0, '封禁页使用马卡龙红背景');
    ok(/IP/.test(g2.text) && /封禁|banned/i.test(g2.text), '封禁页说明 IP 被封');
    ok(g2.text.indexOf('Flocn') < 0, '封禁页不泄露站点内容');

    // API 也挡
    r = await api('/api/auth', { key: guestKey }, H('203.0.113.7'));
    ok(r.status === 403 && r.body.error === 'ip_banned', '被封 IP 调 API -> ip_banned', JSON.stringify(r.body));

    // 其它 IP 不受影响（封的是来源，不是账户）
    r = await api('/api/auth', { key: guestKey });
    ok(r.status === 200 && r.body.ok, '其它 IP 的同一账户不受影响');

    // 重复封禁是幂等的
    r = await api('/api/admin/banip', { key: adminKey, ip: '203.0.113.7' });
    ok(r.status === 200 && r.body.already === true, '重复封禁幂等', JSON.stringify(r.body.already));

    // 非法 IP
    r = await api('/api/admin/banip', { key: adminKey, ip: 'not-an-ip' });
    ok(r.status === 400 && r.body.error === 'bad_ip', '非法 IP 被拒', JSON.stringify(r.body));
    r = await api('/api/admin/banip', { key: adminKey, ip: '999.1.1.1' });
    ok(r.status === 400 && r.body.error === 'bad_ip', '越界 IPv4 被拒');

    // IPv6 也支持
    r = await api('/api/admin/banip', { key: adminKey, ip: '2001:db8::1' });
    ok(r.status === 200, 'IPv6 可封禁', JSON.stringify(r.body).slice(0, 60));

    // 非管理员无权
    r = await api('/api/admin/banip', { key: otherKey, ip: '198.51.100.9' });
    ok(r.status === 403, '非管理员无权封 IP', r.status);

    // 列表接口
    r = await api('/api/admin/iplist', { key: adminKey });
    ok(r.status === 200 && r.body.ips.length >= 2, 'IP 封禁列表可读', String(r.body.ips.length));

    // 解封
    r = await api('/api/admin/unbanip', { key: adminKey, ip: '203.0.113.7' });
    ok(r.status === 200 && r.body.removed === true, '解封 IP');
    g2 = await get('/', H('203.0.113.7'));
    ok(g2.status === 200, '解封后该 IP 恢复访问', g2.status);

    // 解封不存在的 IP：不报错，只是 removed=false
    r = await api('/api/admin/unbanip', { key: adminKey, ip: '203.0.113.7' });
    ok(r.status === 200 && r.body.removed === false, '解封不存在的 IP 幂等');

    // 独立性：账户封禁不影响 IP 表，反之亦然
    await api('/api/admin/banip', { key: adminKey, ip: '198.51.100.77' });
    r = await api('/api/admin/unban', { key: adminKey, id: gid });
    ok(r.status === 200, '账户解禁不影响 IP 封禁');
    g2 = await get('/', H('198.51.100.77'));
    ok(g2.status === 403, 'IP 封禁仍然生效（两张表独立）', g2.status);
    await api('/api/admin/unbanip', { key: adminKey, ip: '198.51.100.77' });

    // 账户记录最近 IP
    await api('/api/auth', { key: guestKey }, H('192.0.2.55'));
    r = await api('/api/admin/get', { key: adminKey, id: gid });
    ok(r.body.lastIp === '192.0.2.55', '账户记录最近访问 IP', r.body.lastIp);

    // IPv4-mapped IPv6 归一：封 127.0.0.1 之后用 ::ffff:127.0.0.1 也要被挡
    // （用 192.0.2.9 模拟，避免封掉测试自身的回环地址）
    await api('/api/admin/banip', { key: adminKey, ip: '192.0.2.9' });
    g2 = await get('/', H('::ffff:192.0.2.9'));
    ok(g2.status === 403, 'IPv4-mapped IPv6 与 IPv4 视为同一 IP', g2.status);
    await api('/api/admin/unbanip', { key: adminKey, ip: '192.0.2.9' });

  } finally {
    srv.kill();
    await sleep(500);
    for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) {} }
  }

  console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
