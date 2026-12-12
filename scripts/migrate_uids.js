// scripts/migrate_uids.js — 账户对外编号（uid）迁移
//
// 用户口径：
//   · VP_xudon 固定 uid = 0；
//   · 管理员优先靠前，顺次递增；
//   · 其余正式账户接着顺次递增；
//   · 游客改成 g 开头（g1, g2, …），排在后方。
//
// 【只改展示编号，不动主键 id】：auth_keys / oauth_links 的外键都指向 id，
// 重排主键会让所有外键失效（SQLite 没有 ON UPDATE CASCADE）。
// uid 是独立的展示列，重排它零风险，玩家看到的"#编号"就是它。
//
// 用法：
//   node scripts/migrate_uids.js                # 预览（不写库）
//   node scripts/migrate_uids.js --apply        # 真写（先自动备份）
//   node scripts/migrate_uids.js --apply --db data/online.db
//
// 幂等：重复跑结果一样（按"当前 uid 占用情况"重新编号，不会出现重复号）。
'use strict';

const path = require('path');
const fs = require('fs');
const { AccountStore, chooseDbPath } = require('../server/db');

function parseArgs(argv) {
  const out = { apply: false, db: null, dropAdmin: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--drop-admin') out.dropAdmin = true;
    else if (a === '--db') out.db = argv[++i] || null;
  }
  return out;
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const root = path.resolve(__dirname, '..');
  const dbFile = await chooseDbPath({ file: args.db, defaultPath: path.join(root, 'data', 'online.db') });
  if (!fs.existsSync(dbFile)) {
    console.error('[migrate] 数据库不存在：' + dbFile);
    process.exit(1);
  }
  console.log('[migrate] 数据库：' + dbFile);
  console.log('[migrate] 模式：' + (args.apply ? '写入（会先备份）' : '预览（不写库，加 --apply 才生效）'));

  const store = new AccountStore(dbFile).open({});
  const rows = store._q('SELECT id, name, kind, is_admin, uid FROM accounts ORDER BY id ASC').all();

  // ---- 规划新编号 ----
  // 排序优先级：VP_xudon(0) > 管理员 > 正式账户 > 游客；同类内按 id 升序（保持历史顺序）。
  const rank = (r) => {
    if (String(r.name || '') === 'VP_xudon') return 0;
    if (Number(r.is_admin)) return 1;
    if (String(r.kind) === 'guest') return 3;
    return 2;
  };
  const sorted = rows.slice().sort((a, b) => (rank(a) - rank(b)) || (Number(a.id) - Number(b.id)));

  let num = 1;      // 数字段从 1 开始（0 留给 VP_xudon）
  let g = 1;        // g 段从 g1 开始
  const plan = [];
  for (const r of sorted) {
    let uid;
    if (String(r.name || '') === 'VP_xudon') uid = '0';
    else if (String(r.kind) === 'guest') uid = 'g' + (g++);
    else uid = String(num++);
    plan.push({ id: Number(r.id), name: r.name, kind: r.kind, isAdmin: !!r.is_admin, from: String(r.uid || ''), to: uid });
  }

  const changed = plan.filter((p) => p.from !== p.to);
  console.log('\n共 ' + plan.length + ' 个账户，需要改编号 ' + changed.length + ' 个：\n');
  const show = changed.length ? changed : plan;
  for (const p of show.slice(0, 60)) {
    const tag = p.isAdmin ? '[管理员]' : (p.kind === 'guest' ? '[游客]' : '[账户]');
    console.log('  ' + tag + ' id=' + String(p.id).padEnd(6)
      + ' ' + String(p.name || '').padEnd(20)
      + ' ' + (p.from || '(空)').padEnd(8) + ' -> ' + p.to);
  }
  if (show.length > 60) console.log('  …（还有 ' + (show.length - 60) + ' 个）');

  if (!args.apply) {
    console.log('\n预览结束。确认无误后加 --apply 写入。');
    store.close();
    return;
  }

  // ---- 备份 ----
  const dir = path.join(path.dirname(dbFile), 'backup');
  const r = store.backup(dir, 30);
  console.log('\n[migrate] 已备份：' + r.file + '（' + (r.size / 1024).toFixed(0) + ' KB）');

  // ---- 可选：删掉内置的空壳 Admin ----
  // 用户口径："取消默认的 Admin 账户，因为根本登不了"。它没有 auth_keys 就永远没人能登，
  // 只会占着 1 号位。带 --drop-admin 才删（默认保留，免得误删）。
  if (args.dropAdmin) {
    const shell = store._q("SELECT id, name FROM accounts WHERE name = 'Admin' AND kind != 'guest'").all();
    for (const s of shell) {
      const keys = store._q('SELECT COUNT(*) AS n FROM auth_keys WHERE account_id = ?').get(s.id);
      if (Number(keys.n) > 0) {
        console.log('[migrate] 跳过 #' + s.id + ' Admin：它还有 ' + keys.n + ' 枚 key（真的有人在用）');
        continue;
      }
      try {
        store._q('DELETE FROM oauth_links WHERE account_id = ?').run(s.id);
        store._q('DELETE FROM accounts WHERE id = ?').run(s.id);
        console.log('[migrate] 已删除空壳 Admin 账户 id=' + s.id + '（没有任何 key，登不了）');
      } catch (e) { console.log('[migrate] 删除 Admin 失败：' + (e && e.message || e)); }
    }
  }

  // ---- 写入 ----
  // 先把所有 uid 清空再按规划写回：避免"临时撞号"（比如 A 改成 B 现有的号）。
  store.db.exec('BEGIN IMMEDIATE');
  try {
    store._q("UPDATE accounts SET uid = ''").run();
    for (const p of plan) store._q('UPDATE accounts SET uid = ? WHERE id = ?').run(p.to, p.id);
    store.db.exec('COMMIT');
  } catch (e) {
    try { store.db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
    console.error('[migrate] 写入失败，已回滚：' + (e && e.message || e));
    store.close();
    process.exit(1);
  }

  // ---- 校验 ----
  const after = store._q('SELECT id, uid FROM accounts').all();
  const seen = new Set();
  let dup = 0;
  for (const a of after) {
    const u = String(a.uid || '');
    if (!u) { console.error('[migrate] 有账户没分到编号：id=' + a.id); dup++; continue; }
    if (seen.has(u)) { console.error('[migrate] 编号重复：' + u); dup++; }
    seen.add(u);
  }
  const vp = after.find((a) => String(a.uid) === '0');
  console.log('[migrate] 完成：' + after.length + ' 个账户，编号唯一 ' + seen.size + ' 个，VP_xudon=0 '
    + (vp ? '已设置' : '（没有叫 VP_xudon 的账户）'));
  if (dup) { console.error('[migrate] 校验失败（' + dup + ' 处问题）'); store.close(); process.exit(1); }
  store.close();
})();
