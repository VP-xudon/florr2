// game-snap.js — 快照应用（LocalServer 的 mixin）
//
// 服务端快照 -> 客户端视图：本机对账、生物/花瓣/场地/投射物/远端玩家的字段回填。
// 挂到 LocalServer.prototype 上，方法体里的 this 仍然是服务器实例（逐行等价搬迁）。

// 生物快照里【可能被服务端省略】的字段：服务端按值比对，跟上次一样就不发；
// 客户端按同一张表用缓存补齐。清单的唯一声明处是 js/net/protocol.js 的 SNAP_ENT_THIN
// （服务端从同一个常量读），这里只做引用 —— 两端不可能再各写一份。
const SNAP_ENT_CONST = SNAP_ENT_THIN;
const SNAP_ENT_NULL = SNAP_ENT_THIN_NULL;

// ---- 快照记录的逐字段补回（服务端省略了什么，这里补什么）----
// 两个函数都是【顶层函数】而不是 Game 的方法：它们是纯数据处理，
// dev/_test_net_thin.js 会直接调它们来验"省略后的记录能被无损还原"。

// 一条生物记录：服务端把"跟上一帧一样"的字段省掉了
//（清单见 net/protocol.js 的 SNAP_ENT_THIN，两端读同一份）。
// 就地补回，下游（建视图 / 绘制 / Boss 血条）仍然按"字段永远齐全"处理，
// 行为与省字段之前逐字段等价。cst = 本帧名单的缓存（键 = netId）。
function restoreEntThin(e, cst) {
  let c = cst.get(e.id);
  if (!c) { c = {}; cst.set(e.id, c); }
  for (let j = 0; j < SNAP_ENT_CONST.length; j++) {
    const k = SNAP_ENT_CONST[j];
    if (e[k] === undefined) e[k] = c[k];
    else c[k] = e[k];
  }
  // 引用型字段（尾针弹体）：服务端只在"两边都空"时省略，补回时同样按引用存。
  for (let j = 0; j < SNAP_ENT_NULL.length; j++) {
    const k = SNAP_ENT_NULL[j];
    if (e[k] === undefined) e[k] = c[k];
    else c[k] = e[k];
  }
  // 表现层状态：服务端"全零且上帧也全零"时整个不发 -> 用缓存里那份（也是全零）。
  if (e.fx === undefined) e.fx = c.fx;
  else c.fx = e.fx;
}

// 一条花瓣记录：cst = 该拥有者的缓存（键 = petalNetKey），缓存对象按键复用、形状恒定。
function fillPetalThin(q, cst, key) {
  let c = cst.get(key);
  if (!c) { c = {}; cst.set(key, c); }
  for (let i = 0; i < SNAP_PETAL_THIN.length; i++) {
    const k = SNAP_PETAL_THIN[i];
    if (q[k] === undefined) q[k] = c[k];
    else c[k] = q[k];
  }
  return q;
}

const GameSnapSystem = {
// 预测位置 -> 权威位置的软校正。
// 客户端预测"自主移动 + 击退"（零延迟手感），接触推挤由服务端权威结算，
// 两者每帧相差几像素；按速率收敛把这个偏差吃掉，只有极端偏差才直接吸附。
//
// 【沿速度方向不硬拉】：服务端用的是"上行延迟之后"的输入（1~2 帧），
// 所以权威位置永远比客户端预测【落后一点】。这个落后量 ∝ 速度：
// 1 帧 @ 232px/s ≈ 4px，@ 2320px/s（/speed 10）≈ 39px。
// 以前对所有方向一视同仁地收敛，高速时等于"每帧被往回拽 39×21% ≈ 8px"，
// 每帧拽一次就是"一卡一卡、位置突然变换"。沿运动方向的那个偏差不是错误，是延迟。
// 正确做法：只校正【垂直于速度】的分量（那才是真走偏：被推挤 / 撞墙 / 击退），
// 沿速度方向只留极小的收敛量，防止长期漂移。
_reconcile(dt) {
  const p = this.player, t = this._netPos;
  if (!t || p.dead) return;
  const dx = t.x - p.x, dy = t.y - p.y;
  const d2 = dx * dx + dy * dy;
  if (d2 < 0.0025) return;                       // <0.05px：视为重合，省掉无意义的写入
  // 极端脱节（漏了传送/复活事件等）：直接吸附。阈值必须远大于"高速下的快照滞后"
  // （/speed 10 = 2320px/s × 80ms 快照间隔 ≈ 186px，再加上网络延迟更大），
  // 否则高速时每份快照都会触发一次硬吸附 = "位置突然卡一下 / 瞬移一下"。
  if (d2 > RECONCILE_HARD * RECONCILE_HARD) { p.x = t.x; p.y = t.y; return; }
  const k = 1 - Math.exp(-RECONCILE_RATE * dt);
  const sp = Math.hypot(p.vx || 0, p.vy || 0);
  let cx, cy;
  if (sp > 1) {
    const ux = p.vx / sp, uy = p.vy / sp;
    const along = dx * ux + dy * uy;             // 沿运动方向的偏差（服务端快照滞后 / 输入延迟）
    const perpX = dx - along * ux;               // 垂直分量（真正的走偏：撞墙 / 推挤 / 击退方向差）
    const perpY = dy - along * uy;
    // 垂直走偏过大：直接对齐（真错位，不是延迟）
    if (perpX * perpX + perpY * perpY > RECONCILE_SNAP * RECONCILE_SNAP) { p.x = t.x; p.y = t.y; return; }
    // 【沿运动方向只做极轻的收敛】：它天然存在（快照 12.5Hz：v×80ms；Bubble 弹射 / /speed
    // 高速时上百 px）。以前按 0.12 往回拽，每份快照把角色往后拉一截、下一份快照又推回去，
    // 就是"位置突然卡一下/瞬移一下"。现在只留 0.02 防长期漂移，高速时几乎感知不到。
    cx = perpX * k + along * ux * k * 0.02;
    cy = perpY * k + along * uy * k * 0.02;
  } else {
    cx = dx * k; cy = dy * k;
  }
  // 限速：一帧最多修 maxStep 像素（≈900px/s 的追上速度）→ 平滑滑过去，不瞬移
  const maxStep = Math.max(4, 900 * dt);
  const cm = Math.hypot(cx, cy);
  if (cm > maxStep) { const s = maxStep / cm; cx *= s; cy *= s; }
  p.x += cx; p.y += cy;
},

// ---------------- 快照 / 事件：客户端与"服务端"的唯一下行入口 ----------------
// 快照里是纯数据；这里负责：
//   ① 生物按 netId 差分镜像（新增 -> 建视图 Mob；消失 -> 标记退场后回收）
//   ② 回填战斗结果（hp / dead / 死因 / 无敌），本地玩家位置仍用预测值
//   ③ 维护插值缓冲（prev/next + blend），低频服务器时自动抹平
_applySnap(snap) {
  const p = this.player;
  if (!snap) return;
  // 地图校验：服务端认为我在另一张图（换图事件丢了 / 客户端落后一拍）时直接对齐。
  // 正常路径永远走 warp 事件的转场动画，这里只是"画面与权威不一致"的兜底。
  // 【必须延后到事件处理之后】：服务端把 evt 并进 snap 帧下发，客户端先收 snap 再收 evt；
  // 若在这里立刻 syncMapFromServer，warp 事件还没到（_warping=false）就会提前 setMap，
  // 结果转场关圆途中把新地图闪出来一下、然后又黑掉。记下待校验，由 Game.update 在
  // net.step（事件已派发）之后统一判断。
  if (snap.map && snap.map !== this.mapName && snap.player) {
    this._pendingMapSync = { name: snap.map, x: snap.player.x, y: snap.player.y };
  }
  // 服务端已实装的地图名单：决定哪几道门是通的（见 game-map.js 的 _portalOpen）
  if (snap.maps) this._applyKnownMaps(snap.maps);
  // 记录本快照覆盖的模拟时长：插值步长按它算，而不是硬编码 1/25
  if (snap.dt > 0) this._snapDt = snap.dt;
  // 收到快照 = 与服务端连通：刷新健康度，脱节悬浮框立刻消失
  this._lastSnapAt = performance.now();
  this._clearNetLost();
  if (snap.projectiles) this._applyProjectiles(snap.projectiles, snap.dt || SNAP_DT);
  // F3 指标：快照间隔归零 + 计数（不参与任何逻辑）
  this.perf.snapAge = 0;
  this.perf.snapCount = (this.perf.snapCount || 0) + 1;

  // ---- 本地玩家对账：只取服务端权威的"结果类"字段，位置仍信自己的预测 ----
  if (snap.player) {
    const sp = snap.player;
    const wasDead = p.dead;
    // 防御非有限数：快照可能是远端 JSON（Infinity/NaN 会被序列化成 null），
    // 灌进 hp/maxHp 会让血条与平滑管线一路 NaN 到画面。
    const sHp = Number.isFinite(sp.hp) ? sp.hp : p.hp;
    const sMax = Number.isFinite(sp.maxHp) && sp.maxHp > 0 ? sp.maxHp : p.maxHp;
    p.hp = Math.min(sHp, sMax); p.maxHp = sMax; p.dead = sp.dead; p.killedBy = sp.killedBy;
    // 护盾（Amulet）：服务端权威值（上限 maxHp）；本地也按同一速率衰减
    if (Number.isFinite(sp.shield)) p.shield = Math.max(0, Math.min(sMax, sp.shield));
    // 传送落地冷却以服务端为准：客户端只做"本地递减 + 取较大值"，
    // 避免自己算到 0 了服务端还在冷却（那一瞬间两边引力不一致 = 位置互拽）。
    if (Number.isFinite(sp.portalFreeT) && sp.portalFreeT > (p.portalFreeT || 0)) {
      p.portalFreeT = sp.portalFreeT;
    }
    // 经验 / 等级：服务端权威，左上角状态框的等级条读这三个字段
    if (Number.isFinite(sp.level)) p.level = sp.level;
    if (Number.isFinite(sp.xp)) p.xp = sp.xp;
    if (Number.isFinite(sp.xpNext)) p.xpNext = sp.xpNext;
    // 客户端不跑 hurt()/die()，死亡这一刻要在这里补一次：花瓣转退场幽灵 + 尸体旋转。
    // 少了它花瓣会"啪一下消失"，且 _petalGen 只有在 die() 里才会与实体一起清空。
    // 死亡瞬间也要抖屏（服务端致死一击不会发带 shake 的 hurt 事件，这里补上）。
    if (p.dead && !wasDead) {
      p.die();
      this.shake = Math.max(this.shake || 0, DEATH_SHAKE);
    }
    // 无敌状态以服务端为准（花瓣/技能给的无敌必须能立刻反映到光晕与白血条上）
    if (sp.invuln > p.invuln) InvulnFX.add(p, 'server', sp.invuln);
    else if (sp.invuln <= 0 && p.invulnSrc && p.invulnSrc.server != null) {
      InvulnFX.remove(p, 'server');
    }
    // 受伤红闪：服务端权威置位，客户端只负责按时间渐隐（见 Player.update）。
    // 取"更亮"的那个，避免本地已衰减到一半时被快照覆盖成更暗的值。
    if (sp.hurtT > (p.hurtT || 0)) p.hurtT = sp.hurtT;
    // 死亡旋转角：服务端 die() 里随机生成，必须回填，否则客户端尸体不旋转
    if (sp.dead) p.deathRot = sp.deathRot;
    // 只记录权威位置，由 _reconcile 每帧按速率收敛（不再在这里硬拉，避免攒到阈值瞬移）
    this._netPos = { x: sp.x, y: sp.y };
    // 花瓣插值的基准：同一份快照里玩家的权威位置。花瓣位置存成"相对它的偏移"，
    // 客户端预测怎么跑，花瓣环都跟着花心（见 Player._netLerp）。
    p.netSelf = { x: sp.x, y: sp.y };
  }

  // ---- 花瓣战斗状态：转成 slot -> 状态 的表，交给 _syncPetals 回填 ----
  // （客户端不跑战斗，必须靠这个才能看到花瓣掉血/红闪/碎掉重装）
  // 这里立即应用一次，不用等下一帧的 _syncPetals —— 否则掉血/碎裂会慢一帧才看到。
  if (snap.petals) {
    // netPetals 复用同一个 Map，键由 petalNetKey 生成（槽位 | 子序号 | 世代号）。
    const map = this._petalNetMap || (this._petalNetMap = new Map());
    const cst = this._petalCst || (this._petalCst = new Map());
    const ids = this._petalCstIds || (this._petalCstIds = new Set());
    map.clear(); ids.clear();
    for (const q of snap.petals) {
      const k = petalNetKey(q.slot, q.sub, q.gen);
      ids.add(k);
      fillPetalThin(q, cst, k);
      map.set(k, q);
    }
    // 缓存只留本帧的键（与服务端"只在这一帧的名单里留账"同一口径）
    if (cst.size !== ids.size) for (const k of cst.keys()) if (!ids.has(k)) cst.delete(k);
    p.netPetals = map;
    // 插值步长 = 本快照覆盖的真实间隔（见 Player._netLerp）：不夹停才能消除微顿。
    p._netSpan = this._snapDt;
    p._applyNetPetalStates();
  }

  // ---- 场级实体（网）：全部来自服务端，客户端只渲染 ----
  // 玩家的网与蜘蛛的网合并成同一张表（p.netWebs），共用同一套到期/退场流程。
  // 服务端不再下发的网 = 已经消失 -> 客户端走【同一个】EntityFX.despawn。
  if (snap.webs) {
    if (!p.netWebs) p.netWebs = createEntitySet('web');
    const seen = this._webSeen || (this._webSeen = new Set());
    seen.clear();
    for (const w of snap.webs) {
      if (!w) continue;
      seen.add(w.id);
      let f = p.netWebs.find((x) => x && x.netId === w.id);
      if (!f) {
        f = { netId: w.id, x: w.x, y: w.y, r: w.r, owner: w.owner };
        p.netWebs.add(f);
      }
      f.x = w.x; f.y = w.y; f.r = w.r; f.owner = w.owner;
      // 到期：客户端不自己算时间，完全跟随服务端的离场标记与进度
      if (w.exiting) {
        if (!f.exiting) EntityFX.despawn(f);
        if ((w.exitT || 0) > (f.exitT || 0)) f.exitT = w.exitT;
      }
    }
    // 服务端已经回收（连退场都播完了）：就地补离场，由 netWebs.sweep 回收
    p.netWebs.forEach((f) => {
      if (f && !seen.has(f.netId) && !f.exiting) EntityFX.despawn(f);
    });
  }

  // ---- 生物差分镜像 ----
  // 复用同一个 Set：每次快照 new 一个 4000+ 项的 Set 是纯 GC 压力。
  const seen = this._seen || (this._seen = new Set());
  seen.clear();
  // ---- 远端生物只留坐标，不建视图 ----
  // 全图 4000+ 只若每一只都在客户端建一个 Mob 视图（视图对象很重：几十个字段 + 轮廓），
  // 内存与 GC 压力会把帧率拖垮（"莫名其妙卡死"多半就是 GC 尖峰）。
  // 远处的个体屏幕上根本看不见，只有小地图/F3 需要知道它们在哪 —— 那就只记坐标。
  const px = p.x, py = p.y;
  // 近处半径覆盖实际相机视口（含相机与玩家的偏移）+ 交互余量。
  // 相机缩放会平滑变化，因此每份快照都重算；不能缓存未缩放时的半径。
  const nearR = this._nearR = this.viewRadius() + 300;
  const nearR2 = nearR * nearR;
  // 【远处个体的坐标服务端不再下发】（那是一份全图雷达，作弊器拿它就能蹲点）。
  // 快照里只有 near 名单 + farTotal 一个数字，所以这里没有 far 坐标要收集。
  this._mobTotal = snap.ents.length + (snap.farTotal || 0);
  // 服务端把"和上一帧一样"的字段省掉了（server.js 的 thinMobConst）。
  // 这里用上一份补回：下游（建视图 / 绘制 / Boss 血条）继续按"字段永远齐全"处理，
  // 行为与省字段之前逐字段等价。缓存只保留本帧名单里的 id，与服务端同一口径。
  // 【逐字段补，不是"整条补"】：现在省的是单个字段（血量、死亡、贴图…各自独立比对），
  // 所以每帧都要对每个字段各补一次，不能只在"没有 typeId"时才补。
  const eCst = this._entConst || (this._entConst = new Map());
  const eIds = this._entIds || (this._entIds = new Set());
  eIds.clear();
  for (let i = 0; i < snap.ents.length; i++) {
    const e = snap.ents[i];
    eIds.add(e.id);
    restoreEntThin(e, eCst);
  }
  for (const e of snap.ents) {
    const dx = e.x - px, dy = e.y - py;
    // Super / Eternal 永远建视图：Boss 血条要按稀有度挑它们（哪怕在视野边缘外）。
    const boss = e.rarity === 'super' || e.rarity === 'eternal';
    if (!boss && dx * dx + dy * dy > nearR2) continue;   // 视野外的个体：不建视图、不记坐标
    seen.add(e.id);
    let v = this.mobViews.get(e.id);
    if (!v) {
      // 新增：用快照里的 type/rarity/level 建一个"视图 Mob"（只负责外观与碰撞外形）
      const type = MOB_BY_ID[e.typeId];
      if (!type) continue;
      v = new Mob(type, e.x, e.y, e.level, e.rarity);
      v.netId = e.id;
      v.px = e.x; v.py = e.y; v.tx = e.x; v.ty = e.y;
      v.bt = 1; v.bdur = SNAP_DT; v.blend = 1;
      v.gone = false;
      this.mobViews.set(e.id, v);
      this.mobs.push(v);
    } else if (v.gone) {
      // 实体重新进入近视图：撤销回收标记；活体若正在退场则重新入场。
      v.gone = false;
      if (!e.dead && v.exiting) EntityFX.spawn(v, 'mob');
    }
    // 最新权威状态 -> 插值目标
    // 【起点必须是上一个权威点，不能是当前渲染位置】
    // 用"当前显示位置"当起点会形成反馈环：插值永远差一截、每份快照都重新起跑，
    // 快照到达的抖动直接变成画面抖动（表现就是"生物一卡一卡/一窜一窜"）。
    // 远端玩家与投射物一直走 interpPush，这里补上，全项目只有这一份实现。
    interpPush(v, e.x, e.y, this._snapDt || SNAP_DT);
    v.hp = e.hp; v.maxHp = e.maxHp; v.dead = e.dead;
    v.vx = e.vx || 0; v.vy = e.vy || 0;   // 只用于推挤的动能项（视图实体不积分位置）
    // 受伤齐射（Dandelion）：每颗绒球 2 bit 的状态位图（0 挂着 / 1 已发射 / 2 被打掉）
    v.puffMask = e.puff | 0;
    if (e.artSvg && v.artSvg !== e.artSvg) {
      v.artSvg = e.artSvg;
      v.artRot = mobArtRot(e.artSvg);
      v.shape = v.hull = null;             // 贴图变化后按新主体重新提取碰撞轮廓
    }
    if (e.pollenShot) v.pollenShot = true;
    // 尾针（Missile）按 id 复用同一个客户端对象：同一个实体从"挂载"过渡到"飞行"
    // 也还是这一份对象（见 _applyProjectiles 的收养），不重建、不复制状态。
    if (e.hornetMissile) {
      const src = e.hornetMissile;
      let ms = v.hornetMissile;
      if (!ms || ms.id !== src.id) {
        ms = (typeof structuredClone === 'function')
          ? structuredClone(src) : Object.assign({}, src);
        ms.id = src.id;
        ms.px = src.x; ms.py = src.y;
        ms.tx = src.x; ms.ty = src.y;
        ms.blend = 1;
        ms.bt = null;          // null = 已在目标点，不需要插值（见 _tickMobViews）
        // 新实体入场：走通用实体引擎（Q 弹 + 渐显），再沿用服务端已经走过的生命周期
        EntityFX.spawn(ms, 'projectile');
        ms.age = src.age || 0;
        ms.hurtT = src.hurtT || 0;
        if (src.exiting) {
          EntityFX.despawn(ms);
          ms.exitT = src.exitT || 0;
        }
        v.hornetMissile = ms;
      } else {
        const wasExiting = !!ms.exiting;
        const dispX = (ms.x != null) ? ms.x : src.x;
        const dispY = (ms.y != null) ? ms.y : src.y;
        Object.assign(ms, src);              // 权威字段（facing/hp/exiting/exitT…）
        ms._kind = 'projectile';
        // 插值起点 = 上一条快照的权威位置（首次出现才退回当前显示位置）
        ms.px = (ms.tx == null) ? dispX : ms.tx;
        ms.py = (ms.ty == null) ? dispY : ms.ty;
        ms.tx = src.x; ms.ty = src.y;        // 插值目标 = 服务端权威位置
        ms.blend = 0;
        ms.bt = 0;                           // 插值计时归零（按时间推进，不夹停）
        // 退场由快照的 exiting/exitT 驱动：本地也走同一条曲线（否则会永远挂在尾巴上）
        if (src.exiting && !wasExiting) {
          ms.exiting = false;
          EntityFX.despawn(ms);
          ms.exitT = src.exitT || 0;
        }
      }
      ms._kind = 'projectile';
    } else if (v.hornetMissile) {
      // 服务端已经没有挂载态尾针：已发射的那枚会被 _applyProjectiles 收养（引用被搬走），
      // 走到这里说明它被打碎了 —— 补一次通用退场，播完再摘掉引用。
      // 绝不能直接置 null：那等于"凭空消失"，也正是 F3 里那个幽灵碰撞箱的来源之一。
      const gone = v.hornetMissile;
      if (this.hornetProjectiles.get(gone.id) === gone) {
        // 同一个对象已经在飞行态表里（发射了）：只摘掉挂载引用，退场由飞行那条线负责
        v.hornetMissile = null;
      } else {
        if (!gone.exiting) EntityFX.despawn(gone);
        if (EntityFX.done(gone)) v.hornetMissile = null;
      }
    }
    if (e.segIdx != null) v.segIdx = e.segIdx;   // 节序号：多节链不做逐节插值
    // 链节连接（Leech 整条平滑绘制用）：0 = 无
    v.leadId = e.lead || 0;
    v.chainNextId = e.chainNext || 0;
    v.starArms = e.starArms | 0;         // Starfish 腕状态位图（5 bit）
    if (e.plateStyle) v.plateStyle = e.plateStyle;   // 名牌显示模式（头节经典 / 其余主角血条式）
    v.hpBarTag = e.hpBarTag || null;                 // 血条下方额外标签（召唤物 = 'Summon'）
    v.faction = factionOf(e);                        // 阵营 0/1/2（客户端只用于表现，不参与判定）
    v.isSummon = !!e.isSummon;
    v.chasing = !!e.chase;                           // 追击中（蚁族抖动频率 ×2）
    // 表现层状态【表驱动】：字段清单只在 net/protocol.js 的 FX_FIELDS 里声明一次。
    // 服务端按 get() 写、客户端按 as/merge 回填 —— 不存在"服务端加了字段、客户端没回填"。
    if (e.dead && !v.exiting) EntityFX.despawn(v);   // 先离场，再对齐退场进度
    const fx = e.fx;
    if (fx) {
      for (const k in FX_FIELDS) {
        const d = FX_FIELDS[k];
        const val = fx[k];
        if (d.merge === 'max') { if (val > (v[d.as] || 0)) v[d.as] = val; }
        else v[d.as] = val ? 1 : 0;
      }
    }
    // 朝向平滑跟随（服务端每帧给值，这里做一次短插值，转向更顺）
    if (e.facing != null) v.facing = lerpAngle(v.facing, e.facing, 0.35);
  }
  // 其它玩家（多人）：轻量视图，位置/花瓣全部来自服务端
  this._applyRemotePlayers(snap.players);
  // 公会 / 小队（服务端 attachSocial 附加的字段）：只做镜像，权威状态仍在服务端
  //   snap.sq = 自己的小队 { id, leader, members:[{sid,name,x,y,hp,maxHp,dead,me}] }
  //   snap.gd = 同一张图里的会友位置 [{name,x,y}]
  //   snap.players[].gt = 名牌右侧的公会标签
  this._applySocial(snap);

  // 消失：服务端已回收的个体 -> 播放完退场渐隐再移除
  this._farN = 0;   // 服务端不再下发远处坐标，F3 小地图只画视野内的
  // 恒定字段缓存同样只留本帧名单：这批 id 与服务端 conn.mobConst 的键完全一致，
  // 两端一起忘掉同一只生物，它下次再进视野时服务端会重发完整记录。
  if (eCst.size > eIds.size || eCst.size !== eIds.size) {
    for (const k of eCst.keys()) if (!eIds.has(k)) eCst.delete(k);
  }
  for (const v of this.mobs) {
    // 【退场强绑定】"从快照里消失"也必须走通用退场：不能凭空消失。
    // 服务端可能刚好在两次快照之间把生物打死并回收（那 0.1s 的死亡窗口很短），
    // 客户端压根没看见 dead —— 这时也要补一个退场动画。
    if (!v.gone && !seen.has(v.netId)) { v.gone = true; this._goneDirty = true; }
    if (v.gone && !v.exiting) EntityFX.despawn(v);
  }
}};

Object.assign(Game.prototype, GameSnapSystem);
