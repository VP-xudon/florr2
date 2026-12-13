// scripts/db_audit.js — 库体检 / 迁移前后对账（只读，不改任何数据）
//
// 用途：怀疑"迁移之后数据少了一半"时，用它在【同一份库的两个时间点】之间比对：
//   备份 vs 现库、迁移前 vs 迁移后、两台机器之间。
//
// 用法：
//   node scripts/db_audit.js --db data/online.db
//       → 打印一张总表：账户数、游客/正式、有存档的账户数、各 state 字段的总量
//   node scripts/db_audit.js --db data/online.db --compare data/backup/online-20261213.db
//       → 额外按账户逐条对账，列出"账户消失 / 存档字段变少 / 数量变少"的条目
//
// 判据说明：
//   · 账户按 id 对齐（id 是主键，不随迁移变化；uid 是可以重排的展示号）。
//   · state 里每个字段分别统计：inventory 的"张数"、dex 的"物种数"、talents 的"条数"……
//   · 任何一项变少都会列为 [-]，变多列 [+]，最后给出总差额。
'use strict';

const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

function parseArgs(argv) {
  const out = { db: null, compare: null, limit: 40 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--db') out.db = argv[++i] || null;
    else if (a === '--compare') out.compare = argv[++i] || null;
    else if (a === '--limit') out.limit = parseInt(argv[++i], 10) || 40;
  }
  return out;
}

function openDb(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  return db;
}

function tableCount(db, table) {
  try { return Number(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n) || 0; }
  catch (e) { return -1; }
}

// 把一行的 data(JSON) 摊平成可比的计数
function stateCounts(dataText) {
  let s = {};
  try { s = JSON.parse(dataText || '{}') || {}; } catch (e) { s = {}; }
  const cards = (arr) => (Array.isArray(arr) ? arr.filter(Boolean).length : 0);
  const inv = (s.inventory && typeof s.inventory === 'object') ? s.inventory : {};
  let invN = 0;
  for (const k of Object.keys(inv)) invN += Math.max(0, Number(inv[k]) || 0);
  const taken = (s.taken && typeof s.taken === 'object') ? s.taken : {};
  let takenN = 0;
  for (const k of Object.keys(taken)) takenN += Math.max(0, Number(taken[k]) || 0);
  const dex = (s.dex && typeof s.dex === 'object') ? s.dex : {};
  return {
    invKinds: Object.keys(inv).length,
    invSum: invN,
    takenSum: takenN,
    slots: cards(s.slots),
    subSlots: cards(s.subSlots),
    invBar: cards(s.invBar),
    backpack: cards(s.backpack),
    dexMobs: Object.keys(dex).length,
    dexRars: Object.keys(dex).reduce((n, k) => n + (Array.isArray(dex[k]) ? dex[k].length : 0), 0),
    pendingCraft: s.pendingCraft ? 1 : 0,
    pendingResult: s.pendingResult ? 1 : 0,
    talents: (s.talents && typeof s.talents === 'object') ? Object.keys(s.talents).length : 0,
  };
}

function scan(file) {
  const db = openDb(file);
  const tables = ['accounts', 'auth_keys', 'oauth_links', 'guilds', 'guild_members', 'guild_requests', 'banned_ips'];
  const counts = {};
  for (const t of tables) counts[t] = tableCount(db, t);
  const rows = db.prepare('SELECT id, name, kind, level, xp, data, rev FROM accounts ORDER BY id ASC').all();
  const per = new Map();
  const totals = {};
  let withSave = 0;
  for (const r of rows) {
    const c = stateCounts(r.data);
    per.set(Number(r.id), {
      id: Number(r.id), name: r.name, kind: r.kind,
      level: Number(r.level) || 1, xp: Number(r.xp) || 0, rev: Number(r.rev) || 0,
      bytes: String(r.data || '').length, c,
    });
    let any = false;
    for (const k of Object.keys(c)) { totals[k] = (totals[k] || 0) + c[k]; if (c[k]) any = true; }
    if (any) withSave++;
  }
  db.close();
  return { file, counts, rows: rows.length, withSave, totals, per };
}

function fmt(n) { return String(n).padStart(9); }

function printSingle(s) {
  console.log('库：' + s.file);
  console.log('表行数：' + Object.keys(s.counts).map((k) => k + '=' + s.counts[k]).join('  '));
  console.log('账户：' + s.rows + '（有存档的 ' + s.withSave + '）');
  console.log('存档总量：');
  for (const k of Object.keys(s.totals)) console.log('  ' + k.padEnd(14) + fmt(s.totals[k]));
}

function printCompare(a, b) {
  console.log('\n==== 对账：' + a.file + '  →  ' + b.file + ' ====');
  for (const t of Object.keys(a.counts)) {
    const d = b.counts[t] - a.counts[t];
    if (d !== 0) console.log('  [' + (d > 0 ? '+' : '') + d + '] 表 ' + t + '：' + a.counts[t] + ' -> ' + b.counts[t]);
  }
  console.log('\n存档字段总量（负数 = 变少了）：');
  for (const k of Object.keys(a.totals)) {
    const d = (b.totals[k] || 0) - a.totals[k];
    if (d !== 0) console.log('  [' + (d > 0 ? '+' : '') + d + '] ' + k.padEnd(14) + a.totals[k] + ' -> ' + (b.totals[k] || 0));
  }
  // 账户级差异
  const gone = [], fewer = [];
  for (const [id, rowA] of a.per) {
    const rowB = b.per.get(id);
    if (!rowB) { gone.push(rowA); continue; }
    const deltas = [];
    for (const k of Object.keys(rowA.c)) {
      const d = (rowB.c[k] || 0) - rowA.c[k];
      if (d !== 0) deltas.push(k + ' ' + (d > 0 ? '+' : '') + d);
    }
    const lvD = rowB.level - rowA.level;
    if (lvD !== 0) deltas.push('level ' + (lvD > 0 ? '+' : '') + lvD);
    if (deltas.length) fewer.push({ id, name: rowA.name, deltas });
  }
  const added = [];
  for (const [id, rowB] of b.per) if (!a.per.has(id)) added.push(rowB);

  console.log('\n账户差异：消失 ' + gone.length + ' / 减少 ' + fewer.length + ' / 新增 ' + added.length);
  for (const g of gone.slice(0, a.limit || 40)) console.log('  [-账户] id=' + g.id + ' ' + g.name + '（存档字节 ' + g.bytes + '）');
  for (const f of fewer.slice(0, a.limit || 40)) console.log('  [-数据] id=' + f.id + ' ' + f.name + '：' + f.deltas.join('，'));
  for (const n of added.slice(0, a.limit || 40)) console.log('  [+账户] id=' + n.id + ' ' + n.name);
  if (!gone.length && !fewer.length) console.log('  （没有任何账户/字段减少）');
}

(function main() {
  const args = parseArgs(process.argv.slice(2));
  const root = path.resolve(__dirname, '..');
  const dbFile = args.db ? path.resolve(args.db) : path.join(root, 'data', 'online.db');
  if (!fs.existsSync(dbFile)) {
    console.error('数据库不存在：' + dbFile);
    process.exit(1);
  }
  const cur = scan(dbFile);
  printSingle(cur);
  if (args.compare) {
    const ref = path.resolve(args.compare);
    if (!fs.existsSync(ref)) { console.error('对比库不存在：' + ref); process.exit(1); }
    printCompare(scan(ref), cur);   // 以 --compare 那份为"旧"，现库为"新"
  } else {
    console.log('\n（加 --compare <备份.db> 可以做逐账户对账）');
  }
})();
