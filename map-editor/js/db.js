// db.js — 瓦片数据库（tileset database folder）解析
//
// 「数据库文件夹」= 一个包含 tileset.tsj 与瓦片图片（SVG）的目录，例如 assets/static/tiles。
// 编辑器完全由它驱动，不写死任何材质清单：
//   · 每张瓦片按文件名解析材质与变体：<材质>[_<形状>][_<变体>].svg（如 castle_tri_0、organic_wall_l_0）
//   · 每个瓦片的「四象限覆盖」优先取 corner wangset 的 wangid；没有 wangset 的瓦片把 SVG 画到
//     小画布上按 alpha 采样（覆盖 > 32% 即算该象限被占据）。
//   · 于是「一个瓦片 = 4 个四分之一格」的模型对任何同格式 tileset 都成立：
//       - 整格材质：所有瓦片都覆盖 4 个象限（草地、沙地、各种地板…），按变体整格铺
//       - 四分之一格材质：拥有全部 13 种非对角图案（墙体类：城堡/泥土/水/小屋…）
//       - 部分材质：只有一部分图案（树叶/海草/藤蔓/沙地边缘…），缺的图案按「最接近」回退
//   · 碰撞多边形直接取 tileset 每个 tile 的 objectgroup（与 js/map.js 的 loadGardenData 同口径）。
'use strict';
(function () {
  const ME = (window.ME = window.ME || {});

  const SHAPE_TOKENS = new Set(['c', 'l', 'r', 't', 'b', 'tl', 'tr', 'bl', 'br', 'tri', 'tli', 'bri', 'bli']);
  const ALL_PATTERNS = [];
  for (let i = 1; i < 16; i++) if (i !== 5 && i !== 10) ALL_PATTERNS.push(i); // 5=TR+BL, 10=TL+BR 是对角图案，任何瓦片都表达不了

  // 图案位：TL=8 TR=4 BR=2 BL=1
  const QUAD_BITS = [[8, 0, 0], [4, 1, 0], [2, 1, 1], [1, 0, 1]];

  const MATERIAL_LABELS = {
    grass: '草地', grass2: '苔草', desert: '沙地', ocean: '海地', pvp: '竞技场地面', hel: '地狱地面',
    dirt: '泥土', dirt2: '碎土', castle: '城堡墙', water: '水', cobblestone: '石板路',
    wood: '木板', worm: '虫巢地面', factory_floor: '工厂地板', pyramid_floor: '金字塔地板',
    sewage: '下水道墙', pyramid_wall: '金字塔墙', grate: '铁格栅', hut: '茅屋墙', organic_wall: '有机墙',
    factory_wall: '工厂墙', bush: '灌木', coral: '珊瑚', scliff: '沙崖', foliage: '树叶', vent: '通风叶',
    seaweed: '海草', vine: '藤蔓', bridge: '桥', anthole: '蚁穴', fire_anthole: '火蚁穴',
    termite_mound: '白蚁丘', sewer_entrance: '下水道入口', sewer_entrance2: '下水道入口2',
    factory_entrance: '工厂入口', factory_exit: '工厂出口', cellar_door: '地窖门', pyramid: '金字塔',
  };
  const LABEL_KEYS = Object.keys(MATERIAL_LABELS).sort((a, b) => b.length - a.length);
  function materialLabel(key) {
    if (MATERIAL_LABELS[key]) return MATERIAL_LABELS[key];
    for (const k of LABEL_KEYS) if (key.indexOf(k) === 0) return MATERIAL_LABELS[k] + key.slice(k.length);
    return key;
  }

  function parseTileName(name) {
    const p = String(name).split('_');
    let variant = 0;
    if (p.length > 1 && /^\d+$/.test(p[p.length - 1])) variant = parseInt(p.pop(), 10);
    let shape = null;
    if (p.length > 1 && SHAPE_TOKENS.has(p[p.length - 1])) shape = p.pop();
    return { material: p.join('_'), shape, variant };
  }

  // 与 js/map.js 的 transformTiledPoint 完全一致（Tiled 翻转位：1=H 2=V 4=D）
  function transformPoint(x, y, flags) {
    if (flags & 4) { const t = x; x = y; y = t; }
    if (flags & 1) x = 1 - x;
    if (flags & 2) y = 1 - y;
    return [x, y];
  }
  // 把「基础四象限图案」按翻转位映射成实际屏幕上的图案
  function transformMask(mask, flags) {
    if (!mask) return 0;
    let out = 0;
    for (const [bit, x0, y0] of QUAD_BITS) {
      if (!(mask & bit)) continue;
      const [x, y] = transformPoint(x0, y0, flags);
      out |= y === 0 ? (x === 0 ? 8 : 4) : (x === 0 ? 1 : 2);
    }
    return out;
  }
  function flipRawBits(flags) {
    let b = 0;
    if (flags & 1) b |= 0x80000000;
    if (flags & 2) b |= 0x40000000;
    if (flags & 4) b |= 0x20000000;
    return b >>> 0;
  }
  function flagsFromRaw(raw) {
    return ((raw & 0x80000000) ? 1 : 0) | ((raw & 0x40000000) ? 2 : 0) | ((raw & 0x20000000) ? 4 : 0);
  }
  function popcount(n) { let c = 0; while (n) { n &= n - 1; c++; } return c; }

  function pointInPolygon(x, y, polygon) {
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      const xi = polygon[i][0], yi = polygon[i][1], xj = polygon[j][0], yj = polygon[j][1];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  // 取一个瓦片在 tileset 里的碰撞多边形（归一化到 0..1 的瓦片局部坐标）
  function parseCollisionShapes(tile, tsj) {
    const objects = tile.objectgroup && tile.objectgroup.objects;
    if (!objects || !objects.length) return null;
    const tw = tsj.tilewidth || 256, th = tsj.tileheight || 256;
    return objects.map((object) => {
      const rotation = (object.rotation || 0) * Math.PI / 180;
      const points = object.polygon
        ? object.polygon.map((pt) => [pt.x, pt.y])
        : [[0, 0], [object.width, 0], [object.width, object.height], [0, object.height]];
      const cos = Math.cos(rotation), sin = Math.sin(rotation);
      return points.map(([x, y]) => {
        const px = (object.x || 0) + x, py = (object.y || 0) + y;
        return [(px * cos - py * sin) / tw, (px * sin + py * cos) / th];
      });
    });
  }

  function loadImage(url) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = url;
    });
  }

  // 把一个瓦片画到 48×48 小画布上：算四象限 alpha 覆盖率 + 平均色
  function sampleTile(img) {
    const N = 48, Q = 24;
    const cv = document.createElement('canvas');
    cv.width = cv.height = N;
    const c = cv.getContext('2d', { willReadFrequently: true });
    c.clearRect(0, 0, N, N);
    try { c.drawImage(img, 0, 0, N, N); } catch (e) { /* ignore */ }
    const data = c.getImageData(0, 0, N, N).data;
    const cov = [0, 0, 0, 0]; // TL TR BL BR
    let r = 0, g = 0, b = 0, n = 0;
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        const i = (y * N + x) * 4;
        if (data[i + 3] > 40) {
          cov[(y < Q ? 0 : 2) + (x < Q ? 0 : 1)]++;
          r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
        }
      }
    }
    const per = Q * Q;
    return {
      cov: cov.map((v) => v / per),
      color: n ? 'rgb(' + Math.round(r / n) + ',' + Math.round(g / n) + ',' + Math.round(b / n) + ')' : '#555',
    };
  }

  // 载入 assets 文件夹（数据库父文件夹）：里面要有瓦片库 *.tsj（如 static/tiles/tileset.tsj），通常还有 *.tmj 地图
  async function loadDatabase(dirArg, onProgress) {
    if (!dirArg) throw new Error('请选择一个 assets 文件夹');
    const resp = await fetch('/api/editor/assets?dir=' + encodeURIComponent(dirArg));
    let meta;
    try { meta = await resp.json(); } catch (e) { throw new Error('assets 接口返回异常'); }
    if (!resp.ok) throw new Error(meta && meta.error ? meta.error : 'assets 文件夹载入失败');
    const tsj = meta.tsj;
    const tiles = Array.isArray(tsj.tiles) ? tsj.tiles.filter((t) => t.image) : [];
    if (!tiles.length) throw new Error('tileset.tsj 里没有任何带 image 的瓦片');

    // corner wangset：基础图案的权威来源（尤其是铁格栅这类细线瓦片，alpha 覆盖太低测不准）
    const wangMask = new Map();
    for (const ws of tsj.wangsets || []) {
      if (ws.type !== 'corner') continue;
      for (const wt of ws.wangtiles || []) {
        const w = wt.wangid || [];
        if (w.length < 8) continue;
        const m = (w[7] ? 8 : 0) | (w[1] ? 4 : 0) | (w[3] ? 2 : 0) | (w[5] ? 1 : 0);
        if (m) wangMask.set(wt.tileid, m);
      }
    }

    const tsjDir = meta.tsjDir || '';
    const joinRel = (a, b) => (a ? a + '/' + b : b);
    const db = {
      dir: meta.dir, abs: meta.abs, assetBase: meta.assetBase, tsj,
      tsjRel: meta.tsjRel || '', tsjDir,
      maps: meta.maps || [], mapsDirDefault: meta.mapsDirDefault || 'static/maps', registryMobs: meta.registryMobs || [],
      tilewidth: tsj.tilewidth || 256, tileheight: tsj.tileheight || 256,
      tilesById: new Map(), tilesByName: new Map(), materials: new Map(), materialList: [],
      _flipCache: new Map(), _swatchCache: new Map(),
      transformPoint, transformMask, flipRawBits, flagsFromRaw, pointInPolygon, popcount,
      materialLabel,
    };

    const total = tiles.length;
    let done = 0;
    const records = await Promise.all(tiles.map(async (t) => {
      const name = String(t.image).replace(/^.*[\\/]/, '').replace(/\.svg$/i, '');
      const url = meta.assetBase + encodeURIComponent(joinRel(tsjDir, t.image));
      const img = await loadImage(url);
      const parsed = parseTileName(name);
      let cov = [0, 0, 0, 0], color = '#555';
      if (img) { const s = sampleTile(img); cov = s.cov; color = s.color; }
      let mask = 0;
      if (wangMask.has(t.id)) mask = wangMask.get(t.id);
      else {
        if (cov[0] > 0.32) mask |= 8;
        if (cov[1] > 0.32) mask |= 4;
        if (cov[3] > 0.32) mask |= 2;
        if (cov[2] > 0.32) mask |= 1;
      }
      done++;
      if (onProgress) onProgress(done, total);
      return {
        id: t.id, name, image: t.image, url, img, variant: parsed.variant, shape: parsed.shape,
        material: parsed.material, mask, cov, color,
        collision: parseCollisionShapes(t, tsj),
        props: t.properties || [],
      };
    }));

    for (const rec of records) {
      db.tilesById.set(rec.id, rec);
      db.tilesByName.set(rec.name, rec);
      let mat = db.materials.get(rec.material);
      if (!mat) {
        mat = {
          key: rec.material, label: materialLabel(rec.material), tiles: [], patterns: new Map(),
          resolve: new Array(16).fill(null), variants: [], kind: 'full', swatchTileId: rec.id,
          color: rec.color, hasCollision: false, fromWang: false,
        };
        db.materials.set(rec.material, mat);
        db.materialList.push(mat);
      }
      mat.tiles.push(rec);
      if (rec.collision) mat.hasCollision = true;
    }

    for (const mat of db.materialList) {
      // 图案表：每个瓦片 × 8 种翻转 → 实际图案
      for (const tile of mat.tiles) {
        for (let flags = 0; flags < 8; flags++) {
          const pat = transformMask(tile.mask, flags);
          if (!pat) continue;
          let list = mat.patterns.get(pat);
          if (!list) { list = []; mat.patterns.set(pat, list); }
          if (!list.some((e) => e.tileId === tile.id && e.flags === flags)) list.push({ tileId: tile.id, flags, variant: tile.variant });
        }
      }
      for (const list of mat.patterns.values()) list.sort((a, b) => (a.flags - b.flags) || (a.tileId - b.tileId));
      const avail = [...mat.patterns.keys()].filter((p) => p !== 0);
      mat.variants = [...new Set(mat.tiles.map((t) => t.variant))].sort((a, b) => a - b);
      mat.maxVariant = Math.max(0, ...mat.variants);
      const complete = ALL_PATTERNS.every((p) => mat.patterns.has(p));
      mat.kind = (avail.length === 1 && avail[0] === 15) ? 'full' : (complete ? 'quad' : 'partial');
      // 材质三类角色 + 是否自动侵蚀描边：
      //   ground 地面：整格铺、不侵蚀；涂抹时清掉上方所有图层（从墙体中抠出地面）
      //   wall   墙体：整格绘制，边缘自动向内侵蚀；涂抹时替换同格其它墙体（保留地面层当底板）
      //   overlay 叠层：叠加在最上面，不清除下方墙体/水体：
      //       · 树叶 / 藤蔓 / 海草 / 通风叶 / 下水道入口2（partial 且无图案 15）：仍按 autoPattern 侵蚀描边（erode=true）
      //       · 桥 / 蚁穴 / 入口 / 地窖门 / 金字塔等（full 且无 covers_everything）：无描边（erode=false）
      // 判定：quad（有全部 13 种图案）→ wall；partial 有图案 15（沙地/苔草）→ ground，否则 → overlay(erode)；
      //       full：瓦片带 covers_everything → 地板 ground，否则 → overlay(无描边)
      const allCover = mat.tiles.every((t) => (t.props || []).some((q) => q.name === 'covers_everything' && (q.value === true || q.value === 'true')));
      let role;
      if (mat.kind === 'quad') role = 'wall';
      else if (mat.kind === 'partial') role = mat.patterns.has(15) ? 'ground' : 'overlay';
      else role = allCover ? 'ground' : 'overlay';
      mat.role = role;
      mat.isGround = role === 'ground';
      mat.isWall = role === 'wall';
      mat.isOverlay = role === 'overlay';
      mat.erode = role === 'wall' || (role === 'overlay' && mat.kind === 'partial');
      // 代表瓦片（画材质色块用）：覆盖最多、flags=0、变体最小
      let best = mat.tiles[0], bestScore = -1;
      for (const t of mat.tiles) {
        const sc = popcount(t.mask) * 100 - t.variant;
        if (sc > bestScore) { bestScore = sc; best = t; }
      }
      mat.swatchTileId = best.id;
      // 每个图案 × 变体 → 最优瓦片+翻转；缺的图案按「最接近」回退（先重叠多，再多覆盖少，再漏覆盖少）
      for (let pat = 1; pat < 16; pat++) {
        let srcPat = pat;
        if (!mat.patterns.has(srcPat)) {
          let bestP = null, bestKey = -Infinity;
          for (const cand of avail) {
            const overlap = popcount(cand & pat), extra = popcount(cand & ~pat), missing = popcount(pat & ~cand);
            const key = overlap * 1000 - extra * 30 - missing;
            if (key > bestKey) { bestKey = key; bestP = cand; }
          }
          srcPat = bestP;
        }
        if (srcPat == null) continue;
        const list = mat.patterns.get(srcPat) || [];
        const row = new Array(16).fill(null);
        for (let v = 0; v < 16; v++) {
          let pick = list.find((e) => e.variant === v);
          if (!pick) pick = list[0];
          if (pick) row[v] = { tileId: pick.tileId, flags: pick.flags, approx: srcPat !== pat, srcPat };
        }
        mat.resolve[pat] = row;
      }
      mat.fromWang = mat.tiles.some((t) => wangMask.has(t.id));
    }

    db.resolve = function (matKey, pat, variant) {
      if (!pat || !matKey) return null;
      const mat = db.materials.get(matKey);
      if (!mat) return null;
      const row = mat.resolve[pat & 15];
      if (!row) return null;
      return row[Math.max(0, Math.min(15, variant | 0))] || row[0] || null;
    };
    db.tileFromGid = function (rawGid, firstgid) {
      const gid = (rawGid & 0x0fffffff) >>> 0;
      if (!gid) return null;
      const tile = db.tilesById.get(gid - (firstgid || 1));
      if (!tile) return null;
      return { tile, flags: flagsFromRaw(rawGid) };
    };
    db.flippedCanvas = function (tileId, flags) {
      const key = tileId + '#' + flags;
      const hit = db._flipCache.get(key);
      if (hit) { db._flipCache.delete(key); db._flipCache.set(key, hit); return hit; }
      const tile = db.tilesById.get(tileId);
      if (!tile || !tile.img) return null;
      const S = 256;
      const cv = document.createElement('canvas');
      cv.width = cv.height = S;
      const c = cv.getContext('2d');
      const tr = (x, y) => {
        if (flags & 4) { const t = x; x = y; y = t; }
        if (flags & 1) x = S - x;
        if (flags & 2) y = S - y;
        return [x, y];
      };
      const [x0, y0] = tr(0, 0), [x1, y1] = tr(S, 0), [x2, y2] = tr(0, S);
      c.setTransform((x1 - x0) / S, (y1 - y0) / S, (x2 - x0) / S, (y2 - y0) / S, x0, y0);
      c.drawImage(tile.img, 0, 0, S, S);
      db._flipCache.set(key, cv);
      if (db._flipCache.size > 420) db._flipCache.delete(db._flipCache.keys().next().value);
      return cv;
    };
    db.swatchCanvas = function (matKey, size) {
      const key = matKey + '@' + size;
      if (db._swatchCache.has(key)) return db._swatchCache.get(key);
      const mat = db.materials.get(matKey);
      const cv = document.createElement('canvas');
      cv.width = cv.height = size;
      const c = cv.getContext('2d');
      c.fillStyle = '#11141a';
      c.fillRect(0, 0, size, size);
      if (mat) {
        const tile = db.tilesById.get(mat.swatchTileId);
        if (tile && tile.img) {
          c.imageSmoothingEnabled = true;
          try { c.drawImage(tile.img, 0, 0, size, size); } catch (e) { /* ignore */ }
        }
      }
      db._swatchCache.set(key, cv);
      return cv;
    };
    db.stats = {
      tiles: records.length, materials: db.materialList.length,
      quad: db.materialList.filter((m) => m.kind === 'quad').length,
      full: db.materialList.filter((m) => m.kind === 'full').length,
      partial: db.materialList.filter((m) => m.kind === 'partial').length,
      missingImages: records.filter((r) => !r.img).length,
    };
    return db;
  }

  ME.DB = { loadDatabase, parseTileName, transformPoint, transformMask, flipRawBits, flagsFromRaw, materialLabel, ALL_PATTERNS };
})();
