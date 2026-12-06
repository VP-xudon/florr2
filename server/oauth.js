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

// state = base64url(JSON{key, n, t}) + '.' + HMAC(secret)
function signState(secret, key) {
  const body = b64u(JSON.stringify({ key, n: crypto.randomBytes(8).toString('hex'), t: Date.now() }));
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
  if (!p || typeof p.key !== 'string') return null;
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
    this.baseUrl = String(o.baseUrl || '').replace(/\/+$/, '');
    this.dev = !!o.dev;
    this.log = o.log || (() => {});
    // state 的 HMAC 密钥：进程内随机（重启后正在进行的登录失效，可接受）
    this.secret = crypto.randomBytes(32);
  }

  // 没配 clientId 就没法用真实微软登录：UI 里把绑定按钮藏掉
  get enabled() { return !!this.clientId || this.dev; }

  // 回调地址：优先用显式配置的 --public-url，否则用本次请求的 Host（反代后面也能对上）
  redirectUri(base) { return String(base || this.baseUrl).replace(/\/+$/, '') + '/api/ms/callback'; }

  // 生成跳转地址（dev 模式下走本站的 mock 授权页）
  startUrl(key, base) {
    const pk = newPkce();
    const state = signState(this.secret, key) + '~' + pk.verifier;
    if (this.dev) {
      return '/api/ms/mock?state=' + encodeURIComponent(state);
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
    return AUTH_HOST + '/' + this.tenant + '/oauth2/v2.0/authorize?' + q.toString();
  }

  // 用 code 换身份。返回 { subject, email, name }。
  async exchange(code, state, base) {
    const s = String(state || '');
    const cut = s.lastIndexOf('~');
    const signed = cut > 0 ? s.slice(0, cut) : s;
    const verifier = cut > 0 ? s.slice(cut + 1) : '';
    const st = readState(this.secret, signed);
    if (!st) throw new Error('bad state');
    if (this.dev) {
      // mock 分支：code 本身就是 "email=<邮箱>"，不联外网
      const email = decodeURIComponent(String(code || '').replace(/^email=/, ''));
      if (!email || !/^[^@\s]+@[^@\s]+$/.test(email)) throw new Error('bad mock email');
      return { key: st.key, subject: 'dev:' + email.toLowerCase(), email, name: email.split('@')[0] };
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
      key: st.key,
      subject: String(p.oid || p.sub),
      email: String(p.email || p.preferred_username || ''),
      name: String(p.name || ''),
    };
  }
}

module.exports = { MicrosoftOAuth, verifyJwt, signState, readState };
