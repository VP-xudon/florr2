// game-map.js — 多地图：地图注册 / 懒加载 / 传送门绘制 / 换图转场（Game 的 mixin）
//
// 【分工】
//   · 服务端（WorldSet）决定"谁被卷进门了、去哪个坐标"——这是权威，客户端只接收 warp 事件；
//   · 客户端负责【表现】：黑屏收圆 -> 加载目标地图 -> 换图 -> 黑屏散开。
//   · 地图数据的解析（tmj -> 碰撞体/生成区/门表）与 garden 开局完全同一份代码
//     （loadGardenData + createGardenMap），不存在"第二套地图格式"。
'use strict';

const GameMapSystem = {
  // 构造期登记当前地图（game.js 的构造函数里调一次）
  _initMaps() {
    this.mapName = (this.gardenData && this.gardenData.name) || 'garden';
    // name -> { data, map }：换过的地图留在缓存里，来回穿门不必重新解析
    this.mapCache = new Map();
    this.mapCache.set(this.mapName, { data: this.gardenData, map: this.map });
    this._warping = false;
    this._portalT = 0;          // 本地读条（纯表现：门内那个进度环）
    this._loading = new Map();  // name -> Promise：同一张图的并发加载只跑一次
    this._knownMaps = null;     // 服务端已实装的地图名（快照头带下来）
    this._bindPortalGate(this.map);
    // 不在这里预加载目标图：构造期 net 还没建立，而且后台加载会卡主线程。
    // 目标图统一在传送门黑屏期间加载（warpTo -> _preloadAllTargets）；本地单机靠近门时
    // 由 _preloadNear 预取登记（门是否可通依赖服务端世界表）。
  },

  // 把"这道门通不通"的谓词装到地图上（portalNearest 会读它，见 sim/portals.js）。
  // 【口径与服务端完全一致】：目标地图有没有对应的世界。
  //   · 本地单机：进程内服务端的 worlds（客户端预取到一张图就 provideMap 登记一张）；
  //   · 联机：快照头下发的 maps 名单。
  // 这样地图上画着、但还没实装的门不会把人吸进去白等 2 秒。
  _bindPortalGate(map) {
    if (!map) return;
    map.portalOff = (pt) => !this._portalOpen(pt);
  },

  _portalOpen(pt) {
    if (!pt || !pt.to || pt.enabled === false || pt.destOnly) return false;
    const srv = (this.net && this.net.debugServer) || null;
    if (srv && srv.worlds) {
      if (srv.worlds.has(pt.to)) return true;
      // 本地单机：没有 fs，地图靠客户端懒加载后 provideMap 注册。
      // 正在后台预取（或已缓存）就算通 —— 门会照常画出来、吸人；走到门心前预取已完成并登记。
      // 真正不存在的地图（如 desert 的 to_pyramid，assets 里没有 pyramid.tmj）预取失败 → 保持关闭。
      if (this.net && this.net.isLocal) return this.mapCache.has(pt.to) || this._loading.has(pt.to);
      return false;
    }
    const known = this._knownMaps;
    if (known && known.length) return known.indexOf(pt.to) >= 0;
    return true;                 // 还没收到任何名单：先当作通（本地单机第一帧）
  },

  // 把当前地图所有传送门的目标地图加载完（并登记进进程内服务端，本地单机用）。
  // 【只在传送门黑屏期间调用】（见 warpTo）：这些是 tmj 解析 + 碰撞构建 + 瓦片预热的同步重活，
  // 以前在进图后后台跑，表现为"刚进新地图很卡"；现在全部挪到黑屏里等完再散开。
  // 返回 Promise：全部加载结束（或失败）后 resolve。
  _preloadAllTargets() {
    const list = (this.map && this.map.portals) || [];
    const jobs = [];
    for (const pt of list) {
      if (!pt || !pt.to || pt.enabled === false || pt.destOnly) continue;
      if (this.mapCache.has(pt.to)) continue;
      const job = this.loadMapAssets(pt.to).then((rec) => {
        if (this.net && typeof this.net.provideMap === 'function') this.net.provideMap(pt.to, rec.map);
      }).catch(() => {});
      jobs.push(job);
    }
    return Promise.all(jobs);
  },

  // 快照头带来的"服务端已实装的地图"（变了才重建，避免每帧分配）
  _applyKnownMaps(list) {
    if (!list || !list.length) return;
    const old = this._knownMaps;
    if (old && old.length === list.length) {
      let same = true;
      for (let i = 0; i < list.length; i++) if (old[i] !== list[i]) { same = false; break; }
      if (same) return;
    }
    this._knownMaps = list.slice();
    // 【不再在这里预加载】后台逐张加载所有目标地图会在正常游戏里长时间卡主线程；
    // 现在统一放在传送门黑屏期间（warpTo -> _preloadAllTargets）。
  },

  // 把一张地图的 tmj 解析成 { data, map }。素材（瓦片 SVG）一并加载并预热位图，
  // 这样换图之后的第一次 render 不会卡在"逐格建 canvas"上。
  async loadMapAssets(name) {
    const hit = this.mapCache.get(name);
    if (hit) return hit;
    // 同一张图可能被"靠近预取"和"真的穿门"同时点名：只跑一次，后来者等同一份。
    const inflight = this._loading.get(name);
    if (inflight) return inflight;
    // 实例世界（白蚁丘）的名字形如 ant_hole3@<moundNetId>：文件与素材用 @ 前的基名
    const baseName = String(name).includes('@') ? String(name).split('@')[0] : name;
    const job = (async () => {
      const data = await loadGardenData('assets/static/maps/' + baseName + '.tmj');
      if (typeof SpriteStore !== 'undefined') {
        try { await SpriteStore.loadAll(data.assets || []); } catch (e) { console.error('[map assets]', e); }
      }
      const map = createGardenMap(data);
      // 瓦片位图预热：与 main.js 开局那一段同一套口径（name#flags 去重后逐格栅格化）
      if (typeof SpriteStore !== 'undefined') {
        const seen = new Set();
        let n = 0;
        for (const layer of data.layers || []) {
          for (const t of layer.tiles || []) {
            if (!t || t === -1) continue;
            let nm = t, flags = 0;
            if (typeof t === 'string') {
              const h = t.indexOf('#');
              if (h >= 0) { nm = t.slice(0, h); flags = parseInt(t.slice(h + 1), 10) || 0; }
            }
            const sig = nm + '#' + flags;
            if (seen.has(sig)) continue;
            seen.add(sig);
            SpriteStore.canvasFlip('tile' + nm, GARDEN_TILE, flags);
            if (++n % 8 === 0) await new Promise((r) => requestAnimationFrame(() => r()));
          }
        }
      }
      const rec = { data, map };
      this.mapCache.set(name, rec);
      return rec;
    })();
    this._loading.set(name, job);
    try { return await job; }
    finally { this._loading.delete(name); }
  },

  // 主角在屏幕上的坐标（转场圆心）。相机有缩放（Antennae），不能直接取 W/2。
  _playerScreen() {
    const z = this.camZoom || 1;
    const p = this.player;
    return {
      x: this.W / 2 + ((p ? p.x : this.camera.x) - this.camera.x) * z,
      y: this.H / 2 + ((p ? p.y : this.camera.y) - this.camera.y) * z,
    };
  },

  // 换图：把"当前地图"整体换掉，并把所有【按实体 id 索引】的视图表清空。
  // 为什么要清空：每个世界（每张图）的实体 id 都从 1 开始编号，跨图必然撞车；
  // 不清就会把旧图的生物当成新图的同一只（位置/血量全错）。
  setMap(name, rec, x, y) {
    this.mapName = name;
    this.gardenData = rec.data;
    this.map = rec.map;
    this._bindPortalGate(this.map);
    const p = this.player;
    if (p) {
      p.warpTo({ x, y });        // 与服务器同一个入口：搬位置 + 清花瓣 + 重新装填
      p.portalSpin = 0; p.portalPull = 0;
    }
    this.camera.x = x; this.camera.y = y;
    this._netPos = null;         // 断掉预测软校正的插值目标，避免从旧图坐标滑过来
    // 视图表：生物 / 其它玩家 / 掉落 / 粒子 / 飘字 / 气泡
    this.mobs.length = 0;
    this.mobViews.clear();
    this.remotePlayers.clear();
    this.drops.length = 0;
    this.dropFx.length = 0;
    this.particles.length = 0;
    this.dmgTexts.length = 0;
    this.bubbles.length = 0;
    this.hornetProjectiles.clear();
    this._farN = 0; this._mobTotal = 0;
    this.tpTarget = null;
    this._portalT = 0;
    // 小地图：尺寸/位图/名字都跟着换（位图缓存在 map 实例上，天然按图分开）
    if (typeof UI !== 'undefined' && UI.refs && UI.refs.mmName) {
      const nmEl = UI.refs.mmName;
      const baseName = String(name).includes('@') ? String(name).split('@')[0] : name;
      nmEl._mapKey = 'Maps/' + baseName + '/Name';   // 与 _mmTick 的判据保持一致，避免它再写一次 DOM
      nmEl.textContent = I18N.t(nmEl._mapKey, baseName);
    }
    this._mmKey = null;
    // 本地单机：把新地图交给进程内服务端（它没有 fs，只能由客户端喂）
    if (this.net && typeof this.net.provideMap === 'function') this.net.provideMap(name, rec.map);
    // 目标图预加载不在这里做：统一挪到传送门黑屏期间（warpTo -> _preloadAllTargets），
    // 否则进图后后台跑解析/碰撞/预热会把主线程卡住（"刚进新地图很卡"）。
  },

  // 靠近某道门时才预取它的目标地图（不 await：失败也无所谓，真要用时还会再拉一次）。
  // 【只用于本地单机（LocalNet）】：进程内服务端的世界表靠客户端 provideMap 登记，
  // 不预取门就打不开（见 _portalOpen）。联机模式门是否可通由服务端名单决定，
  // 地图加载统一放到传送门黑屏期间（warpTo），不在正常游玩时后台做重活。
  _preloadNear() {
    if (!(this.net && this.net.isLocal)) return;
    const list = (this.map && this.map.portals) || [];
    const p = this.player;
    if (!p || !list.length) return;
    for (const pt of list) {
      if (!pt.to || pt.enabled === false || pt.destOnly) continue;
      if (this.mapCache.has(pt.to)) continue;
      const dx = p.x - pt.x, dy = p.y - pt.y;
      if (dx * dx + dy * dy > (pt.pullR * 3) * (pt.pullR * 3)) continue;
      // 预取完顺手交给进程内服务端登记：本地单机的"世界"就是这么一张张长出来的，
      // 而"门通不通"的口径就是 worlds.has —— 不登记就永远是装饰门。
      this.loadMapAssets(pt.to).then((rec) => {
        if (this.net && typeof this.net.provideMap === 'function') this.net.provideMap(pt.to, rec.map);
      }).catch(() => {});
    }
  },

  // 传送门触发（服务端下发 warp 事件）：黑屏收圆 -> 加载 -> 换图 -> 黑屏散开。
  // 【幂等】：同一帧收到两条 warp 只认第一条。
  async warpTo(name, x, y, instant) {
    if (this._warping) return;
    if (!name) return;
    this._warping = true;
    // 传送门换图是场景切换：黑幕合拢前先统一关闭全部窗口（含天赋/公会/账户等），
    // 不能只关背包/合成/图鉴/设置 —— 否则换图后窗口还挂在屏幕上。
    if (typeof this.closeAllWindows === 'function') this.closeAllWindows();
    try {
      // ① 收圆：黑幕从四周合拢到主角身上（圆内还是旧地图，圆外全黑）
      // instant（白蚁丘等瞬间传送）：跳过黑幕动画
      const c0 = this._playerScreen();
      if (!instant && typeof Transition !== 'undefined') await Transition.beginWarp(c0.x, c0.y);
      // ② 黑屏期间加载目标地图（第一次进某张图时是唯一的等待点）
      const rec = await this.loadMapAssets(name);
      // ③ 换图
      this.setMap(name, rec, x, y);
      // 进入丛林时立刻后台预取白蚁丘实例地图（本地单机的进程内服务端需要地图对象）
      if (String(name).split('@')[0] === 'jungle') this._preloadMoundMaps();
      // 跨图重生：respawned 事件早于地图加载完成时挂起，换图后在这里套用（满血/清状态/出生无敌）
      if (this._pendingRespawn) {
        const rv = this._pendingRespawn;
        this._pendingRespawn = null;
        this.respawned(rv, true);
      }
      // ③.5 黑屏期间把新地图所有门的目标图也预加载完：tmj 解析 / 碰撞构建 / 瓦片预热
      //      都是同步重活，放在这里做完再散开，进新地图后就不会再卡。
      if (!instant) {
        try { await this._preloadAllTargets(); } catch (e) { /* 预加载失败不影响本次换图 */ }
      }
      // ④ 散开：从主角在新地图里的位置把黑幕推开
      const c1 = this._playerScreen();
      if (!instant && typeof Transition !== 'undefined') await Transition.endWarp(c1.x, c1.y);
    } catch (e) {
      console.error('[warp]', e);
      if (!instant && typeof Transition !== 'undefined') {
        const c = this._playerScreen();
        await Transition.endWarp(c.x, c.y).catch(() => {});
      }
    } finally {
      this._warping = false;
    }
  },

  // 预取白蚁丘实例用的地图（ant_hole1..5）：加载后交给本地单机服务端登记。
  _preloadMoundMaps() {
    if (!(this.net && this.net.isLocal)) return;
    for (let i = 1; i <= 5; i++) {
      const nm = 'ant_hole' + i;
      if (this.mapCache.has(nm)) {
        if (this.net.provideMap) this.net.provideMap(nm, this.mapCache.get(nm).map);
        continue;
      }
      this.loadMapAssets(nm).then((rec) => {
        if (this.net && this.net.provideMap) this.net.provideMap(nm, rec.map);
      }).catch(() => {});
    }
  },

  // 服务端认为我在别的地图（换图事件丢了 / 客户端落后了）：不走动画，直接对齐。
  // 这是"画面和权威不一致"的兜底，正常路径永远走 warpTo。
  syncMapFromServer(name, x, y) {
    if (!name || name === this.mapName || this._warping) return;
    if (typeof this.closeAllWindows === 'function') this.closeAllWindows();
    this.loadMapAssets(name).then((rec) => {
      // 加载期间可能已经开始了一次真正的 warp（或已经换到该图）：不要覆盖转场
      if (this._warping || name === this.mapName) return;
      this.setMap(name, rec, x, y);
    }).catch((e) => console.error('[syncMap]', e));
  },

  // ---------------- 传送门绘制 ----------------
  // 两道环：内环固定（就是判定用的核心圈），外环半径缓慢呼吸（"这里能走"的提示）。
  // 画在瓦片之上、实体之下 —— 它是地面上的东西，人和怪都从它上面走过去。
  drawPortals(ctx, t) {
    const list = (this.map && this.map.portals) || [];
    if (!list.length) return;
    const p = this.player;
    for (const pt of list) {
      if (pt.enabled === false || pt.destOnly) continue;            // 只作落点的门（enabled=false / warp_destination）不画
      if (this.map.portalOff && this.map.portalOff(pt)) continue;   // 目标图还没实装：不画
      const rOut = portalRingR(pt, t);
      ctx.save();
      // 外环：呼吸 + 明暗脉动（提示可通行，不参与任何判定）
      // 向内加粗：原 3px → ×2 = 6px，再 ×3 = 18px；外沿仍停在 rOut，整条环向内长（半径 rOut-9）。
      ctx.globalAlpha = 0.72 + 0.16 * Math.sin(t * 0.9 + pt.phase);
      ctx.strokeStyle = '#f7ecc9';
      ctx.lineWidth = 18;
      ctx.beginPath(); ctx.arc(pt.x, pt.y, rOut - 9, 0, TAU); ctx.stroke();

      // 两个同心等边三角形：不同角速度、相反方向慢慢自转；尺寸固定（不随相对转角缩放）。
      // 外接圆半径取 √2·rOut（≈ 中位大小：原来按"外侧交点落在环上"算时在 rOut ~ √3·rOut 之间变化，
      // 这里固定在中间值，三角形自身大小恒定，只是原地旋转）。
      // 线宽 2px ×5 = 10px。
      const THIRD = Math.PI * 2 / 3;
      const rotA = t * 0.42 + pt.phase * 1.3;
      const rotB = -t * 0.27 + pt.phase * 2.1 + 0.9;
      const rTri = Math.SQRT2 * rOut;
      ctx.strokeStyle = '#f7ecc9';
      ctx.lineWidth = 10;
      ctx.lineJoin = 'round';
      for (let ti = 0; ti < 2; ti++) {
        const rot = ti ? rotB : rotA;
        ctx.globalAlpha = ti ? 0.32 : 0.44;
        ctx.beginPath();
        for (let k = 0; k < 3; k++) {
          const a = rot + k * THIRD;
          const x = pt.x + Math.cos(a) * rTri;
          const y = pt.y + Math.sin(a) * rTri;
          if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.closePath();
        ctx.stroke();
      }
      // 内环：固定半径，亮白粗线（这才是"站进去开始读条"的圈）
      ctx.globalAlpha = 0.92;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 4;
      ctx.beginPath(); ctx.arc(pt.x, pt.y, pt.coreR, 0, TAU); ctx.stroke();
      // 洞里压一层很淡的黑：纯色叠加出"深度"，不用任何渐变
      ctx.globalAlpha = 0.14;
      ctx.fillStyle = '#000';
      ctx.beginPath(); ctx.arc(pt.x, pt.y, pt.coreR, 0, TAU); ctx.fill();
      // 读条：本地按与服务端【完全相同的规则】累加（核心圈内 +dt、圈外 -2dt），
      // 所以这个环和服务端真正开门的时机一致，不会"看着满了却没过"。
      if (p && !p.dead) {
        const d = Math.hypot(p.x - pt.x, p.y - pt.y);
        const k = Math.min(1, (this._portalT || 0) / (PORTAL_CORE_TICKS * TICK_DT));
        if (k > 0.001) {
          ctx.globalAlpha = 0.95;
          ctx.strokeStyle = '#ffe066';
          ctx.lineWidth = 6;
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, pt.coreR - 7, -Math.PI / 2, -Math.PI / 2 + TAU * k);
          ctx.stroke();
        }
      }
      ctx.restore();
    }
  },

  // 本地读条推进（与 sysPortals 同一套规则）：只用于那个黄色进度环。
  // 【必须与服务端逐条一致】：大圆 0.7x、小圆 1.5x、离开大圆清零、冷却期不计。
  // 不一致的话进度环会和实际传送对不上（环满了却不走 / 没满就走了）。
  _tickPortalLocal(dt) {
    const p = this.player;
    const list = (this.map && this.map.portals) || [];
    if (!p || p.dead || !list.length) { this._portalT = 0; return; }
    this._preloadNear();
    if (p.portalFreeT > 0) { this._portalT = 0; return; }   // 落地冷却：不读条
    let k = 0;
    for (const pt of list) {
      if (pt.enabled === false || pt.destOnly) continue;
      if (this.map.portalOff && this.map.portalOff(pt)) continue;
      const d = Math.hypot(p.x - pt.x, p.y - pt.y);
      if (d > pt.pullR) continue;
      k = (d <= pt.coreR) ? PORTAL_STAY_CORE_K : PORTAL_STAY_BIG_K;
      break;
    }
    if (k > 0) this._portalT = (this._portalT || 0) + dt * k;
    else this._portalT = 0;                                  // 离开大圆：清零
  },
};

if (typeof Game !== 'undefined') Object.assign(Game.prototype, GameMapSystem);
