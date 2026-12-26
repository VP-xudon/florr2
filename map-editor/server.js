// map-editor/server.js — florr2 地图编辑器的本地服务（零依赖 Node）
//
// 职责只有三件事：
//   1. 托管编辑器页面（/map-editor/）与项目静态文件（瓦片 SVG 等）；
//   2. 读取「瓦片数据库文件夹」（含 tileset.tsj + 瓦片 SVG）并提供给浏览器；
//   3. 读写 tmj 文件（打开现有地图、保存/覆盖，保存前自动留 .bak）。
//
// 用法：
//   node map-editor/server.js [--port 8091] [--host 127.0.0.1] [--db assets/static/tiles] [--maps assets/static/maps]
// 也可以直接 `node map-editor/server.js --db <数据库文件夹>` 指定默认数据库。
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = { port: 8091, host: '127.0.0.1', db: 'assets/static/tiles', maps: 'assets/static/maps' };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : '');
    if (a === '--port' || a === '-p') out.port = parseInt(next(), 10) || out.port;
    else if (a === '--host') out.host = next() || out.host;
    else if (a === '--db') out.db = next() || out.db;
    else if (a === '--maps') out.maps = next() || out.maps;
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}
const ARGS = parseArgs(process.argv);
if (ARGS.help) {
  console.log('用法: node map-editor/server.js [--port 8091] [--host 127.0.0.1] [--db assets/static/tiles] [--maps assets/static/maps]');
  process.exit(0);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.tsj': 'application/json; charset=utf-8',
  '.tmj': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
};

function resolveFromRoot(p) {
  if (!p) return ROOT;
  return path.isAbsolute(p) ? path.normalize(p) : path.resolve(ROOT, p);
}
function toPosix(p) { return p.split(path.sep).join('/'); }
function relToRoot(abs) {
  const rel = path.relative(ROOT, abs);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? toPosix(rel) : toPosix(abs);
}
function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

// 数据库文件夹：必须含 tileset.tsj（或任意 .tsj）
function inspectDbDir(absDir) {
  try {
    if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) return null;
    const files = fs.readdirSync(absDir);
    const tsj = files.includes('tileset.tsj') ? 'tileset.tsj' : files.find((f) => f.toLowerCase().endsWith('.tsj'));
    if (!tsj) return null;
    return { abs: absDir, tsj };
  } catch (e) { return null; }
}

function listMapsIn(absDir) {
  const out = [];
  try {
    for (const f of fs.readdirSync(absDir)) {
      if (!f.toLowerCase().endsWith('.tmj')) continue;
      const abs = path.join(absDir, f);
      const st = fs.statSync(abs);
      if (!st.isFile()) continue;
      out.push({ name: f.replace(/\.tmj$/i, ''), file: f, path: relToRoot(abs), size: st.size, mtime: st.mtimeMs });
    }
  } catch (e) { /* 目录不存在就返回空 */ }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

function dbCandidates() {
  const cands = [];
  const push = (abs) => {
    const info = inspectDbDir(abs);
    if (!info) return;
    const rel = relToRoot(abs);
    if (!cands.some((c) => c.path === rel)) cands.push({ path: rel, tsj: info.tsj });
  };
  push(resolveFromRoot(ARGS.db));
  push(path.join(ROOT, 'assets', 'static', 'tiles'));
  push(path.join(ROOT, 'map-editor', 'database'));
  return cands;
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function sendText(res, code, text) {
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}
function readBody(req, limit = 80 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleApi(req, res, u) {
  const p = u.pathname;
  if (req.method === 'GET' && p === '/api/editor/info') {
    return sendJson(res, 200, {
      root: ROOT,
      db: ARGS.db,
      mapsDir: relToRoot(resolveFromRoot(ARGS.maps)),
      maps: listMapsIn(resolveFromRoot(ARGS.maps)),
      dbCandidates: dbCandidates(),
    });
  }

  if (req.method === 'GET' && p === '/api/editor/db') {
    const dirArg = u.searchParams.get('dir') || ARGS.db;
    const abs = resolveFromRoot(dirArg);
    const info = inspectDbDir(abs);
    if (!info) return sendJson(res, 400, { error: '这不是有效的瓦片数据库文件夹：目录里没有 tileset.tsj（或 *.tsj）' });
    let tsj;
    try { tsj = JSON.parse(fs.readFileSync(path.join(abs, info.tsj), 'utf8')); }
    catch (e) { return sendJson(res, 400, { error: 'tileset.tsj 解析失败：' + e.message }); }
    if (!tsj || !Array.isArray(tsj.tiles)) return sendJson(res, 400, { error: 'tileset.tsj 缺少 tiles 数组' });
    const dirParam = encodeURIComponent(dirArg);
    return sendJson(res, 200, {
      dir: dirArg,
      abs,
      tsjName: info.tsj,
      tsj,
      assetBase: '/api/editor/asset?dir=' + dirParam + '&file=',
    });
  }

  if (req.method === 'GET' && p === '/api/editor/asset') {
    const dirArg = u.searchParams.get('dir') || ARGS.db;
    const file = u.searchParams.get('file') || '';
    const base = resolveFromRoot(dirArg);
    const abs = path.resolve(base, file);
    if (!isInside(base, abs)) return sendText(res, 403, 'forbidden');
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return sendText(res, 404, 'not found');
    const ext = path.extname(abs).toLowerCase();
    if (!['.svg', '.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) return sendText(res, 403, 'unsupported');
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(abs).pipe(res);
  }

  if (req.method === 'GET' && p === '/api/editor/maps') {
    const dirArg = u.searchParams.get('dir') || ARGS.maps;
    return sendJson(res, 200, { maps: listMapsIn(resolveFromRoot(dirArg)) });
  }

  if (req.method === 'GET' && p === '/api/editor/file') {
    const fileArg = u.searchParams.get('path') || '';
    if (!fileArg) return sendJson(res, 400, { error: '缺少 path' });
    const abs = resolveFromRoot(fileArg);
    if (!/\.(tmj|json)$/i.test(abs)) return sendJson(res, 403, { error: '只能读取 .tmj / .json 文件' });
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return sendJson(res, 404, { error: '文件不存在：' + fileArg });
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return fs.createReadStream(abs).pipe(res);
  }

  if (req.method === 'POST' && p === '/api/editor/save') {
    let body;
    try { body = JSON.parse(await readBody(req)); }
    catch (e) { return sendJson(res, 400, { error: '请求体不是合法 JSON：' + e.message }); }
    let target = String(body.path || '').trim();
    const content = String(body.content || '');
    if (!target) return sendJson(res, 400, { error: '缺少保存路径 path' });
    if (!/\.tmj$/i.test(target)) target += '.tmj';
    const abs = resolveFromRoot(target);
    try {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      let backup = null;
      if (fs.existsSync(abs)) {
        backup = abs + '.bak';
        try { fs.copyFileSync(abs, backup); } catch (e) { backup = null; }
      }
      fs.writeFileSync(abs, content, 'utf8');
      return sendJson(res, 200, { ok: true, path: relToRoot(abs), backup: backup ? relToRoot(backup) : null, bytes: Buffer.byteLength(content, 'utf8') });
    } catch (e) {
      return sendJson(res, 500, { error: '写入失败：' + e.message });
    }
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
  const dbInfo = inspectDbDir(resolveFromRoot(ARGS.db));
  console.log('[map-editor] 服务已启动： http://' + (ARGS.host === '0.0.0.0' ? 'localhost' : ARGS.host) + ':' + ARGS.port + '/map-editor/');
  console.log('[map-editor] 默认瓦片数据库文件夹：' + relToRoot(resolveFromRoot(ARGS.db)) + (dbInfo ? '（tileset.tsj 就绪）' : '（未找到 tileset.tsj，请在页面里指定）'));
  console.log('[map-editor] 地图目录：' + relToRoot(resolveFromRoot(ARGS.maps)));
});
