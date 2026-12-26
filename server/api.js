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
const { ADMIN_ID, nameSkeleton } = require('./db');
// 洛谷登录：10 位代码用 CSPRNG 生成；取剪贴板/判定代码的纯函数在 server/luogu.js
const crypto = require('node:crypto');
const { parsePasteId, hasCode } = require('./luogu');
// 只用到 readState：解 state 拿一次性事务号（state 里已经不含设备 key，见 oauth.js）
const { readState } = require('./oauth');

// OAuth 授权事务的有效期：10 分钟（用户从点按钮到第三方授权完成，正常远小于这个）。
// 与 oauth.js 里 state 自带的 10 分钟 TTL 一致 —— 两边任意一个先过期都算失效。
const OAUTH_TX_TTL_MS = 10 * 60 * 1000;

const RATE = {
  windowMs: 5 * 60 * 1000,      // 统计窗口
  // 每 IP 每窗口的 /api/* 次数。正常页面只会调几次；留出多标签页、
  // 反代后面多人共享同一个出口 IP、以及自检脚本的余量（密码已不存在，
  // 这条只防泛洪，不承担撞库职责 —— 建游客另有 maxNewGuestPerHour 单独限）。
  maxAuth: 90,
  // 撞库锁定按【(名字, IP) 配对】而不是只按名字：
  // 只按名字锁的话，谁都能拿别人的名字输 5 次错密码把那个人锁在门外 15 分钟 ——
  // 名字在聊天里就是公开的，这是白送的拒绝服务。
  maxPairLoginFail: 8,          // 同一 (名字, IP) 连续失败次数
  maxIpLoginFail: 40,           // 同一 IP 连续失败次数（防换名字撞库，同时别误伤 NAT 里的其它人）
  loginLockMs: 5 * 60 * 1000,   // 锁定时长（配对档与 IP 档共用）
  maxNewGuestPerHour: 20,       // 每 IP 每小时最多新建游客数（防刷号段）
};

// 是否相信代理头（x-forwarded-for）。默认【不信】：直连公网时，客户端自己填一个头
// 就能绕过 IP 封禁 / 限流 / 撞库锁。只有部署在可信反代后面时，用 --trust-proxy 打开。
let TRUST_PROXY = false;
function setTrustProxy(v) { TRUST_PROXY = !!v; }

// 限流参数可被 config.json 的 rate 覆盖（见 server/config.js）。
// 只覆盖传进来的键，其余保持默认 —— 少写一项不该把别的项清成 0。
function setRateConfig(cfg) {
  const o = cfg || {};
  const px = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0) ? v : null;
  const win = px(o.windowMinutes);
  if (win) RATE.windowMs = Math.round(win * 60 * 1000);
  const auth = px(o.apiPerWindow);
  if (auth) RATE.maxAuth = Math.floor(auth);
  const guest = px(o.newGuestPerHour);
  if (guest) RATE.maxNewGuestPerHour = Math.floor(guest);
}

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

// 归一化 IP：封禁表里存的必须是【同一种写法】，否则封了 127.0.0.1
// 而实际请求是 ::ffff:127.0.0.1，就永远匹配不上。
//   ::ffff:1.2.3.4 / [::ffff:1.2.3.4] -> 1.2.3.4（IPv4-mapped IPv6）
//   ::1 -> 127.0.0.1（本机回环的两种写法统一）
//   其余统一小写（IPv6 十六进制大小写不敏感）
function normIp(raw) {
  let v = String(raw || '').trim();
  if (!v) return '';
  if (v.charAt(0) === '[' && v.charAt(v.length - 1) === ']') v = v.slice(1, -1);
  const m = v.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (m) return m[1];
  if (v === '::1' || v === '0:0:0:0:0:0:0:1') return '127.0.0.1';
  return v.toLowerCase();
}

function ipOf(req) {
  const xf = TRUST_PROXY ? req.headers['x-forwarded-for'] : null;
  const v = xf ? normIp(String(xf).split(',')[0]) : normIp((req.socket && req.socket.remoteAddress) || '');
  // 拿不到 IP 时用 'unknown' 占位：限流桶需要一个稳定 key，
  // 而 'unknown' 不会出现在封禁表里（不会误伤）。
  return v || 'unknown';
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

// 整页跳转（OAuth 用）
function redirect(res, to, extraHeaders) {
  res.writeHead(302, Object.assign({ Location: to, 'Cache-Control': 'no-store' }, extraHeaders || {}));
  res.end();
}

// OAuth 的出错回执：既可能被浏览器整页打开（要 HTML），也可能被脚本 fetch，两边都照顾到
function jsonOrText(res, code, obj) {
  if (res && res._oauthHtml) {
    const body = '<!doctype html><meta charset=utf-8><body style="font:14px system-ui;padding:24px">'
      + '<p>登录失败：' + String(obj.error || '') + '</p><p><a href="/">返回游戏</a></p></body>';
    res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
    return true;
  }
  send(res, code, obj);
  return true;
}

// 离线开发用的假授权页：填个身份就当作第三方返回（--oauth-dev）。
// 每个 provider 填的字段不同（微软邮箱 / GitHub 用户名 / CP 账号），由 OAUTH_PROVIDERS.field 定。
function mockPage(res, state, provider) {
  const def = OAUTH_PROVIDERS[provider] || OAUTH_PROVIDERS.microsoft;
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const action = def.cb[0];
  const body = '<!doctype html><meta charset=utf-8><title>Mock ' + esc(def.label) + ' login</title>'
    + '<body style="font:15px system-ui;padding:32px;max-width:520px">'
    + '<h3>' + esc(def.label) + ' 登录（本地模拟）</h3>'
    + '<p>这个页面只在 <code>--oauth-dev</code> 下存在，用来离线跑通绑定/登录链路。</p>'
    + '<form method=get action="' + esc(action) + '">'
    + '<input type=hidden name=state value="' + esc(state) + '">'
    + '<label>' + esc(def.field) + ' <input name="' + esc(def.field) + '" value="'
    + (def.field === 'email' ? 'player@example.com' : (def.field === 'login' ? 'octocat' : 'cpuser'))
    + '" style="width:260px"></label> '
    + '<button>以这个身份登录</button></form></body>';
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function send(res, code, obj, extra) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  }, API_HEADERS, extra || {}));
  res.end(body);
}

// 设备 key 的 cookie 兜底（客户端 js/account.js 也会写同一枚，这里是服务端再补一刀）。
//
// 为什么服务端也要写：身份 key 只有 localStorage 一处时，一旦被清（清站点数据 / 隐私模式 /
// 策略清理）就会生成新 key，而 /api/auth 对未知 key 的处理是"开一个新游客号" —— 老号从此
// 静默失联。cookie 与 localStorage 在浏览器的"清理浏览数据"里是两个独立勾选项，双份才有冗余。
//
// 不能加 HttpOnly：客户端要靠 document.cookie 把它读回来。
// SameSite=Lax：OAuth 回跳是顶层导航，Lax 足够；Secure 只在 https 下加（本地 http 调试
// 带 Secure 会被浏览器整条丢弃）。
function keyCookie(res, key, req) {
  const https = req && (req.socket && req.socket.encrypted
    || String(req.headers['x-forwarded-proto'] || '').split(',')[0] === 'https');
  const v = 'florr_key=' + encodeURIComponent(key)
    + '; Path=/; Max-Age=' + (400 * 24 * 3600) + '; SameSite=Lax'
    + (https ? '; Secure' : '');
  return { 'Set-Cookie': v };
}

// ---- OAuth 授权事务的浏览器绑定 Cookie ----
// 这是 A2 修复的核心：state 里只放一次性事务号，而"这个事务属于哪个浏览器"
// 靠这枚 HttpOnly Cookie 证明。攻击者把自己的授权 URL 发给受害者时，
// 受害者的浏览器里【没有】这枚 cookie，回调会被拒 —— 身份不会被绑到攻击者的 key 上。
const TX_COOKIE = 'florr_oauth_tx';

function isHttpsReq(req) {
  return !!(req && (req.socket && req.socket.encrypted
    || String(req.headers['x-forwarded-proto'] || '').split(',')[0] === 'https'));
}

// HttpOnly：脚本读不到（XSS 也偷不走）；SameSite=Lax：跨站 POST 不带，但顶层跳转带上 ——
// OAuth 回调是 302 顶层跳转，Lax 正好放行。Path=/ 让三个 provider 共用。
function txCookie(tx, req, clear) {
  const https = isHttpsReq(req);
  const v = TX_COOKIE + '=' + (clear ? '' : encodeURIComponent(tx))
    + '; Path=/; Max-Age=' + (clear ? 0 : 600) + '; SameSite=Lax; HttpOnly'
    + (https ? '; Secure' : '');
  return { 'Set-Cookie': v };
}

// 浏览器绑定秘密的哈希：Cookie 里放的是【独立随机值】，服务端只存它的 sha256。
// 为什么不直接拿 tx 当 Cookie 值：tx 就在 state 里，而 state 是 URL 的一部分 ——
// 拿到授权链接的人能解出 tx，于是也能伪造同值 Cookie，"浏览器绑定"就形同虚设
// （整改计划 §15.2-3 的隔离测试：从 state 构造同值 Cookie 后回调变 302）。
function sha256hex(v) {
  return crypto.createHash('sha256').update(String(v)).digest('hex');
}

function readCookie(req, name) {
  const raw = String((req && req.headers && req.headers.cookie) || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(i + 1).trim()); } catch (e) { return ''; }
  }
  return '';
}

// 第三方登录 provider 登记表 —— 【加一个平台 = 只在这里加一行】。
// 三个平台（微软 / GitHub / CP）的对外接口完全一致（enabled / startUrl / exchange），
// 所以 start / mock / callback 三条路由、落库、踢人、跳回首页全都是同一段代码。
// 以前那串 `provider === 'github' ? ... : ...` 的三元分支就是加平台时最容易漏改的地方。
//
//   inst   本类上挂的实例字段名（this.ms / this.gh / this.cp）
//   path   跳转入口前缀（GET <path>/start?key=...）
//   cb     回调路径（必须与第三方后台登记的一字不差；允许登记多个别名）
//   qs     跳回首页时带的查询参数（?ms=bind / ?gh=bind / ?cp=bind）
//   label  日志里的人话名字
//   field  --oauth-dev 模拟页上要填的字段（同时决定 mock 的 code 前缀）
const OAUTH_PROVIDERS = {
  microsoft: { inst: 'ms', path: '/api/ms', cb: ['/api/ms/callback'], qs: 'ms', label: '微软', field: 'email' },
  github: { inst: 'gh', path: '/api/gh', cb: ['/api/auth/callback/github', '/api/gh/callback'], qs: 'gh', label: 'GitHub', field: 'login' },
  cpoauth: { inst: 'cp', path: '/api/cp', cb: ['/api/auth/callback/cpoauth'], qs: 'cp', label: 'CP', field: 'account' },
};

// 洛谷不走 OAuth 跳转（没有官方 OAuth，靠云剪贴板取证，见 server/luogu.js），
// 但落库/登录/撞号这套判定与上面三家完全一样，所以给它一份同形状的"虚拟 def"。
const LUOGU_DEF = { inst: 'lg', path: '/api/lg', cb: [], qs: 'lg', label: '洛谷', field: 'uid' };

function summary(a) {
  if (!a) return null;
  const o = {
    // id = 内部主键（接口里所有 id 参数都用它）；uid = 对外展示编号（#0 / #12 / #g7）。
    // 前端显示一律用 uid，绝不要拿 id 当"玩家看到的编号"——两者在重排后不一样。
    id: a.id, uid: a.uid, name: a.name, kind: a.kind, isAdmin: !!a.isAdmin,
    level: a.level, xp: a.xp, guild: a.guild || '',
    // 绑定过之后名字定死：客户端据此把改名框换成一行说明
    nameLocked: !!a.nameLocked,
  };
  // 封禁状态随摘要一起下发：客户端拿到 /api/auth 的返回就能直接决定
  // "进游戏"还是"显示封禁页"，不需要再多打一次接口。
  // banned 是【服务端算好的当下结论】，客户端只负责按 until 倒计时。
  if (a.banned) {
    o.banned = true;
    o.banPerm = !!a.banPerm;
    o.banUntil = Number(a.banUntil) || 0;
  } else {
    o.banned = false;
  }
  // 封禁操作人（审计）：管理端要能看到这一刀是谁下的
  if (a.banBy) o.banBy = a.banBy;
  return o;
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
    // 【OAuth 一次性授权事务】：tx -> { key, provider, verifier, exp, used }。
    // state 里只放 tx；设备 key 与 PKCE verifier 留在这里，外加 HttpOnly Cookie 绑定浏览器。
    // 只放内存：进程重启后正在进行的登录失效（与 oauth.js 的 HMAC secret 同一策略）。
    this._oauthTx = new Map();
    this.isOnline = hooks.isOnline || (() => false);
    this.kick = hooks.kick || (() => {});
    // 断开某个 IP 上的全部连接（IP 封禁要立刻生效，不能等对方自己掉线）
    this.kickIp = hooks.kickIp || (() => {});
    // 断开【同一枚 key】的全部连接。换身份（登录/注册/退登）时必须调它：
    // key 在服务端被重绑到别的账户之后，那些连接身上的 accountId 已经失效，
    // 继续跑就是"拿着旧身份在新账户上写存档"，多窗口之间状态必然对不上。
    this.kickKey = hooks.kickKey || (() => {});
    this.flush = hooks.flush || (() => {});
    // 改名成功后把新名字同步进在线会话（sess.name / player.name + 通知客户端重拉）
    this.syncName = hooks.syncName || (() => {});
    // 解绑后要把库里的状态灌回会话（kind / 绑定信息变了）
    this.syncState = hooks.sync || (() => {});
    // 微软 OAuth（没配 clientId 时 enabled=false，前端把绑定按钮藏掉）
    this.ms = hooks.ms || null;
    // GitHub OAuth（与微软并列，独立启用；全都关 = 纯浏览器游客）
    this.gh = hooks.gh || null;
    // CP OAuth（cpoauth.com，同上）
    this.cp = hooks.cp || null;
    // 洛谷登录（云剪贴板取证，没有官方 OAuth）：enabled=false 时前端按钮不出现
    this.lg = hooks.luogu || null;
    // 待验证的洛谷登录：code -> { key, at, tries, ip }。只放内存（10 分钟有效）。
    this._lgPend = new Map();
    // 洛谷验证接口自己的限流：ip -> [时间戳]。抓别人的站很贵，不能让人刷。
    this._lgHits = new Map();
    // 合法花瓣 key 集合（PETAL_TYPES 在 vm 里，Node 侧看不到）：管理端改槽位时校验用
    this.petalKeys = hooks.petalKeys || null;
    // slug -> 背包键（type.key）：背包的键【永远是 type.key】（客户端按它查库存）。
    // 管理端填的是 slug（basic），不转换就会写成 basic|common 这种客户端永远查不到的键
    // —— 表现就是"管理端加了卡，玩家背包里看不到"。
    this.petalKeyOf = hooks.petalKeyOf || null;
    // 管理员判定【只有一个来源】：config.json 的 adminIds（账户号）。
    // 传进来的不是一份数组，而是【取名单的函数】（server.js 的 createAdminIds）：
    // 改完配置不用重启，下一次鉴权就按新名单判。
    this.getAdminIds = hooks.adminIds || null;
    // 与 ipOf 同一条原则：反代给的 x-forwarded-proto 默认不信
    this.trustProxy = !!hooks.trustProxy;
    this.sync = hooks.sync || (() => {});
    this.levelMath = hooks.levelMath || null;
    // 公会运行时信息：这个账户在哪张图上（管理端/公会成员列表要显示"所在地图"）。
    // 返回 { online, map, sid } 或 null；server.js 注入（内存里的会话只有它知道）。
    this.locate = hooks.locate || (() => null);
    // 公会成员所在会话变动（加入 / 离开 / 会长换人 / 公告改了）时通知客户端重拉摘要
    this.pokeGuild = hooks.pokeGuild || (() => {});
    // 待接受的公会邀请：accountId -> { guildId, fromId, at }（只放内存，10 分钟有效）
    this._guildInv = new Map();
    this.log = hooks.log || (() => {});
    this.buckets = new Map();     // ip -> { t, n, guests }
    this.locks = new Map();       // 名字键|ip -> { fails, until }（配对锁，不再按名字锁全局）
    this.ipLocks = new Map();     // ip -> { fails, until }：换名字撞库时靠它兜底
    // 待确认的账号合并：accountId(当前账户) -> { otherId, provider, subject, email, name, at }
    // 【只放内存】：合并是"登录回来立刻选"的短流程，服务器重启就作废、重走一次登录即可；
    // 落库反而会留下"玩家关掉页面、这个账户永远挂着一个待合并"的脏状态。
    this._merges = new Map();
    this._sweepT = setInterval(() => this._sweep(), 60 * 1000);
    if (this._sweepT.unref) this._sweepT.unref();
  }

  close() { clearInterval(this._sweepT); }

  _sweep() {
    const now = Date.now();
    for (const [ip, b] of this.buckets) if (now - b.t > RATE.windowMs * 4) this.buckets.delete(ip);
    for (const [k, l] of this.locks) if (l.until && now > l.until) this.locks.delete(k);
    // 待合并的请求 15 分钟没选就作废（玩家关页面 / 去干别的了）
    for (const [id, m] of this._merges) if (now - m.at > 15 * 60 * 1000) this._merges.delete(id);
    for (const [k, l] of this.ipLocks) if (l.until && now > l.until) this.ipLocks.delete(k);
    // 洛谷待验证代码 10 分钟作废；验证接口的按 IP 记录只留 10 分钟
    for (const [c, p] of this._lgPend) if (now - p.at > 10 * 60 * 1000) this._lgPend.delete(c);
    for (const [ip, arr] of this._lgHits) {
      const keep = arr.filter((t) => now - t < 10 * 60 * 1000);
      if (keep.length) this._lgHits.set(ip, keep); else this._lgHits.delete(ip);
    }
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
    // 第三方登录是浏览器【整页跳转】（GET + 302），不走下面那套 JSON + Origin 校验。
    // 两个 provider 共用 _oauth，靠路径里的 provider 名区分；GitHub 的回调路径
    // 必须与 GitHub 后台登记的 Authorization callback URL 完全一致，所以是
    // /api/auth/callback/github（不是 /api/gh/callback）。
    // 【发起授权必须 POST】：key 是长期设备凭证，放 URL 里会进访问日志、Referer、
    // 反代日志和浏览器历史。以前 /start?key=... 就是这样泄露的（见 A2）。
    // 客户端改成先 POST 拿 { url }，再整页跳过去；回调与 mock 页仍是 GET 跳转。
    if (/^\/api\/(ms|gh|cp)\/start$/.test(p)) {
      if (req.method !== 'POST') { send(res, 405, { ok: false, error: 'method' }); return true; }
      const ctype0 = String(req.headers['content-type'] || '').toLowerCase();
      if (ctype0.indexOf('application/json') !== 0) { send(res, 415, { ok: false, error: 'bad_type' }); return true; }
      const body0 = await readJson(req);
      const prov0 = (p.indexOf('/api/gh/') === 0) ? 'github' : (p.indexOf('/api/cp/') === 0 ? 'cpoauth' : 'microsoft');
      return this._oauth(req, res, p, url, prov0, body0);
    }
    if (p.indexOf('/api/ms/') === 0) return this._oauth(req, res, p, url, 'microsoft');
    if (p.indexOf('/api/gh/') === 0) return this._oauth(req, res, p, url, 'github');
    if (p.indexOf('/api/cp/') === 0) return this._oauth(req, res, p, url, 'cpoauth');
    if (p === '/api/auth/callback/github') return this._oauth(req, res, p, url, 'github');
    // CP 的授权后台登记的回调就是这一条，一字不差
    if (p === '/api/auth/callback/cpoauth') return this._oauth(req, res, p, url, 'cpoauth');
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
    // 【IP 封禁优先于一切】：连限流桶都不该为它计数。
    // 放在鉴权之前，被封的 IP 拿不到任何账户信息（包括"这个账户存不存在"）。
    if (this.store.isIpBanned(ip)) { send(res, 403, { ok: false, error: 'ip_banned' }); return true; }
    if (this._tooMany(ip)) { send(res, 429, { ok: false, error: 'rate_limited' }); return true; }
    const body = await readJson(req);
    if (body === null) { send(res, 400, { ok: false, error: 'bad_body' }); return true; }
    const ua = String(req.headers['user-agent'] || '').slice(0, 200);

    try {
      switch (p) {
        case '/api/auth': return this._auth(res, body, ip, ua, req);
        // 账号合并决策（两边撞号之后由合并弹窗提交）：keep = self | other | cancel
        case '/api/merge': return this._merge(res, body, ip, ua, req);
        case '/api/logout': return this._logout(res, body);
        // 自助解绑【已删除】：绑定只能由管理端换绑/解绑（官方口径：账号绑定是长期关系）。
        case '/api/rename': return this._rename(res, body);
      // 洛谷登录两步：start 出代码，verify 去抓云剪贴板（见 server/luogu.js）
      case '/api/lg/start': return this._lgStart(res, body);
      case '/api/lg/verify': return this._lgVerify(res, body, ip, ua);
      // 公会（Guild）：成员关系落库，在线状态/所在地图由 server.js 现查
      case '/api/guild/create': return this._guildCreate(res, body);
      case '/api/guild/leave': return this._guildLeave(res, body);
      case '/api/guild/invite': return this._guildInvite(res, body);
      case '/api/guild/accept': return this._guildAccept(res, body);
      case '/api/guild/decline': return this._guildDecline(res, body);
      case '/api/guild/motd': return this._guildMotd(res, body);
      case '/api/guild/transfer': return this._guildTransfer(res, body);
      case '/api/guild/kick': return this._guildKick(res, body);
      case '/api/guild/info': return this._guildInfo(res, body);
      // 搜索 / 推荐 / 申请入会（会长批准）：与"会长邀请"互补的公开招募通道
      case '/api/guild/search': return this._guildSearch(res, body);
      case '/api/guild/request': return this._guildRequest(res, body);
      case '/api/guild/requests': return this._guildRequests(res, body);
      case '/api/guild/req-accept': return this._guildReqAccept(res, body);
      case '/api/guild/req-decline': return this._guildReqDecline(res, body);
        case '/api/admin/list': return this._admin(res, body, (s) => this._adminList(s, body));
        case '/api/admin/stats': return this._admin(res, body, (s) => this._adminStats(s));
        case '/api/admin/get': return this._admin(res, body, (s) => this._adminGet(s, body));
        case '/api/admin/update': return this._admin(res, body, (s) => this._adminUpdate(s, body));
        case '/api/admin/remove': return this._admin(res, body, (s) => this._adminRemove(s, body));
        case '/api/admin/inventory': return this._admin(res, body, (s) => this._adminInventory(s, body));
        case '/api/admin/slots': return this._admin(res, body, (s) => this._adminSlots(s, body));
        case '/api/admin/ban': return this._admin(res, body, (s) => this._adminBan(s, body));
        case '/api/admin/unban': return this._admin(res, body, (s) => this._adminUnban(s, body));
        case '/api/admin/banip': return this._admin(res, body, (s, reqIp) => this._adminBanIp(s, body, reqIp), ip);
        case '/api/admin/unbanip': return this._admin(res, body, (s, reqIp) => this._adminUnbanIp(s, body, reqIp), ip);
        case '/api/admin/iplist': return this._admin(res, body, () => this._adminIpList());
        case '/api/admin/rebind': return this._admin(res, body, (s) => this._adminRebind(s, body));
        case '/api/admin/unbind': return this._admin(res, body, (s) => this._adminUnbind(s, body));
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
  _auth(res, body, ip, ua, req) {
    const key = this._key(body);
    if (!key) return send(res, 400, { ok: false, error: 'bad_key' }), true;
    let acc = this.store.accountByKey(key);
    let isNew = false;
    if (!acc) {
      const b = this._bucket(ip);
      if (Date.now() - b.guestT > 60 * 60 * 1000) { b.guestT = Date.now(); b.guests = 0; }
      if (b.guests >= RATE.maxNewGuestPerHour) return send(res, 429, { ok: false, error: 'rate_limited' }), true;
      b.guests++;
      // 号段满时【不许】覆盖在线玩家（isOnline 作为保护条件传下去）：
      // 以前只按 last_seen 排，而 last_seen 只在鉴权/写库时刷新 —— 挂着打怪的人
      // 时间戳可能很旧，刷号的人就能精确地把真人顶掉，连带 DELETE 掉整份存档。
      acc = this.store.createGuest(this.isOnline);
      if (!acc) return send(res, 429, { ok: false, error: 'guest_full' }), true;
      // 号段满时被覆盖掉的游客：它的在线会话已经指向一个不存在的账户，必须踢掉
      const evicted = this.store.takeEvictedId();
      if (evicted) this.kick(evicted);
      this.store.bindKey(key, acc.id, ua);
      isNew = true;
      this.log('[db] 新游客 #' + acc.id + ' ' + acc.name + '（IP ' + ip + '）');
    }
    this.store.touch(acc.id);
    this.store.setLastIp(acc.id, ip);
    // 每次鉴权都按 config.json 的 adminIds 校准一次权限（改配置 = 立刻生效）
    acc = this._syncAdmin(this.store.get(acc.id) || acc);
    // 绑定信息随摘要一起下发：前端据此决定显示「绑定 Microsoft」还是「已绑定 x@y」
    // 同时把这枚 key 由 HTTP 头写进 cookie（客户端的 localStorage 一旦被清，靠它找回同一个账户）
    const out = this.withLinks(acc);
    // 有待确认的账号合并就一起带下去：客户端据此弹合并窗口（见 ui/merge-modal.js）
    const mg = this._mergeInfo(acc);
    if (mg) out.merge = mg;
    send(res, 200, { ok: true, account: out, isNew }, keyCookie(res, key, req));
    return true;
  }

  // 待合并的对比数据：两边账户的基本信息 + 各自绑了哪些平台。
  // 只给"看起来需要"的字段（名字 / 账户号 / 等级 / 注册时间 / 最后在线 / 绑定），
  // 不下发存档内容 —— 弹窗只是让人确认"留哪一个"，不是编辑器。
  _mergeInfo(self) {
    const m = this._merges.get(self.id);
    if (!m) return null;
    const other = this.store.get(m.otherId);
    if (!other) { this._merges.delete(self.id); return null; }
    const pack = (a) => ({
      id: a.id, name: a.name, kind: a.kind, level: a.level, xp: a.xp,
      createdAt: Number(a.createdAt) || 0, lastSeen: Number(a.lastSeen) || 0,
      links: this.store.linksOf(a.id).map((l) => ({
        provider: l.provider, subject: l.subject, email: l.email, name: l.name,
      })),
    });
    return {
      provider: m.provider, account: m.subject,
      at: m.at,
      self: pack(self),
      other: pack(other),
    };
  }

  // 合并决策：keep = 'self'（留当前账户）| 'other'（留另一个）| 'cancel'
  // 无论留哪个，当前这枚 key 最后一定落在保留的那个账户上（否则玩家会"选完变成别人"）。
  _merge(res, body, ip, ua, req) {
    const key = this._key(body);
    if (!key) return send(res, 400, { ok: false, error: 'bad_key' }), true;
    const cur = this.store.accountByKey(key);
    if (!cur) return send(res, 401, { ok: false, error: 'no_account' }), true;
    const m = this._merges.get(cur.id);
    if (!m) return send(res, 200, { ok: false, error: 'no_merge' }), true;
    const keep = String((body && body.keep) || '');
    if (keep === 'cancel') {
      this._merges.delete(cur.id);
      this.log('[db] 账号合并已取消：账户 #' + cur.id + ' 保持原样');
      return send(res, 200, { ok: true, cancelled: true, account: this.withLinks(this.store.get(cur.id)) }), true;
    }
    if (keep !== 'self' && keep !== 'other') return send(res, 400, { ok: false, error: 'bad_keep' }), true;
    const keepId = (keep === 'self') ? cur.id : m.otherId;
    const dropId = (keep === 'self') ? m.otherId : cur.id;
    const r = this.store.mergeAccounts(keepId, dropId, m.provider, m.subject,
      { email: m.email, name: m.name });
    if (!r.ok) return send(res, 200, r), true;
    // cur.id 可能已经被删掉了，直接删这个键（Map.delete 对不存在的键无害）
    this._merges.delete(cur.id);
    this._merges.delete(keepId);
    // 这枚 key 接到保留账户：keep='self' 时本来就在上面；keep='other' 时必须挪过去，
    // 否则玩家刚点完"保留另一个"，自己却还站在被删掉的账户上。
    const att = this.store.attachKeyToAccount(key, keepId, ua);
    if (att && att.deletedId) this.kick(att.deletedId);
    this.kickKey(this.store.keyHash(key));
    this._syncAdmin(this.store.get(keepId));
    this.log('[db] 账号合并完成：保留 #' + keepId + '，移除 #' + dropId
      + '（' + (m.email || m.name || m.subject) + '）');
    return send(res, 200, {
      ok: true, kept: keepId, removed: dropId,
      account: this.withLinks(this.store.get(keepId)),
    }), true;
  }

  // 注册：游客 -> 正式号段（id >= 10000），玩家名之后不可改。
  _logout(res, body) {
    const key = this._key(body);
    if (!key) return send(res, 400, { ok: false, error: 'bad_key' }), true;
    // scope = 'all' = 全设备退出（含本机）：删掉这个账户上的【所有】key，把它们全部踢下线。
    //   · 第三方绑定【保留】—— 所以退完还能用微软 / GitHub / CP / 洛谷登录回到同一个账户；
    //   · 本机这枚 key 也失效，客户端会拿到一枚新 key（= 新游客），要回来得走第三方登录。
    // 游客（没有任何绑定）全设备退出等于永久丢号，客户端因此只在已绑定时给这个按钮。
    if (body && body.scope === 'all') {
      const acc = this.store.accountByKey(key);
      if (!acc) return send(res, 401, { ok: false, error: 'no_account' }), true;
      const k = this.store.killOtherKeys(acc.id, null);
      for (const h of k.hashes) this.kickKey(h);
      this.log('[db] ' + acc.name + ' 全设备退出（' + k.removed + ' 个 key 作废，绑定保留）');
      return send(res, 200, { ok: true, removed: k.removed }), true;
    }
    // all = 登出所有【其它】设备：删掉这个账户上除当前 key 之外的全部 key，
    // 并把拿着它们的在线连接踢掉。key 被偷 / 借出去的机器忘了退，就靠这一条止血。
    if (body && body.all === true) {
      const acc = this.store.accountByKey(key);
      if (!acc) return send(res, 401, { ok: false, error: 'no_account' }), true;
      const k = this.store.killOtherKeys(acc.id, key);
      for (const h of k.hashes) this.kickKey(h);
      this.log('[db] ' + acc.name + ' 登出了其它 ' + k.removed + ' 个设备');
      return send(res, 200, { ok: true, removed: k.removed }), true;
    }
    const r = this.store.logout(key);
    // 退登后这枚 key 在服务端已经不代表任何账户：拿着它的窗口必须断开，
    // 否则它们会继续用旧账户身份写存档（而 key 早已解绑）。
    this.kickKey(this.store.keyHash(key));
    if (r.deletedId) this.kick(r.deletedId);
    send(res, 200, { ok: true });
    return true;
  }

  // 摘要 + 绑定信息（前端靠它决定显示「绑定 GitHub」还是「已绑定 @user」）
  withLinks(acc) {  if (!acc) return null;
    const o = summary(acc);
    o.links = this.store.linksOf(acc.id);
    o.msEnabled = !!(this.ms && this.ms.enabled);
    // GitHub / CP 各一个开关：前端据此决定按钮出不出现（三个 provider 互不影响）
    o.ghEnabled = !!(this.gh && this.gh.enabled);
    o.cpEnabled = !!(this.cp && this.cp.enabled);
    // 洛谷：没有跳转授权页，前端弹自己的窗口（见 js/ui/luogu-ui.js）
    o.lgEnabled = !!(this.lg && this.lg.enabled);
    // 公会：{id,name,tag,motd,leader,count} 或 null。客户端据此在账户窗口/名牌上显示标签。
    o.guild = this.store.guildInfo ? this.store.guildInfo(acc.id) : null;
    // 待接受的邀请（只带名字与标签，够弹一行提示就行）
    const inv = this._guildInv.get(acc.id);
    if (inv) {
      const g = this.store.guildRow(inv.guildId);
      if (g) o.guildInvite = { guildId: g.id, name: g.name, tag: g.tag, from: inv.fromName || '' };
      else this._guildInv.delete(acc.id);
    }
    return o;
  }

  // 改名（官方口径）：随时能改，不需要密码。
  // 游客的名字【不唯一】（官方没有账号，名字只是显示用的），正式账户之间唯一（登录按名字找人）。
  _rename(res, body) {
    const key = this._key(body);
    if (!key) return send(res, 400, { ok: false, error: 'bad_key' }), true;
    const acc = this.store.accountByKey(key);
    if (!acc) return send(res, 401, { ok: false, error: 'no_account' }), true;
    const r = this.store.rename(acc.id, body.name);
    if (!r.ok) {
      const code = (r.error === 'name_taken') ? 409
        : ((r.error === 'name_locked' || r.error === 'name_guest_locked') ? 403 : 400);
      return send(res, code, { ok: false, error: r.error }), true;
    }
    // 在线会话里的名字也要跟着改，否则聊天/头顶气泡还是旧名
    if (this.syncName) this.syncName(acc.id, r.account.name);
    this.log('[db] ' + acc.name + ' 改名为 ' + r.account.name + '（#' + acc.id + '）');
    send(res, 200, { ok: true, account: this.withLinks(r.account) });
    return true;
  }

  // ---------------- 洛谷登录（云剪贴板取证，没有官方 OAuth） ----------------
  // 两步：start 发一段一次性代码给这台浏览器；verify 去抓玩家的云剪贴板，代码对得上就落库。
  // 为什么能证明身份：剪贴板是【登录洛谷后】建的，它的 user.uid 就是账号；而代码只有
  // 发起登录的那个浏览器知道。所以"能改到那个剪贴板" = "这个洛谷号是你的"。
  // 代码用 CSPRNG：去掉易混的 I/O/0/1，32 个字符取 10 位 ≈ 50 bit，猜不到。
  _lgNewCode() {
    const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let out = '';
    for (let i = 0; i < 10; i++) out += A[crypto.randomInt(0, A.length)];
    return out;
  }

  // 第一步：发代码（10 分钟有效，一台浏览器只留最新一条）
  _lgStart(res, body) {
    const key = this._key(body);
    if (!key) return send(res, 400, { ok: false, error: 'bad_key' }), true;
    if (!this.lg || !this.lg.enabled) return send(res, 404, { ok: false, error: 'oauth_off' }), true;
    if (!this.store.accountByKey(key)) return send(res, 401, { ok: false, error: 'no_account' }), true;
    for (const [c, p] of this._lgPend) if (p.key === key) this._lgPend.delete(c);   // 重开窗口 -> 旧代码作废
    let code = this._lgNewCode();
    while (this._lgPend.has(code)) code = this._lgNewCode();
    this._lgPend.set(code, { key, at: Date.now(), tries: 0 });
    send(res, 200, { ok: true, code, ttlMs: 10 * 60 * 1000 });
    return true;
  }

  // 第二步：玩家贴回剪贴板 id / 链接 -> 抓内容 -> 校验代码 -> 绑定或登录
  async _lgVerify(res, body, ip, ua) {
    const key = this._key(body);
    if (!key) return send(res, 400, { ok: false, error: 'bad_key' }), true;
    if (!this.lg || !this.lg.enabled) return send(res, 404, { ok: false, error: 'oauth_off' }), true;
    if (this.store.isIpBanned(ip)) return send(res, 403, { ok: false, error: 'ip_banned' }), true;
    // 【限流】抓的是别人的站，绝不能让人刷：每 IP 10 分钟最多 8 次验证，
    // 另外 luogu.js 里还有一层全局出站队列（串行 + 最小间隔 + 每分钟配额 + 429 冷却）。
    const now = Date.now();
    const arr = (this._lgHits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
    if (arr.length >= 20) return send(res, 429, { ok: false, error: 'rate_limited' }), true;
    arr.push(now);
    this._lgHits.set(ip, arr);

    const code = String((body && body.code) || '').trim().toUpperCase();
    const pend = code ? this._lgPend.get(code) : null;
    if (!pend || pend.key !== key || now - pend.at > 10 * 60 * 1000) {
      return send(res, 400, { ok: false, error: 'lg_code_expired' }), true;
    }
    // 同一个代码最多试 5 次：防止有人拿一段代码去猜别人的剪贴板
    pend.tries = (pend.tries | 0) + 1;
    if (pend.tries > 5) { this._lgPend.delete(code); return send(res, 429, { ok: false, error: 'lg_code_expired' }), true; }
    const id = parsePasteId(body && body.paste);
    if (!id) return send(res, 400, { ok: false, error: 'lg_bad_paste' }), true;

    let paste = null;
    try {
      paste = await this.lg.fetchPaste(id);
    } catch (e) {
      const c = String((e && e.code) || 'luogu_upstream');
      this.log('[luogu] 取值失败：' + c + '（' + id + '）');
      // 上游的锅（限流/被拦/超时）用 503，让前端提示"稍后再试"；
      // 剪贴板本身的问题（不存在/没登录）用 422。
      const http = (c === 'paste_not_found' || c === 'luogu_no_user' || c === 'luogu_bad_json') ? 422 : 503;
      return send(res, http, { ok: false, error: c }), true;
    }
    if (!hasCode(paste.data, code)) return send(res, 400, { ok: false, error: 'lg_code_mismatch' }), true;

    const info = {
      key,
      subject: 'luogu:' + paste.user.uid,
      email: '',
      name: paste.user.name || ('uid ' + paste.user.uid),
    };
    let r = null;
    try {
      r = this._applyIdentity(info, ua, 'luogu');
    } catch (e) {
      this.log('[luogu] 落库失败：' + (e && e.message || e));
      return send(res, 400, { ok: false, error: 'oauth_failed' }), true;
    }
    this._lgPend.delete(code);                 // 用过的代码立刻作废
    if (r && r.merge) return send(res, 200, { ok: true, merge: true }), true;
    send(res, 200, { ok: true, mode: (r && r.mode) || 'bind', account: this.withLinks(this.store.get(r.accountId)) });
    return true;
  }

  // ---- 第三方账号（官方口径：Discord / Apple -> 我们换 Microsoft / GitHub / CP）----
  // 三种情况都走这里，语义与官方一致：
  //   ① 这个第三方账号【从没绑过】-> 把当前存档绑到它上面（= 绑定）；
  //   ② 它【已经绑过】别的存档 -> 当前设备的 key 直接接过去（= 登录，切到那份存档）；
  //   ③ 管理员 allowlist 里的账号 -> 顺手把这个账户提成管理员。
  // 没有密码、没有注册名：账号的唯一性由第三方给的 subject 保证
  //（微软 oid / GitHub "github:<id>" / CP "cp:<sub>"，见 server/oauth.js）。
  // 【一个账户可以绑多个平台】：同一个账户再绑第二个平台时，cur 命中、linked 为空，
  // 于是 bindSubject 直接往同一个 account_id 上再插一行 —— 存档不会分裂。
  // 平台差异（路径 / 回调 / 参数名）全部来自 OAUTH_PROVIDERS 那张表，这里不写死任何一家。
  async _oauth(req, res, p, url, provider, body) {
    const def = OAUTH_PROVIDERS[provider];
    const oa = def ? this[def.inst] : null;
    const q = new URL('http://x' + (url || '')).searchParams;
    const ip = ipOf(req);
    if (!def || !oa || !oa.enabled) return jsonOrText(res, 404, { ok: false, error: 'oauth_off' });
    if (this.store.isIpBanned(ip)) return jsonOrText(res, 403, { ok: false, error: 'ip_banned' });
    if (this._tooMany(ip)) return jsonOrText(res, 429, { ok: false, error: 'rate_limited' });
    try {
      if (p === def.path + '/start') {
        // key 只从 POST body 读（见 handle 里的注释）；URL 参数一律不认，
        // 免得"兼容旧写法"把泄露路径又留回来。
        const key = String((body && body.key) || '');
        if (!key || !KEY_RE.test(key)) return jsonOrText(res, 400, { ok: false, error: 'bad_key' });
        // 【一次性授权事务】：state 里只放这个随机号，key 与 PKCE verifier 留在服务端。
        // 以前 key 直接进 state（base64 可解码），配合"把授权 URL 发给别人"就能
        // 把受害者的第三方身份绑到攻击者的 key 上（见 A2）。
        const tx = crypto.randomBytes(32).toString('base64url');
        // 浏览器绑定用【独立于 tx 的随机秘密】：tx 会出现在 state（= URL）里，
        // 不能同时充当"只有发起浏览器知道"的凭证。这里生成的 secret 只写进
        // HttpOnly Cookie，服务端只留 sha256，连日志/内存快照里都拿不到原值。
        const browserSecret = crypto.randomBytes(32).toString('base64url');
        const started = oa.startUrl(tx, this.publicBase(req, provider));
        this._oauthTx.set(tx, {
          key, provider,
          verifier: (started && started.verifier) || '',
          bind: sha256hex(browserSecret),
          exp: Date.now() + OAUTH_TX_TTL_MS,
        });
        this._oauthTxSweep();
        // 返回 JSON + 事务 cookie：客户端拿到 url 后自己 location.href 跳过去。
        // 这样 key 既不在 URL 里，也不出现在 302 的 Location 里。
        send(res, 200, { ok: true, url: started.url }, txCookie(browserSecret, req));
        return true;
      }
      if (p === def.path + '/mock') {
        if (!oa.dev) return jsonOrText(res, 404, { ok: false, error: 'no_route' });
        mockPage(res, String(q.get('state') || ''), provider);
        return true;
      }
      if (def.cb.indexOf(p) >= 0) {
        const state = String(q.get('state') || '');
        // dev 模式：code 由本站的模拟页填进来（微软填邮箱、GitHub 填用户名、CP 填账号）
        const code = oa.dev
          ? (def.field + '=' + encodeURIComponent(String(q.get(def.field) || '')))
          : String(q.get('code') || '');
        // 用户拒绝授权时会带 ?error=access_denied，此时没有 code
        if (!oa.dev && q.get('error')) throw new Error('denied ' + q.get('error'));
        // 先解出 tx 才能拿到 verifier（它已经不在 state 里了）
        const peek = readState(oa.secret, state);
        const rec = peek ? this._oauthTx.get(peek.tx) : null;
        // 【事务校验】：必须存在、未过期、未使用、provider 对得上。
        // 任何一条不满足都不再往下走 —— 尤其是"已使用"这条，它挡住了重放。
        if (!rec) throw new Error('tx_unknown');
        if (rec.used) throw new Error('tx_used');
        if (rec.exp < Date.now()) { this._oauthTx.delete(peek.tx); throw new Error('tx_expired'); }
        if (rec.provider !== provider) throw new Error('tx_provider');
        // 【浏览器绑定】：发起授权的浏览器会带上这枚 HttpOnly Cookie。
        // 受害者被诱导打开攻击者的授权 URL 时，浏览器里没有它 -> 这里直接拒。
        // 比较的是 sha256(Cookie) 与事务里存的 bind —— Cookie 值本身不是 tx，
        // 所以"从 state 解出 tx 再伪造同值 Cookie"这条路也走不通（§15.2-3）。
        const bindCookie = readCookie(req, TX_COOKIE);
        if (!bindCookie || !rec.bind || sha256hex(bindCookie) !== rec.bind) throw new Error('tx_browser');
        rec.used = true;                                  // 一次性：先占位再兑换，防并发重放
        const info = await oa.exchange(code, state, this.publicBase(req, provider), rec.verifier);
        if (!info || info.tx !== peek.tx) throw new Error('tx_mismatch');
        this._oauthTx.delete(peek.tx);
        const ua = String(req.headers['user-agent'] || '').slice(0, 200);
        this._finishOauth({ key: rec.key, subject: info.subject, email: info.email, name: info.name },
          ua, res, provider, txCookie('', req, true));
        return true;
      }
      return jsonOrText(res, 404, { ok: false, error: 'no_route' });
    } catch (e) {
      this.log('[oauth] ' + provider + ' 失败：' + (e && e.message || e));
      return jsonOrText(res, 400, { ok: false, error: 'oauth_failed', detail: String(e && e.message || e).slice(0, 120) });
    }
  }

  // 事务表清理：过期条目没人来取就永远留着（内存泄漏 + 潜在的旧事务可用）。
  // 每次 /start 顺手扫一遍，O(n) 但 n 极小（正常并发登录数），不值得上定时器。
  _oauthTxSweep() {
    const now = Date.now();
    for (const [tx, rec] of this._oauthTx) {
      if (!rec || rec.exp < now) this._oauthTx.delete(tx);
    }
    // 上限保护：被刷 /start 时最多留 2000 条，超了丢最早的（Map 保持插入顺序）
    while (this._oauthTx.size > 2000) {
      const first = this._oauthTx.keys().next();
      if (first.done) break;
      this._oauthTx.delete(first.value);
    }
  }

  // 本次请求对外可见的根地址（redirect_uri 用它拼）：显式配置优先，否则用 Host 头。
  // 【按 provider 取各自的 publicUrl】：以前只读 this.ms.baseUrl，于是只配了 CP / GitHub
  // 而没配微软时，回调地址会退回按 Host 拼（反代后面就是错的协议/域名）。
  publicBase(req, provider) {
    const def = provider ? OAUTH_PROVIDERS[provider] : null;
    const oa = def ? this[def.inst] : null;
    if (oa && oa.baseUrl) return oa.baseUrl;
    if (!def && this.ms && this.ms.baseUrl) return this.ms.baseUrl;
    const host = String((req && req.headers && req.headers.host) || ('127.0.0.1:' + 8080));
    // 反代后面才信 x-forwarded-proto（与 IP 那条同一个原则：默认不信）
    const proto = (this.trustProxy && req.headers['x-forwarded-proto']) ? String(req.headers['x-forwarded-proto']).split(',')[0] : 'http';
    return proto + '://' + host;
  }

  // 拿第三方身份之后的落库（绑定 / 登录 / 撞号待合并）。
  // 返回值：{ merge:true, curId, otherId } 或 { mode:'bind'|'login', accountId }。
  // 【OAuth 回调与洛谷（XHR 验证）共用这一段】：以前这段逻辑只会跳转，
  // 洛谷是纯 XHR（浏览器不离开页面），所以把"判定 + 落库"抽出来，跳转留给调用方。
  _applyIdentity(info, ua, provider) {
    const def = OAUTH_PROVIDERS[provider] || LUOGU_DEF;
    const prov = provider;              // 落库的 provider 就是表里的键（microsoft / github / cpoauth）
    const cur = this.store.accountByKey(info.key);
    const linked = this.store.accountBySubject(prov, info.subject);
    // 【两个账户撞了】：这个第三方身份已经属于另一个账户，而当前 key 也已经有了自己的账户
    // （A 绑了 GitHub，B 绑了 CP；在 A 上点「Add CP」又登进 B 那个 CP 号）。
    // 以前这里直接 mode='login' 把 key 挪过去 —— 等于【静默丢号】：A 的存档和 GitHub
    // 留在原地没人管，玩家只会觉得"我的号被顶掉了"。现在改成挂一条待合并记录，
    // 跳回首页让玩家在合并弹窗里自己选留哪个（见 _merge）。
    //
    // 【但不是所有撞号都该弹窗】：只有"当前账户有东西会丢"时才算真冲突。
    //   · 已经绑了别的平台 —— 用户报的那个场景（A 绑了 GitHub，又去登 B 的 CP）；
    //   · 或者是有进度的游客（等级 / 经验不是初始值）—— 静默换号等于把他的进度扔了。
    // 全新游客（刚打开页面、什么都没做）去登一个已有账号，是"换设备登录"的正常路径：
    // 直接切过去就好，弹合并窗只会让人以为出了故障（而且那个"当前账户"本来就是空壳）。
    const worthKeeping = !!cur && (
      (this.store.linksOf(cur.id) || []).length > 0
      || (cur.level | 0) > 1 || (cur.xp | 0) > 0);
    if (worthKeeping && linked && cur.id !== linked.id) {
      this._merges.set(cur.id, {
        otherId: linked.id, provider: prov, subject: info.subject,
        email: info.email || '', name: info.name || '', at: Date.now(),
      });
      this.log('[db] ' + def.label + ' 账号冲突：账户 #' + cur.id + ' 与 #' + linked.id
        + ' 都指向 ' + (info.email || info.name || info.subject) + '，等玩家选择保留哪个');
      return { merge: true, curId: cur.id, otherId: linked.id };
    }
    let targetId = 0;
    let mode = 'bind';
    if (linked) { targetId = linked.id; mode = (cur && cur.id === linked.id) ? 'bind' : 'login'; }
    else if (cur) targetId = cur.id;
    else {
      const g = this.store.createGuest(this.isOnline);
      if (!g) throw new Error('guest_full');
      targetId = g.id;
    }
    const r = this.store.bindSubject(prov, info.subject, targetId, { email: info.email, name: info.name });
    if (r.conflict) throw new Error('link_conflict');
    // 是不是管理员只看【账户号】：绑定/登录不改变账户号，所以这里只需要同步一次标记
    this._syncAdmin(this.store.get(targetId));
    // 这枚 key 接到目标账户；原游客号没别的 key 会被回收，它的会话必须踢掉
    const att = this.store.attachKeyToAccount(info.key, targetId, ua);
    if (att.deletedId) this.kick(att.deletedId);
    this.kickKey(this.store.keyHash(info.key));
    // 每次都把【真实身份】打出来：想知道某人的账户号 / 邮箱时直接照这行抄。
    const hit = this.isAdminId(targetId);
    const who = info.email || info.name || info.subject;
    // 已经绑了几个平台也打出来 —— 排查"为什么另一个按钮还在"时一眼就够
    const nLinks = (this.store.linksOf(targetId) || []).length;
    this.log('[db] ' + def.label + '账号 ' + who + ' subject=' + info.subject + ' '
      + (mode === 'login' ? '登录并切到' : '绑定到') + '账户 #' + targetId
      + '（该账户现绑 ' + nLinks + ' 个平台）'
      + (hit ? '（管理员）' : '（不是管理员：要提权就把这个账户号加进 config.json 的 adminIds）'));
    return { mode, accountId: targetId };
  }

  // OAuth 回调专用：落库完把页面跳回首页（页面重新 /api/auth 就会看到新身份）。
  _finishOauth(info, ua, res, provider, extraHeaders) {
    const def = OAUTH_PROVIDERS[provider] || LUOGU_DEF;
    const r = this._applyIdentity(info, ua, provider);
    // extraHeaders 用来顺手清掉事务 cookie（回调成功即失效，避免留在浏览器里被复用）
    if (r && r.merge) { redirect(res, '/?' + def.qs + '=merge', extraHeaders); return; }
    redirect(res, '/?' + def.qs + '=' + ((r && r.mode) || 'bind'), extraHeaders);
  }

  // ---- 管理员判定（唯一入口）----
  // 只看账户号：#1 永远是管理员（第一个绑定的人，防止把自己锁在门外），
  // 其余一律看 config.json 的 adminIds。不看微软邮箱 / oid / 名字。
  isAdminId(id) {
    const n = parseInt(id, 10);
    if (!isFinite(n) || n <= 0) return false;
    // 【不再有"#1 永远管理员"】：那个内置 Admin 账户登不了（没有 key 能绑上它），
    // 留着只会让 1 号位变成一个删不掉、改不了、也登不进去的幽灵。
    // 管理员【只】由 config.json 的 adminIds 决定 —— 所以配了名单才有管理员，
    // 空名单 = 没有任何管理员（启动日志会明确警告）。
    const fn = this.getAdminIds;
    const set = (typeof fn === 'function') ? fn() : null;
    if (!set || !set.has) return false;
    // 先按【内部 id】比（老配置写的就是 id）
    if (set.has(n)) return true;
    // 再按【对外 uid】比：迁移之后玩家/管理员在面板上看到的是 #0 / #12 / #g7，
    // 他们照着这个填进 adminIds，所以这里必须认 uid，否则"填了也不生效"。
    const acc = this.store.get(n);
    if (acc && acc.uid != null && acc.uid !== '') {
      const u = String(acc.uid);
      if (set.has(u)) return true;
      if (/^\d+$/.test(u) && set.has(Number(u))) return true;
    }
    return false;
  }
  // 把库里的 is_admin 标记跟配置对齐（客户端摘要读的是这个字段）。
  // 名单里删掉一个账户号 = 下次鉴权就掉权限，所以这里两个方向都要写。
  _syncAdmin(acc) {
    if (!acc) return acc;
    const want = this.isAdminId(acc.id) ? 1 : 0;
    if ((acc.isAdmin ? 1 : 0) !== want) {
      this.store.update(acc.id, { isAdmin: !!want });
      acc.isAdmin = !!want;
    }
    return acc;
  }

  // ---------------- 公会（Guild） ----------------
  // 官方口径（见 wiki「Guilds」/「公会」）：
  //   · 名字 3~13 字符、标签 2~4 字符，两者全服唯一（标签显示在名字旁边）；
  //   · 建会门槛：绑过第三方账号 + 已取名，或游客到 10 级能取名、50 级能建会；
  //   · 会长能邀请 / 踢人 / 改公告 / 转让；会长不能直接退会（要先转让）；
  //   · 成员能随时退会；最后一个人退会 = 公会解散；
  //   · 邀请 10 分钟过期。
  static get GUILD_INVITE_MS() { return 10 * 60 * 1000; }

  _guildAcc(body) {
    const key = this._key(body);
    if (!key) return { error: 'bad_key', code: 400 };
    const acc = this.store.accountByKey(key);
    if (!acc) return { error: 'no_account', code: 401 };
    return { acc };
  }

  // 建会门槛：游客要有名字（官方：MustHaveNameToCreateGuild），等级 50（管理员豁免，方便调试）
  _guildCreateGate(acc) {
    if (!acc.nameLocked && !this.isAdminId(acc.id)) return 'must_have_name';
    if ((acc.level | 0) < 50 && !this.isAdminId(acc.id)) return 'must_level';
    return null;
  }

  _guildErr(res, code, error) { send(res, code, { ok: false, error }); return true; }

  _guildCreate(res, body) {
    const g = this._guildAcc(body);
    if (g.error) return send(res, g.code, { ok: false, error: g.error }), true;
    const acc = g.acc;
    if (this.store.guildOf(acc.id)) return this._guildErr(res, 409, 'already_in_guild');
    const gate = this._guildCreateGate(acc);
    if (gate) return this._guildErr(res, 403, gate);
    const r = this.store.createGuild(body.name, body.tag, acc.id);
    if (!r.ok) return this._guildErr(res, 400, r.error);
    this.log('[db] ' + acc.name + ' 创建公会「' + r.guild.name + '」[' + r.guild.tag + '] #' + r.guild.id);
    this.pokeGuild(r.guild.id);
    return send(res, 200, { ok: true, guild: r.guild, account: this.withLinks(this.store.get(acc.id)) }), true;
  }

  _guildLeave(res, body) {
    const g = this._guildAcc(body);
    if (g.error) return send(res, g.code, { ok: false, error: g.error }), true;
    const acc = g.acc;
    const cur = this.store.guildOf(acc.id);
    if (!cur) return this._guildErr(res, 400, 'no_guild');
    // 会长还有别人时不能直接退（官方：CannotLeaveGuildAsLeader）
    if (cur.leaderId === acc.id && cur.count > 1) return this._guildErr(res, 409, 'leader_cannot_leave');
    const r = this.store.removeGuildMember(acc.id);
    if (!r.ok) return this._guildErr(res, 400, r.error);
    this.log('[db] ' + acc.name + ' 退出公会「' + cur.name + '」' + (r.removed ? '（公会已解散）' : ''));
    this.pokeGuild(cur.id);
    return send(res, 200, { ok: true, account: this.withLinks(this.store.get(acc.id)) }), true;
  }

  _guildInvite(res, body) {
    const g = this._guildAcc(body);
    if (g.error) return send(res, g.code, { ok: false, error: g.error }), true;
    const acc = g.acc;
    const cur = this.store.guildOf(acc.id);
    if (!cur) return this._guildErr(res, 400, 'no_guild');
    if (cur.leaderId !== acc.id) return this._guildErr(res, 403, 'must_be_leader');
    const name = String(body.name || '').trim();
    const target = this.store.accountByName(name);
    if (!target) return this._guildErr(res, 404, 'player_not_found');
    if (target.id === acc.id) return this._guildErr(res, 400, 'self');
    if (this.store.guildOf(target.id)) return this._guildErr(res, 409, 'player_already_in_guild');
    const old = this._guildInv.get(target.id);
    if (old && Date.now() - old.at < AccountApi.GUILD_INVITE_MS && old.guildId !== cur.id) {
      return this._guildErr(res, 409, 'player_has_pending_invite');
    }
    this._guildInv.set(target.id, { guildId: cur.id, fromName: acc.name, at: Date.now() });
    this.pokeGuild(target.id);
    this.log('[db] ' + acc.name + ' 邀请 ' + target.name + ' 加入公会「' + cur.name + '」');
    return send(res, 200, { ok: true }), true;
  }

  _guildAccept(res, body) {
    const g = this._guildAcc(body);
    if (g.error) return send(res, g.code, { ok: false, error: g.error }), true;
    const acc = g.acc;
    const inv = this._guildInv.get(acc.id);
    if (!inv) return this._guildErr(res, 404, 'no_invite');
    if (Date.now() - inv.at > AccountApi.GUILD_INVITE_MS) {
      this._guildInv.delete(acc.id);
      return this._guildErr(res, 410, 'invite_expired');
    }
    const r = this.store.addGuildMember(inv.guildId, acc.id);
    if (!r.ok) return this._guildErr(res, 400, r.error);
    this._guildInv.delete(acc.id);
    this.log('[db] ' + acc.name + ' 加入公会「' + r.guild.name + '」');
    this.pokeGuild(r.guild.id);
    return send(res, 200, { ok: true, guild: r.guild, account: this.withLinks(this.store.get(acc.id)) }), true;
  }

  _guildDecline(res, body) {
    const g = this._guildAcc(body);
    if (g.error) return send(res, g.code, { ok: false, error: g.error }), true;
    this._guildInv.delete(g.acc.id);
    return send(res, 200, {
      ok: true, account: this.withLinks(this.store.get(g.acc.id)),
    }), true;
  }

  _guildMotd(res, body) {
    const g = this._guildAcc(body);
    if (g.error) return send(res, g.code, { ok: false, error: g.error }), true;
    const cur = this.store.guildOf(g.acc.id);
    if (!cur) return this._guildErr(res, 400, 'no_guild');
    if (cur.leaderId !== g.acc.id) return this._guildErr(res, 403, 'must_be_leader');
    const r = this.store.setGuildMotd(cur.id, body.text);
    this.pokeGuild(cur.id);
    return send(res, 200, { ok: true, guild: r.guild }), true;
  }

  _guildTransfer(res, body) {
    const g = this._guildAcc(body);
    if (g.error) return send(res, g.code, { ok: false, error: g.error }), true;
    const acc = g.acc;
    const cur = this.store.guildOf(acc.id);
    if (!cur) return this._guildErr(res, 400, 'no_guild');
    if (cur.leaderId !== acc.id) return this._guildErr(res, 403, 'must_be_leader');
    const target = this.store.accountByName(String(body.name || '').trim());
    if (!target) return this._guildErr(res, 404, 'player_not_found');
    const r = this.store.setGuildLeader(cur.id, target.id);
    if (!r.ok) return this._guildErr(res, 400, r.error);
    this.log('[db] ' + acc.name + ' 把公会「' + cur.name + '」转给 ' + target.name);
    this.pokeGuild(cur.id);
    return send(res, 200, { ok: true, guild: r.guild, account: this.withLinks(this.store.get(acc.id)) }), true;
  }

  // 踢人（官方只有会长能踢，且不能踢自己）
  _guildKick(res, body) {
    const g = this._guildAcc(body);
    if (g.error) return send(res, g.code, { ok: false, error: g.error }), true;
    const acc = g.acc;
    const cur = this.store.guildOf(acc.id);
    if (!cur) return this._guildErr(res, 400, 'no_guild');
    if (cur.leaderId !== acc.id) return this._guildErr(res, 403, 'must_be_leader');
    const target = this.store.accountByName(String(body.name || '').trim());
    if (!target) return this._guildErr(res, 404, 'player_not_found');
    if (target.id === acc.id) return this._guildErr(res, 400, 'cannot_kick_self');
    const tg = this.store.guildOf(target.id);
    if (!tg || tg.id !== cur.id) return this._guildErr(res, 400, 'not_member');
    this.store.removeGuildMember(target.id);
    this.log('[db] ' + acc.name + ' 把 ' + target.name + ' 踢出公会「' + cur.name + '」');
    this.pokeGuild(cur.id);
    return send(res, 200, { ok: true, guild: this.store.guildRow(cur.id) }), true;
  }

  // 公会详情：成员列表 + 在线状态 + 所在地图（在线状态只有 server.js 知道，走 locate 钩子）
  _guildInfo(res, body) {
    const g = this._guildAcc(body);
    if (g.error) return send(res, g.code, { ok: false, error: g.error }), true;
    const cur = this.store.guildOf(g.acc.id);
    if (!cur) return send(res, 200, { ok: true, guild: null, members: [] }), true;
    const members = this.store.guildMembers(cur.id).map((m) => {
      const loc = this.locate(m.id) || null;
      return Object.assign({}, m, {
        online: !!(loc && loc.online),
        map: (loc && loc.map) || '',
        leader: m.id === cur.leaderId,
      });
    });
    // 会长永远排最上面（官方口径），其余按入会时间
    members.sort((a, b) => (b.leader ? 1 : 0) - (a.leader ? 1 : 0) || a.joinedAt - b.joinedAt);
    return send(res, 200, { ok: true, guild: cur, members }), true;
  }

  // ---- 公会：搜索 / 推荐 / 申请入会 ----
  // 与"会长邀请"【同一张成员表、同一个上限、同一条权限链】：申请只是入口不同，
  // 落库仍然走 addGuildMember，所以满员/已在会里的判断一条都不用重复写。
  _guildSearch(res, body) {
    const g = this._guildAcc(body);
    if (g.error) return send(res, g.code, { ok: false, error: g.error }), true;
    const q = String(body.q || '').trim();
    const list = q ? this.store.guildSearch(q, 30) : this.store.guildRecommended(12);
    const mine = this.store.guildRequestOf(g.acc.id);
    return send(res, 200, {
      ok: true, q, list,
      joined: !!this.store.guildOf(g.acc.id),
      requested: mine,                      // 已经申请过的公会 id（0 = 没申请）
    }), true;
  }

  _guildRequest(res, body) {
    const g = this._guildAcc(body);
    if (g.error) return send(res, g.code, { ok: false, error: g.error }), true;
    const id = Number(body.id) || 0;
    if (!id) return this._guildErr(res, 400, 'bad_guild');
    const r = this.store.guildRequest(id, g.acc.id);
    if (!r.ok) return this._guildErr(res, 400, r.error);
    // 让会长那边尽快知道（他在线的话摘要会刷新出红点）
    const gid = this.store.guildRow(id);
    if (gid) this.pokeGuild(id);
    return send(res, 200, {
      ok: true, guild: r.guild, requested: id,
      account: this.withLinks(this.store.get(g.acc.id)),
    }), true;
  }

  // 会长看申请列表（非会长直接 403，与踢人/改公告同一条判定）
  _guildRequests(res, body) {
    const g = this._guildAcc(body);
    if (g.error) return send(res, g.code, { ok: false, error: g.error }), true;
    const cur = this.store.guildOf(g.acc.id);
    if (!cur) return this._guildErr(res, 400, 'no_guild');
    if (cur.leaderId !== g.acc.id) return this._guildErr(res, 403, 'must_be_leader');
    return send(res, 200, { ok: true, list: this.store.guildRequests(cur.id) }), true;
  }

  _guildReqAccept(res, body) {
    const g = this._guildAcc(body);
    if (g.error) return send(res, g.code, { ok: false, error: g.error }), true;
    const cur = this.store.guildOf(g.acc.id);
    if (!cur) return this._guildErr(res, 400, 'no_guild');
    if (cur.leaderId !== g.acc.id) return this._guildErr(res, 403, 'must_be_leader');
    const targetId = Number(body.id) || 0;
    const r = this.store.addGuildMember(cur.id, targetId);
    this.store.guildClearRequest(cur.id, targetId);
    if (!r.ok) return this._guildErr(res, 400, r.error);
    this.log('[db] ' + g.acc.name + ' 批准 ' + targetId + ' 加入公会「' + cur.name + '」');
    this.pokeGuild(cur.id);
    return send(res, 200, {
      ok: true, guild: r.guild, list: this.store.guildRequests(cur.id),
    }), true;
  }

  _guildReqDecline(res, body) {
    const g = this._guildAcc(body);
    if (g.error) return send(res, g.code, { ok: false, error: g.error }), true;
    const cur = this.store.guildOf(g.acc.id);
    if (!cur) return this._guildErr(res, 400, 'no_guild');
    if (cur.leaderId !== g.acc.id) return this._guildErr(res, 403, 'must_be_leader');
    this.store.guildClearRequest(cur.id, Number(body.id) || 0);
    return send(res, 200, { ok: true, list: this.store.guildRequests(cur.id) }), true;
  }

  // ---- 管理员 ----
  // 每次调用都重新用 key 查库判定 is_admin：绝不信任客户端传来的"我是管理员"
  _admin(res, body, fn, reqIp) {
    const key = this._key(body);
    const acc = key ? this.store.accountByKey(key) : null;
    if (!acc) return send(res, 401, { ok: false, error: 'bad_key' }), true;
    // 现判，不读库里的旧标记：配置里刚把这个人去掉，他下一次管理请求就该被拒
    if (!this.isAdminId(acc.id)) return send(res, 403, { ok: false, error: 'no_permission' }), true;
    const out = fn(acc, reqIp);
    send(res, out.code || 200, out.body);
    return true;
  }

  _adminList(acc, body) {
    const r = this.store.list({ q: body.q, limit: body.limit, offset: body.offset });
    return {
      body: {
        ok: true, total: r.total,
        rows: r.rows.map((a) => Object.assign(this.withLinks(a), {
          online: this.isOnline(a.id),
          lastSeen: a.lastSeen,
          createdAt: a.createdAt,
          hasPass: a.hasPass,
          // 最近访问 IP：管理端据此"就地封禁这个 IP"
          lastIp: a.lastIp || '',
        })),
        // 统计跟着搜索走（搜了什么就看什么的分布），不是永远显示全服总数
        stats: this.store.stats(body.q),
      },
    };
  }

  _adminStats() { return { body: { ok: true, stats: this.store.stats() } }; }

  _adminGet(acc, body) {
    const id = parseInt(body.id, 10);
    const a = this.store.get(id);
    if (!a) return { code: 404, body: { ok: false, error: 'not_found' } };
    const st = this.store.loadState(id);
    return {
      body: {
        ok: true, account: this.withLinks(a), state: st ? st.state : null, online: this.isOnline(id),
        // 最近访问 IP（只有管理端看得到）：用来"就地封禁这个 IP"
        lastIp: a.lastIp || '',
      },
    };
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
    // 权限不再由库里这一列决定：管理员只看 config.json 的 adminIds（账户号）。
    // 管理端【不允许】改 isAdmin —— 就算写进去，下一次鉴权 _syncAdmin() 也会改回去。
    if (patch.isAdmin != null) return { code: 400, body: { ok: false, error: 'admin_from_config' } };
    // 其它管理员：能改等级 / 经验，以及名字本身与名字锁（改名是【客服操作】：
    // 绑定后玩家自己改不了名字，只有管理端能纠正），但不能改公会、不能动权限。
    if (acc.id !== ADMIN_ID) {
      for (const k of Object.keys(patch)) {
        if (k !== 'level' && k !== 'xp' && k !== 'name' && k !== 'nameLocked') {
          return { code: 403, body: { ok: false, error: 'no_permission' } };
        }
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
    // 管理员之间不许互相删：只有 #1 能删管理员（以前任何管理员都能把别的管理员删掉）。
    const target = this.store.get(id);
    if (target && target.isAdmin && acc.id !== ADMIN_ID) {
      return { code: 403, body: { ok: false, error: 'no_permission' } };
    }
    const r = this.store.remove(id);
    if (!r.ok) return { code: 400, body: { ok: false, error: r.error } };
    // 删号也【立刻】生效：reason='deleted' 让客户端知道这是"号没了"，
    // 而不是网络掉线（文案不同，见 js/game.js 的 _onKicked）。
    // 踢完客户端会重新 /api/auth —— 那个 key 已经没有账户，服务端会给它开一个新的游客号。
    this.kick(id, 'deleted');
    this.log('[db] 管理员 ' + acc.name + ' 删除了账户 #' + id);
    return { body: { ok: true } };
  }

  // ---- 封禁 ----
  // 单位换算：1 月 = 30 天、1 年 = 365 天（固定值，不做日历运算 ——
  // 封禁时长是"大约多久"，按日历算反而会让同一个 1 年封禁在闰年多一天）。
  _banSeconds(body) {
    const unit = String(body.unit || 'day');
    const K = { minute: 60, hour: 3600, day: 86400, month: 30 * 86400, year: 365 * 86400 };
    if (!K[unit]) return { ok: false, error: 'bad_unit' };
    const n = Number(body.amount);
    if (!Number.isFinite(n) || n <= 0) return { ok: false, error: 'bad_amount' };
    const sec = Math.round(n * K[unit]);
    // 上限 100 年：再长就请用"永久封禁"，避免出现一堆数值溢出级别的解禁时刻。
    if (sec > 100 * K.year) return { ok: false, error: 'too_long' };
    return { ok: true, sec };
  }

  // 封禁。规则（用户口径）：
  //   · 已经在封禁中的账户【不允许改剩余时间】—— 必须先用 /unban 解禁再重新封。
  //     这条不是防呆，是审计要求：一次封禁对应一次管理操作，时间不可被"微调"。
  //   · perm = true 为无期封禁（不参与倒计时）。
  // 改【已装上槽位】的花瓣：管理端直接编辑主槽数组。
  //   op='set'   { slot, petal, rarity } -> 该槽换成这张卡
  //   op='clear' { slot }                -> 该槽清空
  // 只动主槽（subSlots / 物品栏由玩家自己管；管理员要清背包用 inventory 接口）。
  // 与 inventory 一样：先 flush 把在线会话的实时进度写回库，改完再 sync 灌回会话。
  _adminSlots(acc, body) {
    const id = parseInt(body.id, 10);
    if (id === ADMIN_ID) return { code: 400, body: { ok: false, error: 'protected' } };
    const a = this.store.get(id);
    if (!a) return { code: 404, body: { ok: false, error: 'not_found' } };
    if (this.isOnline(id)) this.flush(id);
    const st = this.store.loadState(id);
    if (!st) return { code: 404, body: { ok: false, error: 'not_found' } };
    const slots = Array.isArray(st.state.slots) ? st.state.slots.slice() : [];
    const op = String(body.op || 'set');
    const slot = parseInt(body.slot, 10);
    if (!Number.isFinite(slot) || slot < 0 || slot > 31) {
      return { code: 400, body: { ok: false, error: 'bad_slot' } };
    }
    while (slots.length <= slot) slots.push(null);
    if (op === 'clear') {
      slots[slot] = null;
    } else {
      const petal = String(body.petal || '');
      const rarity = String(body.rarity || '');
      if (!/^[A-Za-z0-9_]+$/.test(petal) || !/^[a-z]+$/.test(rarity)) {
        return { code: 400, body: { ok: false, error: 'bad_petal' } };
      }
      // 校验这张卡在数据表里真实存在：写一个不存在的 key 进存档，
      // 客户端还原时 makePetal 会返回 null，槽位就变成一个"看不见的空槽"。
      if (this.petalKeys && !this.petalKeys.has(petal)) {
        return { code: 400, body: { ok: false, error: 'bad_petal' } };
      }
      slots[slot] = { key: petal, rarity };
    }
    st.state.slots = slots;
    this.store.saveState(id, st.state, st.level, st.xp);
    // 【无条件 sync】：在线时它把库灌回会话、下发权威槽位（客户端当场覆盖本地镜像，
    // 见 js/net/session.js 的 _slotAuthEvent / js/game.js 的 slotsAuth）；
    // 掉线保留期内的会话（isOnline = false，但会话还在世界里等重连）也必须灌，
    // 否则重连回来的还是内存里的旧槽位，客户端一上行就把这次修改顶回去了。
    this.sync(id);
    this.log('[db] 管理员 ' + acc.name + ' 修改 #' + id + ' 的槽位 ' + slot
      + (op === 'clear' ? '（清空）' : (' -> ' + body.petal + '|' + body.rarity)));
    return { body: { ok: true, slots } };
  }

  _adminBan(acc, body) {
    const id = parseInt(body.id, 10);
    if (!Number.isFinite(id)) return { code: 400, body: { ok: false, error: 'bad_id' } };
    if (id === ADMIN_ID) return { code: 400, body: { ok: false, error: 'protected' } };
    if (id === acc.id) return { code: 400, body: { ok: false, error: 'self' } };
    const target = this.store.get(id);
    if (!target) return { code: 404, body: { ok: false, error: 'not_found' } };
    // 封禁管理员是"拆自己的台"：只有内置管理员(#1)能做，其它管理员一律拒绝。
    if (target.isAdmin && acc.id !== ADMIN_ID) return { code: 403, body: { ok: false, error: 'no_permission' } };
    // 已封禁 -> 拒绝。客户端据此提示"请先解禁"。
    if (target.banned) return { code: 409, body: { ok: false, error: 'already_banned' } };

    const perm = !!body.perm;
    let until = 0;
    if (!perm) {
      const s = this._banSeconds(body);
      if (!s.ok) return { code: 400, body: { ok: false, error: s.error } };
      until = Math.floor(Date.now() / 1000) + s.sec;
    }
    const r = this.store.setBan(id, { until, perm, by: acc.name });
    if (!r.ok) return { code: 400, body: { ok: false, error: r.error } };
    // 在线就踢下线：封禁必须【立刻】生效，不能等他自己掉线。
    // 封禁信息随 kick 一起下发（reason='banned' + banPerm/banUntil）：客户端收到就
    // 立刻铺封禁整屏，不必再等一趟 /api/auth —— 管理员点完"封禁"，对方屏幕当场变红。
    this.kick(id, 'banned', { banPerm: perm, banUntil: until });
    this.log('[db] 管理员 ' + acc.name + ' 封禁 #' + id + (perm ? '（永久）' : ' 至 ' + new Date(until * 1000).toISOString()));
    return { body: { ok: true, account: summary(r.account) } };
  }

  _adminUnban(acc, body) {
    const id = parseInt(body.id, 10);
    if (!Number.isFinite(id)) return { code: 400, body: { ok: false, error: 'bad_id' } };
    // 层级：非 #1 不能解 #1 下的封禁，也不能解封管理员。
    // 以前任何管理员都能随手把别人封的号放出来，封禁形同虚设。
    const target = this.store.get(id);
    if (target && acc.id !== ADMIN_ID) {
      if (target.isAdmin) return { code: 403, body: { ok: false, error: 'no_permission' } };
      // #1 下的封禁只有 #1 能解（按 #1 当前的名字比，不写死 Admin）
      const rootName = (this.store.get(ADMIN_ID) || {}).name || 'Admin';
      if (target.banBy && target.banBy === rootName) {
        return { code: 403, body: { ok: false, error: 'no_permission' } };
      }
    }
    const r = this.store.clearBan(id);
    if (!r.ok) return { code: 400, body: { ok: false, error: r.error } };
    // 解禁的"立刻生效"由封禁页自己的轮询负责（js/ui/ban-screen.js 每 5s 问一次 /api/auth）：
    // 封禁时人已经被踢下线、连接早关了，服务端这边没有可推的对象。
    this.log('[db] 管理员 ' + acc.name + ' 解禁 #' + id);
    return { body: { ok: true, account: summary(r.account) } };
  }

  // 管理员换绑 / 解绑第三方账号。四个平台各管各的（microsoft / github / cpoauth / luogu）：
  // 换绑只动这一个平台，其它平台的绑定原样保留（数据层见 store.reBind）。
  // 用途：老库里那些只有密码、没有绑定的孤儿账户要靠它挂到某个账号上；
  // 玩家换了账号也走这里。
  // provider：'microsoft'（默认，兼容老前端）| 'github' | 'cpoauth' | 'luogu'。
  _adminRebind(acc, body) {
    const id = parseInt(body.id, 10);
    if (!Number.isFinite(id)) return { code: 400, body: { ok: false, error: 'bad_id' } };
    const target = this.store.get(id);
    if (!target) return { code: 404, body: { ok: false, error: 'not_found' } };
    const p = String(body.provider || '');
    const provider = (p === 'github' || p === 'cpoauth' || p === 'luogu') ? p : 'microsoft';
    const raw = String(body.subject || body.email || '').trim();
    if (!raw || raw.length > 200) return { code: 400, body: { ok: false, error: 'bad_subject' } };
    // subject 口径（与 server/oauth.js 产出的完全一致）：
    //   微软：邮箱 -> dev:<mail>；其它（oid）原样。
    //   GitHub：纯数字 -> github:<id>；已带 github: 前缀原样；用户名 -> github:dev:<lower>。
    //   CP：OAuth 的 sub 原样加 cp: 前缀（管理端填数字/UUID 都行）。
    //   洛谷：UID -> luogu:<uid>（面板里填 UID 就够了）。
    const isMail = /^[^@\s]+@[^@\s]+$/.test(raw);
    let subject = raw;
    if (provider === 'github') {
      if (/^github:/.test(raw)) subject = raw;
      else if (/^\d+$/.test(raw)) subject = 'github:' + raw;
      else subject = 'github:dev:' + raw.toLowerCase();
    } else if (provider === 'cpoauth') {
      subject = /^cp:/.test(raw) ? raw : 'cp:' + raw;
    } else if (provider === 'luogu') {
      if (/^luogu:/.test(raw)) subject = raw;
      else if (/^\d+$/.test(raw)) subject = 'luogu:' + raw;
      else return { code: 400, body: { ok: false, error: 'bad_subject' } };
    } else if (isMail) {
      subject = 'dev:' + raw.toLowerCase();
    }
    const r = this.store.reBind(provider, subject, id,
      { email: isMail ? raw : '', name: target.name });
    if (!r.ok) {
      const code = (r.error === 'link_taken') ? 409 : 400;
      return { code, body: { ok: false, error: r.error } };
    }
    if (this.syncName) this.syncName(id, r.account.name);
    if (this.sync) this.sync(id);
    this.log('[db] 管理员 ' + acc.name + ' 把 #' + id + ' 换绑到 '
      + ((OAUTH_PROVIDERS[provider] && OAUTH_PROVIDERS[provider].label) || '洛谷')
      + ' 账号 ' + raw);
    return { body: { ok: true, account: this.withLinks(r.account) } };
  }

  // 解绑：给了 provider 就只解这一个平台，没给就解掉全部（兼容老前端）。
  _adminUnbind(acc, body) {
    const id = parseInt(body.id, 10);
    if (!Number.isFinite(id)) return { code: 400, body: { ok: false, error: 'bad_id' } };
    if (!this.store.get(id)) return { code: 404, body: { ok: false, error: 'not_found' } };
    const p = String(body.provider || '');
    const one = (p === 'microsoft' || p === 'github' || p === 'cpoauth' || p === 'luogu');
    const r = one ? this.store.unbindProvider(p, id) : this.store.unbindAll(id);
    if (this.sync) this.sync(id);
    this.log('[db] 管理员 ' + acc.name + ' 解除了 #' + id + ' 的'
      + (one ? (' ' + ((OAUTH_PROVIDERS[p] && OAUTH_PROVIDERS[p].label) || '洛谷') + ' 绑定') : '全部账号绑定'));
    return { body: { ok: true, removed: r.removed, account: this.withLinks(r.account) } };
  }

  // ---- IP 封禁 ----
  // 与账户封禁【完全独立】：封的是"这个来源"，不是"这个人"；
  // 而且【一律永久】—— 没有时长参数，也没有到期判定。
  _validIp(ip) {
    const v = String(ip || '');
    if (!v || v.length > 64) return false;
    // IPv4：四段 0~255
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(v)) {
      return v.split('.').every((n) => { const x = Number(n); return x >= 0 && x <= 255; });
    }
    // IPv6：只允许十六进制、冒号、点（IPv4-mapped）和 %zone
    return /^[0-9a-f:.%]+$/i.test(v) && v.indexOf(':') >= 0;
  }

  _adminBanIp(acc, body, reqIp) {
    const ip = normIp(body.ip);
    if (!this._validIp(ip)) return { code: 400, body: { ok: false, error: 'bad_ip' } };
    // 不允许封自己当前的 IP：那会把自己锁在门外，而且没有任何界面能自救。
    // 真要封就换一台机器操作（或停服后用 --unban-ip）。
    if (reqIp && ip === reqIp) return { code: 400, body: { ok: false, error: 'self_ip' } };
    const r = this.store.banIp(ip, acc.name);
    if (!r.ok) return { code: 400, body: { ok: false, error: r.error } };
    // 立刻断开该 IP 上所有在线连接（否则他还能继续玩到掉线为止）
    this.kickIp(ip);
    this.log('[db] 管理员 ' + acc.name + ' 封禁 IP ' + ip + (r.already ? '（已存在）' : '（永久）'));
    return { body: { ok: true, ip, already: !!r.already, ips: this.store.listBannedIps() } };
  }

  _adminUnbanIp(acc, body) {
    const ip = normIp(body.ip);
    if (!this._validIp(ip)) return { code: 400, body: { ok: false, error: 'bad_ip' } };
    const r = this.store.unbanIp(ip);
    if (!r.ok) return { code: 400, body: { ok: false, error: r.error } };
    this.log('[db] 管理员 ' + acc.name + ' 解封 IP ' + ip);
    return { body: { ok: true, ip, removed: r.removed, ips: this.store.listBannedIps() } };
  }

  _adminIpList() {
    return { body: { ok: true, ips: this.store.listBannedIps() } };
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
      const key = ((this.petalKeyOf && this.petalKeyOf(petal)) || petal) + '|' + rarity;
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

module.exports = { AccountApi, KEY_RE, ipOf, normIp, setTrustProxy, setRateConfig, RATE, isTrustProxy: () => TRUST_PROXY };
