// collision.js — 黑白碰撞视图的数据层
//
// 与 js/map.js 的 buildCollision() 完全同一口径：
//   · 碰撞多边形取 tileset 每个瓦片 objectgroup 的对象（归一化到瓦片局部 0..1）
//   · 按 Tiled 翻转位逆变换采样点，在 48×48 的细网格（每格 1/48 瓦片）上判断内外
//   · 只有 visible 且 collisions !== false 的瓦片层参与碰撞
// 这样编辑器里看到的黑白块，就是游戏里 solidAtPoint / 移动碰撞用的那张细网格。
'use strict';
(function () {
  const ME = (window.ME = window.ME || {});
  const SUB = 48, Q = 24;
  const maskCache = new Map();   // `${tileId}#${flags}` -> Uint8Array(48*48) | null
  const cellCache = new Map();   // 签名 -> canvas(48×48)

  function reset() { maskCache.clear(); cellCache.clear(); }

  function tileMask(db, tileId, flags) {
    const key = tileId + '#' + flags;
    if (maskCache.has(key)) return maskCache.get(key);
    const tile = db.tilesById.get(tileId);
    let mask = null;
    if (tile && tile.collision && tile.collision.length) {
      mask = new Uint8Array(SUB * SUB);
      const shapes = tile.collision;
      for (let sy = 0; sy < SUB; sy++) {
        for (let sx = 0; sx < SUB; sx++) {
          const [px, py] = db.transformPoint((sx + 0.5) / SUB, (sy + 0.5) / SUB, flags);
          for (let k = 0; k < shapes.length; k++) {
            if (db.pointInPolygon(px, py, shapes[k])) { mask[sy * SUB + sx] = 1; break; }
          }
        }
      }
    }
    maskCache.set(key, mask);
    return mask;
  }

  function layerCollisionsOff(layer) {
    return ME.DOC.getProp(layer, 'collisions') === false;
  }

  // 某格在碰撞视图里的签名：碰撞瓦片列表 + 密道象限位
  function cellSignature(doc, db, tx, ty) {
    let col = '', sec = 0;
    for (let li = 0; li < doc.stack.length; li++) {
      const layer = doc.stack[li];
      if (layer.kind !== 'tile' || !layer.visible) continue;
      const t = ME.DOC.layerTileAt(doc, db, layer, tx, ty);
      if (!t) continue;
      const noCol = layerCollisionsOff(layer);
      const isSecret = layer.name === 'shortcut' || noCol;
      if (!noCol && tileMask(db, t.tileId, t.flags)) col += t.tileId + ':' + t.flags + '|';
      if (isSecret) {
        const tile = db.tilesById.get(t.tileId);
        if (tile) sec |= db.transformMask(tile.mask, t.flags);
      }
    }
    return { col, sec };
  }

  // 48×48 合成小画布：黑=碰撞，灰=密道（贴图是墙但不参与碰撞），透明=可通行
  function cellCanvas(doc, db, tx, ty) {
    const sigObj = cellSignature(doc, db, tx, ty);
    if (!sigObj.col && !sigObj.sec) return null;
    const sig = sigObj.col + '#' + sigObj.sec;
    const hit = cellCache.get(sig);
    if (hit) return hit;
    const masks = [];
    if (sigObj.col) {
      for (const part of sigObj.col.split('|')) {
        if (!part) continue;
        const p = part.split(':');
        const m = tileMask(db, +p[0], +p[1]);
        if (m) masks.push(m);
      }
    }
    const cv = document.createElement('canvas');
    cv.width = cv.height = SUB;
    const c = cv.getContext('2d');
    const img = c.createImageData(SUB, SUB);
    const d = img.data;
    for (let y = 0; y < SUB; y++) {
      for (let x = 0; x < SUB; x++) {
        let solid = false;
        for (let k = 0; k < masks.length; k++) if (masks[k][y * SUB + x]) { solid = true; break; }
        const i = (y * SUB + x) * 4;
        if (solid) { d[i] = 17; d[i + 1] = 17; d[i + 2] = 17; d[i + 3] = 255; }
        else if (sigObj.sec) {
          const bit = y < Q ? (x < Q ? 8 : 4) : (x < Q ? 1 : 2);
          if (sigObj.sec & bit) { d[i] = 148; d[i + 1] = 156; d[i + 2] = 168; d[i + 3] = 255; }
        }
      }
    }
    c.putImageData(img, 0, 0);
    cellCache.set(sig, cv);
    if (cellCache.size > 2600) cellCache.delete(cellCache.keys().next().value);
    return cv;
  }

  // 世界坐标（tmj 像素）是否落在碰撞体里（放传送门/检查点时给提示用）
  function solidAt(doc, db, wx, wy) {
    const tx = Math.floor(wx / doc.tilewidth), ty = Math.floor(wy / doc.tileheight);
    if (tx < 0 || ty < 0 || tx >= doc.width || ty >= doc.height) return true;
    const u = wx / doc.tilewidth - tx, v = wy / doc.tileheight - ty;
    const sx = Math.max(0, Math.min(SUB - 1, Math.floor(u * SUB)));
    const sy = Math.max(0, Math.min(SUB - 1, Math.floor(v * SUB)));
    for (let li = 0; li < doc.stack.length; li++) {
      const layer = doc.stack[li];
      if (layer.kind !== 'tile' || !layer.visible || layerCollisionsOff(layer)) continue;
      const t = ME.DOC.layerTileAt(doc, db, layer, tx, ty);
      if (!t) continue;
      const m = tileMask(db, t.tileId, t.flags);
      if (m && m[sy * SUB + sx]) return true;
    }
    return false;
  }

  ME.COL = { SUB, reset, tileMask, cellSignature, cellCanvas, solidAt, layerCollisionsOff };
})();
