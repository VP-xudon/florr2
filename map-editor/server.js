// map-editor/server.js — 通用地图编辑器的本地服务（零依赖 Node，不绑定任何具体项目）
//
// 编辑器是独立的：启动后不会默认任何项目路径，必须在页面里选择一个「assets 文件夹」（数据库父文件夹）。
// 一个符合格式的 assets 文件夹 = 里面能找到瓦片库（*.tsj，如 static/tiles/tileset.tsj），
// 通常还有地图（*.tmj，如 static/maps/*.tmj）；如果还有 registry.js 会顺便提取生物名单。
//
// 职责：
//   1. 托管编辑器页面（/map-editor/）；
//   2. 扫描 / 校验 assets 文件夹（瓦片库、地图列表、registry.js），按需读取其中文件与图片；
//   3. 读写 .tmj（保存前把旧文件备份为 .bak）。
//
// 用法：
//   node map-editor/server.js [--port 8091] [--host 127.0.0.1] [--assets <assets 文件夹>]
//   --assets 只是可选的预填目录（留空则启动后在页面里浏览/输入选择）。
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = { port: 8091, host: '127.0.0.1', assets: '' };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : '');
    if (a === '--port' || a === '-p') out.port = parseInt(next(), 10) || out.port;
    else if (a === '--host') out.host = next() || out.host;
    else if (a === '--assets' || a === '--db') out.assets = next() || '';
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}
const ARGS = parseArgs(process.argv);
if (ARGS.help) {
  console.log('用法: node map-editor/server.js [--port 8091] [--host 127.0.0.1] [--assets <assets 文件夹>]');
  process.exit(0);
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.tsj': 'application/json; charset=utf-8',
  '.tmj': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.ico': 'image/x-icon',
};

function resolveFromRoot(p) { return path.isAbsolute(p) ? path.normalize(p) : path.resolve(ROOT, p); }
function toPosix(p) { return p.split(path.sep).join('/'); }
function relToRoot(abs) {
  const rel = path.relative(ROOT, abs);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? toPosix(rel) : toPosix(abs);
}
function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}
function dirnameRel(rel) { const i = rel.lastIndexOf('/'); return i < 0 ? '' : rel.slice(0, i); }
function joinRel(a, b) { return a ? a + '/' + b : b; }
function slugifyName(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, ''); }

// ---------- assets 文件夹扫描 ----------
function walkFiles(absDir, rel, depth, out, maxDepth) {
  if (depth > maxDepth) return;
  let entries;
  try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of entries) {
    const name = e.name;
    if (name.startsWith('.') || name === 'node_modules') continue;
    const childRel = rel ? rel + '/' + name : name;
    const childAbs = path.join(absDir, name);
    if (e.isDirectory()) walkFiles(childAbs, childRel, depth + 1, out, maxDepth);
    else if (e.isFile()) out.push({ rel: childRel, name, abs: childAbs });
  }
}

function extractRegistryMobs(absAssets) {
  const cands = ['registry.js', 'assets/registry.js', 'static/registry.js', 'js/registry.js'];
  let file = null;
  for (const c of cands) { const p = path.join(absAssets, c); if (fs.existsSync(p) && fs.statSync(p).isFile()) { file = p; break; } }
  if (!file) {
    // 浅层找一下 registry.js
    const all = []; walkFiles(absAssets, '', 0, all, 2);
    const hit = all.find((f) => f.name.toLowerCase() === 'registry.js');
    if (hit) file = hit.abs;
  }
  if (!file) return [];
  try {
    const code = fs.readFileSync(file, 'utf8');
    const ctx = { window: {} };
    vm.runInNewContext(code, ctx, { timeout: 800 });
    const reg = ctx.window.REGISTRY || ctx.REGISTRY;
    if (!reg || !Array.isArray(reg.mobs)) return [];
    const out = [], seen = new Set();
    for (const m of reg.mobs) {
      const name = m && m.name ? String(m.name) : '';
      const slug = slugifyName(name);
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      out.push({ slug, name });
    }
    return out;
  } catch (e) { return []; }
}

function scanAssets(absDir) {
  try {
    if (!absDir || !fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) return null;
  } catch (e) { return null; }
  const all = [];
  walkFiles(absDir, '', 0, all, 6);
  const tsjs = all.filter((f) => f.name.toLowerCase().endsWith('.tsj')).map((f) => ({ rel: f.rel, name: f.name }));
  const tmjs = all.filter((f) => f.name.toLowerCase().endsWith('.tmj')).map((f) => {
    let size = 0, mtime = 0;
    try { const st = fs.statSync(f.abs); size = st.size; mtime = st.mtimeMs; } catch (e) { /* ignore */ }
    return { rel: f.rel, name: f.name.replace(/\.tmj$/i, ''), size, mtime };
  }).sort((a, b) => a.rel.localeCompare(b.rel));
  if (!tsjs.length) return { ok: false, reason: '这个文件夹里没有找到瓦片库（*.tsj，例如 static/tiles/tileset.tsj）' };
  const tsjDefault = tsjs.find((t) => t.name.toLowerCase() === 'tileset.tsj') || tsjs[0];
  let mapsDirDefault = 'static/maps';
  if (!tmjs.some((m) => m.rel.startsWith('static/maps/'))) {
    if (tmjs.length) mapsDirDefault = dirnameRel(tmjs[0].rel);
    else {
      const staticMaps = path.join(absDir, 'static', 'maps');
      const maps = path.join(absDir, 'maps');
      if (fs.existsSync(maps) && fs.statSync(maps).isDirectory()) mapsDirDefault = 'maps';
      else if (!fs.existsSync(staticMaps)) mapsDirDefault = 'maps';
    }
  }
  return {
    ok: true, abs: absDir, tilesets: tsjs, tsjDefault: tsjDefault.rel, tsjDir: dirnameRel(tsjDefault.rel),
    maps: tmjs, mapsDirDefault, registryMobs: extractRegistryMobs(absDir),
  };
}

// 快速判断某目录像不像 assets（给文件夹浏览器打标记用，不递归）
function looksLikeAssets(absDir) {
  try {
    const direct = fs.readdirSync(absDir, { withFileTypes: true });
    if (direct.some((e) => e.isFile() && e.name.toLowerCase().endsWith('.tsj'))) return true;
    for (const sub of ['static/tiles', 'tiles', 'static']) {
      const p = path.join(absDir, sub);
      if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
        const inner = fs.readdirSync(p, { withFileTypes: true });
        if (inner.some((e) => e.isFile() && e.name.toLowerCase().endsWith('.tsj'))) return true;
        for (const d of inner) {
          if (!d.isDirectory()) continue;
          const p2 = path.join(p, d.name);
          try { if (fs.readdirSync(p2).some((f) => f.toLowerCase().endsWith('.tsj'))) return true; } catch (e) { /* ignore */ }
        }
      }
    }
  } catch (e) { /* ignore */ }
  return false;
}

function resolveAssetsDir(dirArg) {
  if (!dirArg) return null;
  return resolveFromRoot(dirArg);
}

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function sendText(res, code, text) {
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}
function readBody(req, limit = 100 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let total = 0;
    req.on('data', (c) => { total += c.length; if (total > limit) { reject(new Error('请求体过大')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleApi(req, res, u) {
  const p = u.pathname;

  if (req.method === 'GET' && p === '/api/editor/info') {
    return sendJson(res, 200, { cwd: relToRoot(ROOT), assets: ARGS.assets || '' });
  }

  // 文件夹浏览器：列子目录（并标记哪些像 assets 文件夹）
  if (req.method === 'GET' && p === '/api/editor/fs') {
    const dirArg = u.searchParams.get('dir') || ARGS.assets || '';
    const abs = dirArg ? resolveFromRoot(dirArg) : ROOT;
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return sendJson(res, 400, { error: '目录不存在：' + dirArg });
    let entries = [];
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch (e) { return sendJson(res, 400, { error: '无法读取目录：' + e.message }); }
    const dirs = [];
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue;
      const full = path.join(abs, e.name);
      dirs.push({ name: e.name, path: relToRoot(full), isAssets: looksLikeAssets(full) });
    }
    dirs.sort((a, b) => (Number(b.isAssets) - Number(a.isAssets)) || a.name.localeCompare(b.name));
    const parent = path.dirname(abs);
    return sendJson(res, 200, {
      path: relToRoot(abs), parent: parent !== abs && isInside(ROOT, parent) ? relToRoot(parent) : null,
      isAssets: looksLikeAssets(abs), dirs: dirs.slice(0, 400),
    });
  }

  // 扫描 assets 文件夹：瓦片库 + 地图列表 + registry 生物名单（含默认 tsj 内容）
  if (req.method === 'GET' && p === '/api/editor/assets') {
    const dirArg = u.searchParams.get('dir') || '';
    const abs = resolveAssetsDir(dirArg);
    if (!abs) return sendJson(res, 400, { error: '缺少 assets 文件夹路径' });
    const scan = scanAssets(abs);
    if (!scan) return sendJson(res, 400, { error: '目录不存在：' + dirArg });
    if (!scan.ok) return sendJson(res, 400, { error: scan.reason });
    let tsj;
    try { tsj = JSON.parse(fs.readFileSync(path.join(abs, scan.tsjDefault), 'utf8')); }
    catch (e) { return sendJson(res, 400, { error: '瓦片库解析失败：' + e.message }); }
    if (!tsj || !Array.isArray(tsj.tiles)) return sendJson(res, 400, { error: '瓦片库缺少 tiles 数组' });
    return sendJson(res, 200, {
      ok: true, dir: dirArg, abs: scan.abs, tilesets: scan.tilesets, tsjRel: scan.tsjDefault, tsjDir: scan.tsjDir, tsj,
      maps: scan.maps, mapsDirDefault: scan.mapsDirDefault, registryMobs: scan.registryMobs,
      assetBase: '/api/editor/asset?dir=' + encodeURIComponent(dirArg) + '&file=',
    });
  }

  // 读取 assets 文件夹里的图片（瓦片 SVG 等）
  if (req.method === 'GET' && p === '/api/editor/asset') {
    const dirArg = u.searchParams.get('dir') || '';
    const file = u.searchParams.get('file') || '';
    const base = resolveAssetsDir(dirArg);
    if (!base) return sendText(res, 400, 'missing dir');
    const abs = path.resolve(base, file);
    if (!isInside(base, abs)) return sendText(res, 403, 'forbidden');
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return sendText(res, 404, 'not found');
    const ext = path.extname(abs).toLowerCase();
    if (!['.svg', '.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) return sendText(res, 403, 'unsupported');
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(abs).pipe(res);
  }

  // 读取 assets 文件夹里的地图 / 文本文件（path 相对 assets 文件夹；也允许绝对路径）
  if (req.method === 'GET' && p === '/api/editor/file') {
    const dirArg = u.searchParams.get('dir') || '';
    const fileArg = u.searchParams.get('path') || '';
    if (!fileArg) return sendJson(res, 400, { error: '缺少 path' });
    let abs;
    if (path.isAbsolute(fileArg)) abs = path.normalize(fileArg);
    else {
      const base = resolveAssetsDir(dirArg);
      if (!base) return sendJson(res, 400, { error: '缺少 assets 文件夹' });
      abs = path.resolve(base, fileArg);
      if (!isInside(base, abs)) return sendJson(res, 403, { error: '路径越出 assets 文件夹' });
    }
    if (!/\.(tmj|json|js|txt)$/i.test(abs)) return sendJson(res, 403, { error: '只能读取 .tmj / .json / .js / .txt' });
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return sendJson(res, 404, { error: '文件不存在：' + fileArg });
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return fs.createReadStream(abs).pipe(res);
  }

  // 保存 tmj：path 相对 assets 文件夹（或绝对路径）；旧文件自动备份 .bak
  if (req.method === 'POST' && p === '/api/editor/save') {
    let body;
    try { body = JSON.parse(await readBody(req)); }
    catch (e) { return sendJson(res, 400, { error: '请求体不是合法 JSON：' + e.message }); }
    const dirArg = String(body.dir || '');
    let target = String(body.path || '').trim();
    const content = String(body.content || '');
    if (!target) return sendJson(res, 400, { error: '缺少保存路径 path' });
    if (!/\.tmj$/i.test(target)) target += '.tmj';
    let abs;
    if (path.isAbsolute(target)) abs = path.normalize(target);
    else {
      const base = resolveAssetsDir(dirArg);
      if (!base) return sendJson(res, 400, { error: '缺少 assets 文件夹' });
      abs = path.resolve(base, target);
      if (!isInside(base, abs)) return sendJson(res, 403, { error: '路径越出 assets 文件夹' });
    }
    try {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      let backup = null;
      if (fs.existsSync(abs)) { backup = abs + '.bak'; try { fs.copyFileSync(abs, backup); } catch (e) { backup = null; } }
      fs.writeFileSync(abs, content, 'utf8');
      const base = resolveAssetsDir(dirArg);
      return sendJson(res, 200, {
        ok: true, path: base && isInside(base, abs) ? toPosix(path.relative(base, abs)) : toPosix(abs),
        backup: backup ? (base && isInside(base, backup) ? toPosix(path.relative(base, backup)) : toPosix(backup)) : null,
        bytes: Buffer.byteLength(content, 'utf8'),
      });
    } catch (e) { return sendJson(res, 500, { error: '写入失败：' + e.message }); }
  }

  return sendJson(res, 404, { error: '未知接口：' + p });
}

function serveStatic(req, res, u) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
  let rel = decodeURIComponent(u.pathname);
  if (rel === '/' || rel === '/map-editor') { res.writeHead(302, { Location: '/map-editor/' }); res.end(); return; }
  let abs = path.resolve(ROOT, '.' + rel);
  if (!isInside(ROOT, abs)) { res.writeHead(403); res.end('forbidden'); return; }
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
    if (!rel.endsWith('/')) { res.writeHead(302, { Location: rel + '/' }); res.end(); return; }
    abs = path.join(abs, 'index.html');
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404 Not Found'); return; }
  const ext = path.extname(abs).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  if (req.method === 'HEAD') { res.end(); return; }
  fs.createReadStream(abs).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname.startsWith('/api/editor/')) return await handleApi(req, res, u);
    return serveStatic(req, res, u);
  } catch (e) {
    console.error('[map-editor] 请求出错', e);
    try { res.writeHead(500); res.end('500'); } catch (e2) { /* ignore */ }
  }
});

server.listen(ARGS.port, ARGS.host, () => {
  console.log('[map-editor] 服务已启动： http://' + (ARGS.host === '0.0.0.0' ? 'localhost' : ARGS.host) + ':' + ARGS.port + '/map-editor/');
  console.log('[map-editor] 通用地图编辑器：启动后在页面里选择一个 assets 文件夹（包含 *.tsj 瓦片库，如 static/tiles/tileset.tsj）' + (ARGS.assets ? '；预填：' + ARGS.assets : ''));
});
