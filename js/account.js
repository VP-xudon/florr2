// account.js — 客户端账户状态（全局 Account）
//
// 身份 = 一枚【浏览器本地生成的长 key】，存在 localStorage：
//   · 32 字节 crypto 随机数 -> base64url（43 字符）。256 位熵，两台设备撞车概率可以忽略。
//   · key 只用于"证明我是上次那个浏览器"；真正的身份在服务端（账户表），
//     服务端只存 key 的 sha256 —— 库里即使泄漏也拿不到能登录的 key。
//   · 换设备登录 = 输入玩家名 + 密码，服务端把这枚新 key 也绑到同一账户（多对多）。
//
// 这个模块只做"状态 + 调接口"，不碰 DOM（界面在 js/ui/account-ui.js）。
// 静态托管（python -m http.server）没有 /api，会进入 offline 模式：
// 直接当管理员测试游客用，界面上也不出现账户按钮。
'use strict';

const Account = {
  me: null,          // { id, name, kind, isAdmin, level, xp } —— 已登录账户摘要
  offline: false,    // true = 这个服务器没有账户系统（静态托管 / 连不上）
  ready: false,      // init() 是否已完成
  _key: null,
  _listeners: [],

  // ---- 设备 key ----
  key() {
    if (this._key) return this._key;
    let k = '';
    try { k = localStorage.getItem('florr_key') || ''; } catch (e) { k = ''; }
    if (!/^[A-Za-z0-9_-]{16,200}$/.test(k)) {
      k = Account.randomKey();
      try { localStorage.setItem('florr_key', k); } catch (e) { /* 隐私模式：本次会话内仍然可用 */ }
    }
    this._key = k;
    return k;
  },

  // 32 字节 CSPRNG -> base64url。没有 crypto.getRandomValues 的浏览器不配谈安全，
  // 但仍然要能跑：退化时混入时间与计数器，至少保证本机不重复。
  randomKey() {
    const buf = new Uint8Array(32);
    const c = (typeof window !== 'undefined') ? window.crypto : null;
    if (c && typeof c.getRandomValues === 'function') {
      c.getRandomValues(buf);
    } else {
      console.warn('[account] 浏览器没有 crypto.getRandomValues，密钥随机性不足');
      const seed = String(Date.now()) + ':' + Math.random() + ':' + (Account._fallbackSeq = (Account._fallbackSeq || 0) + 1);
      for (let i = 0; i < 32; i++) buf[i] = (seed.charCodeAt(i % seed.length) ^ Math.floor(Math.random() * 256)) & 0xff;
    }
    let s = '';
    for (let i = 0; i < buf.length; i++) s += String.fromCharCode(buf[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },

  // ---- 事件 ----
  onChange(cb) { if (typeof cb === 'function') this._listeners.push(cb); },
  _emit() { for (const cb of this._listeners) { try { cb(this.me); } catch (e) { /* ignore */ } } },

  // ---- HTTP ----
  async _post(path, body, timeoutMs) {
    const ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs || 8000) : null;
    try {
      const r = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
        credentials: 'same-origin',
        signal: ctl ? ctl.signal : undefined,
      });
      let j = null;
      try { j = await r.json(); } catch (e) { j = null; }
      return { status: r.status, body: j };
    } finally {
      if (timer) clearTimeout(timer);
    }
  },

  // 启动时鉴权：拿到账户摘要；拿不到就进 offline 模式（静态托管）。
  async init() {
    if (this.ready) return this.me;
    let res = null;
    try {
      res = await this._post('/api/auth', { key: this.key() }, 6000);
    } catch (e) {
      res = null;
    }
    if (res && res.status === 200 && res.body && res.body.ok) {
      this.me = res.body.account;
      this.offline = false;
    } else if (res && res.body && res.body.error && res.status !== 404) {
      // 服务器在，但拒绝了（限流等）：不当作离线，界面照常显示错误
      this.me = null;
      this.offline = false;
      this._lastError = res.body.error;
    } else {
      // 404 / 连不上 = 没有账户系统（python -m http.server）
      this.me = null;
      this.offline = true;
    }
    this.ready = true;
    this._emit();
    return this.me;
  },

  isAdmin() {
    if (this.offline) return true;                 // 单机沙盒 = 管理员（与 LocalServer 同口径）
    return !!(this.me && this.me.isAdmin);
  },

  // 界面上显示的名字：有账户用账户名，否则用本地游客名
  displayName() {
    if (this.me && this.me.name) return this.me.name;
    const g = (typeof window !== 'undefined') ? window.__game : null;
    return (g && g.player && g.player.name) || 'Guest';
  },

  errorText(code) {
    if (!code) return '';
    const key = 'UI/Account/Error/' + code;
    const t = (typeof I18N !== 'undefined') ? I18N.t(key, '') : '';
    return t || code;
  },

  // ---- 注册 / 登录 / 退登 ----
  // 三者成功都会改变身份 -> 必须重新入服，统一由调用方 reload。
  async register(name, pass, pass2) {
    if (this.offline) return { ok: false, error: 'offline' };
    const r = await this._post('/api/register', { key: this.key(), name, password: pass, password2: pass2 });
    if (r.body && r.body.ok) { this.me = r.body.account; this._emit(); return { ok: true }; }
    return { ok: false, error: (r.body && r.body.error) || 'network' };
  },

  async login(name, pass) {
    if (this.offline) return { ok: false, error: 'offline' };
    const r = await this._post('/api/login', { key: this.key(), name, password: pass });
    if (r.body && r.body.ok) { this.me = r.body.account; this._emit(); return { ok: true }; }
    return { ok: false, error: (r.body && r.body.error) || 'network' };
  },

  async logout() {
    if (this.offline) return { ok: false, error: 'offline' };
    const r = await this._post('/api/logout', { key: this.key() });
    if (r.body && r.body.ok) { this.me = null; this._emit(); return { ok: true }; }
    return { ok: false, error: (r.body && r.body.error) || 'network' };
  },

  // 重新拉一次账户摘要（被管理员改过等级/权限后用）
  async refresh() {
    if (this.offline) return null;
    try {
      const r = await this._post('/api/auth', { key: this.key() });
      if (r.body && r.body.ok) { this.me = r.body.account; this._lastError = null; this._emit(); }
      // 失败时记下原因（例如 ip_banned）：调用方据此决定要不要铺封禁整屏
      else if (r.body && r.body.error) this._lastError = r.body.error;
    } catch (e) { /* ignore */ }
    return this.me;
  },

  // ---- 管理员接口 ----
  async _admin(path, body) {
    if (!this.isAdmin()) return { ok: false, error: 'no_permission' };
    try {
      const r = await this._post('/api/admin/' + path, Object.assign({ key: this.key() }, body || {}), 12000);
      if (r.body && r.body.ok) return r.body;
      return { ok: false, error: (r.body && r.body.error) || 'network' };
    } catch (e) {
      return { ok: false, error: 'network' };
    }
  },
  adminList(q, offset, limit) { return this._admin('list', { q, offset, limit }); },
  adminStats() { return this._admin('stats', {}); },
  adminGet(id) { return this._admin('get', { id }); },
  adminUpdate(id, patch) { return this._admin('update', { id, patch }); },
  adminRemove(id) { return this._admin('remove', { id }); },
  adminInventory(id, op, petal, rarity, n) { return this._admin('inventory', { id, op, petal, rarity, n }); },
  // 封禁 / 解禁。封禁时长用 (amount, unit) 表达，unit = minute|hour|day|month|year；
  // perm = true 为无期封禁（此时忽略 amount/unit）。
  adminBan(id, amount, unit, perm) { return this._admin('ban', { id, amount, unit, perm: !!perm }); },
  adminUnban(id) { return this._admin('unban', { id }); },
  // IP 封禁：与账户封禁独立，且【一律永久】（没有时长参数）
  adminBanIp(ip) { return this._admin('banip', { ip }); },
  adminUnbanIp(ip) { return this._admin('unbanip', { ip }); },
  adminIpList() { return this._admin('iplist', {}); },
};
