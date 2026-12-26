// render.js — 画布渲染：实际效果 / 黑白碰撞 双模式 + 对象叠加层 + 网格/光标/手柄
//
// 渲染策略：
//   · 屏幕上一格瓦片 >= 14px 时直接画可见区域的格子（每帧只画视口内的，量很小）
//   · 更小的缩放（整图俯瞰）用一张低分辨率合成画布缓存，编辑时只重画受影响的格子
'use strict';
(function () {
  const ME = (window.ME = window.ME || {});
  const R = {};
  let canvas = null, ctx = null, dpr = 1, cssW = 0, cssH = 0;
  const view = { x: 0, y: 0, zoom: 1 };       // 视口左上角的世界坐标（tmj 像素）+ 屏幕像素/世界像素
  const comps = { visual: null, collision: null };
  const COMP_TARGET_PX_PER_WORLD = 0.034;     // 合成画布分辨率：对应「一格瓦片约 17px」的俯瞰档
  const DIRECT_MIN_TILE_PX = 14;
  let lastDoc = null;

  R.view = view;
  R.mode = 'visual';

  R.init = function (el) {
    canvas = el;
    ctx = canvas.getContext('2d');
    R.canvas = canvas;
    R.ctx = ctx;
    const resize = () => {
      dpr = Math.max(1, Math.min(2.5, window.devicePixelRatio || 1));
      cssW = canvas.clientWidth; cssH = canvas.clientHeight;
      canvas.width = Math.max(1, Math.round(cssW * dpr));
      canvas.height = Math.max(1, Math.round(cssH * dpr));
    };
    resize();
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(resize).observe(canvas);
    window.addEventListener('resize', resize);
    R.resize = resize;
  };
  R.cssSize = () => ({ w: cssW, h: cssH });

  R.worldToScreen = (wx, wy) => ({ x: (wx - view.x) * view.zoom, y: (wy - view.y) * view.zoom });
  R.screenToWorld = (sx, sy) => ({ x: view.x + sx / view.zoom, y: view.y + sy / view.zoom });

  R.resetCaches = function () { comps.visual = null; comps.collision = null; lastDoc = null; };

  R.fit = function (doc, pad) {
    if (!doc) return;
    const mw = doc.width * doc.tilewidth, mh = doc.height * doc.tileheight;
    const p = pad == null ? 36 : pad;
    const z = Math.min((cssW - p * 2) / mw, (cssH - p * 2) / mh);
    view.zoom = Math.max(0.004, Math.min(2, z));
    view.x = (mw - cssW / view.zoom) / 2;
    view.y = (mh - cssH / view.zoom) / 2;
  };
  R.fitZoom = function (doc) {
    const mw = doc.width * doc.tilewidth, mh = doc.height * doc.tileheight;
    return Math.min((cssW - 72) / mw, (cssH - 72) / mh);
  };
  R.zoomAt = function (sx, sy, factor, doc) {
    const before = R.screenToWorld(sx, sy);
    const minZ = Math.min(R.fitZoom(doc) * 0.65, 0.2);
    view.zoom = Math.max(minZ, Math.min(2.2, view.zoom * factor));
    const after = R.screenToWorld(sx, sy);
    view.x += before.x - after.x;
    view.y += before.y - after.y;
  };
  R.centerOn = function (wx, wy) {
    view.x = wx - cssW / 2 / view.zoom;
    view.y = wy - cssH / 2 / view.zoom;
  };

  // ---------- 合成画布 ----------
  function makeCompCanvas(doc) {
    // 合成画布的每格像素取【整数】，相邻格多画 1px 重叠：低倍率下不会因为小数坐标/抗锯齿出现黑缝
    const cellPx = Math.max(4, Math.min(20, Math.floor(3000 / Math.max(doc.width, doc.height))));
    const cellPy = Math.max(4, Math.round(cellPx * doc.tileheight / doc.tilewidth));
    const cw = doc.width * cellPx, ch = doc.height * cellPy;
    const cv = document.createElement('canvas');
    cv.width = cw; cv.height = ch;
    return { canvas: cv, ctx: cv.getContext('2d'), scale: cellPx / doc.tilewidth, cellPx, cellPy, W: doc.width, H: doc.height };
  }
  function compKey(mode, doc) { return mode + '|' + doc.width + 'x' + doc.height; }

  function drawCellIntoComp(c, doc, db, mode, tx, ty, comp) {
    const x = tx * comp.cellPx, y = ty * comp.cellPy, s = comp.cellPx, sy = comp.cellPy;
    if (mode === 'collision') {
      c.fillStyle = '#ffffff';
      c.fillRect(x, y, s + 1, sy + 1);
      const cv = ME.COL.cellCanvas(doc, db, tx, ty);
      if (cv) { c.imageSmoothingEnabled = true; c.drawImage(cv, x, y, s + 1, sy + 1); }
      return;
    }
    for (let li = 0; li < doc.stack.length; li++) {
      const layer = doc.stack[li];
      if (layer.kind !== 'tile' || !layer.visible) continue;
      const t = ME.DOC.layerTileAt(doc, db, layer, tx, ty);
      if (!t) continue;
      const cv = db.flippedCanvas(t.tileId, t.flags);
      if (cv) c.drawImage(cv, x, y, s + 1, sy + 1);
    }
  }

  function getComp(doc, db, mode) {
    const key = compKey(mode, doc);
    let comp = comps[mode];
    if (comp && comp.key === key) return comp;
    comp = makeCompCanvas(doc);
    comp.key = key;
    comp.mode = mode;
    const c = comp.ctx;
    if (mode === 'collision') { c.fillStyle = '#ffffff'; c.fillRect(0, 0, comp.canvas.width, comp.canvas.height); }
    for (let ty = 0; ty < doc.height; ty++) {
      for (let tx = 0; tx < doc.width; tx++) drawCellIntoComp(c, doc, db, mode, tx, ty, comp);
    }
    comps[mode] = comp;
    return comp;
  }

  // 编辑了若干瓦片格：合成画布只重画这些格子
  R.invalidateCells = function (doc, db, cells) {
    if (!doc || !db || !cells || !cells.length) return;
    for (const mode of ['visual', 'collision']) {
      const comp = comps[mode];
      if (!comp || comp.key !== compKey(mode, doc)) continue;
      const c = comp.ctx;
      for (const ci of cells) {
        const tx = ci % doc.width, ty = (ci / doc.width) | 0;
        c.clearRect(tx * comp.cellPx, ty * comp.cellPy, comp.cellPx, comp.cellPy);
        drawCellIntoComp(c, doc, db, mode, tx, ty, comp);
      }
    }
  };
  R.invalidateAll = function () { comps.visual = null; comps.collision = null; };

  // ---------- 单个瓦片 ----------
  function drawTile(c, db, tileId, flags, x, y, size, h) {
    const hh = h == null ? size : h;
    if (Math.max(size, hh) <= 300) {
      const cv = db.flippedCanvas(tileId, flags);
      if (cv) c.drawImage(cv, x, y, size + 1, hh + 1);
      return;
    }
    if (Math.abs(hh - size) > 0.5) { size = Math.max(size, hh); }
    // 高倍率：直接用 SVG 矢量绘制（按翻转矩阵变换），保持锐利
    const tile = db.tilesById.get(tileId);
    if (!tile || !tile.img) return;
    const S = 256;
    const tr = (u, v) => {
      if (flags & 4) { const t = u; u = v; v = t; }
      if (flags & 1) u = 1 - u;
      if (flags & 2) v = 1 - v;
      return [u, v];
    };
    const [u0, v0] = tr(0, 0), [u1, v1] = tr(1, 0), [u2, v2] = tr(0, 1);
    const k = size / S;
    c.save();
    c.transform((u1 - u0) * k, (v1 - v0) * k, (u2 - u0) * k, (v2 - v0) * k, x + u0 * size, y + v0 * size);
    c.drawImage(tile.img, 0, 0, S, S);
    c.restore();
  }
  R.drawTile = drawTile;

  // ---------- 对象绘制 ----------
  const COLORS = {
    spawn_mobs: { stroke: '#62d96f', fill: 'rgba(98,217,111,0.13)', text: '#b9f7c0' },
    checkpoint: { stroke: '#58a6ff', fill: 'rgba(88,166,255,0.16)', text: '#b9dcff' },
    respawn_area: { stroke: '#58a6ff', fill: 'rgba(88,166,255,0.09)', text: '#b9dcff' },
    warp: { stroke: '#c58cff', fill: 'rgba(197,140,255,0.95)', text: '#e3ccff' },
    shortcut: { stroke: '#ff5cd0', fill: 'rgba(255,92,208,0.08)', text: '#ffb9ec' },
    spawn_drops: { stroke: '#ffb454', fill: 'rgba(255,180,84,0.12)', text: '#ffe0b0' },
    default: { stroke: '#aab4c3', fill: 'rgba(170,180,195,0.08)', text: '#dfe6ef' },
  };
  function colorsFor(obj) { return COLORS[obj.type] || COLORS.default; }

  // 对象的屏幕外接框（未旋转）
  R.objectRect = function (obj, doc) {
    const zoom = view.zoom;
    if (obj.polygon && obj.polygon.length) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of obj.polygon) {
        const x = obj.x + p.x, y = obj.y + p.y;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
      return { x: (x0 - view.x) * zoom, y: (y0 - view.y) * zoom, w: (x1 - x0) * zoom, h: (y1 - y0) * zoom };
    }
    return { x: (obj.x - view.x) * zoom, y: (obj.y - view.y) * zoom, w: (obj.width || 0) * zoom, h: (obj.height || 0) * zoom };
  };
  R.polygonPoints = function (obj) {
    const zoom = view.zoom;
    return (obj.polygon || []).map((p) => ({ x: (obj.x + p.x - view.x) * zoom, y: (obj.y + p.y - view.y) * zoom }));
  };

  function label(c, text, x, y, color) {
    c.font = '700 11px Ubuntu, "Segoe UI", "Microsoft YaHei", sans-serif';
    c.textAlign = 'left'; c.textBaseline = 'middle';
    c.lineJoin = 'round'; c.lineWidth = 3.2; c.strokeStyle = 'rgba(0,0,0,0.82)';
    c.strokeText(text, x, y);
    c.fillStyle = color || '#ffffff';
    c.fillText(text, x, y);
  }
  R.label = label;

  function objectLabel(obj, layer) {
    const props = ME.DOC.objectProps(obj);
    if (obj.type === 'warp') {
      return (obj.name || '传送门') + (props.map ? ' → ' + props.map : '') + (props.warp_point ? ' · ' + props.warp_point : '');
    }
    if (obj.type === 'checkpoint') return '重生区' + (props.level !== undefined ? ' Lv' + props.level : '');
    if (obj.type === 'spawn_mobs') {
      let s = '生成区';
      if (props.difficulty !== undefined && props.difficulty !== '') s += ' · 难度 ' + props.difficulty;
      if (props.density !== undefined && props.density !== '') s += ' · 密度 ' + props.density;
      if (props.team !== undefined && Number(props.team)) s += ' · 阵营 ' + props.team;
      return s;
    }
    if (obj.type === 'shortcut') return '密道';
    if (obj.type === 'spawn_drops') return '掉落区' + (props.type ? ' · ' + props.type : '');
    return (obj.type || obj.name || '对象') + (obj.name && obj.type ? ' · ' + obj.name : '');
  }

  function drawObject(c, app, layer, obj, selected, hover) {
    const doc = app.doc, db = app.db, zoom = view.zoom;
    const col = colorsFor(obj);
    const showLabel = app.state.showLabels && (doc.tilewidth * zoom >= 10 || selected || hover);
    // 图块对象（img 对象层的 gid 对象）：直接按瓦片贴图画
    if (obj.gid) {
      const t = db.tileFromGid(obj.gid, doc.firstgid);
      const sx = (obj.x - view.x) * zoom, sy = (obj.y - view.y) * zoom;
      const w = (obj.width || 0) * zoom, h = (obj.height || 0) * zoom;
      if (t && w > 0.5 && h > 0.5) {
        c.save();
        const rot = (obj.rotation || 0) * Math.PI / 180;
        if (rot) { c.translate(sx + w / 2, sy + h / 2); c.rotate(rot); c.translate(-sx - w / 2, -sy - h / 2); }
        if (app.state.mode === 'collision') {
          if (app.state.showObjects) {
            c.strokeStyle = selected ? '#ffffff' : 'rgba(90,159,219,0.9)'; c.lineWidth = selected ? 2 : 1.4; c.setLineDash([5, 4]);
            c.strokeRect(sx, sy, w, h); c.setLineDash([]);
          }
        } else {
          if (app.state.showObjects && (selected || hover)) { c.strokeStyle = selected ? '#ffffff' : '#ffd24a'; c.lineWidth = 2; c.strokeRect(sx, sy, w, h); }
          drawTile(c, db, t.tile.id, t.flags, sx, sy, Math.max(w, h));
        }
        c.restore();
      }
      return;
    }
    const isPoint = obj.point || (!obj.polygon && !obj.width && !obj.height && (obj.type === 'warp' || obj.type === 'dev_flower' || obj.type === 'warp_destination' || obj.type === 'rift_location'));
    if (obj.polygon && obj.polygon.length >= 3) {
      const pts = R.polygonPoints(obj);
      c.beginPath();
      for (let i = 0; i < pts.length; i++) { if (i === 0) c.moveTo(pts[i].x, pts[i].y); else c.lineTo(pts[i].x, pts[i].y); }
      c.closePath();
      c.fillStyle = col.fill; c.fill();
      c.lineWidth = selected ? 2.4 : 1.4; c.strokeStyle = selected ? '#ffffff' : col.stroke;
      c.stroke();
      if (showLabel) {
        let cx = 0, cy = 0; for (const p of pts) { cx += p.x; cy += p.y; } cx /= pts.length; cy /= pts.length;
        label(c, objectLabel(obj, layer), cx + 4, cy, col.text);
      }
    } else if (isPoint) {
      const sx = (obj.x - view.x) * zoom, sy = (obj.y - view.y) * zoom;
      const rad = obj.type === 'warp' ? 8 : 6;
      c.beginPath(); c.arc(sx, sy, rad + 2.5, 0, Math.PI * 2); c.fillStyle = 'rgba(0,0,0,0.72)'; c.fill();
      c.beginPath(); c.arc(sx, sy, rad, 0, Math.PI * 2); c.fillStyle = col.stroke; c.fill();
      if (obj.type === 'warp') {
        c.beginPath(); c.arc(sx, sy, rad + 4.5, 0, Math.PI * 2); c.lineWidth = 1.6; c.strokeStyle = selected ? '#ffffff' : 'rgba(197,140,255,0.75)'; c.stroke();
        c.beginPath(); c.arc(sx, sy, 2.6, 0, Math.PI * 2); c.fillStyle = '#1a1226'; c.fill();
      }
      if (selected || hover) { c.beginPath(); c.arc(sx, sy, rad + 6, 0, Math.PI * 2); c.lineWidth = 2; c.strokeStyle = selected ? '#ffffff' : '#ffd24a'; c.stroke(); }
      if (showLabel) label(c, objectLabel(obj, layer), sx + 13, sy - 1, col.text);
    } else {
      const sx = (obj.x - view.x) * zoom, sy = (obj.y - view.y) * zoom;
      const w = (obj.width || 0) * zoom, h = (obj.height || 0) * zoom;
      c.save();
      const rot = (obj.rotation || 0) * Math.PI / 180;
      if (rot) { c.translate(sx + w / 2, sy + h / 2); c.rotate(rot); c.translate(-sx - w / 2, -sy - h / 2); }
      c.fillStyle = col.fill; c.fillRect(sx, sy, w, h);
      c.lineWidth = selected ? 2.4 : 1.4;
      c.strokeStyle = selected ? '#ffffff' : col.stroke;
      if (obj.type === 'shortcut') c.setLineDash([6, 4]);
      c.strokeRect(sx, sy, w, h);
      c.setLineDash([]);
      c.restore();
      if (showLabel) {
        const lx = Math.max(4, Math.min(cssW - 120, sx + 4)), ly = Math.max(10, sy - 8);
        label(c, objectLabel(obj, layer), lx, ly, col.text);
      }
    }
  }

  // 选中对象的手柄位置（屏幕坐标）
  R.objectHandles = function (obj) {
    const zoom = view.zoom;
    if (obj.polygon && obj.polygon.length) {
      return obj.polygon.map((p) => ({ x: (obj.x + p.x - view.x) * zoom, y: (obj.y + p.y - view.y) * zoom }));
    }
    if (obj.point || (obj.type === 'warp' && !obj.width && !obj.height)) return [];
    const sx = (obj.x - view.x) * zoom, sy = (obj.y - view.y) * zoom;
    const w = (obj.width || 0) * zoom, h = (obj.height || 0) * zoom;
    return [{ x: sx, y: sy, corner: 'nw' }, { x: sx + w, y: sy, corner: 'ne' }, { x: sx + w, y: sy + h, corner: 'se' }, { x: sx, y: sy + h, corner: 'sw' }];
  };

  function drawHandles(c, handles, accent) {
    for (const h of handles) {
      c.beginPath(); c.rect(h.x - 4.5, h.y - 4.5, 9, 9);
      c.fillStyle = accent || '#ffffff'; c.fill();
      c.lineWidth = 1.6; c.strokeStyle = '#11141a'; c.stroke();
    }
  }

  // ---------- 主绘制 ----------
  R.draw = function (app) {
    if (!ctx) return;
    const doc = app.doc, db = app.db;
    const st = app.state;
    const mode = st.mode;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    ctx.fillStyle = '#0c0e12';
    ctx.fillRect(0, 0, cssW, cssH);
    if (!doc || !db) return;
    if (lastDoc !== doc) { comps.visual = null; comps.collision = null; lastDoc = doc; }
    const zoom = view.zoom, tw = doc.tilewidth, th = doc.tileheight;
    const mw = doc.width * tw, mh = doc.height * th;
    const tilePx = tw * zoom, tilePy = th * zoom;
    const mx = (0 - view.x) * zoom, my = (0 - view.y) * zoom;

    // 地图底：碰撞模式白底（可通行），实际模式深色底（没铺瓦片的地方）
    ctx.fillStyle = mode === 'collision' ? '#ffffff' : '#171b22';
    ctx.fillRect(mx, my, mw * zoom, mh * zoom);

    const wx0 = view.x, wy0 = view.y, wx1 = view.x + cssW / zoom, wy1 = view.y + cssH / zoom;
    const tx0 = Math.max(0, Math.floor(wx0 / tw)), tx1 = Math.min(doc.width - 1, Math.floor(wx1 / tw));
    const ty0 = Math.max(0, Math.floor(wy0 / th)), ty1 = Math.min(doc.height - 1, Math.floor(wy1 / th));

    if (tilePx >= DIRECT_MIN_TILE_PX) {
      // 屏幕坐标取整到像素、每格多盖 1px：缩小到接近阈值时不会出现 1px 黑缝
      const xAt = (tx) => Math.round((tx * tw - view.x) * zoom);
      const yAt = (ty) => Math.round((ty * th - view.y) * zoom);
      if (mode === 'collision') {
        const smooth = tilePx < 48;
        ctx.imageSmoothingEnabled = smooth;
        for (let ty = ty0; ty <= ty1; ty++) {
          const sy = yAt(ty), sh = Math.max(1, yAt(ty + 1) - sy);
          for (let tx = tx0; tx <= tx1; tx++) {
            const cv = ME.COL.cellCanvas(doc, db, tx, ty);
            if (!cv) continue;
            const sx = xAt(tx), sw = Math.max(1, xAt(tx + 1) - sx);
            ctx.drawImage(cv, sx, sy, sw + 1, sh + 1);
          }
        }
      } else {
        ctx.imageSmoothingEnabled = true;
        for (let li = 0; li < doc.stack.length; li++) {
          const layer = doc.stack[li];
          if (layer.kind !== 'tile' || !layer.visible) continue;
          for (let ty = ty0; ty <= ty1; ty++) {
            const sy = yAt(ty), sh = Math.max(1, yAt(ty + 1) - sy);
            for (let tx = tx0; tx <= tx1; tx++) {
              const t = ME.DOC.layerTileAt(doc, db, layer, tx, ty);
              if (!t) continue;
              const sx = xAt(tx), sw = Math.max(1, xAt(tx + 1) - sx);
              drawTile(ctx, db, t.tileId, t.flags, sx, sy, sw, sh);
            }
          }
        }
      }
    } else {
      const comp = getComp(doc, db, mode);
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(comp.canvas, mx, my, mw * zoom, mh * zoom);
    }

    // ---- 网格 ----
    if (st.showGrid && tilePx >= 9) {
      const isCol = mode === 'collision';
      ctx.lineWidth = 1;
      ctx.strokeStyle = isCol ? 'rgba(0,0,0,0.10)' : 'rgba(255,255,255,0.075)';
      ctx.beginPath();
      if ((doc.editMode || 'tile') === 'offset') {
        // 偏移格模式：网格线画在瓦片中心（格点相对整格偏移半格）
        for (let tx = tx0 - 1; tx <= tx1 + 1; tx++) {
          const x = Math.round(((tx + 0.5) * tw - view.x) * zoom) + 0.5;
          ctx.moveTo(x, Math.max(0, my)); ctx.lineTo(x, Math.min(cssH, my + mh * zoom));
        }
        for (let ty = ty0 - 1; ty <= ty1 + 1; ty++) {
          const y = Math.round(((ty + 0.5) * th - view.y) * zoom) + 0.5;
          ctx.moveTo(Math.max(0, mx), y); ctx.lineTo(Math.min(cssW, mx + mw * zoom), y);
        }
      } else {
        for (let tx = tx0; tx <= tx1 + 1; tx++) {
          const x = Math.round((tx * tw - view.x) * zoom) + 0.5;
          ctx.moveTo(x, Math.max(0, my)); ctx.lineTo(x, Math.min(cssH, my + mh * zoom));
        }
        for (let ty = ty0; ty <= ty1 + 1; ty++) {
          const y = Math.round((ty * th - view.y) * zoom) + 0.5;
          ctx.moveTo(Math.max(0, mx), y); ctx.lineTo(Math.min(cssW, mx + mw * zoom), y);
        }
      }
      ctx.stroke();
    }
    // 地图外框
    ctx.lineWidth = 2; ctx.strokeStyle = 'rgba(255,255,255,0.22)';
    ctx.strokeRect(mx - 1, my - 1, mw * zoom + 2, mh * zoom + 2);

    // ---- 对象叠加层 ----
    const sel = app.getSelObj ? app.getSelObj() : null;
    const hov = app.getHoverObj ? app.getHoverObj() : null;
    for (let li = 0; li < doc.stack.length; li++) {
      const layer = doc.stack[li];
      if (layer.kind !== 'object' || !layer.visible) continue;
      for (let oi = 0; oi < layer.objects.length; oi++) {
        const obj = layer.objects[oi];
        if (!obj.visible && obj.visible !== undefined) continue;
        const isSel = sel && sel.layer === layer && sel.obj === obj;
        const isHov = hov && hov.obj === obj;
        if (!st.showObjects && !obj.gid) continue;
        drawObject(ctx, app, layer, obj, isSel, isHov);
      }
    }
    if (sel && st.showObjects) {
      const handles = R.objectHandles(sel.obj);
      drawHandles(ctx, handles, '#ffffff');
    }

    // ---- 光标 / 工具预览 ----
    drawCursor(app);
  };

  function drawCursor(app) {
    const st = app.state, doc = app.doc, zoom = view.zoom, tw = doc.tilewidth, th = doc.tileheight;
    const cur = app.cursor;
    const accent = st.tool === 'eraser' ? '#ff7b7b' : ((st.tool === 'picker' || st.tool === 'bucket') ? '#ffd24a' : '#7fd4ff');
    // 矩形拖拽预览（矩形工具 / 创建矩形对象）
    if (app.drag && app.drag.rect) {
      const r = app.drag.rect;
      const x0 = Math.min(r.x0, r.x1), x1 = Math.max(r.x0, r.x1), y0 = Math.min(r.y0, r.y1), y1 = Math.max(r.y0, r.y1);
      const sx = (x0 - view.x) * zoom, sy = (y0 - view.y) * zoom, sw = (x1 - x0) * zoom, sh = (y1 - y0) * zoom;
      ctx.fillStyle = app.drag.erase ? 'rgba(255,110,110,0.16)' : 'rgba(127,212,255,0.16)';
      ctx.fillRect(sx, sy, sw, sh);
      ctx.lineWidth = 1.6; ctx.strokeStyle = accent; ctx.setLineDash([6, 4]); ctx.strokeRect(sx + 0.5, sy + 0.5, sw, sh); ctx.setLineDash([]);
    }
    if (!cur || cur.sx == null) return;
    if (st.tool === 'brush' || st.tool === 'eraser' || st.tool === 'rect') {
      const layer = app.getActiveTileLayer ? app.getActiveTileLayer() : null;
      if (!layer || !layer.mat || !layer.visible) return;
      const mat = app.db.materials.get(layer.mat);
      if (!mat) return;
      const role = ME.DOC.matRole(mat);
      const offsetMode = (doc.editMode || 'tile') === 'offset' && ME.DOC.isErodeMat(mat);
      const n = Math.max(1, Math.min(7, st.brushSize | 0));
      const off = (n - 1) >> 1;
      // 光标颜色：地面绿色（抠出地面）/ 墙体蓝色（自动侵蚀）/ 叠层金色 / 橡皮红色
      const fill = st.tool === 'eraser' ? 'rgba(255,110,110,0.18)' : role === 'ground' ? 'rgba(120,230,140,0.16)' : role === 'overlay' ? 'rgba(255,210,74,0.16)' : 'rgba(127,212,255,0.15)';
      const stroke = st.tool === 'eraser' ? '#ff7b7b' : role === 'ground' ? '#8ff0a0' : role === 'overlay' ? '#ffd24a' : '#7fd4ff';
      ctx.save();
      ctx.beginPath();
      ctx.rect((0 - view.x) * zoom, (0 - view.y) * zoom, doc.width * tw * zoom, doc.height * th * zoom);
      ctx.clip();
      if (offsetMode) {
        // 偏移格模式：以瓦片角点为中心的整格大小格子（格点相对整格偏移半格）
        const ocx = Math.round(cur.x / tw), ocy = Math.round(cur.y / th);
        const x0 = ocx - off, y0 = ocy - off;
        for (let dy = 0; dy < n; dy++) for (let dx = 0; dx < n; dx++) {
          const gx = x0 + dx, gy = y0 + dy;
          if (gx < 0 || gy < 0 || gx > doc.width || gy > doc.height) continue;
          const sx = ((gx - 0.5) * tw - view.x) * zoom, sy = ((gy - 0.5) * th - view.y) * zoom;
          ctx.fillStyle = fill;
          ctx.fillRect(sx, sy, tw * zoom + 0.5, th * zoom + 0.5);
        }
        const bx0 = Math.max(0, x0), by0 = Math.max(0, y0), bx1 = Math.min(doc.width, x0 + n), by1 = Math.min(doc.height, y0 + n);
        if (bx1 > bx0 && by1 > by0) {
          const bx = ((bx0 - 0.5) * tw - view.x) * zoom, by = ((by0 - 0.5) * th - view.y) * zoom, bw = (bx1 - bx0) * tw * zoom, bh = (by1 - by0) * th * zoom;
          ctx.lineWidth = 2; ctx.strokeStyle = stroke; ctx.strokeRect(bx + 1, by + 1, bw - 2, bh - 2);
          if (n > 1) {
            const sx = ((ocx - 0.5) * tw - view.x) * zoom, sy = ((ocy - 0.5) * th - view.y) * zoom;
            ctx.lineWidth = 1.4; ctx.strokeStyle = 'rgba(255,255,255,0.78)';
            ctx.strokeRect(sx + 0.5, sy + 0.5, tw * zoom - 1, th * zoom - 1);
          }
        }
      } else {
        const tx = Math.floor(cur.x / tw), ty = Math.floor(cur.y / th);
        if (tx < 0 || ty < 0 || tx >= doc.width || ty >= doc.height) { ctx.restore(); return; }
        const x0 = tx - off, y0 = ty - off;
        for (let dy = 0; dy < n; dy++) for (let dx = 0; dx < n; dx++) {
          const cx2 = x0 + dx, cy2 = y0 + dy;
          if (cx2 < 0 || cy2 < 0 || cx2 >= doc.width || cy2 >= doc.height) continue;
          const sx = (cx2 * tw - view.x) * zoom, sy = (cy2 * th - view.y) * zoom;
          ctx.fillStyle = fill;
          ctx.fillRect(sx, sy, tw * zoom + 0.5, th * zoom + 0.5);
        }
        const cx0 = Math.max(0, x0), cy0 = Math.max(0, y0), cx1 = Math.min(doc.width, x0 + n), cy1 = Math.min(doc.height, y0 + n);
        if (cx1 > cx0 && cy1 > cy0) {
          const bx = (cx0 * tw - view.x) * zoom, by = (cy0 * th - view.y) * zoom, bw = (cx1 - cx0) * tw * zoom, bh = (cy1 - cy0) * th * zoom;
          ctx.lineWidth = 2; ctx.strokeStyle = stroke; ctx.strokeRect(bx + 1, by + 1, bw - 2, bh - 2);
          if (n > 1) {
            const sx = (tx * tw - view.x) * zoom, sy = (ty * th - view.y) * zoom;
            ctx.lineWidth = 1.4; ctx.strokeStyle = 'rgba(255,255,255,0.78)';
            ctx.strokeRect(sx + 0.5, sy + 0.5, tw * zoom - 1, th * zoom - 1);
          }
        }
      }
      ctx.restore();
    } else if (st.tool === 'bucket') {
      const layer = app.getActiveTileLayer ? app.getActiveTileLayer() : null;
      const mat = layer && layer.mat && app.db ? app.db.materials.get(layer.mat) : null;
      const offsetMode = (doc.editMode || 'tile') === 'offset' && mat && ME.DOC.isErodeMat(mat);
      if (offsetMode) {
        const ocx = Math.round(cur.x / tw), ocy = Math.round(cur.y / th);
        if (ocx < 0 || ocy < 0 || ocx > doc.width || ocy > doc.height) return;
        const sx = ((ocx - 0.5) * tw - view.x) * zoom, sy = ((ocy - 0.5) * th - view.y) * zoom;
        ctx.fillStyle = 'rgba(255,210,74,0.22)'; ctx.fillRect(sx, sy, tw * zoom + 0.5, th * zoom + 0.5);
        ctx.lineWidth = 2; ctx.strokeStyle = '#ffd24a'; ctx.setLineDash([5, 4]); ctx.strokeRect(sx + 1, sy + 1, tw * zoom - 2, th * zoom - 2); ctx.setLineDash([]);
      } else {
        const btx = Math.floor(cur.x / tw), bty = Math.floor(cur.y / th);
        if (btx < 0 || bty < 0 || btx >= doc.width || bty >= doc.height) return;
        const sx = (btx * tw - view.x) * zoom, sy = (bty * th - view.y) * zoom;
        ctx.fillStyle = 'rgba(255,210,74,0.30)'; ctx.fillRect(sx, sy, tw * zoom + 0.5, th * zoom + 0.5);
        ctx.lineWidth = 2; ctx.strokeStyle = '#ffd24a'; ctx.strokeRect(sx + 1, sy + 1, tw * zoom - 2, th * zoom - 2);
      }
    } else if (st.tool === 'select' && !app.drag) {
      const h = app.getHoverObj ? app.getHoverObj() : null;
      if (h && h.obj && h.obj.polygon) {
        // 悬停多边形：高亮最近边（提示双击加点）
        if (h.part === 'edge' && h.index != null) {
          const pts = R.polygonPoints(h.obj);
          const a = pts[h.index], b = pts[(h.index + 1) % pts.length];
          if (a && b) {
            ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
            ctx.lineWidth = 3; ctx.strokeStyle = '#ffd24a'; ctx.stroke();
          }
        }
      }
    } else if (st.tool === 'create-point') {
      const tx = Math.floor(cur.x / tw), ty = Math.floor(cur.y / th);
      const cx = ((tx + 0.5) * tw - view.x) * zoom, cy = ((ty + 0.5) * th - view.y) * zoom;
      ctx.beginPath(); ctx.arc(cx, cy, 9, 0, Math.PI * 2);
      ctx.lineWidth = 2; ctx.strokeStyle = accent; ctx.stroke();
      ctx.beginPath(); ctx.moveTo(cx - 14, cy); ctx.lineTo(cx + 14, cy); ctx.moveTo(cx, cy - 14); ctx.lineTo(cx, cy + 14); ctx.stroke();
    } else if (st.tool === 'create-rect') {
      const tx = Math.floor(cur.x / tw), ty = Math.floor(cur.y / th);
      const sx = (tx * tw - view.x) * zoom, sy = (ty * th - view.y) * zoom;
      ctx.lineWidth = 2; ctx.strokeStyle = accent; ctx.setLineDash([5, 4]);
      ctx.strokeRect(sx + 1, sy + 1, tw * zoom - 2, th * zoom - 2); ctx.setLineDash([]);
    }
  }

  ME.Render = R;
})();
