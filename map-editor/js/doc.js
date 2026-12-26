// doc.js — 地图文档模型：tmj 导入/导出、整格绘制、边缘自动侵蚀、油漆桶、撤销快照
//
// 核心模型（整格编辑，不再有四分之一格编辑）：
//   · 每个「材质图层」= 主材质 + 整格占位 grid(W × H) + 每格变体 varTile(W × H)
//     + 原样保留的原始 gid（未改动的格子导出时原样写回，保证打开→导出逐字节一致）
//     + 混合材质/未知瓦片的例外表 extraTiles（如 dirt 层里混着的 anthole 装饰瓦片）。
//   · 材质分两类：
//       - 地面材质（isGroundMat：整格材质 + 带完整图案 15 的部分材质，如草地/沙地/苔草）：
//         整格铺，不侵蚀。画笔「添加地面」= 该格置 1 并清掉它上方的所有图层（从墙体中抠出地面）。
//       - 墙体材质（城堡/泥土/水/树叶…）：整格绘制，渲染/导出时按相邻格自动向内侵蚀：
//         每个象限只保留「自身 + 两个正交邻格 + 对角邻格都是墙」的角（corner 规则），
//         1 格厚的细墙 / 孤立块回退成半格 / 三格 / 整格，不会凭空消失。
//   · 改任意一格都会把该格和 8 邻格标成待重算，邻居的边缘描边自动跟着更新。
'use strict';
(function () {
  const ME = (window.ME = window.ME || {});
  const MOD = 0xFFFFFFFF;
  const clone = (o) => (o === undefined ? undefined : JSON.parse(JSON.stringify(o)));

  // ---------- base64 / gzip ----------
  function bytesToB64(bytes) {
    let s = '';
    const CH = 0x8000;
    for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    return btoa(s);
  }
  function b64ToBytes(str) {
    const bin = atob(str);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  async function pumpBytes(bytes, transform) {
    const stream = new Blob([bytes]).stream().pipeThrough(transform);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  async function decodeLayer(raw) {
    const W = raw.width, H = raw.height, n = W * H;
    const out = new Uint32Array(n);
    if (!raw.data) return out;
    let bytes = b64ToBytes(raw.data);
    const comp = raw.compression || '';
    if (comp === 'gzip') {
      if (typeof DecompressionStream === 'undefined') throw new Error('当前浏览器不支持 gzip 解压');
      bytes = await pumpBytes(bytes, new DecompressionStream('gzip'));
    } else if (comp === 'zlib') {
      if (typeof DecompressionStream === 'undefined') throw new Error('当前浏览器不支持 zlib 解压');
      bytes = await pumpBytes(bytes, new DecompressionStream('deflate'));
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < n; i++) out[i] = view.getUint32(i * 4, true);
    return out;
  }
  async function encodeLayer(gids) {
    const bytes = new Uint8Array(gids.length * 4);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < gids.length; i++) view.setUint32(i * 4, gids[i] >>> 0, true);
    if (typeof CompressionStream === 'undefined') throw new Error('当前浏览器不支持 gzip 压缩');
    const gz = await pumpBytes(bytes, new CompressionStream('gzip'));
    return bytesToB64(gz);
  }

  // ---------- 材质分类 ----------
  // 地面材质：整格铺、不参与边缘侵蚀（整格材质 + 带图案 15 的部分材质：沙地 / 苔草）
  function isGroundMat(mat) {
    if (!mat) return false;
    if (typeof mat.isGround === 'boolean') return mat.isGround;
    return mat.kind === 'full' || (mat.kind === 'partial' && mat.patterns && mat.patterns.has(15));
  }
  // 墙体：整格绘制 + 边缘自动向内侵蚀（quad 材质、树叶/藤蔓等部分图案材质）
  function isWallMat(mat) {
    if (!mat) return false;
    if (typeof mat.isWall === 'boolean') return mat.isWall;
    return !isGroundMat(mat);
  }
  // 叠层：无描边，叠加在最上面，不清除下方（桥 / 装饰图块）
  function isOverlayMat(mat) { return !!(mat && mat.isOverlay); }
  function matRole(mat) {
    if (!mat) return 'wall';
    if (mat.role) return mat.role;
    return isGroundMat(mat) ? 'ground' : (isOverlayMat(mat) ? 'overlay' : 'wall');
  }
  // 某图层在 (tx,ty) 是否被上方可见瓦片层挡住（被挡住的墙体瓦片不跟着邻居重算，保持原样，避免从上层侵蚀边缘里露出来变成残边）
  function isHidden(doc, layer, tx, ty) {
    const cell = ty * doc.width + tx;
    for (let i = doc.stack.length - 1; i >= 0; i--) {
      const l = doc.stack[i];
      if (l === layer) return false;
      if (l.kind !== 'tile' || l.visible === false || !l.mat) continue;
      if (l.grid[cell] || (l.extraTiles && l.extraTiles.has(cell))) return true;
    }
    return false;
  }

  // ---------- 自动描边（边缘向内侵蚀） ----------
  // 图案位：TL=8 TR=4 BR=2 BL=1。
  // 角落规则：某象限保留 ⇔ 自身 + 组成该角的两个正交邻格 + 对角邻格 都是墙（地图外按墙算，图边不侵蚀）。
  // 这正好等价于 Tiled corner wangset 的「四格共角」语义，官方地图 90% 以上的非整格瓦片都符合它。
  function autoPattern(grid, W, H, x, y) {
    const g = (xx, yy) => (xx < 0 || yy < 0 || xx >= W || yy >= H) ? 1 : grid[yy * W + xx];
    const N = g(x, y - 1), E = g(x + 1, y), S = g(x, y + 1), Wg = g(x - 1, y);
    const NE = g(x + 1, y - 1), NW = g(x - 1, y - 1), SE = g(x + 1, y + 1), SW = g(x - 1, y + 1);
    let p = 0;
    if (N && Wg && NW) p |= 8;
    if (N && E && NE) p |= 4;
    if (S && Wg && SW) p |= 1;
    if (S && E && SE) p |= 2;
    if (p) return p;
    // 细墙（1 格厚）/ 孤立块：角落规则会把整块侵蚀没，这里按 4 邻格回退成半格 / 三格 / 整格
    const g0 = (xx, yy) => (xx < 0 || yy < 0 || xx >= W || yy >= H) ? 0 : grid[yy * W + xx];
    const n = g0(x, y - 1), e = g0(x + 1, y), s = g0(x, y + 1), w = g0(x - 1, y);
    const ne = g0(x + 1, y - 1), nw = g0(x - 1, y - 1), se = g0(x + 1, y + 1), sw = g0(x - 1, y + 1);
    const cnt = n + e + s + w;
    if (cnt === 0 || cnt >= 3) return 15;
    if (cnt === 2) {
      if (e && w) return (nw + ne > sw + se) ? 12 : 3;   // 横线：上半 / 下半
      if (n && s) return (nw + sw > ne + se) ? 9 : 6;    // 竖线：左半 / 右半
      if (e && s) return 7;    // 缺左上（连接右 + 下）
      if (s && w) return 11;   // 缺右上（连接下 + 左）
      if (w && n) return 13;   // 缺右下（连接左 + 上）
      return 14;               // n && e：缺左下（连接上 + 右）
    }
    if (e || w) return (nw + ne > sw + se) ? 12 : 3;
    return (nw + sw > ne + se) ? 9 : 6;
  }

  // 取某格最终渲染/碰撞/导出用的瓦片（{tileId, flags} 或 null）
  function layerTileAt(doc, db, layer, tx, ty) {
    const W = doc.width;
    if (tx < 0 || ty < 0 || tx >= W || ty >= doc.height) return null;
    const i = ty * W + tx;
    if (layer.extraTiles.has(i)) {
      const t = db.tileFromGid(layer.extraTiles.get(i), doc.firstgid);
      return t ? { tileId: t.tile.id, flags: t.flags } : null;
    }
    const og = layer.origGid[i];
    if (og !== MOD) {
      if (!og) return null;
      const t = db.tileFromGid(og, doc.firstgid);
      return t ? { tileId: t.tile.id, flags: t.flags } : null;
    }
    if (!layer.mat || !layer.grid[i]) return null;
    const mat = db.materials.get(layer.mat);
    if (!mat) return null;
    const pat = isWallMat(mat) ? autoPattern(layer.grid, W, doc.height, tx, ty) : 15;
    const pick = db.resolve(layer.mat, pat, layer.varTile[i]);
    return pick ? { tileId: pick.tileId, flags: pick.flags } : null;
  }

  // ---------- 导入 ----------
  const TILE_KNOWN = new Set(['id', 'name', 'type', 'width', 'height', 'data', 'compression', 'encoding', 'properties', 'visible']);
  const OBJ_KNOWN = new Set(['id', 'name', 'type', 'visible', 'objects', 'properties']);
  function pickExtra(raw, known) {
    const out = {};
    for (const k of Object.keys(raw)) if (!known.has(k)) out[k] = clone(raw[k]);
    return out;
  }

  async function importTmj(tmj, opts, db) {
    const width = tmj.width | 0, height = tmj.height | 0;
    if (!width || !height) throw new Error('tmj 缺少 width/height');
    const W = width, H = height;
    const tilesets = Array.isArray(tmj.tilesets) ? tmj.tilesets : [];
    const firstgid = (tilesets[0] && tilesets[0].firstgid) || 1;
    const doc = {
      name: opts.name || 'map', path: opts.path || null,
      width: W, height: H,
      tilewidth: tmj.tilewidth || 512, tileheight: tmj.tileheight || 512,
      firstgid, tilesetSource: (tilesets[0] && tilesets[0].source) || '../tiles/tileset.tsj',
      tilesetsRaw: clone(tilesets),
      properties: clone(tmj.properties || []),
      extraTop: {},
      stack: [], nextLayerId: tmj.nextlayerid || 1, nextObjectId: tmj.nextobjectid || 1,
      dirty: false, warnings: [],
    };
    const topKnown = new Set(['width', 'height', 'tilewidth', 'tileheight', 'tilesets', 'properties', 'layers', 'nextlayerid', 'nextobjectid']);
    for (const k of Object.keys(tmj)) if (!topKnown.has(k)) doc.extraTop[k] = clone(tmj[k]);

    let maxLayerId = 0, maxObjId = 0;
    for (const raw of tmj.layers || []) {
      if (raw.id > maxLayerId) maxLayerId = raw.id;
      if (raw.type === 'tilelayer') {
        const gids = await decodeLayer(raw);
        const layer = {
          kind: 'tile', id: raw.id, name: raw.name || 'layer', visible: raw.visible !== false,
          properties: clone(raw.properties || []), extra: pickExtra(raw, TILE_KNOWN), mat: null,
          grid: new Uint8Array(W * H), varTile: new Uint8Array(W * H),
          origGid: new Uint32Array(W * H), extraTiles: new Map(),
        };
        // 主材质 = 出现最多的材质；其它材质 / 未知瓦片进 extraTiles 原样保留
        const infos = new Array(W * H);
        const counts = new Map();
        for (let i = 0; i < W * H; i++) {
          const rawGid = gids[i];
          if (!rawGid) continue;
          const t = db.tileFromGid(rawGid, firstgid);
          if (!t) { infos[i] = { rawGid, unknown: true }; continue; }
          infos[i] = { rawGid, tile: t.tile, mat: t.tile.material };
          counts.set(t.tile.material, (counts.get(t.tile.material) || 0) + 1);
        }
        let primary = null, best = 0;
        for (const [k, c] of counts) if (c > best) { best = c; primary = k; }
        layer.mat = primary;
        for (let i = 0; i < W * H; i++) {
          const info = infos[i];
          if (!info) { layer.origGid[i] = 0; continue; }
          layer.origGid[i] = info.rawGid >>> 0;
          if (info.unknown || info.mat !== primary) { layer.extraTiles.set(i, info.rawGid >>> 0); continue; }
          layer.grid[i] = 1;
          layer.varTile[i] = info.tile.variant;
        }
        doc.stack.push(layer);
      } else if (raw.type === 'objectgroup') {
        const objects = clone(raw.objects || []);
        for (const o of objects) if (o.id > maxObjId) maxObjId = o.id;
        doc.stack.push({
          kind: 'object', id: raw.id, name: raw.name || 'objects', visible: raw.visible !== false,
          properties: clone(raw.properties || []), extra: pickExtra(raw, OBJ_KNOWN), objects,
        });
      } else {
        doc.stack.push({ kind: 'other', id: raw.id || 0, name: raw.name || raw.type || 'layer', raw: clone(raw) });
      }
    }
    doc.nextLayerId = Math.max(doc.nextLayerId || 1, maxLayerId + 1);
    doc.nextObjectId = Math.max(doc.nextObjectId || 1, maxObjId + 1);
    return doc;
  }

  // ---------- 导出 ----------
  function exportCellGid(doc, db, layer, i) {
    if (layer.extraTiles.has(i)) return layer.extraTiles.get(i) >>> 0;
    const og = layer.origGid[i];
    if (og !== MOD) return og >>> 0;
    if (!layer.mat || !layer.grid[i]) return 0;
    const mat = db.materials.get(layer.mat);
    if (!mat) return 0;
    const W = doc.width;
    const tx = i % W, ty = (i / W) | 0;
    const pat = isWallMat(mat) ? autoPattern(layer.grid, W, doc.height, tx, ty) : 15;
    const pick = db.resolve(layer.mat, pat, layer.varTile[i]);
    if (!pick) return 0;
    return (((doc.firstgid + pick.tileId) >>> 0) | db.flipRawBits(pick.flags)) >>> 0;
  }

  async function exportTmj(doc, db) {
    const W = doc.width, H = doc.height;
    const layers = [];
    for (const layer of doc.stack) {
      if (layer.kind === 'tile') {
        const gids = new Uint32Array(W * H);
        for (let i = 0; i < W * H; i++) gids[i] = exportCellGid(doc, db, layer, i);
        const out = {
          id: layer.id, name: layer.name, type: 'tilelayer', width: W, height: H,
          data: await encodeLayer(gids), compression: 'gzip', encoding: 'base64', visible: layer.visible !== false,
        };
        Object.assign(out, clone(layer.extra || {}));
        if (layer.properties && layer.properties.length) out.properties = clone(layer.properties);
        layers.push(out);
      } else if (layer.kind === 'object') {
        const out = { id: layer.id, name: layer.name, type: 'objectgroup', visible: layer.visible !== false };
        Object.assign(out, clone(layer.extra || {}));
        out.objects = clone(layer.objects || []);
        if (layer.properties && layer.properties.length) out.properties = clone(layer.properties);
        layers.push(out);
      } else {
        layers.push(clone(layer.raw));
      }
    }
    const out = {
      class: 'map', compressionlevel: -1, height: H, infinite: false, layers,
      nextlayerid: doc.nextLayerId, nextobjectid: doc.nextObjectId, orientation: 'orthogonal',
      properties: clone(doc.properties || []), renderorder: 'right-down',
      tiledversion: '1.11.2', tileheight: doc.tileheight, tilesets: clone(doc.tilesetsRaw),
      tilewidth: doc.tilewidth, type: 'map', version: '1.11', width: W,
    };
    for (const k of Object.keys(doc.extraTop || {})) out[k] = clone(doc.extraTop[k]);
    out.width = W; out.height = H; out.tilewidth = doc.tilewidth; out.tileheight = doc.tileheight;
    out.layers = layers; out.properties = clone(doc.properties || []); out.tilesets = clone(doc.tilesetsRaw);
    out.nextlayerid = doc.nextLayerId; out.nextobjectid = doc.nextObjectId;
    return out;
  }

  // ---------- 新建 ----------
  function makeTileLayer(doc, name, mat) {
    return {
      kind: 'tile', id: doc.nextLayerId++, name: name || 'layer', visible: true, properties: [], extra: {},
      mat: mat || null, grid: new Uint8Array(doc.width * doc.height), varTile: new Uint8Array(doc.width * doc.height),
      origGid: new Uint32Array(doc.width * doc.height), extraTiles: new Map(),
    };
  }
  function makeObjectLayer(doc, name, objects) {
    return {
      kind: 'object', id: doc.nextLayerId++, name: name || 'objects', visible: true, properties: [], extra: {},
      objects: objects || [],
    };
  }
  // 新图：地板层铺满（在地面材质层下面），墙体层也铺满 —— 整张图初始是实心墙体，
  // 默认选中的是地面材质，直接涂抹就是把地面从墙体里抠出来，边缘自动向内侵蚀。
  function createDoc(opts, db) {
    const W = opts.width | 0, H = opts.height | 0;
    const doc = {
      name: opts.name || 'new_map', path: null, width: W, height: H,
      tilewidth: opts.tilewidth || 512, tileheight: opts.tilewidth || 512,
      firstgid: 1, tilesetSource: opts.tilesetSource || '../tiles/tileset.tsj',
      tilesetsRaw: [{ firstgid: 1, source: opts.tilesetSource || '../tiles/tileset.tsj' }],
      properties: [{ name: 'ghosts', type: 'bool', value: true }],
      extraTop: { class: 'map', compressionlevel: -1, tiledversion: '1.11.2', version: '1.11' },
      stack: [], nextLayerId: 1, nextObjectId: 1, dirty: true, warnings: [],
    };
    const fm = db.materials.get(opts.floorMat);
    const floor = makeTileLayer(doc, opts.floorMat, opts.floorMat);
    floor.grid.fill(1);
    const vars = fm && fm.variants.length ? fm.variants : [0];
    for (let i = 0; i < W * H; i++) floor.varTile[i] = vars[(Math.random() * vars.length) | 0];
    floor.origGid.fill(MOD);
    doc.stack.push(floor);
    if (opts.wallMat && db.materials.has(opts.wallMat)) {
      const wall = makeTileLayer(doc, opts.wallMat, opts.wallMat);
      wall.grid.fill(1);
      wall.origGid.fill(MOD);
      doc.stack.push(wall);
    }
    doc.stack.push(makeObjectLayer(doc, 'mobs'));
    doc.stack.push(makeObjectLayer(doc, 'checkpoints'));
    doc.stack.push(makeObjectLayer(doc, 'warps'));
    return doc;
  }

  // ---------- 整格绘制原语 ----------
  // 改一格后：墙体材质要把自己 + 8 邻格都标成待重算（边缘描边自动跟着变）；地面/叠层不侵蚀，只标自己。
  // 被上层挡住的隐藏瓦片（如城堡底下的泥土）不重算，保持原样对齐，避免从上层侵蚀边缘里露出来成为残边。
  function markAround(doc, layer, tx, ty, out, expand) {
    const W = doc.width, H = doc.height;
    if (!expand) {
      const ci = ty * W + tx;
      layer.origGid[ci] = MOD;
      out.push(ci);
      return;
    }
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const nx = tx + dx, ny = ty + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      if (dx !== 0 || dy !== 0) { if (isHidden(doc, layer, nx, ny)) continue; }
      const ni = ny * W + nx;
      if (layer.extraTiles.has(ni)) continue;
      layer.origGid[ni] = MOD;
      out.push(ni);
    }
  }

  // 整格画 / 擦一个图层的占位：val=1 置 1（可带变体），val=0 清除（也清掉该格的例外瓦片）。
  // 返回受影响的瓦片格数组（墙体含邻格）或 null。
  function paintTile(doc, db, layer, tx, ty, val, variant) {
    if (!layer || layer.kind !== 'tile' || !layer.mat) return null;
    const W = doc.width, H = doc.height;
    if (tx < 0 || ty < 0 || tx >= W || ty >= H) return null;
    const ci = ty * W + tx;
    let changed = false;
    if (val) {
      if (!layer.grid[ci]) { layer.grid[ci] = 1; changed = true; }
      if (variant != null) { const v = variant & 15; if (layer.varTile[ci] !== v) { layer.varTile[ci] = v; changed = true; } }
    } else if (layer.grid[ci]) { layer.grid[ci] = 0; changed = true; }
    const hadExtra = layer.extraTiles.has(ci);
    if (!changed && !hadExtra) return null;
    layer.extraTiles.delete(ci);
    const mat = db ? db.materials.get(layer.mat) : null;
    const dirty = [];
    markAround(doc, layer, tx, ty, dirty, isWallMat(mat));
    // 清掉上层后，下层被挡住的墙体瓦片重新露出来：把它们标成待重算，按当前网格重新侵蚀
    if (!val) {
      for (let i = 0; i < doc.stack.length; i++) {
        const l = doc.stack[i];
        if (l === layer) break;
        if (l.kind !== 'tile' || !l.mat) continue;
        if (!l.grid[ci] && !l.extraTiles.has(ci)) continue;
        const lm = db ? db.materials.get(l.mat) : null;
        if (!isWallMat(lm)) continue;
        if (l.extraTiles.has(ci)) continue;
        if (l.origGid[ci] !== MOD) l.origGid[ci] = MOD;
        dirty.push(ci);
      }
    }
    return dirty;
  }

  // 用当前材质「画」一格（整格）：
  //   · 地面材质：该格置为这种地面（可带变体），并清掉它上方的所有图层 —— 从墙体中抠出地面
  //   · 墙体材质：该格置 1，并清掉同格所有「非地面」图层（上方和下方的其它墙体 / 叠层）—— 旧墙体不再残留在侵蚀边缘里；地面层保留当底板
  //   · 叠层材质（桥 / 装饰，无描边）：只叠加在最上面，只清掉它上方的叠层，不清除下方水体或墙体
  function paintMaterial(doc, db, layer, tx, ty, variant) {
    if (!layer || layer.kind !== 'tile' || !layer.mat) return null;
    const mat = db.materials.get(layer.mat);
    if (!mat) return null;
    const W = doc.width, H = doc.height;
    if (tx < 0 || ty < 0 || tx >= W || ty >= H) return null;
    const ci = ty * W + tx;
    const dirty = new Set();
    const add = (arr) => { if (arr) for (const x of arr) dirty.add(x); };
    add(paintTile(doc, db, layer, tx, ty, 1, variant));
    const idx = doc.stack.indexOf(layer);
    const mode = matRole(mat);
    for (let i = 0; i < doc.stack.length; i++) {
      const l = doc.stack[i];
      if (l === layer || l.kind !== 'tile' || !l.mat) continue;
      const lm = db.materials.get(l.mat);
      if (mode === 'overlay') {
        if (i < idx) continue;                          // 叠层：只清上方
      } else if (mode === 'ground') {
        if (i < idx) continue;                          // 地面：清上方所有图层
      } else {
        if (isGroundMat(lm)) continue;                  // 墙体：清同格所有非地面图层（上方 + 下方）
      }
      if (!l.grid[ci] && !l.extraTiles.has(ci)) continue;
      add(paintTile(doc, db, l, tx, ty, 0, null));
    }
    return dirty.size ? [...dirty] : null;
  }

  function cellHasMaterial(doc, layer, tx, ty) {
    const ci = ty * doc.width + tx;
    return layer.extraTiles.has(ci) || layer.grid[ci] === 1;
  }

  // ---------- 油漆桶（整格：连通同材质区域整体替换） ----------
  // 某格「看起来是什么材质」：最上层可见材质图层在该格有东西（含例外瓦片）就返回它
  function tileProvider(doc, tx, ty) {
    const W = doc.width, cell = ty * W + tx;
    for (let i = doc.stack.length - 1; i >= 0; i--) {
      const l = doc.stack[i];
      if (l.kind !== 'tile' || l.visible === false || !l.mat) continue;
      if (l.extraTiles && l.extraTiles.has(cell)) return { layer: l, key: 'x:' + l.id + ':' + l.extraTiles.get(cell), extra: true };
      if (l.grid[cell]) return { layer: l, key: l.mat };
    }
    return { layer: null, key: '' };
  }

  // 把 (tx,ty) 所在的连通同材质区域（四邻接、整格）一次性换成 activeLayer 的材质：
  //   · 地面：区域里 active 置 1，清掉它上方的所有图层（下方地面保留）
  //   · 墙体：区域里 active 置 1，清掉同格所有非地面图层（旧墙体/叠层，无论在上方还是下方）；地面层保留当底板
  //   · 叠层（桥/装饰）：区域里 active 置 1，只清它上方的叠层，不清除下方水体或墙体
  function bucketFill(doc, db, activeLayer, tx, ty, opts) {
    opts = opts || {};
    if (!activeLayer || activeLayer.kind !== 'tile' || !activeLayer.mat) return null;
    const W = doc.width, H = doc.height;
    if (tx < 0 || ty < 0 || tx >= W || ty >= H) return null;
    const start = tileProvider(doc, tx, ty);
    if (start.key === activeLayer.mat) return { noop: true, region: 0, count: 0, changed: [] };
    const seen = new Uint8Array(W * H);
    const region = [];
    const stack = [ty * W + tx];
    seen[ty * W + tx] = 1;
    while (stack.length) {
      const ci = stack.pop();
      const x = ci % W, y = (ci / W) | 0;
      if (tileProvider(doc, x, y).key !== start.key) continue;
      region.push(ci);
      if (x > 0 && !seen[ci - 1]) { seen[ci - 1] = 1; stack.push(ci - 1); }
      if (x < W - 1 && !seen[ci + 1]) { seen[ci + 1] = 1; stack.push(ci + 1); }
      if (y > 0 && !seen[ci - W]) { seen[ci - W] = 1; stack.push(ci - W); }
      if (y < H - 1 && !seen[ci + W]) { seen[ci + W] = 1; stack.push(ci + W); }
    }
    const activeIdx = doc.stack.indexOf(activeLayer);
    const activeMat = db.materials.get(activeLayer.mat);
    const mode = matRole(activeMat);
    const pickVar = typeof opts.pickVariant === 'function' ? opts.pickVariant : null;
    const dirty = new Set();
    const add = (arr) => { if (arr) for (const ci of arr) dirty.add(ci); };
    let count = 0;
    for (const ci of region) {
      const x = ci % W, y = (ci / W) | 0;
      const v = pickVar ? pickVar() : null;
      const before = activeLayer.grid[ci] + ':' + activeLayer.varTile[ci] + ':' + (activeLayer.extraTiles.has(ci) ? 1 : 0);
      add(paintTile(doc, db, activeLayer, x, y, 1, v));
      const after = activeLayer.grid[ci] + ':' + activeLayer.varTile[ci] + ':' + (activeLayer.extraTiles.has(ci) ? 1 : 0);
      if (before !== after) count++;
      for (let i = 0; i < doc.stack.length; i++) {
        const l = doc.stack[i];
        if (l === activeLayer || l.kind !== 'tile' || !l.mat) continue;
        const lm = db.materials.get(l.mat);
        if (mode === 'overlay') { if (i < activeIdx) continue; }
        else if (mode === 'ground') { if (i < activeIdx) continue; }
        else { if (isGroundMat(lm)) continue; }
        if (!l.grid[ci] && !l.extraTiles.has(ci)) continue;
        add(paintTile(doc, db, l, x, y, 0, null));
        count++;
      }
    }
    return { changed: [...dirty], region: region.length, count };
  }

  // ---------- 属性工具 ----------
  function getProp(holder, name) {
    const list = holder.properties || [];
    for (const p of list) if (p.name === name) return p.value;
    return undefined;
  }
  function setProp(holder, name, value, type) {
    if (!holder.properties) holder.properties = [];
    const list = holder.properties;
    let p = list.find((x) => x.name === name);
    if (!p) {
      if (value === undefined || value === null) return;
      p = { name, type: type || inferType(value), value };
      list.push(p);
    }
    if (value === undefined || value === null) { list.splice(list.indexOf(p), 1); return; }
    p.value = value;
    if (type) p.type = type;
  }
  function inferType(v) {
    if (typeof v === 'boolean') return 'bool';
    if (typeof v === 'number') return Number.isInteger(v) ? 'int' : 'float';
    return 'string';
  }
  function objectProps(obj) {
    const o = {};
    for (const p of obj.properties || []) o[p.name] = p.value;
    return o;
  }

  // ---------- 撤销快照 ----------
  function snapLayer(l) {
    if (l.kind === 'tile') {
      return {
        kind: 'tile', id: l.id, name: l.name, visible: l.visible, properties: clone(l.properties),
        extra: clone(l.extra), mat: l.mat, grid: new Uint8Array(l.grid), varTile: new Uint8Array(l.varTile),
        origGid: new Uint32Array(l.origGid), extraTiles: new Map(l.extraTiles),
      };
    }
    if (l.kind === 'object') {
      return {
        kind: 'object', id: l.id, name: l.name, visible: l.visible, properties: clone(l.properties),
        extra: clone(l.extra), objects: clone(l.objects),
      };
    }
    return { kind: 'other', raw: clone(l.raw) };
  }
  function cloneSnapLayer(l) {
    if (l.kind === 'tile') {
      return {
        kind: 'tile', id: l.id, name: l.name, visible: l.visible, properties: clone(l.properties),
        extra: clone(l.extra), mat: l.mat, grid: new Uint8Array(l.grid), varTile: new Uint8Array(l.varTile),
        origGid: new Uint32Array(l.origGid), extraTiles: new Map(l.extraTiles),
      };
    }
    if (l.kind === 'object') {
      return {
        kind: 'object', id: l.id, name: l.name, visible: l.visible, properties: clone(l.properties),
        extra: clone(l.extra), objects: clone(l.objects),
      };
    }
    return { kind: 'other', raw: clone(l.raw) };
  }
  function snapshotDoc(doc) {
    return {
      name: doc.name, path: doc.path, dirty: doc.dirty,
      properties: clone(doc.properties), nextLayerId: doc.nextLayerId, nextObjectId: doc.nextObjectId,
      stack: doc.stack.map(snapLayer),
    };
  }
  function restoreSnapshot(doc, snap) {
    doc.name = snap.name; doc.path = snap.path; doc.dirty = snap.dirty;
    doc.properties = clone(snap.properties);
    doc.nextLayerId = snap.nextLayerId; doc.nextObjectId = snap.nextObjectId;
    doc.stack = snap.stack.map(cloneSnapLayer);
  }

  ME.DOC = {
    MOD, clone, bytesToB64, b64ToBytes, decodeLayer, encodeLayer,
    isGroundMat, isWallMat, isOverlayMat, matRole, isHidden, autoPattern, layerTileAt, importTmj, exportTmj, exportCellGid,
    createDoc, makeTileLayer, makeObjectLayer,
    paintTile, paintMaterial, cellHasMaterial, tileProvider, bucketFill,
    getProp, setProp, inferType, objectProps,
    snapshotDoc, restoreSnapshot,
  };
})();
