// server/api.js — 账户 HTTP 接口（Node 专用）
//
// 为什么走 HTTP 而不是 WebSocket：登录/注册/退登在【入服之前】就要完成
// （准备页要显示玩家名、要按账户状态建会话），而且 HTTP 天然能做
// 按 IP 限流、请求体大小限制、标准状态码 —— 把暴力破解挡在世界之外。
//
// 约定
//   · 所有接口都是 POST + JSON（GET 一律 405）：避免被 <img>/链接预取误触发。
//   · 鉴权只用请求体里的 key（浏览器本地生成的 32 字节随机串），服务端只存它的 sha256。
//   · 失败一律返回 { ok:false, error:'<code>' }，code 由客户端翻成文案；
//     不返回"这个用户名不存在"这类可枚举信息（登录失败统一 bad_login）。
'use strict';

// 内置管理员 id：权限规则里反复用到（#1 不可改/不可删、只有它能授管理员）
const { ADMIN_ID } = require('./db');

const RATE = {
  windowMs: 5 * 60 * 1000,      // 统计窗口
  maxAuth: 60,                  // 每 IP 每窗口的普通鉴权次数（正常页面只会调几次）
  maxLoginFail: 5,              // 同一玩家名连续失败次数
  maxIpLoginFail: 20,           // 同一 IP 连续失败次数（防"换名字撞库"）
  loginLockMs: 15 * 60 * 1000,  // 锁定时长
  maxNewGuestPerHour: 20,       // 每 IP 每小时最多新建游客数（防刷号段）
};

const KEY_RE = /^[A-Za-z0-9_-]{16,200}$/;
const MAX_BODY = 8 * 1024;

// API 响应头：不缓存、不嗅探、不许被嵌入。CSP 用最严的那一档 ——
// 这些接口只回 JSON，没有任何理由让浏览器去执行东西。
const API_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

function ipOf(req) {
  const xf = req.headers['x-forwarded-for'];
  if (xf) return String(xf).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function readJson(req) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { req.destroy(); resolve(null); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  }, API_HEADERS));
  res.end(body);
}

function summary(a) {
  if (!a) return null;
  return { id: a.id, name: a.name, kind: a.kind, isAdmin: !!a.isAdmin, level: a.level, xp: a.xp, guild: a.guild || '' };
}

class AccountApi {
  // hooks: { store, isOnline(id), kick(id), flush(id), sync(id), log(msg) }
  //   flush(id) 把在线会话的实时进度写回库 —— 管理端改数据【之前】必须先调，
  //             否则改完的库会被下一次 flush 用会话里的旧值冲掉。
  //   sync(id)  把库里的权威状态灌回在线会话，并通知客户端重拉。
  //   levelMath 等级<->经验换算（js/sim/level.js 的 LevelMath）。
  //             必传：等级和经验是强关联的，写库前必须用它把两者拉成一致。
  constructor(hooks) {
    this.store = hooks.store;
    this.isOnline = hooks.isOnline || (() => false);
    this.kick = hooks.kick || (() => {});
    this.flush = hooks.flush || (() => {});
    this.sync = hooks.sync || (() => {});
    this.levelMath = hooks.levelMath || null;
    this.log = hooks.log || (() => {});
    this.buckets = new Map();     // ip -> { t, n, guests }
    this.locks = new Map();       // nameKey -> { fails, until }
    this.ipLocks = new Map();     // ip -> { fails, until }：换名字撞库时靠它兜底
    this._sweepT = setInterval(() => this._sweep(), 60 * 1000);
    if (this._sweepT.unref) this._sweepT.unref();
  }

  close() { clearInterval(this._sweepT); }

  _sweep() {
    const now = Date.now();
    for (const [ip, b] of this.buckets) if (now - b.t > RATE.windowMs * 4) this.buckets.delete(ip);
    for (const [k, l] of this.locks) if (l.until && now > l.until) this.locks.delete(k);
    for (const [k, l] of this.ipLocks) if (l.until && now > l.until) this.ipLocks.delete(k);
  }

  _bucket(ip) {
    let b = this.buckets.get(ip);
    if (!b || Date.now() - b.t > RATE.windowMs) { b = { t: Date.now(), n: 0, guests: 0, guestT: Date.now() }; this.buckets.set(ip, b); }
    return b;
  }

  _tooMany(ip) {
    const b = this._bucket(ip);
    b.n++;
    return b.n > RATE.maxAuth;
  }

  // 处理一个请求。返回 true 表示"这是我的请求"（已响应），false 交给静态托管。
  async handle(req, res, url) {
    const p = String(url || '').split('?')[0];
    if (p !== '/api' && p.indexOf('/api/') !== 0) return false;
    if (req.method !== 'POST') { send(res, 405, { ok: false, error: 'method' }); return true; }
    // 只接受 JSON：跨站表单发不出 application/json（会触发预检），
    // 这条同时挡掉 text/plain 的"简单请求"绕过。
    const ctype = String(req.headers['content-type'] || '').toLowerCase();
    if (ctype.indexOf('application/json') !== 0) { send(res, 415, { ok: false, error: 'bad_type' }); return true; }
    // 同源校验：有 Origin 就必须与本服务同 host；没有 Origin 的是脚本/命令行，放行。
    const origin = req.headers.origin;
    if (origin) {
      let okOrigin = false;
      try { okOrigin = new URL(origin).host === String(req.headers.host || ''); } catch (e) { okOrigin = false; }
      if (!okOrigin) { send(res, 403, { ok: false, error: 'bad_origin' }); return true; }
    }
    const ip = ipOf(req);
    if (this._tooMany(ip)) { send(res, 429, { ok: false, error: 'rate_limited' }); return true; }
    const body = await readJson(req);
    if (body === null) { send(res, 400, { ok: false, error: 'bad_body' }); return true; }
    const ua = String(req.headers['user-agent'] || '').slice(0, 200);

    try {
      switch (p) {
        case '/api/auth': return this._auth(res, body, ip, ua);
        case '/api/register': return this._register(res, body, ip, ua);
        case '/api/login': return this._login(res, body, ip, ua);
        case '/api/logout': return this._logout(res, body);
        case '/api/admin/list': return this._admin(res, body, (s) => this._adminList(s, body));
        case '/api/admin/stats': return this._admin(res, body, (s) => this._adminStats(s));
        case '/api/admin/get': return this._admin(res, body, (s) => this._adminGet(s, body));
        case '/api/admin/update': return this._admin(res, body, (s) => this._adminUpdate(s, body));
        case '/api/admin/remove': return this._admin(res, body, (s) => this._adminRemove(s, body));
        case '/api/admin/inventory': return this._admin(res, body, (s) => this._adminInventory(s, body));
        default: send(res, 404, { ok: false, error: 'no_route' }); return true;
      }
    } catch (e) {
      this.log('[api] ' + p + ' 异常：' + (e && e.stack || e));
      send(res, 500, { ok: false, error: 'internal' });
      return true;
    }
  }

  _key(body) {
    const k = body && body.key;
    return (typeof k === 'string' && KEY_RE.test(k)) ? k : null;
  }

  // 首次访问 / 刷新：用 key 找账户，找不到就开一个游客号并绑定这枚 key。
  _auth(res, body, ip, ua) {
    const key = this._key(body);
    if (!key) return send(res, 400, { ok: false, error: 'bad_key' }), true;
    let acc = this.store.accountByKey(key);
    let isNew = false;
    if (!acc) {
      const b = this._bucket(ip);
      if (Date.now() - b.guestT > 60 * 60 * 1000) { b.guestT = Date.now(); b.guests = 0; }
      if (b.guests >= RATE.maxNewGuestPerHour) return send(res, 429, { ok: false, error: 'rate_limited' }), true;
      b.guests++;
      acc = this.store.createGuest();
      this.store.bindKey(key, acc.id, ua);
      isNew = true;
      this.log('[db] 新游客 #' + acc.id + ' ' + acc.name + '（IP ' + ip + '）');
    }
    this.store.touch(acc.id);
    send(res, 200, { ok: true, account: summary(acc), isNew });
    return true;
  }

  // 注册：游客 -> 正式号段（id >= 10000），玩家名之后不可改。
  _register(res, body, ip, ua) {
    const key = this._key(body);
    if (!key) return send(res, 400, { ok: false, error: 'bad_key' }), true;
    const acc = this.store.accountByKey(key);
    if (!acc) return send(res, 409, { ok: false, error: 'no_account' }), true;
    if (acc.kind !== 'guest') return send(res, 409, { ok: false, error: 'already_user' }), true;
    if (body.password !== body.password2) return send(res, 400, { ok: false, error: 'pass_mismatch' }), true;
    const r = this.store.register(acc.id, body.name, body.password, key, ua);
    if (!r.ok) return send(res, 400, { ok: false, error: r.error }), true;
    this.log('[db] 注册 ' + r.account.name + ' #' + r.account.id + '（原游客 #' + acc.id + '）');
    // 号段变了：如果这个账户在线，踢下线让客户端带新身份重新入服
    if (this.isOnline(acc.id)) this.kick(acc.id);
    send(res, 200, { ok: true, account: summary(r.account) });
    return true;
  }

  _login(res, body, ip, ua) {
    const key = this._key(body);
    if (!key) return send(res, 400, { ok: false, error: 'bad_key' }), true;
    // IP 级锁定：换着名字撞库能绕过"按名字锁"，这里按 IP 再兜一层
    const ipLock = this.ipLocks.get(ip);
    if (ipLock && ipLock.until && Date.now() < ipLock.until) {
      return send(res, 429, { ok: false, error: 'locked' }), true;
    }
    const nameKey = String(body.name || '').trim().toLowerCase();
    const lock = this.locks.get(nameKey);
    if (lock && lock.until && Date.now() < lock.until) {
      return send(res, 429, { ok: false, error: 'locked' }), true;
    }
    const r = this.store.login(body.name, body.password, key, ua);
    if (!r.ok) {
      const l = this.locks.get(nameKey) || { fails: 0, until: 0 };
      l.fails++;
      if (l.fails >= RATE.maxLoginFail) { l.until = Date.now() + RATE.loginLockMs; l.fails = 0; }
      this.locks.set(nameKey, l);
      const il = this.ipLocks.get(ip) || { fails: 0, until: 0 };
      il.fails++;
      if (il.fails >= RATE.maxIpLoginFail) { il.until = Date.now() + RATE.loginLockMs; il.fails = 0; }
      this.ipLocks.set(ip, il);
      this.log('[db] 登录失败 ' + String(body.name || '').slice(0, 24) + '（IP ' + ip + '）');
      return send(res, 401, { ok: false, error: 'bad_login' }), true;
    }
    this.locks.delete(nameKey);
    this.ipLocks.delete(ip);
    send(res, 200, { ok: true, account: summary(r.account) });
    return true;
  }

  _logout(res, body) {
    const key = this._key(body);
    if (!key) return send(res, 400, { ok: false, error: 'bad_key' }), true;
    const r = this.store.logout(key);
    if (r.account && this.isOnline(r.account.id)) this.kick(r.account.id);
    send(res, 200, { ok: true });
    return true;
  }

  // ---- 管理员 ----
  // 每次调用都重新用 key 查库判定 is_admin：绝不信任客户端传来的"我是管理员"
  _admin(res, body, fn) {
    const key = this._key(body);
    const acc = key ? this.store.accountByKey(key) : null;
    if (!acc) return send(res, 401, { ok: false, error: 'bad_key' }), true;
    if (!acc.isAdmin) return send(res, 403, { ok: false, error: 'no_permission' }), true;
    const out = fn(acc);
    send(res, out.code || 200, out.body);
    return true;
  }

  _adminList(acc, body) {
    const r = this.store.list({ q: body.q, limit: body.limit, offset: body.offset });
    return {
      body: {
        ok: true, total: r.total,
        rows: r.rows.map((a) => Object.assign(summary(a), {
          online: this.isOnline(a.id),
          lastSeen: a.lastSeen,
          createdAt: a.createdAt,
          hasPass: a.hasPass,
        })),
        stats: this.store.stats(),
      },
    };
  }

  _adminStats() { return { body: { ok: true, stats: this.store.stats() } }; }

  _adminGet(acc, body) {
    const id = parseInt(body.id, 10);
    const a = this.store.get(id);
    if (!a) return { code: 404, body: { ok: false, error: 'not_found' } };
    const st = this.store.loadState(id);
    return { body: { ok: true, account: summary(a), state: st ? st.state : null, online: this.isOnline(id) } };
  }

  // 把 patch 里的 level / xp 拉成一对自洽的值（就地改写 patch）。
  //
  // 语义（管理员视角）——patch 里给了哪个字段就按哪个字段说话：
  //   · 只填等级  -> 经验归 0（"设成 N 级" = 刚刚升到 N 级，本级进度清零）
  //   · 只填经验  -> 从 1 级起算按经验表连续升级（填的是本级进度，不是累计总值）
  //   · 两个都填  -> 保留等级，经验按上面的规则消化，超出则继续升级
  //
  // 两条硬约束
  //   1. 结论一定是【两个字段一起写回】：只改经验时也要写等级，否则 UPDATE 只动
  //      xp 列、等级仍是旧值，表现就是"改了没反应"。
  //   2. 落库的行必然满足 xp < xpForLevel(level)，不可能出现自相矛盾的行。
  _coupledLevelXp(id, patch) {
    const hasLv = patch.level != null;
    const hasXp = patch.xp != null;
    if (!hasLv && !hasXp) return { ok: true };
    const lm = this.levelMath;
    if (!lm) return { ok: true };                    // 没接换算（单机/测试）：保持原样
    if (!this.store.get(id)) return { ok: false, error: 'not_found' };

    // 起点等级：只改经验时从 1 级起算 —— 管理员填的是「本级进度」，185 就是
    // 「从 1 级攒够 185」，而不是「在第 10 级的基础上再加 185」。
    // 用库里的旧等级当起点会让「只改经验」永远升不动（旧等级已经高于该经验值对应的等级）。
    let lv = hasLv ? Math.floor(Number(patch.level)) : 1;
    let xp = hasLv ? (hasXp ? Math.floor(Number(patch.xp)) : 0) : Math.floor(Number(patch.xp));
    if (!Number.isFinite(lv) || lv < 1 || lv > 300) return { ok: false, error: 'bad_level' };
    if (!Number.isFinite(xp) || xp < 0 || xp > 1e12) return { ok: false, error: 'bad_xp' };

    const n = lm.normalizeLevelXp(lv, xp);
    // 两个字段【一起】写回：只改经验时也必须把算出来的等级一起写，
    // 否则 store.update 只更新 xp 列，等级仍是库里的旧值 —— 表现就是"改了没反应"。
    // 这样落库的行必然满足 xp < xpForLevel(level)，是自洽的。
    patch.level = n.level;
    patch.xp = n.xp;
    return { ok: true };
  }

  _adminUpdate(acc, body) {
    const id = parseInt(body.id, 10);
    const patch = body.patch || {};
    // #1 = 内置管理员：任何管理员都不能改它（改名/改经验/改权限/删除一律拒绝）。
    // 它是"最后的钥匙"：改坏了就没人能再授管理员了。
    if (id === ADMIN_ID) return { code: 400, body: { ok: false, error: 'protected' } };
    // 授予/取消管理员：只有 #1 能做，别的管理员连碰都不许碰
    if (patch.isAdmin != null && acc.id !== ADMIN_ID) {
      return { code: 403, body: { ok: false, error: 'no_permission' } };
    }
    // 其它管理员：只能改等级 / 经验，不能改名、改公会、改权限
    if (acc.id !== ADMIN_ID) {
      for (const k of Object.keys(patch)) {
        if (k !== 'level' && k !== 'xp') return { code: 403, body: { ok: false, error: 'no_permission' } };
      }
    }
    // 先把在线会话的实时进度落库，否则这次修改会在下一次 flush 时被旧值覆盖
    if (this.isOnline(id)) this.flush(id);
    // 等级与经验强关联：只改了其中一个时，另一个必须跟着重算，不能让库里
    // 出现「10 级但经验 0」或「1 级但经验 100 万」这种自相矛盾的行。
    const lvPatch = this._coupledLevelXp(id, patch);
    if (!lvPatch.ok) return { code: 400, body: { ok: false, error: lvPatch.error } };
    const r = this.store.update(id, patch);
    if (!r.ok) return { code: 400, body: { ok: false, error: r.error } };
    // 改名 = 身份变了，必须重新入服；改等级/经验/权限只需把库里的值灌回会话并让客户端重拉
    if (this.isOnline(id)) {
      if (patch.name != null) this.kick(id);
      else this.sync(id);
    }
    return { body: { ok: true, account: summary(r.account) } };
  }

  _adminRemove(acc, body) {
    const id = parseInt(body.id, 10);
    if (id === acc.id) return { code: 400, body: { ok: false, error: 'self' } };
    const r = this.store.remove(id);
    if (!r.ok) return { code: 400, body: { ok: false, error: r.error } };
    if (this.isOnline(id)) this.kick(id);
    this.log('[db] 管理员 ' + acc.name + ' 删除了账户 #' + id);
    return { body: { ok: true } };
  }

  // 背包编辑：petal + rarity -> inventory[key] 加减/清零
  _adminInventory(acc, body) {
    const id = parseInt(body.id, 10);
    // #1 的背包同样不可编辑
    if (id === ADMIN_ID) return { code: 400, body: { ok: false, error: 'protected' } };
    const a = this.store.get(id);
    if (!a) return { code: 404, body: { ok: false, error: 'not_found' } };
    // 同上：先落库再改，否则改完的背包会被在线会话的旧值覆盖
    if (this.isOnline(id)) this.flush(id);
    const st = this.store.loadState(id);
    if (!st) return { code: 404, body: { ok: false, error: 'not_found' } };
    const inv = st.state.inventory || {};
    const op = String(body.op || 'add');
    if (op === 'clear') {
      st.state.inventory = {};
    } else {
      const petal = String(body.petal || '');
      const rarity = String(body.rarity || '');
      if (!/^[A-Za-z0-9_]+$/.test(petal) || !/^[a-z]+$/.test(rarity)) {
        return { code: 400, body: { ok: false, error: 'bad_petal' } };
      }
      const key = petal + '|' + rarity;
      const n = Math.floor(Number(body.n));
      if (!Number.isFinite(n) || Math.abs(n) > 1e9) return { code: 400, body: { ok: false, error: 'bad_n' } };
      const cur = Number(inv[key]) || 0;
      const next = op === 'set' ? n : cur + n;
      if (next <= 0) delete inv[key]; else inv[key] = Math.min(next, 1e9);
      st.state.inventory = inv;
    }
    this.store.saveState(id, st.state, st.level, st.xp);
    if (this.isOnline(id)) this.sync(id);      // 灌回会话 + 让在线客户端重拉权威背包
    return { body: { ok: true, inventory: st.state.inventory } };
  }
}

module.exports = { AccountApi, KEY_RE };
