// server.js — florr2 联机服务端（零依赖）
//
// 用法：
//   node server.js            # 默认 http://localhost:8080/
//   node server.js 9000       # 指定端口
//   node server.js --port 9000 --host 0.0.0.0
//
// 它同时做两件事：
//   ① 静态文件服务：与 python -m http.server 完全一样地托管本目录（浏览器直接打开根路径即可）；
//   ② 权威模拟 + WebSocket：把 js/net/server.js 的 LocalServer 放进 Node 里跑，
//      每个连接 = 一个会话（一个玩家），共享同一张地图 / 同一批生物 / 同一份聊天。
//
// 仍然保留纯静态模式：用 python -m http.server 打开时连不上 WebSocket，
// 客户端会自动回退到进程内 LocalNet（单机模拟，行为与以前一致）。
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const zlib = require('zlib');
const { AccountStore, chooseDbPath } = require('./server/db');
const { AccountApi, ipOf, normIp, setTrustProxy, setRateConfig } = require('./server/api');
const { LuoguClient } = require('./server/luogu');
const { MicrosoftOAuth, GitHubOAuth, CpOAuth } = require('./server/oauth');
const { loadConfig, createAdminIds } = require('./server/config');
const geo = require('./server/geo');
const macaron = require('./server/macaron-page');

const ROOT = __dirname;
// 快照间隔：必须与 js/sim/constants.js 的 SNAP_DT 一致（SNAP_HZ = TICK_HZ / SNAP_EVERY_TICKS）
const SNAP_DT = 1 / (25 / 2);  // 12.5Hz
const TICK_MS = 16;
const MAX_PLAYERS = 32;
// 同一个 IP 最多几条 WS 连接（防一个脚本占满全服；NAT 后面的人共用额度但 4 条够用）
// 与单连接令牌桶一起可由 config.json 的 rate 覆盖（见 applyRateConfig）。
let MAX_CONN_PER_IP = 4;
let WS_BURST = 240;      // 单连接令牌桶容量（突发）
let WS_PER_SEC = 120;    // 单连接每秒回填条数

// 把 config.json 的 rate 应用到本进程：HTTP 侧交给 AccountApi，WS 侧改本文件的三个上限。
// 只覆盖写了的键，其余保持默认值。
function applyRateConfig(rate) {
  const o = rate || {};
  if (typeof o.maxConnPerIp === 'number' && o.maxConnPerIp > 0) MAX_CONN_PER_IP = Math.floor(o.maxConnPerIp);
  if (typeof o.wsBurst === 'number' && o.wsBurst > 0) WS_BURST = Math.floor(o.wsBurst);
  if (typeof o.wsPerSec === 'number' && o.wsPerSec > 0) WS_PER_SEC = Math.floor(o.wsPerSec);
  setRateConfig(o);
}

// ---------------- 命令行 ----------------
// 配置文件（config.json）：微软登录的 client id / secret / 管理员名单都从这里读，
// 代码里【不写死任何凭据】。字段说明见 server/config.js。
// --config 要在别的地方用到之前就解析出来，所以这里先粗读一遍 argv（完整解析在 main 里）
let config = null;
// 配置文件路径（--config / -c）：管理员名单的热读也要用同一个路径
function configFileArg() {
  const i = process.argv.findIndex((a) => a === '--config' || a === '-c');
  return (i > 0 && process.argv[i + 1] && process.argv[i + 1][0] !== '-') ? process.argv[i + 1] : '';
}
const configFile = configFileArg();
function loadConfigOnce() {
  if (config) return config;
  config = loadConfig({ root: ROOT, file: configFile });
  return config;
}
loadConfigOnce();

function parseArgs(argv) {
  let port = 8080;
  let host = '0.0.0.0';
  const out = {
    port, host,
    db: null,             // --db <path>：跳过首次询问直接指定数据库
    // ---- 微软账号（官方用 Discord / Apple，这里换成 Microsoft）----
    msClientId: '',       // --ms-client-id：Azure 应用（客户端）ID
    msClientSecret: '',   // --ms-client-secret：Web 应用需要；公共客户端可以不给
    msTenant: 'common',   // --ms-tenant：common / organizations / 具体租户
    // ---- GitHub 账号（与微软并列，provider 相互独立）----
    ghClientId: '',       // --gh-client-id：GitHub OAuth App 的 Client ID
    ghClientSecret: '',   // --gh-client-secret：换 access_token 必须要它
    // ---- CP 账号（cpoauth.com，与上面两个并列、独立）----
    cpClientId: '',       // --cp-client-id：CP OAuth 应用的 Client ID
    cpClientSecret: '',   // --cp-client-secret：public client + PKCE 时可以不给
    oauthDev: false,      // --oauth-dev：不联外网，走本站的模拟授权页（离线对齐用）
    publicUrl: '',        // --public-url：反代后面的对外地址（拼 redirect_uri）
    noRestart: false,     // --no-restart：备份后不自重启（交给进程管理器）
    backupAt: '02:30',    // 每日备份 + 重启的时刻（北京时间）
    backupKeep: 14,
    unbanIps: [],         // --unban-ip <ip>：启动时解封这些 IP（可重复）
    // --trust-proxy：相信 x-forwarded-for（只有部署在可信反代后面才该开）。
    // 默认关：直连公网时，客户端自己填这个头就能绕过 IP 封禁 / 限流 / 撞库锁。
    trustProxy: false,
    // --config <path>：指定配置文件（默认读仓库根目录的 config.json）
    config: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '-p') out.port = parseInt(argv[++i], 10);
    else if (a === '--host') out.host = argv[++i];
    else if (a === '--db') out.db = argv[++i];
    // 账号体系已经没有密码了（官方口径），--admin-pass / --reset-admin-pass 直接忽略并提示。
    else if (a === '--admin-pass' || a === '--reset-admin-pass') {
      const next = argv[i + 1];
      if (next && next[0] !== '-') i++;
      out.warnNoPass = true;
    }
    else if (a === '--ms-client-id') out.msClientId = argv[++i] || '';
    else if (a === '--ms-client-secret') out.msClientSecret = argv[++i] || '';
    else if (a === '--ms-tenant') out.msTenant = argv[++i] || 'common';
    else if (a === '--gh-client-id') out.ghClientId = argv[++i] || '';
    else if (a === '--gh-client-secret') out.ghClientSecret = argv[++i] || '';
    else if (a === '--cp-client-id') out.cpClientId = argv[++i] || '';
    else if (a === '--cp-client-secret') out.cpClientSecret = argv[++i] || '';
    else if (a === '--oauth-dev') out.oauthDev = true;
    else if (a === '--public-url') out.publicUrl = (argv[++i] || '').replace(/\/+$/, '');
    else if (a === '--no-restart') out.noRestart = true;
    // 停服状态下解封 IP：被封的 IP 连不到 /api，管理端也就没法自救 —— 这是唯一的口子。
    else if (a === '--unban-ip') {
      const next = argv[i + 1];
      if (next && next[0] !== '-') { out.unbanIps.push(next); i++; }
    }
    else if (a === '--trust-proxy') out.trustProxy = true;
    else if (a === '--config' || a === '-c') out.config = argv[++i] || '';
    else if (a === '--backup-at') out.backupAt = argv[++i] || out.backupAt;
    else if (a === '--backup-keep') out.backupKeep = parseInt(argv[++i], 10) || out.backupKeep;
    else if (/^\d+$/.test(a)) out.port = parseInt(a, 10);
  }
  if (!Number.isFinite(out.port)) out.port = 8080;
  if (!out.host) out.host = '0.0.0.0';
  return out;
}

// ---------------- 静态文件 ----------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.tmj': 'application/json; charset=utf-8',
  '.tsj': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.crb': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

// 静态托管的黑名单：这些路径**永远不对外**。
// 少了这道闸，`GET /data/online.db` 就能把整个账户库（密码哈希 + 全部 key 哈希 +
// 每个人的背包存档）原样下载走 —— 这是最严重的一类事故，必须挡在路径解析这一层。
const DENY_DIRS = new Set(['data', 'dev', 'docs', 'server', 'scripts', 'tools', 'node_modules']);
const DENY_EXT = new Set(['.db', '.sqlite', '.sqlite3', '.log', '.pem', '.key', '.env', '.bak']);

// ---- 公开资源【白名单】----
// 为什么不是继续加黑名单：黑名单永远漏掉"下一个新文件"。`config.json` 就是这么漏的 ——
// 它既不在 DENY_DIRS（根目录），`.json` 也不在 DENY_EXT，于是 GET /config.json 能直接
// 下载走 OAuth client secret（见 docs/SECURITY_REMEDIATION_PLAN 的 A1）。
// 改成白名单之后，任何新加的文件默认就是不可访问的，要暴露必须显式登记。
//   ① 根目录只放行页面入口那几个文件；
//   ② 其余一律必须在 PUBLIC_DIRS 之下；
//   ③ 扩展名还要在 PUBLIC_EXT 里（双保险：.json 允许，但只有 assets/ 下的才算）。
const PUBLIC_EXT = new Set([
  '.html', '.css', '.js', '.mjs',
  '.svg', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.bmp', '.avif',
  '.txt', '.tmj', '.tsj', '.json',
  // .crb = 从 SVG 矢量提取的碰撞箱（js/sim/crb.js 运行时按需 fetch）。
  // 漏了它会让客户端拿不到精确轮廓、退回兜底形状，与服务端碰撞判定不一致
  // —— 表现为"明明没碰到却被弹开 / 明明碰到了却没伤害"（整改计划 §15.2-2）。
  '.crb',
  '.ttf', '.otf', '.woff', '.woff2',
  '.mp3', '.ogg', '.wav',
]);
// 根目录允许直接访问的文件（页面入口 + 图标 + 爬虫约定）
const PUBLIC_ROOT_FILES = new Set(['index.html', 'favicon.ico', 'robots.txt', 'manifest.webmanifest']);
// 允许公开的顶层目录（注意带斜杠：避免 "assets2/" 这种前缀误判）
const PUBLIC_DIRS = ['assets/', 'css/', 'js/'];

// 【运行时登记的"绝对不可公开"精确路径】（小写、POSIX 风格、相对 ROOT）。
// 白名单只能按"目录 + 扩展名"放行，管不住"有人把配置文件放进公开目录"这种部署：
//   `node server.js --config assets/private-config.json`
// 那样 assets/ 是公开目录、.json 是公开扩展名，配置里的 OAuth secret 就又能下载了。
// 所以启动时把【实际生效的配置文件】精确登记进来，先于白名单判定（整改计划 §15.2-2）。
const DENY_EXACT = new Set();

// 相对路径是否允许对外。rel 必须是已 decode + normalize 的 POSIX 风格相对路径。
function isPublicPath(rel) {
  if (!rel || rel.indexOf('\0') >= 0) return false;
  // 精确拒绝优先于一切白名单（见 DENY_EXACT 的注释）
  if (DENY_EXACT.has(rel.toLowerCase())) return false;
  const segs = rel.split('/');
  for (const seg of segs) {
    if (!seg) return false;                          // 空段（// 或结尾斜杠）直接拒
    if (seg[0] === '.') return false;                // .git / .workbuddy-ai / .env / ..
  }
  // DENY_DIRS 只拦【顶层目录】（data/ dev/ docs/ …）。
  // 不能按任意层级的段名匹配：数据表已经迁到 assets/data/（公开前端资源），
  // 按段名连坐会把 assets/data/*.json 全部 403，联机页面直接白屏。
  if (DENY_DIRS.has((segs[0] || '').toLowerCase())) return false;
  const ext = path.extname(rel).toLowerCase();
  if (!ext || !PUBLIC_EXT.has(ext)) return false;
  if (DENY_EXT.has(ext)) return false;               // 双保险（两个集合理论上不重叠）
  if (segs.length === 1) return PUBLIC_ROOT_FILES.has(rel.toLowerCase());
  const top = segs[0].toLowerCase() + '/';
  return PUBLIC_DIRS.indexOf(top) >= 0;
}

// 旧的黑名单判定：保留给"动态挡掉数据库所在目录"这类补丁用，
// 真正的放行判断已经改成上面的白名单。
function denyRelPath(rel) {
  const segs = rel.split('/');
  for (const seg of segs) {
    if (!seg) continue;
    if (seg[0] === '.') return true;                 // .git / .workbuddy-ai / .codebuddy / .env
  }
  // 同上：DENY_DIRS 只按顶层目录判定，避免误杀 assets/data/*
  if (DENY_DIRS.has((segs[0] || '').toLowerCase())) return true;
  if (DENY_EXT.has(path.extname(rel).toLowerCase())) return true;
  // SQLite 旁路文件：online.db-wal / online.db-shm（extname 只看最后一个点，挡不住）
  if (/\.(db|sqlite3?)(-(wal|shm|journal))?$/i.test(rel)) return true;
  return false;
}

// 统一安全响应头。CSP 里 Google Fonts 是唯一的外部来源（index.html 的字体）。
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "img-src 'self' data: blob:",
  "font-src 'self' data: https://fonts.gstatic.com",
  "connect-src 'self' ws: wss: https://fonts.googleapis.com https://fonts.gstatic.com",
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "media-src 'self' data: blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

function securityHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': CSP,
  };
}

function serveStatic(req, res) {
  let p;
  try {
    p = decodeURIComponent(String(req.url || '/').split('?')[0].split('#')[0]);
  } catch (e) {
    res.writeHead(400); res.end('Bad Request'); return;
  }
  if (p.endsWith('/')) p += 'index.html';
  const rel = path.normalize(p).replace(/^([/\\])+/, '').split(path.sep).join('/');
  if (denyRelPath(rel)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden');
    return;
  }
  const file = path.join(ROOT, rel);
  // 目录穿越防护：解析后的路径必须仍在项目根目录里
  if (!file.startsWith(ROOT + path.sep) && file !== ROOT) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  // 【白名单 + 真实路径校验】：
  //   ① 请求路径本身要在公开白名单里；
  //   ② 解开软链接/目录联接后【真实路径】也必须在项目内、且仍在白名单里 ——
  //      否则 assets/ 里放一个指向 ../config.json 的符号链接就能绕过第 ① 步。
  //      这两步都在 stat 之前做，不依赖文件是否存在。
  if (!isPublicPath(rel)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden');
    return;
  }
  fs.realpath(file, (rpErr, real) => {
    if (rpErr || !real) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    if (real !== ROOT && !real.startsWith(ROOT + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('403 Forbidden');
      return;
    }
    const realRel = path.relative(ROOT, real).split(path.sep).join('/');
    if (realRel && !isPublicPath(realRel)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('403 Forbidden');
      return;
    }
    fs.stat(real, (err, st) => {
      if (err || !st.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 Not Found');
        return;
      }
      const type = MIME[path.extname(real).toLowerCase()] || 'application/octet-stream';
      res.writeHead(200, Object.assign({
        'Content-Type': type,
        'Content-Length': st.size,
        'Cache-Control': 'no-cache',
      }, securityHeaders()));
      if (req.method === 'HEAD') { res.end(); return; }
      fs.createReadStream(real).pipe(res);
    });
  });
}

// ---------------- 沙箱：把浏览器模拟模块装进 Node ----------------
const noop = () => {};

function makeFakeCtx() {
  return new Proxy({}, {
    get(t, k) {
      if (k === 'canvas') return { width: 0, height: 0 };
      if (k === 'measureText') return () => ({ width: 0 });
      if (k === 'getImageData') return () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 });
      if (k === 'createLinearGradient' || k === 'createRadialGradient') return () => ({ addColorStop: noop });
      if (k === 'createPattern') return () => null;
      if (k in t) return t[k];
      return noop;
    },
    set(t, k, v) { t[k] = v; return true; },
  });
}
function makeFakeCanvas() {
  return { width: 0, height: 0, style: {}, getContext: () => makeFakeCtx(), toDataURL: () => 'data:,' };
}

function buildSandbox() {
  const sandbox = {
    console,
    setTimeout, clearTimeout, setInterval, clearInterval, setImmediate,
    performance,
    Math, Date, JSON, Promise, Map, Set, WeakMap, WeakSet, Symbol, Reflect, Proxy,
    Object, Array, Number, String, Boolean, Error, TypeError, RangeError,
    Uint8Array, Uint8ClampedArray, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array,
    Float32Array, Float64Array, ArrayBuffer, DataView,
    isFinite, isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent, escape, unescape,
    URL, URLSearchParams, TextEncoder, TextDecoder,
    DecompressionStream, Blob, Response, ReadableStream, AbortController,
    atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
    btoa: (s) => Buffer.from(String(s), 'binary').toString('base64'),
    structuredClone,
    queueMicrotask,
    requestAnimationFrame: (fn) => setTimeout(() => fn(performance.now()), 16),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.navigator = { userAgent: 'florr2-node-server' };
  sandbox.devicePixelRatio = 1;
  sandbox.location = { href: 'http://localhost/', search: '', protocol: 'http:', host: 'localhost' };
  sandbox.document = {
    baseURI: 'http://localhost/',
    cookie: '',
    readyState: 'complete',
    createElement: (tag) => (tag === 'canvas' ? makeFakeCanvas()
      : { style: {}, appendChild: noop, removeChild: noop, setAttribute: noop, classList: { add: noop, remove: noop } }),
    createElementNS: () => ({ style: {}, appendChild: noop, setAttribute: noop, querySelectorAll: () => [] }),
    getElementById: () => null,
    querySelector: () => null,
    body: { appendChild: noop, removeChild: noop },
    documentElement: { style: {} },
    addEventListener: noop,
    fonts: { load: () => Promise.resolve(), ready: Promise.resolve() },
    importNode: (x) => x,
  };
  class FakeImage {
    constructor() { this.naturalWidth = 0; this.naturalHeight = 0; this.width = 0; this.height = 0; this.complete = false; }
    set src(v) { this._src = v; }
    get src() { return this._src; }
    decode() { return Promise.resolve(); }
    addEventListener() {}
  }
  sandbox.Image = FakeImage;

  // fetch：http://localhost/xxx -> 项目目录里的文件（地图 / .crb / SVG 全走这一条）
  sandbox.fetch = function (input) {
    const raw = String(input && input.url ? input.url : input);
    const noQuery = raw.split('#')[0].split('?')[0];
    const rel = noQuery.replace(/^[a-z]+:\/\/[^/]+\//i, '').replace(/^\/+/, '');
    const file = path.join(ROOT, decodeURIComponent(rel));
    return fs.promises.readFile(file).then((buf) => ({
      ok: true,
      status: 200,
      url: raw,
      text: async () => buf.toString('utf8'),
      json: async () => JSON.parse(buf.toString('utf8')),
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      headers: { get: () => null },
    })).catch(() => ({ ok: false, status: 404, url: raw, text: async () => '', json: async () => ({}) }));
  };
  return sandbox;
}

// 服务端不画图，只需要这些浏览器模块的接口存在、且“素材不可用”（走 .crb 预制碰撞箱）。
const STUB_SRC = `
// 服务端没有像素素材，但有【离线矢量外形表】assets/data/mob-shapes.js（WORLD_SCRIPTS 已加载）。
// 用它按与浏览器端同一条公式算出碰撞轮廓 —— 否则所有没有 .crb 的物种（蚂蚁全家 5/6/7）
// 在服务端 shape 恒为 null：花瓣打不到它们、它们也打不到玩家（"和玩家没有伤害"）。
function _stubMobShape(key) {
  var D = (typeof window !== 'undefined') ? window.MOB_SHAPES : null;
  if (!D) return null;
  var bare = String(key).replace(/^mob/, '');
  return D[key] || D[bare] || null;
}
var SpriteStore = {
  images: {}, sources: {},
  // ready 语义 = "这张贴图可用"。服务端只有矢量外形，所以只对 MOB_SHAPES 里有的键为真。
  // 唯一消费方是 Mob._ensureShape 的 mob<id>_body 判定（蚂蚁的程序化身体）。
  ready: function (key) { return !!_stubMobShape(key); },
  get: function () { return null; },
  getImage: function () { return null; },
  load: function () { return Promise.resolve(null); },
  loadAll: function () { return Promise.resolve(); },
  // 与 js/assets.js 的 vectorContour 同口径：viewBox 归一化 [0,1] -> [-0.5,0.5]。
  // 服务端量不到像素裁剪比例（_cropRect），按"不裁剪"换算（cropR≈0.996，误差 <0.5%）。
  contour: function (key, size) {
    var sh = _stubMobShape(key);
    if (!sh || !sh.pts || sh.pts.length < 3) return null;
    var pts = [], rad = 0;
    for (var i = 0; i < sh.pts.length; i++) {
      var x = sh.pts[i][0] - 0.5, y = sh.pts[i][1] - 0.5;
      pts.push([x, y]);
      var d = Math.sqrt(x * x + y * y);
      if (d > rad) rad = d;
    }
    return { pts: pts, r: rad || 0.5 };
  },
  mobPivot: function () { return { x: 0, y: 0 }; },
  _cropRatio: function () { return null; },
  canvasFlip: function () { return null; },
  artCanvas: function () { return null; },
  prewarmMobs: function () { return Promise.resolve(); },
};
// CardRenderer 不再是桩：js/cards.js 会被真实加载（见 WORLD_SCRIPTS）。
var SpiderGait = {
  ensure: function () { return Promise.resolve(); },
  ready: function () { return false; },
  bodyUrl: function () { return null; },
  legs: function () { return null; },
  prewarm: function () { return Promise.resolve(); },
};
var AntArt = {
  prewarm: function () { return Promise.resolve(); },
  draw: function () {},
  of: function () { return null; },
  ready: function () { return false; },
  ensure: function () {},
  drawOver: function () {},
};
// assets.js 里的凸包（mob.js 的轮廓提取要用，服务端不加载 assets.js）
function convexHull(points) {
  const pts = points.slice().sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  if (pts.length < 3) return pts;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  upper.pop(); lower.pop();
  return lower.concat(upper);
}
`;

// 按 index.html 的脚本顺序取模拟需要的模块（跳过纯客户端模块）。
// map.js 必须在 sim/constants.js 之前：constants 里的 MOB_WALK_LIMIT_R 读 GARDEN_TILE。
const WORLD_SCRIPTS = [
  'js/util.js',
  // 语言包不在这里：官方 .txt 由 loadI18nPacks() 直接读盘注入（见 loadWorld），
  // 不再有生成出来的 en_US.js。
  'js/lang.js',
  // 项目自建文案（js/i18n-extra.js）必须也在服务端注册：
  // 服务端代码大量使用只有它才有的键 —— Status/Poison/Name（中毒死因）、
  // Mobs/pollen_shot/Name（花粉实体名）、Chat/Sys/* 与 Chat/Command/*（系统消息）。
  // 少了这一行，服务端 I18N.t 全部返回 <键名>，玩家会直接看到 "<Status/Poison/Name>"。
  // 位置固定在 lang.js 之后：addPack 依赖 I18N 已经建好。
  'js/i18n-extra.js',
  'assets/data/mob-shapes.js',
  'js/map.js',
  'js/sim/constants.js',
  // 传送门的纯数学：player.js 的场力与 map.js 的门表都要读它，必须在两者之前。
  'js/sim/portals.js',
  'js/sim/scheduler.js',
  'js/data.js',
  // 等级<->经验换算：全工程唯一实现，依赖 data.js 的 LEVEL_XP / xpForLevel。
  'js/sim/level.js',
  'js/sim/exit.js',
  'js/sim/status.js',
  'js/sim/physics.js',
  'js/sim/crb.js',
  // 卡面/实体几何的唯一来源：多体实体数量、阵型布局、直径换算全部在这里。
  // 服务端不画图，但【阵型多体的站位】必须与客户端同一份表 —— 以前用桩替掉它，
  // 结果 peas / orange / stinger 的所有子实体都堆在同一个点上（看起来只剩一个）。
  'assets/data/petal-metrics.js',
  'js/cards.js',
  'js/ai.js',
  'js/petal-effects.js',
  'js/mob-fx.js',
  'js/sim/mob-shape.js',
  // 天赋数据表：Player.recompute 要读它（Talents.tier），必须排在 player.js 之前
  'js/talents-data.js',
  'js/sim/player.js',
  'js/sim/mob.js',
  'js/net/protocol.js',
  'js/net/server.js',
  'js/net/inventory.js',
  'js/net/spawn.js',
  'js/net/combat.js',
  'js/net/ant.js',
  // ocean 生物周期行为（jellyfish/leech/shell/starfish/hermit 的 onTick/onDeath 钩子）：
  // sysMobTraits 每步都会调 _oceanMobTick，漏加载会在第一次 step 直接抛异常。
  'js/net/ocean.js',
  // Jungle 生物周期行为（Bush/Firefly/Battery 钩子 + 白蚁丘实例）：
  // sysMobTraits 每步调 _jungleTick，漏加载会在第一次 step 直接抛异常。
  'js/net/jungle.js',
  // Sewers 生物周期行为（Garbage 产 Fly / Silverfish 抱 Garbage / 闪避白字）：
  'js/net/sewers.js',
  'js/net/session.js',
  'js/net/account.js',
  // 天赋系统（服务端权威）：给 LocalServer.prototype 挂 talentsBuy/Refund/Reset/Info，
  // 必须排在 session.js 之后（要用 this.session()）、account.js 之后（同一批 mixin）
  'js/net/talents.js',
  'js/net/snapshot.js',
  'js/net/world.js',
  'js/net/sys.js',
  'js/net/chat-server.js',
  // 多地图：WorldSet（每图一个 LocalServer）+ 传送门读条系统。
  // 必须排在 net/server.js 之后（要给 LocalServer.prototype 挂 sysPortals）。
  'js/net/worlds.js',
  'js/net/portals.js',
];

// 语言包：直接读官方 assets/static/i18n/<code>/*.txt（与浏览器端 js/i18n-load.js 同一套规则）。
// 服务端不生成任何中间 json/js —— 生成的包会和原始 txt 脱节。
const I18N_FILES = ['achievements', 'attributes', 'chat', 'commands', 'drops', 'format',
  'maps', 'mobs', 'petals', 'rarities', 'talents', 'tutorial', 'ui'];

// 游戏数据表：直接读 assets/data/*.json（与浏览器端 js/data-load.js 读的是同一批文件）。
// 浏览器侧由 data-load.js 同步 XHR 拼成 window.GAME_DATA；服务端在这里读盘注入
// sandbox.window.GAME_DATA（结构完全一致），data.js / talents-data.js 只认这一个全局。
const GAME_DATA_FILES = ['rarities', 'levels', 'petals', 'mobs', 'talents', 'behaviors-mobs', 'behaviors-petals'];
function loadGameData() {
  const dir = path.join(ROOT, 'assets', 'data');
  const raw = {};
  for (const name of GAME_DATA_FILES) {
    try { raw[name] = JSON.parse(fs.readFileSync(path.join(dir, name + '.json'), 'utf8').replace(/^\uFEFF/, '')); }
    catch (e) { raw[name] = null; }
  }
  return {
    rarities: raw.rarities,
    levels: raw.levels,
    petals: raw.petals,
    mobs: raw.mobs,
    talents: raw.talents,
    behaviors: { mobs: raw['behaviors-mobs'], petals: raw['behaviors-petals'] },
  };
}

function loadI18nPack(code) {
  const dict = {};
  const dir = path.join(ROOT, 'assets', 'static', 'i18n', code);
  for (const name of I18N_FILES) {
    const file = path.join(dir, name + '.txt');
    let txt = '';
    try { txt = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch (e) { continue; }
    for (const raw of txt.split('\n')) {
      const line = raw.replace(/\r$/, '').trim();
      if (!line || line[0] === '#') continue;
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const k = line.slice(0, eq).trim();
      if (!k) continue;
      dict[k.indexOf('/') >= 0 ? k : (name + '/' + k)] = line.slice(eq + 1);
    }
  }
  return dict;
}

// ---- 快照字段表：唯一声明处是 js/net/protocol.js（客户端与沙箱共用同一份）----
// Node 侧不能直接 require 那个文件（它用 const 声明，是给 vm 里用的），
// 所以由 loadWorld() 从沙箱里取出来存到这里。取不到就【不省略字段】——
// 宁可多发几十字节，也不能省了客户端补不回来的键。
let SNAP_THIN_FIELDS = null;
let SNAP_THIN_NULLS = null;
let SNAP_PETAL_THIN = null;
let FX_FIELDS = null;

function loadWorld() {
  const sandbox = buildSandbox();
  const ctx = vm.createContext(sandbox);
  vm.runInContext(STUB_SRC, ctx, { filename: 'browser-stubs.js' });
  // 语言包必须在 data.js 之前就位（data.js 解析期就用 I18N.t 构建类型表）
  sandbox.window.I18N_EN = loadI18nPack('en_US');
  sandbox.window.I18N_ZH_CN = loadI18nPack('zh_CN');   // 与 js/lang.js 的变量名一致
  // 数据表（assets/data/*.json）同理：data.js / talents-data.js 解析期就构建类型表
  sandbox.window.GAME_DATA = loadGameData();
  let src = '';
  for (const f of WORLD_SCRIPTS) {
    src += '\n// ===== ' + f + ' =====\n' + fs.readFileSync(path.join(ROOT, f), 'utf8') + '\n';
  }
  vm.runInContext(src, ctx, { filename: 'florr2-world.js' });
  // 快照字段表：vm 里的顶层 const 在【全局词法作用域】里，不是 context 的属性，
  // 只能 runInContext 取表达式（直接读 ctx.SNAP_ENT_THIN 永远是 undefined）。
  SNAP_THIN_FIELDS = vm.runInContext('SNAP_ENT_THIN', ctx);
  SNAP_THIN_NULLS = vm.runInContext('SNAP_ENT_THIN_NULL', ctx);
  SNAP_PETAL_THIN = vm.runInContext('SNAP_PETAL_THIN', ctx);
  FX_FIELDS = vm.runInContext('FX_FIELDS', ctx);
  return { ctx, sandbox };
}

// ---------------- WebSocket（RFC 6455，手写，无依赖） ----------------
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function wsAccept(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

// ---------------- 二进制帧（能力协商后才启用） ----------------
// 下行：opcode 0x2，首字节 0x01 表示"deflate-raw 压过的 JSON"。
//   快照 JSON 里重复的键（"x"、"y"、"rarity"…）极多，deflate 通常压到 1/8 ~ 1/12，
//   25Hz × N 玩家省下来的下行带宽很可观；解压前客户端只认 magic。
// 上行：opcode 0x2，首字节 0x02 = 输入帧，定长 14 字节：
//   [0]=0x02 [1..4]=f32 dx [5..8]=f32 dy [9]=u8 mode [10..13]=f32 viewR
//   输入是每 tick 一次的固定结构，用 JSON 每帧发 ~70 字节纯属浪费。
const BIN = {
  SNAP: 0x01,
  INPUT: 0x02,
  INPUT_LEN: 14,
};
// 远处生物坐标表只拿来喂小地图的圆点：25Hz 发 2600 条坐标纯粹浪费带宽

const BIN_SNAP_HEAD = Buffer.from([BIN.SNAP]);
// 输入帧的 mode 下标（与客户端 INPUT_MODE_IDS 必须一致）
const INPUT_MODE_IDS = ['normal', 'reach', 'detect'];

function binSnapFrame(snap) {
  // level 4：比 level 1 小约 6%（快照里大量重复键，压缩率还有余量），
  // 单份耗时 ~0.1ms，12.5Hz × 多玩家仍是可忽略量级。
  const packed = zlib.deflateRawSync(Buffer.from(JSON.stringify({ t: 'snap', snap }), 'utf8'), { level: 4 });
  return Buffer.concat([BIN_SNAP_HEAD, packed]);
}

function binInputDecode(buf) {
  if (!buf || buf.length !== BIN.INPUT_LEN || buf[0] !== BIN.INPUT) return null;
  const dx = buf.readFloatLE(1);
  const dy = buf.readFloatLE(5);
  const viewR = buf.readFloatLE(10);
  // 移动意图必须是有限、归一化分量；否则拒绝整条帧，不让 NaN/Infinity 进入模拟。
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || Math.abs(dx) > 1 || Math.abs(dy) > 1) return null;
  const input = { dx, dy, mode: INPUT_MODE_IDS[buf[9]] || 'normal' };
  if (Number.isFinite(viewR) && viewR > 0) input.viewR = viewR;
  return input;
}

const WS_MAX_FRAME_BYTES = 256 * 1024;
const WS_MAX_MESSAGE_BYTES = 256 * 1024;
const WS_MAX_INPUT_BUFFER_BYTES = 512 * 1024;
const WS_MAX_FRAGMENTS = 64;
const WS_FRAGMENT_TIMEOUT_MS = 5000;
const WS_PARTIAL_FRAME_TIMEOUT_MS = 10000;
const WS_INPUT_BURST_BYTES = 512 * 1024;
const WS_INPUT_BYTES_PER_SEC = 128 * 1024;
const WS_INPUT_FRAME_BURST = 256;
const WS_INPUT_FRAMES_PER_SEC = 128;
const WS_MAX_OUTPUT_FRAME_BYTES = 1024 * 1024;
const WS_MAX_OUTPUT_BUFFER_BYTES = 2 * 1024 * 1024;

function wsFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
  const len = data.length;
  let head;
  if (len < 126) {
    head = Buffer.allocUnsafe(2);
    head[1] = len;
  } else if (len < 65536) {
    head = Buffer.allocUnsafe(4);
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.allocUnsafe(10);
    head[1] = 127;
    head.writeUInt32BE(0, 2);
    head.writeUInt32BE(len, 6);
  }
  head[0] = 0x80 | opcode;
  return Buffer.concat([head, data]);
}

class WSConn {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.fragParts = null;
    this.fragBytes = 0;
    this.fragCount = 0;
    this.fragOp = 0;
    this.fragTimer = null;
    this.partialTimer = null;
    this.closed = false;
    this.byteTokens = WS_INPUT_BURST_BYTES;
    this.byteTokenAt = Date.now();
    this.frameTokens = WS_INPUT_FRAME_BURST;
    this.frameTokenAt = Date.now();
    // 客户端在 join 里声明 bin:1 才走二进制：老客户端 / 脚本照旧吃 JSON。
    this.bin = false;
    this.onmessage = null;
    this.onclose = null;
    socket.setNoDelay(true);
    socket.on('data', (d) => this._onData(d));
    socket.on('close', () => this._closed());
    socket.on('error', () => this._closed());
  }
  _clearTimers() {
    if (this.fragTimer) clearTimeout(this.fragTimer);
    if (this.partialTimer) clearTimeout(this.partialTimer);
    this.fragTimer = null;
    this.partialTimer = null;
  }
  _closed() {
    if (this.closed) return;
    this.closed = true;
    this._clearTimers();
    this.fragParts = null;
    this.buf = Buffer.alloc(0);
    if (this.onclose) this.onclose();
  }
  _hardClose() {
    if (this.closed) return;
    this.closed = true;
    this._clearTimers();
    this.fragParts = null;
    this.buf = Buffer.alloc(0);
    if (this.onclose) this.onclose();
    try { this.socket.destroy(); } catch (e) { /* ignore */ }
  }
  _armPartialTimer() {
    if (this.partialTimer) return;
    this.partialTimer = setTimeout(() => this.close(1002, 'partial frame timeout'), WS_PARTIAL_FRAME_TIMEOUT_MS);
    if (this.partialTimer.unref) this.partialTimer.unref();
  }
  _clearPartialTimer() {
    if (this.partialTimer) clearTimeout(this.partialTimer);
    this.partialTimer = null;
  }
  _startFragment(opcode, payload) {
    this.fragParts = [payload];
    this.fragBytes = payload.length;
    this.fragCount = 1;
    this.fragOp = opcode;
    this.fragTimer = setTimeout(() => this.close(1002, 'fragment timeout'), WS_FRAGMENT_TIMEOUT_MS);
    if (this.fragTimer.unref) this.fragTimer.unref();
  }
  _finishFragment() {
    const parts = this.fragParts || [];
    const opcode = this.fragOp;
    const whole = Buffer.concat(parts, this.fragBytes);
    if (this.fragTimer) clearTimeout(this.fragTimer);
    this.fragTimer = null;
    this.fragParts = null;
    this.fragBytes = 0;
    this.fragCount = 0;
    this.fragOp = 0;
    this._deliver(opcode, whole);
  }
  _chargeInput(bytes) {
    const now = Date.now();
    this.byteTokens = Math.min(WS_INPUT_BURST_BYTES,
      this.byteTokens + Math.max(0, now - this.byteTokenAt) / 1000 * WS_INPUT_BYTES_PER_SEC);
    this.byteTokenAt = now;
    if (bytes > this.byteTokens) { this.close(1008, 'input byte rate'); return false; }
    this.byteTokens -= bytes;
    return true;
  }
  _chargeFrame() {
    const now = Date.now();
    this.frameTokens = Math.min(WS_INPUT_FRAME_BURST,
      this.frameTokens + Math.max(0, now - this.frameTokenAt) / 1000 * WS_INPUT_FRAMES_PER_SEC);
    this.frameTokenAt = now;
    if (this.frameTokens < 1) { this.close(1008, 'input frame rate'); return false; }
    this.frameTokens -= 1;
    return true;
  }
  _deliver(opcode, payload) {
    if (opcode === 0x2) { this._emit(payload); return; }
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(payload); }
    catch (e) { this.close(1007, 'invalid utf8'); return; }
    this._emit(text);
  }
  _onData(chunk) {
    if (this.closed || this.socket.destroyed) return;
    if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk);
    // 按原始入站字节收费，覆盖未完整组帧、控制帧与分片头，不只统计业务 payload。
    if (!this._chargeInput(chunk.length)) return;
    if (this.buf.length + chunk.length > WS_MAX_INPUT_BUFFER_BYTES) {
      this.close(1009, 'input buffer too large'); return;
    }
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    for (;;) {
      if (this.buf.length < 2) { this._armPartialTimer(); return; }
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if ((b0 & 0x70) !== 0 || !masked) { this.close(1002, 'bad frame flags'); return; }
      if (![0x0, 0x1, 0x2, 0x8, 0x9, 0xA].includes(opcode)) { this.close(1002, 'bad opcode'); return; }
      if (len === 126) {
        if (this.buf.length < 4) { this._armPartialTimer(); return; }
        len = this.buf.readUInt16BE(2);
        if (len < 126) { this.close(1002, 'noncanonical length'); return; }
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) { this._armPartialTimer(); return; }
        const hi = this.buf.readUInt32BE(2), lo = this.buf.readUInt32BE(6);
        if (hi !== 0 || lo < 65536) { this.close(hi ? 1009 : 1002, 'bad 64-bit length'); return; }
        len = lo;
        off = 10;
      }
      const control = opcode >= 0x8;
      if (control && (!fin || len > 125)) { this.close(1002, 'bad control frame'); return; }
      if (len > WS_MAX_FRAME_BYTES) { this.close(1009, 'frame too large'); return; }
      if (opcode === 0x8 && len === 1) { this.close(1002, 'bad close frame'); return; }
      if (this.buf.length < off + 4) { this._armPartialTimer(); return; }
      const mask = this.buf.subarray(off, off + 4);
      off += 4;
      if (this.buf.length < off + len) { this._armPartialTimer(); return; }
      // 空帧/控制帧同样消耗解析预算，防止大量极短帧绕过纯字节限流。
      if (!this._chargeFrame()) return;
      const payload = Buffer.from(this.buf.subarray(off, off + len));
      this.buf = this.buf.subarray(off + len);
      this._clearPartialTimer();
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];

      if (control) {
        if (opcode === 0x8) {
          let code = 1000, reason = '';
          if (payload.length >= 2) {
            code = payload.readUInt16BE(0);
            const validCode = (code >= 3000 && code <= 4999)
              || [1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014].includes(code);
            if (!validCode) { this.close(1002, 'bad close code'); return; }
            try { reason = new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(2)); }
            catch (e) { this.close(1007, 'invalid close reason'); return; }
          }
          this.close(code, reason); return;
        }
        if (opcode === 0x9) this._sendRaw(0xA, payload);
        continue;
      }
      if (opcode === 0x0) {
        if (!this.fragParts) { this.close(1002, 'unexpected continuation'); return; }
        this.fragCount++;
        this.fragBytes += payload.length;
        if (this.fragCount > WS_MAX_FRAGMENTS || this.fragBytes > WS_MAX_MESSAGE_BYTES) {
          this.close(1009, 'fragmented message too large'); return;
        }
        this.fragParts.push(payload);
        if (fin) this._finishFragment();
        continue;
      }
      if (this.fragParts) { this.close(1002, 'interleaved data frame'); return; }
      if (fin) this._deliver(opcode, payload);
      else this._startFragment(opcode, payload);
      if (this.closed) return;
    }
  }
  // data: string（文本 JSON）或 Buffer（二进制帧）
  _emit(data) {
    if (!this.onmessage) return;
    try { this.onmessage(data); } catch (e) { console.error('[ws] 消息处理失败：', e && e.stack || e); }
  }
  _sendRaw(opcode, payload) {
    if (this.closed || this.socket.destroyed) return false;
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
    if (data.length > WS_MAX_OUTPUT_FRAME_BYTES) { this.close(1009, 'output frame too large'); return false; }
    const frame = wsFrame(opcode, data);
    const queued = Number(this.socket.writableLength) || 0;
    if (queued + frame.length > WS_MAX_OUTPUT_BUFFER_BYTES) {
      if (opcode === 0x8) this._hardClose();
      else this.close(1013, 'slow consumer');
      return false;
    }
    try { return this.socket.write(frame); }
    catch (e) { this._closed(); return false; }
  }
  send(obj) {
    if (this.bin && obj && obj.t === 'snap') {
      this._sendRaw(0x2, binSnapFrame(obj.snap));
      return;
    }
    this._sendRaw(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
  }
  close(code, reason) {
    if (this.closed) return;
    const reasonParts = [];
    let reasonBytes = 0, chars = 0;
    for (const ch of String(reason || '')) {
      if (chars++ >= 60) break;
      const part = Buffer.from(ch, 'utf8');
      if (reasonBytes + part.length > 123) break;
      reasonParts.push(part);
      reasonBytes += part.length;
    }
    // 按 Unicode code point 截断，保证 close reason 不会从多字节 UTF-8 中间切断。
    const reasonBuf = Buffer.concat(reasonParts, reasonBytes);
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code || 1000, 0);
    reasonBuf.copy(payload, 2);
    this._sendRaw(0x8, payload);
    if (this.closed) return;
    this.closed = true;
    this._clearTimers();
    this.fragParts = null;
    this.buf = Buffer.alloc(0);
    if (this.onclose) this.onclose();
    try { this.socket.end(); } catch (e) { /* ignore */ }
  }
}

// ---------------- 启动 ----------------
async function main() {
  const args = parseArgs(process.argv.slice(2));
// 只有明确开了 --trust-proxy 才读 x-forwarded-for；否则一律用 socket 地址。
// --trust-proxy 一旦出现就是 true；没出现再看 config.json 的 trustProxy
setTrustProxy(args.trustProxy || config.trustProxy === true);
  // 限流参数（config.json 的 rate）：反代 / NAT 后面全服共用一个出口 IP 时，
  // 默认的「每 IP 90 次/5 分钟」会被全服一起吃掉，这里允许部署方自己调。
  applyRateConfig(config.rate);
  const { port, host } = args;

  // ---- 账户数据库：必须在加载世界之前打开（路径不对要立刻失败，而不是跑起来才炸）----
  const dbFile = await chooseDbPath({ file: args.db, defaultPath: path.join(ROOT, 'data', 'online.db') });
  // 数据库目录可能被 --db / FLORR_DATA_DIR 指到项目里的任意子目录：
  // 静态托管必须跟着把它挡掉（默认的 data/ 本来就在黑名单里）。
  {
    const rel = path.relative(ROOT, path.dirname(dbFile));
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const seg = rel.split(path.sep)[0];
      if (seg) DENY_DIRS.add(seg.toLowerCase());
    }
  }
  // 账号体系没有密码（官方口径：绑定第三方账号），open() 不再需要任何凭据
const store = new AccountStore(dbFile).open({});
  console.log('[db] 数据库：' + dbFile + '（' + store.stats().guests + ' 游客 / ' + store.stats().users + ' 已绑定）');
  // --unban-ip：停服状态下解封（被封 IP 连不到 /api，管理端救不了自己）
  for (const raw of args.unbanIps) {
    const ip = normIp(raw);
    if (!ip) { console.log('[db] --unban-ip 参数无效：' + raw); continue; }
    const r = store.unbanIp(ip);
    console.log('[db] 解封 IP ' + ip + (r.removed ? '（已移除）' : '（本来就不在封禁表里）'));
  }

  console.log('[server] 加载世界模块…');
  const { ctx, sandbox } = loadWorld();
  await vm.runInContext('CRB.loadAll()', ctx);
  // 多地图：一张地图 = 一个 LocalServer 世界，统一由 WorldSet 管理。
  // 启动时解析所有地图（碰撞体 + 生成区 + 门表），并且每张图都在 addWorld 里
  // 立即 initMap 预装全图生物（不再等玩家进图，也不分帧懒铺）。
  vm.runInContext('window.__srv = new WorldSet()', ctx);
  const srv = vm.runInContext('window.__srv', ctx);
  // 接上账户库：is_admin 仅作客户端摘要缓存；权威权限通过下方 adminCheck 按 config.json 现判。
  // 血量上限也只由服务端计算（单机模式没有账户库）。
  srv.accountsEnabled = true;
  // 【权限的权威判定注入进世界】：HTTP 侧与游戏侧必须用同一个 isAdminId，
  // 否则撤权只对 HTTP 生效、游戏里照样能 /give（见整改计划 B3）。
  // 传函数而不是布尔值：config.json 改了名单，下一次调用就是新结果，不用重启。
  srv.adminCheck = (accountId) => api.isAdminId(accountId);
  srv.defaultWorld = 'garden';
  // 库 -> 世界：profile 请求要能读到库里的权威状态；markDirty 要能立刻写穿。
  // 【必须在 addWorld 之前设】：世界创建时会把这两个回调复制到自己身上。
  srv.loadAccountState = (id) => store.loadState(id);
  srv.flushDirty = flushDirty;
  // 实装所有地图：扫描 assets/static/maps/*.tmj（排除 .tmj.bak 备份）。
  // 每张图一个 LocalServer 世界；传送门只要目标地图在这里加载过就能通
  // （目标文件不存在的门，如 desert 的 to_pyramid 没有 pyramid.tmj，会由 portalOff 自动关闭）。
  const MAP_DIR = path.join(ROOT, 'assets', 'static', 'maps');
  const MAP_NAMES = fs.readdirSync(MAP_DIR)
    .filter((f) => /\.tmj$/i.test(f))
    .map((f) => f.slice(0, -4))
    .sort();
  if (!MAP_NAMES.includes(srv.defaultWorld)) MAP_NAMES.unshift(srv.defaultWorld);
  for (const name of MAP_NAMES) {
    const t0 = Date.now();
    sandbox.__mapData = await vm.runInContext(
      "loadGardenData('assets/static/maps/" + name + ".tmj')", ctx);
    const m = vm.runInContext('createGardenMap(__mapData)', ctx);
    srv.addWorld(name, m);
    console.log('[server] 地图 ' + name + ' 就绪：' + m.width + '×' + m.height + ' 格，'
      + (m.spawnZones || []).length + ' 个生成区，' + (m.portals || []).length + ' 道门（'
      + (Date.now() - t0) + 'ms）');
  }
  const map = srv.worlds.get(srv.defaultWorld).map;
  // 接上账户库：is_admin 仅作客户端摘要缓存；权威权限通过下方 adminCheck 按 config.json 现判。
  // 血量上限也只由服务端计算（单机模式没有账户库）。
  const accountsEnabled = true;
  // 等级<->经验换算的唯一实现（js/sim/level.js，与客户端同一份）。
  // 管理端写库必须走它，否则会出现「改了等级经验没变」这种互不一致的行。
  const LevelMath = vm.runInContext('LevelMath', ctx);
  // 所有世界都在 addWorld 时预装好了全图生物（initMap），这里不需要再触发一次。
  console.log('[server] 世界就绪：' + (map.name || 'map') + '，' + (map.spawnZones || []).length + ' 个生成区'
    + '，共 ' + srv.worlds.size + ' 张地图');

  // 每个 WebSocket 连接 = 一个会话（一个玩家）
  const clients = new Map();      // conn -> { id, session, accountId }
  let nextSessId = 1;

  // 会话 -> 连接（踢人/推刷新用）
  const connOfAccount = (accountId) => {
    for (const [conn, st] of clients) if (st.accountId === accountId && st.id != null) return conn;
    return null;
  };

  // ---- 账户 HTTP 接口 ----
  // 微软登录/绑定（官方是 Discord / Apple）。没给 --ms-client-id 且没开 --oauth-dev 时
// enabled=false：前端会把绑定按钮藏起来，账号就退化成纯浏览器游客（等于官方不登录）。
const msOauth = new MicrosoftOAuth({
  // 优先级：命令行 > 环境变量 > config.json > 空（空 = 不启用微软登录）
  clientId: args.msClientId || process.env.FLORR_MS_CLIENT_ID || config.ms.clientId,
  clientSecret: args.msClientSecret || process.env.FLORR_MS_CLIENT_SECRET || config.ms.clientSecret,
  tenant: args.msTenant || process.env.FLORR_MS_TENANT || config.ms.tenant || 'common',
  baseUrl: args.publicUrl || process.env.FLORR_PUBLIC_URL || config.ms.publicUrl || '',
  dev: !!args.oauthDev,
  log: (m) => console.log(m),
});
// GitHub 登录/绑定：与微软并列、完全独立。两个都没配时账号退化成纯浏览器游客。
// GitHub 换 access_token 必须要 client_secret，所以缺一个就视为未启用。
const ghOauth = new GitHubOAuth({
  clientId: args.ghClientId || process.env.FLORR_GH_CLIENT_ID || config.github.clientId,
  clientSecret: args.ghClientSecret || process.env.FLORR_GH_CLIENT_SECRET || config.github.clientSecret,
  baseUrl: args.publicUrl || process.env.FLORR_PUBLIC_URL || config.github.publicUrl || '',
  dev: !!args.oauthDev,
  log: (m) => console.log(m),
});
// CP 登录/绑定（cpoauth.com）：与上面两个并列、完全独立，接口形状一模一样。
// 优先级同样：命令行 > 环境变量 > config.json > 空（空 = 不启用，按钮自动藏掉）。
const cpOauth = new CpOAuth({
  clientId: args.cpClientId || process.env.FLORR_CP_CLIENT_ID || config.cp.clientId,
  clientSecret: args.cpClientSecret || process.env.FLORR_CP_CLIENT_SECRET || config.cp.clientSecret,
  baseUrl: args.publicUrl || process.env.FLORR_PUBLIC_URL || config.cp.publicUrl || '',
  scope: process.env.FLORR_CP_SCOPE || config.cp.scope || '',
  dev: !!args.oauthDev,
  log: (m) => console.log(m),
});
// 洛谷登录（没有官方 OAuth）：靠玩家的【云剪贴板】取证，见 server/luogu.js。
// 默认就启用（只要服务器能访问洛谷）；luogu.enabled=false 可以关掉。
// 关键在限流：客户端内部是全局串行队列 + 最小间隔 + 每分钟配额 + 429 冷却，
// 永远只在玩家点"验证"时出站一次，不做任何轮询。
const luogu = new LuoguClient({
  enabled: (config.luogu.enabled == null) ? true : config.luogu.enabled === true,
  log: (m) => console.log(m),
});
// 管理员名单：只认 config.json 的 adminIds（账户号，不是邮箱/oid，也没有命令行参数）。
// 交给 createAdminIds()：它按文件 mtime 重读，所以改完配置不用重启。
const adminIds = createAdminIds({ root: ROOT, file: configFile });
// 配置文件【无论放在哪】都不能被静态托管读到：把它精确登记进不可公开集合。
// 只登记"落在项目根内"的情况（根外的本来就不在公开范围里）。
{
  try {
    const cfgAbs = path.resolve(ROOT, configFile || 'config.json');
    const rel = path.relative(ROOT, cfgAbs);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      DENY_EXACT.add(rel.split(path.sep).join('/').toLowerCase());
    }
  } catch (e) { /* 路径异常时忽略：白名单本身仍然拦得住根目录的 config.json */ }
}
const api = new AccountApi({
    store,
    levelMath: LevelMath,
    ms: msOauth,
    gh: ghOauth,
    cp: cpOauth,
    luogu,
    // 合法花瓣 key：管理端改槽位时校验（PETAL_TYPES 只在 vm 里，Node 侧拿不到）
    petalKeys: new Set(vm.runInContext('PETAL_TYPES', ctx).map((t) => t.key)),
    // slug -> type.key：管理端/指令填的是 slug（basic），背包键必须是 type.key（p1），
    // 否则写进去的库存客户端永远查不到（"加了卡但背包里没有"）。
    petalKeyOf: (slug) => {
      const t = vm.runInContext('PETAL_TYPES', ctx).find((x) => x && x.slug === slug);
      return t ? t.key : null;
    },
    adminIds,
    trustProxy: !!args.trustProxy,
    isOnline: (id) => !!connOfAccount(id),
    // 公会成员列表要显示"所在地图 + 在线/离线"：这些只有内存在知道
    locate: (id) => {
      const s = sessOfAccount(id);
      return { online: !!s, map: s ? String(s.world || '') : '' };
    },
    // 公会状态变了（入会/退会/换会长/改公告）：戳相关账户重新拉一次摘要
    pokeGuild: (ref) => pokeGuildRef(ref),
    // 踢下线：先发一条明确的 kick（客户端据此重新加载），再关连接，
    // 最后把这个账户的会话【移出世界】—— 只关连接会走"掉线保留"，
    // 玩家还会在世界里站 30s（管理端删号/改名之后也会看到这个鬼影）。
    // reason / extra：客户端靠它决定"看到什么"（封禁要把 banPerm/banUntil 一起带过去，
    // 这样封禁页是【立刻】铺上的，不用等客户端再跑一趟 /api/auth）。
    // 与 kickIp / kickKey 同一套口径：发 kick → 关连接 → 会话移出世界。
    kick: (id, reason, extra) => {
      const why = reason || 'account';
      const msg = Object.assign({ t: 'kick', reason: why }, extra || {});
      for (const [c, st] of clients) {
        if (!st || st.accountId !== id) continue;
        try { c.send(msg); } catch (e) { /* ignore */ }
        setTimeout(() => { try { c.close(4001, why); } catch (e) { /* ignore */ } }, 50);
        if (st.id != null) { try { srv.removeSession(st.id); } catch (e) { /* ignore */ } }
      }
      for (const [sid, s] of srv.sessions) {
        if (s && s.accountId === id) { try { srv.removeSession(sid); } catch (e) { /* ignore */ } }
      }
    },
    // IP 封禁立刻生效：把这个 IP 上的所有连接踢掉，并把它们的会话移出世界。
    // 与账户踢下线走同一套收尾（只关连接会走"掉线保留"，玩家会在世界里站 30s）。
    kickIp: (ip) => {
      for (const [c, st] of clients) {
        if (!st || st.ip !== ip) continue;
        try { c.send({ t: 'kick', reason: 'ip_banned' }); } catch (e) { /* ignore */ }
        setTimeout(() => { try { c.close(4003, 'ip_banned'); } catch (e) { /* ignore */ } }, 50);
        if (st.id != null) { try { srv.removeSession(st.id); } catch (e) { /* ignore */ } }
      }
    },
    // 同一枚 key 的连接全部踢掉（换身份：登录 / 注册 / 退登）。
    // 与 kickIp 同一套收尾：先发 kick 说明原因，再关连接，最后把会话移出世界。
    kickKey: (hash) => {
      if (!hash) return;
      for (const [c, st] of clients) {
        if (!st || st.keyHash !== hash) continue;
        try { c.send({ t: 'kick', reason: 'identity' }); } catch (e) { /* ignore */ }
        setTimeout(() => { try { c.close(4004, 'identity'); } catch (e) { /* ignore */ } }, 50);
        if (st.id != null) { try { srv.removeSession(st.id); } catch (e) { /* ignore */ } }
      }
    },
    // 管理端要改这个账户的持久数据：先把在线会话的实时进度写回库，
    // 否则管理员改完之后，下一次 flush 会用会话里的旧值把这次修改冲掉。
    flush: (id) => { flushAccountSessions(id); },
    // 库改完了：把权威状态灌回在线会话，再让客户端重拉一次。
    // 只发 profileChanged 不灌会话的话，客户端拉到的还是旧数据（会话才是权威源）。
    sync: (id) => { reloadAccountState(id, '管理端改库'); },
    // 改名：只改名字，不动存档（不能走 reloadAccountState —— 那会整套重灌背包/槽位，
    // 玩家正在打怪时花瓣会被重建）。
    syncName: (id, name) => {
      for (const sess of srv.sessions.values()) {
        if (!sess || sess.accountId !== id) continue;
        sess.name = name;
        if (sess.player) sess.player.name = name;
      }
      const conn = connOfAccount(id);
      if (conn) { try { conn.send({ t: 'evt', ev: { kind: 'profileChanged' } }); } catch (e) { /* ignore */ } }
    },
    log: (m) => console.log(m),
  });

  // 把一个会话的当前状态写回它的账户（没有账户的匿名会话直接跳过）。
  // 带 rev 乐观锁：库里的 rev 与会话记的不一致 = 库被外部改过（管理端 / 手工 SQL /
  // 另一个进程），此时库是唯一权威 —— 丢弃会话里的旧值、用库重灌，绝不覆盖别人的修改。
  // pendingConflicts：给了就只登记、不在这里 reload（调用方在事务提交后再处理）
  // pendingSaves：批量事务里延迟更新内存 rev/dirty，COMMIT 失败时保留可重试状态。
  function flushSession(sessId, accountId, pendingConflicts, pendingSaves) {
    if (!accountId || sessId == null) return false;
    const s = srv.session(sessId);
    const snap = srv.serializeSession(sessId);
    if (!snap) return false;
    const res = store.saveState(accountId, snap.state, snap.level, snap.xp, s ? s.stateRev : undefined);
    if (res.ok) {
      if (s) {
        if (pendingSaves) pendingSaves.push({ sess: s, rev: res.rev });
        else { s.stateRev = res.rev; s.dirty = false; }
      }
      return true;
    }
    if (res.conflict) {
      if (pendingConflicts) pendingConflicts.push(accountId);
      else reloadAccountState(accountId, 'rev 冲突');
    }
    return false;
  }

  // 库 -> 在线会话：库被外部改过时用它纠正内存副本，并让客户端重拉权威状态。
  // 槽位额外【直接下发】：profileChanged 要客户端再回拉一次（一个往返），
  // 这一帧它还拿旧槽位；若此时它正好上行 loadout（例如玩家同时在拖卡），
  // 旧镜像会把刚改的槽位整份覆盖回去。所以把权威槽位连同版本号一起塞进事件，
  // 客户端收到就当场覆盖（见 js/game.js 的 slotsAuth），版本号靠后的上行一律丢弃。
  function reloadAccountState(accountId, why) {
    const row = store.get(accountId);
    if (!row) return;
    const st = store.loadState(accountId);
    for (const sess of srv.sessions.values()) {
      if (sess.accountId !== accountId) continue;
      srv.applyAccount(sess.id, Object.assign({}, row, {
        state: st ? st.state : null,
        level: st ? st.level : row.level,
        xp: st ? st.xp : row.xp,
        rev: st ? st.rev : 0,
      }));
      const world = srv.worldOf ? srv.worldOf(sess.id) : null;
      const ev = (world && typeof world._slotAuthEvent === 'function')
        ? world._slotAuthEvent(sess) : null;
      // 掉线保留中的会话也要收（连不上就不发，事件留在队列里，重连时一次性补上）
      if (ev) pushEvent(sess.id, ev);
      const conn = connOfAccount(accountId);
      if (conn) { try { conn.send({ t: 'evt', ev: { kind: 'profileChanged' } }); } catch (e) { /* ignore */ } }
    }
    console.log('[db] 账户 #' + accountId + ' 的库已被外部修改（' + why + '），已按库覆盖在线会话');
  }

  // 写穿：markDirty 在同一个 tick 末尾调到这里。库里那份因此永远是最新的，
  // 客户端拿到（以及 profile 读回来）的就是库里的那份，不存在"内存比库新"的窗口。
  // 单条失败不能拖垮整个循环（脏标记留着，下一次再试）。
  // 【一次 fsync 写完整批】：synchronous=FULL 下每次提交实测 2ms，逐会话提交就是
  // N×2ms 的主线程停顿（一 tick 里 20 个玩家有脏数据 = 40ms，全世界卡一帧）。
  // 批在一个事务里：要么全成功，要么全回滚；失败后保留 dirty 并退避重试，
  // 避免只能等玩家下一次改数据才再次触发写穿，也避免数据库持续故障时忙循环。
  let flushRetryTimer = null;
  let flushRetryDelayMs = 250;
  function flushDirty() {
    const list = [];
    for (const sess of srv.sessions.values()) {
      if (!sess.dirty || !sess.accountId) continue;
      list.push(sess);
    }
    if (!list.length) return;
    // flushSession 里的 rev 冲突会触发 reloadAccountState（读库 + 覆盖会话），
    // 那是「这条记录不写了」的语义，不能因为它在事务里就整体回滚 —— 所以冲突处理
    // 推迟到提交之后再做。
    const conflicts = [];
    const saved = [];
    let committed = false;
    try {
      store.tx(() => {
        for (const sess of list) {
          try { flushSession(sess.id, sess.accountId, conflicts, saved); }
          catch (e) { console.error('[db] 写穿失败 #' + sess.id + '：', e && e.stack || e); }
        }
      });
      committed = true;
    } catch (e) {
      console.error('[db] 写穿事务失败：', e && e.stack || e);
    }
    // 只有整批 COMMIT 成功才推进内存 rev、清 dirty；失败时库已回滚，内存必须可重试。
    if (committed) for (const item of saved) {
      item.sess.stateRev = item.rev;
      item.sess.dirty = false;
    }
    for (const id of conflicts) reloadAccountState(id, 'rev 冲突');

    const hasDirty = Array.from(srv.sessions.values()).some((sess) => sess.dirty && sess.accountId);
    if (hasDirty) {
      if (!flushRetryTimer) {
        const delay = flushRetryDelayMs;
        flushRetryDelayMs = Math.min(flushRetryDelayMs * 2, 10000);
        flushRetryTimer = setTimeout(() => {
          flushRetryTimer = null;
          flushDirty();
        }, delay);
        if (flushRetryTimer && typeof flushRetryTimer.unref === 'function') flushRetryTimer.unref();
      }
    } else {
      if (flushRetryTimer) clearTimeout(flushRetryTimer);
      flushRetryTimer = null;
      flushRetryDelayMs = 250;
    }
  }

  function flushAll() {
    let n = 0;
    for (const [conn, st] of clients) {
      if (st.id == null || !st.accountId) continue;
      try { if (flushSession(st.id, st.accountId)) n++; }
      catch (e) { console.error('[db] 落库失败 #' + st.id + '：', e && e.stack || e); }
    }
    return n;
  }

  // 把这个账户所有在线会话的实时进度先落库（管理员改数据之前调用）。
  function flushAccountSessions(accountId) {
    for (const [conn, st] of clients) {
      if (st.accountId !== accountId || st.id == null) continue;
      flushSession(st.id, st.accountId);
    }
  }

  // 整页拒绝：统一的响应头 + 直接吐一页 HTML（或 API 的 JSON）。
  // 地区限制与 IP 封禁都走它，两个拦截点就不会各写一套 header。
  function rejectRequest(req, res, status, html, apiCode) {
    const isApi = String(req.url || '').split('?')[0].indexOf('/api') === 0;
    const body = Buffer.from(isApi ? JSON.stringify({ ok: false, error: apiCode }) : html, 'utf8');
    res.writeHead(status, Object.assign({
      'Content-Type': isApi ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
    }, securityHeaders()));
    res.end(body);
  }

  const server = http.createServer((req, res) => {
    // 【IP 封禁优先于地区限制】：两者都是硬拒绝，但 IP 封禁是管理员手动下的，
    // 提示语要说明"是你被封了"，而不是含糊的"本地区不开放"。
    if (store.isIpBanned(ipOf(req))) {
      rejectRequest(req, res, 403, macaron.ipBannedHtml(req), 'ip_banned');
      return;
    }
    // 受限地区：整站不提供任何内容，只回一张法律声明页（451）。
    // 放在最前面 —— 连 index.html、素材、脚本都不该发出去（"不予展示任何"）。
    if (geo.isBlocked(req)) {
      rejectRequest(req, res, 451, geo.blockedHtml(req), 'region_blocked');
      return;
    }
    api.handle(req, res, req.url).then((handled) => {
      if (!handled) serveStatic(req, res);
    }).catch((e) => {
      console.error('[api] 未捕获异常：', e && e.stack || e);
      if (!res.headersSent) { res.writeHead(500); res.end('Internal Error'); }
    });
  });

  // 上行装备只带 key/rarity：既接受完整卡（带 type 的本地对象），
  // 也接受客户端 WebSocketNet.send 已经瘦身过的 { key, rarity } ——
  // 只认 c.type 会把后者的所有槽位变成 null（服务端玩家没花瓣 -> 不结算伤害）。
  function slimSlots(slots) {
    if (!Array.isArray(slots)) return slots;
    return slots.map((c) => {
      if (!c) return null;
      const key = (c.type && c.type.key) || c.key;
      return key ? { key, rarity: c.rarity, lunge: c.lunge || 0 } : null;
    });
  }

  // 浏览器跨站防护：只接受同源握手。没有 Origin 的是脚本/机器人（没有浏览器凭据，
  // 不存在"借用受害者身份"的问题），照常放行。
  function originAllowed(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      return new URL(origin).host === String(req.headers.host || '');
    } catch (e) { return false; }
  }

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    // IP 封禁在【升级握手前】就拒掉：被封的来源连 WS 连接都不该建立。
    const ip = ipOf(req);
    if (store.isIpBanned(ip)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!originAllowed(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    // 每 IP 连接上限：一个脚本开 32 条连接就能把全服占满（MAX_PLAYERS=32），
    // 而且每条都会顺手建一个游客号。同一 NAT 后面的人还能正常进（阈值留了余量）。
    let sameIp = 0;
    for (const [, st] of clients) if (st && st.ip === ip) sameIp++;
    if (sameIp >= MAX_CONN_PER_IP) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
      socket.destroy();
      return;
    }
    if (clients.size >= MAX_PLAYERS) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + wsAccept(String(key)) + '\r\n' +
      '\r\n'
    );
    const conn = new WSConn(socket);
    // ip：IP 封禁要能"立刻踢掉这个 IP 上的所有连接"。
    // keyHash：换身份时要能"立刻踢掉拿着同一枚 key 的所有连接"（多窗口同步）。
    const state = { id: null, session: null, accountId: null, ip, keyHash: '' };
    clients.set(conn, state);

    // 每连接令牌桶：120 条/秒，突发 240。正常客户端上限是输入 60/s + 少量请求，
    // 余量足够；超限的消息直接丢弃（不关连接，避免网络抖动误伤），
    // 连续超限 600 次才判定为洪水并断开。
    let tokens = WS_BURST, tokenAt = Date.now(), spam = 0;
    const allow = (cost) => {
      const now = Date.now();
      tokens = Math.min(WS_BURST, tokens + (now - tokenAt) / 1000 * WS_PER_SEC);
      tokenAt = now;
      if (tokens < cost) { spam++; return false; }
      tokens -= cost;
      spam = 0;
      return true;
    };
    // 聊天单独限速：8 条 / 10 秒（全局频道是广播，刷屏的代价由所有人承担）
    let chatHits = [];
    const chatAllowed = () => {
      const now = Date.now();
      chatHits = chatHits.filter((x) => now - x < 10000);
      if (chatHits.length >= 8) return false;
      chatHits.push(now);
      return true;
    };
    const COST = { join: 5, input: 1, loadout: 1, chat: 3, respawn: 2, req: 3 };

    conn.onclose = () => {
      clients.delete(conn);
      // 掉线 = 离开小队（官方口径要求小队成员在线；重连回来重新邀请即可）
      if (state.accountId) squadLeave(state.accountId);
      if (state.id != null) {
        // 掉线先落库：会话还会保留 30s 等重连，但这段时间进程崩了也不该丢进度
        flushSession(state.id, state.accountId);
        // 掉线先保留会话（DETACH_GRACE 秒）：客户端带着旧 id 重连可以原地接上，
        // 玩家实体/背包/待合成全都不丢。超时才真正 removeSession（见 purgeDetached）。
        srv.detachSession(state.id);
        console.log('[server] 玩家掉线 #' + state.id + '（保留 '
          + vm.runInContext('DETACH_GRACE_TICKS * TICK_DT', ctx) + 's 等待重连，在线 ' + clients.size + '）');
      }
    };

    conn.onmessage = (data) => {
      // 二进制帧现在只有一种：输入意图（定长 14 字节）。
      if (Buffer.isBuffer(data)) {
        const input = binInputDecode(data);
        if (!input) return;
        if (!allow(COST.input)) {
          if (spam > 600) conn.close(4008, 'flood');
          return;
        }
        if (state.id == null) return;
        srv.applyInput(input, state.id);
        return;
      }
      let msg;
      try { msg = JSON.parse(data); } catch (e) { return; }
      if (!msg || typeof msg !== 'object') return;
      const t = msg.t;
      if (!allow(COST[t] || 1)) {
        if (spam > 600) conn.close(4008, 'flood');
        return;
      }

      // 【已离开 / 还没加入的连接，只认 join 与 leave】：
      // 玩家点叉退出时 state.id 会被置空，但客户端在 close 之前可能还有几条在途消息
      //（loadout / inv / chat / req）。以前它们会继续往下走，而 session(null) 在多会话时
      // 指向"某个在线玩家"—— 于是别人的存档被这些消息改写（用户报的"退出再回来账号全没了"）。
      // 这里直接丢弃：这条连接已经没有会话了，它的任何业务消息都不该产生副作用。
      if (state.id == null && t !== 'join' && t !== 'leave') return;

      if (t === 'join') {
        if (state.id != null) return;      // 一个连接只加入一次
        // 二进制能力协商：客户端只有在自带 deflate-raw 解压能力时才会报 bin:1。
        // joined 里把结果回给客户端 —— 旧服务端不认识 bin，二进制上行会被整条丢掉，
        // 所以"用不用二进制上行"必须由服务端这句话来定，不能客户端自己猜。
        conn.bin = msg.bin === 1;
        // 身份：浏览器本地生成的长 key（只存哈希）。没有 key 的连接照样能玩，
        // 但拿不到任何账户数据、也没有管理员权限 —— 那是给脚本/机器人用的匿名会话。
        const key = (typeof msg.key === 'string' && msg.key.length >= 16 && msg.key.length <= 200) ? msg.key : null;
        const acc = key ? store.accountByKey(key) : null;
        // 【封禁账户不允许入服】：HTTP 侧已经会把封禁页推给客户端，这里再挡一次 ——
        // 否则改过的客户端/脚本可以绕过界面直接 join 进世界。
        // 到期自动解禁靠 acc.banned 的时间判定，不需要定时任务。
        if (acc && acc.banned) {
          try { conn.send({ t: 'kick', reason: 'banned', banPerm: !!acc.banPerm, banUntil: acc.banUntil || 0 }); } catch (e) { /* ignore */ }
          setTimeout(() => { try { conn.close(4003, 'banned'); } catch (e) { /* ignore */ } }, 50);
          return;
        }
        const name = (msg.name && String(msg.name).slice(0, 24)) || null;
        const tpl = {
          name: (acc && acc.name) || name || ('Guest #' + (1000 + Math.floor(Math.random() * 9000))),
          // 血量上限不接受客户端随便报：正常值 = 基础 100 + Soil 加成（很小）。
          // 上限 1000 留足余量，同时挡掉"报到 1e7 就无敌"这种改包。
          // 【血量上限由服务端算】：100 + 已装 Soil 的加成（Player.recompute 的 soilHp）。
          // 以前这里直接采信客户端报的 maxHp（只钳到 1000）—— 改一行客户端就是十倍血，
          // 账号体系里最值钱的那个数字其实一直是客户端说了算。
          // 只有单机 / 静态托管（accountsEnabled=false，?hp=N 调试用）才允许客户端指定。
          maxHp: undefined,
          hp: undefined,
        };
        if (!accountsEnabled) {
          tpl.maxHp = Number.isFinite(msg.maxHp) ? Math.max(1, Math.min(msg.maxHp, 1000)) : undefined;
          tpl.hp = Number.isFinite(msg.hp) ? Math.max(0, Math.min(msg.hp, 1000)) : undefined;
        }
        // 同一账户已在别处登录：先把旧连接【主动踢下线】（kick + 关连接），
        // 稍后连同它的会话一起移出世界 —— 这是"主动退出"，不是掉线保留。
        // 以前这里什么都不做，旧玩家会在世界里站着直到 DETACH_GRACE 才消失。
        const stale = [];
        const myKeyHash = key ? store.keyHash(key) : '';
        if (acc) {
          for (const [c2, s2] of clients) {
            if (c2 === conn || s2.accountId !== acc.id) continue;
            stale.push([c2, s2]);
            // 同一个 key = 同一个浏览器里的另一个窗口。这不是"被别人顶号"，
            // 而是"你自己在另一个窗口进了游戏"，客户端要给出不同的提示。
            const sameKey = !!myKeyHash && s2.keyHash === myKeyHash;
            try { c2.send({ t: 'kick', reason: sameKey ? 'elsewhere' : 'account' }); } catch (e) { /* ignore */ }
            setTimeout(() => { try { c2.close(4001, sameKey ? 'elsewhere' : 'account'); } catch (e) { /* ignore */ } }, 50);
          }
        }
        // 断线重连：带旧会话 id 回来且它还在保留期内 -> 原地接上（玩家实体还在，
        // 名字/血量/背包/位置全不变）。校验两项：
        //   ① 账户一致 —— 否则猜一个 id 就能顶掉别人的身体；
        //   ② 会话凭证 —— id 是自增小整数，光靠它可枚举；凭证是每次入服新发的随机串。
        let sess = null;
        let resumed = false;
        if (msg.resume != null) {
          const cand = srv.session(msg.resume);
          const sameOwner = cand && ((acc && cand.accountId === acc.id) || (!acc && !cand.accountId));
          const tokenOk = !!(cand && cand.resumeToken && typeof msg.rt === 'string'
            && msg.rt.length === cand.resumeToken.length
            && crypto.timingSafeEqual(Buffer.from(msg.rt), Buffer.from(cand.resumeToken)));
          if (sameOwner && tokenOk) {
            sess = srv.reattachSession(msg.resume);
            if (sess) resumed = true;
          }
        }
        if (!sess) {
          // 新账户 / 尚未完成教程的账户：首次入服进训练场（Training Grounds）。
          // 老账户（库里没有教程记录但已有存档）由 tutorialOf 判定为已完成，照旧进 defaultWorld。
          if (acc && !resumed && store.tutorialOf) {
            const tut = store.tutorialOf(acc.id);
            if (tut && !tut.done) tpl.map = 'training_grounds';
          }
          sess = srv.addSession(nextSessId++, tpl);
        }
        // 旧连接的会话：不是这次要接回来的那个 -> 直接移出世界（主动退出）
        for (const [c2, s2] of stale) {
          if (s2.id != null && s2.id !== sess.id) {
            try { srv.removeSession(s2.id); } catch (e) { /* ignore */ }
          }
          s2.id = null; s2.session = null;
          clients.delete(c2);
        }
        // 同一账户的【所有其它会话】一律移出世界 —— 包括【已经掉线、还在保留期】的那种。
        // 刷新页面时旧连接早就断了、不在 clients 里，但会话还挂在世界中等重连：
        // 只按连接清理会漏掉它，结果就是"刷新之后有两个自己"。
        if (acc) {
          const dead = [];
          for (const [sid, s2] of srv.sessions) {
            if (sid === sess.id) continue;
            if (!s2 || s2.accountId !== acc.id) continue;
            dead.push(sid);
          }
          for (const sid of dead) { try { srv.removeSession(sid); } catch (e) { /* ignore */ } }
        }
        // 账户存档覆盖初始装备/背包/等级：客户端上报的初始状态一律不采信
        if (acc && !resumed) {
          const st = store.loadState(acc.id);
          srv.applyAccount(sess.id, Object.assign({}, acc, {
            state: st ? st.state : null,
            level: st ? st.level : acc.level,
            xp: st ? st.xp : acc.xp,
            rev: st ? st.rev : 0,
          }));
          store.touch(acc.id);
        }
        // 【血量上限由服务端定】：基础 100 + 已装 Soil 的加成，忽略客户端报的任何值。
        // respawn 会重新按这个口径算，所以只要在这里（入服/接回）对齐一次。
        if (accountsEnabled && sess.player) {
          const p = sess.player;
          const target = (p.baseMaxHp || 100) * (p.talentHpMul || 1) + (p.soilHp || 0);
          p.maxHp = target;
          if (!(p.hp > 0) || p.hp > target) p.hp = target;
        }
        state.id = sess.id;
        state.session = sess;
        state.accountId = acc ? acc.id : null;
        // 记下这枚 key 的指纹：换身份（登录/注册/退登）时按它踢人
        state.keyHash = key ? store.keyHash(key) : '';
        // 每次入服重发一枚会话凭证（旧的自然作废）
        sess.resumeToken = crypto.randomBytes(18).toString('base64url');
        conn.send({
          t: 'joined',
          id: sess.id,
          name: sess.name,
          resumed,
          // 当前所在世界（地图名）：客户端入服后据此切到服务端选定的初始地图（如训练场）
          map: sess.world || null,
          bin: conn.bin ? 1 : 0,
          rt: sess.resumeToken,
          // 槽位权威版本号：客户端每条 loadout 上行都带回来，低于服务端那份的一律丢弃
          //（管理端改槽位之后，在途的旧镜像不许把修改覆盖回去）
          slotEpoch: sess.slotEpoch || 0,
          account: acc ? { id: acc.id, name: acc.name, kind: acc.kind, isAdmin: !!acc.isAdmin } : null,
          players: srv.players.map((p) => ({ id: p.sess ? p.sess.id : null, name: p.name })),
        });
        console.log('[server] 玩家' + (resumed ? '重连接上' : '加入') + ' #' + sess.id + ' ' + sess.name
          + (acc ? '（账户 #' + acc.id + (acc.isAdmin ? ' 管理员' : '') + '）' : '（匿名）')
          + '（在线 ' + clients.size + '）');
        return;
      }

      if (state.id == null) return;
      const sid = state.id;
      switch (t) {
        case 'input':
          srv.applyInput(msg.input, sid);
          break;
        case 'loadout':
          // 第 5 个参数 slotEpoch：客户端手上的权威槽位版本号（见 syncLoadout）
          srv.syncLoadout(slimSlots(msg.slots), msg.hold, sid, slimSlots(msg.subSlots), msg.slotEpoch);
          break;
        case 'chat': {
          // 长度上限 200（与输入框 maxlength 一致）：全局频道是广播，
          // 一条 2MB 的"聊天"就能把所有人的带宽和内存打爆。
          if (typeof msg.text !== 'string' || !msg.text) break;
          if (msg.text.length > 200) break;
          // 公会 / 小队：这两条频道要跨地图路由，而且小队指令是权威状态机，
          // 全部由服务端处理（见下面的 guildCmd / squadCmd）。
          if (msg.channel === 'guild' || msg.channel === 'squad') {
            if (!chatAllowed()) break;
            chatToGroup(msg.channel, msg.text, state, sid);
            break;
          }
          if (msg.channel !== 'local' && msg.channel !== 'map'
            && msg.channel !== 'global' && msg.channel !== 'whisper') break;
          if (!chatAllowed()) break;
          const target = (typeof msg.target === 'string') ? msg.target.slice(0, 32) : null;
          // 指令：/guild-* 与 /squad-* 由服务端权威处理；其余照旧交给世界里的指令处理器。
          if (msg.text[0] === '/' && cmdGuildSquad(msg.text, state, sid)) break;
          srv.sendChat(msg.channel, msg.text, sid, target);
          break;
        }
        // 自动组队意愿（官方 Auto-join squads）：客户端只报开关，配对/离队全在服务端
        case 'squadauto':
          state.autoSquad = !!msg.on;
          break;
        // 「接收小队邀请」开关（官方 UI/Settings/ReceiveSquadInvites）：关掉之后别人邀请不到你
        case 'squadinv': {
          const s = sessOfAccount(state.accountId);
          if (s) s.noSquadInv = !msg.on;
          break;
        }
        case 'respawn':
          srv.requestRespawn(sid);
          break;
        // 主动退出（点了退出 / 回主界面）：立刻移出世界，不走"掉线保留"。
        // 少了这条，玩家退出后身体还会在世界上站 DETACH_GRACE 秒，别人看得见。
        case 'leave':
          if (state.id != null) {
            flushSession(state.id, state.accountId);
            // 主动退出 = 离开小队（小队是会话级状态，人走了就该摘掉）
            if (state.accountId) squadLeave(state.accountId);
            try { srv.removeSession(state.id); } catch (e) { /* ignore */ }
            state.id = null; state.session = null;
          }
          break;
        case 'req': {
          let ok = true, value = null, error = null;
          try { value = srv.handleRequest(msg.kind, msg.payload, sid); }
          catch (e) { ok = false; error = String((e && e.message) || e); }
          conn.send({ t: 'ack', id: msg.id, ok, value, error });
          break;
        }
        default:
          break;
      }
    };
  });

  // 权威模拟 60Hz + 快照 25Hz
  // 步进规则与客户端【同一份实现】（js/sim/scheduler.js）：溢出丢弃、保留 <1 步余量。
  let last = performance.now();
  let snapAcc = 0;
  let simClock = 0;
  const sched = vm.runInContext('createScheduler', ctx)({
    hz: 60, maxSteps: 3, maxDt: 0.25,
    onStep: (dt) => {
      srv.step(dt);
      simClock += dt;
      // 自动组队：每 60 tick（= 60 步 ≈ 1s）扫一次，和 AI/物理同一个 tick 口径
      if (++squadAutoTick >= 60) { squadAutoTick = 0; squadAutoPass(); }
    }
  });
  setInterval(() => {
    const now = performance.now();
    let dt = (now - last) / 1000;
    last = now;
    if (!(dt > 0)) return;
    dt = Math.min(dt, 0.25);
    sched.advance(now / 1000);

    snapAcc += dt;
    if (snapAcc + 1e-9 >= SNAP_DT) {
      const span = snapAcc;
      snapAcc = 0;
      for (const [conn, st] of clients) {
        if (st.id == null || conn.closed) continue;
        try {
          const snap = srv.snapshot(span, st.id);
          compactSnapshot(snap, srv, st.id, conn);
          // 公会标签 / 会友点位 / 自己的小队（面板 + 小地图粉点）
          attachSocial(snap, st.id, st.accountId);
          // 已实装地图名单是静态的：只在首帧 / 名单变化时下发，之后客户端沿用上次缓存
          //（客户端 _applyKnownMaps 只在收到 snap.maps 时更新，省掉每帧 ~80 字节）。
          if (snap.maps) {
            const msig = snap.maps.join('\u0001');
            if (conn.mapsSig === msig) delete snap.maps;
            else conn.mapsSig = msig;
          }
          // 事件与快照走【同一帧】：以前是 snap + evt 两条帧，每 tick 两包，
          // 现在合成一条（顺序不变：客户端先吃 snap 再吃 evs）。
          const evs = srv.drainEvents(st.id);
          if (evs.length) snap.evs = evs;
          conn.send({ t: 'snap', snap });
        } catch (e) {
          console.error('[server] 快照失败 #' + st.id + '：', e && e.stack || e);
        }
      }
    }
  }, TICK_MS);

  // ================= 公会 / 小队（运行时） =================
  //
  // 公会成员关系落库（server/db.js 的 guilds / guild_members），这里只负责三件库管不了的事：
  //   ① 谁在线、在哪张图（成员列表的"所在地图 + 绿/红点"、小地图上的会友点）；
  //   ② 跨地图的公会聊天（官方口径：works across different servers and realms）；
  //   ③ 小队的运行时状态机。
  //
  // 小队【不进库】：官方要求"同一张地图、在线"，本质是会话级状态，重启即散。
  // 现代版本的小队是【邀请制】（2025-10 之后公开/私密被邀请取代），上限 4 人。
  const SQUAD_MAX = 4;
  const SQUAD_INVITE_MS = 2 * 60 * 1000;
  // 同一个人两次邀请之间的最小间隔（官方 Chat/Squad/Error/Spam「你做得太频繁了。」）
  const SQUAD_INVITE_COOLDOWN_MS = 5 * 1000;
  // 组队的等级差上限（官方口径：与"小队等级"的差 ≤ 20 级）。
  // 邀请、接受、公开小队、自动组队四条入口共用这一个数，别再各写一份。
  const SQUAD_LEVEL_GAP = 20;
  // accountId -> squad（一人在一个小队里）；
  // squad = {id, map, leader, members:Set<accountId>, pub, auto}
  //   pub  = 公开（/squad-public 打开 -> 别人的 /squad-find-public 能加进来）
  //   auto = 自动组队凑出来的（离所有队友太远会自动退出）
  const squads = new Map();
  let squadSeq = 1;
  // 待接受的小队邀请：accountId -> { squadId, from, at }
  const squadInv = new Map();
  // 每个人上一次发邀请的时刻（限流用）
  const squadInvAt = new Map();

  function sessOfAccount(accountId) {
    for (const s of srv.sessions.values()) if (s && s.accountId === accountId) return s;
    return null;
  }
  function accountOfSess(sessId) {
    const s = srv.session(sessId);
    return (s && s.accountId) || 0;
  }
  function accName(accountId) {
    const a = store.get(accountId);
    return (a && a.name) || '';
  }
  // 这个账户的公会（没有就是 null）；公会聊天/徽标都从这里取
  function guildOfAccount(accountId) {
    if (!accountId) return null;
    return store.guildOf(accountId);
  }
  function pokeAccount(accountId) {
    const conn = connOfAccount(accountId);
    if (conn) { try { conn.send({ t: 'evt', ev: { kind: 'profileChanged' } }); } catch (e) { /* ignore */ } }
  }
  // API 那边的 pokeGuild：参数可能是公会 id，也可能是账户 id（邀请时只戳一个人）
  function pokeGuildRef(ref) {
    const g = store.guildRow(ref);
    if (g) { for (const m of store.guildMembers(g.id)) pokeAccount(m.id); return; }
    pokeAccount(ref);
  }
  // 系统提示 / 组内聊天：直接把事件塞进该会话的待投递队列。
  // 注意 WorldSet 上没有 _event（那套方法在"每个世界"的 LocalServer 上），
  // 所以这里统一走 session.events —— drainEvents 就是从这里取的。
  function pushEvent(sessId, ev) {
    const sess = srv.session(sessId);
    if (!sess || !ev) return;
    if (Array.isArray(sess.events)) { sess.events.push(ev); return; }
    const w = srv.worldOf ? srv.worldOf(sessId) : null;
    if (w && typeof w._event === 'function') { try { w._event(sess, ev); } catch (e) { /* ignore */ } }
  }
  function sysTo(sessId, text, args) {
    // args：参数化系统提示（官方文案大量带 {0}，例如 Chat/Squad/MemberJoined = "{0}加入了小队。"）。
    // 参数原样下发，由客户端用自己当前的语言去格式化（服务端不预先翻译 —— 否则英文/中文会串）。
    if (args) pushEvent(sessId, { kind: 'sys', text, args });
    else pushEvent(sessId, { kind: 'sys', text });
  }
  function chatEvent(sessId, channel, from, text) {
    pushEvent(sessId, { kind: 'chat', channel, from, text, sid: null });
  }
  // 公会 / 小队频道：只投给同组的人；发送者自己也要收到一条（回显）
  function chatToGroup(channel, text, state, sid) {
    const accId = state.accountId;
    if (!accId) { sysTo(sid, 'Chat/CommandError/NoPermission'); return; }
    if (text[0] === '/') { cmdGuildSquad(text, state, sid); return; }
    const name = accName(accId) || (srv.session(sid) && srv.session(sid).name) || 'Guest';
    if (channel === 'guild') {
      const g = guildOfAccount(accId);
      if (!g) { sysTo(sid, 'Chat/Guild/None'); return; }
      for (const m of store.guildMembers(g.id)) {
        const s = sessOfAccount(m.id);
        if (s) chatEvent(s.id, 'guild', name, text);
      }
      return;
    }
    const sq = squads.get(accId);
    if (!sq) { sysTo(sid, 'Chat/SquadChannelNotInSquad'); return; }
    for (const id of sq.members) {
      const s = sessOfAccount(id);
      if (s) chatEvent(s.id, 'squad', name, text);
    }
  }

  // ---- 自动组队（官方 Auto-join squads）----
  // 规则（wiki）：双方都开着 auto、在同一张地图、距离够近、等级相差不大，就自动成队。
  // 等级差上限 20（与邀请/接受同一条口径）。
  const SQUAD_AUTO_R = 260;        // 触发距离（px）：比小队面板的"过远"阈值小得多，走近才组
  const SQUAD_AUTO_LEAVE_R = 1400; // 自动加入的队伍，离所有队友这么远就自动退出
  // 等级差直接用 SQUAD_LEVEL_GAP（邀请 / 接受 / 公开小队 / 自动组队共用一个数）
  let squadAutoTick = 0;

  function squadAutoPass() {
    // 先把所有在线会话按地图分堆，只在同一张图里配对
    const byWorld = new Map();
    for (const [conn, st] of clients) {
      if (!st || st.id == null || !st.accountId || conn.closed || !st.autoSquad) continue;
      const sess = srv.session(st.id);
      const p = sess && sess.player;
      if (!p || p.dead) continue;
      const w = String(sess.world || '');
      if (!byWorld.has(w)) byWorld.set(w, []);
      byWorld.get(w).push({ accId: st.accountId, sid: st.id, p, sess });
    }
    for (const [, list] of byWorld) {
      for (let i = 0; i < list.length; i++) {
        const a = list[i];
        if (squadOf(a.accId)) continue;
        for (let j = i + 1; j < list.length; j++) {
          const b = list[j];
          if (squadOf(b.accId)) continue;
          if (Math.abs((a.p.level || 1) - (b.p.level || 1)) > SQUAD_LEVEL_GAP) continue;
          const dx = a.p.x - b.p.x, dy = a.p.y - b.p.y;
          if (dx * dx + dy * dy > SQUAD_AUTO_R * SQUAD_AUTO_R) continue;
          // 成队：a 当队长；两个人都走同一个 squads 表，和 /squad-invite 完全同构
          const sq = { id: squadSeq++, map: String(a.sess.world || ''), leader: a.accId, members: new Set([a.accId, b.accId]), auto: true, pub: false };
          squads.set(a.accId, sq);
          squads.set(b.accId, sq);
          sysTo(a.sid, 'Chat/Squad/Created');
          sysTo(b.sid, 'Chat/Squad/MemberJoined', { 0: accName(a.accId) || 'Guest' });
          break;
        }
      }
    }
    // 自动加入的队伍：离所有队友都太远就自动退出（wiki 口径）
    const seen = new Set();
    for (const sq of squads.values()) {
      if (!sq.auto || seen.has(sq.id)) continue;
      seen.add(sq.id);
      const list = [];
      for (const id of sq.members) {
        const s = sessOfAccount(id);
        if (s && s.player) list.push({ id, p: s.player, sid: s.id });
      }
      if (list.length < 2) continue;
      for (const me of list) {
        let near = false;
        for (const other of list) {
          if (other === me) continue;
          const dx = me.p.x - other.p.x, dy = me.p.y - other.p.y;
          if (dx * dx + dy * dy <= SQUAD_AUTO_LEAVE_R * SQUAD_AUTO_LEAVE_R) { near = true; break; }
        }
        if (!near) {
          squadLeave(me.id, true);
          sysTo(me.sid, 'Chat/Squad/Left');
        }
      }
    }
  }
  function squadOf(accountId) { return squads.get(accountId) || null; }
  // 账户等级（组队等级差判定用；读不到当 1 级）
  function squadLevel(accountId) {
    const a = store.get(accountId);
    return (a && (a.level | 0)) || 1;
  }
  // 【官方口径：等级差是拿"小队等级"比的】—— 官方报错文案就是
  // Chat/Squad/Error/LevelDifference「你与此小队的等级不够接近」。
  // 小队等级 = 成员等级的平均值；任何人要进来，都要与这个值相差 ≤ SQUAD_LEVEL_GAP。
  // 邀请、接受、公开小队加入三条入口共用这一份判定（别再各写一份两两比较）。
  function squadLevelOf(sq) {
    let n = 0, sum = 0;
    for (const id of sq.members) { sum += squadLevel(id); n++; }
    return n ? (sum / n) : 1;
  }
  function squadLevelOk(sq, accountId) {
    return Math.abs(squadLevel(accountId) - squadLevelOf(sq)) <= SQUAD_LEVEL_GAP;
  }
  // 系统提示广播给全队（带名字的官方文案：Chat/Squad/MemberJoined / MemberLeft 都带 {0}）
  function squadSys(sq, key, args, exceptId) {
    for (const id of sq.members) {
      if (exceptId && id === exceptId) continue;
      const s = sessOfAccount(id);
      if (s) sysTo(s.id, key, args);
    }
  }
  function squadLeave(accountId, silent) {
    const sq = squads.get(accountId);
    if (!sq) return false;
    // 【索引必须一起删】：squads 是 accountId -> squad。以前只在"队伍空了"时才清索引，
    // 于是离队的那个人 squads.get(me) 还指着老队伍 —— squadOf(me) 仍为真：
    //   /squad-create、/squad-find-public 报"你已经在小队里了"，
    //   别人邀请他也报"该玩家已在小队里了"，客户端还一直在画那支不属于他的队伍面板。
    squads.delete(accountId);
    sq.members.delete(accountId);
    if (!sq.leader || !sq.members.has(sq.leader)) {
      const next = sq.members.values().next();
      sq.leader = next.done ? 0 : next.value;
    }
    if (!sq.members.size) {
      for (const id of Array.from(squads.keys())) if (squads.get(id) === sq) squads.delete(id);
    }
    if (!silent) {
      // "{0} 离开了小队。" —— 名字必须带上，否则聊天里会显示一个字面的 {0}
      squadSys(sq, 'Chat/Squad/MemberLeft', { 0: accName(accountId) || 'Guest' });
    }
    return true;
  }

  // 小队指令 + 公会指令（服务端权威）。返回 true = 这条已经处理完，别再当聊天发出去。
  function cmdGuildSquad(raw, state, sid) {
    const parts = String(raw).slice(1).split(/\s+/);
    const cmd = (parts.shift() || '').toLowerCase();
    const arg = parts.join(' ');
    const accId = state.accountId;
    if (!accId) return false;
    const sess = srv.session(sid);
    const map = (sess && sess.world) || '';
    const myName = accName(accId) || (sess && sess.name) || 'Guest';

    // ---- 小队 ----
    // 文案一律走官方 assets/static/i18n 里现成的键（Chat/Squad/* 与 Chat/Squad/Error/*），
    // 只有官方确实没有的（公开/私密切换的结果）才用 i18n-extra 里的自建键。
    if (cmd === 'squad-invite') {
      const sq = squadOf(accId);
      if (!sq) { sysTo(sid, 'Chat/SquadChannelNotInSquad'); return true; }
      if (sq.leader !== accId) { sysTo(sid, 'Chat/CommandError/MustBeSquadLeader'); return true; }
      // 官方 Chat/Squad/Error/Spam「你做得太频繁了。」—— 连点邀请会刷屏，压一下
      if (Date.now() - (squadInvAt.get(accId) || 0) < SQUAD_INVITE_COOLDOWN_MS) {
        sysTo(sid, 'Chat/Squad/Error/Spam'); return true;
      }
      // 【必须带 guests:true】：在线玩家绝大多数是游客号（名字就是 "Guest #1234"），
      // 默认口径把游客排除了 -> 以前 /squad-invite 对任何人都报"找不到该玩家"。
      const t = store.accountByName(arg.trim(), { guests: true });
      if (!t) { sysTo(sid, 'Chat/CommandError/PlayerNotFound'); return true; }
      if (t.id === accId) { sysTo(sid, 'Chat/CommandError/SquadCannotInviteSelf'); return true; }
      if (squadOf(t.id)) { sysTo(sid, 'Chat/Squad/Error/AlreadyHasSquad'); return true; }
      if (sq.members.size >= SQUAD_MAX) { sysTo(sid, 'Chat/Squad/Error/Full'); return true; }
      const old = squadInv.get(t.id);
      if (old && Date.now() - old.at < SQUAD_INVITE_MS) {
        sysTo(sid, 'Chat/Squad/Error/PendingInvite'); return true;
      }
      const ts = sessOfAccount(t.id);
      if (!ts) { sysTo(sid, 'Chat/Squad/Error/CannotJoin'); return true; }
      // 官方 Chat/Squad/Error/WrongTeam「你无法邀请其他队伍的玩家。」：
      // 小队要在同一张地图里（换图 = 换队伍），邀请时和接受时都要判。
      if (sq.map && String(ts.world || '') !== String(sq.map)) {
        sysTo(sid, 'Chat/Squad/Error/WrongTeam'); return true;
      }
      // 对方在设置里关了「接收小队邀请」：当成无法加入，别去骚扰人家
      if (ts.noSquadInv) { sysTo(sid, 'Chat/Squad/Error/CannotJoin'); return true; }
      // 官方 Chat/Squad/Error/LevelDifference：与小队的等级差要在 20 级以内
      if (!squadLevelOk(sq, t.id)) { sysTo(sid, 'Chat/Squad/Error/LevelDifference'); return true; }
      squadInvAt.set(accId, Date.now());
      squadInv.set(t.id, { squadId: sq.id, from: myName, at: Date.now() });
      // 邀请提示要带邀请人名字（官方面板就是「邀请者：{0}」）
      sysTo(ts.id, 'Chat/Squad/Invited', { 0: myName });
      sysTo(sid, 'Chat/Squad/InviteSent', { 0: t.name });
      return true;
    }
    if (cmd === 'squad-accept') {
      const inv = squadInv.get(accId);
      if (!inv) { sysTo(sid, 'Chat/Squad/Error/InviteExpired'); return true; }
      squadInv.delete(accId);
      const sq = Array.from(squads.values()).find((x) => x.id === inv.squadId);
      if (!sq || Date.now() - inv.at > SQUAD_INVITE_MS) { sysTo(sid, 'Chat/Squad/Error/InviteExpired'); return true; }
      if (squadOf(accId)) { sysTo(sid, 'Chat/Squad/Error/AlreadyHasSquad'); return true; }
      if (sq.members.size >= SQUAD_MAX) { sysTo(sid, 'Chat/Squad/Error/Full'); return true; }
      if (sq.map && map && sq.map !== map) { sysTo(sid, 'Chat/Squad/Error/WrongTeam'); return true; }
      if (!squadLevelOk(sq, accId)) { sysTo(sid, 'Chat/Squad/Error/LevelDifference'); return true; }
      sq.members.add(accId);
      squads.set(accId, sq);
      sysTo(sid, 'Chat/Squad/Joined');
      squadSys(sq, 'Chat/Squad/MemberJoined', { 0: myName }, accId);
      return true;
    }
    if (cmd === 'squad-decline') {
      squadInv.delete(accId);
      sysTo(sid, 'Chat/Squad/Declined');
      return true;
    }
    if (cmd === 'squad-leave') {
      if (!squadLeave(accId)) sysTo(sid, 'Chat/SquadChannelNotInSquad');
      else sysTo(sid, 'Chat/Squad/Left');
      return true;
    }
    if (cmd === 'squad-create') {
      // 官方 Chat/Squad/Created「已创建小队。」；默认【私密】，用 /squad-public 才会出现在别人的
      // /squad-find-public 候选里（官方就是公开/私密切换，默认私密更安全）。
      if (squadOf(accId)) { sysTo(sid, 'Chat/Squad/Error/AlreadyHasSquad'); return true; }
      const sq = { id: squadSeq++, map, leader: accId, members: new Set([accId]), pub: false };
      squads.set(accId, sq);
      sysTo(sid, 'Chat/Squad/Created');
      return true;
    }
    if (cmd === 'squad-public' || cmd === 'squad-private') {
      const sq = squadOf(accId);
      if (!sq) { sysTo(sid, 'Chat/SquadChannelNotInSquad'); return true; }
      if (sq.leader !== accId) { sysTo(sid, 'Chat/CommandError/MustBeSquadLeader'); return true; }
      // 自动组队凑出来的队伍仍然是 pub=false，玩家自己 /squad-public 才算"可被路人加入"
      sq.pub = (cmd === 'squad-public');
      squadSys(sq, sq.pub ? 'Chat/Squad/NowPublic' : 'Chat/Squad/NowPrivate');
      return true;
    }
    if (cmd === 'squad-find-public') {
      // 官方：加入一个随机的公开小队。条件 = 公开 + 未满员 + 同图（同一支"队伍"）+ 等级够得着。
      if (squadOf(accId)) { sysTo(sid, 'Chat/Squad/Error/AlreadyHasSquad'); return true; }
      const cands = [];
      const seen = new Set();
      for (const sq of squads.values()) {
        if (seen.has(sq.id)) continue;
        seen.add(sq.id);
        if (!sq.pub) continue;
        if (sq.members.size >= SQUAD_MAX) continue;
        if (sq.map && map && sq.map !== map) continue;
        if (!squadLevelOk(sq, accId)) continue;
        cands.push(sq);
      }
      if (!cands.length) { sysTo(sid, 'Chat/Squad/Error/DoesNotExist'); return true; }
      const sq = cands[Math.floor(Math.random() * cands.length)];
      sq.members.add(accId);
      squads.set(accId, sq);
      sysTo(sid, 'Chat/Squad/Joined');
      squadSys(sq, 'Chat/Squad/MemberJoined', { 0: myName }, accId);
      return true;
    }
    if (cmd === 'squad') { return false; }   // /squad <消息> 由上层按频道处理

    // ---- 公会 ----
    if (cmd === 'guild-create') {
      // 指令形式：/guild-create <name> <tag>（名字可能带空格，标签取最后一段）
      const m = /^(.*)\s+(\S+)$/.exec(arg.trim());
      if (!m) { sysTo(sid, 'Chat/CommandError/InvalidGuildName'); return true; }
      const gate = api._guildCreateGate(store.get(accId));
      if (gate) { sysTo(sid, gate === 'must_level' ? 'Chat/CommandError/MustLevelToCreateGuild' : 'Chat/CommandError/MustHaveNameToCreateGuild'); return true; }
      if (store.guildOf(accId)) { sysTo(sid, 'Chat/CommandError/AlreadyInGuild'); return true; }
      const r = store.createGuild(m[1], m[2], accId);
      if (!r.ok) {
        const k = { name_len: 'InvalidGuildName', name_chars: 'InvalidGuildName', tag_len: 'InvalidGuildTag', tag_chars: 'InvalidGuildTag', tag_taken: 'GuildTagAlreadyInUse', name_taken: 'GuildCreateFailed' }[r.error] || 'GuildCreateFailed';
        sysTo(sid, 'Chat/CommandError/' + k);
        return true;
      }
      sysTo(sid, 'Chat/Guild/Created');
      pokeGuildRef(r.guild.id);
      return true;
    }
    if (cmd === 'guild-invite') {
      const g = guildOfAccount(accId);
      if (!g) { sysTo(sid, 'Chat/Guild/None'); return true; }
      if (g.leaderId !== accId) { sysTo(sid, 'Chat/CommandError/MustBeLeaderToInvite'); return true; }
      const t = store.accountByName(arg.trim());
      if (!t) { sysTo(sid, 'Chat/CommandError/PlayerNotFound'); return true; }
      if (store.guildOf(t.id)) { sysTo(sid, 'Chat/CommandError/PlayerAlreadyInGuild'); return true; }
      api._guildInv.set(t.id, { guildId: g.id, fromName: myName, at: Date.now() });
      const ts = sessOfAccount(t.id);
      if (ts) sysTo(ts.id, 'Chat/Guild/Invited');
      sysTo(sid, 'Chat/Guild/InviteSent');
      pokeAccount(t.id);
      return true;
    }
    if (cmd === 'guild-leave') {
      const g = guildOfAccount(accId);
      if (!g) { sysTo(sid, 'Chat/Guild/None'); return true; }
      if (g.leaderId === accId && g.count > 1) { sysTo(sid, 'Chat/CommandError/CannotLeaveGuildAsLeader'); return true; }
      store.removeGuildMember(accId);
      sysTo(sid, 'Chat/Guild/Left');
      pokeGuildRef(g.id);
      return true;
    }
    if (cmd === 'guild-motd') {
      const g = guildOfAccount(accId);
      if (!g) { sysTo(sid, 'Chat/Guild/None'); return true; }
      if (g.leaderId !== accId) { sysTo(sid, 'Chat/CommandError/MustBeLeaderToDoThat'); return true; }
      store.setGuildMotd(g.id, arg);
      sysTo(sid, 'Chat/Guild/MOTDUpdated');
      pokeGuildRef(g.id);
      return true;
    }
    if (cmd === 'guild-transfer-leader') {
      const g = guildOfAccount(accId);
      if (!g) { sysTo(sid, 'Chat/Guild/None'); return true; }
      if (g.leaderId !== accId) { sysTo(sid, 'Chat/CommandError/MustBeLeaderToDoThat'); return true; }
      const t = store.accountByName(arg.trim());
      if (!t) { sysTo(sid, 'Chat/CommandError/PlayerNotFound'); return true; }
      const r = store.setGuildLeader(g.id, t.id);
      if (!r.ok) { sysTo(sid, 'Chat/CommandError/PlayerNotFound'); return true; }
      sysTo(sid, 'Chat/Guild/LeadershipTransferred');
      for (const mm of store.guildMembers(g.id)) {
        const s2 = sessOfAccount(mm.id);
        if (s2) sysTo(s2.id, 'Chat/Guild/NewLeader');
      }
      pokeGuildRef(g.id);
      return true;
    }
    if (cmd === 'guild-kick') {
      const g = guildOfAccount(accId);
      if (!g) { sysTo(sid, 'Chat/Guild/None'); return true; }
      if (g.leaderId !== accId) { sysTo(sid, 'Chat/CommandError/MustBeLeaderToDoThat'); return true; }
      const t = store.accountByName(arg.trim());
      if (!t) { sysTo(sid, 'Chat/CommandError/PlayerNotFound'); return true; }
      if (t.id === accId) { sysTo(sid, 'Chat/CommandError/GuildCannotKickSelf'); return true; }
      const tg = store.guildOf(t.id);
      if (!tg || tg.id !== g.id) { sysTo(sid, 'Chat/CommandError/PlayerNotFound'); return true; }
      store.removeGuildMember(t.id);
      sysTo(sid, 'Chat/Guild/Kicked');
      const ts = sessOfAccount(t.id);
      if (ts) sysTo(ts.id, 'Chat/Guild/KickedSelf');
      pokeGuildRef(g.id);
      return true;
    }
    if (cmd === 'guild-accept' || cmd === 'guild-decline') {
      const inv = api._guildInv.get(accId);
      if (!inv) { sysTo(sid, 'Chat/CommandError/NoGuildInvite'); return true; }
      if (cmd === 'guild-decline') {
        api._guildInv.delete(accId);
        syncAccountSummary(accId);
        return true;
      }
      if (Date.now() - inv.at > 10 * 60 * 1000) {
        api._guildInv.delete(accId);
        sysTo(sid, 'Chat/CommandError/GuildInviteExpired');
        return true;
      }
      const r = store.addGuildMember(inv.guildId, accId);
      api._guildInv.delete(accId);
      if (!r.ok) { sysTo(sid, 'Chat/CommandError/' + (r.error === 'guild_full' ? 'GuildFull' : 'GuildCreateFailed')); return true; }
      sysTo(sid, 'Chat/Guild/Welcome');
      for (const mm of store.guildMembers(r.guild.id)) {
        if (mm.id === accId) continue;
        const s2 = sessOfAccount(mm.id);
        if (s2) sysTo(s2.id, 'Chat/Guild/PlayerJoined');
      }
      pokeGuildRef(r.guild.id);
      return true;
    }
    return false;   // 不是公会/小队指令：交回原来的指令处理器
  }

  // 公会摘要变了（入会/退会/换会长）之后让客户端重拉一次 /api/auth
  function syncAccountSummary(accountId) { pokeAccount(accountId); }

  // 快照里的组队/公会字段（只给客户端做面板与圆点用）：
  //   sq = { id, leader, members:[{sid,name,x,y,hp,maxHp,dead,me}] }  自己的小队（≤4 人）
  //   gd = [{name,x,y}]   同一张图里的会友位置（小地图蓝点）
  //   players[].gt = 公会标签（名牌右侧）
  function attachSocial(snap, sessId, accountId) {
    const sess = srv.session(sessId);
    const myGuild = guildOfAccount(accountId);
    if (myGuild) {
      const dots = [];
      for (const m of store.guildMembers(myGuild.id)) {
        if (m.id === accountId) continue;
        const s = sessOfAccount(m.id);
        if (!s || !s.player) continue;
        if (String(s.world || '') !== String((sess && sess.world) || '')) continue;   // 只画同图的
        dots.push({ name: s.player.name, x: Math.round(s.player.x), y: Math.round(s.player.y) });
      }
      snap.gd = dots;
    }
    // 名牌旁的标签：players[] 里带的是会话 id，换算成公会标签
    if (Array.isArray(snap.players) && snap.players.length) {
      for (const o of snap.players) {
        const s = srv.session(o.id);
        const g = s ? guildOfAccount(s.accountId) : null;
        o.gt = g ? g.tag : '';
      }
    }
    const sq = squadOf(accountId);
    if (!sq) return;
    const list = [];
    for (const id of sq.members) {
      const s = sessOfAccount(id);
      if (!s || !s.player) continue;
      const p = s.player;
      // 公会标签：官方小队面板在队友名字胶囊【正下方】显示 [TAG]（没有公会就是空串）。
      // 来源与名字名牌的 gt 完全一致（guildOfAccount → tag），不另算一套。
      const g = guildOfAccount(id);
      list.push({
        sid: s.id, name: p.name, x: Math.round(p.x), y: Math.round(p.y),
        hp: Math.round(p.hp), maxHp: Math.round(p.maxHp), dead: !!p.dead,
        me: id === accountId,
        gt: g ? g.tag : '',
        // 队长 / 公开状态仍随快照下发（面板不再画它们，但回归脚本要用）
        leader: !!sq.leader && id === sq.leader,
      });
    }
    snap.sq = { id: sq.id, leader: accName(sq.leader), pub: !!sq.pub, members: list };
  }

  // ---- 落库：脏标记每秒写一次；另外每 15s 无条件写一次兜底（经验/等级只在战斗里变，
  //      那里不一定记得标脏）。32 个在线玩家 = 每秒几十条 UPDATE，WAL 下开销可忽略。----
  setInterval(() => {
    for (const [conn, st] of clients) {
      if (st.id == null || !st.accountId || conn.closed) continue;
      const sess = srv.session(st.id);
      if (!sess || !sess.dirty) continue;
      try { flushSession(st.id, st.accountId); }
      catch (e) { console.error('[db] 定时落库失败 #' + st.id + '：', e && e.stack || e); }
    }
  }, 1000);
  setInterval(() => { flushAll(); }, 15000);

  // ---- 每日备份 + 自重启（默认北京时间 02:30）----
  const backupDir = path.join(path.dirname(dbFile), 'backups');
  const [bh, bm] = String(args.backupAt || '02:30').split(':').map((x) => parseInt(x, 10));
  const backupH = Number.isFinite(bh) ? bh : 2;
  const backupM = Number.isFinite(bm) ? bm : 30;
  let lastBackupDay = '';
  const beijing = () => {
    const d = new Date(Date.now() + 8 * 3600 * 1000);   // 北京 = UTC+8（无夏令时）
    return {
      day: d.getUTCFullYear() + '-' + (d.getUTCMonth() + 1) + '-' + d.getUTCDate(),
      h: d.getUTCHours(), m: d.getUTCMinutes(),
    };
  };
  const canSelfRestart = !args.noRestart && !process.env.FLORR_NO_RESTART
    && !process.env.pm_id && !process.env.PM2_HOME;
  function restartSelf() {
    if (!canSelfRestart) {
      console.log('[server] 已关闭自重启（--no-restart / 进程管理器托管）：请由外部拉起进程。');
      return;
    }
    try {
      const { spawn } = require('child_process');
      const child = spawn(process.execPath, process.argv.slice(1), {
        cwd: process.cwd(), detached: true, stdio: 'inherit', env: process.env,
      });
      child.unref();
      console.log('[server] 已拉起新进程（pid ' + child.pid + '），本进程退出。');
    } catch (e) {
      console.error('[server] 自重启失败：', e && e.message || e);
    }
  }
  function doBackup(reason) {
    try {
      flushAll();
      const r = store.backup(backupDir, args.backupKeep);
      console.log('[db] 备份完成（' + reason + '）：' + r.file + '（' + Math.round(r.size / 1024) + ' KB）');
      return true;
    } catch (e) {
      console.error('[db] 备份失败：', e && e.stack || e);
      return false;
    }
  }
  setInterval(() => {
    const b = beijing();
    if (b.day === lastBackupDay) return;
    if (b.h !== backupH || b.m !== backupM) return;
    lastBackupDay = b.day;
    console.log('[db] 到达每日备份时刻（北京时间 ' + args.backupAt + '）');
    doBackup('每日定时');
    // 备份完成后重启：让内存状态（掉线会话、缓存）跟着归零，避免长期运行的缓慢漂移
    setTimeout(() => {
      flushAll();
      api.close();
      store.close();
      restartSelf();
      process.exit(0);
    }, 1500);
  }, 30 * 1000);

  // ---- 关服：把在线玩家的状态全部落库再退出（Ctrl+C / kill / 容器停止）----
  let closing = false;
  function shutdown(sig) {
    if (closing) return;
    closing = true;
    console.log('[server] 收到 ' + sig + '，正在保存玩家数据…');
    try { const n = flushAll(); console.log('[db] 已保存 ' + n + ' 个在线账户'); } catch (e) { /* ignore */ }
    try { api.close(); } catch (e) { /* ignore */ }
    try { store.close(); } catch (e) { /* ignore */ }
    process.exit(0);
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  server.listen(port, host, () => {
    console.log('[server] 服务已启动： http://localhost:' + port + '/');
    console.log('[server] 联机 WebSocket： ws://localhost:' + port + '/ws');
    console.log('[server] 每日备份时刻：北京时间 ' + args.backupAt + '（备份后自动重启'
      + (canSelfRestart ? '' : '已关闭') + '）');
    console.log('[server] 纯静态模式仍然可用： python -m http.server 8080（无账户/无数据库）');
    if (args.warnNoPass) {
      console.log('[server] 注意：--admin-pass / --reset-admin-pass 已废弃（账号体系不再有密码）。');
    }
    console.log('[server] 配置文件：' + (config.file ? config.file : '（没有 config.json —— 第三方登录不会启用，只能游客玩）'));
    if (msOauth.enabled) {
      console.log('[server] 微软账号登录：' + (args.oauthDev ? '本地模拟（--oauth-dev）' : '已启用'));
      // 这里读的是【实际生效】的 baseUrl（命令行 > 环境变量 > config.json 的 ms.publicUrl）。
      // 以前只看 args.publicUrl，把地址配在 config.json 里时日志会给一个占位符，白让人怀疑没配上。
      console.log('[server]   Azure 里登记的 Redirect URI 必须是：' + (msOauth.baseUrl
        ? msOauth.redirectUri(msOauth.baseUrl)
        : 'https://<你的域名>/api/ms/callback（没设 ms.publicUrl / --public-url，实际按每个请求的 Host 自动拼）'));
    } else {
      console.log('[server] 微软账号登录未配置（--ms-client-id / --oauth-dev）：只能以游客身份玩，存档绑在这台浏览器上。');
    }
    if (ghOauth.enabled) {
      console.log('[server] GitHub 账号登录：' + (args.oauthDev ? '本地模拟（--oauth-dev）' : '已启用'));
      console.log('[server]   GitHub OAuth App 里登记的 Authorization callback URL 必须是：' + (ghOauth.baseUrl
        ? ghOauth.redirectUri(ghOauth.baseUrl)
        : 'https://<你的域名>/api/auth/callback/github（没设 github.publicUrl / --public-url，实际按每个请求的 Host 自动拼）'));
    } else {
      console.log('[server] GitHub 账号登录未配置（--gh-client-id + --gh-client-secret）：按钮不会出现。');
    }
    if (cpOauth.enabled) {
      console.log('[server] CP 账号登录：' + (args.oauthDev ? '本地模拟（--oauth-dev）' : '已启用'));
      console.log('[server]   CP 后台登记的回调地址必须是：' + (cpOauth.baseUrl
        ? cpOauth.redirectUri(cpOauth.baseUrl)
        : 'https://<你的域名>/api/auth/callback/cpoauth（没设 cp.publicUrl / --public-url，实际按每个请求的 Host 自动拼）'));
    } else {
      console.log('[server] CP 账号登录未配置（--cp-client-id / config.json 的 cp.clientId）：按钮不会出现。');
    }
    // 洛谷：没有官方 OAuth，玩家把 10 位代码粘进自己的云剪贴板，服务端去抓来验证
    if (luogu.enabled) {
      console.log('[server] 洛谷账号登录（云剪贴板）：https://www.luogu.com（直连，无回退）');
      console.log('[server]   出站限流：串行队列 + 最小间隔 1.2s + 每分钟 15 个 + 429 冷却；'
        + '只有玩家点"验证"才请求一次，不做轮询。');
    } else {
      console.log('[server] 洛谷账号登录已关闭（config.json 的 luogu.enabled=false）：按钮不会出现。');
    }
    if (msOauth.enabled || ghOauth.enabled || cpOauth.enabled) {
      console.log('[server]   管理员（config.json 的 adminIds，账户编号）：'
        + ([...adminIds()].sort((a, b) => String(a).localeCompare(String(b), 'en', { numeric: true })).join(', ')
          || '（空：现在没有任何管理员！把面板上的账户编号填进 config.json 的 adminIds）'));
    }
  });
}

// 快照瘦身：定点量化 + 按值省略字段。
// 【距离裁剪不在这里】—— 已经在 LocalServer.snapshot() 组装时就做了（js/net/snapshot.js
// 的 _snapView/_inView）：近处下发完整记录，远处只下发 farMobs 坐标（F3 小地图用）。
// farTotal 也由那边写好，这里不碰。
function compactSnapshot(snap, srv, sessId, conn) {
  const sess = srv.session(sessId);
  const p = sess && sess.player;
  if (!p) return snap;
  // ① 定点量化：JSON 里 -1768.3757404221024 这种 18 位小数要占 18 字节，
  //    而客户端只拿它做插值/绘制，0.1px、0.01rad 的量化肉眼为零。
  //    四张表都要过一遍 —— 以前只量化了生物，花瓣/投射物/远端玩家照样是 18 位小数，
  //    那才是快照里最大的那块"没必要的字"。
  quantEnts(snap.ents);
  quantFarMobs(snap.farMobs);
  quantPetals(snap.petals);
  quantPlayers(snap.players);
  quantProjectiles(snap.projectiles);
  quantWebs(snap.webs);
  // ② 按值省略（必须排在量化之后：比对的是"真正要发出去的那个值"）
  snap.ents = thinMobConst(snap.ents, conn);
  thinPetals(snap, conn);
  return snap;
}

const q1 = (v) => (typeof v === 'number' && isFinite(v) ? Math.round(v * 10) / 10 : v);
const q2 = (v) => (typeof v === 'number' && isFinite(v) ? Math.round(v * 100) / 100 : v);
const q3 = (v) => (typeof v === 'number' && isFinite(v) ? Math.round(v * 1000) / 1000 : v);

function quantEnts(list) {
  if (!list) return;
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    e.x = q1(e.x); e.y = q1(e.y);
    e.vx = q1(e.vx); e.vy = q1(e.vy);
    e.hp = q1(e.hp); e.maxHp = q1(e.maxHp);
    e.facing = q2(e.facing);
    // 挂在母体上的尾针（Hornet）：它是嵌在生物记录里的子对象，
    // 漏掉它就是"整条记录里唯一还是 18 位小数的那一半"。
    const hm = e.hornetMissile;
    if (hm) {
      hm.x = q1(hm.x); hm.y = q1(hm.y);
      hm.vx = q2(hm.vx); hm.vy = q2(hm.vy);
      hm.facing = q2(hm.facing);
      hm.hp = q1(hm.hp); hm.maxHp = q1(hm.maxHp);
      hm.hurtT = q2(hm.hurtT); hm.age = q2(hm.age);
      hm.radius = q1(hm.radius); hm.drawSize = q1(hm.drawSize);
      hm.exitT = q2(hm.exitT);
    }
  }
}

// 远处生物坐标（扁平 [x0,y0,x1,y1,…]）：只给 F3 小地图画点，量化到 0.1px 足够。
function quantFarMobs(list) {
  if (!list) return;
  for (let i = 0; i < list.length; i++) list[i] = q1(list[i]);
}

function quantPetals(list) {
  if (!list) return;
  for (let i = 0; i < list.length; i++) {
    const q = list[i];
    q.x = q1(q.x); q.y = q1(q.y);
    q.vx = q2(q.vx); q.vy = q2(q.vy);
    q.hp = q1(q.hp); q.maxHp = q1(q.maxHp);
    q.hurtT = q2(q.hurtT);
    q.cr = q1(q.cr); q.as = q1(q.as);
    q.sr = q3(q.sr);
    if (q.dr != null) q.dr = q3(q.dr);
  }
}

function quantPlayers(list) {
  if (!list) return;
  for (let i = 0; i < list.length; i++) {
    const o = list[i];
    o.x = q1(o.x); o.y = q1(o.y);
    o.hp = q1(o.hp); o.maxHp = q1(o.maxHp);
    o.facing = q2(o.facing);
    o.hurtT = q2(o.hurtT); o.deathRot = q3(o.deathRot);
    o.invuln = q2(o.invuln); o.poison = q2(o.poison);
  }
}

function quantProjectiles(list) {
  if (!list) return;
  for (let i = 0; i < list.length; i++) {
    const o = list[i];
    o.x = q1(o.x); o.y = q1(o.y);
    o.facing = q2(o.facing);
    o.hp = q1(o.hp); o.maxHp = q1(o.maxHp);
    o.hurtT = q2(o.hurtT); o.age = q2(o.age);
    o.radius = q1(o.radius); o.drawSize = q1(o.drawSize);
    o.stem = q1(o.stem); o.stemW = q1(o.stemW);
    o.exitT = q2(o.exitT);
  }
}

function quantWebs(list) {
  if (!list) return;
  for (let i = 0; i < list.length; i++) {
    const o = list[i];
    o.x = q1(o.x); o.y = q1(o.y); o.r = q1(o.r);
    o.exitT = q2(o.exitT);
  }
}

// ② 按值省略：字段清单只在 js/net/protocol.js 的 SNAP_ENT_THIN 里声明一次，
//    服务端按它写值、客户端按同一张表补回 —— 不可能只改一半。
//    【每个连接各记一份"上次实际发出去的值"】：谁的视野里有什么、看到的是哪一版，
//    只有那条连接自己知道；共用一个缓存会让两个玩家的字段互相串。
//    只在【这一帧的名单】里留账：生物离开视野后再回来，缓存里没有它 -> 重发全字段。
//
// 【为什么是"重建精简对象"而不是 delete 掉字段】
//    delete 会把对象打成字典模式（V8 的慢路径），之后每次 JSON.stringify 都要走哈希查找。
//    实测：delete 之后字节数少了一半，序列化反而慢一倍 —— 省下的带宽全被 CPU 吃回去。
//    所以这里每帧新建一个只含"要发的键"的对象，形状稳定、序列化走快路径。
//    分配量是"视野内个体数"级别（每人一百来个），远小于 GC 的痛阈值。
//
// 【输出写到 conn.entOut 这个池子里，不覆盖 _entBuf】
//    _entBuf 里的对象是"全字段"的，每帧由 _fillEnts 逐字段重写；
//    如果把它换成精简对象，下一帧又会长回全字段 —— 形状来回跳，V8 的隐藏类优化全废。
//    两张表各管各的，形状都稳定。
function thinMobConst(near, conn) {
  if (!conn || !near || !near.length) return near;
  const FIELDS = SNAP_THIN_FIELDS;
  if (!FIELDS) return near;
  const NULLS = SNAP_THIN_NULLS || [];
  // 两张表【乒乓】：这一帧读上一帧的表、写另一张，结束后交换。
  // 不能写成 "next = conn.mobNext; ... conn.mobConst = next" —— 那样 conn.mobNext
  // 和 conn.mobConst 会指向同一个 Map，下一帧 clear() 就把"上一帧的值"一起清空了，
  // 结果是每帧都当新个体处理（全字段重发，比不省略还大）。
  let prev = conn.mobConst;
  let next = conn.mobNext;
  if (!prev) prev = new Map();
  if (!next) next = new Map();
  next.clear();
  const out = conn.entOut || (conn.entOut = []);
  const NF = FIELDS.length, NN = NULLS.length;
  for (let i = 0; i < near.length; i++) {
    const e = near[i];
    // 缓存对象按 id 复用（形状恒定：永远是全部字段），只有首次进视野时新建。
    let c = prev.get(e.id);
    const fresh = !c;
    if (fresh) c = {};
    const slim = { id: e.id, x: e.x, y: e.y, facing: e.facing, vx: e.vx, vy: e.vy };
    for (let j = 0; j < NF; j++) {
      const k = FIELDS[j];
      const v = e[k];
      if (fresh || c[k] !== v) slim[k] = v;
      c[k] = v;
    }
    // 引用型字段：只在"两边都空"时省略（引用稳定但内容会变，不能按引用比对）。
    // 首次进视野照样发（fresh）：补回后字段齐全，客户端不必再区分"没有"和"是 null"。
    for (let j = 0; j < NN; j++) {
      const k = NULLS[j];
      const v = e[k];
      if (fresh || v != null || c[k] != null) slim[k] = v;
      c[k] = v;
    }
    // 表现层状态（FX_FIELDS）：按"有没有非零位"做签名。
    // 全零且上帧也全零 -> 整个对象都不发（省 28 字节）；从有到无的那一帧必须发，
    // 否则客户端的 ultActive 会一直停在 1（布尔字段没有"本地衰减"这回事）。
    // 首次进视野必须发（fresh）：让"补回后字段永远齐全"这条不变量从第一帧起就成立，
    // 下游与测试都不用再考虑"fx 可能是 undefined"。
    const fx = e.fx;
    let sig = 0;
    if (fx) for (const k in FX_FIELDS) { if (fx[k]) sig = 1; }
    if (fresh || sig || c.fxSig) slim.fx = fx;
    c.fxSig = sig;
    next.set(e.id, c);
    out[i] = slim;
  }
  out.length = near.length;
  conn.mobConst = next;
  conn.mobNext = prev;
  return out;
}

// 花瓣的按值省略：与生物同一套思路，但键是 (槽位, 子序号, 世代号) 而不是 netId，
// 而且【每个拥有者各记一份】—— 远端玩家 A 的花瓣和 B 的花瓣是两套记录。
// 缓存按 owner（会话 id；0 = 自己）分组，组内乒乓两张表。
// 为什么按 owner 分组是安全的：会话 id 单调递增、永不复用，所以"服务端第一次见到
// 这个 owner"与"客户端第一次建出这个玩家的视图"是同一次快照 —— 那一帧必然发全字段，
// 两边缓存从此同源。
function thinPetals(snap, conn) {
  if (!conn || !SNAP_PETAL_THIN) return;
  const all = conn.petalCst || (conn.petalCst = new Map());
  const out = conn.petalOut || (conn.petalOut = new Map());
  snap.petals = thinPetalList(snap.petals, all, out, 0);
  const list = snap.players;
  if (!list) return;
  for (let i = 0; i < list.length; i++) {
    const o = list[i];
    if (!o || !o.petals) continue;
    o.petals = thinPetalList(o.petals, all, out, o.id);
  }
}

function thinPetalList(list, all, outPool, owner) {
  if (!list || !list.length) return list;
  const F = SNAP_PETAL_THIN;
  let grp = all.get(owner);
  if (!grp) { grp = { prev: new Map(), next: new Map() }; all.set(owner, grp); }
  const prev = grp.prev;
  const next = grp.next;
  next.clear();
  const out = outPool.get(owner) || (outPool.set(owner, []), outPool.get(owner));
  const NF = F.length;
  for (let i = 0; i < list.length; i++) {
    const q = list[i];
    const key = q.slot + '|' + (q.sub || 0) + '|' + (q.gen || 0);
    let c = prev.get(key);
    const fresh = !c;
    if (fresh) c = {};
    const slim = {
      slot: q.slot, sub: q.sub, gen: q.gen,
      x: q.x, y: q.y, vx: q.vx, vy: q.vy,
    };
    for (let j = 0; j < NF; j++) {
      const k = F[j];
      const v = q[k];
      if (fresh || c[k] !== v) slim[k] = v;
      c[k] = v;
    }
    next.set(key, c);
    out[i] = slim;
  }
  out.length = list.length;
  grp.prev = next;
  grp.next = prev;
  return out;
}

// 直接 `node server.js` 才启动；被 require 时只导出内部件（供 dev/ 的离线测试复用
// 完全一致的沙箱环境 —— 测试里重建一份 STUB_SRC 迟早会和线上跑偏）。
if (require.main === module) {
  main().catch((e) => {
    console.error('[server] 启动失败：', e && e.stack || e);
    process.exit(1);
  });
}

module.exports = {
  loadWorld, buildSandbox, loadI18nPack, loadGameData, WORLD_SCRIPTS, I18N_FILES, GAME_DATA_FILES, ROOT,
  // dev/ 的基准与协议测试要跑【同一份】实现：
  //   _bench_net.js 量开销，_test_net_thin.js 验"省掉的字段能被客户端无损补回"。
  // 复制一份到 dev/ 里只会得到一个和线上无关的数（这条纪律见 dev/_test_portal.js 的注释）。
  compactSnapshot, binSnapFrame, binInputDecode, q1, q2, q3,
  WSConn, wsFrame,
  quantEnts, quantPetals, quantPlayers, quantProjectiles, quantWebs,
  thinMobConst, thinPetals,
  // 字段清单是 loadWorld() 时才从 vm 里取出来的（let 变量），所以必须用取值函数
  // 而不是直接把数组导出 —— 导出那一刻它们还是 null。
  snapFieldLists: () => ({
    entThin: SNAP_THIN_FIELDS, entNull: SNAP_THIN_NULLS,
    petalThin: SNAP_PETAL_THIN, fx: FX_FIELDS,
  }),
};
