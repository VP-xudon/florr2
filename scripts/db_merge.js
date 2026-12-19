// scripts/db_merge.js — 把一份备份库合并进当前库（只补缺、不回退）
//
// 用途：把老备份里"现库没有"的账户 / key / 绑定补进来，避免玩家丢号。
// 规则：
//   · 账户按 id 对齐：现库没有的才插入（连同 data/level/xp 原样带过来）；
//     两边都有的【一律保留现库那份】，除非备份的 rev 更高（说明备份更新）。
//   · auth_keys 按 key_hash 补缺；oauth_links 按 (provider, subject) 补缺。
//   · 其余表（banned_ips / guild*）不动 —— 公会关系是"在线状态"，合并会闹矛盾。
//
// 用法：
//   node scripts/db_merge.js --db data/online.db --from data/backup/online-20261213-023046.db
//   node scripts/db_merge.js --db ... --from ... --apply     # 真写（先复制备份）
// 不加 --apply 只打印"会做什么"，不写库。
'use strict';
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

function parseArgs(argv) {
  const out = { db: null, from: null, apply: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--db') out.db = argv[++i] || null;
    else if (a === '--from') out.from = argv[++i] || null;
    else if (a === '--apply') out.apply = true;
  }
  return out;
}

function cols(db, table) {
  try { return db.prepare('PRAGMA table_info(' + table + ')').all().map((c) => String(c.name)); }
  catch (e) { return []; }
}

function count(db, table) {
  try { return Number(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n) || 0; }
  catch (e) { return -1; }
}

(() => {
  const args = parseArgs(process.argv.slice(2));
  const root = path.resolve(__dirname, '..');
  const dbFile = args.db ? path.resolve(args.db) : path.join(root, 'data', 'online.db');
  const fromFile = args.from ? path.resolve(args.from) : null;
  if (!fs.existsSync(dbFile)) { console.error('[merge] 现库不存在：' + dbFile); process.exit(1); }
  if (!fromFile || !fs.existsSync(fromFile)) { console.error('[merge] 备份库不存在：' + fromFile); process.exit(1); }
  console.log('[merge] 现库：' + dbFile);
  console.log('[merge] 备份：' + fromFile);
  console.log('[merge] 模式：' + (args.apply ? '写入（先备份现库）' : '预览（不写库）'));

  const src = new DatabaseSync(fromFile, { readOnly: true });
  const dst = new DatabaseSync(dbFile);

  // 备份的健康检查：坏库别往里合并
  try {
    const qc = src.prepare('PRAGMA quick_check').all();
    if (qc.length && String(qc[0].quick_check) !== 'ok') {
      console.error('[merge] 备份库损坏（' + JSON.stringify(qc).slice(0, 80) + '），中止');
      process.exit(1);
    }
  } catch (e) { console.error('[merge] 备份库读不出来：' + e.message); process.exit(1); }

  const dstAcc = cols(dst, 'accounts');
  if (!dstAcc.length) { console.error('[merge] 现库没有 accounts 表'); process.exit(1); }
  const srcAccCols = cols(src, 'accounts');
  const common = srcAccCols.filter((c) => dstAcc.indexOf(c) >= 0);
  const haveIds = new Set(dst.prepare('SELECT id FROM accounts').all().map((r) => Number(r.id)));
  const srcRows = src.prepare('SELECT * FROM accounts ORDER BY id').all();

  const toInsert = [];
  const newerRev = [];
  for (const r of srcRows) {
    const id = Number(r.id);
    if (!haveIds.has(id)) { toInsert.push(r); continue; }
    const cur = dst.prepare('SELECT rev FROM accounts WHERE id = ?').get(id);
    const sr = Number(r.rev) || 0, cr = Number(cur && cur.rev) || 0;
    if (sr > cr) newerRev.push({ id, name: r.name, from: cr, to: sr });
  }

  const keyToInsert = [];
  try {
    const have = new Set(dst.prepare('SELECT key_hash FROM auth_keys').all().map((r) => String(r.key_hash)));
    for (const k of src.prepare('SELECT * FROM auth_keys').all()) if (!have.has(String(k.key_hash))) keyToInsert.push(k);
  } catch (e) { /* 现库没有这张表：跳过 */ }

  const linkToInsert = [];
  try {
    const have = new Set(dst.prepare('SELECT provider, subject FROM oauth_links').all()
      .map((r) => String(r.provider) + '\u0000' + String(r.subject)));
    for (const l of src.prepare('SELECT * FROM oauth_links').all()) {
      if (!have.has(String(l.provider) + '\u0000' + String(l.subject))) linkToInsert.push(l);
    }
  } catch (e) { /* 跳过 */ }

  console.log('\n[merge] 备份 accounts=' + srcRows.length + '   现库 accounts=' + haveIds.size);
  console.log('[merge] 要新增账户 ' + toInsert.length + ' 个'
    + '；备份 rev 更高(需覆盖) ' + newerRev.length + ' 个'
    + '；要补 auth_keys ' + keyToInsert.length + ' 条；要补 oauth_links ' + linkToInsert.length + ' 条');
  for (const r of toInsert.slice(0, 40)) {
    console.log('  [+账户] id=' + r.id + ' ' + r.name + '（' + r.kind + '，lv ' + r.level + '，xp ' + r.xp + '）');
  }
  if (toInsert.length > 40) console.log('  …（还有 ' + (toInsert.length - 40) + ' 个）');
  for (const r of newerRev.slice(0, 20)) console.log('  [~覆盖] id=' + r.id + ' ' + r.name + ' rev ' + r.from + ' -> ' + r.to);

  if (!args.apply) {
    console.log('\n预览结束（没写库）。确认后加 --apply。');
    src.close(); dst.close();
    return;
  }
  if (!toInsert.length && !newerRev.length && !keyToInsert.length && !linkToInsert.length) {
    console.log('\n[merge] 没有任何需要补的内容，现库已包含备份里的全部账户。');
    src.close(); dst.close();
    return;
  }

  const bk = dbFile + '.pre-merge-' + new Date().toISOString().replace(/[:.]/g, '-') + '.bak';
  fs.copyFileSync(dbFile, bk);
  console.log('\n[merge] 已备份现库：' + bk);

  const colList = common.join(',');
  const ph = common.map(() => '?').join(',');
  const insAcc = dst.prepare('INSERT INTO accounts(' + colList + ') VALUES(' + ph + ')');
  dst.exec('BEGIN IMMEDIATE');
  let nIns = 0, nUpd = 0, nKey = 0, nLink = 0;
  try {
    for (const r of toInsert) { insAcc.run(...common.map((c) => r[c])); nIns++; }
    for (const x of newerRev) {
      const r = srcRows.find((y) => Number(y.id) === x.id);
      if (!r) continue;
      const sets = common.filter((c) => c !== 'id').map((c) => c + ' = ?').join(', ');
      dst.prepare('UPDATE accounts SET ' + sets + ' WHERE id = ?').run(...common.filter((c) => c !== 'id').map((c) => r[c]), x.id);
      nUpd++;
    }
    const kc = cols(dst, 'auth_keys');
    if (kc.length) {
      const kcols = cols(src, 'auth_keys').filter((c) => kc.indexOf(c) >= 0);
      const insK = dst.prepare('INSERT OR IGNORE INTO auth_keys(' + kcols.join(',') + ') VALUES('
        + kcols.map(() => '?').join(',') + ')');
      for (const k of keyToInsert) { insK.run(...kcols.map((c) => k[c])); nKey++; }
    }
    const lc = cols(dst, 'oauth_links');
    if (lc.length) {
      const lcols = cols(src, 'oauth_links').filter((c) => lc.indexOf(c) >= 0);
      const insL = dst.prepare('INSERT OR IGNORE INTO oauth_links(' + lcols.join(',') + ') VALUES('
        + lcols.map(() => '?').join(',') + ')');
      for (const l of linkToInsert) { insL.run(...lcols.map((c) => l[c])); nLink++; }
    }
    dst.exec('COMMIT');
  } catch (e) {
    try { dst.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
    console.error('[merge] 写入失败，已回滚：' + (e && e.message || e));
    src.close(); dst.close();
    process.exit(1);
  }
  console.log('[merge] 完成：新增账户 ' + nIns + '，覆盖 ' + nUpd + '，补 key ' + nKey + '，补绑定 ' + nLink);
  console.log('[merge] 现库现在 accounts=' + count(dst, 'accounts') + ' auth_keys=' + count(dst, 'auth_keys')
    + ' oauth_links=' + count(dst, 'oauth_links'));
  src.close(); dst.close();
})();
