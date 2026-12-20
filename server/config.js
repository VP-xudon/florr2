// server/config.js — 本地配置文件（不放敏感值进代码、也不进 git）
//
// 用法：仓库根目录放一个 config.json（或 --config <path> / FLORR_CONFIG 指定）。
//   {
//     "ms": {
//       "clientId":     "Azure 应用的客户端 ID",
//       "clientSecret": "证书和密码里那个【值】",
//       "tenant":       "common",
//       "publicUrl":    "https://你的域名"
//     },
//     "github": {
//       "clientId":     "GitHub OAuth App 的 Client ID",
//       "clientSecret": "GitHub OAuth App 的 Client Secret",
//       "publicUrl":    "https://你的域名"
//     },
//     "cp": {
//       "clientId":     "CP OAuth 应用的 Client ID",
//       "clientSecret": "CP OAuth 应用的 Client Secret（public client 可以留空）",
//       "publicUrl":    "https://你的域名"
//     },
//     "adminIds": ["id:1234", "uid:7", "g42"],
//     "trustProxy": false
//   }
//
// github 的回调地址在 GitHub 后台填死，必须是 <站点根>/api/auth/callback/github。
// cp 的回调地址在 CP 后台填死，必须是 <站点根>/api/auth/callback/cpoauth。
// 三个 provider 相互独立：只配一个也能跑，其余的按钮会自动藏掉；同一个账户可以绑多个。
//
// adminIds = 管理员名单：裸数字按内部 id 解释；推荐显式写 id:N。数字展示 UID 用 uid:N，游客展示 UID 可写 gN。
// 命名冲突时裸数字 fail closed；不能靠邮箱、玩家名或第三方 subject 授权。
// 改完不用重启：createAdminIds() 每次按文件 mtime 重读（提权要能立刻生效）。
//
// 文件不存在不算错误（纯游客/单机照样能跑）；JSON 语法错误直接报出来，别静默降级 ——
// 那种"我明明配了却没生效"的排查成本远高于一次启动失败。
'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_FILE = 'config.json';

function pickStr(v) {
  return (typeof v === 'string') ? v.trim() : '';
}

function pickList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === 'string') return v.split(',').map((x) => x.trim()).filter(Boolean);
  return [];
}

// 管理员名单：数字只表示不复用的内部 id；gN 允许明确表示游客展示 uid。
// 数字展示 uid 不接受为 uid 别名，因为它与内部 id 语法冲突。
function pickIds(v) {
  const list = Array.isArray(v) ? v
    : (typeof v === 'string' || typeof v === 'number') ? String(v).split(/[,\s]+/) : [];
  const out = [];
  for (const x of list) {
    const s = String(x).trim();
    if (!s) continue;
    // 裸数字维持旧配置的内部 id 语义；命名空间重叠时由鉴权层 fail closed 并提示明确写法。
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      if (Number.isSafeInteger(n) && n > 0 && out.indexOf(n) < 0) out.push(n);
    } else if (/^id:\d+$/i.test(s)) {
      const n = Number(s.slice(3));
      if (Number.isSafeInteger(n) && n > 0) out.push('id:' + n);
    } else if (/^uid:\d+$/i.test(s)) {
      out.push('uid:' + s.slice(4));
    } else if (/^g\d+$/i.test(s)) {
      const u = s.toLowerCase();
      if (out.indexOf(u) < 0) out.push(u);
    }
  }
  return out;
}

// 真正要读的文件路径（显式 --config / FLORR_CONFIG > 根目录 config.json）
function configPath(opts) {
  const o = opts || {};
  const root = o.root || path.resolve(__dirname, '..');
  const explicit = pickStr(o.file) || pickStr(process.env.FLORR_CONFIG);
  return explicit ? path.resolve(root, explicit) : path.join(root, DEFAULT_FILE);
}

// 读取配置。返回规范化后的对象；任何字段缺失都回退到空值（调用方再决定要不要禁用某功能）。
function loadConfig(opts) {
  const o = opts || {};
  const explicit = pickStr(o.file) || pickStr(process.env.FLORR_CONFIG);
  const file = configPath(o);

  const out = {
    file: null,            // 真正读到的路径（没读到就是 null）
    ms: { clientId: '', clientSecret: '', tenant: '', publicUrl: '' },
    github: { clientId: '', clientSecret: '', publicUrl: '' },
    cp: { clientId: '', clientSecret: '', publicUrl: '', scope: '' },
    adminIds: [],          // 管理员名单（内部 id / 明确展示 uid）
    trustProxy: null,      // null = 文件里没写，交给调用方的默认值
    rate: {},              // 限流参数（只含文件里写了的键，没写的沿用代码默认值）
    luogu: { enabled: null },   // 洛谷登录：只有开关（云剪贴板固定 www.luogu.com）
  };

  let raw = null;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      if (explicit) {
        // 显式指定了却读不到：这是配置错误，不能当成"没配"
        throw new Error('配置文件不存在：' + file);
      }
      return out;
    }
    throw e;
  }

  let cfg;
  try {
    cfg = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Error('配置文件 JSON 解析失败：' + file + '（' + (e && e.message) + '）');
  }
  if (!cfg || typeof cfg !== 'object') throw new Error('配置文件顶层必须是对象：' + file);

  out.file = file;
  const ms = (cfg.ms && typeof cfg.ms === 'object') ? cfg.ms : {};
  out.ms.clientId = pickStr(ms.clientId);
  out.ms.clientSecret = pickStr(ms.clientSecret);
  out.ms.tenant = pickStr(ms.tenant) || 'common';
  // redirect_uri 用哪个根地址：ms.publicUrl 或顶层 publicUrl 都认
  out.ms.publicUrl = pickStr(ms.publicUrl) || pickStr(cfg.publicUrl);
  // GitHub：字段名与微软对齐（clientId / clientSecret / publicUrl），
  // 没写 publicUrl 时同样回退顶层 publicUrl —— 两个 provider 在同一个域名下。
  const gh = (cfg.github && typeof cfg.github === 'object') ? cfg.github : {};
  out.github.clientId = pickStr(gh.clientId);
  out.github.clientSecret = pickStr(gh.clientSecret);
  out.github.publicUrl = pickStr(gh.publicUrl) || pickStr(cfg.publicUrl);
  // CP（cpoauth.com）：字段名与前两个完全一致，写法也就完全一致 —— 少一个心智负担。
  const cp = (cfg.cp && typeof cfg.cp === 'object') ? cfg.cp : {};
  out.cp.clientId = pickStr(cp.clientId);
  out.cp.clientSecret = pickStr(cp.clientSecret);
  out.cp.publicUrl = pickStr(cp.publicUrl) || pickStr(cfg.publicUrl);
  // scope 留空 = 代码里的默认值 'openid profile'（与官方给本 client 的示例一致）。
  // 想要邮箱 / 竞赛数据就写成 "openid profile email" 或加 cp:summary、cp:details、link:luogu…
  out.cp.scope = pickStr(cp.scope);
  // 管理员账户号：顶层 adminIds 是正写法，ms.adminIds / admins 只是兼容旧写法
  out.adminIds = pickIds(cfg.adminIds != null ? cfg.adminIds
    : (ms.adminIds != null ? ms.adminIds : cfg.admins));
  if (typeof cfg.trustProxy === 'boolean') out.trustProxy = cfg.trustProxy;
  // ---- 洛谷登录（luogu）----
  // 洛谷没有官方 OAuth，登录靠抓玩家的云剪贴板验证（见 server/luogu.js）。
  // 云剪贴板只在 www.luogu.com 上，地址写死在代码里（没有域名回退 / 代理 / Cookie 兜底）；
  // 这里只有 enabled 一个开关：false = 前端按钮不出现。
  const lg = (cfg.luogu && typeof cfg.luogu === 'object') ? cfg.luogu : null;
  if (lg && typeof lg.enabled === 'boolean') out.luogu.enabled = lg.enabled;
  // ---- 限流（rate）----
  // 以前这些数字全是硬编码（每 IP 90 次/5 分钟、20 个新游客/小时、每 IP 4 条 WS…）。
  // 部署在反代 / NAT / 宿舍网后面时全服共用一个出口 IP，那套默认值就太紧，
  // 而服务器没法改代码 —— 所以放进配置。只认下面这几个键，写错的键直接忽略。
  const rate = (cfg.rate && typeof cfg.rate === 'object') ? cfg.rate : null;
  if (rate) {
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0) ? v : null;
    const keys = {
      apiPerWindow: num(rate.apiPerWindow),          // 每 IP 每窗口 /api/* 次数
      windowMinutes: num(rate.windowMinutes),        // 窗口长度（分钟）
      newGuestPerHour: num(rate.newGuestPerHour),    // 每 IP 每小时新游客上限
      maxConnPerIp: num(rate.maxConnPerIp),          // 每 IP 同时存在的 WS 连接数
      wsBurst: num(rate.wsBurst),                    // 单连接令牌桶容量（突发）
      wsPerSec: num(rate.wsPerSec),                  // 单连接每秒回填条数
    };
    for (const k of Object.keys(keys)) if (keys[k] != null) out.rate[k] = keys[k];
  }
  // 只认已知字段：多写的键忽略（防止拼错字段名却以为生效了）
  return out;
}

// 管理员名单的活视图：返回 () => Set<账户号>，每次调用最多一次 statSync。
// · 文件不存在 = 空名单（不抛：运行中删掉 config.json 不该炸服务）
// · 解析失败 = 保留上一份可用名单（否则一个逗号就能把全服管理员当场摘掉）
function createAdminIds(opts) {
  let sig = null;
  let set = new Set();
  return function adminIds() {
    const file = configPath(opts);
    let st = null;
    try {
      st = fs.statSync(file);
    } catch (e) {
      sig = null;
      set = new Set();
      return set;
    }
    const now = st.mtimeMs + ':' + st.size;
    if (now !== sig) {
      try {
        const next = new Set(loadConfig(opts).adminIds);
        sig = now;
        set = next;
      } catch (e) { /* 语法错误：这份名单继续用，等文件下次变动再试 */ }
    }
    return set;
  };
}

module.exports = { loadConfig, createAdminIds, DEFAULT_FILE };
