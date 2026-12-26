// app.js — 编辑器控制器：状态、工具、输入、撤销/重做、打开/新建/保存/导出
'use strict';
(function () {
  const ME = (window.ME = window.ME || {});
  const DOC = ME.DOC, Render = ME.Render, UI = ME.UI, COL = ME.COL, DB = ME.DB;

  const frame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  const App = {
    doc: null, db: null, info: null,
    view: Render.view,
    cursor: null,
    drag: null,
    state: {
      mode: 'visual', showGrid: true, showObjects: true, showLabels: true, snap: true,
      tool: 'brush', brushSize: 1, variantSel: 'rand',
      selLayerId: null, lastTileLayerId: null, selObj: null, hoverObj: null,
      pendingAdd: null, spaceDown: false, polyPts: null, smart: null,
    },
    undoStack: [], redoStack: [], _pending: null, _rev: 0, _dirtyRender: true,

    // ---------------- 启动 ----------------
    init() {
      Render.init(document.getElementById('view'));
      UI.init(this);
      const cv = Render.canvas;
      cv.addEventListener('pointerdown', (e) => this.onPointerDown(e));
      cv.addEventListener('pointermove', (e) => this.onPointerMove(e));
      cv.addEventListener('pointerup', (e) => this.onPointerUp(e));
      cv.addEventListener('pointercancel', (e) => this.onPointerUp(e));
      cv.addEventListener('pointerleave', () => { this.cursor = null; UI.updateStatus(); this.requestRender(); });
      cv.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
      cv.addEventListener('dblclick', (e) => this.onDblClick(e));
      cv.addEventListener('contextmenu', (e) => e.preventDefault());
      const onWinMove = (e) => { if (this.drag && e.target !== cv) this.onPointerMove(e); };
      const onWinUp = (e) => { if (this.drag && e.target !== cv) this.onPointerUp(e); };
      window.addEventListener('pointermove', onWinMove);
      window.addEventListener('pointerup', onWinUp);
      window.addEventListener('pointercancel', onWinUp);
      window.addEventListener('keydown', (e) => this.onKeyDown(e));
      window.addEventListener('keyup', (e) => this.onKeyUp(e));
      window.addEventListener('blur', () => { this.state.spaceDown = false; UI.renderChrome(); });
      window.addEventListener('beforeunload', (e) => { if (this.doc && this.doc.dirty) { e.preventDefault(); e.returnValue = ''; } });
      const loop = () => {
        if (this._dirtyRender) { this._dirtyRender = false; try { Render.draw(this); } catch (err) { console.error('[render]', err); } }
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
      this.boot();
    },
    async boot() {
      try {
        const resp = await fetch('/api/editor/info');
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        this.info = await resp.json();
        UI.fillStartInfo(this.info);
        UI.showStart(true);
        if (this.info.assets) this.loadDb(this.info.assets);
        return;
      } catch (e) {
        UI.setDbStatus('✗ 无法连接编辑器服务：请先运行 node map-editor/server.js，然后刷新本页', 'err');
      }
      UI.showStart(true);
    },
    requestRender() { this._dirtyRender = true; },

    // ---------------- assets 文件夹（数据库父文件夹） ----------------
    async loadDb(dir) {
      if (!dir) { UI.setDbStatus('请输入或浏览选择一个 assets 文件夹', 'err'); return; }
      UI.setDbStatus('正在扫描 assets 文件夹…');
      try {
        const db = await DB.loadDatabase(dir, (done, total) => UI.setDbStatus('载入瓦片 ' + done + ' / ' + total + '…'));
        this.db = db;
        COL.reset(); Render.resetCaches();
        UI.setDbStatus('正在分析已有地图（提取参数名 / 取值 / 生成区预设）…');
        await new Promise((r) => setTimeout(r, 0));
        this.meta = await this.extractMeta();
        UI.onDbLoaded(db, this.meta);
        if (this.doc) { this.doc = null; this.setDocless(); UI.renderAll(); UI.showStart(true); }
        this.requestRender();
      } catch (e) {
        console.error(e);
        UI.setDbStatus('✗ ' + e.message, 'err');
      }
    },
    // 从 assets 文件夹里已有地图 + registry.js 自动提取：参数名 / 取值、物种、生成区预设等
    async extractMeta() {
      const db = this.db;
      const meta = {
        maps: 0,
        mapPropVals: new Map(), layerPropVals: new Map(), objPropVals: new Map(),
        tileLayerNames: new Map(), objectLayerNames: new Map(), objectTypes: new Map(),
        species: new Map(), speciesList: [], spawnPresets: [], spawnPresetMap: new Map(),
        warpMaps: new Map(), warpPoints: new Map(), checkpointLevels: new Map(),
        registryMobs: db.registryMobs || [],
      };
      const inc = (map, key, n) => { if (key === undefined || key === null || key === '') return; map.set(key, (map.get(key) || 0) + (n || 1)); };
      const addVal = (valMap, name, val) => { let m = valMap.get(name); if (!m) { m = new Map(); valMap.set(name, m); } inc(m, String(val)); };
      const maps = (db.maps || []).slice(0, 80);
      for (const m of maps) {
        let tmj;
        try {
          const r = await fetch('/api/editor/file?dir=' + encodeURIComponent(db.dir) + '&path=' + encodeURIComponent(m.rel));
          if (!r.ok) continue;
          tmj = JSON.parse(await r.text());
        } catch (e) { continue; }
        meta.maps++;
        for (const p of tmj.properties || []) addVal(meta.mapPropVals, p.name, p.value);
        for (const l of tmj.layers || []) {
          if (l.type === 'tilelayer') {
            inc(meta.tileLayerNames, l.name);
            for (const p of l.properties || []) addVal(meta.layerPropVals, p.name, p.value);
          } else if (l.type === 'objectgroup') {
            inc(meta.objectLayerNames, l.name);
            for (const o of l.objects || []) {
              const t = o.type || (o.gid ? 'img' : 'object');
              let info = meta.objectTypes.get(t);
              if (!info) { info = { count: 0, props: new Map() }; meta.objectTypes.set(t, info); }
              info.count++;
              let objVals = meta.objPropVals.get(t);
              if (!objVals) { objVals = new Map(); meta.objPropVals.set(t, objVals); }
              const pr = {};
              for (const p of o.properties || []) {
                pr[p.name] = p.value;
                let pi = info.props.get(p.name);
                if (!pi) { pi = { types: new Set(), values: new Map() }; info.props.set(p.name, pi); }
                pi.types.add(p.type);
                inc(pi.values, String(p.value));
                addVal(objVals, p.name, p.value);
              }
              if (t === 'spawn_mobs') {
                const mobs = String(pr.mobs || '');
                for (const part of mobs.split(/[;\n]+/)) {
                  const tok = part.trim(); if (!tok) continue;
                  const seg = tok.split(':');
                  const sp = (seg[0] || '').trim(); if (!sp) continue;
                  const w = seg.length > 1 ? seg.slice(1).join(':').trim() : '';
                  let si = meta.species.get(sp);
                  if (!si) { si = { count: 0, weights: new Set(), name: '' }; meta.species.set(sp, si); }
                  si.count++;
                  if (w) si.weights.add(w);
                }
                const keys = ['mobs', 'difficulty', 'density', 'extra_spawn_delay', 'team', 'force_rarity', 'max_rarity'];
                const vals = {};
                for (const k of keys) if (pr[k] !== undefined && pr[k] !== '') vals[k] = pr[k];
                if (!vals.mobs) vals.mobs = 'rock:1;';
                const key = JSON.stringify(vals);
                let ps = meta.spawnPresetMap.get(key);
                if (!ps) { ps = { key, values: vals, count: 0 }; meta.spawnPresetMap.set(key, ps); }
                ps.count++;
              } else if (t === 'warp') {
                inc(meta.warpMaps, String(pr.map || ''));
                inc(meta.warpPoints, String(pr.warp_point || ''));
              } else if (t === 'checkpoint' || t === 'respawn_area') {
                if (pr.level !== undefined) inc(meta.checkpointLevels, String(pr.level));
              }
            }
          }
        }
      }
      meta.spawnPresets = [...meta.spawnPresetMap.values()]
        .sort((a, b) => b.count - a.count)
        .slice(0, 40)
        .map((p) => ({ values: p.values, count: p.count, label: this.presetLabel(p.values) }));
      for (const rm of meta.registryMobs) {
        let si = meta.species.get(rm.slug);
        if (!si) { si = { count: 0, weights: new Set(), name: rm.name }; meta.species.set(rm.slug, si); }
        else if (!si.name) si.name = rm.name;
      }
      meta.speciesList = [...meta.species.entries()]
        .map(([slug, v]) => ({ slug, count: v.count, name: v.name || '', weights: [...v.weights] }))
        .sort((a, b) => (b.count - a.count) || ((b.name ? 1 : 0) - (a.name ? 1 : 0)) || a.slug.localeCompare(b.slug));
      // 把 registry 里有但地图里没用过的物种也补进候选（排在后面）
      const seenSp = new Set(meta.speciesList.map((x) => x.slug));
      for (const rm of meta.registryMobs) if (!seenSp.has(rm.slug)) { seenSp.add(rm.slug); meta.speciesList.push({ slug: rm.slug, count: 0, name: rm.name, weights: [] }); }
      meta.propValues = (type, name) => {
        const info = meta.objectTypes.get(type);
        const pi = info && info.props.get(name);
        return pi ? [...pi.values.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]) : [];
      };
      meta.mapPropValues = (name) => { const m = meta.mapPropVals.get(name); return m ? [...m.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]) : []; };
      meta.layerPropValues = (name) => { const m = meta.layerPropVals.get(name); return m ? [...m.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]) : []; };
      meta.objPropValues = (type, name) => { const m = meta.objPropVals.get(type); const mm = m && m.get(name); return mm ? [...mm.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]) : []; };
      meta.mapPropNames = [...meta.mapPropVals.keys()];
      meta.layerPropNames = [...meta.layerPropVals.keys()];
      meta.objPropNames = (type) => { const m = meta.objPropVals.get(type); return m ? [...m.keys()] : []; };
      return meta;
    },
    presetLabel(values) {
      const v = values || {};
      const mobs = String(v.mobs || '').split(/[;\n]+/).map((x) => x.trim()).filter(Boolean);
      let s = mobs.slice(0, 2).join(' ') + (mobs.length > 2 ? ' +' + (mobs.length - 2) : '');
      if (v.difficulty !== undefined) s += ' · 难度 ' + v.difficulty;
      if (v.density !== undefined) s += ' · 密度 ' + v.density;
      if (v.team !== undefined) s += ' · 阵营 ' + v.team;
      if (v.extra_spawn_delay !== undefined) s += ' · 延迟 ' + v.extra_spawn_delay;
      if (v.force_rarity !== undefined) s += ' · 稀有度 ' + v.force_rarity;
      return s || '默认';
    },
    // 新建生成区时用的默认参数：优先从已有地图提取的「简单预设」（物种 ≤2 种且出现最多），否则通用默认
    defaultSpawnValues() {
      const ps = this.meta && this.meta.spawnPresets;
      if (ps && ps.length) {
        const simple = ps.find((p) => String(p.values.mobs || '').split(/[;\n]+/).filter(Boolean).length <= 2);
        return JSON.parse(JSON.stringify((simple || ps[0]).values));
      }
      return { mobs: 'rock:1;', density: 1.4, difficulty: 0 };
    },
    spawnPropsFromValues(values) {
      const v = values || {};
      const num = (x) => { const n = Number(x); return isFinite(n) ? n : 0; };
      const out = [{ name: 'mobs', type: 'string', value: String(v.mobs != null && v.mobs !== '' ? v.mobs : 'rock:1;') }];
      if (v.difficulty !== undefined && v.difficulty !== '') out.push({ name: 'difficulty', type: 'float', value: num(v.difficulty) });
      if (v.density !== undefined && v.density !== '') out.push({ name: 'density', type: 'float', value: num(v.density) });
      if (v.extra_spawn_delay !== undefined && v.extra_spawn_delay !== '') out.push({ name: 'extra_spawn_delay', type: 'float', value: num(v.extra_spawn_delay) });
      if (v.team !== undefined && v.team !== '') out.push({ name: 'team', type: 'int', value: Math.round(num(v.team)) });
      if (v.force_rarity !== undefined && v.force_rarity !== '') out.push({ name: 'force_rarity', type: 'int', value: Math.round(num(v.force_rarity)) });
      if (v.max_rarity !== undefined && v.max_rarity !== '') out.push({ name: 'max_rarity', type: 'int', value: Math.round(num(v.max_rarity)) });
      return out;
    },
    setDocless() {
      this.doc = null; this.undoStack = []; this.redoStack = []; this._pending = null; this.drag = null; this.cursor = null;
      this.state.selLayerId = null; this.state.lastTileLayerId = null; this.state.selObj = null; this.state.hoverObj = null; this.state.pendingAdd = null; this.state.polyPts = null; this.state.smart = null;
    },

    // ---------------- 文档生命周期 ----------------
    setDoc(doc) {
      if (!doc.editMode) doc.editMode = 'tile';
      this.doc = doc;
      this.undoStack = []; this.redoStack = []; this._pending = null; this._rev = 0; this.drag = null; this.cursor = null;
      this.state.selObj = null; this.state.hoverObj = null; this.state.pendingAdd = null;
      COL.reset(); Render.resetCaches();
      // 默认选中「地面材质」图层（最下面的地面层，如草地）：涂抹 = 从墙体中抠出地面
      let def = null, any = null, wall = null;
      for (let i = 0; i < doc.stack.length; i++) {
        const l = doc.stack[i];
        if (l.kind === 'tile' && l.mat) {
          if (!any) any = l;
          if (!def && DOC.isGroundMat(this.db.materials.get(l.mat))) def = l;
        }
      }
      if (!def) {
        for (let i = doc.stack.length - 1; i >= 0; i--) {
          const l = doc.stack[i];
          if (l.kind === 'tile' && l.mat && DOC.getProp(l, 'collisions') !== false) { wall = l; break; }
        }
      }
      def = def || wall || any || doc.stack.find((l) => l.kind === 'tile') || doc.stack[0] || null;
      this.state.selLayerId = def ? def.id : null;
      this.state.lastTileLayerId = def && def.kind === 'tile' ? def.id : null;
      this.state.variantSel = 'rand';
      this.state.brushSize = 1;
      this.state.tool = 'brush'; this.state.mode = 'visual';
      this._rev = 0;
    },
    async openMap(path, name) {
      if (!this.db) { UI.setDbStatus('请先载入数据库文件夹', 'err'); return; }
      if (this.doc && this.doc.dirty && !(await UI.confirmBox('当前地图有未保存的修改，确定打开其它地图吗？'))) return;
      UI.busy('读取地图…'); await frame();
      try {
        const resp = await fetch('/api/editor/file?dir=' + encodeURIComponent(this.db.dir) + '&path=' + encodeURIComponent(path));
        const txt = await resp.text();
        if (!resp.ok) { let msg = txt; try { msg = JSON.parse(txt).error || txt; } catch (e) { /* ignore */ } throw new Error(msg); }
        const tmj = JSON.parse(txt);
        const normPath = String(path).replace(/\\/g, '/');
        const doc = await DOC.importTmj(tmj, { name: name || (normPath.split('/').pop() || '').replace(/\.tmj$/i, ''), path: normPath }, this.db);
        this.setDoc(doc);
        Render.fit(doc);
        UI.busy('生成预览…'); await frame();
        Render.draw(this);
        UI.renderAll(); UI.hideStart(); UI.hideBusy();
        const srcName = String(doc.tilesetSource || '').split('/').pop();
        const dbTsjName = String(this.db.tsjRel || '').split('/').pop();
        if (srcName && dbTsjName && srcName !== dbTsjName) UI.toast('注意：地图引用的 tileset（' + srcName + '）与当前瓦片库（' + dbTsjName + '）文件名不同，仍按 gid 解析', 'err');
        else UI.toast('已打开 ' + doc.name + '（' + doc.width + '×' + doc.height + '，' + doc.stack.length + ' 个图层）', 'ok');
      } catch (e) {
        console.error(e); UI.hideBusy(); UI.toast('打开失败：' + e.message, 'err');
      }
    },
    async newMap(opts) {
      if (!this.db) return;
      if (this.doc && this.doc.dirty && !(await UI.confirmBox('当前地图有未保存的修改，确定新建地图吗？'))) return;
      const W = clamp(opts.width | 0, 4, 220), H = clamp(opts.height | 0, 4, 220);
      const tw = clamp(opts.tilewidth | 0, 128, 1024);
      if (!opts.floorMat || !this.db.materials.has(opts.floorMat)) { UI.toast('请选择主要地板材质', 'err'); return; }
      if (opts.wallMat && !this.db.materials.has(opts.wallMat)) { UI.toast('墙体材质不存在', 'err'); return; }
      if (!DOC.isGroundMat(this.db.materials.get(opts.floorMat))) { UI.toast('主要地板材质必须是地面材质（整格铺）', 'err'); return; }
      UI.busy('创建地图…'); await frame();
      try {
        const name = String(opts.name || 'my_map').replace(/[\\/:*?"<>|]/g, '_');
        const doc = DOC.createDoc({ name, width: W, height: H, tilewidth: tw, floorMat: opts.floorMat, wallMat: opts.wallMat }, this.db);
        doc.tilesetSource = this.computeTilesetRef();
        doc.tilesetsRaw = [{ firstgid: 1, source: doc.tilesetSource }];
        this.setDoc(doc);
        Render.fit(doc);
        await frame();
        Render.draw(this);
        UI.renderAll(); UI.hideStart(); UI.hideBusy();
        UI.toast('已创建新地图 ' + doc.name + '（' + W + '×' + H + '）', 'ok');
      } catch (e) { console.error(e); UI.hideBusy(); UI.toast('创建失败：' + e.message, 'err'); }
    },
    // 计算地图里 tilesets[0].source：从默认地图目录（相对 assets）到瓦片库（相对 assets）的相对路径
    computeTilesetRef() {
      const from = String((this.db && this.db.mapsDirDefault) || 'static/maps').replace(/\\/g, '/').split('/').filter(Boolean);
      const to = String((this.db && this.db.tsjRel) || 'tileset.tsj').replace(/\\/g, '/').split('/').filter(Boolean);
      let i = 0;
      while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
      return '../'.repeat(from.length - i) + to.slice(i).join('/');
    },

    // ---------------- 选择 / 图层 ----------------
    getSelectedLayer() { return this.doc ? this.doc.stack.find((l) => l.id === this.state.selLayerId) || null : null; },
    getActiveTileLayer() {
      if (!this.doc) return null;
      let l = this.doc.stack.find((x) => x.id === this.state.lastTileLayerId);
      if (l && l.kind === 'tile' && l.mat) return l;
      l = this.getSelectedLayer();
      if (l && l.kind === 'tile' && l.mat) return l;
      for (let i = this.doc.stack.length - 1; i >= 0; i--) { const x = this.doc.stack[i]; if (x.kind === 'tile' && x.mat) return x; }
      return null;
    },
    getSelObj() {
      if (!this.doc || !this.state.selObj) return null;
      const layer = this.doc.stack.find((l) => l.id === this.state.selObj.layerId);
      if (!layer || layer.kind !== 'object') return null;
      const obj = layer.objects.find((o) => o.id === this.state.selObj.objId);
      return obj ? { layer, obj } : null;
    },
    getHoverObj() { return this.state.hoverObj || null; },
    selectLayer(id) {
      const layer = this.doc && this.doc.stack.find((l) => l.id === id);
      if (!layer) return;
      this.state.selLayerId = id; this.state.selObj = null; this.state.hoverObj = null;
      if (layer.kind === 'tile' && layer.mat) {
        this.state.lastTileLayerId = id;
        const mat = this.db.materials.get(layer.mat);
        if (this.state.variantSel !== 'rand' && mat && !mat.variants.includes(this.state.variantSel)) this.state.variantSel = 'rand';
      }
      UI.refreshPanels(); this.requestRender();
    },
    selectObject(layer, obj) {
      this.state.selObj = { layerId: layer.id, objId: obj.id };
      this.state.selLayerId = layer.id;
      UI.refreshPanels(); this.requestRender();
    },
    deselectObject() {
      if (!this.state.selObj) return;
      this.state.selObj = null; this.state.hoverObj = null;
      UI.renderInspector(); UI.renderLayers(); this.requestRender();
    },
    validateSelection() {
      if (!this.doc) return;
      if (!this.doc.stack.some((l) => l.id === this.state.selLayerId)) {
        const t = this.doc.stack.find((l) => l.kind === 'tile') || this.doc.stack[0];
        this.state.selLayerId = t ? t.id : null;
      }
      if (!this.getSelObj()) this.state.selObj = null;
      if (!this.doc.stack.some((l) => l.id === this.state.lastTileLayerId)) {
        const l = this.doc.stack.find((x) => x.kind === 'tile' && x.mat);
        this.state.lastTileLayerId = l ? l.id : null;
      }
      if (!this.getActiveTileLayer()) {
        const l = this.doc.stack.find((x) => x.kind === 'tile' && x.mat);
        if (l) this.state.lastTileLayerId = l.id;
      }
    },
    selectMaterial(matKey) {
      const doc = this.doc, db = this.db;
      if (!doc || !db) return;
      const mat = db.materials.get(matKey); if (!mat) return;
      let layer = null;
      for (let i = doc.stack.length - 1; i >= 0; i--) { const l = doc.stack[i]; if (l.kind === 'tile' && l.mat === matKey) { layer = l; break; } }
      if (!layer) {
        this.beginAction();
        layer = DOC.makeTileLayer(doc, matKey, matKey);
        const role = DOC.matRole(mat);
        let idx = -1;
        if (role === 'ground') {
          // 地面层：插在最后一个地面材质图层之后（墙体图层之下），涂抹时才能清掉上面的墙
          for (let i = 0; i < doc.stack.length; i++) {
            const l = doc.stack[i];
            if (l.kind === 'tile' && l.mat && DOC.isGroundMat(db.materials.get(l.mat))) idx = i;
          }
          if (idx < 0) { doc.stack.unshift(layer); idx = -2; }
        } else if (role === 'wall') {
          // 墙体层：插在最后一个「非叠层」瓦片层之后（叠层之下，渲染顺序 地面 < 墙体 < 叠层）
          for (let i = 0; i < doc.stack.length; i++) {
            const l = doc.stack[i];
            if (l.kind === 'tile' && l.mat && !DOC.isOverlayMat(db.materials.get(l.mat))) idx = i;
          }
        } else {
          // 叠层（桥/装饰）：最上面
          for (let i = 0; i < doc.stack.length; i++) if (doc.stack[i].kind === 'tile') idx = i;
        }
        if (idx >= 0) doc.stack.splice(idx + 1, 0, layer);
        this._rev++; doc.dirty = true;
        this.commitAction();
        Render.invalidateAll();
        UI.toast('已新建' + (role === 'ground' ? '地面' : role === 'overlay' ? '叠层（无描边）' : '墙体') + '材质图层「' + mat.label + '」', 'ok');
      }
      this.state.selLayerId = layer.id; this.state.lastTileLayerId = layer.id; this.state.selObj = null; this.state.hoverObj = null;
      if (this.state.variantSel !== 'rand' && !mat.variants.includes(this.state.variantSel)) this.state.variantSel = 'rand';
      if (!['brush', 'eraser', 'rect', 'bucket'].includes(this.state.tool) && !this.state.pendingAdd) this.state.tool = 'brush';
      UI.renderAll(); this.requestRender();
    },
    toggleLayerVisible(id) {
      const layer = this.doc && this.doc.stack.find((l) => l.id === id); if (!layer) return;
      this.beginAction();
      layer.visible = layer.visible === false;
      this._rev++; this.doc.dirty = true;
      Render.invalidateAll();
      this.commitAction(); UI.renderAll(); this.requestRender();
    },
    moveLayer(id, dir) {
      const doc = this.doc; if (!doc) return;
      const i = doc.stack.findIndex((l) => l.id === id); const j = i + dir;
      if (i < 0 || j < 0 || j >= doc.stack.length) return;
      this.beginAction();
      const t = doc.stack[i]; doc.stack[i] = doc.stack[j]; doc.stack[j] = t;
      this._rev++; doc.dirty = true; Render.invalidateAll();
      this.commitAction(); UI.renderAll(); this.requestRender();
    },
    async deleteLayer(id) {
      const doc = this.doc; if (!doc) return;
      const layer = doc.stack.find((l) => l.id === id); if (!layer) return;
      if (layer.kind === 'tile' && doc.stack.filter((l) => l.kind === 'tile').length <= 1) { UI.toast('至少保留一个材质图层', 'err'); return; }
      if (!(await UI.confirmBox('删除图层「' + layer.name + '」？删除后可以用 Ctrl+Z 撤销。'))) return;
      this.beginAction();
      doc.stack.splice(doc.stack.indexOf(layer), 1);
      this._rev++; doc.dirty = true; Render.invalidateAll();
      this.validateSelection(); this.commitAction(); UI.renderAll(); this.requestRender();
    },
    addShortcutLayer() {
      const doc = this.doc, db = this.db; if (!doc || !db) return;
      const has = (k) => db.materials.has(k);
      const matKey = has('foliage') ? 'foliage' : (db.materialList.find((m) => m.kind === 'partial') || db.materialList.find((m) => m.kind === 'quad') || {}).key;
      if (!matKey) { UI.toast('数据库里没有可用材质', 'err'); return; }
      this.beginAction();
      const layer = DOC.makeTileLayer(doc, 'shortcut', matKey);
      DOC.setProp(layer, 'collisions', false, 'bool');
      DOC.setProp(layer, 'force_minimap_collisions', false, 'bool');
      let idx = -1; for (let i = 0; i < doc.stack.length; i++) { const l = doc.stack[i]; if (l.kind === 'tile' && l.mat && !DOC.isOverlayMat(db.materials.get(l.mat))) idx = i; }
      doc.stack.splice(idx + 1, 0, layer);
      this._rev++; doc.dirty = true; Render.invalidateAll();
      this.state.selLayerId = layer.id; this.state.lastTileLayerId = layer.id; this.state.selObj = null;
      if (this.state.variantSel !== 'rand' && !db.materials.get(matKey).variants.includes(this.state.variantSel)) this.state.variantSel = 'rand';
      this.commitAction(); UI.renderAll(); this.requestRender();
      UI.toast('已添加密道贴图层「shortcut」（collisions=false）：用 ' + db.materials.get(matKey).label + ' 绘制，游戏里可穿过', 'ok');
    },
    async addObjectLayer() {
      const doc = this.doc; if (!doc) return;
      let name = await UI.ask({ title: '新建对象图层', desc: '新图层会追加到图层栈最上方，之后可以往里面添加任意对象。', input: true, value: 'objects', okText: '创建' });
      if (name == null) return;
      name = String(name).trim() || 'objects';
      let base = name, n = 2;
      while (doc.stack.some((l) => l.kind === 'object' && l.name === name)) name = base + '_' + (n++);
      this.beginAction();
      const layer = DOC.makeObjectLayer(doc, name);
      doc.stack.push(layer);
      this._rev++; doc.dirty = true;
      this.state.selLayerId = layer.id; this.state.selObj = null;
      this.commitAction(); UI.renderAll(); this.requestRender();
    },
    ensureObjectLayer(name) {
      const doc = this.doc;
      let layer = doc.stack.find((l) => l.kind === 'object' && l.name === name);
      if (!layer) { layer = DOC.makeObjectLayer(doc, name); doc.stack.push(layer); }
      return layer;
    },

    // ---------------- 工具 / 视图 ----------------
    setMode(mode) { if (mode !== 'visual' && mode !== 'collision') return; this.state.mode = mode; UI.renderChrome(); UI.updateStatus(); this.requestRender(); },
    setTool(tool) {
      if (this.state.pendingAdd) { this.state.pendingAdd = null; }
      this._bucketDown = null;
      this.state.tool = tool;
      UI.renderChrome(); UI.updateStatus(); this.requestRender();
    },
    ensureBrushTool() {
      if (this.state.pendingAdd) return;
      if (!['brush', 'eraser', 'rect'].includes(this.state.tool)) this.state.tool = 'brush';
    },
    setBrushSize(n) { this.state.brushSize = Math.max(1, Math.min(7, n | 0)); this.ensureBrushTool(); UI.renderChrome(); UI.updateStatus(); this.requestRender(); },
    isOffsetMode() { return !!this.doc && (this.doc.editMode || 'tile') === 'offset'; },
    isOffsetErode(layer) {
      if (!this.doc || !layer || !layer.mat || !this.isOffsetMode()) return false;
      const mat = this.db.materials.get(layer.mat);
      return !!(mat && DOC.isErodeMat(mat));
    },
    // 整格模式 ⇄ 偏移格模式：互转整格表与 ¼ 格表
    setEditMode(mode) {
      const doc = this.doc; if (!doc || !this.db) return;
      mode = mode === 'offset' ? 'offset' : 'tile';
      if ((doc.editMode || 'tile') === mode) return;
      this.beginAction();
      DOC.switchMode(doc, this.db, mode);
      this._rev++; doc.dirty = true;
      this.drag = null;
      Render.invalidateAll();
      this.commitAction();
      UI.renderAll(); this.requestRender();
      UI.toast(mode === 'offset'
        ? '已切到偏移格模式：格点偏移半格，直接编辑 ¼ 格表（无自动侵蚀）'
        : '已切回整格模式：¼ 格表由整格表自动派生（边缘自动侵蚀）', 'ok');
    },
    // 偏移格笔刷：以角点格 (cx,cy) 为锚点画 N×N 个偏移格
    paintOffsetBrush(cx, cy, val, layer, outCells) {
      const doc = this.doc, db = this.db;
      const n = this.brushSize(), off = (n - 1) >> 1;
      let diag = 0, ok = false;
      for (let dy = 0; dy < n; dy++) for (let dx = 0; dx < n; dx++) {
        const r = DOC.paintOffsetCell(doc, db, layer, cx - off + dx, cy - off + dy, val, outCells);
        if (r === 'diag') diag++; else if (r === 'ok') ok = true;
      }
      if (diag) UI.toast('对角图案（只有左上+右下 / 右上+左下）没有对应瓦片，已跳过 ' + diag + ' 个偏移格');
      return ok;
    },
    setVariant(v) { this.state.variantSel = v; UI.renderVariants(); this.requestRender(); },
    startCreate(kind) {
      if (!this.doc) return;
      this.state.pendingAdd = kind; this.state.selObj = null;
      this.state.tool = kind === 'warp' ? 'create-point' : 'create-rect';
      UI.renderAll(); this.requestRender();
      const tips = {
        spawn: '在地图上拖拽画出生成区（多边形，Esc 取消）',
        checkpoint: '拖拽画出重生 / 复活区域（Esc 取消）',
        warp: '在地图上点击放置传送门（Esc 取消）',
        shortcut: '拖拽画出密道矩形（Esc 取消）',
        generic: '在地图上拖拽创建通用对象（Esc 取消）',
        img: '拖拽放置当前材质代表瓦片作为装饰图块（先在左侧选材质）',
      };
      UI.toast(tips[kind] || '在地图上创建对象');
    },
    cancelCreate() { this.state.pendingAdd = null; if (String(this.state.tool).startsWith('create-')) this.state.tool = 'select'; UI.renderAll(); this.requestRender(); },

    // ---------------- 历史 ----------------
    beginAction() {
      if (!this.doc || this._pending) return;
      this._pending = { snap: DOC.snapshotDoc(this.doc), rev: this._rev };
    },
    commitAction() {
      if (!this._pending) return;
      const p = this._pending; this._pending = null;
      if (this._rev !== p.rev) {
        this.undoStack.push(p.snap);
        if (this.undoStack.length > 60) this.undoStack.shift();
        this.redoStack.length = 0;
        UI.renderChrome();
      }
    },
    canUndo() { return this.undoStack.length > 0; },
    canRedo() { return this.redoStack.length > 0; },
    undo() {
      this.commitAction();
      if (!this.undoStack.length) { UI.toast('没有可撤销的操作'); return; }
      this.redoStack.push(DOC.snapshotDoc(this.doc));
      DOC.restoreSnapshot(this.doc, this.undoStack.pop());
      this._rev++;
      Render.invalidateAll(); this.validateSelection(); UI.renderAll(); this.requestRender();
    },
    redo() {
      this.commitAction();
      if (!this.redoStack.length) { UI.toast('没有可重做的操作'); return; }
      this.undoStack.push(DOC.snapshotDoc(this.doc));
      DOC.restoreSnapshot(this.doc, this.redoStack.pop());
      this._rev++;
      Render.invalidateAll(); this.validateSelection(); UI.renderAll(); this.requestRender();
    },
    touch(opts) {
      opts = opts || {};
      if (!this.doc) return;
      this.doc.dirty = true;
      this._rev++;
      if (opts.invalidate !== false) Render.invalidateAll();
      if (opts.rerender) UI.renderAll(); else { UI.updateDirty(); UI.updateStatus(); }
      this.requestRender();
    },

    // ---------------- 坐标 / 光标 ----------------
    evPos(e) { const r = Render.canvas.getBoundingClientRect(); return { sx: e.clientX - r.left, sy: e.clientY - r.top }; },
    setCursorFromEvent(e) {
      if (!this.doc) { this.cursor = null; return; }
      const p = this.evPos(e);
      const w = Render.screenToWorld(p.sx, p.sy);
      const tw = this.doc.tilewidth, th = this.doc.tileheight;
      this.cursor = { sx: p.sx, sy: p.sy, x: w.x, y: w.y, wx: w.x, wy: w.y, tx: Math.floor(w.x / tw), ty: Math.floor(w.y / th), ox: Math.round(w.x / tw), oy: Math.round(w.y / th) };
    },

    // ---------------- 绘制原语 ----------------
    pickVariant(mat) {
      const vars = mat.variants.length ? mat.variants : [0];
      const v = this.state.variantSel;
      if (v === 'rand' || !vars.includes(v)) return vars[(Math.random() * vars.length) | 0];
      return v;
    },
    // 整格画 / 擦一格：
    //   · 地面材质（草地/沙地…）：不擦除时 = 添加地面 → 该格置为地面材质并清掉上方所有图层（从墙体中抠出地面）
    //   · 墙体材质（城堡/泥土/水…）：不擦除时 = 添加墙体 → 该格置 1；边缘描边由导出/渲染时自动向内侵蚀
    //   · 擦除：清掉当前图层在该格的占位（含例外瓦片），露出下面图层
    paintUnit(tx, ty, erase, layer, outCells) {
      const doc = this.doc, db = this.db;
      if (!doc || !layer || layer.kind !== 'tile' || !layer.mat) return;
      const mat = db.materials.get(layer.mat); if (!mat) return;
      if (tx < 0 || ty < 0 || tx >= doc.width || ty >= doc.height) return;
      let cells = null;
      if (erase) cells = DOC.paintTile(doc, db, layer, tx, ty, 0, null);
      else cells = DOC.paintMaterial(doc, db, layer, tx, ty, this.pickVariant(mat));
      if (cells) for (const ci of cells) outCells.add(ci);
    },
    brushSize() { return Math.max(1, Math.min(7, this.state.brushSize | 0)); },
    // 以 (tx,ty) 为锚点画 N×N 个瓦片（N=1 即单格；偶数尺寸锚点取左上）
    paintBrushUnit(tx, ty, erase, layer, outCells) {
      const n = this.brushSize();
      if (n <= 1) { this.paintUnit(tx, ty, erase, layer, outCells); return; }
      const off = (n - 1) >> 1;
      for (let dy = 0; dy < n; dy++) for (let dx = 0; dx < n; dx++) this.paintUnit(tx - off + dx, ty - off + dy, erase, layer, outCells);
    },
    paintAt(w, erase, layer) {
      const doc = this.doc, db = this.db;
      if (!doc || !layer || layer.kind !== 'tile' || !layer.mat) return false;
      if (!db.materials.get(layer.mat)) return false;
      if (this.isOffsetErode(layer)) {
        const cx = Math.round(w.x / doc.tilewidth), cy = Math.round(w.y / doc.tileheight);
        if (cx < 0 || cy < 0 || cx > doc.width || cy > doc.height) return false;
        const cells = new Set();
        this.paintOffsetBrush(cx, cy, erase ? 0 : 1, layer, cells);
        if (cells.size) { this._rev++; doc.dirty = true; Render.invalidateCells(doc, db, [...cells]); return true; }
        return false;
      }
      const tx = Math.floor(w.x / doc.tilewidth), ty = Math.floor(w.y / doc.tileheight);
      if (tx < 0 || ty < 0 || tx >= doc.width || ty >= doc.height) return false;
      const cells = new Set();
      this.paintBrushUnit(tx, ty, erase, layer, cells);
      if (cells.size) {
        this._rev++; doc.dirty = true;
        Render.invalidateCells(doc, db, [...cells]);
        return true;
      }
      return false;
    },
    strokeTo(w, d) {
      const layer = d.layer; if (!layer || !layer.mat) return;
      const doc = this.doc;
      if (this.isOffsetErode(layer)) {
        const ocx = Math.round(w.x / doc.tilewidth), ocy = Math.round(w.y / doc.tileheight);
        let changed = false;
        if (d.lastU && (d.lastU.x !== ocx || d.lastU.y !== ocy)) {
          const x0 = d.lastU.x, y0 = d.lastU.y, dx = ocx - x0, dy = ocy - y0;
          const steps = Math.max(Math.abs(dx), Math.abs(dy));
          for (let i = 1; i <= steps; i++) {
            const ux = Math.round(x0 + dx * i / steps), uy = Math.round(y0 + dy * i / steps);
            if (this.paintAt({ x: ux * doc.tilewidth, y: uy * doc.tileheight }, d.erase, layer)) changed = true;
          }
        }
        if (this.paintAt(w, d.erase, layer)) changed = true;
        d.lastU = { x: ocx, y: ocy };
        if (changed) { this.requestRender(); UI.updateDirty(); }
        return;
      }
      const cx = Math.floor(w.x / doc.tilewidth), cy = Math.floor(w.y / doc.tileheight);
      let changed = false;
      if (d.lastU && (d.lastU.x !== cx || d.lastU.y !== cy)) {
        const x0 = d.lastU.x, y0 = d.lastU.y, dx = cx - x0, dy = cy - y0;
        const steps = Math.max(Math.abs(dx), Math.abs(dy));
        for (let i = 1; i <= steps; i++) {
          const ux = Math.round(x0 + dx * i / steps), uy = Math.round(y0 + dy * i / steps);
          if (this.paintAt({ x: (ux + 0.5) * doc.tilewidth, y: (uy + 0.5) * doc.tileheight }, d.erase, layer)) changed = true;
        }
      }
      if (this.paintAt(w, d.erase, layer)) changed = true;
      d.lastU = { x: cx, y: cy };
      if (changed) { this.requestRender(); UI.updateDirty(); }
    },
    // 矩形填充（整格）：拖拽范围覆盖到的瓦片整格处理
    applyRect(rect, erase) {
      const layer = this.getActiveTileLayer(); if (!layer || !layer.mat) return;
      const doc = this.doc, db = this.db, mat = db.materials.get(layer.mat); if (!mat) return;
      const tw = doc.tilewidth, th = doc.tileheight;
      let x0 = Math.min(rect.x0, rect.x1), x1 = Math.max(rect.x0, rect.x1), y0 = Math.min(rect.y0, rect.y1), y1 = Math.max(rect.y0, rect.y1);
      if (this.isOffsetErode(layer)) {
        let cx0, cx1, cy0, cy1;
        if (x1 - x0 < tw * 0.2 && y1 - y0 < th * 0.2) { cx0 = cx1 = Math.round(x0 / tw); cy0 = cy1 = Math.round(y0 / th); }
        else { cx0 = Math.ceil(x0 / tw - 0.5); cx1 = Math.floor(x1 / tw + 0.5); cy0 = Math.ceil(y0 / th - 0.5); cy1 = Math.floor(y1 / th + 0.5); }
        cx0 = Math.max(0, cx0); cx1 = Math.min(doc.width, cx1); cy0 = Math.max(0, cy0); cy1 = Math.min(doc.height, cy1);
        const cells = new Set(); let diag = 0;
        for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) {
          const r = DOC.paintOffsetCell(doc, db, layer, cx, cy, erase ? 0 : 1, cells);
          if (r === 'diag') diag++;
        }
        if (diag) UI.toast('对角图案没有对应瓦片，已跳过 ' + diag + ' 个偏移格');
        if (cells.size) { this._rev++; doc.dirty = true; Render.invalidateCells(doc, db, [...cells]); this.requestRender(); }
        return;
      }
      if (x1 - x0 < 1e-6) x1 = x0 + tw * 0.5;
      if (y1 - y0 < 1e-6) y1 = y0 + th * 0.5;
      const tx0 = Math.max(0, Math.floor(x0 / tw)), tx1 = Math.min(doc.width - 1, Math.floor((x1 - 1e-6) / tw));
      const ty0 = Math.max(0, Math.floor(y0 / th)), ty1 = Math.min(doc.height - 1, Math.floor((y1 - 1e-6) / th));
      const cells = new Set();
      for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
        let c;
        if (erase) c = DOC.paintTile(doc, db, layer, tx, ty, 0, null);
        else c = DOC.paintMaterial(doc, db, layer, tx, ty, this.pickVariant(mat));
        if (c) for (const ci of c) cells.add(ci);
      }
      if (cells.size) { this._rev++; doc.dirty = true; Render.invalidateCells(doc, db, [...cells]); this.requestRender(); }
    },
    pickAt(w) {
      const doc = this.doc, db = this.db; if (!doc) return;
      const tw = doc.tilewidth, th = doc.tileheight;
      const tx = Math.floor(w.x / tw), ty = Math.floor(w.y / th);
      if (tx < 0 || ty < 0 || tx >= doc.width || ty >= doc.height) return;
      const ci = ty * doc.width + tx;
      const lx = w.x / tw - tx, ly = w.y / th - ty;
      const bit = ly < 0.5 ? (lx < 0.5 ? 8 : 4) : (lx < 0.5 ? 1 : 2);
      const offsetMode = this.isOffsetMode();
      for (let li = doc.stack.length - 1; li >= 0; li--) {
        const layer = doc.stack[li];
        if (layer.kind !== 'tile' || layer.visible === false || !layer.mat) continue;
        const mat = db.materials.get(layer.mat); if (!mat) continue;
        let hit;
        if (layer.extraTiles.has(ci)) hit = true;
        else if (offsetMode && DOC.isErodeMat(mat)) hit = (layer.pat[ci] & bit) !== 0;
        else hit = DOC.cellHasMaterial(doc, layer, tx, ty);
        if (!hit) continue;
        this.state.selLayerId = layer.id; this.state.lastTileLayerId = layer.id; this.state.selObj = null; this.state.hoverObj = null;
        const v = layer.varTile[ci];
        this.state.variantSel = mat.variants.length > 1 && mat.variants.includes(v) ? v : 'rand';
        if (!['brush', 'eraser', 'rect', 'bucket'].includes(this.state.tool) && !this.state.pendingAdd) this.state.tool = 'brush';
        UI.renderAll(); this.requestRender();
        UI.toast('已吸取：' + mat.label + '（' + (DOC.matRole(mat) === 'ground' ? '地面' : DOC.matRole(mat) === 'overlay' ? '叠层' : '墙体') + '）· 图层「' + layer.name + '」');
        return;
      }
      UI.toast('这里没有可吸取的材质');
    },
    // 油漆桶：把光标处连通的同材质区域（整格、四邻接）一次性换成当前材质
    bucketAt(w) {
      const doc = this.doc, db = this.db; if (!doc) return;
      const layer = this.getActiveTileLayer();
      if (!layer || !layer.mat) { UI.toast('先在左侧材质面板选一个材质（或选中一个材质图层）', 'err'); return; }
      if (layer.visible === false) { UI.toast('当前材质图层被隐藏了，先点图层旁的 👁 显示它', 'err'); return; }
      const mat = db.materials.get(layer.mat); if (!mat) return;
      if (this.isOffsetMode() && DOC.isErodeMat(mat)) { UI.toast('偏移格模式直接编辑 ¼ 格表：请用画笔 / 矩形 / 橡皮；油漆桶只在整格模式下可用', 'err'); return; }
      const tw = doc.tilewidth, th = doc.tileheight;
      const tx = Math.floor(w.x / tw), ty = Math.floor(w.y / th);
      if (tx < 0 || ty < 0 || tx >= doc.width || ty >= doc.height) return;
      const start = DOC.tileProvider(doc, tx, ty);
      if (start.key === layer.mat) { UI.toast('这一片已经是「' + mat.label + '」了'); return; }
      this.beginAction();
      const res = DOC.bucketFill(doc, db, layer, tx, ty, { pickVariant: () => this.pickVariant(mat) });
      if (!res || res.noop || !res.changed.length) { this._pending = null; return; }
      this._rev++; doc.dirty = true;
      Render.invalidateCells(doc, db, res.changed);
      this.commitAction(); UI.refreshPanels(); this.requestRender();
      const fromLabel = start.key ? (start.extra ? '装饰瓦片' : ((db.materials.get(start.key) || {}).label || start.key)) : '空地';
      UI.toast('油漆桶：' + fromLabel + ' → ' + mat.label + '（' + res.region + ' 个瓦片，可 Ctrl+Z 撤销）', 'ok');
    },

    // ---------------- 对象命中 / 移动 ----------------
    isPointObj(obj) { return !!obj.point || (!obj.polygon && !obj.width && !obj.height && !obj.gid); },
    hitTestObject(sx, sy) {
      const doc = this.doc, db = this.db; if (!doc) return null;
      const w = Render.screenToWorld(sx, sy), zoom = this.view.zoom;
      const TOL = 7 / zoom;
      for (let li = doc.stack.length - 1; li >= 0; li--) {
        const layer = doc.stack[li];
        if (layer.kind !== 'object' || layer.visible === false) continue;
        for (let oi = layer.objects.length - 1; oi >= 0; oi--) {
          const obj = layer.objects[oi];
          if (obj.visible === false) continue;
          if (obj.polygon && obj.polygon.length >= 3) {
            const pts = obj.polygon;
            for (let i = 0; i < pts.length; i++) {
              if (Math.hypot(obj.x + pts[i].x - w.x, obj.y + pts[i].y - w.y) <= 9 / zoom) return { layer, obj, part: 'vertex', index: i };
            }
            for (let i = 0; i < pts.length; i++) {
              const a = pts[i], b = pts[(i + 1) % pts.length];
              const ax = obj.x + a.x, ay = obj.y + a.y, bx = obj.x + b.x, by = obj.y + b.y;
              const dx = bx - ax, dy = by - ay;
              const len2 = dx * dx + dy * dy || 1;
              const t = clamp(((w.x - ax) * dx + (w.y - ay) * dy) / len2, 0, 1);
              if (Math.hypot(ax + dx * t - w.x, ay + dy * t - w.y) <= TOL) return { layer, obj, part: 'edge', index: i };
            }
            const absPoly = pts.map((p) => [obj.x + p.x, obj.y + p.y]);
            if (db.pointInPolygon(w.x, w.y, absPoly)) return { layer, obj, part: 'body' };
          } else if (this.isPointObj(obj)) {
            if (Math.hypot(obj.x - w.x, obj.y - w.y) <= 12 / zoom) return { layer, obj, part: 'body' };
          } else {
            let lx = w.x - obj.x, ly = w.y - obj.y;
            const rot = -(obj.rotation || 0) * Math.PI / 180;
            if (rot) {
              const c = Math.cos(rot), s = Math.sin(rot), cx = (obj.width || 0) / 2, cy = (obj.height || 0) / 2;
              const dx = lx - cx, dy = ly - cy; lx = dx * c - dy * s + cx; ly = dx * s + dy * c + cy;
            }
            if (lx >= -TOL && ly >= -TOL && lx <= (obj.width || 0) + TOL && ly <= (obj.height || 0) + TOL) return { layer, obj, part: 'body' };
          }
        }
      }
      return null;
    },
    dragMoveObject(d, w, e) {
      const o = d.obj, doc = this.doc, tw = doc.tilewidth, th = doc.tileheight;
      const sn = this.state.snap && !e.altKey;
      let nx = d.ox + (w.x - d.startW.x), ny = d.oy + (w.y - d.startW.y);
      if (sn) {
        if (this.isPointObj(o)) { nx = (Math.round(nx / tw - 0.5) + 0.5) * tw; ny = (Math.round(ny / th - 0.5) + 0.5) * th; }
        else { nx = Math.round(nx / tw) * tw; ny = Math.round(ny / th) * th; }
      } else { nx = Math.round(nx); ny = Math.round(ny); }
      if (nx !== o.x || ny !== o.y) { o.x = nx; o.y = ny; this._rev++; doc.dirty = true; this.requestRender(); UI.updateDirty(); }
    },
    dragVertex(d, w, e) {
      const o = d.obj, p = o.polygon[d.index]; const tw = this.doc.tilewidth, th = this.doc.tileheight;
      let nx = w.x, ny = w.y;
      if (this.state.snap && !e.altKey) { nx = Math.round(nx / tw) * tw; ny = Math.round(ny / th) * th; } else { nx = Math.round(nx); ny = Math.round(ny); }
      const px = nx - o.x, py = ny - o.y;
      if (p.x !== px || p.y !== py) { p.x = px; p.y = py; this._rev++; this.doc.dirty = true; this.requestRender(); UI.updateDirty(); }
    },
    dragResize(d, w, e) {
      const o = d.obj, tw = this.doc.tilewidth, th = this.doc.tileheight;
      let wx = w.x, wy = w.y;
      if (this.state.snap && !e.altKey) { wx = Math.round(wx / tw) * tw; wy = Math.round(wy / th) * th; } else { wx = Math.round(wx); wy = Math.round(wy); }
      let ax, ay;
      if (d.corner === 'nw') { ax = d.ox + d.ow; ay = d.oy + d.oh; }
      else if (d.corner === 'ne') { ax = d.ox; ay = d.oy + d.oh; }
      else if (d.corner === 'se') { ax = d.ox; ay = d.oy; }
      else { ax = d.ox + d.ow; ay = d.oy; }
      const nx = Math.min(ax, wx), ny = Math.min(ay, wy), nw = Math.max(1, Math.abs(wx - ax)), nh = Math.max(1, Math.abs(wy - ay));
      if (o.x !== nx || o.y !== ny || o.width !== nw || o.height !== nh) {
        o.x = nx; o.y = ny; o.width = nw; o.height = nh;
        this._rev++; this.doc.dirty = true; this.requestRender(); UI.updateDirty();
      }
    },

    // ---------------- 对象创建 / 删除 ----------------
    snapRect(rect, snapOn) {
      const doc = this.doc, tw = doc.tilewidth, th = doc.tileheight;
      let a = Math.min(rect.x0, rect.x1), b = Math.min(rect.y0, rect.y1), c = Math.max(rect.x0, rect.x1), d = Math.max(rect.y0, rect.y1);
      if (snapOn) { a = Math.floor(a / tw) * tw; b = Math.floor(b / th) * th; c = Math.ceil(c / tw) * tw; d = Math.ceil(d / th) * th; }
      else { a = Math.round(a); b = Math.round(b); c = Math.round(c); d = Math.round(d); }
      a = clamp(a, 0, doc.width * tw); c = clamp(c, 0, doc.width * tw); b = clamp(b, 0, doc.height * th); d = clamp(d, 0, doc.height * th);
      if (c - a < 1) c = Math.min(doc.width * tw, a + 1);
      if (d - b < 1) d = Math.min(doc.height * th, b + 1);
      return { x: a, y: b, w: c - a, h: d - b };
    },
    finishCreateRect(kind, rect, clickW) {
      const doc = this.doc, db = this.db, tw = doc.tilewidth, th = doc.tileheight;
      let r = rect;
      if (Math.abs(r.x1 - r.x0) < tw * 0.2 || Math.abs(r.y1 - r.y0) < th * 0.2) {
        r = { x0: clickW.x - tw, x1: clickW.x + tw, y0: clickW.y - th, y1: clickW.y + th };
      }
      const s = this.snapRect(r, this.state.snap);
      let layer, obj;
      const poly = [{ x: 0, y: 0 }, { x: s.w, y: 0 }, { x: s.w, y: s.h }, { x: 0, y: s.h }];
      if (kind === 'spawn') {
        layer = this.ensureObjectLayer('mobs');
        obj = {
          id: doc.nextObjectId++, name: '', type: 'spawn_mobs', x: s.x, y: s.y, width: 0, height: 0, rotation: 0, visible: true,
          polygon: poly, properties: [{ name: 'mobs', type: 'string', value: 'rock:1;' }, { name: 'density', type: 'float', value: 1.4 }, { name: 'difficulty', type: 'float', value: 0 }],
        };
      } else if (kind === 'checkpoint') {
        layer = this.ensureObjectLayer('checkpoints');
        obj = { id: doc.nextObjectId++, name: '', type: 'checkpoint', x: s.x, y: s.y, width: s.w, height: s.h, rotation: 0, visible: true, properties: [{ name: 'level', type: 'int', value: 1 }] };
      } else if (kind === 'shortcut') {
        layer = this.ensureObjectLayer('shortcut');
        obj = { id: doc.nextObjectId++, name: '', type: 'shortcut', x: s.x, y: s.y, width: s.w, height: s.h, rotation: 0, visible: true };
      } else if (kind === 'img') {
        const tl = this.getActiveTileLayer();
        const mat = tl && tl.mat ? db.materials.get(tl.mat) : null;
        if (!mat) { UI.toast('先在左侧选一个材质作为装饰图块', 'err'); return; }
        layer = this.ensureObjectLayer('img');
        const tile = db.tilesById.get(mat.swatchTileId);
        obj = { gid: doc.firstgid + tile.id, height: s.h, id: doc.nextObjectId++, name: '', rotation: 0, type: '', visible: true, width: s.w, x: s.x, y: s.y };
      } else {
        const selLayer = this.getSelectedLayer();
        layer = selLayer && selLayer.kind === 'object' ? selLayer : this.ensureObjectLayer('objects');
        obj = { id: doc.nextObjectId++, name: '', type: 'rect', x: s.x, y: s.y, width: s.w, height: s.h, rotation: 0, visible: true };
      }
      this.beginAction();
      layer.objects.push(obj);
      this._rev++; doc.dirty = true;
      this.state.selLayerId = layer.id; this.state.selObj = { layerId: layer.id, objId: obj.id };
      this.state.pendingAdd = null; this.state.tool = 'select'; this.state.hoverObj = null;
      this.commitAction(); UI.renderAll(); this.requestRender();
      if (kind === 'warp') UI.toast('已创建传送门，在右侧填写 map / warp_point', 'ok');
    },
    finishCreatePoint(kind, w) {
      const doc = this.doc, tw = doc.tilewidth, th = doc.tileheight;
      let x = w.x, y = w.y;
      if (this.state.snap) { x = (Math.floor(x / tw) + 0.5) * tw; y = (Math.floor(y / th) + 0.5) * th; } else { x = Math.round(x); y = Math.round(y); }
      x = clamp(x, 0, doc.width * tw); y = clamp(y, 0, doc.height * th);
      const layer = this.ensureObjectLayer('warps');
      this.beginAction();
      const obj = {
        id: doc.nextObjectId++, name: 'to_new', type: 'warp', x, y, width: 0, height: 0, rotation: 0, visible: true, point: true,
        properties: [{ name: 'map', type: 'string', value: '' }, { name: 'warp_point', type: 'string', value: '' }],
      };
      layer.objects.push(obj);
      this._rev++; doc.dirty = true;
      this.state.selLayerId = layer.id; this.state.selObj = { layerId: layer.id, objId: obj.id };
      this.state.pendingAdd = null; this.state.tool = 'select'; this.state.hoverObj = null;
      this.commitAction(); UI.renderAll(); this.requestRender();
      UI.toast('已创建传送门，在右侧填写 map / warp_point', 'ok');
    },
    deleteSelectedObject() {
      const sel = this.getSelObj(); if (!sel) return;
      this.beginAction();
      sel.layer.objects.splice(sel.layer.objects.indexOf(sel.obj), 1);
      this._rev++; this.doc.dirty = true;
      this.state.selObj = null; this.state.hoverObj = null;
      this.commitAction(); UI.renderAll(); this.requestRender();
    },

    // ---------------- 指针事件 ----------------
    onPointerDown(e) {
      if (!this.doc || this.drag) return;
      if (e.button === 2 && this.state.tool !== 'brush' && this.state.tool !== 'rect' && this.state.tool !== 'eraser') return;
      e.preventDefault();
      this.setCursorFromEvent(e);
      const cv = Render.canvas, p = this.evPos(e), w = this.cursor;
      const btn = e.button;
      if (btn === 1 || this.state.spaceDown || (this.state.tool === 'pan' && btn === 0)) {
        cv.setPointerCapture(e.pointerId);
        this.drag = { mode: 'pan', sx: p.sx, sy: p.sy, vx: this.view.x, vy: this.view.y };
        cv.classList.add('panning');
        return;
      }
      const tool = this.state.tool;
      if (tool === 'select') {
        if (btn !== 0) return;
        cv.setPointerCapture(e.pointerId);
        this.onSelectDown(e, p.sx, p.sy, w);
        return;
      }
      if (tool === 'brush' || tool === 'eraser') {
        const layer = this.getActiveTileLayer();
        if (!layer || !layer.mat) { UI.toast('先在左侧材质面板选一个材质（或选中一个材质图层）', 'err'); return; }
        cv.setPointerCapture(e.pointerId);
        const erase = btn === 2 || tool === 'eraser';
        this.beginAction();
        this.drag = { mode: 'paint', erase, layer, lastU: null };
        if (this.paintAt(w, erase, layer)) { this.requestRender(); UI.updateDirty(); }
        if (this.isOffsetErode(layer)) this.drag.lastU = { x: Math.round(w.x / this.doc.tilewidth), y: Math.round(w.y / this.doc.tileheight) };
        else this.drag.lastU = { x: Math.floor(w.x / this.doc.tilewidth), y: Math.floor(w.y / this.doc.tileheight) };
        return;
      }
      if (tool === 'rect') {
        const layer = this.getActiveTileLayer();
        if (!layer || !layer.mat) { UI.toast('先在左侧材质面板选一个材质（或选中一个材质图层）', 'err'); return; }
        cv.setPointerCapture(e.pointerId);
        this.beginAction();
        this.drag = { mode: 'rect', rect: { x0: w.x, y0: w.y, x1: w.x, y1: w.y }, erase: btn === 2 || e.altKey, layer };
        this.requestRender();
        return;
      }
      if (tool === 'picker') { if (btn === 0) this.pickAt(w); return; }
      if (tool === 'bucket') { if (btn === 0) { this.bucketAt(w); this._bucketDown = { sx: p.sx, sy: p.sy }; } return; }
      if (tool === 'create-rect') {
        if (btn !== 0) { this.cancelCreate(); return; }
        cv.setPointerCapture(e.pointerId);
        const tw = this.doc.tilewidth, th = this.doc.tileheight, sn = this.state.snap;
        const ax = sn ? Math.floor(w.x / tw) * tw : w.x, ay = sn ? Math.floor(w.y / th) * th : w.y;
        this.drag = { mode: 'create-rect', rect: { x0: ax, y0: ay, x1: ax, y1: ay }, startW: w };
        this.requestRender();
        return;
      }
      if (tool === 'create-point') { if (btn === 0) this.finishCreatePoint(this.state.pendingAdd, w); return; }
    },
    onSelectDown(e, sx, sy, w) {
      const sel = this.getSelObj();
      if (sel) {
        const handles = Render.objectHandles(sel.obj);
        for (let i = 0; i < handles.length; i++) {
          if (Math.hypot(handles[i].x - sx, handles[i].y - sy) <= 10) {
            this.beginAction();
            if (sel.obj.polygon && sel.obj.polygon.length) {
              this.drag = { mode: 'vertex', layer: sel.layer, obj: sel.obj, index: i };
            } else {
              this.drag = { mode: 'resize', layer: sel.layer, obj: sel.obj, corner: handles[i].corner, ox: sel.obj.x, oy: sel.obj.y, ow: sel.obj.width || 0, oh: sel.obj.height || 0 };
            }
            return;
          }
        }
      }
      const hit = this.hitTestObject(sx, sy);
      if (!hit) {
        if (sel) this.deselectObject();
        this.drag = { mode: 'pan', sx, sy, vx: this.view.x, vy: this.view.y };
        Render.canvas.classList.add('panning');
        return;
      }
      const cur = this.getSelObj();
      const same = cur && cur.obj === hit.obj;
      if (hit.part === 'vertex') {
        if (e.altKey && hit.obj.polygon.length > 3) {
          this.beginAction();
          hit.obj.polygon.splice(hit.index, 1);
          this._rev++; this.doc.dirty = true;
          this.commitAction(); this.selectObject(hit.layer, hit.obj); UI.renderAll(); this.requestRender();
          UI.toast('已删除顶点（剩 ' + hit.obj.polygon.length + ' 个）');
          return;
        }
        if (!same) this.selectObject(hit.layer, hit.obj);
        this.beginAction();
        this.drag = { mode: 'vertex', layer: hit.layer, obj: hit.obj, index: hit.index };
        return;
      }
      if (!same) this.selectObject(hit.layer, hit.obj);
      this.beginAction();
      this.drag = { mode: 'object-move', layer: hit.layer, obj: hit.obj, sx, sy, startW: w, ox: hit.obj.x, oy: hit.obj.y };
    },
    onPointerMove(e) {
      if (!this.doc) return;
      this.setCursorFromEvent(e);
      const w = this.cursor, d = this.drag;
      if (d) {
        if (d.mode === 'pan') {
          this.view.x = d.vx - (w.sx - d.sx) / this.view.zoom;
          this.view.y = d.vy - (w.sy - d.sy) / this.view.zoom;
          this.requestRender();
        } else if (d.mode === 'paint') {
          this.strokeTo(w, d);
        } else if (d.mode === 'rect') {
          d.rect.x1 = w.x; d.rect.y1 = w.y; this.requestRender();
        } else if (d.mode === 'create-rect') {
          const tw = this.doc.tilewidth, th = this.doc.tileheight;
          if (this.state.snap && !e.altKey) { d.rect.x1 = Math.round(w.x / tw) * tw; d.rect.y1 = Math.round(w.y / th) * th; }
          else { d.rect.x1 = w.x; d.rect.y1 = w.y; }
          this.requestRender();
        } else if (d.mode === 'object-move') {
          this.dragMoveObject(d, w, e);
        } else if (d.mode === 'vertex') {
          this.dragVertex(d, w, e);
        } else if (d.mode === 'resize') {
          this.dragResize(d, w, e);
        }
      } else {
        if (this._bucketDown && Math.hypot(w.sx - this._bucketDown.sx, w.sy - this._bucketDown.sy) > 14) {
          this._bucketDown = null;
          UI.toast('油漆桶是「点一下填充」，不会拖动涂抹；点「笔刷大小」或按 B 会自动切回画笔');
        }
        if (this.state.tool === 'select') {
          const hov = this.hitTestObject(w.sx, w.sy);
          const prev = this.state.hoverObj;
          if ((hov && hov.obj) !== (prev && prev.obj) || (hov && prev && hov.edge !== prev.edge) || (hov && prev && hov.part !== prev.part)) {
            this.state.hoverObj = hov; this.requestRender();
          }
        } else if (this.state.hoverObj) { this.state.hoverObj = null; this.requestRender(); }
        this.requestRender();
      }
      UI.updateStatus();
    },
    onPointerUp(e) {
      this._bucketDown = null;
      if (!this.drag) return;
      const d = this.drag; this.drag = null;
      Render.canvas.classList.remove('panning');
      try { Render.canvas.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      if (d.mode === 'paint') { this.commitAction(); UI.refreshPanels(); this.requestRender(); }
      else if (d.mode === 'rect') { this.applyRect(d.rect, d.erase); this.commitAction(); UI.refreshPanels(); this.requestRender(); }
      else if (d.mode === 'create-rect') { const kind = this.state.pendingAdd; if (kind) this.finishCreateRect(kind, d.rect, d.startW); else this.cancelCreate(); }
      else if (d.mode === 'object-move' || d.mode === 'vertex' || d.mode === 'resize') { this.commitAction(); UI.renderInspector(); this.requestRender(); }
    },
    onWheel(e) {
      if (!this.doc) return;
      e.preventDefault();
      const p = this.evPos(e);
      const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
      const factor = Math.exp(-dy * 0.0014);
      Render.zoomAt(p.sx, p.sy, clamp(factor, 0.5, 2), this.doc);
      this.setCursorFromEvent(e);
      this.requestRender(); UI.updateStatus();
    },
    onDblClick(e) {
      if (!this.doc || this.state.tool !== 'select') return;
      const p = this.evPos(e);
      const hit = this.hitTestObject(p.sx, p.sy);
      if (!hit || hit.part !== 'edge' || !hit.obj.polygon) return;
      const obj = hit.obj, pts = obj.polygon;
      const a = pts[hit.index], b = pts[(hit.index + 1) % pts.length];
      const w = Render.screenToWorld(p.sx, p.sy);
      const ax = obj.x + a.x, ay = obj.y + a.y, bx = obj.x + b.x, by = obj.y + b.y;
      const dx = bx - ax, dy = by - ay;
      const t = clamp(((w.x - ax) * dx + (w.y - ay) * dy) / (dx * dx + dy * dy || 1), 0, 1);
      let nx = ax + dx * t - obj.x, ny = ay + dy * t - obj.y;
      if (this.state.snap && !e.altKey) { nx = Math.round((nx + obj.x) / this.doc.tilewidth) * this.doc.tilewidth - obj.x; ny = Math.round((ny + obj.y) / this.doc.tileheight) * this.doc.tileheight - obj.y; }
      else { nx = Math.round(nx); ny = Math.round(ny); }
      this.beginAction();
      pts.splice(hit.index + 1, 0, { x: nx, y: ny });
      this._rev++; this.doc.dirty = true;
      this.commitAction(); this.selectObject(hit.layer, obj); UI.renderAll(); this.requestRender();
      UI.toast('已添加顶点（共 ' + pts.length + ' 个）');
    },

    // ---------------- 键盘 ----------------
    isTyping(t) {
      if (!t) return false;
      const tag = t.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable;
    },
    onKeyDown(e) {
      if (this.isTyping(e.target)) { if (e.key === 'Escape') e.target.blur(); return; }
      if (e.code === 'Space') { if (!this.state.spaceDown) { this.state.spaceDown = true; UI.renderChrome(); } e.preventDefault(); return; }
      const ctrl = e.ctrlKey || e.metaKey;
      if (ctrl) {
        const k = e.key.toLowerCase();
        if (k === 'z') { e.preventDefault(); if (e.shiftKey) this.redo(); else this.undo(); return; }
        if (k === 'y') { e.preventDefault(); this.redo(); return; }
        if (k === 's') { e.preventDefault(); this.saveDoc(); return; }
        if (k === 'e') { e.preventDefault(); this.exportDoc(); return; }
        return;
      }
      if (e.key === 'Tab') { e.preventDefault(); if (this.doc) this.setMode(this.state.mode === 'visual' ? 'collision' : 'visual'); return; }
      if (e.key === 'Escape') {
        if (this.drag) { this.cancelDrag(); return; }
        if (this.state.pendingAdd) { this.cancelCreate(); return; }
        if (this.state.selObj) { this.deselectObject(); return; }
        return;
      }
      if (!this.doc) return;
      const k = e.key.toLowerCase();
      if (k === 'v') this.setTool('select');
      else if (k === 'b') this.setTool('brush');
      else if (k === 'e') this.setTool('eraser');
      else if (k === 'r') this.setTool('rect');
      else if (k === 'i') this.setTool('picker');
      else if (k === 'h') this.setTool('pan');
      else if (k === 'm') this.setEditMode(this.isOffsetMode() ? 'tile' : 'offset');
      else if (k === 'f') { Render.fit(this.doc); this.requestRender(); UI.updateStatus(); }
      else if (k === 'g') { if (e.shiftKey) { this.state.showGrid = !this.state.showGrid; UI.renderChrome(); this.requestRender(); } else this.setTool('bucket'); }
      else if (e.key === 'Delete' || e.key === 'Backspace') { if (this.state.selObj) { e.preventDefault(); this.deleteSelectedObject(); } }
    },
    onKeyUp(e) {
      if (e.code === 'Space') { this.state.spaceDown = false; UI.renderChrome(); }
    },
    cancelDrag() {
      const d = this.drag; this.drag = null;
      Render.canvas.classList.remove('panning');
      if (d && d.mode !== 'pan' && this._pending) {
        DOC.restoreSnapshot(this.doc, this._pending.snap);
        this._pending = null;
        Render.invalidateAll(); UI.renderAll(); this.requestRender();
      }
    },

    // ---------------- 保存 / 导出 ----------------
    async buildTmj() { return DOC.exportTmj(this.doc, this.db); },
    async exportDoc() {
      if (!this.doc) return;
      try {
        const tmj = await this.buildTmj();
        const text = JSON.stringify(tmj);
        const blob = new Blob([text], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = (this.doc.name || 'map') + '.tmj';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 4000);
        UI.toast('已导出 ' + a.download + '（' + (text.length / 1024).toFixed(0) + ' KB）', 'ok');
      } catch (e) { console.error(e); UI.toast('导出失败：' + e.message, 'err'); }
    },
    async saveDoc() {
      if (!this.doc) return;
      let path = this.doc.path;
      if (!path) {
        path = await UI.ask({
          title: '保存 tmj', desc: '保存路径（相对项目根目录，或绝对路径）。已存在的文件会先备份为 .bak。',
          input: true, value: 'assets/static/maps/' + (this.doc.name || 'map') + '.tmj', okText: '保存',
        });
        if (!path) return;
      }
      UI.busy('正在保存 tmj…'); await frame();
      try {
        const tmj = await this.buildTmj();
        const content = JSON.stringify(tmj);
        const resp = await fetch('/api/editor/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path, content }) });
        let j = null; try { j = await resp.json(); } catch (e) { /* ignore */ }
        if (!resp.ok) throw new Error(j && j.error ? j.error : 'HTTP ' + resp.status);
        this.doc.path = j.path; this.doc.dirty = false;
        if (this.doc.name !== (j.path.split('/').pop() || '').replace(/\.tmj$/i, '')) {
          // 另存为不同文件名时，同步地图名
          this.doc.name = (j.path.split('/').pop() || this.doc.name).replace(/\.tmj$/i, '');
        }
        UI.renderAll();
        UI.toast('已保存 ' + j.path + '（' + (j.bytes / 1024).toFixed(1) + ' KB' + (j.backup ? '，旧文件备份为 ' + j.backup : '') + '）', 'ok');
      } catch (e) {
        console.error(e); UI.toast('保存失败：' + e.message, 'err');
      } finally { UI.hideBusy(); this.requestRender(); }
    },
  };

  ME.App = App;
  window.__editor = App;
  window.addEventListener('DOMContentLoaded', () => App.init());
})();
