// snapshot.js — 快照与可见性（LocalServer 的 mixin）
//
// 快照组装（其他玩家/花瓣/网/生物/投射物）、客户端可见半径 activeR、醒睡分区与就近唤醒。
// 挂到 LocalServer.prototype 上，方法体里的 this 仍然是服务器实例（逐行等价搬迁）。

// 醒/睡半径的【上限】（px，含 MOB_ACTIVE_PAD 之后的总半径）。
// 为什么必须有：Antennae（尤其 eternal，sight 9）把 camZoom 压到 0.1，
// 客户端的 viewRadius() = 视口半对角线 / camZoom ≈ 8500px，随 input.viewR 一路上行。
// 照单全收 = "整张花园都醒着"，而服务端每步成本随醒着的个体数线性上升（实测本机）：
//   醒 39 只 1.5ms ／ 77 只 2.4ms ／ 120 只 3.9ms ／ 149 只 5.6ms ／
//   245 只 10.9ms ／ 315 只 23ms ／ 660 只 96ms（一步）
// 固定步长调度器一帧最多补 3 步（server.js 的 createScheduler maxSteps: 3），
// 单步一旦超过约 5ms 就再也追不上墙钟 —— 实测"永恒触角在身"时
// 权威模拟只跑到墙钟的 12~16%（2.0s 墙钟只推进 0.3s 模拟时间）。
// 后果不是"掉帧"，而是【所有按 tick 计的东西一起变慢】：花瓣装填、被打碎后的复活、
// 生物 AI、冷却……用户报的"两次 R 换排后两组 Light 半天不出现、一卸下永恒触角立刻出现"
// 就是这一条（0.8s 的装填 = 5~7s 墙钟；一卸下 viewR 骤降 -> 立刻补完 -> 看起来"当帧回来"）。
// 上限 3000 = 醒着约 130 只、单步约 4.5ms（留足余量）：超过这个半径的个体照旧休眠，
// 与没有触角时完全一样；它们仍然进快照（_snapView 不设上限），所以是"看得见、但不跑 AI"。
const MOB_ACTIVE_CAP = 3000;
// 视野半径 -> 醒/睡半径（唯一口径）：钳下限、也钳上限。
const activeRFor = (viewR) => {
  const v = Number.isFinite(viewR) ? viewR : MOB_ACTIVE_R;
  return Math.min(MOB_ACTIVE_CAP, Math.max(MOB_ACTIVE_MIN, Math.max(0, v) + MOB_ACTIVE_PAD));
};

const SnapshotSystem = {
// ---------------- 醒/睡分区 ----------------
// 权威列表 this.ents 是【全图人口】（要进快照给小地图看），只有玩家【看得见】的个体
// 需要跑 AI/物理。拆成两张表：_act（醒着）/ _rest（睡着）。
//   · 半径 = 客户端上报的视野半径 + MOB_ACTIVE_PAD，并钳在 MOB_ACTIVE_CAP 以内（见 activeRFor）——
//     Antennae 拉远镜头后视野里的生物必须继续算 AI，但【上限】保证模拟时间不会掉出墙钟；
//   · 每步只遍历 _act；
//   · _rest 每 0.2s 扫一次，把够近的叫醒（_wakeNearby）；
//   · 数量对不上时自动重建（_rebuildPartition）—— 兜住"外部直接往 ents 塞个体"。
// 当前醒/睡半径（px）：视野半径 + 余量，钳下限与上限。多会话取最大（分区自愈用）。
activeR() {
  let v = 0;
  for (const s of this.sessions.values()) {
    const r = Number.isFinite(s.viewR) ? s.viewR : MOB_ACTIVE_R;
    if (r > v) v = r;
  }
  if (!(v > 0)) v = MOB_ACTIVE_R;
  return activeRFor(v);
},

// 单只生物"是否醒着"的【唯一判据】（分区 / 周期唤醒 / 每步休眠都读它）。
//   · 死掉的个体必须留在醒着：退场动画还要继续推进（EntityFX.tickEntity）；
//   · 多节生物按【整条链】判定：锚点取链头，半径加上整条链长 ——
//     否则链尾进视野时链头还在睡，_solveChains 没有头可解，那半条链会僵在原地。
//   · 多会话：只要落在【任意一个】玩家的醒/睡半径内就醒着。
//   · 死亡玩家照样算：他还在用尸体视角看世界，视野里的生物必须继续跑 AI/物理，
//     否则"一死全场就冻住"。死亡只影响"谁可以被追"（见 _nearestPlayer），不影响醒/睡。
//   · 【召唤物永远醒着】：它是玩家拥有的实体，追出视野后若跟着睡，就会僵在半路
//     —— 观感是"召唤物追着追着就不动了"。它数量极少（每张卡一只），不构成负载问题。
//   · 【被召唤物盯上的敌人也醒着】见 _summonNear()。
// 每步预计算一次各会话的唤醒半径（sysMobs 开头调；_isAwake 在步内只读缓存）。
// 旧实现每次判唤醒都遍历会话 + 调 activeRFor + Number.isFinite：
// 醒着的个体每步判一次、休眠的每 0.2s 判一次，实测占 step 6%。
_refreshWakeCtx() {
  const ctx = this._wakeCtx || (this._wakeCtx = []);
  ctx.length = 0;
  for (const s of this.sessions.values()) {
    const p = s.player;
    if (!p || s.detachedAt) continue;          // 掉线中的人不再唤醒远处的生物
    const v = Number.isFinite(s.viewR) ? s.viewR : MOB_ACTIVE_R;
    ctx.push({ p, R: activeRFor(v) });
  }
  this._wakeT = this.t;
  this._wakeN = this.sessions.size;
  return ctx;
},
_isAwake(m) {
  if (m.dead) return true;
  if (m.isSummon) return true;
  const head = (m._head && !m._head.dead) ? m._head : m;
  const chain = head._chainLen || 0;
  if (this._summonNear(head)) return true;
  const ctx = (this._wakeT === this.t && this._wakeN === this.sessions.size && this._wakeCtx)
    ? this._wakeCtx : this._refreshWakeCtx();
  for (let i = 0; i < ctx.length; i++) {
    const w = ctx[i];
    const p = w.p;
    const lim = w.R + chain;
    const dx = head.x - p.x, dy = head.y - p.y;
    if (dx * dx + dy * dy <= lim * lim) return true;
  }
  return false;
},

// 召唤物列表缓存：_isAwake 每步被调用 N 次（N = 醒着 + 尝试唤醒的个体数），
// 若每次都扫全表找召唤物就是 O(N²)。这里每步重建一次（召唤物数量是玩家数级别，
// 成本可忽略），_isAwake 只做"遍历这几只 + 比距离"。
// 返回值：是否存在距 (x,y) 在【该召唤物锁敌半径】内的召唤物。
_rebuildSummonCache() {
  const c = this._summonCache || (this._summonCache = []);
  c.length = 0;
  for (const m of this.ents) {
    if (m && m.isSummon && factionOf(m) === FACTION.PLAYER && !m.dead) c.push(m);
  }
},
_summonNear(head) {
  const c = this._summonCache;
  if (!c || !c.length) return false;
  const hx = head.x, hy = head.y;
  for (let i = 0; i < c.length; i++) {
    const e = c[i];
    if (e.dead) continue;
    // 锁敌半径与 _pickTarget 同口径：sightR × MOB_DEAGGRO_K
    const sr = (e.sightR || MOB_SIGHT_R) * MOB_DEAGGRO_K;
    if (dist2(hx, hy, e.x, e.y) <= sr * sr) return true;
  }
  return false;
},

_rebuildPartition() {
  const act = this._act || (this._act = []);
  const rest = this._rest || (this._rest = []);
  act.length = 0; rest.length = 0;
  if (!this.sessions.size) return;
  for (const m of this.ents) {
    if (this._isAwake(m)) act.push(m);
    else rest.push(m);
  }
},

_wakeNearby() {
  const rest = this._rest, act = this._act;
  if (!rest) return;
  let n = 0;
  for (let i = 0; i < rest.length; i++) {
    const m = rest[i];
    if (this._isAwake(m)) { act.push(m); continue; }
    rest[n++] = m;
  }
  rest.length = n;
},

// ---- 快照裁剪口径：谁值得下发 ----
// 返回 null = 不裁剪（没有玩家可作基准时，例如"世界刚建、还没人进来"）。
// 注意判据用的是【权威玩家位置】，不是相机位置：相机偏移/缩放在客户端，
// 服务端只知道"这个人站在哪 + 他能看多远"，两者相加就是视野。
_snapView(sess, p) {
  if (!p) return null;
  const raw = (sess && Number.isFinite(sess.viewR)) ? sess.viewR : MOB_ACTIVE_R;
  // 【双保险】：applyInput 已经把 viewR 钳过一遍，但快照裁剪是"一条消息能膨胀到多大"的
  // 最后一道闸 —— 任何绕过 applyInput 的写入路径（旧存档恢复、调试注入、以后新增的入口）
  // 都在这里被截住。这里同样按【这个玩家的权威装备】算上限（viewCapOf），
  // 而不是一个所有人共用的常数。超上限按上限算，不是丢弃：正常客户端不受影响。
  const cap = (typeof viewCapOf === 'function') ? viewCapOf(p) : VIEW_R_MAX;
  const vr = Math.min(cap, Math.max(0, raw));
  const r = Math.max(SNAP_NEAR_MIN, vr + SNAP_NEAR_PAD);
  return { x: p.x, y: p.y, r, r2: r * r };
},

// 单只生物是否落在裁剪半径内。
// 【稀有度例外】Super / Eternal 永远下发：Boss 血条按稀有度挑个体，
// 一旦它们被裁掉，玩家在视野边缘就会"Boss 血条突然消失"。
_inView(view, x, y, rarity) {
  if (!view) return true;
  if (rarity === 'super' || rarity === 'eternal') return true;
  const dx = x - view.x, dy = y - view.y;
  return dx * dx + dy * dy <= view.r2;
},

// ---- 快照：纯数据，可 JSON 序列化 ----
// dt = 本快照覆盖的模拟时长。客户端用它算插值步长，
// 高刷新率屏幕（144Hz）下才不会被固定 1/25 拖成"永远追不上"。
snapshot(dt, sessId) {
  const sess = this.session(sessId);
  const p = sess ? sess.player : null;
  // 裁剪基准只算一次，四张表（生物 / 投射物 / 网 / 其它玩家）共用同一个圆。
  // 以前是各写各的：只有生物被裁过，投射物和网全图下发（实测投射物比生物还大）。
  const view = this._snapView(sess, p);
  return {
    t: this.t,
    dt: dt || SNAP_DT,
    // 我当前在哪张地图：客户端据此校验"本地这张图"是不是服务端认为的那张
    //（传送门换图时先收到 warp 事件，但快照是权威 —— 两边不一致就以服务端为准重载）。
    map: this.name || null,
    // 服务端已实装的地图名。客户端拿它决定"哪几道门是通的"（见 game-map.js 的
    // _portalOpen）：地图上画着、但目标图还没实装的门不该吸人。
    // 同一份数组引用，序列化出来就是几个字符串，12.5Hz 的代价可忽略。
    maps: (this.bus && this.bus.worldNames) ? this.bus.worldNames() : null,
    player: p ? {
      x: p.x, y: p.y, hp: p.hp, maxHp: p.maxHp, shield: p.shield || 0, dead: p.dead,
      invuln: p.invuln, killedBy: p.killedBy, bodyDmg: p.bodyDmg,
      // 经验 / 等级（服务端权威）：左上角状态框的等级条直接读这三个字段。
      xp: p.xp || 0, level: p.level || 1, xpNext: p.xpNext || 0,
      // 表现层状态：受伤红闪由服务端置位，必须下发，否则客户端永远不会红闪。
      // deathRot 也在服务端 die() 里随机生成，不下发客户端尸体就不会旋转。
      hurtT: p.hurtT || 0, deathRot: p.deathRot || 0,
      // 传送落地冷却（秒）：客户端据此在冷却期里不吃门引力，否则本地预测
      // 会和服务端（冷却中、没引力）抢位置 —— 表现就是刚落地就被拽回门心。
      portalFreeT: p.portalFreeT || 0
    } : null,
    // 花瓣战斗状态：客户端不跑战斗，只按这里的 hp/hurtT/dead 做表现。
    // 一张卡可能对应多个独立实体（Light 的每个光点）：用 (slot, sub, gen) 唯一定位。
    // gen = 世代号：滞留型花瓣（Pollen / Honey）脱轨后重新装填，同一槽会同时存在多批实体。
    // 滞留实体的位置与速度也由服务端下发：它们会被生物硬碰撞推挤。
    petals: this._snapPetals(p),
    // 其它玩家（多人）：只带表现必需字段 + 他们的花瓣，客户端用轻量视图对象绘制。
    players: this._snapOtherPlayers(sess),
    // 场级实体（网）：玩家的网 + 蜘蛛自铺/大招的网，全部下发。
    // 客户端只渲染这里下发的网；玩家网与蜘蛛网共用同一套生成 / 到期 / 退场流程。
    webs: this._snapWebs(view),
    // 近处个体下发完整记录；远处个体只下发坐标（farMobs），供 F3 小地图全图显示。
    ents: this._fillEnts(view),
    farMobs: this._farBuf || [],
    farTotal: this._farEnts || 0,
    projectiles: this._fillHornetProjectiles(view)
  };
},

// 除“我”以外的所有会话玩家：位置 / 血量 / 装备 / 花瓣状态。
// 每个会话有自己的花瓣缓冲（_petalBuf 是共享的，多个玩家同时打包会互相覆盖）。
_snapOtherPlayers(sess) {
  const out = this._playerBuf || (this._playerBuf = []);
  let n = 0;
  for (const s of this.sessions.values()) {
    if (s === sess) continue;
    // 掉线中的会话【不下发】：点 ×（removeSession）和掉线／关标签页（detachSession）
    // 都要让别人立刻看不见这朵花。掉线宽限期只为了让本人重连时不丢进度，
    // 不是让别人盯着尸体看 30 秒。
    if (s.detachedAt) continue;
    const p = s.player;
    if (!p) continue;
    const o = out[n] || (out[n] = {});
    o.id = s.id;
    o.name = p.name;
    o.level = p.level || 1;      // 别人名牌下方显示 "Lv. n"（等级只由服务端权威给）
    o.x = p.x; o.y = p.y;
    o.hp = p.hp; o.maxHp = p.maxHp; o.shield = p.shield || 0;
    o.dead = !!p.dead;
    o.facing = p.facing || 0;
    o.hurtT = p.hurtT || 0;
    o.deathRot = p.deathRot || 0;
    o.invuln = p.invuln || 0;
    // 纯表现的"状态类"字段：远端玩家不走 Player.update，没有它们就会停在第一帧。
    //   mode   : 'normal' / 'reach' / 'detect'（眼睛形状；客户端自己做 0.15s 过渡）
    //   poison : 中毒脸色强度 0..1（服务端已经平滑过，客户端再 damp 一次即可）
    //   burrow : 是否遁地（本体不画，只留地面阴影）
    o.mode = p.mode || 'normal';
    o.poison = p.poisonFx || 0;
    o.burrow = p.burrowT > 0 ? 1 : 0;
    o.slots = (p.slots || []).map((c) => (c && c.type) ? { key: c.type.key, rarity: c.rarity } : null);
    o.petals = this._snapPetals(p,
      s._petalBuf || (s._petalBuf = []),
      s._petalHas || (s._petalHas = new Uint8Array(32)));
    n++;
  }
  out.length = n;
  return out;
},

// 快照里的花瓣状态：必须覆盖"有卡但此刻没有实体"的槽位。
// 花瓣打碎后 _destroyPetal 只打 dead 标记并进入 reload，实体要到下一帧才移出 p.petals；
// 若不补齐 dead 记录，客户端按 (slot, sub, gen) 找不到条目，就会留下一片
// 既不碎裂也不进入装填、且不参与伤害结算的幽灵花瓣。
_snapPetals(p, buf, has) {
  // 与 _fillEnts 同一套对象复用：25Hz 下每帧 new 一个数组 + 十几个对象是纯 GC 负担。
  // 快照是同步消费的（客户端在本次 step 里读完），没有人会把数组留到下一帧。
  const out = buf || (this._petalBuf || (this._petalBuf = []));
  let n = 0;
  if (!p) { out.length = 0; return out; }
  // 一趟扫完：下发实体的同时记下"哪些槽已有实体记录"，
  // 省掉后面"每槽再扫一遍 p.petals"的 O(槽×花瓣)。
  const slots = p.slots || [];
  let hasSlot = has;
  if (!hasSlot || hasSlot.length < slots.length) {
    hasSlot = new Uint8Array(Math.max(32, slots.length));
  }
  hasSlot.fill(0);
  for (const b of p.petals) {
    const o = out[n] || (out[n] = {});
    o.slot = b.slotIndex; o.sub = b.sub || 0; o.gen = b.gen || 0;
    o.hp = b.hp; o.maxHp = b.maxHp;
    o.hurtT = b.hurtT || 0; o.dead = !!b.dead;
    // 所有花瓣都下发位置与速度：客户端不自行模拟花瓣运动，
    // 否则脱轨飞行段会与服务端物理不一致（表现为飞出后闪现回轨道）。
    o.x = b.x; o.y = b.y; o.vx = b.vx || 0; o.vy = b.vy || 0;
    // 实体形态：是否已脱轨（飞行体 / 落位体）、自走型（月石）、碰撞圆、绘制直径、自转角速度。
    // 客户端靠这几个字段把【别人的花瓣】画成和本地一模一样 ——
    // 少了它们，远端的月石只有默认花瓣大小、导弹飞出去也不转向（就是"乱飞"）。
    // 对象是复用的，所以每个键都必须显式赋值，不能只在为真时写（会残留上一帧的值）。
    o.cst = b.coralStage || 0;   // Coral 碎裂阶段（0/1/2 → 1/2/4 块；客户端据此同步槽状态与卡面碎裂）
    o.st = b.stationary ? 1 : 0;
    o.sm = b.selfMove ? 1 : 0;
    o.an = b.anchor ? 1 : 0;
    o.cr = b.cr || 0;
    o.as = b.artSize || 0;
    o.sr = b.selfRate || 0;
    // 阵型整簇的绘制朝向（含簇自转）。只有阵型子体有 drawRot，
    // 其它花瓣是 null —— 客户端据此判断"这一片要不要用服务端朝向"。
    // 不下发它，客户端只能用"整簇中心方位 + 固定偏移"还原，拿不到簇自转，
    // 各子体朝向就会和位置布局慢慢错开（整簇被拧散）。
    o.dr = (b.drawRot == null) ? null : b.drawRot;
    // 只有【主花瓣(sub=0)】才算"这个槽已有记录"：爆炸子弹（sub=1..N）和主花瓣共用槽位，
    // 若它们把 hasSlot 占住，主花瓣被移除后就不会补 dead 占位记录，客户端本地实体
    // 匹配不到记录 → 不走 _killPetalBody → 看不到爆炸/不会进装填。
    if ((b.sub || 0) === 0 && b.slotIndex >= 0 && b.slotIndex < hasSlot.length) hasSlot[b.slotIndex] = 1;
    n++;
  }
  for (let i = 0; i < slots.length; i++) {
    const c = slots[i];
    if (!c) continue;
    if (hasSlot[i]) continue;   // 该槽已有实体记录（含"已碎但还没被移除"的多体子体）
    // 一卡多体（Light 等）按实体数补齐，否则客户端只杀得掉 sub 0，其余照旧是幽灵。
    // 数量含 Duplicator 加成（与实体/卡面同一口径）。
    const cnt = (typeof CardRenderer !== 'undefined' && typeof CardRenderer.petalCountOf === 'function')
      ? CardRenderer.petalCountOf(p, c, i)
      : ((typeof CardRenderer !== 'undefined' && CardRenderer.lightSubCount)
        ? CardRenderer.lightSubCount(c.type, c.rarity) : 1);
    const gen = ((p._petalGen && p._petalGen[i]) | 0);
    for (let sub = 0; sub < Math.max(1, cnt); sub++) {
      // 同槽同子号已经有记录（如爆炸子弹 sub=1..N）就不再补占位，避免同键重复记录
      let exists = false;
      for (let j = 0; j < n; j++) {
        const q = out[j];
        if (q.slot === i && (q.sub || 0) === sub) { exists = true; break; }
      }
      if (exists) continue;
      const o = out[n] || (out[n] = {});
      o.slot = i; o.sub = sub; o.gen = gen;
      o.hp = 0; o.maxHp = 0; o.hurtT = 0; o.dead = true;
      o.x = 0; o.y = 0; o.vx = 0; o.vy = 0;
      o.st = 0; o.sm = 0; o.an = 0; o.cr = 0; o.as = 0; o.sr = 0; o.dr = null;
      n++;
    }
  }
  out.length = n;
  return out;
},

// 快照里的【场级实体】（网）：单一来源 this.fields（玩家网 + 蜘蛛自铺/大招的网合并）。
// id 全部来自 nextEntityId()（单调），客户端按 id 对齐，不会下标漂移。
// 只下发"是什么状态"，入场/退场的动画进度由客户端 EntityFX 按 exitT 对齐。
// 【按距离裁剪】半径要加上网自己的半径：一张 r=200 的网，圆心在视野外 150px 时
// 它的边缘仍然盖在玩家脚下，裁掉就是"站在网里却没有减速"。
_snapWebs(view) {
  const out = this._webBuf || (this._webBuf = []);
  const fields = this.fields;
  const len = fields.length;
  let n = 0;
  for (let i = 0; i < len; i++) {
    const f = fields.get(i);
    if (!f) continue;
    if (view) {
      const dx = f.x - view.x, dy = f.y - view.y;
      const lim = view.r + (f.r || 0);
      if (dx * dx + dy * dy > lim * lim) continue;
    }
    const o = out[n] || (out[n] = {});
    o.id = f.netId;
    o.x = f.x; o.y = f.y; o.r = f.r;
    o.exiting = !!f.exiting; o.exitT = f.exitT || 0;
    o.owner = f.owner || null;   // 'mob' = 敌方蛛网（只减速玩家），其它 = 玩家网（只减速生物）
    n++;
  }
  out.length = n;
  return out;
},

// ---- 快照里的生物数组 ----
// 复用同一批对象，避免每次快照创建数千个新对象。
// 快照在本步内被同步消费；远端实现会先序列化，都不会保留到下一个快照。
// view = _snapView() 的结果：给了就【只给视野内的个体组装完整记录】，
// 远处个体只把坐标写进 this._farBuf（扁平 [x0,y0,x1,y1,…]，F3 小地图全图显示用）。
_fillEnts(view) {
  const src = this.ents;
  const buf = this._entBuf || (this._entBuf = []);
  const farBuf = this._farBuf || (this._farBuf = []);
  farBuf.length = 0;
  let n = 0, far = 0;
  for (let i = 0; i < src.length; i++) {
    const m = src[i];
    if (!this._inView(view, m.x, m.y, m.rarity)) { far++; farBuf.push(m.x, m.y); continue; }
    let o = buf[n];
    if (!o) o = buf[n] = {};
    o.id = m.netId; o.typeId = m.type.id; o.rarity = m.rarity; o.level = m.level;
    o.x = m.x; o.y = m.y; o.facing = m.facing; o.hp = m.hp; o.maxHp = m.maxHp; o.dead = m.dead;
    // 速度：客户端 physicsPush 的"接近速度"项需要生物真实速度。
    // 不下发时客户端把生物冲过来的动能整段丢掉，玩家预测位置会持续偏离权威位置。
    o.vx = m.vx || 0; o.vy = m.vy || 0;
    // 多节生物：头节(12_h 带触角) / 身体节(12_b) 用不同贴图，必须下发否则客户端画不出区分
    o.artSvg = m.artSvg || null;
    o.pollenShot = !!m.pollenShot;      // Bumble Bee 产出的 Pollen，客户端据此标记视图
    // 受伤齐射（Dandelion）：每颗绒球 2 bit 的状态位图
    // （0 挂着 / 1 已发射 / 2 被打掉）。客户端据此画"整根柄 / 残留黑柄 / 没有"。
    o.puff = (m.type && m.type.puffSalvo && m.puffState) ? (m.puffState.mask | 0) : 0;
    // 多节生物的节序号：客户端据此不做逐节插值（见 game.js），保证整条刚性对齐、顺序不错
    o.segIdx = (m.segIdx != null) ? m.segIdx : null;
    // 链节连接：前/后一节的 netId（0 = 无）。Leech 客户端据此在链头处把整条一次画成平滑弯曲的黑条
    o.lead = (m._lead && !m._lead.dead) ? m._lead.netId : 0;
    o.chainNext = (m._next && !m._next.dead) ? m._next.netId : 0;
    // 名牌显示模式（'classic' 经典 / 'player' 主角血条式），见 sim/mob.js Mob.draw
    // Starfish 腕状态位图（5 bit，1 = 该腕已缩短）；客户端据此做逐条伸缩动画
    o.starArms = m.starArmMask | 0;
    o.plateStyle = m.plateStyle || null;
    // 血条下方额外标签（召唤物 = 'Summon'）与阵营：客户端只负责画/选目标，不做玩法判断
    o.hpBarTag = m.hpBarTag || null;
    o.faction = factionOf(m);
    o.isSummon = !!m.isSummon;
    // 追击中（纯表现）：蚁族据此把翅膀/牙的抖动频率翻倍
    o.chase = !!m.chasing;
    // 表现层状态【表驱动】：字段清单只在 net/protocol.js 的 FX_FIELDS 里声明一次，
    // 这里按表写值，客户端 _applySnap 按同一张表回填 —— 不可能只改一半。
    const fxo = m._snapFx || (m._snapFx = {});
    for (const k in FX_FIELDS) fxo[k] = FX_FIELDS[k].get(m);
    o.fx = fxo;
    const hm = m.hornet && m.hornet.missile;
    // 弹体与导弹同样按母体复用一套对象（每条母体自己的池），避免 25Hz 下持续造对象。
    const mo = hm ? (m._snapMissile || (m._snapMissile = {})) : null;
    if (mo) {
      mo.id = hm.id; mo.x = hm.x; mo.y = hm.y; mo.facing = hm.facing;
      mo.vx = hm.vx; mo.vy = hm.vy; mo.flight = !!hm.flight;
      mo.hp = hm.hp; mo.maxHp = hm.maxHp;
      mo.hurtT = hm.hurtT || 0; mo.age = hm.age || 0;
      mo.exiting = !!hm.exiting; mo.exitT = hm.exitT || 0;
      mo.dead = !!hm.dead; mo.radius = hm.radius || 0; mo.drawSize = hm.drawSize || 0;
      mo.kind = hm.kind || null;   // 挂载尾针种类（Hornet / Wasp：客户端据此画对应素材/尖端角）
    }
    o.hornetMissile = mo;
    n++;
  }
  buf.length = n;
  this._farEnts = far;      // 远处个体数量（farBuf 里是它们的坐标，F3 小地图用）
  return buf;
},

// 飞行中的投射物（Hornet 尾针 / Dandelion 绒球）。
// 以前全图下发：实测比生物表还大（蒲公英一次齐射就是几十个），而且它们全都是
// "离得近才有意义"的东西 —— 远处一颗绒球在屏幕上连 1px 都不到。
_fillHornetProjectiles(view) {
  const src = this.hornetProjectiles || new Map();
  const out = this._projectileBuf || (this._projectileBuf = []);
  let i = 0;
  for (const p of src.values()) {
    if (!this._inView(view, p.x, p.y, null)) continue;
    const o = out[i] || (out[i] = {});
    o.id = p.id; o.parentId = p.parentId;
    o.x = p.x; o.y = p.y; o.facing = p.facing;
    o.hp = p.hp; o.maxHp = p.maxHp; o.hurtT = p.hurtT || 0;
    o.age = p.age || 0; o.exiting = !!p.exiting; o.exitT = p.exitT || 0;
    o.dead = !!p.dead; o.radius = p.radius || 0; o.drawSize = p.drawSize || 0;
    // 投射物种类：'puff' = Dandelion 绒球（圆形绘制），null = Hornet 尾针（贴图）
    o.kind = p.kind || null;
    o.art = p.art || null;
    // 挂载态（还长在蒲公英上）：客户端不把它当飞行体画，本体自己画
    o.flight = (p.flight === false) ? 0 : 1;
    // 绒球飞行时拖在身后的黑柄（长度/线宽）：客户端没有母体对象，必须随实体下发
    o.stem = p.stem || 0;
    o.stemW = p.stemW || 0;
    i++;
  }
  out.length = i;
  return out;
}};

if (typeof LocalServer !== 'undefined') Object.assign(LocalServer.prototype, SnapshotSystem);
