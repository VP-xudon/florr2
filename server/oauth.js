// server/oauth.js — Microsoft 账号登录/绑定（官方 florr.io 用 Discord / Apple，这里换成微软）
//
// 官方的账号体系就三件事，这里一一对应：
//   1) 身份 = 浏览器本地 token（游客存档），不登录也能玩；
//   2) 想跨设备 -> 绑定一个第三方账号（官方是 Discord / Apple，我们是 Microsoft）；
//   3) 绑定后再登录 = 把另一台设备的 token 接到同一份存档上（存档跟第三方账号走）。
// 没有密码、没有"注册名"、没有撞库锁 —— 账号的唯一性由第三方的 subject（微软的 oid）保证。
//
// 流程（授权码 + PKCE，Microsoft identity platform v2.0）：
//   GET /api/ms/start?key=<浏览器 token>
//     -> 302 login.microsoftonline.com/.../authorize?code_challenge=...&state=<签名串>
//   GET /api/ms/callback?code=...&state=...
//     -> 校验 state（HMAC，含 token 与时间戳，10 分钟有效）
//     -> POST /token 换 id_token（Public client 也可以不传 secret）
//     -> 校验 id_token（签发者/受众/过期/签名），取出 oid + email/name
//     -> 绑定或接回存档 -> 302 回首页（前端随后自己打 /api/auth）
//
// 开发/离线对齐用 --oauth-dev：不联外网，直接走本站的 /api/ms/mock 页面
// （手填一个邮箱就当作微软返回的身份），把整条链路跑通。
'use strict';

const crypto = require('crypto');

const AUTH_HOST = 'https://login.microsoftonline.com';
const SCOPE = 'openid profile email offline_access';

// ---- 小工具：base64url / JWK -> PEM / RS256 校验 ----
function b64u(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64u(s) {
  const t = String(s).replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(t + '='.repeat((4 - t.length % 4) % 4), 'base64');
}
function sha256b64u(input) {
  return b64u(crypto.createHash('sha256').update(input).digest());
}

// 对外根地址归一化（三个 provider 共用）。
// redirect_uri 必须与第三方后台登记的值【逐字节一致】，所以这里只做两件事：
//   1) 去掉尾部斜杠（"https://flocn.cn/" 与 "https://flocn.cn" 拼出来的结果必须一样）；
//   2) 漏写协议时补上 —— 裸域名 "flocn.cn" 会让 redirect_uri 变成 "flocn.cn/api/..."，
//      授权端点直接 invalid_request，而报错信息里根本看不出是少了 https://。
//      本机调试地址补 http://（https 到 localhost 通常没有证书），其余一律 https://。
function normBaseUrl(v) {
  let s = String(v || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) {
    const local = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:|\/|$)/i.test(s);
    s = (local ? 'http://' : 'https://') + s;
  }
  return s;
}

function rsaPublicKeyFromJwk(jwk) {
  return crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
}

// 微软的 id_token 是普通 JWT。签名校验走 JWKS（公钥），JWKS 有缓存。
async function fetchJwks(tenant) {
  const url = AUTH_HOST + '/' + tenant + '/discovery/v2.0/keys';
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error('jwks http ' + r.status);
  const j = await r.json();
  return Array.isArray(j.keys) ? j.keys : [];
}

// 校验 JWT：返回 payload；任何一项不对都抛错（调用方按"登录失败"处理）
async function verifyJwt(idToken, opts) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new Error('bad jwt');
  let head, payload;
  try {
    head = JSON.parse(fromB64u(parts[0]).toString('utf8'));
    payload = JSON.parse(fromB64u(parts[1]).toString('utf8'));
  } catch (e) { throw new Error('bad jwt json'); }
  if (head.alg !== 'RS256') throw new Error('bad jwt alg');
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(payload.exp) || payload.exp < now - 60) throw new Error('jwt expired');
  if (payload.aud !== opts.clientId) throw new Error('jwt aud');
  const iss = String(payload.iss || '');
  if (!/^https:\/\/login\.microsoftonline\.com\/[^/]+\/v2\.0$/.test(iss)) throw new Error('jwt iss');
  if (!payload.sub && !payload.oid) throw new Error('jwt no subject');
  // 签名：只有拿到 kid 与公钥才校验；拿不到就当作配置问题直接失败（安全默认）
  const keys = opts.jwks || await fetchJwks(opts.tenant || 'common');
  const jwk = keys.find((k) => k.kid === head.kid);
  if (!jwk) throw new Error('jwt kid not found');
  const ok = crypto.verify('RSA-SHA256',
    Buffer.from(parts[0] + '.' + parts[1]),
    rsaPublicKeyFromJwk(jwk),
    fromB64u(parts[2]));
  if (!ok) throw new Error('jwt signature');
  return payload;
}

// state = base64url(JSON{tx, n, t}) + '.' + HMAC(secret)
//
// 【为什么 state 里不再放设备 key】以前 state 直接携带浏览器设备 key，
// 而它只是 base64（不是加密）—— 拿到授权 URL 的人就能解出 key。
// 更严重的是【跨浏览器劫持】：攻击者用自己的 key 发起授权，把 URL 发给受害者，
// 受害者用自己的微软/GitHub 账号登录后，回调会把【受害者的第三方身份绑到攻击者的 key】上，
// 攻击者随后用自己的 key 就能登进受害者的账户（见 docs/SECURITY_REMEDIATION_PLAN 的 A2）。
// 现在 state 里只有一个不可猜测的一次性事务号 tx，真正的 key 与 PKCE verifier
// 存在服务端事务表里（见 AccountApi 的 _oauthTx），并且用 HttpOnly Cookie 绑定发起浏览器。
function signState(secret, tx) {
  const body = b64u(JSON.stringify({ tx, n: crypto.randomBytes(8).toString('hex'), t: Date.now() }));
  const sig = b64u(crypto.createHmac('sha256', secret).update(body).digest());
  return body + '.' + sig;
}
function readState(secret, state, ttlMs) {
  const s = String(state || '');
  const i = s.lastIndexOf('.');
  if (i <= 0) return null;
  const body = s.slice(0, i), sig = s.slice(i + 1);
  const want = b64u(crypto.createHmac('sha256', secret).update(body).digest());
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  let p;
  try { p = JSON.parse(fromB64u(body).toString('utf8')); } catch (e) { return null; }
  if (!p || typeof p.tx !== 'string' || !p.tx) return null;
  if (!Number.isFinite(p.t) || Date.now() - p.t > (ttlMs || 10 * 60 * 1000)) return null;
  return p;
}

// PKCE：verifier 塞进 state（服务端无状态，回调时再取出来）
function newPkce() {
  const verifier = b64u(crypto.randomBytes(32));
  return { verifier, challenge: sha256b64u(verifier) };
}

class MicrosoftOAuth {
  // opts: { clientId, clientSecret, tenant, baseUrl, dev, log }
  constructor(opts) {
    const o = opts || {};
    this.clientId = o.clientId || '';
    this.clientSecret = o.clientSecret || '';
    this.tenant = o.tenant || 'common';
    this.baseUrl = normBaseUrl(o.baseUrl);
    this.dev = !!o.dev;
    this.log = o.log || (() => {});
    // state 的 HMAC 密钥：进程内随机（重启后正在进行的登录失效，可接受）
    this.secret = crypto.randomBytes(32);
  }

  // 没配 clientId 就没法用真实微软登录：UI 里把绑定按钮藏掉
  get enabled() { return !!this.clientId || this.dev; }

  // 回调地址：优先用显式配置的 --public-url，否则用本次请求的 Host（反代后面也能对上）
  redirectUri(base) { return normBaseUrl(base || this.baseUrl) + '/api/ms/callback'; }

  // 生成跳转地址（dev 模式下走本站的 mock 授权页）。
  // 返回 { url, verifier }：verifier 由调用方（AccountApi 的事务表）保存，
  // 不再塞进 state —— state 里只留不可猜测的 tx。
  startUrl(tx, base) {
    const pk = newPkce();
    const state = signState(this.secret, tx);
    if (this.dev) {
      return { url: '/api/ms/mock?state=' + encodeURIComponent(state), verifier: pk.verifier };
    }
    const q = new URLSearchParams({
      client_id: this.clientId,
      response_type: 'code',
      redirect_uri: this.redirectUri(base),
      response_mode: 'query',
      scope: SCOPE,
      state,
      code_challenge: pk.challenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
    return { url: AUTH_HOST + '/' + this.tenant + '/oauth2/v2.0/authorize?' + q.toString(), verifier: pk.verifier };
  }

  // 用 code 换身份。返回 { tx, subject, email, name }（tx 由调用方拿去查事务表拿 key）。
  async exchange(code, state, base, verifier) {
    const st = readState(this.secret, state);
    if (!st) throw new Error('bad state');
    if (this.dev) {
      // mock 分支：code 本身就是 "email=<邮箱>"，不联外网
      const email = decodeURIComponent(String(code || '').replace(/^email=/, ''));
      if (!email || !/^[^@\s]+@[^@\s]+$/.test(email)) throw new Error('bad mock email');
      return { tx: st.tx, subject: 'dev:' + email.toLowerCase(), email, name: email.split('@')[0] };
    }
    const body = new URLSearchParams({
      client_id: this.clientId,
      grant_type: 'authorization_code',
      code: String(code || ''),
      redirect_uri: this.redirectUri(base),
      scope: SCOPE,
      code_verifier: verifier,
    });
    if (this.clientSecret) body.set('client_secret', this.clientSecret);
    const r = await fetch(AUTH_HOST + '/' + this.tenant + '/oauth2/v2.0/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const text = await r.text();
    if (!r.ok) throw new Error('token http ' + r.status + ' ' + text.slice(0, 200));
    let tok;
    try { tok = JSON.parse(text); } catch (e) { throw new Error('token json'); }
    if (!tok.id_token) throw new Error('no id_token');
    const p = await verifyJwt(tok.id_token, { clientId: this.clientId, tenant: this.tenant });
    return {
      tx: st.tx,
      subject: String(p.oid || p.sub),
      email: String(p.email || p.preferred_username || ''),
      name: String(p.name || ''),
    };
  }
}

// ---- GitHub OAuth ----
// 与微软那套【对外接口完全一致】（enabled / startUrl / exchange），所以 api.js 里
// 两个 provider 走同一段落库逻辑，只是 subject 前缀不同（github:<id> / 微软的 oid）。
//
// 与微软的三点差异（都是 GitHub 的规矩，不是我们的选择）：
//   1) 没有 id_token，也就没有 JWT 校验；身份靠 "拿 access_token 调 /user" 反查。
//   2) 不支持 PKCE，必须带 client_secret（GitHub 的 Web 应用流程）。
//   3) 用户可能隐藏公开邮箱 -> email 允许为空，UI 用 login（用户名）兜底显示。
//
// 回调地址由用户在 GitHub 后台填死，必须是
//   <站点根>/api/auth/callback/github
// 所以 redirectUri 不用 /api/ms/callback 那套命名，照抄用户配的那个路径。
const GH_AUTH = 'https://github.com/login/oauth/authorize';
const GH_TOKEN = 'https://github.com/login/oauth/access_token';
const GH_USER = 'https://api.github.com/user';
const GH_REDIRECT_PATH = '/api/auth/callback/github';

class GitHubOAuth {
  // opts: { clientId, clientSecret, baseUrl, dev, log }
  constructor(opts) {
    const o = opts || {};
    this.clientId = o.clientId || '';
    this.clientSecret = o.clientSecret || '';
    this.baseUrl = normBaseUrl(o.baseUrl);
    this.dev = !!o.dev;
    this.log = o.log || (() => {});
    this.secret = crypto.randomBytes(32);
  }

  // 没有 clientId 或 secret 就没法完成流程（GitHub 换 token 必须要 secret）
  get enabled() { return (!!this.clientId && !!this.clientSecret) || this.dev; }

  redirectUri(base) { return normBaseUrl(base || this.baseUrl) + GH_REDIRECT_PATH; }

  startUrl(tx, base) {
    const state = signState(this.secret, tx);
    if (this.dev) return { url: '/api/gh/mock?state=' + encodeURIComponent(state), verifier: '' };
    const q = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: this.redirectUri(base),
      scope: 'read:user',
      state,
      allow_signup: 'true',
    });
    return { url: GH_AUTH + '?' + q.toString(), verifier: '' };
  }

  // 用 code 换身份。返回 { tx, subject, email, name }。
  async exchange(code, state, base, verifier) {
    const st = readState(this.secret, state);
    if (!st) throw new Error('bad state');
    if (this.dev) {
      // mock 分支：code 本身就是 "login=<用户名>"，不联外网（离线跑通整条链路）
      const login = decodeURIComponent(String(code || '').replace(/^login=/, '')).trim();
      if (!login || !/^[A-Za-z0-9_-]{1,39}$/.test(login)) throw new Error('bad mock login');
      return { tx: st.tx, subject: 'github:dev:' + login.toLowerCase(), email: '', name: login };
    }
    const body = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      code: String(code || ''),
      redirect_uri: this.redirectUri(base),
    });
    const r = await fetch(GH_TOKEN, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString(),
    });
    const text = await r.text();
    if (!r.ok) throw new Error('token http ' + r.status + ' ' + text.slice(0, 200));
    let tok;
    try { tok = JSON.parse(text); } catch (e) { throw new Error('token json'); }
    if (tok && tok.error) throw new Error('token ' + tok.error + (tok.error_description ? (': ' + tok.error_description) : ''));
    const at = String((tok && tok.access_token) || '');
    if (!at) throw new Error('no access_token');
    const ur = await fetch(GH_USER, {
      headers: {
        authorization: 'Bearer ' + at,
        accept: 'application/vnd.github+json',
        'user-agent': 'florr2-oauth',
      },
    });
    if (!ur.ok) throw new Error('user http ' + ur.status);
    let u;
    try { u = await ur.json(); } catch (e) { throw new Error('user json'); }
    const id = (u && u.id != null) ? String(u.id) : '';
    if (!id) throw new Error('no user id');
    return {
      tx: st.tx,
      // 前缀区分 provider：同一个数字 id 在微软和 GitHub 上是两个人
      subject: 'github:' + id,
      email: String(u.email || ''),
      name: String(u.name || u.login || ''),
    };
  }
}

// ---- CP OAuth（cpoauth.com）----
// 与微软 / GitHub 【对外接口完全一致】（enabled / startUrl / exchange），所以 api.js 里
// 三个 provider 走同一段落库逻辑，只有 subject 前缀不同（cp:<sub>）。
//
// 协议：标准 OAuth 2.0 授权码 + PKCE(S256) + client_secret_post（可选），身份从 Userinfo 端点反查。
// 以下端点取自官方 discovery 文档 https://www.cpoauth.com/.well-known/openid-configuration
// （2026-12 实测核对过，与官网 Integration reference 一致）：
//   issuer         https://www.cpoauth.com
//   Authorization  https://www.cpoauth.com/oauth/authorize
//   Token          https://www.cpoauth.com/api/oauth/token
//   Userinfo       https://www.cpoauth.com/api/oauth/userinfo
//   JWKS           https://www.cpoauth.com/.well-known/jwks.json
//   Revocation     https://www.cpoauth.com/api/oauth/revoke   （这里用不到：不存 refresh token）
//   回调地址       <站点根>/api/auth/callback/cpoauth
//   response_type  只支持 code；response_mode 只支持 query
//   PKCE           S256 / plain（我们用 S256）
//   client auth    client_secret_post 或 none（= public client，只靠 PKCE）
//   有效期         code 10 分钟 · access token 1 小时 · refresh token 30 天
//   支持的 claim   sub / preferred_username / username / name / nickname / picture / email
//
// 【scope】默认只取 openid + profile。
//   · 官方给 Flocn.cn 那个 client 生成的示例 URL 就是 `scope=openid+profile`，
//     而 `email` 虽然在整个平台支持（scopes_supported 里有），是否对这个 client 放行
//     在未登录状态下无法验证（authorize 一律先 302 到 /login，不看 scope）。
//   · 风险不对称：多要一个 email 若被拒 = invalid_scope，整条登录链路直接废掉；
//     少要 email 的代价只是展示名从邮箱换成 CP 用户名 —— 所以默认少要。
//   · 真要 email / 竞赛数据（cp:summary、cp:details、link:luogu…），
//     在 config.json 的 cp.scope 里加，不用改代码。
const CP_AUTH = 'https://www.cpoauth.com/oauth/authorize';
const CP_TOKEN = 'https://www.cpoauth.com/api/oauth/token';
const CP_USER = 'https://www.cpoauth.com/api/oauth/userinfo';
const CP_REDIRECT_PATH = '/api/auth/callback/cpoauth';
const CP_SCOPE = 'openid profile';

class CpOAuth {
  // opts: { clientId, clientSecret, baseUrl, scope, dev, log }
  constructor(opts) {
    const o = opts || {};
    this.clientId = o.clientId || '';
    this.clientSecret = o.clientSecret || '';
    this.baseUrl = normBaseUrl(o.baseUrl);
    // scope 可配（config.json 的 cp.scope）：默认 'openid profile'
    this.scope = String(o.scope || '').trim() || CP_SCOPE;
    this.dev = !!o.dev;
    this.log = o.log || (() => {});
    this.secret = crypto.randomBytes(32);
  }

  // 没有 clientId 就没法用（client_secret 允许为空：CP 支持 public client + PKCE）
  get enabled() { return !!this.clientId || this.dev; }

  redirectUri(base) { return normBaseUrl(base || this.baseUrl) + CP_REDIRECT_PATH; }

  startUrl(tx, base) {
    const pk = newPkce();
    const state = signState(this.secret, tx);
    if (this.dev) return { url: '/api/cp/mock?state=' + encodeURIComponent(state), verifier: pk.verifier };
    const q = new URLSearchParams({
      client_id: this.clientId,
      response_type: 'code',
      redirect_uri: this.redirectUri(base),
      scope: this.scope,
      state,
      code_challenge: pk.challenge,
      code_challenge_method: 'S256',
    });
    return { url: CP_AUTH + '?' + q.toString(), verifier: pk.verifier };
  }

  // 用 code 换身份。返回 { tx, subject, email, name }。
  async exchange(code, state, base, verifier) {
    const st = readState(this.secret, state);
    if (!st) throw new Error('bad state');
    if (this.dev) {
      // mock 分支：code 本身就是 "account=<账号>"，不联外网（离线跑通整条链路）
      const acc = decodeURIComponent(String(code || '').replace(/^account=/, '')).trim();
      if (!acc || !/^[A-Za-z0-9_-]{1,40}$/.test(acc)) throw new Error('bad mock account');
      return { tx: st.tx, subject: 'cp:dev:' + acc.toLowerCase(), email: acc + '@example.com', name: acc };
    }
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: String(code || ''),
      redirect_uri: this.redirectUri(base),
      client_id: this.clientId,
      code_verifier: verifier,
    });
    // client_secret_post：有 secret 就一起发（public client 可以不配）
    if (this.clientSecret) body.set('client_secret', this.clientSecret);
    const r = await fetch(CP_TOKEN, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString(),
    });
    const text = await r.text();
    if (!r.ok) throw new Error('token http ' + r.status + ' ' + text.slice(0, 200));
    let tok;
    try { tok = JSON.parse(text); } catch (e) { throw new Error('token json'); }
    if (tok && tok.error) throw new Error('token ' + tok.error + (tok.error_description ? (': ' + tok.error_description) : ''));
    const at = String((tok && tok.access_token) || '');
    if (!at) throw new Error('no access_token');
    const ur = await fetch(CP_USER, {
      headers: { authorization: 'Bearer ' + at, accept: 'application/json' },
    });
    if (!ur.ok) throw new Error('user http ' + ur.status);
    let u;
    try { u = await ur.json(); } catch (e) { throw new Error('user json'); }
    // sub 是 CP 的账户 ID（scope=openid 保证一定有）；不同 provider 之间不能串号，加前缀
    const sub = (u && (u.sub || u.id || u.account_id)) ? String(u.sub || u.id || u.account_id) : '';
    if (!sub) throw new Error('no account id');
    return {
      tx: st.tx,
      subject: 'cp:' + sub,
      email: String(u.email || ''),
      // 名字兜底顺序按 discovery 里 claims_supported 的顺序排：
      // display_name(自定义) -> name -> preferred_username -> username -> nickname
      name: String(u.display_name || u.name || u.preferred_username || u.username || u.nickname || ''),
    };
  }
}

module.exports = { MicrosoftOAuth, GitHubOAuth, CpOAuth, verifyJwt, signState, readState };
