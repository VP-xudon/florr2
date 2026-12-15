// scripts/migrate_uids.js — 账户对外编号（uid）迁移
//
// 用户口径：
//   · VP_xudon 固定 uid = 0；
//   · 管理员优先靠前，顺次递增（从 1 开始，0 留给 VP_xudon）；
//   · 其余正式账户接着顺次递增；
//   · 游客改成 g 开头（g1, g2, …），排在后方。
//
// 【只改展示编号，不动主键 id】：auth_keys / oauth_links 的外键都指向 id，
// 重排主键会让所有外键失效（SQLite 没有 ON UPDATE CASCADE）。
// uid 是独立的展示列，重排它零风险，玩家看到的"#编号"就是它。
//
// 用法：
//   node scripts/migrate_uids.js                       # 预览（只读打开，绝不写库）
//   node scripts/migrate_uids.js --apply               # 真写（先自动备份）
//   node scripts/migrate_uids.js --apply --force       # 连已有非空 uid 也重排（默认不碰）
//   node scripts/migrate_uids.js --apply --db data/online.db
//
// 【为什么预览必须只读】：旧版这里是 new AccountStore(db).open() —— 那会顺带跑
// 建表 / 加列 / _assignUids() 一堆写操作，"预览"两个字根本不成立：它已经在改库了。
// 现在规划阶段用 readOnly 连接，一个字都不写；写入只在 --apply 的最后一个事务里发生。
//
// 【为什么默认不动已有非空 uid】：玩家记住的是自己的编号，全量重排会让所有人的"账号"变了。
// 所以默认只给【空编号】补号；要把所有人重排必须显式 --force。
//
// 幂等：重复跑结果一样（按"当前 uid 占用情况"重新编号，不会出现重复号）。
'use strict';

const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

function parseArgs(argv) {
  const out = { apply: false, db: null, dropAdmin: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--drop-admin') out.dropAdmin = true;
    else if (a === '--force') out.force = true;
    else if (a === '--db') out.db = argv[++i] || null;
  }
  return out;
}

function resolveDb(arg) {
  const root = path.resolve(__dirname, '..');
  if (arg) return path.resolve(arg);
  if (process.env.FLORR_DB) return path.resolve(process.env.FLORR_DB);
  if (process.env.FLORR_DATA_DIR) return path.resolve(process.env.FLORR_DATA_DIR, 'online.db');
  return path.join(root, 'data', 'online.db');
}

function tableCols(db, table) {
  try { return db.prepare('PRAGMA table_info(' + table + ')').all().map((c) => String(c.name)); }
  catch (e) { return []; }
}

function readAccounts(db) {
  const cols = tableCols(db, 'accounts');
  if (!cols.length) return null;
  const uidExpr = cols.indexOf('uid') >= 0 ? 'uid' : "'' AS uid";
  const adminExpr = cols.indexOf('is_admin') >= 0 ? 'is_admin' : '0 AS is_admin';
  return db.prepare('SELECT id, name, kind, ' + adminExpr + ', ' + uidExpr + ' FROM accounts ORDER BY id ASC').all();
}

// 排序优先级：VP_xudon(0) > 管理员 > 正式账户 > 游客；同类内按 id 升序（保持历史顺序）。
function rank(r) {
  if (String(r.name || '') === 'VP_xudon') return 0;
  if (Number(r.is_admin)) return 1;
  if (String(r.kind) === 'guest') return 3;
  return 2;
}

function planUids(rows, force) {
  const kept = new Set();
  if (!force) {
    for (const r of rows) {
      const u = String(r.uid || '');
      if (u && /^(\d+|g\d+)$/.test(u)) kept.add(u);
    }
  }
  const numUsed = new Set();
  const gUsed = new Set();
  for (const u of kept) {
    if (/^\d+$/.test(u)) numUsed.add(Number(u));
    else if (/^g\d+$/.test(u)) gUsed.add(Number(u.slice(1)));
  }
  const nextNum = () => { let n = 1; while (numUsed.has(n)) n++; numUsed.add(n); return String(n); };
  const nextG = () => { let n = 1; while (gUsed.has(n)) n++; gUsed.add(n); return 'g' + n; };

  const sorted = rows.slice().sort((a, b) => (rank(a) - rank(b)) || (Number(a.id) - Number(b.id)));
  const plan = [];
  for (const r of sorted) {
    const from = String(r.uid || '');
    let to;
    if (!force && from && kept.has(from)) to = from;                    // 默认：已有编号一律不动
    else if (String(r.name || '') === 'VP_xudon' && !numUsed.has(0)) { numUsed.add(0); to = '0'; }
    else if (String(r.kind) === 'guest') to = nextG();
    else to = nextNum();
    plan.push({ id: Number(r.id), name: r.name, kind: r.kind, isAdmin: !!r.is_admin, from, to });
  }
  return plan;
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const dbFile = resolveDb(args.db);
  if (!fs.existsSync(dbFile)) {
    console.error('[migrate] 数据库不存在：' + dbFile);
    process.exit(1);
  }
  console.log('[migrate] 数据库：' + dbFile);
  console.log('[migrate] 模式：' + (args.apply ? '写入（先自动备份）' : '预览（只读打开，不写库）'));

  // ---- 规划：只读连接，绝不触发任何迁移/写入 ----
  let rows;
  {
    const ro = new DatabaseSync(dbFile, { readOnly: true });
    rows = readAccounts(ro);
    ro.close();
  }
  if (!rows) { console.error('[migrate] 这个库里没有 accounts 表'); process.exit(1); }
  const plan = planUids(rows, args.force);
  const changed = plan.filter((p) => p.from !== p.to);
  console.log('\n共 ' + plan.length + ' 个账户，需要写编号 ' + changed.length + ' 个' +
    (args.force ? '（--force：全量重排）' : '（默认只补空编号，已有编号不动）') + '：\n');
  const show = changed.length ? changed : plan;
  for (const p of show.slice(0, 60)) {
    const tag = p.isAdmin ? '[管理员]' : (p.kind === 'guest' ? '[游客]' : '[账户]');
    console.log('  ' + tag + ' id=' + String(p.id).padEnd(6)
      + ' ' + String(p.name || '').padEnd(20)
      + ' ' + (p.from || '(空)').padEnd(8) + ' -> ' + p.to);
  }
  if (show.length > 60) console.log('  …（还有 ' + (show.length - 60) + ' 个）');

  if (!args.apply) {
    console.log('\n预览结束（本脚本没有改过库）。确认无误后加 --apply 写入。');
    return;
  }
  if (!changed.length) { console.log('\n不需要改任何编号。'); return; }

  // ---- 备份（先复制一份原样文件，再写）----
  try {
    const bk = dbFile + '.pre-uid-' + new Date().toISOString().replace(/[:.]/g, '-') + '.bak';
    fs.copyFileSync(dbFile, bk);
    console.log('\n[migrate] 已备份：' + bk);
  } catch (e) {
    console.error('[migrate] 备份失败，已中止（不加 --no-backup 不会冒险写库）：' + (e && e.message || e));
    process.exit(1);
  }

  // ---- 写入：一个事务，只改需要改的行，不再"先全部清空"----
  const db = new DatabaseSync(dbFile);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    if (tableCols(db, 'accounts').indexOf('uid') < 0) {
      db.exec("ALTER TABLE accounts ADD COLUMN uid TEXT NOT NULL DEFAULT ''");
      console.log('[migrate] accounts 表补上 uid 列');
    }
    const upd = db.prepare('UPDATE accounts SET uid = ? WHERE id = ?');
    // 两段式：先把"要换到别人占用中的号"的行改成临时值，避免唯一索引冲突；
    // 但 uid 没有唯一索引，这里只是保持确定性顺序。
    for (const p of changed) upd.run(p.to, p.id);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
    console.error('[migrate] 写入失败，已回滚：' + (e && e.message || e));
    try { db.close(); } catch (e3) { /* ignore */ }
    process.exit(1);
  }

  // ---- 可选：删掉内置的空壳 Admin ----
  if (args.dropAdmin) {
    const shell = db.prepare("SELECT id, name FROM accounts WHERE name = 'Admin' AND kind != 'guest'").all();
    for (const s of shell) {
      const keys = db.prepare('SELECT COUNT(*) AS n FROM auth_keys WHERE account_id = ?').get(s.id);
      if (Number(keys.n) > 0) {
        console.log('[migrate] 跳过 #' + s.id + ' Admin：它还有 ' + keys.n + ' 枚 key（真的有人在用）');
        continue;
      }
      try {
        db.exec('BEGIN IMMEDIATE');
        db.prepare('DELETE FROM oauth_links WHERE account_id = ?').run(s.id);
        db.prepare('DELETE FROM accounts WHERE id = ?').run(s.id);
        db.exec('COMMIT');
        console.log('[migrate] 已删除空壳 Admin 账户 id=' + s.id + '（没有任何 key，登不了）');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
        console.log('[migrate] 删除 Admin 失败：' + (e && e.message || e));
      }
    }
  }

  // ---- 校验 ----
  const after = db.prepare('SELECT id, uid FROM accounts').all();
  const seen = new Set();
  let bad = 0;
  for (const a of after) {
    const u = String(a.uid || '');
    if (!u) { console.error('[migrate] 有账户没分到编号：id=' + a.id); bad++; continue; }
    if (seen.has(u)) { console.error('[migrate] 编号重复：' + u); bad++; }
    seen.add(u);
  }
  const vp = after.find((a) => String(a.uid) === '0');
  console.log('[migrate] 完成：' + after.length + ' 个账户，编号唯一 ' + seen.size + ' 个，VP_xudon=0 '
    + (vp ? '已设置' : '（没有叫 VP_xudon 的账户）'));
  try { db.close(); } catch (e) { /* ignore */ }
  if (bad) { console.error('[migrate] 校验失败（' + bad + ' 处问题）'); process.exit(1); }
})();
