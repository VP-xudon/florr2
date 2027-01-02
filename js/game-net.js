// game-net.js — 网络视图应用（LocalServer 的 mixin）
//
// 远端玩家视图同步、投射物快照收养与插值、生物视图每帧推进、服务端事件分派入口。
// 挂到 LocalServer.prototype 上，方法体里的 this 仍然是服务器实例（逐行等价搬迁）。

const GameNetSystem = {
// 其它玩家（多人）：服务端下发的玩家列表 -> 普通 Player 视图。
// 【统一】视图本身就是 Player：花瓣实体、退场、血条、绘制全部走同一套代码。
// 这里只做三件事：① 位置/朝向的帧间插值端点 ② 装备还原 ③ 把花瓣记录塞进 netPetals。
_applyRemotePlayers(list) {
  if (!this.remotePlayers) this.remotePlayers = new Map();
  const seen = this._seenPlayers || (this._seenPlayers = new Set());
  seen.clear();
  for (const sp of list || []) {
    if (!sp) continue;
    seen.add(sp.id);
    let v = this.remotePlayers.get(sp.id);
    if (!v) {
      v = new Player();
      v.isRemote = true;
      v.id = sp.id;
      v.x = sp.x; v.y = sp.y;
      v.px = sp.x; v.py = sp.y; v.tx = sp.x; v.ty = sp.y; v.blend = 1;
      v.age = 0;                     // 出场 Q 弹从 0 开始（与本地玩家同一个 EntityFX.pop）
      v.modeT = 0;
      v.mode = 'normal';
      v.breath = 0; v.corpseT = 0;
      v.r = v.baseR;                 // Soil 体型由 _tickSoil 平滑过渡
      v.netPetals = new Map();       // 与本地玩家同一个字段、同一个键
      v._cardCache = new Map();      // key|rarity -> 卡对象（同一张卡永远同一个对象）
      this.remotePlayers.set(sp.id, v);
    }
    v.name = sp.name;
    v.level = sp.level || 1;
    v.gone = false;
    // 位置：与生物同一条管线 —— 只记插值起终点，由 _tickRemotePlayers 每帧还原。
    // 直接采信 25Hz 的快照坐标就是"别人一卡一卡地飘"（刷新率低的真正来源）。
    // 起点 = 上一条快照的权威位置（不是当前渲染位置）：两点都权威 -> 每帧位移严格均匀，
    // 与快照到达相位无关（用渲染位置当起点会形成反馈环，表现为绕着花心轻轻抖）。
    v.px = (v.tx == null) ? sp.x : v.tx;
    v.py = (v.ty == null) ? sp.y : v.ty;
    v.tx = sp.x; v.ty = sp.y;
    v.bt = 0; v.bdur = SNAP_DT;   // 与 Player._netLerp 同口径：协议间隔固定，速度才均匀
    v.facing = lerpAngle(v.facing || 0, sp.facing || 0, 0.35);
    const wasDead = v.dead;
    v.hp = sp.hp; v.maxHp = sp.maxHp;
    v.dead = !!sp.dead;
    v.deathRot = sp.deathRot || 0;
    v.invuln = sp.invuln || 0;
    // 花瓣插值的偏移基准（与本地玩家同一条口径，见 Player._netLerp）
    v.netSelf = { x: sp.x, y: sp.y };
    if (sp.hurtT > (v.hurtT || 0)) v.hurtT = sp.hurtT;
    // 状态类表现（远端不走 update，只能靠这几个字段驱动动画）
    v.mode = sp.mode || 'normal';
    v.poisoned = (sp.poison || 0) > 0.5;
    v.burrowT = sp.burrow ? 1 : 0;         // 只是一个"是否遁地"的开关，时长由服务端管
    // 复活：重播一次出场 Q 弹（与本地 resetForSpawn 同一个观感）
    if (wasDead && !v.dead) { v.age = 0; v.corpseT = 0; }
    // 装备：上行只带 key/rarity，按 PETAL_TYPES 还原（只用来画）。
    // 必须复用同一个卡对象：每次快照都造一批新卡，实体的 b.card 会一直"变旧"。
    v.slots = (sp.slots || []).map((c) => this._remoteCard(v, c));
    v.recompute();
    // 花瓣：快照记录 -> netPetals（键与本地玩家完全一致，见 petalNetKey）
    // 服务端省掉了"跟上一帧一样"的字段（hp / 是否脱轨 / 碰撞圆…），这里按同一张表
    // 用【这个玩家自己的】缓存补回 —— 缓存必须按玩家分开，两个玩家的同号槽位不是一回事。
    const map = v.netPetals || (v.netPetals = new Map());
    const cst = v._petalCst || (v._petalCst = new Map());
    const ids = v._petalCstIds || (v._petalCstIds = new Set());
    map.clear(); ids.clear();
    for (const q of sp.petals || []) {
      const k = petalNetKey(q.slot, q.sub, q.gen);
      ids.add(k);
      fillPetalThin(q, cst, k);
      map.set(k, q);
    }
    if (cst.size !== ids.size) for (const k of cst.keys()) if (!ids.has(k)) cst.delete(k);
    v._netSpan = this._snapDt;      // 与本地玩家同一条插值曲线
  }
  for (const [id, v] of this.remotePlayers) {
    if (seen.has(id)) continue;
    // 玩家离开：花瓣不是凭空消失 —— 全部转入共享的 petalExit 播完退场，
    // 视图保留到退场播完再删（见 _tickRemotePlayers）。
    for (const b of v.petals) {
      if (!b.exiting) {
        b.exitRot = v._petalExitRot(b);
        EntityFX.despawn(b);
      }
      v.petalExit.adopt(b);
    }
    v.petals = [];
    v.netPetals = null;
    v.gone = true;
  }
},

// 远端玩家的卡：按 key/rarity 缓存，同一张卡永远返回同一个对象（实体身份稳定）。
_remoteCard(v, c) {
  if (!c || !c.key) return null;
  const cache = v._cardCache || (v._cardCache = new Map());
  const k = c.key + '|' + (c.rarity || 'common');
  let card = cache.get(k);
  if (!card) {
    const type = PETAL_TYPES.find((t) => t.key === c.key);
    if (!type) return null;
    card = { type, rarity: c.rarity };
    cache.set(k, card);
  }
  return card;
},

_applyProjectiles(items, dt) {
  const seen = new Set();
  for (const item of items || []) {
    seen.add(item.id);
    let current = this.hornetProjectiles.get(item.id);
    // 【同一个实体】发射瞬间：服务端只是把同一枚尾针从"挂载"挪进"飞行"，
    // 客户端也必须沿用 Mounted 的那个对象（age / 红闪 / 入场进度全部连续），
    // 而不是另造一个 —— 否则就是"两个实体"，还会丢掉已经掉的血。
    if (!current && item.parentId != null) {
      const owner = this.mobViews.get(item.parentId);
      if (owner && owner.hornetMissile && owner.hornetMissile.id === item.id) {
        current = owner.hornetMissile;
        owner.hornetMissile = null;
        current.flight = true;
        this.hornetProjectiles.set(item.id, current);
      }
    }
    const isNew = !current;
    const view = current || Object.assign({}, item);
    if (isNew) {
      // 新实体：入场由实体引擎统一负责（与挂载态同一条曲线）
      EntityFX.spawn(view, 'projectile');
      view._kind = 'projectile';
      view.age = item.age || 0;
      view.hurtT = item.hurtT || 0;
    }
    const wasExiting = !!view.exiting;
    const px = current ? current.x : item.x;
    const py = current ? current.y : item.y;
    Object.assign(view, item);
    // 快照里 flight 是 0/1（JSON 友好），客户端统一成布尔 —— 渲染分支用 `=== false`
    // 判断"还挂在蒲公英上"，留成数字就永远判不中，会把挂载态的绒球当飞行体再画一遍。
    view.flight = !!item.flight;
    view._kind = 'projectile';
    view.px = px; view.py = py;
    view.tx = item.x; view.ty = item.y;
    view.blend = current ? 0 : 1;
    view.bt = 0;             // 插值计时归零（与 Player._netLerp 同口径，不夹停）
    // 快照的 exiting 只是"服务端已判退场"；本地必须走 EntityFX.despawn 才能拿到曲线参数
    if (item.exiting && !wasExiting) {
      view.exiting = false;
      EntityFX.despawn(view);
      view.exitT = item.exitT || 0;
    }
    this.hornetProjectiles.set(item.id, view);
  }
  for (const [id, projectile] of this.hornetProjectiles) {
    if (seen.has(id)) continue;
    EntityFX.despawn(projectile);
  }
},

// 服务端事件 -> 客户端表现（飘字 / 图鉴 / 反弹 / 抖动 / 聊天）。
// 分派走 EVT_HANDLERS 表：新增事件只加一行，不再改 if 链；handler 以 this = Game 调用。
_applyEvt(ev) {
  if (!ev) return;
  const h = EVT_HANDLERS[ev.kind];
  if (h) h.call(this, ev);
},

// 视图生物每帧推进：插值坐标 + 自身动画计时（AI/移动/战斗都在服务端）
_tickMobViews(dt) {
  for (const [id, projectile] of this.hornetProjectiles) {
    // 所有动画计时走统一实体引擎；退场播完才由引擎判定回收
    EntityFX.tickEntity(projectile, dt);
    if (!projectile.exiting && projectile.bt != null) {
      // 与远端玩家同一条插值（net/interp.js）：按时间推进、k 上限 KMAX
      interpSnap(projectile, dt, SNAP_DT, KMAX);
    }
    if (projectile.exiting && EntityFX.done(projectile)) this.hornetProjectiles.delete(id);
  }
  // 用【实际】快照间隔而不是常量 1/25：本地实现每帧都发快照，
  // 固定 1/25 会让插值每帧只走 41.7%，60Hz 下永远落后 4.7 帧、144Hz 落后 10 帧。
  const snapDur = this._snapDt || SNAP_DT;
  // 远处生物（不在屏幕附近）只贴位置、不做插值与动画计时：
  // 全图 4600+ 只，每帧给它们算插值/血条/轮廓纯属白做（本帧根本不会画）。
  const cx = this.camera.x, cy = this.camera.y;
  // 判定用屏幕矩形 + 200 余量（与渲染裁剪一致）。屏幕外个体只贴位置、不跑插值与动画计时；
  // 进屏后从"上一个权威点"重新起跑（bt 归零），不会跳变。
  // 可见范围随相机缩放变化（Antennae 拉远镜头）：屏幕尺寸 / z 才是世界里的可见宽度，
  // 剔除矩形必须跟着放大，否则"看得更远"却只给近处的生物做动画（远处的会闪一下才出现）。
  const _vz = this.camZoom || 1;
  const hw = this.W / (2 * _vz) + 200, hh = this.H / (2 * _vz) + 200;
  for (const m of this.mobs) {
    // 【退场必须推进】屏外的生物也要走退场计时 ——
    // 否则退场永远播不完，那只生物就永远回收不掉（实体泄漏 + 屏幕外突然消失）。
    if (m.exiting) EntityFX.tickEntity(m, dt);
    const dxc = m.tx - cx, dyc = m.ty - cy;
    if (dxc > hw || dxc < -hw || dyc > hh || dyc < -hh) {
      m.blend = 1;
      m.bt = m.bdur || snapDur;
      m.x = m.tx; m.y = m.ty;
      continue;
    }
    // 统一插值（net/interp.js 唯一实现）：按时间从上一个权威点线性走到当前权威点。
    // kMax = KMAX：生物走直线，允许少量外推补帧（快照迟到时不至于"停一下再窜过去"），
    // 但上限压低 —— 从屏幕外合流回来时（bt 已被置成满值）才不会先冲出去再被拉回。
    interpSnap(m, dt, snapDur, KMAX);
    const hm = m.hornetMissile;
    if (hm) {
      // 【统一实体引擎】挂载态尾针与飞行态是同一个实体：入场/红闪/退场只有一份计时。
      // 旧代码只在 exiting 时 tick，于是重装出来的新针 age 永远是 0 —— 没有入场动画。
      EntityFX.tickEntity(hm, dt);
      // 位置/朝向每帧由【挂点函数】重算（绘制 / F3 / 服务端判定读同一个函数）：
      // 本体正在插值移动，尾针不能停在上一份快照的位置上。
      if (!hm.flight && !hm.exiting && typeof MobFX !== 'undefined') {
        const hs = hm.drawSize || (m.drawSize * (((MobFX.tailOf(m) || MobFX.hornetTail || {}).size) || 0.3));
        const pt = MobFX.hornetTailPoint(m, hs);
        hm.x = pt.x; hm.y = pt.y; hm.facing = pt.a;
        hm.px = pt.x; hm.py = pt.y;
      } else if (!hm.exiting) {
        // 飞行态：与投射物/远端玩家同一条插值（net/interp.js 唯一实现）
        interpSnap(hm, dt, hm.bdur || snapDur, KMAX);
      }
    }
    // 主角血条模式（多节生物的非头节）：血条满血渐隐 / 掉血渐显 —— 视图不走 Mob.update，
    // 所以这个淡入淡出必须在这里推进，否则 hpBarA 永远是 0，血条根本不出现。
    if (m.plateStyle === 'player') m._tickHpBarA(dt);
    // 动画计时：出生渐显 / 受伤红闪 / 退场放大渐隐 —— 全部由实体引擎推进
    //（age / hurtT / exitT 只有一份来源，别再手写衰减）。
    if (!m.exiting) EntityFX.tickEntity(m, dt);
    m._tickHpSmooth(dt);          // 血条双层平滑（主条 + 缓冲条），与花朵血条同款
    // 大招进行中（蜘蛛原地自转）：它不走位，步态不会自然推进 ——
    // 腿要摆动就得补步态。补多少由 MobFX 引擎按物种声明给（与服务端口径一致）。
    MobFX.clientTick(m, dt);
    // 碰撞外形就绪后提取一次（与绘制同源）。
    // 必须走 Mob._ensureShape：它按本节实际贴图 artSvg 取轮廓。
    if (!m.shape && !m.gone) m._ensureShape();
  }
  // 退场播完的个体才真正移除（保持与其它实体一致的渐隐观感）。
  // 【不要每步都 filter】：它会分配一个 4000+ 元素的新数组，每步一次就是纯 GC 压力。
  // 只在确实标记过 gone 时、且最多 0.25s 清一次。
  // 【回收口径】EntityFX.done = 退场动画已播完；没播完的还在场（不许凭空消失）。
  if (this._goneDirty) {
    this._cleanAcc = (this._cleanAcc || 0) + dt;
    if (this._cleanAcc >= 0.25) {
      this._cleanAcc = 0;
      const keep = [];
      for (const m of this.mobs) {
        if (m.gone && EntityFX.done(m)) {
          // 回收时把视图映射一起清掉（否则 mobViews 一直涨，netId 复用会串）
          this.mobViews.delete(m.netId);
          continue;
        }
        keep.push(m);
      }
      this.mobs = keep;
      this._goneDirty = this.mobs.some((m) => m.gone);
    }
  }
},

// 其它玩家：与本地玩家【同一个推进入口】（Player._syncPetals）+ 位置插值 + 血条平滑。
// 不再有任何"远端专用"的花瓣镜像表：花瓣就是 Player.petals 里的普通实体，
// 由快照记录维护（见 Player._syncMirrorPetals）。
_tickRemotePlayers(dt) {
  if (!this.remotePlayers || !this.remotePlayers.size) return;
  const gone = this._remoteGone || (this._remoteGone = []);
  gone.length = 0;
  for (const v of this.remotePlayers.values()) {
    v.clock = (v.clock || 0) + dt;           // 无敌光晕等纯表现计时的唯一来源
    if (v.gone) {
      // 玩家已离开：只推进/回收退场花瓣，播完再删掉整个视图
      if (v.petalExit.length) v.petalExit.sweep(dt);
      if (!v.petalExit.length) gone.push(v.id);
      continue;
    }
    // 本体也是实体：受伤红闪的衰减与出场计时统一由实体引擎推进（远端玩家不走 update）。
    EntityFX.tickEntity(v, dt);
    // 纯表现计时：死亡旋转、无敌光晕、中毒脸色、呼吸、模式过渡（与本地同一套公式）
    v.tickRemoteVisuals(dt);
    // Soil 体型平滑过渡（只做半径，血量上限以快照为准）
    v._tickSoil(dt, true);
    // 位置插值（25Hz 快照 -> 每帧），与生物同一条曲线：只还原，不积分。
    // 唯一实现见 net/interp.js；k 上限 KMAX = 允许少量外推补帧，快照迟到时不停住。
    if (!v.gone) interpSnap(v, dt, this._snapDt || SNAP_DT, KMAX);
    v._tickHpBar(dt);                        // 别人头顶的血条也要有同样的淡入淡出
    v._tickPlateColor(dt);                   // 名牌等级字颜色：快速平滑追上"最高稀有度"
    v._syncPetals(dt, null, null);           // 花瓣实体：与本地玩家同一个函数（退场表也在里面推进）
  }
  for (const id of gone) this.remotePlayers.delete(id);
}};

if (typeof Game !== 'undefined') Object.assign(Game.prototype, GameNetSystem);
