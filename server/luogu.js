// server/luogu.js — 洛谷（www.luogu.com.cn）账号登录：靠【云剪贴板】取证，没有官方 OAuth。
//
// 流程（三方协议全在服务端，客户端只传"代码 + 剪贴板链接"）：
//   ① 本站生成一串 10 位代码，存进内存（TTL 10 分钟，只属于那一枚浏览器 key）；
//   ② 玩家登录洛谷 -> 新建云剪贴板 -> 把代码粘进去 -> 保存 -> 复制地址栏里 8 位的剪贴板 id；
//   ③ 玩家把 id 发回来，服务端去抓那个剪贴板，内容里必须有那串代码；
//   ④ 剪贴板是【登录状态下建的】，它的 user.uid 就是洛谷账号 —— 拿它当 subject。
//      代码只有发起登录的那个浏览器知道，所以"能改到那个剪贴板"就等于"能证明这个洛谷号是你的"。
//
// 【洛谷的防爬与限流】这里必须格外克制，否则轻则 429，重则整站 IP 被"安全访问中心"拦下：
//   · C3VK 挑战：首次请求会 302 + Set-Cookie: C3VK=xxxx（也有的版本是响应体里写 C3VK=...;），
//     带上这枚 cookie 重试才拿得到正常响应。UA 必须是浏览器 UA，并带 x-luogu-type / x-lentille-request，
//     否则永远只有 HTML 挑战页。
//   · 出站【全局】排队：同一时刻只发一个请求，两次之间至少 minIntervalMs；每分钟最多 maxPerMin 个。
//   · 命中 429 / 安全页：把整个客户端冷却一段时间（指数退避，最长 10 分钟），不再打。
//   · 结果缓存：同一个剪贴板 id 在 cacheMs 内不重复抓（玩家连点"验证"不会变成两次请求）。
//   · 不在任何定时任务里轮询洛谷：只有玩家点"验证"才发一次请求。
'use strict';

const https = require('https');
const http = require('http');
const net = require('net');
const tls = require('tls');

// 通过 HTTP 代理（CONNECT 隧道）访问 https：Node 不读系统代理设置，
// 所以要么设 luogu.proxy，要么这个进程直连。只用于"服务器所在地区被洛谷 451"时换出口。
class ProxyAgent extends https.Agent {
  constructor(proxy, opts) {
    super(opts || {});
    this.proxy = proxy || {};
  }
  createConnection(options, cb) {
    const p = this.proxy;
    const target = options.host + ':' + (options.port || 443);
    const sock = net.connect({ host: p.host, port: p.port }, () => {
      sock.write('CONNECT ' + target + ' HTTP/1.1\r\nHost: ' + target + '\r\n\r\n');
    });
    let buf = '';
    const onData = (d) => {
      buf += d.toString('latin1');
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) { if (buf.length > 8192) { sock.destroy(); cb(err('proxy_bad', 'challenge too large')); } return; }
      sock.removeListener('data', onData);
      if (!/^HTTP\/1\.[01] 2\d\d/.test(buf)) {
        sock.destroy();
        cb(err('proxy_failed', 'CONNECT ' + buf.split('\r\n')[0]));
        return;
      }
      const t = tls.connect({ socket: sock, servername: options.host }, () => cb(null, t));
      t.on('error', (e) => cb(e));
    };
    sock.on('data', onData);
    sock.on('error', (e) => cb(e));
    return undefined;
  }
}

// 洛谷要求的请求头（照 community 逆向的写法：没有这几个头，页面直接给安全访问中心）。
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/98.0.4758.102 Safari/537.36';

// 8 位小写字母数字，例如 lh5kfoty / tmvk1r4g
const ID_RE = /^[a-z0-9]{8}$/i;
// 玩家可能贴整条链接：https://www.luogu.com.cn/paste/abcdefgh（或 luogu.com、带查询串）
const LINK_RE = /(?:^|\/)(?:paste\/)?([a-z0-9]{8})(?:[?#/]|$)/i;

// 'http://u:p@127.0.0.1:7890' / '127.0.0.1:7890' / 'socks5://...'（socks 不支持，返回 null）→ {host,port}
function parseProxy(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;
  const withScheme = /^[a-z]+:\/\//i.test(s) ? s : ('http://' + s);
  try {
    const u = new URL(withScheme);
    if (u.protocol !== 'http:') return null;          // 只支持 http 代理（CONNECT）
    return { host: u.hostname, port: Number(u.port || 80) };
  } catch (e) { return null; }
}

function err(code, msg) {
  const e = new Error(msg || code);
  e.code = code;
  return e;
}

// 从玩家输入里取出 8 位剪贴板 id：支持裸 id / 完整链接 / 带 ?_contentOnly=1 的链接
function parsePasteId(input) {
  const s = String(input == null ? '' : input).trim();
  if (!s) return null;
  if (ID_RE.test(s)) return s.toLowerCase();
  const m = LINK_RE.exec(s);
  return m ? m[1].toLowerCase() : null;
}

// 云剪贴板内容里的代码判定：必须【整词】出现（前后不是字母数字），大小写不敏感。
// 玩家可能把那行代码单独粘一行，也可能顺手写了别的话 —— 只要代码在就算过。
function hasCode(content, code) {
  if (!content || !code) return false;
  const c = String(code).trim();
  if (c.length < 6) return false;
  const esc = c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(^|[^0-9A-Za-z])' + esc + '([^0-9A-Za-z]|$)', 'i').test(String(content));
}

class LuoguClient {
  // opts: { baseUrl, enabled, timeoutMs, minIntervalMs, maxPerMin, cacheMs, log }
  constructor(opts) {
    const o = opts || {};
    // 只允许 http(s) 根地址；末尾斜杠去掉，拼路径时不会出现 //。
    // 可指向自建反代（洛谷对境外/机房 IP 可能只给安全访问页，那时换个出口才有用）。
    this.baseUrl = String(o.baseUrl || '').replace(/\/+$/, '');
    // 【主机顺序很关键】洛谷的云剪贴板现在在 www.luogu.com 上；www.luogu.com.cn 对
    // 未登录请求会返回「安全访问中心」的中转页（内容是"即将离开洛谷 -> www.luogu.com"），
    // 只有拿到 JSON 才算成功。所以默认先试 .com，再退回 .cn；成功后把可用的那台记住。
    // 配了 baseUrl（自建出口 / 本地假剪贴板）就只用它，不再自动换。
    // 依次尝试：.com（国内可用，云剪贴板真正在服务的域名）-> .cn（匿名只给安全访问中心中转页）。
    // 成功的那台记下来。（社区「洛谷保存站」luogu.me 试过：它不是反代、只归档文章与讨论，
    // 且整站在 Vercel 的 Security Checkpoint 后面，机房出口一律 429 challenge —— 已剔除。）
    this.hosts = this.baseUrl ? [this.baseUrl] : ['https://www.luogu.com', 'https://www.luogu.com.cn'];
    this._base = null;                        // 已经验证可用的主机（成功一次就固定）
    // 可选：给所有请求带上一段 Cookie（写 config.json 的 luogu.cookie）。
    // 用途只有一个 —— 洛谷对「未登录」的请求可能只给安全访问中心中转页，
    // 这时运维可以在浏览器登录洛谷、把 Cookie 头整段抄进来，服务端就带着登录态去读。
    // 这一段只用于读取公开的云剪贴板，不涉及任何写操作。
    this.cookie = String(o.cookie || '').trim();
    // 可选 HTTP 代理（形如 http://127.0.0.1:7890 或 host:port）：
    // 中国境外某些地区的出口会被洛谷 451，用一个能访问的地区的代理即可。
    this.proxy = parseProxy(o.proxy);
    this._agent = this.proxy ? new ProxyAgent(this.proxy) : null;
    this.enabled = (o.enabled != null) ? !!o.enabled : true;
    this.timeoutMs = o.timeoutMs || 8000;
    this.minIntervalMs = o.minIntervalMs || 1200;   // 两次出站请求的最小间隔
    this.maxPerMin = o.maxPerMin || 15;             // 每分钟最多几个请求
    this.cacheMs = o.cacheMs || 8000;
    this.log = o.log || (() => {});
    this._lastAt = 0;            // 上一次请求发出的时刻（排队用）
    this._win = [];              // 最近一分钟的请求时刻
    this._coolUntil = 0;         // 429 / 安全页之后的冷却截止
    this._coolStep = 0;          // 冷却档位（指数退避）
    this._cache = new Map();     // id -> { at, value }
    this._queue = Promise.resolve();
  }

  // 排队：全局串行 + 最小间隔 + 每分钟配额。返回一个 await 得到的 promise（串行链路）。
  _acquire() {
    const run = async () => {
      const now = Date.now();
      if (now < this._coolUntil) throw err('luogu_cooling', 'cooling ' + Math.ceil((this._coolUntil - now) / 1000) + 's');
      // 一分钟窗口
      const since = now - 60000;
      this._win = this._win.filter((t) => t > since);
      if (this._win.length >= this.maxPerMin) throw err('luogu_busy', 'too many requests in a minute');
      const wait = Math.max(0, this._lastAt + this.minIntervalMs - now);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this._lastAt = Date.now();
      this._win.push(this._lastAt);
    };
    const p = this._queue.then(run, run);
    // 队列本身不能因为一次失败就断掉：吞掉错误，让后面的请求继续排队
    this._queue = p.catch(() => {});
    return p;
  }

  _url(id, base) {
    const u = new URL((base || this._base || this.hosts[0]) + '/paste/' + encodeURIComponent(id));
    u.searchParams.set('_contentOnly', '1');
    return u;
  }

  // 发一次 GET，返回 { status, headers, body }。不跟随跳转（C3VK 那一步要靠 302 的头）。
  _get(url, cookie) {
    return new Promise((resolve, reject) => {
      const headers = {
        'User-Agent': UA,
        'Accept': 'application/json; charset=UTF-8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'x-luogu-type': 'content-only',
        'x-lentille-request': 'content-only',
      };
      // 配置里的固定 Cookie + 本轮挑战拿到的 C3VK
      const ck = [this.cookie, cookie].filter(Boolean).join('; ');
      if (ck) headers.Cookie = ck;
      // http 只用于把 baseUrl 指到自建出口 / 本地假剪贴板（测试用）；线上洛谷一定是 https。
      const mod = (url.protocol === 'http:') ? http : https;
      const req = mod.request({
        hostname: url.hostname,
        port: url.port || ((url.protocol === 'http:') ? 80 : 443),
        path: url.pathname + url.search,
        method: 'GET',
        headers,
        agent: (url.protocol === 'https:' && this._agent) ? this._agent : undefined,
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => {
          body += d;
          if (body.length > 512 * 1024) { req.destroy(err('too_large')); }   // 正常剪贴板远小于这个
        });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      });
      // 网络层的错误统一折成 code='network'：Node 自己会抛 ECONNREFUSED / ENOTFOUND 之类的 code，
      // 直接透传出去会让上游按"未知错误"处理（连"要不要走兜底"都判不出来）。
      req.on('error', (e) => reject(err('network', String((e && e.code) || '') + ' ' + String((e && e.message) || e))));
      req.setTimeout(this.timeoutMs, () => { req.destroy(err('timeout')); });
      req.end();
    });
  }

  _mergeCookies(jar, setCookie) {
    const list = Array.isArray(setCookie) ? setCookie : (setCookie ? [setCookie] : []);
    for (const raw of list) {
      const kv = String(raw).split(';')[0].trim();
      const i = kv.indexOf('=');
      if (i <= 0) continue;
      jar[kv.slice(0, i)] = kv.slice(i + 1);
    }
    return Object.keys(jar).map((k) => k + '=' + jar[k]).join('; ');
  }

  // 冷却分两种：
  //   · security-page（安全访问中心）= 洛谷把这个出口 IP 当成机器流量，多半是暂时性的，
  //     只压 15s 让玩家能重试；真被长期拦就把 baseUrl 指到别的出口。
  //   · 429 = 明确的频率限制，指数退避（8s 起，最多 2 分钟）。
  // 以前两种都按 20s×2^n 一路爬到 10 分钟，玩家点两次就"一直在冷却"。
  _hitRateLimit(reason) {
    let ms;
    if (reason === '429') {
      this._coolStep = Math.min(this._coolStep + 1, 5);
      ms = Math.min(120000, 8000 * Math.pow(2, this._coolStep - 1));
    } else {
      this._coolStep = 0;
      ms = 15000;
    }
    this._coolUntil = Date.now() + ms;
    this.log('[luogu] 被限流/拦截（' + reason + '），冷却 ' + Math.round(ms / 1000) + 's');
  }

  // 单个主机上抓一次（含 C3VK 挑战最多三轮）。返回解析结果，失败抛带 code 的错误。
  async _fetchFrom(host, pid) {
    const url = this._url(pid, host);
    const jar = {};
    let last = null;
    for (let round = 0; round < 3; round++) {
      await this._acquire();
      last = await this._get(url, this._mergeCookies(jar, null));
      if (last.status === 302) { this._mergeCookies(jar, last.headers['set-cookie']); continue; }
      if (last.status === 429) throw err('luogu_busy');
      if (last.status === 451) throw err('luogu_region');        // 区域限制（中国大陆以外的出口常见）
      if (last.status === 404) throw err('paste_not_found');
      const inline = /C3VK=([A-Za-z0-9]+);/.exec(last.body || '');
      if (last.status !== 200) {
        if (inline) { jar.C3VK = inline[1]; continue; }
        throw err('luogu_upstream', 'http ' + last.status);
      }
      if (inline && round < 2) { jar.C3VK = inline[1]; continue; }
      // 「安全访问中心」= 洛谷给未登录 / 被拦请求的中转页（不是我们要的 JSON）。
      // 把中转页里指向的那条链接打出来，一眼就能看出它想让我们去哪个域名。
      if (last.body && last.body.indexOf('安全访问中心') >= 0) {
        const m = /https:\/\/[^\s"'<>]*\/paste\/[A-Za-z0-9]+/.exec(last.body);
        this.log('[luogu] 安全访问中心中转页（' + host + '），页面指向：' + (m ? m[0] : '（未找到链接）'));
        throw err('luogu_blocked');
      }
      return this._parse(pid, last.body);
    }
    throw err('luogu_upstream', 'no cookie round trip');
  }

  // 抓一个剪贴板：返回 { id, data(正文), user: { uid, name } }
  // 依次试 hosts（.com -> .cn，或只试配置的那一台），成功就把这台记住。
  async fetchPaste(id) {
    if (!this.enabled) throw err('luogu_off');
    const pid = parsePasteId(id);
    if (!pid) throw err('bad_paste');
    const c = this._cache.get(pid);
    if (c && Date.now() - c.at < this.cacheMs) return c.value;
    const order = this._base ? [this._base] : this.hosts.slice();
    let lastErr = null;
    let blocked = 0;
    let region = false;
    for (const host of order) {
      try {
        const out = await this._fetchFrom(host, pid);
        this._base = host;                    // 这台能用，之后只用它
        this._coolStep = 0;
        this._cache.set(pid, { at: Date.now(), value: out });
        if (this._cache.size > 200) {         // 简单上限，别让它无限涨
          const first = this._cache.keys().next().value;
          this._cache.delete(first);
        }
        return out;
      } catch (e) {
        lastErr = e;
        const code = String((e && e.code) || '');
        // 剪贴板不存在 / 出口被限流：换主机也没意义，直接抛
        if (code === 'paste_not_found' || code === 'luogu_busy') throw e;
        if (code === 'luogu_blocked') blocked++;
        if (code === 'luogu_region') region = true;
        this.log('[luogu] ' + host + ' 失败：' + code);
      }
    }
    // 所有主机都不行：被中转页拦 = 记一次限流（会短暂冷却）；区域限制只报错不冷却。
    // 报错取【信息量最大】的那个：区域限制说明出口地区不对，运维要动的是出口，
    // 而不是"洛谷今天抽风"。
    if (blocked) this._hitRateLimit('security-page');
    if (region) throw err('luogu_region');
    throw lastErr || err('luogu_upstream');
  }

  // 解出 paste 对象：正常是 { currentData: { paste: {...} } }；
  // 兜底再认 paste / data.paste 两层，以及 HTML 里 _feInjection 的转义 JSON。
  _parse(pid, body) {
    let j = null;
    try { j = JSON.parse(body); } catch (e) { j = null; }
    if (!j) {
      const m = /_feInjection\s*=\s*JSON\.parse\(decodeURIComponent\("([\s\S]*?)"\)\)/.exec(body || '');
      if (m) {
        try { j = JSON.parse(decodeURIComponent(m[1])); } catch (e) { j = null; }
      }
    }
    if (!j) throw err('luogu_bad_json');
    const paste = (j.currentData && j.currentData.paste)
      || j.paste
      || (j.data && j.data.paste)
      || null;
    // 判重：粘贴回来的 JSON 里若带 id，必须与请求的一致（防手滑粘成别的剪贴板）
    if (!paste) throw err('paste_not_found');
    const user = paste.user || null;
    const uid = user && (user.uid != null ? user.uid : user.id);
    if (uid == null) throw err('luogu_no_user');
    return {
      // 用粘贴自己报的 id（有的话）：客户端那条路径靠它判断"粘错剪贴板"
      id: String(paste.id || paste.pasteId || pid).toLowerCase(),
      data: String(paste.data == null ? '' : paste.data),
      user: { uid: String(uid), name: String((user && user.name) || '').slice(0, 40) },
    };
  }
}

module.exports = { LuoguClient, parsePasteId, hasCode, err };
