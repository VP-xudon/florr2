// account.js — 客户端账户状态（全局 Account）
//
// 身份 = 一枚【浏览器本地生成的长 key】，同时存在 localStorage 与 cookie（双份，见 key()）：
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
  isNew: false,      // 上次鉴权时服务端是否为这枚 key 现开了新游客号（身份断链信号）
  // 待确认的账号合并（服务端 /api/auth 带下来的）：{ self, other, provider, account }
  // 非 null 时合并弹窗（ui/merge-modal.js）会弹出来让玩家选留哪个账户。
  pendingMerge: null,
  offline: false,    // true = 这个服务器没有账户系统（静态托管 / 连不上）
  ready: false,      // init() 是否已完成
  _key: null,
  _listeners: [],

  // ---- 设备 key ----
  //
  // 这枚 key 必须"丢不掉"。它一旦丢，/api/auth 就查不到账户，服务端只好给你开一个新的游客号，
  // 原来的号从此失联（实测症状：重启浏览器后每次进游戏都是不同的游客号，最早那个再也回不来）。
  //
  // 所以同一枚 key 存【两份】：
  //   · localStorage['florr_key']：主存储，读写快、容量大；
  //   · cookie['florr_key']：兜底。浏览器的"清理浏览数据"里 cookie 与 localStorage 是两个
  //     独立的勾选项，隐私模式/策略清理/换 profile 也常常只清掉其中一个，双份才有冗余。
  // 两份不一致时以 localStorage 为准并回填 cookie —— 老用户的既有身份不能被改写。
  // 两份都没有才生成新的（真·新设备），生成后同时写入两份。
  _COOKIE: 'florr_key',
  _KEY_RE: /^[A-Za-z0-9_-]{16,200}$/,

  _readCookie() {
    try {
      const all = String(document.cookie || '').split(';');
      for (let i = 0; i < all.length; i++) {
        const part = all[i];
        const eq = part.indexOf('=');
        if (eq < 0) continue;
        if (part.slice(0, eq).trim() !== this._COOKIE) continue;
        let v = part.slice(eq + 1).trim();
        try { v = decodeURIComponent(v); } catch (e) { /* 保持原样 */ }
        return this._KEY_RE.test(v) ? v : '';
      }
    } catch (e) { /* 没有 document（node 侧测试）*/ }
    return '';
  },

  _writeCookie(k) {
    try {
      // Max-Age 400 天 = Chrome 对 Set-Cookie 的封顶值。
      // Secure 只在 https 下加：本地 http 调试时带上 Secure 会被浏览器整条丢弃。
      const sec = (location.protocol === 'https:') ? '; Secure' : '';
      document.cookie = this._COOKIE + '=' + encodeURIComponent(k) +
        '; Path=/; Max-Age=' + (400 * 24 * 3600) + '; SameSite=Lax' + sec;
    } catch (e) { /* ignore */ }
  },

  key() {
    if (this._key) return this._key;
    let ls = '';
    try { ls = localStorage.getItem('florr_key') || ''; } catch (e) { ls = ''; }
    if (!this._KEY_RE.test(ls)) ls = '';
    const ck = this._readCookie();
    let k = ls || ck;
    if (!k) k = Account.randomKey();
    // 哪一份缺就补哪一份（顺带修掉被写坏的那份）
    if (k !== ls) { try { localStorage.setItem('florr_key', k); } catch (e) { /* 隐私模式 */ } }
    if (k !== ck) this._writeCookie(k);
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

  // ---- 多窗口同步 ----
  // 同一枚 key 在同一个浏览器里被所有窗口共享（localStorage），所以它们指向【同一个账户】。
  // 一旦身份变了（登录 / 注册 / 退登 / 被改名 / 被封禁），其它窗口必须立刻跟上 ——
  // 否则它们会拿着旧身份继续写存档，多窗口之间状态就对不上了。
  //
  // 两条通道，任一条可用即可：
  //   · BroadcastChannel：同源窗口之间直接传消息（首选，不受存储配额影响）；
  //   · localStorage + storage 事件：老浏览器 / 隐私模式下的兜底。
  //     storage 事件【只在其它窗口触发】，天然不会自激。
  // 收到消息后一律【重新问服务端】，不采信消息里的内容 —— 以库为准，避免过期数据回灌。
  _SYNC_CH: 'florr-account',
  _SYNC_KEY: 'florr_auth_rev',

  _syncInit() {
    if (this._syncReady) return;
    this._syncReady = true;
    try {
      if (typeof BroadcastChannel === 'function') {
        this._bc = new BroadcastChannel(this._SYNC_CH);
        this._bc.onmessage = (e) => { this._onRemote(e && e.data); };
      }
    } catch (e) { this._bc = null; }
    try {
      window.addEventListener('storage', (e) => {
        if (e.key !== this._SYNC_KEY) return;
        this._onRemote({ type: 'changed' });
      });
    } catch (e) { /* ignore */ }
  },

  // 广播"身份可能变了"。只在【真的改了身份】之后调用，别在读取路径上调。
  _publish() {
    try { localStorage.setItem(this._SYNC_KEY, Date.now() + ':' + Math.random().toString(36).slice(2)); }
    catch (e) { /* 隐私模式：BC 仍可用 */ }
    if (this._bc) { try { this._bc.postMessage({ type: 'changed' }); } catch (e) { /* ignore */ } }
  },

  async _onRemote(msg) {
    if (!msg || msg.type !== 'changed' || this.offline) return;
    const prev = this._identity(this.me);
    await this.refresh({ silent: true });
    if (this._identity(this.me) === prev) return;      // 没变，忽略（重复消息 / 与自己无关）
    this._applyExternal(prev);
  },

  // 身份指纹：id / 类型 / 权限 / 封禁 / 名字，任一变化都算"变了"
  _identity(me) {
    if (!me) return 'none';
    // 绑定信息也算身份的一部分：别的窗口绑定了 GitHub / 微软账号，这里要跟着刷新。
    // 两个 provider 都进指纹：只绑 GitHub 的窗口不能被判成"没变"。
    const ms = this.msLink ? this.msLink() : null;
    const gh = this.ghLink ? this.ghLink() : null;
    const cp = this.cpLink ? this.cpLink() : null;
    const lg = this.lgLink ? this.lgLink() : null;
    return [me.id, me.kind || '', me.isAdmin ? 1 : 0,
      me.banned ? 1 : 0, me.banPerm ? 1 : 0, me.banUntil || 0, me.name || '',
      ms ? ('ms:' + (ms.email || ms.subject)) : 'ms:-',
      gh ? ('gh:' + (gh.email || gh.name || gh.subject)) : 'gh:-',
      cp ? ('cp:' + (cp.email || cp.name || cp.subject)) : 'cp:-',
      lg ? ('lg:' + (lg.name || lg.subject)) : 'lg:-'].join('|');
  },

  _applyExternal(prev) {
    // 被封禁：铺满整屏（与本人操作后看到的完全一样）
    if (typeof BanScreen !== 'undefined' && this.me && this.me.banned) {
      BanScreen.show(this.me);
      return;
    }
    // 准备页上的玩家名要跟着改（换身份不刷新页面，名字是手动刷的）
    if (typeof UI !== 'undefined' && UI._refreshConnectName) UI._refreshConnectName();
    // 账户 id 变了（注册 / 登录到别的号 / 退登）：在游戏里的窗口会话已经作废，
    // 服务端那边也已经把连接踢了；这里退回准备页，别让它挂着旧身份继续跑。
    const prevId = String(prev).split('|')[0];
    const curId = this.me ? String(this.me.id) : 'none';
    const g = (typeof window !== 'undefined') ? window.__game : null;
    if (g && g.joined && prevId !== curId) {
      if (typeof Chat !== 'undefined' && Chat.push) {
        Chat.push({ kind: 'sys', text: I18N.t('UI/Account/Reconnect') });
      }
      g.returnToStartScreen();
    }
  },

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
    this._syncInit();
    let res = null;
    try {
      res = await this._post('/api/auth', { key: this.key() }, 6000);
    } catch (e) {
      res = null;
    }
    if (res && res.status === 200 && res.body && res.body.ok) {
      this.me = res.body.account;
      // 待确认的账号合并：服务端在这个账户上挂着一条（两个账户撞了同一个第三方身份）
      this.pendingMerge = res.body.account.merge || null;
      // isNew = 服务端因为"没见过这枚 key"而现开了一个游客号。
      // 这是身份断链的唯一可靠信号（界面据此提示"可以找回原账号"），
      // 平时 /api/auth 命中已有账户时它一直是 false。
      this.isNew = !!res.body.isNew;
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
    // 从第三方授权页跳回来时会带 ?ms=bind|login / ?gh=... / ?cp=...：
    // 只用于提示，别留在地址栏里（三个 provider 都要清）。
    try {
      const u = new URL(location.href);
      let dirty = false;
      if (u.searchParams.has('ms')) { u.searchParams.delete('ms'); dirty = true; }
      if (u.searchParams.has('gh')) { u.searchParams.delete('gh'); dirty = true; }
      if (u.searchParams.has('cp')) { u.searchParams.delete('cp'); dirty = true; }
      if (dirty) history.replaceState(null, '', u.pathname + u.search + u.hash);
    } catch (e) { /* 老浏览器没有 URL/History API：忽略 */ }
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

  // ---- 第三方账号（官方口径：Discord / Apple -> 我们换 Microsoft / GitHub / CP）----
  // 绑定/登录是【整页跳转】：浏览器去第三方授权，回来时 URL 带 ?ms=bind|login
  // / ?gh=bind|login / ?cp=bind|login，页面重新启动后 /api/auth 拿到的就是新身份。
  // 所以这里只提供跳转地址与解绑。
  // provider 省略 = microsoft（兼容旧调用点）；三个 provider 的接口形状完全一致，
  // 差别只在入口路径（/api/ms|gh|cp/start），由服务端那张 OAUTH_PROVIDERS 表说了算。
  // 发起第三方授权。返回 Promise（不再同步返回 URL）：
  // key 是长期设备凭证，绝不能出现在 URL 里（会进访问日志 / Referer / 浏览器历史），
  // 所以先 POST 换一个带一次性事务的授权地址，再整页跳过去。
  // 服务端同时下发 HttpOnly 的 florr_oauth_tx cookie —— 回调必须带着它才认，
  // 这就是"把授权链接转发给别人也劫持不了"的那道锁（见整改计划 A2）。
  async startBind(provider) {
    const p = (provider === 'github') ? 'gh' : ((provider === 'cp' || provider === 'cpoauth') ? 'cp' : 'ms');
    const r = await this._post('/api/' + p + '/start', { key: this.key() });
    const body = r && r.body;
    if (!body || !body.ok || !body.url) {
      const err = (body && body.error) || 'network';
      throw new Error(err);
    }
    location.href = body.url;
    return body.url;
  },

  // 旧名保留：仍有调用方按"返回 URL"的语义用它，改成抛错更安全（不会再静默跳一个泄露 key 的地址）。
  bindUrl(provider) {
    // eslint-disable-next-line no-console
    console.warn('[account] bindUrl 已废弃，请改用 startBind(provider)');
    return this.startBind(provider);
  },

  // ---- 洛谷登录（没有官方 OAuth：云剪贴板取证，见 server/luogu.js）----
  // 与上面三家不同：不跳转，两步 XHR。① 要一段 10 位代码；② 拿剪贴板 id/链接换身份。
  async lgStart() {
    if (this.offline) return { ok: false, error: 'offline' };
    const r = await this._post('/api/lg/start', { key: this.key() }, 9000);
    const b = r.body || {};
    if (b.ok) return { ok: true, code: b.code, ttlMs: b.ttlMs };
    return { ok: false, error: b.error || 'network' };
  },
  async lgVerify(code, paste) {
    if (this.offline) return { ok: false, error: 'offline' };
    // 服务端要去抓洛谷的剪贴板，给足超时（它自己还有 8s 上游超时）
    const r = await this._post('/api/lg/verify', { key: this.key(), code, paste }, 20000);
    const b = r.body || {};
    if (b.ok) return { ok: true, mode: b.mode || 'bind', merge: !!b.merge };
    return { ok: false, error: b.error || 'network' };
  },

  // 解绑 = 这个账户不再跟微软账号走（存档还在，只是变回「只在这台浏览器上」）
  // 改名（官方口径）：随时能改、不需要密码、也不唯一。
  async rename(name) {
    if (this.offline) return { ok: false, error: 'offline' };
    if (this.me && this.me.nameLocked) return { ok: false, error: 'name_locked' };
    const r = await this._post('/api/rename', { key: this.key(), name });
    if (r.body && r.body.ok) {
      this.me = r.body.account;
      this._emit();
      this._publish();
      return { ok: true };
    }
    return { ok: false, error: (r.body && r.body.error) || 'network' };
  },

  // ---- 账号合并（两边撞号时由合并弹窗调用）----
  // keep = 'self'（留当前账户）| 'other'（留另一个）| 'cancel'（取消这次操作）
  // 服务端保证：无论留哪个，这枚 key 最后都落在保留的账户上，回执里直接给新身份。
  async merge(keep) {
    if (this.offline) return { ok: false, error: 'offline' };
    const r = await this._post('/api/merge', { key: this.key(), keep });
    const b = r.body || {};
    if (b.ok) {
      if (b.account) this.me = b.account;
      this.pendingMerge = (this.me && this.me.merge) || null;
      this._emit();
      this._publish();
      return { ok: true, cancelled: !!b.cancelled, kept: b.kept, removed: b.removed };
    }
    return { ok: false, error: b.error || 'network' };
  },

  // 登出【所有其它设备】：服务端删掉这个账户上除当前 key 之外的全部 key，
  // 并把那些连接踢下线。key 被偷 / 借出去的机器忘了退，就靠这一条止血。
  async logoutOthers() {    if (this.offline) return { ok: false, error: 'offline' };
    const r = await this._post('/api/logout', { key: this.key(), all: true });
    if (r.body && r.body.ok) return { ok: true, removed: r.body.removed || 0 };
    return { ok: false, error: (r.body && r.body.error) || 'network' };
  },

  // 丢掉这台浏览器上的 key（两份都丢）：下次 key() 会生成一枚新的 -> 服务端给一个新游客号。
  // 只在"退登"这条路上用；账号本身与第三方绑定不受影响。
  _dropKey() {
    this._key = null;
    try { localStorage.removeItem('florr_key'); } catch (e) { /* 隐私模式 */ }
    try { document.cookie = this._COOKIE + '=; Path=/; Max-Age=0'; } catch (e) { /* ignore */ }
  },

  // 本设备退出：只解绑这台浏览器的 key，别的设备照旧。
  // 退完这枚 key 在服务端什么都不代表，客户端换一枚新 key（= 新游客），要回原号得走第三方登录。
  async logoutDevice() {
    if (this.offline) return { ok: false, error: 'offline' };
    const r = await this._post('/api/logout', { key: this.key() });
    this._dropKey();
    await this.refresh();
    this._publish();
    if (r.body && r.body.ok) return { ok: true };
    return { ok: false, error: (r.body && r.body.error) || 'network' };
  },

  // 全设备退出：服务端作废这个账户上的【所有】key（含本机），绑定全部保留。
  // 因此退完还能用微软 / GitHub / CP / 洛谷登录回到同一个账户。
  async logoutAll() {
    if (this.offline) return { ok: false, error: 'offline' };
    const r = await this._post('/api/logout', { key: this.key(), scope: 'all' });
    this._dropKey();
    await this.refresh();
    this._publish();
    if (r.body && r.body.ok) return { ok: true, removed: r.body.removed || 0 };
    return { ok: false, error: (r.body && r.body.error) || 'network' };
  },

  // 这个账户绑定的第三方账号里有没有微软 / GitHub（用于 UI 与跨窗口指纹）
  msLink() {
    const ls = (this.me && this.me.links) || [];
    return ls.find((l) => l && l.provider === 'microsoft') || null;
  },

  ghLink() {
    const ls = (this.me && this.me.links) || [];
    return ls.find((l) => l && l.provider === 'github') || null;
  },

  // CP（cpoauth.com）。一个账户可以同时绑多个平台，所以这几个查询彼此独立、
  // 谁都不排除谁 —— UI 按「已经绑了哪些」决定还剩哪几个按钮要显示。
  cpLink() {
    const ls = (this.me && this.me.links) || [];
    return ls.find((l) => l && l.provider === 'cpoauth') || null;
  },

  // 洛谷（云剪贴板取证）：subject 是 "luogu:<uid>"
  lgLink() {
    const ls = (this.me && this.me.links) || [];
    return ls.find((l) => l && l.provider === 'luogu') || null;
  },

  // 重新拉一次账户摘要（被管理员改过等级/权限/封禁后用）。
  // opts.silent = 不广播（接收别的窗口的通知时用，避免来回弹）。
  async refresh(opts) {
    if (this.offline) return null;
    const prev = this._identity(this.me);
    try {
      const r = await this._post('/api/auth', { key: this.key() });
      if (r.body && r.body.ok) { this.me = r.body.account; if (r.body.isNew) this.isNew = true; this._lastError = null; this._emit(); }
      // 失败时记下原因（例如 ip_banned）：调用方据此决定要不要铺封禁整屏
      else if (r.body && r.body.error) this._lastError = r.body.error;
    } catch (e) { /* ignore */ }
    // 身份真的变了才广播：管理端改名 / 封禁也要同步到其它窗口
    if (!(opts && opts.silent) && this._identity(this.me) !== prev) this._publish();
    return this.me;
  },

  // ---- 公会（Guild）----
  //
  // 公会成员关系落库（服务端 server/db.js 的 guilds / guild_members），摘要随 /api/auth 下发：
  //   Account.me.guild       = null 或 { id, name, tag, motd, leader(我是不是会长), count }
  //   Account.me.guildInvite = null 或 { guildId, name, tag, from }（10 分钟过期）
  // 所以每次成功回执之后都要把摘要刷新一次，界面（ui/guild-ui.js）只读摘要与 /api/guild/info。
  // 统一的返回形状与其它接口一致：{ ok, … } 或 { ok:false, error }。
  async _guild(path, body) {
    if (this.offline) return { ok: false, error: 'offline' };
    try {
      const r = await this._post('/api/guild/' + path, Object.assign({ key: this.key() }, body || {}));
      const b = r.body || {};
      if (b.ok) {
        if (b.account) this.me = b.account;
        this._emit();
        return b;
      }
      return { ok: false, error: b.error || 'network' };
    } catch (e) {
      return { ok: false, error: 'network' };
    }
  },
  // 建会：名字 3~13（可含空格与 -_）、标签 2~4 个字母数字；门槛 = 已取名且等级 ≥ 25。
  guildCreate(name, tag) { return this._guild('create', { name, tag }); },
  // 退会：会长还有别人时服务端回 409 leader_cannot_leave（必须先转让）。
  guildLeave() { return this._guild('leave', {}); },
  // 邀请 / 踢人 / 转让 / 改公告：都只有会长能做。
  guildInvite(name) { return this._guild('invite', { name }); },
  guildKick(name) { return this._guild('kick', { name }); },
  guildTransfer(name) { return this._guild('transfer', { name }); },
  guildMotd(text) { return this._guild('motd', { text }); },
  // 接受 / 拒绝别人发来的邀请
  guildAccept() { return this._guild('accept', {}); },
  guildDecline() { return this._guild('decline', {}); },
  // 成员列表（在线状态与所在地图只有服务端知道）：{ ok, guild, members:[…] }
  guildInfo() { return this._guild('info', {}); },
  // 公开招募：搜索（空关键词 = 推荐列表）/ 请求加入 / 会长查看申请 / 批准 / 忽略
  guildSearch(q) { return this._guild('search', { q: String(q || '') }); },
  guildRequest(id) { return this._guild('request', { id: Number(id) || 0 }); },
  guildRequests() { return this._guild('requests', {}); },
  guildReqAccept(id) { return this._guild('req-accept', { id: Number(id) || 0 }); },
  guildReqDecline(id) { return this._guild('req-decline', { id: Number(id) || 0 }); },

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
  // 改【已装上槽位】的花瓣：op='set' 换卡 / op='clear' 清空
  adminSlots(id, op, slot, petal, rarity) { return this._admin('slots', { id, op, slot, petal, rarity }); },
  // 封禁 / 解禁。封禁时长用 (amount, unit) 表达，unit = minute|hour|day|month|year；
  // perm = true 为无期封禁（此时忽略 amount/unit）。
  adminBan(id, amount, unit, perm) { return this._admin('ban', { id, amount, unit, perm: !!perm }); },
  adminUnban(id) { return this._admin('unban', { id }); },
  // IP 封禁：与账户封禁独立，且【一律永久】（没有时长参数）
  adminBanIp(ip) { return this._admin('banip', { ip }); },
  adminUnbanIp(ip) { return this._admin('unbanip', { ip }); },
  adminIpList() { return this._admin('iplist', {}); },
  // 管理员换绑 / 解绑第三方账号。provider = microsoft | github | cpoauth | luogu（换绑只动这一个平台）
  adminRebind(id, subject, provider) { return this._admin('rebind', { id, subject, provider }); },
  adminUnbind(id, provider) { return this._admin('unbind', { id, provider }); },
};
