// scripts/migrate_uids.js — 账户对外编号（uid）迁移 / 修复
//
// 规则（与 server/db.js 的 _assignUids / _syncUidToKind 完全一致）：
//   · 游客（kind='guest'）  -> g + 数字（g1, g2, g3…）
//   · 正式账户（绑定过）    -> 纯数字（1, 2, 3…）
// 两段各自独立、各自顺延：新号 = 该段已用的最大号 + 1（不复用空号）。
// 已经有符合本段格式的编号一律不动 —— 玩家记住的是自己的编号，重排会让所有人"账号变了"。
//
// 它只修"格式和种类对不上"的行：
//   · 正式账户却拿着 g 编号（以前游客时拿的号，绑定后没换）-> 换成纯数字（顺延）
//   · 游客却拿着纯数字编号                                  -> 换成 g+数字（顺延）
//
// 【只改展示编号，不动主键 id】：auth_keys / oauth_links 的外键都指向 id，
// 重排主键会让所有外键失效（SQLite 没有 ON UPDATE CASCADE）。
// uid 是独立的展示列，重排它零风险，玩家看到的"#编号"就是它。
//
// 用法：
//   node scripts/migrate_uids.js                       # 预览（只读打开，绝不写库）
//   node scripts/migrate_uids.js --apply               # 真写（先复制一份备份）
//   node scripts/migrate_uids.js --apply --db data/online.db
//   node scripts/migrate_uids.js --compact --apply     # 另外把两段各自压紧成无空号
//                                                      #（正式 0..N / 游客 g1..gM，按现有编号先后排）
//
// 【为什么预览必须只读】：旧版这里是 new AccountStore(db).open() —— 那会顺带跑
// 建表 / 加列 / _assignUids() 一堆写操作，"预览"两个字根本不成立：它已经在改库了。
// 现在规划阶段用 readOnly 连接，一个字都不写；写入只在 --apply 的最后一个事务里发生。
//
// 幂等：重复跑结果一样（已经合规的行一律不动）。
'use strict';

const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

function parseArgs(argv) {
  const out = { apply: false, db: null, compact: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--compact') out.compact = true;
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
  return db.prepare('SELECT id, name, kind, ' + uidExpr + ' FROM accounts ORDER BY id ASC').all();
}

function isGuest(r) { return String(r.kind) === 'guest'; }
function looksG(u) { return /^g\d+$/.test(String(u || '')); }
function looksN(u) { return /^\d+$/.test(String(u || '')); }

// 需要改的才进 plan；新号从两段各自的最大号往后顺延。
function planUids(rows) {
  let maxNum = 0, maxG = 0;
  for (const r of rows) {
    const u = String(r.uid || '');
    if (looksN(u)) maxNum = Math.max(maxNum, Number(u));
    else if (looksG(u)) maxG = Math.max(maxG, Number(u.slice(1)));
  }
  let num = maxNum, g = maxG;
  const plan = [];
  for (const r of rows) {
    const from = String(r.uid || '');
    const guest = isGuest(r);
    if (guest ? looksG(from) : looksN(from)) continue;        // 已经合规
    const to = guest ? ('g' + (++g)) : String(++num);
    plan.push({ id: Number(r.id), name: r.name, kind: r.kind, from, to });
  }
  return { plan, maxNum, maxG };
}

// --compact：把两段各自压紧成无空号（先用"修正后的中间编号"排序，最后写的是当前库里的原值 -> 新值）。
// 排序规则：先按【当前编号】升序（保持既有的先后），同号再按 id 升序。
// 正式账户：VP_xudon 固定 0，其余 1..N；游客：g1..gM。
// mid = 套过 fixPlan 之后的编号（仅用于排序），orig = 库里现在的编号（用于判断要不要写）。
function planCompact(rows, mid) {
  const numOf = (u) => (looksN(u) ? Number(u) : Number.MAX_SAFE_INTEGER);
  const gOf = (u) => (looksG(u) ? Number(String(u).slice(1)) : Number.MAX_SAFE_INTEGER);
  const guests = rows.filter(isGuest)
    .slice().sort((a, b) => (gOf(mid.get(Number(a.id))) - gOf(mid.get(Number(b.id)))) || (Number(a.id) - Number(b.id)));
  const bound = rows.filter((r) => !isGuest(r))
    .slice().sort((a, b) => (numOf(mid.get(Number(a.id))) - numOf(mid.get(Number(b.id)))) || (Number(a.id) - Number(b.id)));
  const plan = [];
  let n = 1;
  for (const r of bound) {
    const from = String(r.uid || '');
    const to = (String(r.name || '') === 'VP_xudon') ? '0' : String(n++);
    if (from !== to) plan.push({ id: Number(r.id), name: r.name, kind: r.kind, from, to });
  }
  let g = 1;
  for (const r of guests) {
    const from = String(r.uid || '');
    const to = 'g' + (g++);
    if (from !== to) plan.push({ id: Number(r.id), name: r.name, kind: r.kind, from, to });
  }
  return plan;
}

(() => {
  const args = parseArgs(process.argv.slice(2));
  const dbFile = resolveDb(args.db);
  if (!fs.existsSync(dbFile)) {
    console.error('[migrate] 数据库不存在：' + dbFile);
    process.exit(1);
  }
  console.log('[migrate] 数据库：' + dbFile);
  console.log('[migrate] 模式：' + (args.apply ? '写入（先复制备份）' : '预览（只读打开，不写库）')
    + (args.compact ? ' + --compact（两段各自压紧成无空号）' : ''));

  // ---- 规划：只读连接，绝不触发任何迁移/写入 ----
  let rows;
  {
    const ro = new DatabaseSync(dbFile, { readOnly: true });
    rows = readAccounts(ro);
    ro.close();
  }
  if (!rows) { console.error('[migrate] 这个库里没有 accounts 表'); process.exit(1); }
  const { plan: fixPlan, maxNum, maxG } = planUids(rows);
  // --compact 要在"格式已经对得上"的基础上压紧：先算出修正后的中间编号（只用于排序），
  // 再按它排好、算出最终编号；写入时仍然按库里当前值 -> 最终值。
  let plan = fixPlan;
  if (args.compact) {
    const mid = new Map(rows.map((r) => [Number(r.id), String(r.uid || '')]));
    for (const p of fixPlan) mid.set(p.id, p.to);
    plan = planCompact(rows, mid);
  }
  console.log('\n共 ' + rows.length + ' 个账户（数字段最大 #' + maxNum + '，g 段最大 g' + maxG + '）');
  console.log((args.compact ? '压紧后需要改编号的：' : '编号格式与种类对不上、需要改的：') + plan.length + ' 个：\n');
  for (const p of plan.slice(0, 60)) {
    const tag = (p.kind === 'guest') ? '[游客]' : '[正式]';
    console.log('  ' + tag + ' id=' + String(p.id).padEnd(6)
      + ' ' + String(p.name || '').padEnd(20)
      + ' ' + (p.from || '(空)').padEnd(8) + ' -> ' + p.to);
  }
  if (plan.length > 60) console.log('  …（还有 ' + (plan.length - 60) + ' 个）');

  if (!args.apply) {
    console.log('\n预览结束（本脚本没有改过库）。确认无误后加 --apply 写入。');
    return;
  }
  if (!plan.length) { console.log('\n不需要改任何编号。'); return; }

  // ---- 备份（先复制一份原样文件，再写）----
  try {
    const bk = dbFile + '.pre-uid-' + new Date().toISOString().replace(/[:.]/g, '-') + '.bak';
    fs.copyFileSync(dbFile, bk);
    console.log('\n[migrate] 已备份：' + bk);
  } catch (e) {
    console.error('[migrate] 备份失败，已中止：' + (e && e.message || e));
    process.exit(1);
  }

  // ---- 写入：一个事务，只改需要改的行 ----
  const db = new DatabaseSync(dbFile);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    if (tableCols(db, 'accounts').indexOf('uid') < 0) {
      db.exec("ALTER TABLE accounts ADD COLUMN uid TEXT NOT NULL DEFAULT ''");
      console.log('[migrate] accounts 表补上 uid 列');
    }
    const upd = db.prepare('UPDATE accounts SET uid = ? WHERE id = ?');
    for (const p of plan) upd.run(p.to, p.id);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
    console.error('[migrate] 写入失败，已回滚：' + (e && e.message || e));
    try { db.close(); } catch (e3) { /* ignore */ }
    process.exit(1);
  }

  // ---- 校验 ----
  const after = db.prepare('SELECT id, name, kind, uid FROM accounts').all();
  const seen = new Set();
  let bad = 0;
  let nums = 0, gs = 0;
  for (const a of after) {
    const u = String(a.uid || '');
    if (!u) { console.error('[migrate] 有账户没编号：id=' + a.id); bad++; continue; }
    if (seen.has(u)) { console.error('[migrate] 编号重复：' + u); bad++; }
    seen.add(u);
    if (isGuest(a)) { if (!looksG(u)) { console.error('[migrate] 游客编号不是 g 形式：' + u); bad++; } else gs++; }
    else if (!looksN(u)) { console.error('[migrate] 正式账户编号不是纯数字：' + u); bad++; } else nums++;
  }
  console.log('[migrate] 完成：' + after.length + ' 个账户（正式 ' + nums + ' / 游客 ' + gs + '），编号唯一 ' + seen.size + ' 个');
  try { db.close(); } catch (e) { /* ignore */ }
  if (bad) { console.error('[migrate] 校验失败（' + bad + ' 处问题）'); process.exit(1); }
})();
