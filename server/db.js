// server/db.js — 账户数据库（Node 专用，浏览器不加载）
//
// 存储引擎：Node 22.5+ 内置的 node:sqlite（SQLite 3，WAL 模式）。
// 为什么是它：单文件、崩溃安全（WAL + synchronous=FULL）、支持事务与并发读，
// 且不需要任何 npm 依赖 —— 与本项目"零依赖 Node 服务端"的约定一致。
//
// 安全模型（本文件的全部职责）
//   · 客户端只持有一枚【高熵随机 key】（浏览器 crypto 生成，32 字节 base64url）。
//     库里只存 sha256(key)，库被拖走也不能反推出 key 去冒充别人。
//   · 密码用 scrypt + 每账户独立随机盐，验证走 timingSafeEqual（不泄露前缀匹配信息）。
//   · 账户 ↔ key 是【多对多的一张表】（auth_keys）：一个账户可以有多个异地登录的 key，
//     一枚 key 只能对应一个账户。查 key 就是查这张表 —— 不存在两份互相漂移的副本。
//   · 管理员身份只由配置中的 adminIds 决定；数据库里的 is_admin 仅作客户端摘要缓存。
//
// 身份编号
//   · 启动不会自动创建 Admin，也不会默认授予管理员权限；账户类型与权限不依赖 id 号段。
//   · id 是数据库内部主键，账户创建时从持久化高水位单调递增；删除后不复用。
//   · uid 是单独的展示编号，数字 UID 与 gN 游客 UID 均独立保存；新发编号不回填已知历史空洞。
//   · kind 表示账户状态，不从 id 号段推断。游客号量达到旧范围上限时不会覆盖旧存档。
//   · 游客名是展示文本，可重复；name_key 使用合成键 a#<id>，不拿名称作唯一查询键。
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

// node:sqlite 在 22.x 仍会打一条 ExperimentalWarning。它不是错误，且会污染启动日志，
// 这里只过滤掉这一条，其它警告照常打印。
const _emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  const msg = String((warning && warning.message) || warning || '');
  if (msg.indexOf('SQLite is an experimental feature') >= 0) return;
  return _emitWarning.call(process, warning, ...rest);
};

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (e) {
  DatabaseSync = null;
}

const GUEST_MIN = 2;
const GUEST_MAX = 9999;
const USER_MIN = 10000;
// 公会人数上限（官方口径 100 人）
const GUILD_MAX = 100;
// 库结构版本：加列/加表时 +1，_migrate() 负责把老库补到当前版本（只加不改，不动数据）。
const SCHEMA_VERSION = 8;

// 状态容量上限：与 Player 的容量一致（调试模式槽位 10），留一点余量
const STATE_LIMITS = { slots: 10, subSlots: 10, invBar: 16, backpack: 48, inventory: 4096, taken: 4096, dex: 512, dexRar: 12 };

const RARITY_RE = /^[a-z]+$/;
const CARD_KEY_RE = /^[A-Za-z0-9_]+$/;

// 名字骨架：把「看起来像」的字符归一成 ASCII，用来挡仿冒（аdmin / Admіn / Ａdmin）。
// NFKD 先把全角、带音标的拆成基字符，再丢掉组合符号，最后映射一批常见同形字（西里尔/希腊）。
const CONFUSABLE = {
  'а': 'a', 'в': 'b', 'е': 'e', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o', 'р': 'p',
  'с': 'c', 'т': 't', 'у': 'y', 'х': 'x', 'ѕ': 's', 'і': 'i', 'ј': 'j', 'ԁ': 'd',
  'ɡ': 'g', 'һ': 'h', 'ӏ': 'l', 'ԛ': 'q', 'ԝ': 'w', 'ѵ': 'v', 'ү': 'y', 'ҽ': 'e',
  'α': 'a', 'β': 'b', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ο': 'o', 'ρ': 'p',
  'τ': 't', 'υ': 'u', 'χ': 'x', 'γ': 'y', 'ω': 'w', 'μ': 'u',
};
// 只看 [a-z0-9]：标点、空格、不可见字符全抹掉，所以 A d m i n、adm_in 也归一成 admin
function nameSkeleton(name) {
  let s = String(name == null ? '' : name);
  try { s = s.normalize('NFKD'); } catch (e) { /* 老引擎没有 normalize：原样继续 */ }
  s = s.replace(/[\u0300-\u036f]/g, '');     // 组合音标
  let out = '';
  for (const ch of s) {
    const low = ch.toLowerCase();
    const mapped = CONFUSABLE[low] || low;
    if (/[a-z0-9]/.test(mapped)) out += mapped;
  }
  return out;
}
const RESERVED_SKELETONS = new Set(['admin', 'administrator', 'flocn', 'florrio', 'florr', 'system', 'moderator', 'staff']);
// 游客名骨架 = guest + 数字（Guest #0042 -> guest0042）
function looksLikeGuest(skel) { return /^guest\d*$/.test(skel) && skel.length > 5; }

// ---------------- 工具 ----------------
function nowSec() { return Math.floor(Date.now() / 1000); }

function sha256hex(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }

// 把文本放进系统剪贴板：首次建库时把管理员密码直接交给运维，省得手抄出错。
// 纯尽力而为 —— 无桌面会话 / 缺 xclip 时返回 false，绝不影响启动。
// 保留：CLI 打印一次性信息时用（例如 help 里的提示）。
function copyToClipboard(text) {
  const tries = process.platform === 'win32'
    ? [['clip.exe', []]]
    : process.platform === 'darwin'
      ? [['pbcopy', []]]
      : [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]];
  for (const [cmd, args] of tries) {
    try {
      const r = spawnSync(cmd, args, { input: String(text), timeout: 3000, windowsHide: true });
      if (r && r.status === 0) return true;
    } catch (e) { /* 换下一个 */ }
  }
  return false;
}

// 密码：scrypt(N=16384,r=8,p=1) + 16 字节随机盐。格式 scrypt$N$r$p$salt$hash（hex）
function hashPassword(pass) {
  const salt = crypto.randomBytes(16);
  const N = 16384, r = 8, p = 1;
  const dk = crypto.scryptSync(String(pass), salt, 32, { N, r, p, maxmem: 64 * 1024 * 1024 });
  return 'scrypt$' + N + '$' + r + '$' + p + '$' + salt.toString('hex') + '$' + dk.toString('hex');
}

function verifyPassword(pass, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = parseInt(parts[1], 10), r = parseInt(parts[2], 10), p = parseInt(parts[3], 10);
  if (!(N > 0) || !(r > 0) || !(p > 0)) return false;
  const salt = Buffer.from(parts[4], 'hex');
  const want = Buffer.from(parts[5], 'hex');
  let got;
  try {
    got = crypto.scryptSync(String(pass), salt, want.length, { N, r, p, maxmem: 64 * 1024 * 1024 });
  } catch (e) { return false; }
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// 数据库路径解析：支持 data/online.db、./x.db、file:///D:/x.db、files://./x.db
// https:// 一律拒绝 —— SQLite 是本地文件，没有"远程 HTTP 数据库"这种东西，
// 把口令与整库交给第三方 HTTP 端点既不可控也不可审计。
function resolveDbPath(input) {
  let s = String(input == null ? '' : input).trim();
  if (!s) return { ok: false, error: '空路径' };
  const m = /^(https?):\/\//i.exec(s);
  if (m) {
    return {
      ok: false,
      error: '不支持 ' + m[1] + ':// 远程数据库。数据库必须是本机文件（如 data/online.db 或 file:///D:/florr/online.db）。',
    };
  }
  s = s.replace(/^files?:\/\//i, '');          // file:// / files://（后者是常见的笔误写法）
  s = s.replace(/^\/\/(?=[A-Za-z]:)/, '');      // file:///D:/x -> D:/x
  try { s = decodeURIComponent(s); } catch (e) { /* 原样使用 */ }
  const abs = path.isAbsolute(s) ? s : path.resolve(process.cwd(), s);
  return { ok: true, file: abs };
}

// 状态形状校验：只接受"我们自己写出去的那种形状"，脏数据一律丢掉而不是写进库。
// 语义层（卡牌是否真实存在、稀有度是否合法）由服务端在序列化时保证。
//
// 【两种卡形状都要认】：
//   · 槽位/背包里的卡是分开的  { key: 'p1', rarity: 'common' }；
//   · pendingCraft / pendingResult 存的是复合形式 { key: 'p1|common', n }。
// 以前这里只认分开的那种，`p1|common` 过不了 CARD_KEY_RE（`|` 不在字符集里），
// 于是每次 sanitizeState 都把这两项清成 null —— 重启 / 重连 / 库状态重灌之后，
// 玩家【已经扣掉的合成材料】和【还没领取的成品】凭空消失（见整改计划 B1）。
// 现在把复合形式拆开再校验，输出仍按各自的既有格式重组，两边契约不变。
function sanitizeCard(c) {
  if (!c || typeof c !== 'object') return null;
  let key = typeof c.key === 'string' ? c.key : (c.type && typeof c.type.key === 'string' ? c.type.key : '');
  let rarity = typeof c.rarity === 'string' ? c.rarity : '';
  // 复合 key：'<type.key>|<rarity>'。只接受恰好一个分隔符，多段的一律当脏数据。
  const bar = key.indexOf('|');
  if (bar > 0) {
    const head = key.slice(0, bar), tail = key.slice(bar + 1);
    if (tail.indexOf('|') >= 0) return null;
    key = head;
    if (!rarity) rarity = tail;
  }
  if (!key || !CARD_KEY_RE.test(key) || !RARITY_RE.test(rarity)) return null;
  return { key, rarity };
}

function sanitizeCardArray(arr, limit) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (let i = 0; i < arr.length && out.length < limit; i++) {
    if (arr[i] == null) { out.push(null); continue; }
    const c = sanitizeCard(arr[i]);
    out.push(c);
  }
  return out;
}

// 新手教程进度：{ step, done }。step 是客户端教程状态机里的步骤 id；
// 不在白名单里的脏值一律回退到 'start'（与客户端 STEPS 同一份清单）。
const TUTORIAL_STEPS = new Set(['start', 'ach0', 'ach1', 'ach2', 'ach3', 'ach4', 'ach6', 'ach7', 'ach8', 'ach9', 'done']);
function sanitizeTutorial(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const step = (typeof raw.step === 'string' && TUTORIAL_STEPS.has(raw.step)) ? raw.step : 'start';
  const done = !!raw.done || step === 'done';
  return { step: done ? 'done' : step, done };
}

// 空存档判定：新游客的 data 是 '{}'（sanitizeState 后只剩空数组/空对象）。
// 库里没有教程记录时，用它区分"新账户"（从教程开始）与"老账户"（视为已完成教程）。
function isFreshAccountState(st, level, xp) {
  if ((Number(level) || 1) > 1 || (Number(xp) || 0) > 0) return false;
  if (!st || typeof st !== 'object') return true;
  const hasKeys = (o) => !!o && typeof o === 'object' && Object.keys(o).length > 0;
  if (hasKeys(st.inventory) || hasKeys(st.taken) || hasKeys(st.dex) || hasKeys(st.talents)) return false;
  if (Array.isArray(st.slots) && st.slots.some((c) => c)) return false;
  if (Array.isArray(st.subSlots) && st.subSlots.some((c) => c)) return false;
  if (Array.isArray(st.invBar) && st.invBar.length) return false;
  if (Array.isArray(st.backpack) && st.backpack.length) return false;
  if (st.pendingCraft || st.pendingResult) return false;
  return true;
}

function sanitizeState(raw) {
  const s = (raw && typeof raw === 'object') ? raw : {};
  const inv = {};
  let n = 0;
  const src = (s.inventory && typeof s.inventory === 'object') ? s.inventory : {};
  for (const k of Object.keys(src)) {
    if (n++ >= STATE_LIMITS.inventory) break;
    if (typeof k !== 'string' || k.length > 64) continue;
    const v = Math.floor(Number(src[k]));
    if (!Number.isFinite(v) || v <= 0) continue;
    inv[k] = Math.min(v, 1e9);
  }
  // 图鉴（一人一份，随账户存档）：{ mobId: [rarity,...] }。白名单之外的键会被丢掉，
  // 所以这里必须显式收一次 —— 少了它，客户端辛苦刷出来的图鉴写回库时就蒸发了。
  const dex = {};
  let dn = 0;
  const dsrc = (s.dex && typeof s.dex === 'object') ? s.dex : {};
  for (const id of Object.keys(dsrc)) {
    if (dn++ >= STATE_LIMITS.dex) break;
    if (typeof id !== 'string' || id.length > 32) continue;
    const arr = Array.isArray(dsrc[id]) ? dsrc[id] : [];
    const out = arr.filter((r) => typeof r === 'string' && RARITY_RE.test(r)).slice(0, STATE_LIMITS.dexRar);
    if (out.length) dex[id] = out;
  }  const pc = sanitizeCard(s.pendingCraft);
  const pr = sanitizeCard(s.pendingResult);
  // 天赋：{ key: level }。key 必须在天赋表里（白名单，不能是任意字符串 ——
  // 否则库里能塞进几万个假键，每次进服都要遍历一遍）；level 钳到该天赋的层数。
  // 【注意】server/db.js 不 require 前端的 talents-data.js（它是浏览器脚本），
  // 所以这里只做"形状"校验（合法标识符 + 正整数 + 数量上限），
  // 语义校验（这个 key 真不真实、层数对不对）在 applyAccount 里按天赋表再做一次。
  // 取卡预留：背包已扣、尚未装备的卡必须能跨断线恢复，数量守恒且受卡种数上限约束。
  const taken = {};
  if (s.taken && typeof s.taken === 'object') {
    let rn = 0;
    for (const raw of Object.keys(s.taken)) {
      if (rn++ >= STATE_LIMITS.taken) break;
      const c = sanitizeCard({ key: raw });
      const v = Math.floor(Number(s.taken[raw]));
      if (!c || !Number.isFinite(v) || v <= 0) continue;
      const key = c.key + '|' + c.rarity;
      taken[key] = Math.min(1e9, (taken[key] || 0) + v);
    }
  }
  const talents = {};
  if (s.talents && typeof s.talents === 'object') {
    let tn = 0;
    for (const k of Object.keys(s.talents)) {
      if (tn++ >= 64) break;                      // 天赋总数就 20 出头，64 是宽松上限
      if (typeof k !== 'string' || !/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(k)) continue;
      const v = Math.floor(Number(s.talents[k]));
      if (!Number.isFinite(v) || v <= 0) continue;
      talents[k] = Math.min(v, 99);
    }
  }
  // 天赋 loadouts（1-5 槽）：形状与 talents 相同；白名单不收就会在落库时蒸发了
  const sanTal = (src) => {
    const out = {};
    if (!src || typeof src !== 'object') return out;
    let n = 0;
    for (const k of Object.keys(src)) {
      if (n++ >= 64) break;
      if (typeof k !== 'string' || !/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(k)) continue;
      const v = Math.floor(Number(src[k]));
      if (!Number.isFinite(v) || v <= 0) continue;
      out[k] = Math.min(v, 99);
    }
    return out;
  };
  const talentLoadouts = [];
  if (Array.isArray(s.talentLoadouts)) {
    for (let i = 0; i < 5; i++) {
      const src = s.talentLoadouts[i];
      talentLoadouts.push(src && typeof src === 'object' ? sanTal(src) : null);
    }
  }
  const talentLoadout = Math.max(0, Math.min(4, Math.floor(Number(s.talentLoadout)) || 0));
  return {
    inventory: inv,
    dex,
    slots: sanitizeCardArray(s.slots, STATE_LIMITS.slots),
    subSlots: sanitizeCardArray(s.subSlots, STATE_LIMITS.subSlots),
    invBar: sanitizeCardArray(s.invBar, STATE_LIMITS.invBar),
    backpack: sanitizeCardArray(s.backpack, STATE_LIMITS.backpack),
    pendingCraft: pc ? { key: pc.key + '|' + pc.rarity, n: Math.max(1, Math.min(1e6, Math.floor(Number(s.pendingCraft.n) || 1))) } : null,
    pendingResult: pr ? { key: pr.key + '|' + pr.rarity, count: Math.max(1, Math.min(1e6, Math.floor(Number(s.pendingResult.count) || 1))) } : null,
    taken,
    talents,
    talentLoadout,
    talentLoadouts,
    // 教程进度必须进白名单：sanitizeState 会丢掉未列出的字段，少了它每次落库教程都会重置。
    tutorial: sanitizeTutorial(s.tutorial),
  };
}

function guestName(id) { return 'Guest #' + String(id).padStart(4, '0'); }

// 名字规则：2~16 个字符，不含控制字符 / '|' / ','，不以 '#' 开头，
// 不能伪装成游客名或内置管理员名（否则聊天里无法分辨谁是谁）。
// 玩家名校验：规则直接照官方取名画面上的四行文案，一个不差 ——
//   1. Your name must be alphanumeric or -_, and contain 3~13 chars.
//   2. Must have at least 3 alphanumeric chars.
//   3. Cannot contain consecutive _- chars.
//   4. This name is permanent and cannot be changed later.（由 rename() 上锁实现）
// 客户端 js/ui/name-screen.js 有一份同义的前置校验（只为了即时提示，服务端这份才是权威）。
function validateName(name) {
  const s = String(name == null ? '' : name).trim();
  if (s.length < 3 || s.length > 13) return { ok: false, error: 'name_len' };
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return { ok: false, error: 'name_chars' };
  if ((s.match(/[A-Za-z0-9]/g) || []).length < 3) return { ok: false, error: 'name_chars' };
  if (/[-_]{2}/.test(s)) return { ok: false, error: 'name_chars' };
  // 仿冒检查走【骨架】而不是原文：西里尔 аdmin、全角 Ａdmin、A d m i n 都归一成 admin。
  const skel = nameSkeleton(s);
  if (!skel) return { ok: false, error: 'name_chars' };
  if (looksLikeGuest(skel) || /^guest\s*#/i.test(s)) return { ok: false, error: 'name_reserved' };
  if (RESERVED_SKELETONS.has(skel)) return { ok: false, error: 'name_reserved' };
  return { ok: true, name: s };
}

// 密码策略：至少 8 位（原来是 6）。只影响"设置新密码"，老账户的既有密码照样能登录 ——
// 登录校验不经过这里，改策略不会把老用户锁在门外。
function validatePassword(pass) {
  const s = String(pass == null ? '' : pass);
  if (s.length < 8) return { ok: false, error: 'pass_len' };
  if (s.length > 128) return { ok: false, error: 'pass_len' };
  return { ok: true, pass: s };
}

// ---------------- 交互式询问 ----------------
function ask(question) {
  return new Promise((resolve) => {
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (ans) => { rl.close(); resolve(ans); });
  });
}

// 首次启动：没有库就询问"在哪初始化"。非交互环境（systemd / pm2 / 管道）直接建默认库，
// 否则会永远卡在等待输入上。
//
// 路径优先级（前者覆盖后者）：
//   1. --db <path>          命令行显式指定
//   2. FLORR_DB=<path>      环境变量，整库路径
//   3. FLORR_DATA_DIR=<dir> 环境变量，数据目录（库 = <dir>/online.db，备份 = <dir>/backups）
//   4. <项目根>/data/online.db
// 用环境变量指定时【不再交互询问】—— 那是已经配置好的部署，问一句只会卡住进程。
async function chooseDbPath(opts) {
  const def = opts && opts.defaultPath ? opts.defaultPath : path.join(process.cwd(), 'data', 'online.db');
  const explicit = (opts && opts.file) || process.env.FLORR_DB || '';
  if (explicit) {
    const r = resolveDbPath(explicit);
    if (!r.ok) throw new Error('[db] ' + r.error);
    return r.file;
  }
  const dataDir = String(process.env.FLORR_DATA_DIR || '').trim();
  if (dataDir) {
    const r = resolveDbPath(path.join(dataDir, 'online.db'));
    if (!r.ok) throw new Error('[db] ' + r.error);
    return r.file;
  }
  if (fs.existsSync(def)) return def;
  if (!process.stdin.isTTY) {
    console.log('[db] 未找到数据库，非交互环境 -> 自动在当前目录初始化：' + def);
    return def;
  }
  console.log('');
  console.log('  ┌───────────────────────────────────────────────────────────┐');
  console.log('  │  未找到账户数据库                                          │');
  console.log('  └───────────────────────────────────────────────────────────┘');
  console.log('  默认位置：' + def);
  console.log('  直接回车 = 在这里初始化；也可以输入别的路径，例如：');
  console.log('      data/online.db                 （相对当前目录）');
  console.log('      D:/florr-data/online.db        （绝对路径）');
  console.log('      file:///D:/florr-data/online.db');
  console.log('  注意：不支持 http(s):// 远程地址 —— 数据库必须是本机文件。');
  for (;;) {
    const ans = (await ask('  数据库路径（回车=默认）: ')).trim();
    if (!ans) return def;
    if (/^(n|no|q|quit|exit)$/i.test(ans)) {
      console.log('[db] 已取消。未创建数据库，服务端退出。');
      process.exit(1);
    }
    const r = resolveDbPath(ans);
    if (!r.ok) { console.log('  ✗ ' + r.error); continue; }
    return r.file;
  }
}

// ---------------- 存储 ----------------
class AccountStore {
  constructor(file) {
    this.file = file;
    this.db = null;
    this._stmt = Object.create(null);
    this._ipCache = null;      // IP 封禁集合的内存缓存（变更时失效）
  }

  // 打开并建表。已有库只做迁移检查，不动数据。
  open(opts) {
    if (!DatabaseSync) {
      throw new Error('[db] 需要 Node 22.5 及以上（内置 node:sqlite）。当前版本：' + process.version);
    }
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(this.file);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = FULL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec('PRAGMA secure_delete = ON');     // 删除账户时把页清零，残片不可恢复
    this._createSchema();
    try { fs.chmodSync(this.file, 0o600); } catch (e) { /* Windows 上无效，忽略 */ }
    return this;
  }

  _createSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS accounts (
        id         INTEGER PRIMARY KEY,
        name       TEXT    NOT NULL,
        name_key   TEXT    NOT NULL UNIQUE,
        kind       TEXT    NOT NULL,
        pass_salt  TEXT,
        pass_hash  TEXT,
        is_admin   INTEGER NOT NULL DEFAULT 0,
        level      INTEGER NOT NULL DEFAULT 1,
        xp         INTEGER NOT NULL DEFAULT 0,
        guild      TEXT    NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        last_seen  INTEGER NOT NULL,
        data       TEXT    NOT NULL DEFAULT '{}',
        rev        INTEGER NOT NULL DEFAULT 0,
        ban_until  INTEGER NOT NULL DEFAULT 0,
        ban_perm   INTEGER NOT NULL DEFAULT 0,
        ban_at     INTEGER NOT NULL DEFAULT 0,
        last_ip    TEXT    NOT NULL DEFAULT ''
      );
      -- IP 封禁：与账户封禁【完全独立】的另一张表，且【一律永久】（没有到期字段）。
      -- 单独成表而不是给 accounts 加列，是因为一个 IP 可能对应多个账户，
      -- 而封的是"这个来源"，不是"这个人"。
      CREATE TABLE IF NOT EXISTS banned_ips (
        ip         TEXT    PRIMARY KEY,
        created_at INTEGER NOT NULL,
        by_admin   TEXT    NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS auth_keys (
        key_hash   TEXT PRIMARY KEY,
        account_id INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen  INTEGER NOT NULL,
        ua         TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_keys_account ON auth_keys(account_id);
      CREATE INDEX IF NOT EXISTS idx_accounts_kind_seen ON accounts(kind, last_seen);
      -- 第三方账号绑定（官方是 Discord / Apple，我们换 Microsoft）。
      -- subject = 微软的 oid：它是唯一身份，存档跟着它走；一个账户可以将来绑多个 provider。
      CREATE TABLE IF NOT EXISTS oauth_links (
        provider   TEXT    NOT NULL,
        subject    TEXT    NOT NULL,
        account_id INTEGER NOT NULL,
        email      TEXT    NOT NULL DEFAULT '',
        name       TEXT    NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        last_used  INTEGER NOT NULL,
        PRIMARY KEY (provider, subject)
      );
      CREATE INDEX IF NOT EXISTS idx_links_account ON oauth_links(account_id);
    `);
    // 公会（Guild）：官方口径 100 人上限、50 级才能建、名字与标签都不许重名。
    // 关系存【账户 ↔ 公会】一张表（一个账户同一时间只在一个公会里，所以 account_id 就是主键）。
    // 小队不进库：它要求"同一张地图、在线"，本质是运行时状态，重启即散（见 js/net/server.js）。
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS guilds (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        name       TEXT    NOT NULL,
        name_key   TEXT    NOT NULL UNIQUE,
        tag        TEXT    NOT NULL,
        tag_key    TEXT    NOT NULL UNIQUE,
        motd       TEXT    NOT NULL DEFAULT '',
        leader_id  INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS guild_members (
        account_id INTEGER PRIMARY KEY,
        guild_id   INTEGER NOT NULL,
        joined_at  INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_gm_guild ON guild_members(guild_id);
      -- 入会申请（公会搜索 / 推荐 -> 请求加入 -> 会长批准）。
      -- 与"邀请"相反方向：邀请是会长发起、存在内存里 10 分钟；申请是玩家发起、
      -- 需要落库（玩家可能关掉游戏，会长半小时后才来看）。
      CREATE TABLE IF NOT EXISTS guild_requests (
        guild_id   INTEGER NOT NULL,
        account_id INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (guild_id, account_id)
      );
      CREATE INDEX IF NOT EXISTS idx_gr_account ON guild_requests(account_id);
    `);
    this._migrate();
    this._initIdentityCounters();
  }

  // 建立身份分配高水位。首次升级时从现存数据推导，再持久化；之后只增不减。
  // 展示 uid 的下个值不低于内部 id 高水位，避免旧号段内潜在历史展示编号重被发放。
  _initIdentityCounters() {
    const maxIdRow = this._q('SELECT COALESCE(MAX(id), 1) AS n FROM accounts').get();
    const idFloor = Math.max(2, (Number(maxIdRow && maxIdRow.n) || 1) + 1);
    const rows = this._q('SELECT uid FROM accounts').all();
    let maxNumUid = 0, maxGuestUid = 0;
    for (const row of rows) {
      const uid = String(row.uid || '');
      if (/^\d+$/.test(uid)) maxNumUid = Math.max(maxNumUid, Number(uid));
      else if (/^g\d+$/.test(uid)) maxGuestUid = Math.max(maxGuestUid, Number(uid.slice(1)));
    }
    const current = (key) => Math.max(0, Number(this._meta(key, '0')) || 0);
    this._setMeta('next_account_id', Math.max(idFloor, current('next_account_id')));
    this._setMeta('next_uid_number', Math.max(idFloor, maxNumUid + 1, current('next_uid_number')));
    this._setMeta('next_guest_uid', Math.max(idFloor, maxGuestUid + 1, current('next_guest_uid')));
  }

  // 迁移：只加列、不动数据。老库缺哪列补哪列，一次到位，不需要人工干预。
  // 判定一律走 PRAGMA 读到的真实列名，所以重复执行安全（不会因为版本号没更新而漏迁移）。
  //
  // 【为什么要把"每张表"都补一遍列】：以前只补 accounts。老备份里只要别的表缺一列
  //（例如 auth_keys 少 ua、banned_ips 少 by_admin、oauth_links 少 email），
  // 就表现为"老备份一开就 /api/auth 报错"—— 因为那条链路上的 INSERT/SELECT 都点了列名。
  // 现在把"每张表该有哪些列"写成一张清单，缺什么补什么；缺表由 _createSchema 的
  // CREATE TABLE IF NOT EXISTS 负责，两边合起来才是"完整迁移"。
  _migrate() {
    // 迁移前先给老库留一份原样副本（只留一次；已经是当前版本的库不会动）
    // before == null（连 meta 都没有的老库）按 0 处理：仍然要备份
    const beforeRaw = this._schemaVersionBefore();
    const before = (beforeRaw == null) ? 0 : beforeRaw;
    let added = 0;
    if (before < SCHEMA_VERSION && this.file !== ':memory:') {
      try {
        const bk = this.file + '.pre-v' + before + '.bak';
        if (!fs.existsSync(bk)) { fs.copyFileSync(this.file, bk); console.log('[db] 迁移前备份：' + bk); }
      } catch (e) { console.log('[db] 迁移前备份失败（继续迁移）：' + (e && e.message)); }
    }
    const addCol = (table, name, ddl, note) => {
      let cols = [];
      try { cols = this._q('PRAGMA table_info(' + table + ')').all().map((c) => String(c.name)); }
      catch (e) { return; }
      if (!cols.length || cols.indexOf(name) >= 0) return;   // 表不存在 / 列已存在
      try {
        this.db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + ddl);
        added++;
        console.log('[db] 迁移：' + table + ' 表补上 ' + name + ' 列（' + note + '）');
      } catch (e) {
        console.log('[db] 迁移失败：' + table + '.' + name + ' -> ' + (e && e.message || e));
      }
    };
    // ---- accounts ----
    addCol('accounts', 'rev', 'rev INTEGER NOT NULL DEFAULT 0', '写库乐观锁');
    // 封禁：ban_until = 【解禁时刻】（unix 秒，0 = 无封禁），ban_perm=1 表示永久。
    // 两者分开存，"永久"就不必依赖一个魔法时间戳（2100 年也会到期）。
    addCol('accounts', 'ban_until', 'ban_until INTEGER NOT NULL DEFAULT 0', '解禁时刻');
    addCol('accounts', 'ban_perm', 'ban_perm INTEGER NOT NULL DEFAULT 0', '永久封禁标记');
    addCol('accounts', 'ban_at', 'ban_at INTEGER NOT NULL DEFAULT 0', '封禁时刻（审计）');
    // 最近一次访问的 IP：管理端要能"就地封禁这个 IP"，否则无从知道该封哪个。
    addCol('accounts', 'last_ip', "last_ip TEXT NOT NULL DEFAULT ''", '最近访问 IP');
    // 谁封的：账户封禁同样要能追责（IP 封禁表一直有 by_admin，账户侧以前只有 ban_at）。
    addCol('accounts', 'ban_by', "ban_by TEXT NOT NULL DEFAULT ''", '封禁操作人（审计）');
    // 名字是否已定死：游客随便改；第一次绑定第三方账号之后就固定（用户口径）。
    addCol('accounts', 'name_locked', 'name_locked INTEGER NOT NULL DEFAULT 0', '绑定后名字不可改');
    // 对外展示的账户 ID（uid）：主键 id 保持整数不动（外键 auth_keys/oauth_links 都指它），
    // 展示用的编号单独一列，这样"重排编号"不需要动任何外键 —— 零迁移风险。
    addCol('accounts', 'uid', "uid TEXT NOT NULL DEFAULT ''", '对外展示的账户 ID');

    // ---- auth_keys（/api/auth 那条链路上的表，少一列就 500）----
    addCol('auth_keys', 'ua', "ua TEXT NOT NULL DEFAULT ''", '绑定时的 UA');
    addCol('auth_keys', 'last_seen', 'last_seen INTEGER NOT NULL DEFAULT 0', '最后一次用这枚 key');
    addCol('auth_keys', 'created_at', 'created_at INTEGER NOT NULL DEFAULT 0', '绑定时刻');

    // ---- banned_ips ----
    addCol('banned_ips', 'by_admin', "by_admin TEXT NOT NULL DEFAULT ''", '封禁操作人');
    addCol('banned_ips', 'created_at', 'created_at INTEGER NOT NULL DEFAULT 0', '封禁时刻');

    // ---- oauth_links（第三方绑定）----
    addCol('oauth_links', 'email', "email TEXT NOT NULL DEFAULT ''", '第三方邮箱');
    addCol('oauth_links', 'name', "name TEXT NOT NULL DEFAULT ''", '第三方昵称');
    addCol('oauth_links', 'created_at', 'created_at INTEGER NOT NULL DEFAULT 0', '首次绑定时刻');
    addCol('oauth_links', 'last_used', 'last_used INTEGER NOT NULL DEFAULT 0', '最后使用时刻');

    // ---- 公会 ----
    addCol('guilds', 'motd', "motd TEXT NOT NULL DEFAULT ''", '公会公告');
    addCol('guilds', 'created_at', 'created_at INTEGER NOT NULL DEFAULT 0', '建会时刻');
    addCol('guild_members', 'joined_at', 'joined_at INTEGER NOT NULL DEFAULT 0', '入会时刻');
    addCol('guild_requests', 'created_at', 'created_at INTEGER NOT NULL DEFAULT 0', '申请时刻');

    // ---- 数据修补（都是幂等的 UPDATE）----
    let cols = [];
    try { cols = this._q('PRAGMA table_info(accounts)').all().map((c) => String(c.name)); }
    catch (e) { cols = []; }
    if (cols.length) {
      // 老库里已经有绑定的账户（正常不会有）：按已绑定处理，名字一并锁住。
      try {
        this.db.exec("UPDATE accounts SET name_locked = 1 WHERE id IN (SELECT account_id FROM oauth_links)");
      } catch (e) { /* oauth_links 还不存在：忽略 */ }
      // 游客的名字改成【不唯一】之后，name_key 不能再跟着名字走：
      // 老库里游客的 name_key 是 guest #0042 这种骨架，会和后来的改名撞键。
      // 一次性把它们换成合成键 a#<id>（v7 起名字彻底不再当键用，登录已删，名字只是展示）。
      try {
        this.db.exec("UPDATE accounts SET name_key = 'a#' || id WHERE name_key NOT LIKE 'a#%'");
      } catch (e) { console.log('[db] 迁移：name_key 归一化失败 -> ' + (e && e.message || e)); }
      // 老库一次性把 uid 补齐（幂等：只填空的）。规则见 _assignUids()。
      try { this._assignUids(); } catch (e) { console.log('[db] 迁移：uid 补齐失败 -> ' + (e && e.message || e)); }
    }
    // 【一个账户在同一平台只留一个绑定】。主键是 (provider, subject)，所以同一个第三方号
    // 不可能绑到两个账户上；但反方向一直没管：一个账户可以攒出好几个同平台的绑定
    // （微软 A + 微软 B），界面上却只显示一条 —— 换绑时看着像"绑上了另一个"，实际两个都在。
    // 这里把历史数据收敛成一条：每个 (account_id, provider) 只留 last_used 最新的那条。
    try {
      this.db.exec(`DELETE FROM oauth_links WHERE rowid NOT IN (
        SELECT rowid FROM (
          SELECT rowid AS rid, ROW_NUMBER() OVER (
            PARTITION BY account_id, provider ORDER BY last_used DESC, created_at DESC, rowid DESC
          ) AS n FROM oauth_links
        ) WHERE n = 1
      )`);
    } catch (e) { /* 老 SQLite 没有窗口函数：忽略（运行时 bindSubject 仍会保证唯一） */ }
    this._setMeta('schema_version', String(SCHEMA_VERSION));
    if (before < SCHEMA_VERSION) {
      console.log('[db] 迁移完成：schema v' + before + ' -> v' + SCHEMA_VERSION + '（补了 ' + added + ' 列）');
    }
  }

  // 迁移前记录的库结构版本（meta 里没有就返回 null）
  _schemaVersionBefore() {
    try {
      const r = this._q('SELECT v FROM meta WHERE k = ?').get('schema_version');
      if (!r) return 0;
      const n = parseInt(String(r.v), 10);
      return Number.isFinite(n) ? n : 0;
    } catch (e) { return null; }
  }

  // 给 uid 为空的行分配对外编号（幂等，只填空的）：
  //   · VP_xudon 固定 0（用户口径）；
  //   · 管理员优先靠前，顺次 1,2,3…
  //   · 其余正式账户接着顺次递增；
  //   · 游客用 g 前缀（g1,g2,g3…）排在后方。
  // 数字段与 g 段各自独立编号，互不影响。已有 uid 的行一律不动 ——
  // 玩家记住的是自己的编号，重排会让所有人"账号变了"。
  _assignUids() {
    const rows = this._q('SELECT id, name, kind, is_admin, uid FROM accounts ORDER BY id ASC').all();
    const usedNum = new Set();
    const usedG = new Set();
    const empty = [];
    for (const r of rows) {
      const u = String(r.uid || '');
      if (!u) { empty.push(r); continue; }
      if (/^\d+$/.test(u)) usedNum.add(Number(u));
      else if (/^g\d+$/.test(u)) usedG.add(Number(u.slice(1)));
    }
    if (!empty.length) return;
    // 从已见过的最大编号及内部 id 高水位之后发号，不填历史空洞：
    // 空洞可能对应已删除账户的旧展示号，重用会造成身份混淆。
    const maxId = rows.reduce((m, r) => Math.max(m, Number(r.id) || 0), 1);
    let maxNum = 0, maxG = 0;
    for (const n of usedNum) maxNum = Math.max(maxNum, n);
    for (const n of usedG) maxG = Math.max(maxG, n);
    let nextNumValue = Math.max(maxId + 1, maxNum + 1, Number(this._meta('next_uid_number', '0')) || 0);
    let nextGValue = Math.max(maxId + 1, maxG + 1, Number(this._meta('next_guest_uid', '0')) || 0);
    const nextNum = () => { while (usedNum.has(nextNumValue)) nextNumValue++; usedNum.add(nextNumValue); return String(nextNumValue++); };
    const nextG = () => { while (usedG.has(nextGValue)) nextGValue++; usedG.add(nextGValue); return 'g' + nextGValue++; };
    // 先按"优先级"排序再发号：VP_xudon > 管理员 > 正式账户 > 游客
    const rank = (r) => {
      if (String(r.name || '') === 'VP_xudon') return 0;
      if (Number(r.is_admin)) return 1;
      if (String(r.kind) === 'guest') return 3;
      return 2;
    };
    empty.sort((a, b) => (rank(a) - rank(b)) || (Number(a.id) - Number(b.id)));
    for (const r of empty) {
      let uid;
      if (String(r.name || '') === 'VP_xudon' && !usedNum.has(0)) { usedNum.add(0); uid = '0'; }
      else if (String(r.kind) === 'guest') uid = nextG();
      else uid = nextNum();
      this._q('UPDATE accounts SET uid = ? WHERE id = ?').run(uid, r.id);
    }
  }

  _meta(k, def) {
    const r = this._q('SELECT v FROM meta WHERE k = ?').get(k);
    return r ? r.v : def;
  }
  _setMeta(k, v) {
    this._q('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, String(v));
  }
  // 预编译缓存：同一条 SQL 只 prepare 一次
  _q(sql) {
    let s = this._stmt[sql];
    if (!s) s = this._stmt[sql] = this.db.prepare(sql);
    return s;
  }

  close() {
    if (this.db) { try { this.db.close(); } catch (e) { /* ignore */ } }
    this.db = null;
    this._stmt = Object.create(null);
    this._ipCache = null;
  }

  // ---- 行 -> 对象 ----
  static row(r) {
    if (!r) return null;
    const banPerm = !!r.ban_perm;
    const banUntil = Number(r.ban_until) || 0;
    return {
      id: Number(r.id),
      // 对外展示的账户 ID（"#0" / "#12" / "#g7"）：玩家和管理端看到的都是这个。
      // id 是内部主键（外键都指它），uid 是可以重排的展示编号 —— 两者不要混用。
      uid: (r.uid == null || r.uid === '') ? String(Number(r.id) || 0) : String(r.uid),
      name: r.name,
      kind: r.kind,
      isAdmin: !!r.is_admin,
      level: Number(r.level) || 1,
      xp: Number(r.xp) || 0,
      guild: r.guild || '',
      createdAt: Number(r.created_at) || 0,
      lastSeen: Number(r.last_seen) || 0,
      hasPass: !!r.pass_hash,
      banPerm,
      banUntil,
      banAt: Number(r.ban_at) || 0,
      banBy: r.ban_by || '',
      nameLocked: !!r.name_locked,
      lastIp: r.last_ip || '',
      // 封禁是否【此刻】生效：永久，或解禁时刻还没到。
      // 到期后不必写库，读的时候自然变成 false —— "到期自动解禁"靠这一条实现。
      banned: banPerm || (banUntil > nowSec()),
    };
  }

  get(id) { return AccountStore.row(this._q('SELECT * FROM accounts WHERE id = ?').get(id)); }

  // UID 不是主键，遗留库中可能存在重复；最多返回两行供调用者识别歧义，不能默取第一行。
  getUidMatches(uid) {
    return this._q('SELECT * FROM accounts WHERE uid = ? ORDER BY id ASC LIMIT 2').all(String(uid))
      .map((r) => AccountStore.row(r));
  }

  getByName(name) {
    const key = String(name || '').trim().toLowerCase();
    if (!key) return null;
    return AccountStore.row(this._q('SELECT * FROM accounts WHERE name_key = ?').get(key));
  }

  // ---- key ----
  // 一枚 key 的指纹（库里存的就是它）。服务端用它把"同一枚 key 的所有连接"归到一起 ——
  // 换身份（登录/注册/退登）时必须按 key 踢人，而不是按账户：
  // key 重绑之后，那些连接身上的 accountId 已经指向旧账户（甚至已被删除）。
  keyHash(key) {
    if (!key || typeof key !== 'string') return '';
    return sha256hex(key);
  }

  // key -> 账户：auth_keys 是唯一事实来源（"账户的有效 key 列表"与"key 对应的账户"是同一条记录的两端）
  accountByKey(key) {
    if (!key || typeof key !== 'string' || key.length < 16 || key.length > 200) return null;
    const r = this._q(`SELECT a.* FROM auth_keys k JOIN accounts a ON a.id = k.account_id
                       WHERE k.key_hash = ?`).get(sha256hex(key));
    if (!r) return null;
    this._q('UPDATE auth_keys SET last_seen = ? WHERE key_hash = ?').run(nowSec(), sha256hex(key));
    return AccountStore.row(r);
  }

  bindKey(key, accountId, ua) {
    const h = sha256hex(key);
    const t = nowSec();
    // 一枚 key 只能属于一个账户：ON CONFLICT 直接把旧绑定改成新账户
    this._q(`INSERT INTO auth_keys(key_hash, account_id, created_at, last_seen, ua)
             VALUES(?,?,?,?,?)
             ON CONFLICT(key_hash) DO UPDATE SET account_id = excluded.account_id, last_seen = excluded.last_seen`)
      .run(h, accountId, t, t, String(ua || '').slice(0, 200));
  }

  // 解绑：返回被解绑的账户 id（没有则 null）
  unbindKey(key) {
    const h = sha256hex(key);
    const r = this._q('SELECT account_id FROM auth_keys WHERE key_hash = ?').get(h);
    this._q('DELETE FROM auth_keys WHERE key_hash = ?').run(h);
    return r ? Number(r.account_id) : null;
  }

  keyCount(accountId) {
    const r = this._q('SELECT COUNT(*) AS n FROM auth_keys WHERE account_id = ?').get(accountId);
    return r ? Number(r.n) : 0;
  }

  // ---- 游客 ----
  // 内部 id 与展示 uid 都单调递增、永久不复用。删除账户只撤销关联，不把身份编号重新发给别人。
  // 旧调用方传入的 skip 保留为兼容参数；不再因游客号段达到上限而覆盖存档。
  createGuest(skip) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const maxIdRow = this._q('SELECT COALESCE(MAX(id), 1) AS n FROM accounts').get();
      const idFloor = Math.max(2, (Number(maxIdRow && maxIdRow.n) || 1) + 1);
      let id = Math.max(idFloor, Number(this._meta('next_account_id', '2')) || 2);
      while (this._q('SELECT 1 AS x FROM accounts WHERE id = ?').get(id)) id++;
      if (!Number.isSafeInteger(id) || id <= 1) throw new Error('account id space exhausted');

      const maxGRow = this._q("SELECT MAX(CAST(substr(uid, 2) AS INTEGER)) AS n FROM accounts WHERE uid GLOB 'g[0-9]*'").get();
      const uidFloor = Math.max(idFloor, (Number(maxGRow && maxGRow.n) || 0) + 1);
      let uidN = Math.max(uidFloor, Number(this._meta('next_guest_uid', '1')) || 1);
      let uid = 'g' + uidN;
      while (this._q('SELECT 1 AS x FROM accounts WHERE uid = ?').get(uid)) uid = 'g' + (++uidN);
      if (!Number.isSafeInteger(uidN) || uidN < 1) throw new Error('guest uid space exhausted');

      const t = nowSec();
      // name_key 用合成键而不是名字骨架：游客名字不唯一、随时可改（官方口径），
      // 拿名字当键的话第二个游客叫同一个名字就会被 UNIQUE 索引挡掉。
      this._q(`INSERT INTO accounts(id,name,name_key,kind,pass_salt,pass_hash,is_admin,level,xp,created_at,last_seen,data,uid)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, guestName(id), 'a#' + id, 'guest', null, null, 0, 1, 0, t, t, '{}', uid);
      this._setMeta('next_account_id', id + 1);
      this._setMeta('next_guest_uid', uidN + 1);
      this.db.exec('COMMIT');
      return this.get(id);
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
      throw e;
    }
  }

  // 兼容旧 API：新建游客不再覆盖任何现存账户。
  takeEvictedId() { return 0; }

  // last_seen 只在【跨过一分钟】时才写：它是审计字段，不是精确时钟，
  // 而 synchronous=FULL 下每次写都值一次 fsync（实测 2ms 主线程）。
  touch(id, force) {
    const t = nowSec();
    this._touchAt = this._touchAt || new Map();
    const last = this._touchAt.get(id) || 0;
    if (force !== true && t - last < 60) return;
    this._touchAt.set(id, t);
    this._q('UPDATE accounts SET last_seen = ? WHERE id = ?').run(t, id);
  }

  // 记录最近访问 IP。管理端靠它决定"就地封哪个 IP"。
  // 传空串（拿不到 IP 的场合）时保持原值，不要把已有记录清掉。
  setLastIp(id, ip) {
    const v = String(ip || '').trim();
    if (!v) return;
    this._q('UPDATE accounts SET last_ip = ? WHERE id = ?').run(v.slice(0, 64), id);
  }

  // ---- IP 封禁（独立于账户封禁，一律永久）----
  // 【带内存缓存】：HTTP 每个请求（含每个静态资源）都要问一次"这个 IP 被封了吗"，
  // 每次都走 SQLite 是纯浪费。封禁表只在管理员操作时变，这里只在变更时失效重建。
  _ipSet() {
    if (this._ipCache) return this._ipCache;
    const s = new Set();
    for (const r of this._q('SELECT ip FROM banned_ips').all()) s.add(String(r.ip));
    this._ipCache = s;
    return s;
  }

  isIpBanned(ip) {
    const v = String(ip || '').trim();
    if (!v) return false;
    return this._ipSet().has(v);
  }

  // 已存在时返回 already:true（不覆盖封禁时间与操作人 —— 封禁记录是审计信息）
  banIp(ip, byAdmin) {
    const v = String(ip || '').trim();
    if (!v) return { ok: false, error: 'bad_ip' };
    if (this.isIpBanned(v)) return { ok: true, already: true };
    this._q('INSERT INTO banned_ips(ip, created_at, by_admin) VALUES(?,?,?)')
      .run(v.slice(0, 64), nowSec(), String(byAdmin || '').slice(0, 32));
    this._ipCache = null;
    return { ok: true, already: false };
  }

  unbanIp(ip) {
    const v = String(ip || '').trim();
    if (!v) return { ok: false, error: 'bad_ip' };
    const r = this._q('DELETE FROM banned_ips WHERE ip = ?').run(v);
    this._ipCache = null;
    return { ok: true, removed: Number(r.changes) > 0 };
  }

  listBannedIps() {
    return this._q('SELECT * FROM banned_ips ORDER BY created_at DESC').all().map((r) => ({
      ip: r.ip,
      createdAt: Number(r.created_at) || 0,
      byAdmin: r.by_admin || '',
    }));
  }

  // ---- 微软账号绑定（官方口径：Discord / Apple -> 我们换 Microsoft）----
  // 没有密码、没有注册名。第三方账号的唯一 subject（微软的 oid）就是身份；
  // 绑定后换设备登录 = 把新设备的 key 接到同一份存档上。
  accountBySubject(provider, subject) {
    const r = this._q(`SELECT a.* FROM oauth_links l JOIN accounts a ON a.id = l.account_id
                       WHERE l.provider = ? AND l.subject = ?`).get(String(provider), String(subject));
    if (!r) return null;
    this._q('UPDATE oauth_links SET last_used = ? WHERE provider = ? AND subject = ?')
      .run(nowSec(), String(provider), String(subject));
    return AccountStore.row(r);
  }

  // 这个账户绑了哪些第三方账号（给 UI 显示已绑定 Microsoft: a@b.c）
  linksOf(accountId) {
    return this._q('SELECT provider, subject, email, name, created_at, last_used FROM oauth_links WHERE account_id = ?')
      .all(accountId)
      .map((r) => ({
        provider: r.provider, subject: r.subject, email: r.email || '', name: r.name || '',
        createdAt: Number(r.created_at) || 0, lastUsed: Number(r.last_used) || 0,
      }));
  }

  // 把 subject 绑到 accountId。subject 已经绑在【别的】账户上时返回那个账户（= 登录语义），
  // 由调用方决定是切过去还是拒绝 —— 数据层不替业务做决定。
  bindSubject(provider, subject, accountId, info) {
    const p = String(provider), s = String(subject);
    const own = this.accountBySubject(p, s);
    if (own && own.id !== accountId) return { ok: true, conflict: own };
    const t = nowSec();
    const i = info || {};
    // 【同一平台只留一个】：这个账户在 p 上已经有别的号了 —— 那是"换绑"，先把旧的删掉。
    // 不删的话一个账户会攒出多条同平台绑定（主键约束只管 subject 那一边，管不到这里），
    // 界面上还只显示一条，出了事（比如想解绑发现解不掉某个）根本查不出来。
    const dropped = this._q('DELETE FROM oauth_links WHERE account_id = ? AND provider = ? AND subject <> ?')
      .run(accountId, p, s);
    this._q(`INSERT INTO oauth_links(provider, subject, account_id, email, name, created_at, last_used)
             VALUES(?,?,?,?,?,?,?)
             ON CONFLICT(provider, subject) DO UPDATE SET
               account_id = excluded.account_id, email = excluded.email,
               name = excluded.name, last_used = excluded.last_used`)
      .run(p, s, accountId, String(i.email || '').slice(0, 200), String(i.name || '').slice(0, 64), t, t);
    // 绑上了就不再是游客（kind 只用于 UI 文案和游客号段那类判断）。
    // 【名字先不锁】：官方是绑完之后弹「This pretty little flower is called...」让玩家取一次名字，
    // 取名那一刻才锁死（见 rename()）。以前在这里直接锁，玩家就被永久钉在 Guest #1234 上了。
    this._q("UPDATE accounts SET kind = 'bound' WHERE id = ? AND kind = 'guest'").run(accountId);
    return { ok: true, account: this.get(accountId), replaced: Number(dropped && dropped.changes) || 0 };
  }

  // 账号合并：把 dropId 整个并进 keepId，然后删掉 dropId。
  // 场景（用户口径）：A 账户已绑 GitHub，B 账户已绑 CP；在 A 上点「Add CP」
  // 并登录到那个已经属于 B 的 CP 账号 —— 这时候不是"再登录一次"，而是两个账户撞了。
  // 由玩家在合并弹窗里选留哪个，这里只负责执行，不替业务做决定。
  //
  // 搬什么：
  //   · oauth_links  全部搬到保留账户（主键是 (provider,subject)，不会冲突）
  //   · auth_keys    全部搬过去 —— 否则被移除那个账户上的浏览器下次打开会各自变成新游客
  //                  （玩家看到的就是"我另一个号没了"），搬过去之后它们直接变成保留账户
  //   · 名字 / 存档 / 等级   一律保留 keepId 的（被移除账户的那份随账户一起消失）
  //   · 管理员状态不在合并逻辑中迁移：唯一事实源是 config.json 的 adminIds。
  mergeAccounts(keepId, dropId, provider, subject, info) {
    if (keepId === dropId) return { ok: false, error: 'same_account' };

    // 先取得写锁，再校验和迁移，避免跨进程并发修改绑定/公会关系时绕过冲突检查。
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const keep = this.get(keepId), drop = this.get(dropId);
      if (!keep || !drop) {
        this.db.exec('ROLLBACK');
        return { ok: false, error: 'no_account' };
      }
      // 合并不可静默丢掉另一份身份或公会归属：同平台绑定不同 subject、或两边属于
      // 不同公会时先拒绝，由上层明确提示/处理；相同公会的重复成员关系可无损折叠。
      const providerConflict = this._q(`SELECT 1 AS x FROM oauth_links a JOIN oauth_links b
        ON a.provider = b.provider AND a.subject <> b.subject
        WHERE a.account_id = ? AND b.account_id = ? LIMIT 1`).get(keepId, dropId);
      if (providerConflict) {
        this.db.exec('ROLLBACK');
        return { ok: false, error: 'provider_conflict' };
      }
      const keepGuild = this.guildOf(keepId), dropGuild = this.guildOf(dropId);
      if (keepGuild && dropGuild && keepGuild.id !== dropGuild.id) {
        this.db.exec('ROLLBACK');
        return { ok: false, error: 'guild_conflict' };
      }

      const t = nowSec();
      this._q('UPDATE oauth_links SET account_id = ? WHERE account_id = ?').run(keepId, dropId);
      this._q('UPDATE auth_keys SET account_id = ? WHERE account_id = ?').run(keepId, dropId);
      // 相同公会里两边都是成员时保留 keep 的入会记录；否则把 drop 的关系迁给 keep。
      if (keepGuild && dropGuild) {
        this._q('DELETE FROM guild_members WHERE account_id = ?').run(dropId);
        this._q('UPDATE guilds SET leader_id = ? WHERE leader_id = ? AND id = ?')
          .run(keepId, dropId, keepGuild.id);
      } else if (dropGuild) {
        this._q('UPDATE guild_members SET account_id = ? WHERE account_id = ?').run(keepId, dropId);
        this._q('UPDATE guilds SET leader_id = ? WHERE leader_id = ?').run(keepId, dropId);
      }
      // 待处理申请也属于账户状态；合并重复申请时保留 keep 的原申请时间。
      this._q(`INSERT OR IGNORE INTO guild_requests(guild_id, account_id, created_at)
        SELECT guild_id, ?, created_at FROM guild_requests WHERE account_id = ?`).run(keepId, dropId);
      this._q('DELETE FROM guild_requests WHERE account_id = ?').run(dropId);
      if (keepGuild) this._q('DELETE FROM guild_requests WHERE account_id = ? AND guild_id = ?').run(keepId, keepGuild.id);

      // 触发这次合并的第三方身份：确保它确实落在保留账户上。
      if (provider && subject) {
        const i = info || {};
        this._q(`INSERT INTO oauth_links(provider, subject, account_id, email, name, created_at, last_used)
                 VALUES(?,?,?,?,?,?,?)
                 ON CONFLICT(provider, subject) DO UPDATE SET
                   account_id = excluded.account_id, last_used = excluded.last_used`)
          .run(String(provider), String(subject), keepId,
            String(i.email || '').slice(0, 200), String(i.name || '').slice(0, 64), t, t);
      }
      this._q('DELETE FROM accounts WHERE id = ?').run(dropId);
      // 有绑定就不再是游客（与 bindSubject 同一口径）；名字仍然先不锁，交给取名画面。
      this._q("UPDATE accounts SET kind = 'bound' WHERE id = ? AND kind = 'guest'").run(keepId);
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch (e2) { /* 已经回滚过 */ }
      throw e;
    }
    return { ok: true, account: this.get(keepId), removed: dropId };
  }

  // 管理员换绑：只解掉【这一个 provider】的旧绑定，再绑到新的 subject/邮箱上。
  // 以前这里 DELETE 掉账户的全部绑定 —— 一个账户能同时绑微软 / GitHub / CP / 洛谷之后，
  // 换绑 GitHub 会顺手把另外三个一起删掉，管理端就成了"改一个丢三个"。
  // 目标 subject 已经绑在【另一个】账户上时直接拒绝（不做存档合并，那属于业务决定）。
  reBind(provider, subject, accountId, info) {
    const p = String(provider);
    const own = this.accountBySubject(p, String(subject));
    if (own && own.id !== accountId) return { ok: false, error: 'link_taken', account: own };
    this._q('DELETE FROM oauth_links WHERE account_id = ? AND provider = ?').run(accountId, p);
    const r = this.bindSubject(p, subject, accountId, info);
    if (!r.ok) return r;
    return { ok: true, account: this.get(accountId) };
  }

  // 管理员解锁/锁回名字（改名走 update 的 name 分支，那条路不检查这个锁）
  setNameLocked(id, locked) {
    const acc = this.get(id);
    if (!acc) return { ok: false, error: 'not_found' };
    this._q('UPDATE accounts SET name_locked = ? WHERE id = ?').run(locked ? 1 : 0, id);
    return { ok: true, account: this.get(id) };
  }

  // 解绑（UI 上的解除绑定）：删掉这个账户的全部第三方绑定，账户变回游客。
  // 注意：变回游客之后，这个号会重新进入游客号段满时可被覆盖的候选集。
  unbindAll(accountId) {
    const n = this._q('DELETE FROM oauth_links WHERE account_id = ?').run(accountId);
    this._q("UPDATE accounts SET kind = 'guest' WHERE id = ? AND kind = 'bound'").run(accountId);
    return { ok: true, removed: Number(n && n.changes) || 0, account: this.get(accountId) };
  }

  // 解绑【单个 provider】：管理端按平台逐条解绑用（微软 / GitHub / CP / 洛谷各管各的）。
  // 一个绑定都不剩时把 kind 退回 'guest'（与 unbindAll 同一口径）。
  unbindProvider(provider, accountId) {
    const n = this._q('DELETE FROM oauth_links WHERE account_id = ? AND provider = ?')
      .run(accountId, String(provider));
    if (!this.isBound(accountId)) {
      this._q("UPDATE accounts SET kind = 'guest' WHERE id = ? AND kind = 'bound'").run(accountId);
    }
    return { ok: true, removed: Number(n && n.changes) || 0, account: this.get(accountId) };
  }

  // ---- 公会（Guild）----
  // 规则照官方：100 人上限、50 级才能建、名字与标签都不许重名（标签是"别人看到你名字下面那串"）。
  // 一个账户同一时间只能在一个公会里（guild_members.account_id 是主键）。

  // 名字 / 标签的合法性：名字 3~13 个字符（允许空格与 -_），标签 2~4 个字母数字。
  static checkGuildName(name) {
    const n = String(name || '').trim().replace(/\s+/g, ' ');
    if (n.length < 3 || n.length > 13) return { ok: false, error: 'name_len' };
    if (!/^[A-Za-z0-9 _-]+$/.test(n)) return { ok: false, error: 'name_chars' };
    return { ok: true, name: n };
  }
  static checkGuildTag(tag) {
    const t = String(tag || '').trim();
    if (t.length < 2 || t.length > 4) return { ok: false, error: 'tag_len' };
    if (!/^[A-Za-z0-9]+$/.test(t)) return { ok: false, error: 'tag_chars' };
    return { ok: true, tag: t.toUpperCase() };
  }

  guildOf(accountId) {
    const m = this._q('SELECT guild_id FROM guild_members WHERE account_id = ?').get(accountId);
    if (!m) return null;
    const g = this.guildRow(m.guild_id);
    return g || null;
  }

  guildRow(id) {
    const r = this._q('SELECT * FROM guilds WHERE id = ?').get(id);
    if (!r) return null;
    const n = this._q('SELECT COUNT(*) AS n FROM guild_members WHERE guild_id = ?').get(id);
    return {
      id: Number(r.id), name: r.name, tag: r.tag, motd: r.motd || '',
      leaderId: Number(r.leader_id), createdAt: Number(r.created_at) || 0,
      count: Number(n && n.n) || 0,
    };
  }

  // 公会摘要（给客户端 /api/auth 用）：只有玩家在公会里才返回。
  guildInfo(accountId) {
    const g = this.guildOf(accountId);
    if (!g) return null;
    return { id: g.id, name: g.name, tag: g.tag, motd: g.motd, leader: g.leaderId === Number(accountId), count: g.count };
  }

  // 建会：调用方负责校验等级；这里只管唯一性与落库。
  createGuild(name, tag, leaderId) {
    const nv = AccountStore.checkGuildName(name);
    if (!nv.ok) return nv;
    const tv = AccountStore.checkGuildTag(tag);
    if (!tv.ok) return tv;
    if (this.guildOf(leaderId)) return { ok: false, error: 'already_in_guild' };
    const nk = nv.name.toLowerCase(), tk = tv.tag.toLowerCase();
    if (this._q('SELECT 1 AS x FROM guilds WHERE name_key = ?').get(nk)) return { ok: false, error: 'name_taken' };
    if (this._q('SELECT 1 AS x FROM guilds WHERE tag_key = ?').get(tk)) return { ok: false, error: 'tag_taken' };
    const t = nowSec();
    const ins = this._q('INSERT INTO guilds(name, name_key, tag, tag_key, motd, leader_id, created_at) VALUES(?,?,?,?,?,?,?)')
      .run(nv.name, nk, tv.tag, tk, '', leaderId, t);
    const id = Number(ins.lastInsertRowid) || 0;
    this._q('INSERT INTO guild_members(account_id, guild_id, joined_at) VALUES(?,?,?)').run(leaderId, id, t);
    return { ok: true, guild: this.guildRow(id) };
  }

  // 加入：满 100 人就不让进（官方上限）。
  addGuildMember(guildId, accountId) {
    const g = this.guildRow(guildId);
    if (!g) return { ok: false, error: 'no_guild' };
    if (this.guildOf(accountId)) return { ok: false, error: 'already_in_guild' };
    if (g.count >= GUILD_MAX) return { ok: false, error: 'guild_full' };
    this._q('INSERT INTO guild_members(account_id, guild_id, joined_at) VALUES(?,?,?)').run(accountId, guildId, nowSec());
    return { ok: true, guild: this.guildRow(guildId) };
  }

  // 退会 / 删除账户共用的关系清理：最后一个人走了就删空公会；会长离开则交给最早入会成员。
  // 同时清除无成员记录但仍指向该账户的异常 leader_id，避免删除后留下不可管理的公会。
  _removeGuildReferences(accountId) {
    const ids = this._q(`SELECT guild_id AS id FROM guild_members WHERE account_id = ?
                        UNION SELECT id FROM guilds WHERE leader_id = ?`).all(accountId, accountId)
      .map((r) => Number(r.id));
    for (const guildId of ids) {
      const g = this.guildRow(guildId);
      this._q('DELETE FROM guild_members WHERE account_id = ? AND guild_id = ?').run(accountId, guildId);
      const first = this._q('SELECT account_id FROM guild_members WHERE guild_id = ? ORDER BY joined_at ASC, account_id ASC LIMIT 1')
        .get(guildId);
      if (!first) {
        // 申请表没有外键约束；解散公会时一并删除引用，避免孤儿申请长期留库。
        this._q('DELETE FROM guild_requests WHERE guild_id = ?').run(guildId);
        this._q('DELETE FROM guilds WHERE id = ?').run(guildId);
      } else if (g && g.leaderId === Number(accountId)) {
        this._q('UPDATE guilds SET leader_id = ? WHERE id = ?').run(Number(first.account_id), guildId);
      }
    }
    this._q('DELETE FROM guild_requests WHERE account_id = ?').run(accountId);
    return ids.length > 0;
  }

  removeGuildMember(accountId) {
    const hadMembership = !!this._q('SELECT 1 AS x FROM guild_members WHERE account_id = ?').get(accountId);
    if (!hadMembership) return { ok: false, error: 'no_guild' };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this._removeGuildReferences(accountId);
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
      throw e;
    }
    return { ok: true, removed: !this.guildOf(accountId) };
  }

  setGuildMotd(guildId, motd) {
    this._q('UPDATE guilds SET motd = ? WHERE id = ?').run(String(motd || '').slice(0, 140), guildId);
    return { ok: true, guild: this.guildRow(guildId) };
  }

  setGuildLeader(guildId, accountId) {
    const m = this._q('SELECT 1 AS x FROM guild_members WHERE account_id = ? AND guild_id = ?').get(accountId, guildId);
    if (!m) return { ok: false, error: 'not_member' };
    this._q('UPDATE guilds SET leader_id = ? WHERE id = ?').run(accountId, guildId);
    return { ok: true, guild: this.guildRow(guildId) };
  }

  // 成员列表：带上账户的基本信息（名字 / 等级 / 最近在线）。
  // 在线状态与所在地图只有服务端知道（内存里的会话），由 server.js 负责补。
  guildMembers(guildId) {
    return this._q(`SELECT m.account_id AS id, m.joined_at AS joinedAt, a.name, a.level, a.last_seen AS lastSeen
                    FROM guild_members m JOIN accounts a ON a.id = m.account_id
                    WHERE m.guild_id = ? ORDER BY m.joined_at ASC, m.account_id ASC`)
      .all(guildId)
      .map((r) => ({
        id: Number(r.id), name: r.name, level: Number(r.level) || 1,
        joinedAt: Number(r.joinedAt) || 0, lastSeen: Number(r.lastSeen) || 0,
      }));
  }

  // ---- 公会搜索 / 推荐 / 入会申请 ----
  // 【搜索】：名字或标签包含关键词（不分大小写），按人数从多到少。
  // 只返回公开摘要（名字/标签/人数/公告/会长名），不泄露成员名单。
  guildSearch(q, limit) {
    const kw = String(q || '').trim().toLowerCase();
    const lim = Math.max(1, Math.min(50, limit || 20));
    let rows;
    if (kw) {
      rows = this._q(`SELECT g.*, (SELECT COUNT(*) FROM guild_members m WHERE m.guild_id = g.id) AS n
                      FROM guilds g WHERE g.name_key LIKE ? OR g.tag_key LIKE ?
                      ORDER BY n DESC, g.created_at ASC LIMIT ?`).all('%' + kw + '%', '%' + kw + '%', lim);
    } else {
      rows = this._q(`SELECT g.*, (SELECT COUNT(*) FROM guild_members m WHERE m.guild_id = g.id) AS n
                      FROM guilds g ORDER BY n DESC, g.created_at ASC LIMIT ?`).all(lim);
    }
    return rows.map((r) => this._guildPublic(r));
  }

  // 【推荐】：不传关键词时的"值得加入"清单 —— 人多的优先，跳过满员的。
  guildRecommended(limit) {
    const lim = Math.max(1, Math.min(50, limit || 10));
    return this._q(`SELECT g.*, (SELECT COUNT(*) FROM guild_members m WHERE m.guild_id = g.id) AS n
                    FROM guilds g WHERE (SELECT COUNT(*) FROM guild_members m2 WHERE m2.guild_id = g.id) < ?
                    ORDER BY n DESC, g.created_at ASC LIMIT ?`).all(GUILD_MAX, lim).map((r) => this._guildPublic(r));
  }

  _guildPublic(r) {
    const lead = this._q('SELECT name FROM accounts WHERE id = ?').get(Number(r.leader_id));
    return {
      id: Number(r.id), name: r.name, tag: r.tag, motd: r.motd || '',
      count: Number(r.n) || 0, max: GUILD_MAX,
      leader: lead ? lead.name : '',
      created: Number(r.created_at) || 0,
    };
  }

  // 提交入会申请（同一个人对同一个公会只留一条；换公会自动顶掉旧的）。
  guildRequest(guildId, accountId) {
    const g = this.guildRow(guildId);
    if (!g) return { ok: false, error: 'no_guild' };
    if (this.guildOf(accountId)) return { ok: false, error: 'already_in_guild' };
    if (g.count >= GUILD_MAX) return { ok: false, error: 'guild_full' };
    this._q('DELETE FROM guild_requests WHERE account_id = ?').run(accountId);
    this._q('INSERT INTO guild_requests(guild_id, account_id, created_at) VALUES(?,?,?)')
      .run(guildId, accountId, nowSec());
    return { ok: true, guild: this._guildPublic({ ...g, n: g.count }) };
  }

  guildCancelRequest(accountId) {
    this._q('DELETE FROM guild_requests WHERE account_id = ?').run(accountId);
    return { ok: true };
  }

  // 我对哪个公会提过申请（摘要里要显示"已申请"，避免重复点）。
  guildRequestOf(accountId) {
    const r = this._q('SELECT guild_id FROM guild_requests WHERE account_id = ?').get(accountId);
    return r ? Number(r.guild_id) : 0;
  }

  // 本公会的申请列表（会长面板用）。
  guildRequests(guildId) {
    return this._q(`SELECT r.account_id AS id, r.created_at AS at, a.name, a.level
                    FROM guild_requests r JOIN accounts a ON a.id = r.account_id
                    WHERE r.guild_id = ? ORDER BY r.created_at ASC`).all(guildId)
      .map((r) => ({ id: Number(r.id), name: r.name, level: Number(r.level) || 1, at: Number(r.at) || 0 }));
  }

  guildClearRequest(guildId, accountId) {
    this._q('DELETE FROM guild_requests WHERE guild_id = ? AND account_id = ?').run(guildId, accountId);
    return { ok: true };
  }

  // 按显示名找账户（邀请时输入的是玩家名 -> 先找账户）。
  // 【默认不含游客】：公会邀请要求对方是正式号（游客名是系统发的 "Guest #1234"，
  // 不能建会也不能入会，防止拿系统名仿冒）。小队邀请必须带 guests:true ——
  // 在线玩家绝大多数是游客，排除掉的话 /squad-invite 永远"找不到该玩家"。
  accountByName(name, opt) {
    const nv = String(name || '').trim();
    if (!nv) return null;
    const any = !!(opt && opt.guests);
    const r = any
      ? this._q('SELECT * FROM accounts WHERE name = ? ORDER BY id ASC LIMIT 1').get(nv)
      : this._q('SELECT * FROM accounts WHERE name = ? AND kind <> ? ORDER BY id ASC LIMIT 1').get(nv, 'guest');
    return r ? AccountStore.row(r) : null;
  }

  // 把某枚 key 接到某个账户上（登录 / 绑定时用）：原游客号没别的 key 就顺手回收。
  // 绑定与游客回收放在同一事务；被回收账户的第三方/公会/申请引用也走统一清理。
  attachKeyToAccount(key, accountId, ua) {
    let deletedId = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.get(accountId)) {
        this.db.exec('ROLLBACK');
        return { ok: false, error: 'not_found', deletedId: 0 };
      }
      const prev = this.accountByKey(key);
      this.bindKey(key, accountId, ua);
      this.touch(accountId, true);
      if (prev && prev.id !== accountId && prev.kind === 'guest' && this.keyCount(prev.id) === 0) {
        this._q('DELETE FROM oauth_links WHERE account_id = ?').run(prev.id);
        this._removeGuildReferences(prev.id);
        this._q('DELETE FROM accounts WHERE id = ?').run(prev.id);
        deletedId = prev.id;
      }
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
      throw e;
    }
    return { ok: true, deletedId };
  }

  // ---- 退登：删掉这枚 key 的绑定（其它设备不受影响）----
  logout(key) {
    let result = { ok: true, deletedId: 0 };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const accId = this.unbindKey(key);
      if (accId) {
        const acc = this.get(accId);
        result.account = acc;
        // 游客没有第三方登录方式，最后一枚 key 退出后账户不可恢复，按统一生命周期清引用。
        if (acc && acc.kind === 'guest' && this.keyCount(acc.id) === 0) {
          this._q('DELETE FROM oauth_links WHERE account_id = ?').run(acc.id);
          this._removeGuildReferences(acc.id);
          this._q('DELETE FROM accounts WHERE id = ?').run(acc.id);
          result.deletedId = acc.id;
        }
      }
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
      throw e;
    }
    return result;
  }

  // ---- 改名（官方口径：随时能改，不唯一） ----
  // 名字的【唯一】设定时机（官方口径）：
  //   · 游客改名一律拒绝（name_guest_locked）—— 游客名是系统发的 Guest #1234；
  //   · 绑定微软账号之后可以取一次正式名字，取完立刻锁死（官方文案：permanent）；
  //   · 锁上之后玩家自己再也改不了，只有管理端 /api/admin/update 能纠正。
  rename(id, name) {
    const acc = this.get(id);
    if (!acc) return { ok: false, error: 'not_found' };
    if (acc.nameLocked) return { ok: false, error: 'name_locked' };
    if (!this.isBound(id)) return { ok: false, error: 'name_guest_locked' };
    const nv = validateName(name);
    if (!nv.ok) return { ok: false, error: nv.error };
    // 名字只是展示（官方口径）：不唯一、也不当查询键 —— name_key 永远是合成键 a#<id>。
    // 写名字的同时上锁：这一次取名就是永久名。
    this._q('UPDATE accounts SET name = ?, name_locked = 1 WHERE id = ?').run(nv.name, id);
    return { ok: true, account: this.get(id) };
  }

  // 这个账户有没有绑定过第三方账号（目前只有 microsoft）。
  // 名字、管理员这些都按它判断，不读 kind（kind 只是文案用的粗分类）。
  isBound(id) {
    return !!this._q('SELECT 1 AS x FROM oauth_links WHERE account_id = ? LIMIT 1').get(id);
  }

  // 登出其它设备时用：见 killOtherKeys。
  // 删掉这个账户上【除 keepKey 之外】的全部 key（= 登出所有其它设备）。
  // 返回被删掉的条数与它们的 key_hash，调用方据此把那些连接踢下线。
  killOtherKeys(accountId, keepKey) {
    const keep = keepKey ? sha256hex(keepKey) : '';
    const rows = this._q('SELECT key_hash FROM auth_keys WHERE account_id = ?').all(accountId);
    const drop = [];
    for (const r of rows) { const h = String(r.key_hash); if (h !== keep) drop.push(h); }
    for (const h of drop) this._q('DELETE FROM auth_keys WHERE key_hash = ?').run(h);
    return { ok: true, removed: drop.length, hashes: drop };
  }

  // 把一段写操作合并成一个事务（一次 fsync）。synchronous=FULL 下每次提交实测 2ms，
  // 一批脏会话逐个提交就是 N×2ms 的主线程停顿。
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
      throw e;
    }
  }

  // ---- 状态 ----
  // rev = 这一行的写入版本号。会话里存着"我上次读/写时的 rev"，写库时带上它做条件更新：
  //   · 库里的 rev 还是我记的那个 -> 正常写入，rev+1；
  //   · 库里的 rev 已经变了 -> 说明有人（管理端 / 另一个进程 / 手工 SQL）改过这一行，
  //     调用方必须【以库为准】重灌会话，而不是拿内存里的旧值覆盖回去。
  loadState(id) {
    const r = this._q('SELECT data, level, xp, rev FROM accounts WHERE id = ?').get(id);
    if (!r) return null;
    let data = {};
    try { data = JSON.parse(r.data || '{}') || {}; } catch (e) { data = {}; }
    return {
      state: sanitizeState(data),
      level: Number(r.level) || 1,
      xp: Number(r.xp) || 0,
      rev: Number(r.rev) || 0,
    };
  }

  // 教程进度（给 /api/auth 摘要与 join 选初始地图用）：
  // 有记录按记录；没有记录时新账户（空存档）从 start 开始，老账户视为已完成。
  tutorialOf(id) {
    const st = this.loadState(id);
    if (!st) return { step: 'start', done: false };
    const raw = st.state && st.state.tutorial;
    if (raw) return sanitizeTutorial(raw) || { step: 'start', done: false };
    if (isFreshAccountState(st.state, st.level, st.xp)) return { step: 'start', done: false };
    return { step: 'done', done: true };
  }

  // expectRev 省略 = 无条件写（管理端改库、初始化等"我就是权威"的场合）。
  // 返回 { ok:true, rev } 或 { ok:false, conflict:true }。
  saveState(id, state, level, xp, expectRev) {
    const s = sanitizeState(state);
    const lv = Math.max(1, Math.floor(Number(level) || 1));
    const xpN = Math.max(0, Math.floor(Number(xp) || 0));
    const t = nowSec();
    const rev = Number(expectRev);
    if (Number.isFinite(rev) && rev >= 0) {
      const r = this._q(`UPDATE accounts SET data = ?, level = ?, xp = ?, last_seen = ?, rev = rev + 1
                         WHERE id = ? AND rev = ?`)
        .run(JSON.stringify(s), lv, xpN, t, id, rev);
      if (Number(r.changes) === 0) return { ok: false, conflict: true };
      return { ok: true, rev: rev + 1 };
    }
    this._q('UPDATE accounts SET data = ?, level = ?, xp = ?, last_seen = ?, rev = rev + 1 WHERE id = ?')
      .run(JSON.stringify(s), lv, xpN, t, id);
    // 【静默失败会变成"数据凭空消失"】：账户行不存在（已被回收 / 合并掉 / 手工删过）时，
    // 上面的 UPDATE 影响 0 行，以前照样回 ok —— 调用方以为写成功了，下次读库还是旧值。
    const cur = this._q('SELECT rev FROM accounts WHERE id = ?').get(id);
    if (!cur) return { ok: false, error: 'no_row' };
    return { ok: true, rev: Number(cur.rev) || 0 };
  }

  // ---- 管理员 ----
  list({ q, limit, offset }) {
    const lim = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
    const off = Math.max(0, parseInt(offset, 10) || 0);
    // 【搜索按显示名，不是 name_key】：name_key 是防仿冒的合成键 a#<id>
    //（见 update() 的注释），跟玩家看到的名字毫无关系 —— 以前这里只 LIKE name_key，
    // 等于"搜玩家名永远搜不到"，搜出来的东西全是因为 a#<id> 里恰好含那几个字符。
    // 现在按 name 搜（LOWER 保证大小写不敏感），也支持按 #1234 / 1234 搜账户号。
    const raw = q ? String(q).trim().replace(/^#/, '') : '';
    const like = raw ? '%' + raw.toLowerCase() + '%' : null;
    const where = like ? 'WHERE LOWER(name) LIKE ? OR CAST(id AS TEXT) LIKE ?' : '';
    const wargs = like ? [like, like] : [];
    const rows = this._q('SELECT * FROM accounts ' + where + ' ORDER BY id ASC LIMIT ? OFFSET ?')
      .all(...wargs, lim, off);
    const total = Number(this._q('SELECT COUNT(*) AS n FROM accounts ' + where).get(...wargs).n);
    return { total, rows: rows.map((r) => AccountStore.row(r)) };
  }

  // 分类计数。【q 可选】：给了就只统计搜索结果 —— 管理端那行"游客 N / 正式 M"
  // 必须跟着搜索变，否则搜完之后统计还显示全服总数，等于没有信息量。
  stats(q) {
    const raw = q ? String(q).trim().replace(/^#/, '') : '';
    const like = raw ? '%' + raw.toLowerCase() + '%' : null;
    const where = like
      ? 'WHERE (LOWER(name) LIKE ? OR CAST(id AS TEXT) LIKE ?) AND kind'
      : 'WHERE kind';
    const wargs = like ? [like, like] : [];
    const g = this._q('SELECT COUNT(*) AS n FROM accounts ' + where + "='guest'").get(...wargs);
    // 正式账户 = 绑定了第三方账号的（kind='bound'）；老库里的 'user' 也算（历史密码账户）
    const u = this._q('SELECT COUNT(*) AS n FROM accounts ' + where + " IN ('bound','user')").get(...wargs);
    const k = this._q('SELECT COUNT(*) AS n FROM auth_keys').get();
    return { guests: Number(g.n), users: Number(u.n), keys: Number(k.n) };
  }

  // ---- 封禁 ----
  // 只负责落库，不判定"是否已封禁"——那条业务规则在 AccountApi 里（要返回错误码给管理员）。
  // 参数：
  //   until = 解禁时刻（unix 秒）；perm = true 表示永久（until 会被忽略并清零）
  // by = 操作人名字（审计）。以前只记 ban_at，事后没人知道这刀是谁下的。
  setBan(id, { until, perm, by }) {
    const acc = this.get(id);
    if (!acc) return { ok: false, error: 'not_found' };
    const p = perm ? 1 : 0;
    const u = p ? 0 : Math.max(0, Math.floor(Number(until) || 0));
    if (!p && u <= nowSec()) return { ok: false, error: 'bad_until' };
    this._q('UPDATE accounts SET ban_until = ?, ban_perm = ?, ban_at = ?, ban_by = ? WHERE id = ?')
      .run(u, p, nowSec(), String(by || '').slice(0, 32), id);
    return { ok: true, account: this.get(id) };
  }

  // 解禁：清掉三个字段。到期自动解禁不需要调它（row() 里按时间判）。
  clearBan(id) {
    const acc = this.get(id);
    if (!acc) return { ok: false, error: 'not_found' };
    this._q('UPDATE accounts SET ban_until = 0, ban_perm = 0, ban_at = 0, ban_by = ? WHERE id = ?')
      .run('', id);
    return { ok: true, account: this.get(id) };
  }

  remove(id) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.get(id)) {
        this.db.exec('ROLLBACK');
        return { ok: false, error: 'not_found' };
      }
      // 【删号要把这个人的全部引用一起删掉】只删 accounts + auth_keys 会留下指向
      // "已经不存在的账户"的幽灵行：guild_members / guild_requests / oauth_links / auth_keys。
      // 公会关系的清理（会长顺位、空会解散、清孤儿申请）全在 _removeGuildReferences 里做，
      // 它不自己开事务（这里已经在 BEGIN IMMEDIATE 里），所以不能在事务中调 removeGuildMember。
      this._q('DELETE FROM auth_keys WHERE account_id = ?').run(id);
      this._q('DELETE FROM oauth_links WHERE account_id = ?').run(id);
      this._removeGuildReferences(id);
      this._q('DELETE FROM accounts WHERE id = ?').run(id);
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
      throw e;
    }
    return { ok: true };
  }

  update(id, patch) {
    const acc = this.get(id);
    if (!acc) return { ok: false, error: 'not_found' };
    const p = patch || {};
    const sets = [], vals = [];
    if (p.level != null) {
      const v = Math.floor(Number(p.level));
      if (!Number.isFinite(v) || v < 1 || v > 300) return { ok: false, error: 'bad_level' };
      sets.push('level = ?'); vals.push(v);
    }
    if (p.xp != null) {
      const v = Math.floor(Number(p.xp));
      if (!Number.isFinite(v) || v < 0 || v > 1e12) return { ok: false, error: 'bad_xp' };
      sets.push('xp = ?'); vals.push(v);
    }
    if (p.name != null) {
      // 管理端改名：这是【绑定后名字定死】的唯一出口（玩家自己改名会被 rename 挡住）。
      // 只改展示名 —— name_key 永远保持合成键 a#<id>，名字不参与任何查询。
      const nv = validateName(p.name);
      if (!nv.ok) return { ok: false, error: nv.error };
      sets.push('name = ?'); vals.push(nv.name);
    }
    if (p.nameLocked != null) {
      // 管理端可以解锁名字（改错了给玩家一次机会），也可以重新锁上
      sets.push('name_locked = ?'); vals.push(p.nameLocked ? 1 : 0);
    }
    if (p.isAdmin != null) {
      sets.push('is_admin = ?'); vals.push(p.isAdmin ? 1 : 0);
    }
    if (p.guild != null) {
      sets.push('guild = ?'); vals.push(String(p.guild).slice(0, 32));
    }
    if (!sets.length) return { ok: true, account: acc };
    vals.push(acc.id);
    this._q('UPDATE accounts SET ' + sets.join(', ') + ' WHERE id = ?').run(...vals);
    return { ok: true, account: this.get(acc.id) };
  }

  // 备份：VACUUM INTO 生成一份一致快照（不需要停服，也不会拷到写了一半的页）
  backup(dir, keep) {
    fs.mkdirSync(dir, { recursive: true });
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-'
      + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
    const file = path.join(dir, 'online-' + stamp + '.db');
    this.db.exec("VACUUM INTO '" + file.replace(/'/g, "''") + "'");
    // 只保留最近 keep 份
    const list = fs.readdirSync(dir).filter((f) => /^online-\d{8}-\d{6}\.db$/.test(f)).sort();
    const drop = list.length - Math.max(1, keep || 14);
    for (let i = 0; i < drop; i++) {
      try { fs.unlinkSync(path.join(dir, list[i])); } catch (e) { /* ignore */ }
    }
    return { file, size: fs.statSync(file).size };
  }
}

module.exports = {
  AccountStore,
  nameSkeleton,
  validateName,
  chooseDbPath,
  resolveDbPath,
  hashPassword,
  verifyPassword,
  validateName,
  validatePassword,
  sanitizeState,
  guestName,
  sha256hex,
  GUEST_MIN, GUEST_MAX, USER_MIN,
};
