// sys.js — 每 tick 系统（LocalServer 的 mixin）
//
// 玩家/生物/推挤/链体/场地/特性的固定顺序推进，以及按实体分片的战斗结算入口。
// 挂到 LocalServer.prototype 上，方法体里的 this 仍然是服务器实例（逐行等价搬迁）。

const SysSystem = {
// ---------------- 步进系统表 ----------------
// 每一步按【固定顺序】跑这些系统；加/删一步只改这张表 + 加/删一个 sys* 方法，
// 不再往一个 300 行的 step() 里插代码。前后依赖写在各方法的注释里。
step(dt) {
  this.t += dt;
  // 掉落认领回收不依赖活跃玩家：空世界仍持续清理有限期限记录，
  // 防止玩家离开后永久保留过期 Map 项。实现放在掉落系统，不影响模拟行为。
  if (typeof this.sysDropClaims === 'function') this.sysDropClaims(dt);
  if (!this.map) return;
  // 没有玩家的世界：生物冻结不跑 AI，但人口维持照常跑 —— 被清掉的区/初始化残留的缺口
  // 会在空世界继续补足，不会等下一个玩家进来才开始补。
  if (!this.sessions.size) { this.sysSpawn(dt); return; }
  // 掉线超时的会话在这里清掉（放在系统之前：这一步起就不再参与快照/推挤）
  this.purgeDetached();
  if (!this.sessions.size) { this.sysSpawn(dt); return; }
  for (let i = 0; i < STEP_SYSTEMS.length; i++) this[STEP_SYSTEMS[i]](dt);
  // 广播事件（聊天 / 伤害飘字 / 系统公告）在一步结束时复制进每个会话，
  // 这样多会话各自 drain 都不会漏收，也不会互相拿到别人的定向事件。
  this._fanoutEvents();
},

// 1) 玩家权威副本 + 检查点 + 召唤物跟随 + 多实体卡重装填
sysPlayer(dt) {
  // 特效输出临时静音：治疗飘字等表现由客户端预测副本负责，
  // 否则同一帧服务端与客户端各弹一次（会看到两个数字）。
  const _sup = PetalFX._suppress;
  PetalFX._suppress = true;
  try {
    // 只把"醒着的"生物交给玩家：花瓣能碰到的生物一定在 activeR()（视野 + 余量）内，
    // 而全量 ents（4000+）每帧扫一遍纯属浪费（这一项曾占 1.5ms/步）。
    const near = this._act || this.ents;
    for (const sess of this.sessions.values()) {
      const p = sess.player;
      if (!p) continue;
      // 掉线中的会话（等重连宽限期内）在世界上【不存在】：不推进位置、不跑花瓣、不解锁检查点。
      // 只有 detachedAt 为 0（真正在线）的会话才参与模拟。
      if (sess.detachedAt) continue;
      p.mode = (sess.input && sess.input.mode) || 'normal';
      const dx = (sess.input && sess.input.dx) || 0;
      const dy = (sess.input && sess.input.dy) || 0;
      if (!p.dead) p.update(dt, { x: dx, y: dy }, this.map, near);
      else p.update(dt, { x: 0, y: 0 }, this.map, near);

      // 复活区域解锁：站在某个 checkpoints 区域里即解锁（0.2s 查一次足够）
      sess.cpAcc = (sess.cpAcc || 0) + dt;
      if (sess.cpAcc >= 0.2) { sess.cpAcc = 0; this._checkCheckpoints(sess); }

      // 召唤物跟随卡槽：主人把 Ant Egg 换下去，它的召唤物一起退场。
      // 之前卸下卡片只移除了花瓣实体，召唤物会一直留在场上。
      if (p.slots) {
        for (const m of this.ents) {
          if (!m || !m.isSummon || !m.summonFrom || m.dead) continue;
          if (m.followEnt && m.followEnt !== p) continue;
          const sc = m.summonFrom;
          const c = p.slots[sc.slotIndex];
          if (!c || (c.type && c.type.slug) !== sc.slug) {
            m.dead = true;
            EntityFX.despawn(m);
          }
        }
      }

      // 多实体卡（Light）的独立重装填：到点各自满血复活（卡片不进入 reload）
      // 【必须把坐标拉回花朵中心】：死亡实体就地冻结，复活时沿用旧坐标,
      // 会在贴身位置凭空出现并立刻判定命中。
      for (const b of p.petals) {
        // respawnT 可能是 0（官方 reload=0 的多体卡，如 Blueberries）：不能用 >0 判断，
        // 否则 respawnT=0 的实体会被跳过、永远不复活。只用 null/undefined 区分"没有重装填计时"。
        if (!b.dead || b.respawnT == null) continue;
        // 内容物还活着：这个蛋的重装填被挂起（召唤物死亡时才解除）
        if (b.holdRespawn) {
          const u = b.summonUnit;
          const gone = !u || u.dead || this.ents.indexOf(u) < 0;
          if (gone) {
            b.holdRespawn = false;
            b.summonUnit = null;
            const rt = (typeof p.reloadTimeOf === 'function' ? p.reloadTimeOf(b.card) : petalReloadOf(b.card));
            // 0 装填不能走 `|| 60`（会被当成 60 秒）：直接 0 = 下一 tick 复活
            b.respawnT = (rt > 0) ? rt : 0;
          } else {
            continue;
          }
        }
        b.respawnT -= dt;
        if (b.respawnT <= 0) {
          b.respawnT = 0;
          b.dead = false;
          b.hp = b.maxHp;
          // 复活 = 重新入场：清掉上一次的退场标记与红闪（否则 exiting 恒真、永远不再受击闪红）
          EntityFX.spawn(b, 'petal');
          b.x = p.x; b.y = p.y;      // 回到花朵中心，再从花瓣轨道飞出去
          b.vx = 0; b.vy = 0;
        }
      }
    }
  } finally { PetalFX._suppress = _sup; }
},

// 生物当前最该关注的玩家：离它最近的活人（多会话）。
// 死亡玩家不作为 AI 目标，但仍保留在会话里等待复活。
_nearestPlayer(m) {
  // 玩家侧实体（召唤物）不把玩家当目标：它的领队是 followEnt，
  // 打谁由 Mob._pickTarget 从【异阵营】实体里选。以前这里会返回玩家，
  // 只是 _pickTarget 自己把结果丢了 —— 现在在源头就断开，少一次误导。
  const fv = m.faction;
  if ((typeof fv === 'number' && fv === fv) ? fv === FACTION.PLAYER : false) return null;
  let best = null, bestD = Infinity;
  for (const s of this.sessions.values()) {
    const p = s.player;
    if (!p || p.dead || s.detachedAt) continue;   // 掉线中的人不会被追
    const d = dist2(m.x, m.y, p.x, p.y);
    if (d < bestD) { bestD = d; best = p; }
  }
  return best || this.player;
},

// 2) 生物：AI + 移动 + 退场回收。顺带建好 this._awake（后面推挤/战斗/链解算都读它）
sysMobs(dt) {
  //    远处生物【休眠】：全图人口按生成表铺开，但只有玩家视野范围内的才跑 AI/物理，
  //    所以"全图 1000+ 只"不会拖垮帧率（服务端人口 ≠ 服务端负载）。
  //
  //    【醒/睡分区】把 this.ents 拆成 _act（跑 AI/物理）与 _rest（休眠）。
  //    每步只遍历 _act；_rest 每 0.2s 扫一次，把进入 activeR() 的个体叫醒。
  //    醒/睡边界最多 0.2s 延迟（边界远在屏幕外，玩家 0.2s 走不到），不影响体感。
  const act = this._act || (this._act = []);
  const rest = this._rest || (this._rest = []);
  // 【醒着的个体收进一个复用数组】：下面"玩家推挤 / 两两推挤 / 战斗"三步直接遍历它，
  // 数组本体复用（length = 0），不产生垃圾。
  const awake = this._awake || (this._awake = []);
  awake.length = 0;
  // 分区自愈：外部代码（/summon、生成器）若直接往 this.ents 塞了个体，分区会缺人 ——
  // 数量对不上就重建一次（否则新个体永远不跑 AI，看起来像"召唤出来是木桩"）。
  if (act.length + rest.length !== this.ents.length) this._rebuildPartition();
  // 召唤物缓存：_isAwake 要靠它判断"这只敌人是否被某个召唤物盯上"（见 _summonNear）。
  // 必须每步重建 —— 召唤物会移动，缓存过期会让敌人在地图另一端被误判成"醒着"。
  this._rebuildSummonCache();
  // 每步只算一次各会话的唤醒半径（旧实现：每个待判定的生物都重算一遍 activeRFor，
  // _wakeNearby 每 0.2s 扫全图 2500 只时等于白算几千次）。
  this._refreshWakeCtx();
  // 周期性唤醒：玩家会走动，睡着的个体里够近的要叫醒。
  this._sleepAcc = (this._sleepAcc || 0) + dt;
  if (this._sleepAcc >= 0.2) { this._sleepAcc = 0; this._wakeNearby(); }
  let needCompact = false;
  let actN = 0;
  // 【AI 候选表必须循环前收齐】：`awake` 是边遍历边 push 的（第 N 个实体看不到 N+1 个），
  // 拿它当 AI 的 others 会让召唤物漏掉"排在它后面的敌人" —— 表现就是"敌人就在旁边却不追"。
  // 这里在循环前把本帧要跑的个体按【阵营】分组收好（含本步即将判死的老尸体，_pickTarget 会跳过 dead）。
  // 分组后 _pickTarget 只需遍历异阵营的那一两组：单人局里 WILD 生物直接零候选，
  // 不再对全部醒着生物逐个算 factionOf + 距离（O(n²) 热点）。
  const groups = this._aiGroups || (this._aiGroups = new Map());
  for (const g of groups.values()) g.length = 0;
  for (let i = 0; i < act.length; i++) {
    const m = act[i];
    if (!m || m.dead) continue;
    const fv = m.faction;
    const f = (typeof fv === 'number' && fv === fv) ? fv : FACTION.WILD;
    let g = groups.get(f);
    if (!g) { g = []; groups.set(f, g); }
    g.push(m);
  }
  for (let i = 0; i < act.length; i++) {
    const m = act[i];
    if (m.dead) {
      // 退场播完（EntityFX.done）才回收：实体离场必须先播完通用退场动画，
      // 不允许在这里直接 splice —— 那会让生物"凭空消失"。
      if (EntityFX.done(m)) { needCompact = true; continue; }
    } else if (!this._isAwake(m)) {
      // 走出视野 -> 转休眠（进 _rest，本步不再更新；它仍然留在 this.ents 里参与快照/小地图）
      m.sleeping = true;
      rest.push(m);
      continue;
    }
    m.sleeping = false;
    // 多节生物：前节已死 -> 本节升为"头"（重新跑自己的 AI 驱动它后面那整段）
    // —— 这就是【中间被打断分裂成多段】：每段由自己最前一节的 AI 控制，与有没有触角无关。
    if (m._lead && m._lead.dead) {
      // 断链：本节立刻成为新段首，并继承旧段首的仇恨表，
      // 使两段都继续追打原来的目标。
      m.inheritThreat(m._lead);
      // 继承仇恨后不立刻转向：新段首沿打断那一刻的航向继续直行一小段时间。
      m.keepCourse = 0.9;   // 保持航向的时长（秒）
      m.keepDir = { x: Math.cos(m.facing || 0), y: Math.sin(m.facing || 0) };
      m._lead = null;
      // 新段首：整段的"链锚点"改指向它自己（醒/睡按整段链判定，见 _isAwake），
      // 链长也按断口之后剩下的节数重算 —— 否则这一段的唤醒余量还是旧整条的长度。
      m._head = m;
      m._chainSettled = true;      // 位置本来就是连续的，不需要再"首次摆位"
      for (let cc = m._next; cc && !cc.dead; cc = cc._next) cc._head = m;
      m._chainLen = this._chainLenOf(m);
    }
    // 段首（没有前一节）必须解除粘合标记，否则它会跳过 AI 与位移。
    m._chainLocked = !!m._lead;
    // 位置一律由 _solveChains 沿头的实际路径解算。
    m._followPt = null;
    // 传入【循环前收齐】的候选分组：AI 的目标按【阵营】从"玩家 + 其它实体"里选最近的，
    // 而不是固定盯着玩家（召唤物要打敌对生物，敌对生物也会打召唤物）。
    // 绝不能用 awake —— 它是边跑边填的，排在后面的敌人对前面的召唤物不可见。
    const mfv = m.faction;
    const mf = (typeof mfv === 'number' && mfv === mfv) ? mfv : FACTION.WILD;
    const target = (mf === FACTION.PLAYER && m.followEnt) ? m.followEnt : this._nearestPlayer(m);
    m.update(dt, target, this.map, groups);
    // 生物身上的毒（玩家施加的）：每 tick 经 _hitMob 结算一次（见 combat.js _tickMobPoison）
    if (!m.dead && this._tickMobPoison) this._tickMobPoison(m, dt);
    if (m.hornet && m.hornet.projectiles && m.hornet.projectiles.length) {
      for (const projectile of m.hornet.projectiles) {
        projectile.owner = m;
        projectile.parentId = m.netId;
        this.hornetProjectiles.set(projectile.id, projectile);
      }
      m.hornet.projectiles.length = 0;
    }
    // 物种齐射（Dandelion 的绒球）：与 Hornet 尾针走【同一条】投射物通道，
    // 推进/命中/绘制全部复用，不另开一套。谁产生的不重要，MobFX 负责建。
    if (m.pendingProjectiles && m.pendingProjectiles.length) {
      for (const projectile of m.pendingProjectiles) {
        projectile.owner = m;
        projectile.parentId = m.netId;
        this.hornetProjectiles.set(projectile.id, projectile);
      }
      m.pendingProjectiles.length = 0;
    }
    // 射击型生物 Super+ 召唤请求：由服务端生成绑定的低一档子体
    if (m.pendingSummons && m.pendingSummons.length) {
      const reqs = m.pendingSummons; m.pendingSummons = [];
      for (const req of reqs) if (typeof this._spawnShooterSummon === 'function') this._spawnShooterSummon(m, req);
    }
    // 蒲公英：10 颗绒球从出生就是独立实体（挂载态），每步同步位置 + 跑发射节拍
    if (m.type && m.type.puffSalvo && typeof MobFX !== 'undefined' && MobFX.tickPuffs) {
      MobFX.ensurePuffs(m);
      MobFX.tickPuffs(m, dt);
    }
    if (!m.dead) awake.push(m);
    act[actN++] = m;
  }
  act.length = actN;
  // 只在真有"退场播完"的个体时才重建数组（filter 会分配 4000+ 元素的新数组，
  // 每步都做就是纯 GC 压力）。
  // 【回收口径】只摘"退场动画已播完"的个体（EntityFX.done）—— 退场没播完就还在场。
  if (needCompact) this.ents = this.ents.filter((m) => !EntityFX.done(m));
  this._tickHornetProjectiles(dt);
},

// 推挤与硬碰撞：玩家↔生物、玩家↔玩家、生物↔生物、Wax 落位块、召唤物。
sysPush(dt) {
  const alive = [];
  for (const s of this.sessions.values()) {
    const p = s.player;
    // 掉线中的人不参与推挤（别人也推不到一具看不见的身体）
    if (p && !p.dead && !s.detachedAt) alive.push(p);
  }
  const awake = this._awake || this.ents;
  // 【每步一次：醒着个体的几何外接半径】
  // 推挤是"每步 × 每对近邻"的热点，而绝大多数配对其实隔着好几条身位。
  // 把外接半径预先算一遍，后面的两道距离早退就只是一次乘加，
  // 省掉的是 _passThrough / physicsPush / _pairHit 的整条调用链（含轮廓求交）。
  for (let i = 0; i < awake.length; i++) {
    const m = awake[i];
    if (!m) continue;
    m._pbR = (m.dead || m.noPush) ? 0 : _pairBoundR(m);
  }
  // 3) 玩家 vs 生物：按重量 + 动能推挤（physicsPush）。重的一方几乎不动、轻的被推飞；
  //    很快的玩家能推动"更大一点"重量的生物；小生物再也推不动大生物。
  //    遁地（Shovel）期间玩家没有碰撞箱：整段跳过。
  for (const p of alive) {
    if (p.burrowT > 0) continue;
    const pR = p.r || 0;
    for (let i = 0; i < awake.length; i++) {
      const m = awake[i];
      if (m.dead) continue;                    // 休眠生物离玩家很远，不可能接触
      // 玩家与召唤物（同阵营）之间没有碰撞箱：不推挤、不互相顶开
      if (sameFaction(m, p)) continue;
      // 距离早退（外接圆都不相交就绝不可能接触）
      const ddx = m.x - p.x, ddy = m.y - p.y;
      const rSum = pR + (m._pbR || 0);
      if (ddx * ddx + ddy * ddy > rSum * rSum) continue;
      // 大招期间"定在原地"的生物（蜘蛛自转）：不参与推挤 —— 推了它也推不动，
      // 反过来还会把它的锚点拉偏（它必须严格原地自转）。
      if (m.ultHold) continue;
      // 与伤害结算 / F3 碰撞箱同一套几何：生物的 SVG 轮廓（physicsPushMob 内部按轮廓推挤）。
      // 被粘合的链节【只推玩家】：节的位置每帧末由轨迹刚性解算，推它会被覆盖并撕开整条。
      if (m.noPush) continue;                  // 原地放置的实体（Pollen）不参与推动
      if (m._chainLocked) physicsPushPlayerOnly(p, m);
      else physicsPushMob(p, m);
    }
  }
  // 3b) 玩家之间【没有碰撞箱】：花朵可以互相穿过。
  // 多人同屏时互相顶开只会让两个人的预测位置一直打架（各自看到自己在被推、
  // 别人在瞬移），而且没有任何玩法意义 —— 花朵不是实体障碍。

  // 4) 生物之间：同样按重量 + 动能推挤（替代原来"各半"的等权推开）
  //    只算"醒着"的（远处休眠的既不动也不该参与）。
  //    【宽相位用均匀网格】：醒着的往往上千只（蜈蚣一条就几十节），
  //    两两配对是 O(k²) ≈ 50 万次/帧，即使每次只是一次距离判断也会打爆帧率。
  //    这里按格子分桶，只比较同格与相邻格（格距按最大半径自动扩）——
  //    实际配对数量降到"每只周围真正贴着的几只"。
  const ms = awake;
  const CELL = 192;
  const grid = this._pushGrid || (this._pushGrid = new Map());
  grid.clear();
  let maxR = 0, seq = 0;
  for (const m of ms) {
    if (m.dead) continue;
    if (m.r > maxR) maxR = m.r;
    m._pseq = seq++;                       // 本帧唯一序号：保证每对只处理一次
    const gx = Math.floor(m.x / CELL), gy = Math.floor(m.y / CELL);
    const k = (gx + 4096) * 8192 + (gy + 4096);
    let arr = grid.get(k);
    if (!arr) { arr = []; grid.set(k, arr); }
    arr.push(m);
  }
  // 两个半径之和可能超过一格 -> 按最大半径决定要看几圈相邻格
  const ring = Math.max(1, Math.ceil((maxR * 2) / CELL));
  for (const a of ms) {
    if (a.dead) continue;
    const gx = Math.floor(a.x / CELL), gy = Math.floor(a.y / CELL);
    for (let dx = -ring; dx <= ring; dx++) {
      for (let dy = -ring; dy <= ring; dy++) {
        const arr = grid.get((gx + dx + 4096) * 8192 + (gy + dy + 4096));
        if (!arr) continue;
        for (let i = 0; i < arr.length; i++) {
          const b = arr[i];
          if (b._pseq <= a._pseq) continue;         // 同一对只算一次
          // 距离早退：外接圆不相交就不可能接触（放在最前面，省掉下面每一条判断与调用）
          const ddx = b.x - a.x, ddy = b.y - a.y;
          const rSum = a._pbR + b._pbR;
          if (ddx * ddx + ddy * ddy > rSum * rSum) continue;
          // 大招期间定在原地的生物不参与推挤（见上面玩家 vs 生物那段）
          if (a.ultHold || b.ultHold) continue;
          // 多节生物【直接相连的两节】之间不做推挤：
          // 它们本来就是故意重叠的（见 _solveChains 的 GLUE），
          // 推挤会把链硬生生推开 -> 错位、拉伸、尾节脱节、并给速度顶出巨大冲量。
          if (a._next === b || b._next === a) continue;
          // 原地放置的实体（Bumble Bee 的 Pollen）：不被推着滑走
          if (a.noPush || b.noPush) continue;
          // 数据声明的可穿透配对（蚁穴）：蚂蚁家族在洞上没有碰撞
          if (this._passThrough(a, b)) continue;
          // 统一引擎：这里只做位置分离（物理）。接触伤害在 _combatTick 结算。
          physicsPush(a, b);
        }
      }
    }
  }

  // 4b) 带 shape 的花瓣实体（Wax）：同一个 physicsPush，按【推者阵营】只改两个输入：
  //   · 玩家阵营推：w.static=false, w.weight≈0 —— 蜡块几乎无质量，一碰就被推走，
  //     玩家几乎不被顶开。weight 取极小正数，因为 physicsPush 的 `weight || 1`
  //     会把 0 当成缺省值 1。
  //   · 生物推：w.static=true —— inv=0，生物吃下【全部】重叠修正，蜡块纹丝不动，
  //     于是生物被硬阻挡，不可能从蜡块底下穿过去。
  //   · 蜡块 ↔ 蜡块：双方 static=false、按 weight 反质量分配，正常互相挤压。
  // 全部走同一个 physicsPush；没有第二套碰撞函数。
  for (const sessP of this.sessions.values()) {
    const p = sessP.player;
    if (!p || p.dead || !p.petals) continue;
    if (sessP.detachedAt) continue;          // 掉线中的花朵：蜡块先冻结，重连后继续
    const waxes = p.petals.filter((w) => w && !w.dead && w.shape);
    const map = this.map;
    for (const w of waxes) {
      // 自走型实体（月石）【与玩家没有碰撞箱】：玩家可以直接走过去，
      // 也不能被玩家的推力顶走（它自己的游走由 PetalFX.selfMove 负责）。
      // 判据是数据字段 selfMove，不是"哪种花瓣"——新增同类实体自动继承这条规则。
      if (w.selfMove) continue;
      // 玩家的推力必须【过地形】：physicsPushOnMap 会先算实体重叠，再用地形解算重走位移，
      // 于是蜡块只会被推到墙边停住，不会被推进墙里。
      w.static = false; w.weight = 1e-4;
      physicsPushOnMap(p, w, map);
      w.static = true;
      for (let i = 0; i < awake.length; i++) {
        const m = awake[i];
        if (!m || m.dead) continue;
        physicsPush(m, w);
      }
    }
    for (let i = 0; i < waxes.length; i++) {
      for (let j = i + 1; j < waxes.length; j++) {
        const a = waxes[i], b = waxes[j];
        a.static = false; b.static = false;
        a.weight = b.weight = rarityWeight(a.card && a.card.rarity) || 1;
        // 蜡块互相挤压同样要过地形：互推不能把对方顶进墙。
        // physicsPush 本身就是双向分配（a、b 各动一份），只调一次。
        physicsPushOnMap(a, b, map);
      }
    }
    for (const w of waxes) w.static = true;
  }

  // 玩家阵营的召唤物：位置分离由上面【生物↔生物】网格负责（玩家↔召唤物同阵营，
  // 上面玩家循环已跳过，二者互不碰撞）；跨阵营接触伤害在 _combatTick 的 _mobContactDamage 里统一结算。
},

// 6) 多节生物【刚性粘合】—— 必须放在所有改坐标的步骤之后。
// 前面所有会改坐标的步骤（AI 移动、玩家推挤、生物两两推挤、战斗击退）都跑完之后
// 再统一解算，否则链会在同一帧里被后续逻辑推开（这就是"怎么改都没改善"的原因）。
sysChains() {
  this._solveChains();
  // 解算完再补一次链体与玩家的分离（只推玩家）—— 否则身体会从花朵身上穿过去。
  this._pushPlayerOutOfChains();
},

// 7) 场地型实体（玩家的 Web 网 / Legend+ 蜘蛛自铺网）：状态施加 + 网的寿命推进。
// 放在坐标全部定稿之后 —— 否则算出来的是"上一步的位置"。
sysFields(dt) { this._fieldTick(dt); },

// 8) 生物特性（Bumble Bee 每 0.6s 在尾部生一颗同等级 Pollen）。
// 放在【最后】：前面任何一步早退（玩家死亡等）都不该让它停产；
// 而且生成位置要用本步定稿后的坐标。
sysMobTraits(dt) { this._bumbleTick(dt); this._queenAntTick(dt); this._antHoleTick(dt); this._overmindTick(dt); this._oceanMobTick(dt); if (this._jungleTick) this._jungleTick(dt); },

// 场地实体产出用的"原语"：MobFX 认识要什么（蛛网 / 倍率），服务器只管怎么造。
// 建一次复用（每帧 new 对象是纯浪费）。
_fieldCtx() {
  if (!this._fctx) {
    const self = this;
    this._fctx = {
      webType() {
        self._webType = self._webType
          || ((typeof PETAL_TYPES !== 'undefined') ? petalTypeOf('web') : null);
        return self._webType;
      },
      webDur() { return SPIDER_WEB_DUR_TICKS * TICK_DT; },
      addWeb(ent) {
        ent.owner = 'mob';          // 敌方蛛网：只给【玩家】挂减速，不给生物
        self.fields.add(ent);       // 容器负责分配全局单调 netId
      },
    };
  }
  return this._fctx;
},

// Bumble Bee：尾部定时产 Pollen。
// Pollen 走【通用实体链路】—— 生成一个静止的敌对 Mob（hp/dmg 取该稀有度 Pollen 的数值），
// 于是花瓣能打碎它、它会咬玩家、快照/绘制全部复用现成管线，不需要新的网络字段。
_bumbleTick(dt) {
  const src = this._awake || this.ents;
  const pollen = (typeof PETAL_TYPES !== 'undefined')
    ? petalTypeOf('pollen') : null;
  if (!pollen || !pollen.svg) return;
  // 先数一遍活着的 Pollen（只读属性的轻量遍历），到上限就停止产出。
  // 用每 tick 现数而不是自增计数器：被打掉 / 被淘汰的个体不会让计数漂移。
  const CAP = (typeof POLLEN_MAX === 'number') ? POLLEN_MAX : 48;
  let pollenAlive = 0;
  for (let i = 0; i < src.length; i++) {
    const q = src[i];
    if (q && q.pollenShot && !q.dead) pollenAlive++;
  }
  for (const m of src) {
    // 已生成的 Pollen 是有寿命的（10s），否则一波怪能在地上堆几百颗
    if (m.pollenShot && !m.dead) {
      m.life = (m.life || 0) + dt;
      if (m.life >= 10) { m.dead = true; EntityFX.despawn(m); }
      continue;
    }
    if (m.dead || !m.type || !m.type.pollenEvery) continue;
    m.pollenT = (m.pollenT || 0) + dt;
    if (m.pollenT < m.type.pollenEvery) continue;
    m.pollenT = 0;
    if (pollenAlive >= CAP) continue;      // 已到全场上限：只飞不产
    pollenAlive++;
    // 尾部位置：本体朝向的反方向
    const a = (m.facing || 0) + Math.PI;
    const off = (m.drawSize || 30) * 0.45;
    const x = m.x + Math.cos(a) * off;
    const y = m.y + Math.sin(a) * off;
    const st = petalStatsFor(pollen, m.rarity);
    // 临时类型：与 Mob 的接口一致，但数值来自 Pollen 花瓣表
    // 必须用正式登记的类型（data.js 的 POLLEN_SHOT_TYPE）：客户端按 typeId 建视图，
    // 临时对象没有 id 的话快照里 typeId=undefined，客户端直接 continue -> 永远看不见。
    // 尺寸口径：common 的 Pollen 与玩家放出来的 Pollen 【视觉上】一样大（PETAL_ENT_SIZE），
    // 之后按【生物体型比例】MOB_DIAM[rarity] 递增 —— 由 sizeScale 一次性给出。
    // 除以内容占比：生物贴图走固定裁剪框、图形只占画布约 30%，
    // 花瓣管线 artCanvas 按内容包围盒裁满，两者坐标系不同，需换算。
    const type = Object.assign({}, POLLEN_SHOT_TYPE, {
      sizeScale: PETAL_ENT_SIZE / (PLAYER_VISUAL_D * MOB_DIAM_BASE * MOB_ART_FILL),
      rarityStats: { [m.rarity]: { hp: st.hp || 1, dmg: st.dmg || 0, armor: 0, exp: 0 } }
    });
    const shot = new Mob(type, x, y, 1, m.rarity);
    shot.netId = this.nextEntityId();          // 没有 netId 就进不了快照，客户端看不到它
    shot.artSvg = 'pollen';             // 快照下发，客户端据此画 mobpollen 贴图
    shot.hostility = 'hostile';
    shot.wanderSpeed = 0; shot.chaseSpeed = 0; shot.speed = 0;   // 停在原地
    shot.pollenShot = true;
    shot.noPush = true;                 // 放在原地，不被推挤滑走
    shot.vx = 0; shot.vy = 0;
    shot.life = 0;
    this.ents.push(shot);
  }
},

// 数据声明的"可穿透"关系（蚁穴）：两边谁的 passWith 含对方物种就跳过推挤。
// 另外有一条【实体级】规则：蚁后与【它自己产下的】蚁卵之间没有碰撞箱 ——
// 蛋就生在蚁后尾部（off = r*0.95），一出生必然重叠，有碰撞就会互相顶开：
// 蚁后被顶走、蛋被弹飞，看起来像"产卵把蚁后自己炸开了"。
// 判据用 eggOwner（_spawnQueenEgg 写入），不是"蚁后 vs 所有蛋"：
// 别人家的蛋 / 地上野生的蛋仍然有碰撞（该挡路还是要挡）。
_passThrough(a, b) {
  const ea = a && a.eggOwner, eb = b && b.eggOwner;
  if ((ea && ea === b) || (eb && eb === a)) return true;
  const pa = a.passWith, pb = b.passWith;
  if (!pa && !pb) return false;
  const sa = a.type && a.type.slug, sb = b.type && b.type.slug;
  return !!((pa && sa && pa.indexOf(sb) >= 0) || (pb && sb && pb.indexOf(sa) >= 0));
},

// 场地型实体的判定：与放置者敌对的生物进入半径 -> 获得对应状态效果。
// 效果的【数值】不在这里（那是 StatusFX 注册项的事），这里只负责"谁站在网上"。
_fieldTick(dt) {
  if (!this.sessions.size) return;
  const src = this._awake || this.ents;
  const fields = this.fields;
  const fieldsLen = fields.length;

  // ---- 场地型实体（网）计时 + 退场：一张表，统一推进；退场播完由 sweep 回收 ----
  for (let i = 0; i < fieldsLen; i++) {
    const w = fields.get(i);
    if (!w || w.exiting) continue;
    w.t = (w.t || 0) + dt;
    if (w.t >= w.dur) EntityFX.despawn(w);
  }
  fields.sweep(dt);

  // ---- 玩家的网（Web 花瓣）：给站在上面的【生物】挂减速 ----
  if (fieldsLen) {
    for (const m of src) {
      if (m.dead || m.sleeping) continue;
      for (let i = 0; i < fieldsLen; i++) {
        const w = fields.get(i);
        if (!w || w.exiting || w.owner === 'mob') continue;  // 只处理玩家网（owner !== 'mob'）
        const r = w.r || 0;
        if (!(r > 0)) continue;
        const dx = m.x - w.x, dy = m.y - w.y;
        if (dx * dx + dy * dy > r * r) continue;
        StatusFX.add(m, 'web', { durTicks: STATUS_FIELD_REFRESH_TICKS });
        break;
      }
    }
  }

  // ---- 敌方蛛网（Legend+ 蜘蛛原地自铺 + 蜘蛛大招产出的超大网）：给【所有玩家】挂减速 ----
  if (fieldsLen) {
    for (const sess of this.sessions.values()) {
      const p = sess.player;
      if (!p || p.dead || sess.detachedAt) continue;
      for (let i = 0; i < fieldsLen; i++) {
        const w = fields.get(i);
        if (!w || w.exiting || w.owner !== 'mob') continue;  // 只处理敌方网
        const dx = p.x - w.x, dy = p.y - w.y;
        if (dx * dx + dy * dy <= w.r * w.r) {
          StatusFX.add(p, 'web', { durTicks: STATUS_FIELD_REFRESH_TICKS });
          break;
        }
      }
    }
  }

  // ---- 常规自铺网（Legend+ 蜘蛛）+ 大招产出：走 produceField -> ctx.addWeb -> this.fields ----
  for (const m of src) {
    if (m.dead || m.sleeping) continue;
    // 大招产出（引擎驱动）：MobFX 认识"蜘蛛要一张 2 倍半径的蛛网"，
    // 服务器只提供"怎么造一张网"的原语（ctx），物种知识留在 MobFX 里。
    if (m.ultFieldReq) {
      const req = m.ultFieldReq; m.ultFieldReq = null;
      MobFX.produceField(m, req, this._fieldCtx());
    }
    // 常规自铺网（Legend+ 蜘蛛）
    if (!m.gaitSprite) continue;
    if (RARITY_ORDER.indexOf(m.rarity) < RARITY_ORDER.indexOf('legendary')) continue;
    if (m.ultActive) continue;                // 大招期间不铺普通网（正在放大招）
    m.webT = (m.webT || 0) + dt;
    // 铺网间隔以 tick 计（38 ticks ≈ 1.5s），这里换成秒与 webT 比较 —— 唯一换算点
    if (m.webT >= SPIDER_WEB_EVERY_TICKS * TICK_DT) {
      m.webT = 0;
      // 网的大小 = 该蜘蛛稀有度对应的 Web 花瓣半径（数据表，不硬编码）
      MobFX.produceField(m, { kind: 'web', mul: 1 }, this._fieldCtx());
    }
  }
},



// 全服唯一的伤害口径：伤害方 dmg × 类型倍率（攻击方伤害类型 vs 受击方体质类型）- 受击方 armor（钳到 0）。
// 花瓣 / 花朵本体 / 生物 / 投射物 所有方向都必须走它 —— 否则"同阵营的实体挨打却两套算法"。
// 非物理伤害（poison / lightning）无视护甲（官方 wiki: Armor）。缺省参数 = normal × normal = 1x。
_dmg(fromStat, toArmor, dmgType, bodyType) {
  const mul = (typeof combatTypeMul === 'function') ? combatTypeMul(dmgType, bodyType) : 1;
  const physical = (typeof combatTypeIsPhysical === 'function') ? combatTypeIsPhysical(dmgType) : true;
  const armor = physical ? (toArmor || 0) : 0;
  return Math.max((fromStat || 0) * mul - armor, 0);
},

// 物种生命周期钩子的分发器：数据表里写行为名（'antHoleHurt'），
// 实现是同名方法（带不带下划线都认）。新增物种行为 = 数据加一行 + 加一个方法。
_mobHook(m, name) {
  if (!name) return false;
  const fn = this[name] || this['_' + name];
  if (typeof fn !== 'function') return false;
  fn.call(this, m);
  return true;
},

// 花瓣实体被打碎：
//   · 单体卡（一张卡 = 一个实体）-> 整槽进入 reload（卡面扇形阴影）；
//   · 多体卡（Light 等：一张卡 = N 个实体）-> 只让【这一个实体】进入自己的重装填
//     （respawnT），卡片本身【不】进入 reload —— 其余实体继续正常飞舞。
// 从花瓣实体召唤内容物（Ant Egg -> Soldier Ant）。
// 数值：同稀有度该物种 × summon.scale；大小（长度）同样 × scale。
// 数值表缺失时返回 null（调用方退回普通重装填），绝不编造数值让怪 hp=0。
// 召唤物的统一体型：直径 = 该物种在 SUMMON_SIZE_RARITY（epic）下的本体直径 × k。
// 与蛋/卡的稀有度无关 —— 用户口径：所有召唤物一个大小。
_summonBodyDiam(type, k) {
  const rar = (typeof SUMMON_SIZE_RARITY === 'string') ? SUMMON_SIZE_RARITY : 'epic';
  const tierK = type.sizeTier ? Math.pow(MOB_DIAM_STEP, type.sizeTier) : 1;
  const body = Math.round(PLAYER_VISUAL_D * (MOB_DIAM[rar] || MOB_DIAM_BASE)
    * mobScale(1) * (type.sizeScale || 1) * tierK);
  return body * (k > 0 ? k : 1);
},

_spawnSummon(src, card, def, owner) {
  // Relic：装备者（灵能连接）的 Ant Egg 孵出友方 Soldier Termite（同血量伤害 + 灵能连接），
  // 而不是 Soldier Ant —— 替代物种由数据表 summon.relicSlug 声明。
  const summonSlug = (def.relicSlug && owner && owner.psionic) ? def.relicSlug : def.slug;
  const type = MOB_TYPES.find((t) => t && t.slug === summonSlug);
  if (!type) {
    if (!this._warnedSummon) { this._warnedSummon = {}; console.warn('[summon] 未知物种', summonSlug); this._warnedSummon[summonSlug] = 1; }
    return null;
  }
  const base = (type.rarityStats && type.rarityStats[card.rarity]) || null;
  if (!base || !(base.hp > 0)) {
    if (!this._warnedSummon) { this._warnedSummon = {}; }
    const key = def.slug + ':' + card.rarity;
    if (!this._warnedSummon[key]) {
      this._warnedSummon[key] = 1;
      console.warn('[summon] 缺少数值表：', def.slug, card.rarity, '（需补 MOB_RARITY_OVERRIDES）');
    }
    return null;
  }
  const k = def.scale || 1;
  // 四项（health / damage / armor / size）全部 ×k，口径 = 同稀有度该物种本体。
  // armor 必须一起缩：漏掉它就成了"召唤物 hp/dmg 只有 1/4，护甲却和本体一样"，
  // 实际减伤比例被放大 4 倍（common 兵蚁 armor 1 挡 25 dmg 的召唤物 = 挡掉 4%，
  // 却按本体口径挡住 1/10 的伤害）。armor 允许小数（_dmg 是纯减法）。
  // exp 归零：召唤物被打死不给经验，否则玩家可以刷自己的蛋。
  // Summoner 天赋：召唤物血量 ×倍率（wiki：100% → 115% → … → 404.56%）
  const smMul = (owner && owner.talentSummonerMul) || 1;
  const st = Object.assign({}, base, {
    hp: base.hp * k * smMul,
    dmg: (base.dmg || 0) * k,
    armor: (base.armor != null ? base.armor : (MOB_ARMOR[card.rarity] || 0)) * k,
    exp: 0
  });
  // 尺寸：按【epic 生物大小】算出本体的整数直径，再乘 k 得到浮点直径 ——
  // 交给 Mob 的 forceDiam 原样采用（不再取整），这样 召唤物直径 / epic 本体直径 严格 = k
  //（各自独立 round 的话 round(110×0.25)=28 会让比值变成 0.2545）。
  const bodyDiam = this._summonBodyDiam(type, k);
  const type2 = Object.assign({}, type, {
    rarityStats: Object.assign({}, type.rarityStats, { [card.rarity]: st }),
    // sizeScale 仍是 ×k（形态一致：体型倍率是"这个物种多大"的声明）；
    // forceDiam 覆盖最终直径，只用来消掉两次取整的量化误差。
    sizeScale: (type.sizeScale || 1) * k,
    forceDiam: bodyDiam
  });
  const mob = new Mob(type2, src.x, src.y, 1, card.rarity);
  mob.netId = this.nextEntityId();
  // 玩家阵营：与玩家、其它召唤物同阵营；敌对一切非本方阵营实体
  mob.faction = FACTION.PLAYER;
  mob.isSummon = true;
  mob.summonFrom = { slotIndex: src.slotIndex, rarity: card.rarity, slug: card.type.slug };
  // 召唤物【不画名牌】：官方的召唤物只有一朵花和这只虫子，没有名称 + 血条 + 稀有度
  // 那一坨。以前这里给的是 permanentHpBar（一个从未被读取的死字段），于是每个召唤物
  // 都顶着名牌，稀有度越高越显眼，屏幕上全是花里胡哨的条。
  mob.noHpBar = true;
  mob.hpBarTag = 'Summon';        // 快照仍下发该字段，将来要恢复名牌可以直接用
  // 跟随数据（属性，不是专属 AI）：follow 阀值来自 MOB_TRAITS，行为在通用 wander 里。
  mob.followEnt = owner || null;
  // 【碰撞与其它生物同一口径】：普通生物在第一次 update 里建轮廓（Mob._ensureShape），
  // 召唤物是在 sysCombat 中途生成的，否则要等下一步 sysMobs 才建 —— 那一帧里它只有
  // "外接圆"半径、F3 也没有碰撞箱，看起来就是"召唤物没有碰撞"。
  mob._ensureShape();
  this._addEnt(mob);
  return mob;
},

_destroyPetal(b, owner) {
  const p = owner || this.player;
  // Broccoli 等 explodeOnBreak 花瓣：被击碎时原地爆出子弹（必须在 b.dead 之前，要用原位置/朝向）。
  // 只登记队列，真正生成在下一帧 Player._syncPetals 开头（避免战斗遍历中途改 petals）。
  if (p && b && !b.dead && b.card && b.card.type && b.card.type.explodeOnBreak && !b.isShot
    && typeof p._queueBreakShots === 'function') {
    p._queueBreakShots(b);
  }
  // 先问引擎：某些实体"碎了"要留下东西（Web 在飞行途中被打碎 -> 原地立刻张网）。
  // 注意顺序：必须在 b.dead = true 之前（钩子要读它的位置/状态）。
  if (p && b && !b.dead && typeof PetalFX !== 'undefined' && PetalFX.onPop) {
    PetalFX.onPop(b, p);
  }
  b.dead = true;
  EntityFX.despawn(b);          // 权威侧也走同一条离场通道（复活时由 spawn 重新入场）
  const c = b.card;
  const dur = (p && typeof p.reloadTimeOf === 'function') ? p.reloadTimeOf(c) : petalReloadOf(c);
  if (!p) return;
  // 放在地上的实体（Pollen / Honey 脱轨后）：打碎就是打碎，不会"复活"——
  // 它不属于当前这一批，卡槽在脱轨那一刻就已经进入冷却（Honey 的冷却暂停
  // 由 _tickReload 按"是否还有存活滞留实体"自动解除）。
  if (b.stationary) return;
  // Coral：碎裂分裂（1→2→4）由槽状态机处理，不走普通重装填
  if (c && c.type && c.type.coralSplit) { if (p._coralBreak) p._coralBreak(b); return; }
  // 数量含 Duplicator 加成（与实体/卡面同一口径）：多体卡单个子体碎了各自重装填
  const cnt = (typeof CardRenderer !== 'undefined' && typeof CardRenderer.petalCountOf === 'function')
    ? CardRenderer.petalCountOf(p, c, b.slotIndex)
    : ((typeof CardRenderer !== 'undefined' && CardRenderer.lightSubCount)
      ? CardRenderer.lightSubCount(c.type, c.rarity) : 1);
  // 内容物型花瓣（Ant Egg）：死亡 -> 原地召唤一只召唤物，
  // 并且【这一个蛋】的重装填被挂起，直到它的召唤物死亡（见 1.5) 段与 _onSummonDead）。
  const summon = c.type && c.type.summon;
  if (summon) {
    const unit = this._spawnSummon(b, c, summon, p);
    if (unit) {
      b.holdRespawn = true;
      b.respawnT = dur;
      b.summonUnit = unit;
      return;
    }
    // 召唤失败（物种数值表缺失等）：退回普通重装填，避免卡片永久卡死
  }
  if (cnt > 1) { b.respawnT = dur; return; }
  p.reload[b.slotIndex] = { card: c, age: 0, dur };
}};

if (typeof LocalServer !== 'undefined') Object.assign(LocalServer.prototype, SysSystem);
