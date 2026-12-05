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
//   · 所有写操作都在事务里；id=1 的内置管理员不可删除、不可降权。
//
// 号段
//   id 1        : 内置管理员（初始化时创建，密码只在首次生成时打印一次）
//   id 2..9999  : 临时游客。在空号里【随机】挑一个（不按顺序发号，避免账号量可枚举）；
//                 号段满了才覆盖【最久没上线】的那个，连同它的全部 key 一起删，
//                 旧页面凭旧 key 就登不上新账户（key 行已不存在）。
//   id >= 10000 : 正式账户。注册时把游客状态整体搬到新号，游客号回收。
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
const ADMIN_ID = 1;
// 库结构版本：加列/加表时 +1，_migrate() 负责把老库补到当前版本（只加不改，不动数据）。
const SCHEMA_VERSION = 4;

// 状态容量上限：与 Player 的容量一致（调试模式槽位 10），留一点余量
const STATE_LIMITS = { slots: 10, subSlots: 10, invBar: 16, backpack: 48, inventory: 4096 };

const RARITY_RE = /^[a-z]+$/;
const CARD_KEY_RE = /^[A-Za-z0-9_]+$/;

// ---------------- 工具 ----------------
function nowSec() { return Math.floor(Date.now() / 1000); }

function sha256hex(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }

// 把文本放进系统剪贴板：首次建库时把管理员密码直接交给运维，省得手抄出错。
// 纯尽力而为 —— 无桌面会话 / 缺 xclip 时返回 false，绝不影响启动。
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
function sanitizeCard(c) {
  if (!c || typeof c !== 'object') return null;
  const key = typeof c.key === 'string' ? c.key : (c.type && typeof c.type.key === 'string' ? c.type.key : '');
  const rarity = typeof c.rarity === 'string' ? c.rarity : '';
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
  const pc = sanitizeCard(s.pendingCraft);
  const pr = sanitizeCard(s.pendingResult);
  return {
    inventory: inv,
    slots: sanitizeCardArray(s.slots, STATE_LIMITS.slots),
    subSlots: sanitizeCardArray(s.subSlots, STATE_LIMITS.subSlots),
    invBar: sanitizeCardArray(s.invBar, STATE_LIMITS.invBar),
    backpack: sanitizeCardArray(s.backpack, STATE_LIMITS.backpack),
    pendingCraft: pc ? { key: pc.key + '|' + pc.rarity, n: Math.max(1, Math.min(1e6, Math.floor(Number(s.pendingCraft.n) || 1))) } : null,
    pendingResult: pr ? { key: pr.key + '|' + pr.rarity, count: Math.max(1, Math.min(1e6, Math.floor(Number(s.pendingResult.count) || 1))) } : null,
  };
}

function guestName(id) { return 'Guest #' + String(id).padStart(4, '0'); }

// 名字规则：2~16 个字符，不含控制字符 / '|' / ','，不以 '#' 开头，
// 不能伪装成游客名或内置管理员名（否则聊天里无法分辨谁是谁）。
function validateName(name) {
  const s = String(name == null ? '' : name).trim().replace(/\s+/g, ' ');
  if (s.length < 2 || s.length > 16) return { ok: false, error: 'name_len' };
  if (/[\u0000-\u001f|,]/.test(s)) return { ok: false, error: 'name_chars' };
  if (s[0] === '#') return { ok: false, error: 'name_chars' };
  if (/^guest\s*#/i.test(s)) return { ok: false, error: 'name_reserved' };
  if (/^admin$/i.test(s)) return { ok: false, error: 'name_reserved' };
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
    this._seedAdmin(opts);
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
    `);
    this._migrate();
  }

  // 迁移：只加列、不动数据。老库缺哪列补哪列，一次到位，不需要人工干预。
  // 判定一律走 PRAGMA 读到的真实列名，所以重复执行安全（不会因为版本号没更新而漏迁移）。
  _migrate() {
    let cols = [];
    try { cols = this._q('PRAGMA table_info(accounts)').all().map((c) => String(c.name)); }
    catch (e) { cols = []; }
    if (cols.length) {
      const add = (name, ddl, note) => {
        if (cols.indexOf(name) >= 0) return;
        this.db.exec('ALTER TABLE accounts ADD COLUMN ' + ddl);
        console.log('[db] 迁移：accounts 表补上 ' + name + ' 列（' + note + '）');
      };
      add('rev', 'rev INTEGER NOT NULL DEFAULT 0', '写库乐观锁');
      // 封禁：ban_until = 【解禁时刻】（unix 秒，0 = 无封禁），ban_perm=1 表示永久。
      // 两者分开存，"永久"就不必依赖一个魔法时间戳（2100 年也会到期）。
      add('ban_until', 'ban_until INTEGER NOT NULL DEFAULT 0', '解禁时刻');
      add('ban_perm', 'ban_perm INTEGER NOT NULL DEFAULT 0', '永久封禁标记');
      add('ban_at', 'ban_at INTEGER NOT NULL DEFAULT 0', '封禁时刻（审计）');
      // 最近一次访问的 IP：管理端要能"就地封禁这个 IP"，否则无从知道该封哪个。
      add('last_ip', "last_ip TEXT NOT NULL DEFAULT ''", '最近访问 IP');
    }
    this._setMeta('schema_version', String(SCHEMA_VERSION));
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

  // 打印管理员密码（只打印这一次），并尽量复制到剪贴板。
  // 复制到剪贴板是为了让人能直接粘进登录框：随机串手抄 16 位极易出错。
  _printAdminPass(pass, title) {
    console.log('');
    console.log('  ╔═══════════════════════════════════════════════════════════╗');
    console.log('  ║  ' + title);
    console.log('  ╚═══════════════════════════════════════════════════════════╝');
    console.log('    玩家名 : Admin');
    console.log('    密码   : ' + pass);
    console.log('    ' + (copyToClipboard(pass) ? '✓ 密码已复制到剪贴板' : '（剪贴板不可用，请手动抄下）'));
    console.log('    ↑ 这串密码只显示这一次，请立刻保存。忘了可以用：');
    console.log('      node server.js --reset-admin-pass            （随机生成一串新的）');
    console.log('      node server.js --reset-admin-pass \'新密码\'   （指定新密码，至少 8 位）');
    console.log('');
  }

  // 内置管理员 id=1：只在库里没有这一行时创建。
  // 已存在时按参数改密码：--admin-pass / --reset-admin-pass <新密码> 用给定的串；
  // --reset-admin-pass 不带值 = 随机生成一串（忘了密码又没有安全终端的救急路径）。
  _seedAdmin(opts) {
    const o = opts || {};
    const exists = this._q('SELECT id FROM accounts WHERE id = ?').get(ADMIN_ID);
    if (exists) {
      if (o.adminPass) {
        const v = validatePassword(o.adminPass);
        if (!v.ok) {
          console.log('[db] 管理员密码未修改：长度必须是 8~128 位。');
          return;
        }
        this._q('UPDATE accounts SET pass_hash = ? WHERE id = ?').run(hashPassword(v.pass), ADMIN_ID);
        this._printAdminPass(v.pass, '已按参数重置内置管理员密码');
        return;
      }
      if (o.resetAdmin) {
        const pass = crypto.randomBytes(12).toString('base64url');
        this._q('UPDATE accounts SET pass_hash = ? WHERE id = ?').run(hashPassword(pass), ADMIN_ID);
        this._printAdminPass(pass, '已重置内置管理员密码（随机生成）');
      }
      return;
    }
    const pass = o.adminPass || crypto.randomBytes(12).toString('base64url');
    const t = nowSec();
    this._q(`INSERT INTO accounts(id,name,name_key,kind,pass_salt,pass_hash,is_admin,level,xp,created_at,last_seen,data)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(ADMIN_ID, 'Admin', 'admin', 'user', null, hashPassword(pass), 1, 1, 0, t, t, '{}');
    this._printAdminPass(pass, '已创建内置管理员账户（id=1，不可删除）');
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
      lastIp: r.last_ip || '',
      // 封禁是否【此刻】生效：永久，或解禁时刻还没到。
      // 到期后不必写库，读的时候自然变成 false —— "到期自动解禁"靠这一条实现。
      banned: banPerm || (banUntil > nowSec()),
    };
  }

  get(id) { return AccountStore.row(this._q('SELECT * FROM accounts WHERE id = ?').get(id)); }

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
  // 号段 2..9999：在【空号】里随机挑一个（不按顺序发放 —— 顺序发放等于把在线人数
  // 和账号总量暴露成一个可枚举的连号）。号段真的占满才覆盖最久没上线的游客（连同它的 key）。
  createGuest() {
    this._evicted = 0;
    const used = new Set(this._q('SELECT id FROM accounts WHERE id BETWEEN ? AND ?').all(GUEST_MIN, GUEST_MAX)
      .map((r) => Number(r.id)));
    const free = [];
    for (let i = GUEST_MIN; i <= GUEST_MAX; i++) if (!used.has(i)) free.push(i);
    const id = free.length ? free[crypto.randomInt(free.length)] : this._evictOldestGuest();
    const t = nowSec();
    this._q(`INSERT INTO accounts(id,name,name_key,kind,pass_salt,pass_hash,is_admin,level,xp,created_at,last_seen,data)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, guestName(id), guestName(id).toLowerCase(), 'guest', null, null, 0, 1, 0, t, t, '{}');
    return this.get(id);
  }

  // 号段满时被覆盖掉的游客 id（没有则为 0）。调用方要把它名下的在线会话踢掉 ——
  // 账户已经不存在了，继续跑只会往一个不存在的 id 写存档（UPDATE 影响 0 行，静默丢数据）。
  takeEvictedId() { const v = this._evicted || 0; this._evicted = 0; return v; }

  _evictOldestGuest() {
    const r = this._q(`SELECT id FROM accounts WHERE kind = 'guest' ORDER BY last_seen ASC LIMIT 1`).get();
    if (!r) throw new Error('[db] 游客号段已满且没有可覆盖的游客（不该发生）');
    const id = Number(r.id);
    // 删账户 + 它的全部 key：旧页面拿旧 key 就查不到任何账户了
    this._q('DELETE FROM auth_keys WHERE account_id = ?').run(id);
    this._q('DELETE FROM accounts WHERE id = ?').run(id);
    console.log('[db] 游客号段已满，覆盖最久未上线的游客 #' + id);
    this._evicted = id;
    return id;
  }

  touch(id) { this._q('UPDATE accounts SET last_seen = ? WHERE id = ?').run(nowSec(), id); }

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

  // ---- 注册（游客 -> 正式）----
  // 把游客的等级/经验/状态整体搬到新的正式号，然后回收游客号与它的 key。
  register(guestId, name, password, key, ua) {
    const g = this.get(guestId);
    if (!g) return { ok: false, error: 'no_account' };
    if (g.kind !== 'guest') return { ok: false, error: 'already_user' };
    if (!key) return { ok: false, error: 'no_key' };
    const nv = validateName(name);
    if (!nv.ok) return { ok: false, error: nv.error };
    const pv = validatePassword(password);
    if (!pv.ok) return { ok: false, error: pv.error };
    if (this.getByName(nv.name)) return { ok: false, error: 'name_taken' };

    const maxRow = this._q('SELECT MAX(id) AS m FROM accounts WHERE id >= ?').get(USER_MIN);
    const id = Math.max(USER_MIN, (Number(maxRow && maxRow.m) || (USER_MIN - 1)) + 1);
    const t = nowSec();
    const st = this._q('SELECT data, xp, level, guild FROM accounts WHERE id = ?').get(guestId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this._q(`INSERT INTO accounts(id,name,name_key,kind,pass_salt,pass_hash,is_admin,level,xp,guild,created_at,last_seen,data)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, nv.name, nv.name.toLowerCase(), 'user', null, hashPassword(pv.pass), 0,
          Number(st.level) || 1, Number(st.xp) || 0, st.guild || '', t, t, st.data || '{}');
      // 游客号回收：key 行随账户一起删，再把当前 key 绑到新号
      this._q('DELETE FROM auth_keys WHERE account_id = ?').run(guestId);
      this._q('DELETE FROM accounts WHERE id = ?').run(guestId);
      this._q(`INSERT INTO auth_keys(key_hash, account_id, created_at, last_seen, ua) VALUES(?,?,?,?,?)`)
        .run(sha256hex(key), id, t, t, String(ua || '').slice(0, 200));
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
      throw e;
    }
    // deletedId：原游客号已被回收，它的在线会话必须被踢掉（否则会往不存在的 id 写存档）
    return { ok: true, account: this.get(id), deletedId: guestId };
  }

  // ---- 登录（异地）----
  login(name, password, key, ua) {
    const acc = this.getByName(name);
    // 统一错误文案 + 恒定耗时：不暴露"这个名字不存在"
    if (!acc) { verifyPassword(password, hashPassword('dummy')); return { ok: false, error: 'bad_login' }; }
    const row = this._q('SELECT pass_hash FROM accounts WHERE id = ?').get(acc.id);
    if (!row || !row.pass_hash || !verifyPassword(password, row.pass_hash)) return { ok: false, error: 'bad_login' };
    // 这枚 key 原来若绑着游客号，且该游客号没有别的 key 了，顺手回收（避免垃圾账号占号段）
    const prev = this.accountByKey(key);
    let deletedId = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.bindKey(key, acc.id, ua);
      if (prev && prev.id !== acc.id && prev.kind === 'guest' && this.keyCount(prev.id) === 0) {
        this._q('DELETE FROM accounts WHERE id = ?').run(prev.id);
        deletedId = prev.id;
      }
      this.touch(acc.id);
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
      throw e;
    }
    return { ok: true, account: this.get(acc.id), deletedId };
  }

  // ---- 退登：删掉这枚 key 的绑定（其它设备不受影响）----
  logout(key) {
    const accId = this.unbindKey(key);
    if (!accId) return { ok: true, deletedId: 0 };
    const acc = this.get(accId);
    let deletedId = 0;
    // 游客没有密码，key 全没了就永远登不回来 -> 直接回收，别占号段
    if (acc && acc.kind === 'guest' && this.keyCount(acc.id) === 0) {
      this._q('DELETE FROM accounts WHERE id = ?').run(acc.id);
      deletedId = acc.id;
    }
    return { ok: true, account: acc, deletedId };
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
    const cur = this._q('SELECT rev FROM accounts WHERE id = ?').get(id);
    return { ok: true, rev: cur ? (Number(cur.rev) || 0) : 0 };
  }

  // ---- 管理员 ----
  list({ q, limit, offset }) {
    const lim = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
    const off = Math.max(0, parseInt(offset, 10) || 0);
    const like = q ? '%' + String(q).toLowerCase() + '%' : null;
    const rows = like
      ? this._q(`SELECT * FROM accounts WHERE name_key LIKE ? ORDER BY id ASC LIMIT ? OFFSET ?`).all(like, lim, off)
      : this._q(`SELECT * FROM accounts ORDER BY id ASC LIMIT ? OFFSET ?`).all(lim, off);
    const total = like
      ? Number(this._q('SELECT COUNT(*) AS n FROM accounts WHERE name_key LIKE ?').get(like).n)
      : Number(this._q('SELECT COUNT(*) AS n FROM accounts').get().n);
    return { total, rows: rows.map((r) => AccountStore.row(r)) };
  }

  stats() {
    const g = this._q("SELECT COUNT(*) AS n FROM accounts WHERE kind='guest'").get();
    const u = this._q("SELECT COUNT(*) AS n FROM accounts WHERE kind='user'").get();
    const k = this._q('SELECT COUNT(*) AS n FROM auth_keys').get();
    return { guests: Number(g.n), users: Number(u.n), keys: Number(k.n) };
  }

  // ---- 封禁 ----
  // 只负责落库，不判定"是否已封禁"——那条业务规则在 AccountApi 里（要返回错误码给管理员）。
  // 参数：
  //   until = 解禁时刻（unix 秒）；perm = true 表示永久（until 会被忽略并清零）
  setBan(id, { until, perm }) {
    const acc = this.get(id);
    if (!acc) return { ok: false, error: 'not_found' };
    if (Number(id) === ADMIN_ID) return { ok: false, error: 'protected' };
    const p = perm ? 1 : 0;
    const u = p ? 0 : Math.max(0, Math.floor(Number(until) || 0));
    if (!p && u <= nowSec()) return { ok: false, error: 'bad_until' };
    this._q('UPDATE accounts SET ban_until = ?, ban_perm = ?, ban_at = ? WHERE id = ?')
      .run(u, p, nowSec(), id);
    return { ok: true, account: this.get(id) };
  }

  // 解禁：清掉三个字段。到期自动解禁不需要调它（row() 里按时间判）。
  clearBan(id) {
    const acc = this.get(id);
    if (!acc) return { ok: false, error: 'not_found' };
    this._q('UPDATE accounts SET ban_until = 0, ban_perm = 0, ban_at = 0 WHERE id = ?').run(id);
    return { ok: true, account: this.get(id) };
  }

  remove(id) {
    if (Number(id) === ADMIN_ID) return { ok: false, error: 'protected' };
    const acc = this.get(id);
    if (!acc) return { ok: false, error: 'not_found' };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this._q('DELETE FROM auth_keys WHERE account_id = ?').run(id);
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
      const nv = validateName(p.name);
      if (!nv.ok) return { ok: false, error: nv.error };
      const other = this.getByName(nv.name);
      if (other && other.id !== acc.id) return { ok: false, error: 'name_taken' };
      sets.push('name = ?', 'name_key = ?'); vals.push(nv.name, nv.name.toLowerCase());
    }
    if (p.isAdmin != null) {
      if (acc.id === ADMIN_ID && !p.isAdmin) return { ok: false, error: 'protected' };
      sets.push('is_admin = ?'); vals.push(p.isAdmin ? 1 : 0);
    }
    if (p.guild != null) {
      sets.push('guild = ?'); vals.push(String(p.guild).slice(0, 32));
    }
    if (p.password != null) {
      const pv = validatePassword(p.password);
      if (!pv.ok) return { ok: false, error: pv.error };
      sets.push('pass_hash = ?'); vals.push(hashPassword(pv.pass));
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
  chooseDbPath,
  resolveDbPath,
  hashPassword,
  verifyPassword,
  validateName,
  validatePassword,
  sanitizeState,
  guestName,
  sha256hex,
  GUEST_MIN, GUEST_MAX, USER_MIN, ADMIN_ID,
};
