// sync.mjs — 同步 florr.io 官方最新 build 的源数据（i18n + client.wasm 导出数值）
//
// 流程：
//   1. 抓 https://florr.io/ 首页的 versionHash（当前官方 build 哈希）
//   2. 与 official/build.json 里的版本比较；没变且文件齐全就直接退出（除非 --force）
//   3. 下载 static.florr.io/<hash>/static/i18n/{en_US,zh_CN}/*.txt
//   4. 下载 client.js + client.wasm 到系统临时缓存（不落仓库），用 extract-wasm.mjs 导出：
//        raw/petals.jsonl（127 行，逐稀有度 tooltip 原始属性）
//        raw/mobs.jsonl（81 行，逐稀有度 tooltip + drops + exp）
//        raw/talents.jsonl（96 行，天赋等级条目）
//        raw/assembler.json
//   5. 生成 catalog.json：保留 raw 原样，并从 tooltip 派生常用字段
//      （health / damage / armor / exp / reloadMs / 伤害类型 / 体质类型 / attributes / drops.typeSid）
//   6. 更新 build.json、history.json、上级 manifest.json 与 diff-current-vs-catalog.json
//
// 用法（在任意目录）：
//   node docs/api-offical-data/official/sync.mjs            # 只在新 build 时同步
//   node docs/api-offical-data/official/sync.mjs --force    # 强制重下 + 重提取
//   node docs/api-offical-data/official/sync.mjs --hash <40位hex>
//   node docs/api-offical-data/official/sync.mjs --wasm <本地 client.wasm> --js <本地 client.js>
//
// 零依赖：Node 22+ 内置 fetch / WebAssembly / node:crypto；抓 florr.io 首页时若 Node fetch 被
// Cloudflare 403，会退回调用系统 curl（带浏览器 UA 与 Accept 头）。

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractOfficialData } from './extract-wasm.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));           // .../api-offical-data/official
const DATA_ROOT = path.resolve(DIR, '..');                          // .../api-offical-data
const RAW_DIR = path.join(DIR, 'raw');
const I18N_DIR = path.join(DIR, 'i18n');
const CACHE_ROOT = path.join(os.tmpdir(), 'florr2-official-cache');

const I18N_LANGS = ['en_US', 'zh_CN'];
const I18N_FILES = [
  'achievements', 'attributes', 'changelog', 'chat', 'commands', 'drops', 'format',
  'maps', 'mobs', 'petals', 'rarities', 'talents', 'tutorial', 'ui',
];
const RARITY_KEYS = ['common', 'unusual', 'rare', 'epic', 'legendary', 'mythic', 'ultra', 'super', 'eternal', 'unique'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const args = process.argv.slice(2);
const opt = {
  force: args.includes('--force'),
  verbose: args.includes('--verbose'),
  hash: (() => { const i = args.indexOf('--hash'); return i >= 0 ? args[i + 1] : null; })(),
  wasm: (() => { const i = args.indexOf('--wasm'); return i >= 0 ? args[i + 1] : null; })(),
  js: (() => { const i = args.indexOf('--js'); return i >= 0 ? args[i + 1] : null; })(),
};

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const readJson = (p, fallback = null) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fallback; } };
const writeJson = (p, obj) => fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n');
const log = (...a) => console.log('[official]', ...a);

// ---------------- 网络 ----------------
async function fetchText(url) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: '*/*' }, signal: AbortSignal.timeout(30000) });
    if (r.ok) return await r.text();
    if (r.status !== 403 && r.status !== 503) throw new Error('HTTP ' + r.status);
  } catch (e) {
    if (opt.verbose) log('fetch 失败，改用 curl:', url, e.message);
  }
  // 回退：系统 curl（Git Bash / macOS / Linux 都自带；能过 florr.io 首页的 Cloudflare）
  const out = execFileSync('curl', [
    '-sL', '--max-time', '45', '-A', UA,
    '-H', 'Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    '-H', 'Accept-Language: en-US,en;q=0.9',
    url,
  ], { maxBuffer: 128 * 1024 * 1024 });
  if (!out || !out.length) throw new Error('下载为空: ' + url);
  return out.toString('utf8');
}

async function fetchBuffer(url) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(120000) });
    if (r.ok) return Buffer.from(await r.arrayBuffer());
  } catch (e) {
    if (opt.verbose) log('fetch 失败，改用 curl:', url, e.message);
  }
  const out = execFileSync('curl', ['-sL', '--max-time', '180', '-A', UA, url], { maxBuffer: 256 * 1024 * 1024 });
  if (!out || !out.length) throw new Error('下载为空: ' + url);
  return out;
}

async function fetchLatestHash() {
  if (opt.hash) {
    if (!/^[0-9a-f]{40}$/.test(opt.hash)) throw new Error('--hash 必须是 40 位十六进制');
    return opt.hash;
  }
  try {
    const html = await fetchText('https://florr.io/');
    const m = /versionHash\s*=\s*["']([0-9a-f]{40})["']/.exec(html) || /baseHref\s*=\s*["']\/\/static\.florr\.io\/([0-9a-f]{40})\//.exec(html);
    if (m) return m[1];
    log('首页里没找到 versionHash，回退到上次记录的版本');
  } catch (e) {
    log('抓取 florr.io 首页失败：' + e.message + '，回退到上次记录的版本');
  }
  const prev = readJson(path.join(DIR, 'build.json'));
  if (prev && /^[0-9a-f]{40}$/.test(prev.versionHash || '')) return prev.versionHash;
  throw new Error('无法获取官方版本哈希（请用 --hash 指定）');
}

// ---------------- i18n 解析 ----------------
function parseI18nFile(file, prefix) {
  const map = new Map();
  const txt = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  for (const line of txt.split(/\r?\n/)) {
    const m = new RegExp('^' + prefix + '/([^/]+)/([^=]+)=(.*)$').exec(line);
    if (!m) continue;
    const [, key, field, val] = m;
    if (!map.has(key)) map.set(key, {});
    map.get(key)[field] = val;
  }
  return map;
}

// ---------------- 派生字段 ----------------
const TYPE_NAMES = new Set(['normal', 'armored', 'tough', 'soft', 'poison', 'lightning', 'blunt', 'pierce']);
const toSnake = (s) => String(s).replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase();

function tooltipKeyShort(fullKey) {
  const k = String(fullKey || '').replace(/^(Petal|Mob)\/Attribute\//, '').replace(/^Attribute\//, '');
  return toSnake(k);
}

// 把官方 tooltip 行 [key, value, (type | ...)] 拆成 attributes / bodyType / damageType
function parseTooltip(rows) {
  const attributes = {};
  const types = {};
  let health = null, healthMin = null, healthMax = null, healthBodyType = null;
  let damage = null, damageType = null;
  let armor = null;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!Array.isArray(row) || !row.length) continue;
    const fullKey = String(row[0] || '');
    const short = tooltipKeyShort(fullKey);
    const rawKey = fullKey.split('/').pop();
    // 健康区间：HealthRange min max [bodyType]
    if (rawKey === 'HealthRange') {
      healthMin = row[1];
      healthMax = row[2];
      if (typeof row[3] === 'string' && TYPE_NAMES.has(row[3])) healthBodyType = row[3];
      attributes[short] = [row[1], row[2]];
      continue;
    }
    if (rawKey === 'Health' || rawKey === 'PetalHealth') {
      health = row[1];
      if (typeof row[2] === 'string' && TYPE_NAMES.has(row[2])) healthBodyType = row[2];
      attributes[short] = row[1];
      continue;
    }
    if (rawKey === 'Damage') {
      damage = row[1];
      if (typeof row[2] === 'string' && TYPE_NAMES.has(row[2])) damageType = row[2];
      attributes[short] = row[1];
      continue;
    }
    if (rawKey === 'Armor') { armor = row[1]; attributes[short] = row[1]; continue; }
    // 其它属性：有值就记值，没值记 true；附带类型/数组时保留 row[2] 在 types 里（复杂值以 raw.tooltip 为准）
    attributes[short] = row.length >= 2 ? row[1] : true;
    if (row.length >= 3 && typeof row[2] === 'string' && TYPE_NAMES.has(row[2])) types[short] = row[2];
  }
  return { attributes, types, health, healthMin, healthMax, healthBodyType, damage, damageType, armor };
}

function buildCatalog({ hash, fetchedAt, parsed, i18n }) {
  const petalNames = i18n.petals;
  const mobNames = i18n.mobs;
  const rarityNames = i18n.rarities;
  const rarities = RARITY_KEYS.map((key, id) => ({ id, key, name: (rarityNames.get(key) && rarityNames.get(key).Name) || key }));

  const petalIdToSid = new Map(parsed.petals.map((p) => [p.id, p.sid]));
  const rawPetalSids = new Set(parsed.petals.map((p) => p.sid));
  const rawMobSids = new Set(parsed.mobs.map((m) => m.sid));

  const petals = parsed.petals.map((p) => {
    const i18nP = petalNames.get(p.sid) || {};
    const baseReload = (p.rarities.find((r) => r && r.reloadTime != null) || {}).reloadTime;
    const { rarities: rawRarities, id, sid, ...rest } = p;
    return {
      id, sid,
      name: i18nP.Name || i18nP.FullName || null,
      description: i18nP.Description || null,
      ...rest,
      rarities: (rawRarities || []).map((r, idx) => {
        const t = parseTooltip(r.tooltip);
        const derived = {
          health: t.health,
          damage: t.damage,
          reloadMs: (r.reloadTime != null) ? r.reloadTime : (baseReload != null ? baseReload : null),
          attributes: t.attributes,
        };
        if (Object.keys(t.types).length) derived.types = t.types;
        derived.body = {
          health: t.health,
          contact_damage: t.damage,
          body_type: t.healthBodyType,
          damage_type: t.damageType,
        };
        return { rarity: idx, rarityKey: RARITY_KEYS[idx] || String(idx), status: 'exported', raw: r, derived };
      }),
    };
  });

  const mobs = parsed.mobs.map((m) => {
    const i18nM = mobNames.get(m.sid) || {};
    const { rarities: rawRarities, id, sid, drops, ...rest } = m;
    const dropsOut = (drops || []).map((d) => ({ ...d, typeSid: petalIdToSid.get(d.type) || null }));
    return {
      id, sid,
      name: i18nM.Name || i18nM.FullName || null,
      description: i18nM.Description || null,
      ...rest,
      drops: dropsOut,
      rarities: (rawRarities || []).map((r, idx) => {
        const t = parseTooltip(r.tooltip);
        let health = t.health;
        let healthMin = t.healthMin, healthMax = t.healthMax;
        let healthPolicy = null;
        if (health == null && healthMin != null && healthMax != null) {
          health = (Number(healthMin) + Number(healthMax)) / 2;
          healthPolicy = 'midpoint-of-displayed-range';
        }
        const derived = {
          healthMin, healthMax,
          health,
          healthPolicy,
          damage: t.damage,
          damageType: t.damageType,
          armor: t.armor,
          exp: (r.exp != null ? r.exp : null),
          attributes: t.attributes,
          body: {
            health,
            contact_damage: t.damage,
            body_type: t.healthBodyType,
            damage_type: t.damageType,
          },
        };
        return { rarity: idx, rarityKey: RARITY_KEYS[idx] || String(idx), status: 'exported', raw: r, derived };
      }),
    };
  });

  const petalI18nKeys = [...petalNames.keys()];
  const mobI18nKeys = [...mobNames.keys()];
  const talentI18nKeys = [...i18n.talents.keys()];
  const talentSids = new Set(parsed.talents.map((t) => t.sid));
  const exportedMobIds = parsed.mobs.map((m) => m.id);
  const maxMobId = Math.max(...exportedMobIds);
  const missingMobIds = [];
  for (let id = 1; id <= maxMobId; id++) if (!exportedMobIds.includes(id)) missingMobIds.push(id);

  return {
    schema: 'florr2.official-catalog/1',
    version: hash,
    clientBuild: hash,
    fetchedAt,
    sources: {
      raw: { petals: 'raw/petals.jsonl', mobs: 'raw/mobs.jsonl', talents: 'raw/talents.jsonl', assembler: 'raw/assembler.json' },
      i18n: { dir: 'i18n/', languages: I18N_LANGS, filesPerLanguage: I18N_FILES.length },
      extractor: 'extract-wasm.mjs（原版 client.wasm 独立 Node 导出）',
    },
    rarities,
    petals,
    mobs,
    talents: parsed.talents,
    coverage: {
      petals: {
        exported: petals.length,
        ids: petals.length ? [petals[0].id, petals[petals.length - 1].id] : null,
        i18nKeys: petalI18nKeys.length,
        rawWithoutI18n: [...rawPetalSids].filter((s) => !petalNames.has(s)),
        i18nWithoutRaw: petalI18nKeys.filter((k) => !rawPetalSids.has(k)),
      },
      mobs: {
        exported: mobs.length,
        ids: [Math.min(...exportedMobIds), maxMobId],
        missingIds: missingMobIds,
        i18nKeys: mobI18nKeys.length,
        rawWithoutI18n: [...rawMobSids].filter((s) => !mobNames.has(s)),
        nameOnlyI18n: mobI18nKeys.filter((k) => !rawMobSids.has(k)).map((k) => ({
          sid: k,
          name: (mobNames.get(k) && mobNames.get(k).Name) || null,
          description: (mobNames.get(k) && mobNames.get(k).Description) || null,
        })),
      },
      talents: {
        exportedTiers: parsed.talents.length,
        i18nKeys: talentI18nKeys.length,
        i18nOnlyBaseKeys: talentI18nKeys.filter((k) => !talentSids.has(k)),
      },
      rarities: rarities.length,
    },
    notes: [
      'raw 字段原样保留官方导出（tooltip 行里的第 3 个元素起是 2026-12-10 新增的伤害类型/体质类型）。',
      'derived 是按 tooltip 派生的便利字段：health 取 Health 值，HealthRange 取中点（healthPolicy 标明）；contact_damage = Damage 值；body_type / damage_type 取自 tooltip 行附带的类型字符串。',
      '花瓣/怪物的 name/description 来自官方 i18n（en_US），raw 导出本身不含显示名。',
    ],
  };
}

function buildDiffVsOldCatalog(catalog) {
  const old = readJson(path.join(DATA_ROOT, 'catalog-52618cae', 'catalog.json'));
  if (!old) return null;
  const oldP = new Set((old.petals || []).map((p) => p.sid));
  const oldM = new Set((old.mobs || []).map((m) => m.sid));
  const newPetals = catalog.petals.filter((p) => !oldP.has(p.sid))
    .map((p) => ({ key: p.sid, id: p.id, name: p.name, description: p.description }));
  const newMobs = catalog.mobs.filter((m) => !oldM.has(m.sid))
    .map((m) => ({ key: m.sid, id: m.id, name: m.name, description: m.description, exported: true }));
  // 仅 i18n 有、导出里没有数值的条目（如 dummy / 部件类）
  for (const n of (catalog.coverage.mobs.nameOnlyI18n || [])) {
    if (oldM.has(n.sid)) continue;
    newMobs.push({ key: n.sid, id: null, name: n.name, description: n.description, exported: false });
  }
  const diff = {
    generatedAt: catalog.fetchedAt,
    officialBuild: catalog.version,
    oldCatalogBuild: old.clientBuild || old.version || null,
    note: '当前官方 build（official/catalog.json）相对 2026-12-07 旧快照（catalog-52618cae）的条目差异；exported=false 表示只有 i18n 名称、wasm 未导出数值。',
    counts: {
      officialPetals: catalog.petals.length, oldPetals: old.petals ? old.petals.length : 0,
      officialMobs: catalog.mobs.length, oldMobs: old.mobs ? old.mobs.length : 0,
    },
    newPetals,
    newMobs,
  };
  writeJson(path.join(DATA_ROOT, 'diff-current-vs-catalog.json'), diff);
  return diff;
}

function regenerateManifest() {
  const files = [];
  const skipNames = new Set(['manifest.json', 'README.md']);
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) { if (ent.name === '.cache') continue; walk(p); }
      else if (!skipNames.has(ent.name)) {
        const buf = fs.readFileSync(p);
        files.push({ path: path.relative(DATA_ROOT, p).replace(/\\/g, '/'), bytes: buf.length, sha256: sha256(buf) });
      }
    }
  };
  walk(DATA_ROOT);
  files.sort((a, b) => a.path.localeCompare(b.path));
  const prev = readJson(path.join(DATA_ROOT, 'manifest.json'), {});
  const build = readJson(path.join(DIR, 'build.json'), {});
  writeJson(path.join(DATA_ROOT, 'manifest.json'), {
    generatedAt: new Date().toISOString(),
    folderNote: '目录名按用户要求使用 api-offical-data（offical 为原样拼写）。',
    canonical: 'official/ = 官方最新源数据 + 同步脚本；catalog-52618cae/ = 2026-12-07 旧快照（历史参考）。',
    latestBuild: build.versionHash || null,
    latestSyncedAt: build.fetchedAt || null,
    files,
  });
}

// ---------------- 主流程 ----------------
async function main() {
  const t0 = Date.now();
  fs.mkdirSync(RAW_DIR, { recursive: true });
  const prevBuild = readJson(path.join(DIR, 'build.json'));
  const hash = await fetchLatestHash();
  const base = 'https://static.florr.io/' + hash + '/';
  log('官方 build =', hash, prevBuild ? '（本地记录 = ' + prevBuild.versionHash + '）' : '');

  // 版本没变且文件齐全 -> 直接结束
  const required = [
    path.join(DIR, 'build.json'), path.join(DIR, 'catalog.json'),
    path.join(RAW_DIR, 'petals.jsonl'), path.join(RAW_DIR, 'mobs.jsonl'), path.join(RAW_DIR, 'talents.jsonl'),
  ];
  const i18nOk = I18N_LANGS.every((lang) => I18N_FILES.every((f) => fs.existsSync(path.join(I18N_DIR, lang, f + '.txt'))));
  const upToDate = prevBuild && prevBuild.versionHash === hash && required.every((p) => fs.existsSync(p)) && i18nOk && !opt.force;
  if (upToDate && !opt.wasm) {
    // 即使没换 build，也刷新一下 history.lastSyncedAt
    const hist = readJson(path.join(DIR, 'history.json'), { schema: 'florr2.official-history/1', builds: [] });
    const rec = hist.builds.find((b) => b.hash === hash);
    if (rec) { rec.lastSyncedAt = new Date().toISOString(); writeJson(path.join(DIR, 'history.json'), hist); }
    log('已是最新 build，无需同步（--force 可强制重跑）。耗时', Date.now() - t0, 'ms');
    return;
  }

  // 1) i18n
  log('下载 i18n（' + I18N_LANGS.length + ' 语言 × ' + I18N_FILES.length + ' 文件）…');
  for (const lang of I18N_LANGS) {
    const dir = path.join(I18N_DIR, lang);
    fs.mkdirSync(dir, { recursive: true });
    for (const f of I18N_FILES) {
      const url = base + 'static/i18n/' + lang + '/' + f + '.txt';
      const txt = await fetchText(url);
      fs.writeFileSync(path.join(dir, f + '.txt'), txt);
    }
  }

  // 2) client.js / client.wasm（临时缓存，不落仓库）
  let jsBuf, wasmBuf;
  if (opt.js && opt.wasm) {
    jsBuf = fs.readFileSync(opt.js);
    wasmBuf = fs.readFileSync(opt.wasm);
    log('使用本地 client.js / client.wasm');
  } else {
    const cacheDir = path.join(CACHE_ROOT, hash);
    fs.mkdirSync(cacheDir, { recursive: true });
    const jsPath = path.join(cacheDir, 'client.js');
    const wasmPath = path.join(cacheDir, 'client.wasm');
    if (!fs.existsSync(jsPath) || opt.force) {
      log('下载 client.js …');
      jsBuf = await fetchBuffer(base + 'client.js');
      fs.writeFileSync(jsPath, jsBuf);
    } else jsBuf = fs.readFileSync(jsPath);
    if (!fs.existsSync(wasmPath) || opt.force) {
      log('下载 client.wasm（约 25MB）…');
      wasmBuf = await fetchBuffer(base + 'client.wasm');
      fs.writeFileSync(wasmPath, wasmBuf);
    } else wasmBuf = fs.readFileSync(wasmPath);
  }

  // 3) 提取
  log('从 client.wasm 导出官方数据 …');
  const res = await extractOfficialData({ wasmBytes: wasmBuf, jsText: jsBuf.toString('utf8'), verifyTwice: true, verbose: opt.verbose });
  fs.writeFileSync(path.join(RAW_DIR, 'petals.jsonl'), res.raw.petals.endsWith('\n') ? res.raw.petals : res.raw.petals + '\n');
  fs.writeFileSync(path.join(RAW_DIR, 'mobs.jsonl'), res.raw.mobs.endsWith('\n') ? res.raw.mobs : res.raw.mobs + '\n');
  fs.writeFileSync(path.join(RAW_DIR, 'talents.jsonl'), res.raw.talents.endsWith('\n') ? res.raw.talents : res.raw.talents + '\n');
  fs.writeFileSync(path.join(RAW_DIR, 'assembler.json'), JSON.stringify(res.assembler) + '\n');
  log('导出完成：花瓣 ' + res.parsed.petals.length + ' / 怪物 ' + res.parsed.mobs.length + ' / 天赋等级 ' + res.parsed.talents.length);

  // 4) catalog
  const i18n = {
    petals: parseI18nFile(path.join(I18N_DIR, 'en_US', 'petals.txt'), 'Petals'),
    mobs: parseI18nFile(path.join(I18N_DIR, 'en_US', 'mobs.txt'), 'Mobs'),
    talents: parseI18nFile(path.join(I18N_DIR, 'en_US', 'talents.txt'), 'Talents'),
    rarities: parseI18nFile(path.join(I18N_DIR, 'en_US', 'rarities.txt'), 'Rarities'),
  };
  const fetchedAt = new Date().toISOString();
  const catalog = buildCatalog({ hash, fetchedAt, parsed: res.parsed, i18n });
  writeJson(path.join(DIR, 'catalog.json'), catalog);
  log('catalog.json 已生成（花瓣 ' + catalog.petals.length + ' / 怪物 ' + catalog.mobs.length + ' / 稀有度 ' + catalog.rarities.length + '）');

  // 5) build.json
  const build = {
    schema: 'florr2.official-build/1',
    source: 'https://florr.io/',
    versionHash: hash,
    base,
    fetchedAt,
    previousHash: (prevBuild && prevBuild.versionHash !== hash) ? prevBuild.versionHash : null,
    artifacts: {
      'client.js': { url: base + 'client.js', bytes: jsBuf.length, sha256: sha256(jsBuf), stored: false },
      'client.wasm': { url: base + 'client.wasm', bytes: wasmBuf.length, sha256: sha256(wasmBuf), stored: false },
    },
    i18n: { dir: 'i18n/', languages: I18N_LANGS, filesPerLanguage: I18N_FILES.length, files: I18N_LANGS.length * I18N_FILES.length },
    extractor: {
      script: 'extract-wasm.mjs',
      method: '独立 Node 实例化未修改的原版 client.wasm（不跑浏览器/游戏），从 client.js 反查导出名，调用构造函数与 _Util_GetPetals / _Util_GetMobs / _Util_GetTalents / _Util_GetAssemblerMatrix，读取 NUL 结尾 UTF-8 字符串；跑两遍要求逐字节一致。',
      exports: res.meta.exports,
      memoryExport: res.meta.memoryExport,
      importsTotal: res.meta.imports.length,
      importsCalled: res.meta.importsCalled,
    },
    counts: {
      petals: catalog.petals.length,
      mobs: catalog.mobs.length,
      mobsMissingIds: catalog.coverage.mobs.missingIds,
      talentsTiers: res.parsed.talents.length,
      rarities: catalog.rarities.length,
      i18n: {
        petals: catalog.coverage.petals.i18nKeys,
        mobs: catalog.coverage.mobs.i18nKeys,
        talents: catalog.coverage.talents.i18nKeys,
      },
    },
  };
  writeJson(path.join(DIR, 'build.json'), build);

  // 6) history.json
  const hist = readJson(path.join(DIR, 'history.json'), { schema: 'florr2.official-history/1', builds: [] });
  if (!Array.isArray(hist.builds)) hist.builds = [];
  const existing = hist.builds.find((b) => b.hash === hash);
  const entry = {
    hash,
    firstFetchedAt: existing ? existing.firstFetchedAt : fetchedAt,
    lastSyncedAt: fetchedAt,
    petals: catalog.petals.length,
    mobs: catalog.mobs.length,
    talentsTiers: res.parsed.talents.length,
    i18nPetals: catalog.coverage.petals.i18nKeys,
    i18nMobs: catalog.coverage.mobs.i18nKeys,
    i18nTalents: catalog.coverage.talents.i18nKeys,
  };
  if (existing) Object.assign(existing, entry);
  else hist.builds.push(entry);
  hist.builds.sort((a, b) => String(a.firstFetchedAt).localeCompare(String(b.firstFetchedAt)));
  writeJson(path.join(DIR, 'history.json'), hist);

  // 7) diff + manifest
  const diff = buildDiffVsOldCatalog(catalog);
  if (diff) log('diff-current-vs-catalog.json 已更新：新增花瓣 ' + diff.newPetals.length + ' / 怪物 ' + diff.newMobs.length);
  regenerateManifest();
  log('完成，耗时 ' + (Date.now() - t0) + 'ms');
}

main().catch((e) => {
  console.error('[official] 失败：', e && e.stack || e);
  process.exit(1);
});
