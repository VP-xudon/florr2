// world.js — 实体、链体与场地（LocalServer 的 mixin）
//
// 实体登记与 id 分配、多节生物的刚性粘合与顶出、场地实体（网）推进、Hornet 导弹推进、幸运值汇总。
// 挂到 LocalServer.prototype 上，方法体里的 this 仍然是服务器实例（逐行等价搬迁）。

// 多节生物相邻两节的间距系数（【唯一口径】，出生摆位与解算都读它）。
// 1.0 = 两节刚好相切：画面上是"一串分开的珠子"，节与节之间一条缝，
// 弯曲时内弯一侧还会露出锯齿。官方是【重叠连成一条】，取 0.72（重叠约 28%）。
const CHAIN_GLUE = 0.72;

const WorldSystem = {
// 线段到圆心的最近距离：高速投射物一个 tick 能走十几像素（绒球 ~12px/25Hz），
// 只判"当前位置是否重叠"会直接穿过去（表现就是"没有碰撞箱、不结算伤害"）。
// 命中判定必须扫过【上一 tick 到这一 tick 的整段轨迹】。
_segNearDist(x0, y0, x1, y1, cx, cy) {
  const dx = x1 - x0, dy = y1 - y0;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-9) return Math.hypot(cx - x0, cy - y0);
  let t = ((cx - x0) * dx + (cy - y0) * dy) / len2;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  return Math.hypot(cx - (x0 + dx * t), cy - (y0 + dy * t));
},

_tickHornetProjectiles(dt) {
  const map = this.hornetProjectiles;
  for (const [id, projectile] of map) {
    // 入场/红闪/退场全部交给实体引擎：弹体也是实体，没有第二套计时。
    if (!projectile.exiting) {
      EntityFX.tickEntity(projectile, dt);
      // 挂载态（Dandelion 还没发射的绒球）：位置由母体每步重算，也不消耗 life ——
      // 它就是"挂在那儿的一个实体"，不是"飞出去才算数"的弹体。
      if (projectile.flight === false) continue;
      // Wasp 曲线导弹：按正弦偏航更新方向与速度
      if (projectile.curve && projectile.kind === 'wasp') {
        const c = projectile.curve;
        c.t += dt;
        const ang = c.baseAng + Math.sin(c.t * c.freq) * c.amp;
        projectile.vx = Math.cos(ang) * c.speed;
        projectile.vy = Math.sin(ang) * c.speed;
        projectile.facing = ang;
      }
      projectile.x += projectile.vx * dt;
      projectile.y += projectile.vy * dt;
      projectile.life -= dt;
      if (projectile.life <= 0) EntityFX.despawn(projectile);
    } else {
      EntityFX.tickEntity(projectile, dt);
      if (EntityFX.done(projectile)) map.delete(id);
    }
  }
},

// 全局单调实体 id：生物、网、子实体（花苞/召唤物）都从这里取，客户端只按 id 对齐。
// 唯一的例外是 Hornet 导弹：它是母体的子实体，id = 父 id + 序号（两端各自可复现），
// 见 MobFX 的 createMissile —— 子实体不进世界人口表，不需要全局唯一。
nextEntityId() { return this._idSeq++; },

// 新个体登记：同时进权威列表与醒/睡分区（否则它会一直不跑 AI，看起来像木桩）。
_addEnt(m) {
  this.ents.push(m); // Add entity to the list
  (this._act || (this._act = [])).push(m);
  // 数据驱动：声明了 spawnWith 的物种生成时【必定】带一只绑定伙伴
  //（Garbage → Silverfish：蠹虫抱起这个垃圾袋）。所有生成路径（自然生成 / 兜底生成 /
  // /summon / 管理端）都汇到这里，所以不存在"某个入口忘了配对"。
  if (m && m.type && m.type.spawnWith && !m._spawnWithDone) {
    m._spawnWithDone = true;
    if (typeof this._spawnMobWith === 'function') this._spawnMobWith(m);
  }
  return m;
},

// 某个玩家的幸运加成：他所有【活着】的 Clover 花瓣里取【最高】那一份。
// 官方口径（Wiki "Clover/Usage"）：只有稀有度最高的那一片 Clover 生效，
// 额外的 Clover 不装填、也不叠加 —— 所以这里是 max 而不是 sum。
// 只在生成生物时读一次，不进每帧循环。
_playerLuck(p) {
  if (!p) return 0;
  // Luck 天赋已移除：幸运只来自玩家活着的 Clover 花瓣（只取最高的一片，不叠加多片）。
  let clover = 0;
  if (p.petals) {
    for (const b of p.petals) {
      if (!b || b.dead || !b.card) continue;
      const st = petalStatsFor(b.card.type, b.card.rarity);
      if (st.luck && st.luck > clover) clover = st.luck;
    }
  }
  return clover;
},

// Clover 的特殊机制（官方 Wiki）：传奇幸运草给一个 1% 的"额外掉落"概率 ——
// 击杀时按同一张掉落表再掷一次，把结果并进本次掉落。
// 概率本身写在数据表里（PETAL_RARITY_OVERRIDES.clover.legendary.extraDrop = 1，单位 %），
// 所以"只有传奇有"是数据决定的，引擎不认稀有度名字。
// 同样按"最高那片生效"：取所有活着的 Clover 里 extraDrop 最大的那一份。
_cloverExtraDropChance(p) {
  if (!p || !p.petals) return 0;
  let best = 0;
  for (const b of p.petals) {
    if (!b || b.dead || !b.card) continue;
    const st = petalStatsFor(b.card.type, b.card.rarity);
    if (st.extraDrop && st.extraDrop > best) best = st.extraDrop;
  }
  return best > 0 ? best / 100 : 0;
},

// 某点的环境幸运值 = 基准 LUCK_BASE，任一玩家 CLOVER_LUCK_R 内叠加他的 Clover 加成，上限 LUCK_MAX。
_ambientLuck(x, y) {
  let luck = LUCK_BASE;
  for (const s of this.sessions.values()) {
    const p = s.player;
    if (!p || p.dead || s.detachedAt) continue;
    const dx = x - p.x, dy = y - p.y;
    if (dx * dx + dy * dy <= CLOVER_LUCK_R * CLOVER_LUCK_R) luck += this._playerLuck(p);
  }
  return Math.min(luck, LUCK_MAX);
},

addEnt(kind, typeId, rarity, level, x, y) {
  const type = MOB_BY_ID[typeId];
  if (!type) return null;
  const m = new Mob(type, x, y, level || 1, rarity);
  m.netId = this.nextEntityId();
  this._addEnt(m);
  this._announceBossSpawn(m);            // /summon 等走通用工厂的生成同样播报
  return m;
},

// 节半径的【唯一口径】：出生摆位 / 链解算 / 整链唤醒余量都读它。
// 用【顶点平均半径 rMean】（轮廓在任意方向的典型半径，见 Mob._ensureShape），
// 不是等面积半径（偏小 1~2%）也不是外接半径（被尖角与触角撑大）。
// 素材还没就绪时退回等面积半径 r —— 注意这时摆位偏大，由 _settleChains 在素材就绪后重摆。
_chainRad(e) {
  if (!e) return 12;
  if (e.rMean > 0) return e.rMean;
  if (e.r > 0) return e.r;
  if (e.shape && e.shape.r) return e.shape.r * e.drawSize;
  return (e.drawSize || 24) * 0.35;
},

// 相邻两节的标称间距 = 两节半径之和 × CHAIN_GLUE（< 1 = 重叠，连成一条）
_chainGap(a, b) {
  const glue = (a && a.type && a.type.chainGlue) || (b && b.type && b.type.chainGlue) || CHAIN_GLUE;
  return (this._chainRad(a) + this._chainRad(b)) * glue;
},

// 一条链从链头到尾节的总长（= 各相邻节标称间距之和）：
// 醒/睡判定拿它当余量 —— 链尾进视野时链头也必须醒，否则 _solveChains 没有头可解。
_chainLenOf(head) {
  let len = 0;
  for (let c = head; c && c._next && !c._next.dead; c = c._next) len += this._chainGap(c, c._next);
  return len;
},

// 多节生物【刚性粘合】：不是"跟随/追赶"（那会有延迟、拉开缝），
// 而是每帧末按节间距【直接解算】：前一节定位后，后面每一节被强制放在
// "距前一节恰好 gap"的位置上 —— 整条无缝连成一串，中间不会脱开。
// 断裂处理：某一节死亡后，_lead 被置空，它后面那一节自动成为新一段的起点，
// 于是整条被切成多段，每段各自独立解算（配合各自的 AI 驱动）。
// 醒着的链每步解算一次（this._awake 由 sysMobs 每步重建）。
_solveChains() {
  const src = this._awake || this.ents;
  for (const m of src) {
    if (m.segIdx == null || m.dead) continue;
    if (m._lead && !m._lead.dead) continue;   // 只从每段的最前一节出发
    // 休眠的链不解算：全图几十条链 × 每链上百点是无谓开销。
    // 休眠判定与 AI 完全一致（step 里按 activeR 置 m.sleeping）。
    if (m.sleeping) continue;
    this._solveChain(m);
  }
  this._settleChains();
},

// 【首次摆位】：新生成的链在素材就绪后、按与上面完全相同的解算摆一次，
// 然后才允许"休眠就跳过"。没有这一步：出生间距只能按视觉半径估（偏大 20%+），
// 远处的链会一直一节一节散着，等玩家走近、链头进入视野才啪一下合拢。
// 每步最多摆 6 条：开局可能同时有 200+ 条链等着，不能一帧全解算。
_settleChains() {
  const list = this._chainSettle;
  if (!list || !list.length) return;
  let n = 0, budget = 6;
  for (let i = 0; i < list.length; i++) {
    const head = list[i];
    if (!head || head.dead || head._chainSettled) continue;
    if (budget <= 0) { list[n++] = head; continue; }
    // 轮廓还没算出来（素材未就绪）时 rMean 恒为 0：这次摆位依旧不可靠，留到下一帧。
    let ready = true;
    for (let c = head; c && !c.dead; c = c._next) {
      if (!c.shape) c._ensureShape();
      if (!(c.rMean > 0)) { ready = false; break; }
    }
    if (!ready) { list[n++] = head; continue; }
    budget--;
    this._solveChain(head);
    // 重摆之后间距才变成 rMean 口径，唤醒余量跟着更新一次（出生时按视觉半径估的偏大）。
    head._chainLen = this._chainLenOf(head);
    head._chainSettled = true;
  }
  list.length = n;
},

// 单条链的刚性解算：头节位置 + 历史轨迹 -> 逐节摆位 / 挤压松弛 / 裁剪。
// 只有这一份实现：醒着的链每步走它，首次摆位（_settleChains）也走它。
_solveChain(m) {
  // 相邻两节的标称间距系数见文件头的 CHAIN_GLUE（< 1：重叠连成一条）。
  const GLUE = CHAIN_GLUE;
  // 轨迹采样间距(px)：4px 已经足够平滑，点数只有 1px 时的四分之一。
  // 1px 采样在 45~60 节的超长个体上会产生上千个采样点，再叠加"每节从头查找"
  // 的 O(节数 × 点数) —— 这是帧率被打爆的主因之一。
  const TRAIL_MIN = 4;
  const MAX_PTS = 400;                       // 轨迹点数硬上限（兜底）

  // 节半径口径只有一份（见 _chainRad）：出生摆位与这里必须读同一个数，
  // 否则出生时摆出的间距与解算出来的不一致 —— 就是"体节分开、靠近才合拢"。
  const radOf = (e) => this._chainRad(e);

    // ---- 1) 段头记录自己的【行进轨迹】----
    // 距离必须与【最后一个已记录的样本】比较：若拿 trail[0] 当基准并逐帧改写，
    // 距离恒为 0，轨迹不会增长，整条会退化成刚性直杆。
    if (!m._trail) m._trail = [];
    // 【断链不瞬移】原段的头被打死后，后一节升为新头且没有轨迹。
    // 若用"沿 -facing 的直线"补轨迹，后续各节第一帧会被摆到那条直线上，整段瞬移。
    // 这里用【各节当前的真实位置】直接种一条轨迹：第一帧位置完全不变，
    // 之后随新头移动被逐步替换，和新生成时 _spawnChain 的做法一致。
    if (!m._trail.length) {
      m._trail.unshift({ x: m.x, y: m.y, s: 0 });   // 先放头，再按顺序往后放
      let cc = m._next;
      while (cc && !cc.dead) {
        m._trail.push({ x: cc.x, y: cc.y, s: 0 });
        cc = cc._next;
      }
    }
    // 【被顶回来就回退轨迹】
    // 段首被蜜 / 墙 / 玩家推回原位时，若还照常记新点，轨迹会多出一段"前进又倒退"的锯齿；
    // 后面每一节都沿这条锯齿摆放，整条会挤成一团并高频抖动。
    // 规则：本帧位移与最后一段轨迹方向相反，就弹出该样本，直到方向一致（最多 8 个，防死循环）。
    if (m._trail.length >= 2) {
      for (let guard = 0; guard < 8 && m._trail.length >= 2; guard++) {
        const a = m._trail[0], b = m._trail[1];
        const ux = a.x - b.x, uy = a.y - b.y;
        const dd = Math.sqrt(ux * ux + uy * uy) || 1;
        if ((ux * (m.x - a.x) + uy * (m.y - a.y)) / dd >= 0) break;
        m._trail.shift();
      }
    }
    {
      const s0 = m._trail[0];
      if (!s0 || Math.hypot(m.x - s0.x, m.y - s0.y) >= TRAIL_MIN) {
        m._trail.unshift({ x: m.x, y: m.y, s: 0 });
        if (m._trail.length > MAX_PTS) m._trail.length = MAX_PTS;
      }
    }

    // ---- 2) 一次遍历建【累积弧长表】（直接存在采样点上），顺带得到总长 ----
    // Math.hypot 在热点里比 sqrt(dx*dx+dy*dy) 慢一个数量级（它要做溢出保护），
    // 这里轨迹点数 × 链数 × 60Hz，必须用 sqrt。
    let total = 0;
    {
      let ax = m.x, ay = m.y;
      for (let i = 0; i < m._trail.length; i++) {
        const p = m._trail[i];
        const ddx = p.x - ax, ddy = p.y - ay;
        total += Math.sqrt(ddx * ddx + ddy * ddy);
        p.s = total;
        ax = p.x; ay = p.y;
      }
    }
    // 整条链需要的弧长
    let need = 0;
    {
      let c2 = m._next, p2 = m;
      while (c2 && !c2.dead) {
        need += (radOf(p2) + radOf(c2)) * GLUE;
        p2 = c2; c2 = c2._next;
      }
    }
    // 轨迹不足时沿最后一段切线逐点延长（s 一起补上，供下一趟直接用）
    const want = need + 40;
    if (!m._trail.length) {
      const L = want + 40;
      m._trail.push({
        x: m.x - Math.cos(m.facing) * L,
        y: m.y - Math.sin(m.facing) * L,
        s: L,
      });
      total = L;
    } else if (total < want) {
      let tail = m._trail[m._trail.length - 1];
      const prev = (m._trail.length >= 2) ? m._trail[m._trail.length - 2]
        : { x: m.x - Math.cos(m.facing), y: m.y - Math.sin(m.facing) };
      let ux = tail.x - prev.x, uy = tail.y - prev.y;
      const d = Math.sqrt(ux * ux + uy * uy) || 1;
      ux /= d; uy /= d;
      let remain = want - total;
      while (remain > 1e-3 && m._trail.length < MAX_PTS) {
        const step = Math.min(8, remain);
        total += step;
        tail = { x: tail.x + ux * step, y: tail.y + uy * step, s: total };
        m._trail.push(tail);
        remain -= step;
      }
    }

    // ---- 3) 单趟摆放：弧长单调递增，光标只前进不回头 -> O(点数 + 节数) ----
    let acc = 0;                 // 本节需要的累积弧长
    let k = 0;                   // 光标：trail[k].s = 累计到 trail[k] 的弧长
    let px = m.x, py = m.y;      // trail[k-1] 的位置（k=0 时就是头）
    let prevS = 0;
    let cur = m._next, prevSeg = m;
    const chain = [m];           // 本链（含头），供下面的硬挤压松弛使用
    while (cur && !cur.dead) {
      acc += (radOf(prevSeg) + radOf(cur)) * GLUE;
      while (k < m._trail.length && m._trail[k].s < acc) {
        px = m._trail[k].x; py = m._trail[k].y;
        prevS = m._trail[k].s;
        k++;
      }
      let hx, hy;
      if (k < m._trail.length) {
        const b = m._trail[k];
        const segLen = b.s - prevS;
        const t = segLen > 1e-6 ? (acc - prevS) / segLen : 0;
        hx = px + (b.x - px) * t;
        hy = py + (b.y - py) * t;
      } else {
        // 理论上已被第 2 步补足；兜底沿最后一段外推，保证间距恒定
        const b = m._trail[m._trail.length - 1];
        let ux = b.x - px, uy = b.y - py;
        let d = Math.sqrt(ux * ux + uy * uy);
        if (d < 1e-6) { ux = Math.cos(m.facing); uy = Math.sin(m.facing); d = 1; }
        const extra = Math.max(0, acc - prevS);
        hx = b.x + ux / d * extra;
        hy = b.y + uy / d * extra;
      }
      // 位置【完全】取自轨迹，不叠加任何左右摆动：
      // 弯曲必须全部来自"头真正走过的路径"。
      cur.x = hx;
      cur.y = hy;
      // 朝向取【本段到前一节的弦方向】（= 画面上的连杆方向），
      // 弯道处逐节递变，不会几节同角度、看着像刚性直杆被整体拖着转。
      cur.facing = Math.atan2(prevSeg.y - hy, prevSeg.x - hx);
      chain.push(cur);
      prevSeg = cur; cur = cur._next;
    }

    // ---- 3b) 击退偏移 + 沿链扩散 ----
    // 体节被冲量顶开时，位置不能就这么被轨迹覆盖掉（那就是"打中段没反应"）。
    // 每节带一个 pushX/pushY 局部偏移（见 sim/mob.js 的 _chainLocked 分支），这里：
    //   ① 先沿链做一次 [1,2,1]/4 平滑 —— 体节之间有物理连接，打中间会带弯两侧；
    //   ② 再把偏移叠加到轨迹槽位上。段首不叠加（它自己跑 AI，位置是权威的）。
    // 偏移本身在 Mob.update 里按弹性速率回位，所以是"被顶开 -> 抖一下 -> 归位"。
    const cn0 = chain.length;
    if (cn0 > 2) {
      const bx = this._chainBX || (this._chainBX = []);
      const by = this._chainBY || (this._chainBY = []);
      bx.length = cn0; by.length = cn0;
      let any = false;
      for (let i = 0; i < cn0; i++) {
        const s = chain[i];
        bx[i] = s.pushX || 0; by[i] = s.pushY || 0;
        if (bx[i] || by[i]) any = true;
      }
      if (any) {
        for (let i = 1; i < cn0; i++) {
          const l = i - 1, r = (i + 1 < cn0) ? i + 1 : i;
          chain[i].pushX = (bx[l] + bx[i] * 2 + bx[r]) * 0.25;
          chain[i].pushY = (by[l] + by[i] * 2 + by[r]) * 0.25;
        }
        for (let i = 1; i < cn0; i++) {
          const s = chain[i];
          if (s.pushX || s.pushY) { s.x += s.pushX; s.y += s.pushY; }
        }
      }
    }

    // ---- 4) 硬挤压：非相邻的两节【不允许重叠】----
    // 弧长摆放只保证"沿路径的间距"，当头折返或急转时，内弯一侧的节会在
    // 空间上挤到一起（看起来像被压扁、互相穿模）。
    // 这里做两轮位置松弛：
    //   · 非相邻节：低于最小间距就沿连线各推一半（头钉住不动，避免整条被顶离路径）
    //   · 推完再把相邻节严格复位到标称间距 —— 所以永远是"连着的一条"，不会散开
    // 正常爬行时两节距离远大于阈值，一次都不会触发，等于没有开销。
    const cn = chain.length;
    if (cn > 2) {
      // 半径预算一次：逐对调用 radOf 在 60 节的链上是 3600 次 × 4 轮。
      const rad = this._chainR || (this._chainR = []);
      rad.length = cn;
      for (let i = 0; i < cn; i++) rad[i] = radOf(chain[i]);
      // 只检查【沿链相隔不超过 12 节】的配对：弧长摆放本来就保证前后节沿路径分开，
      // 真正会"挤在一起"的只有折返/急转处相邻的那十几节；隔得再远还重叠说明整条盘成
      // 一团，那种情况松不松弛都看不出来。这一条把 O(n²) 从 3600 对压到 ~600 对。
      const WINDOW = 12;
      for (let it = 0; it < 4; it++) {
        let moved = false;
        for (let i = 0; i < cn; i++) {
          const mi = chain[i];
          const ri = rad[i];
          const jEnd = Math.min(cn, i + WINDOW + 1);
          for (let j = i + 2; j < jEnd; j++) {
            const mj = chain[j];
            // 严格相切：非相邻节之间保留 0.2% 间隙，不允许重叠
            const minD = (ri + rad[j]) * 1.002;
            let dx = mj.x - mi.x, dy = mj.y - mi.y;
            const d2 = dx * dx + dy * dy;
            if (d2 >= minD * minD || d2 < 1e-12) continue;
            const d = Math.sqrt(d2);
            const ux = dx / d, uy = dy / d;
            const over = minD - d;
            if (i === 0) {
              mj.x += ux * over; mj.y += uy * over;      // 头不动
            } else {
              mi.x -= ux * over * 0.5; mi.y -= uy * over * 0.5;
              mj.x += ux * over * 0.5; mj.y += uy * over * 0.5;
            }
            moved = true;
          }
        }
        if (!moved) break;
        // 相邻复位：从头往外逐节钉回标称间距，保证不脱节
        for (let i = 1; i < cn; i++) {
          const a = chain[i - 1], b = chain[i];
          const gap = (rad[i - 1] + rad[i]) * GLUE;
          let dx = b.x - a.x, dy = b.y - a.y;
          let d = Math.sqrt(dx * dx + dy * dy);
          if (d < 1e-6) { dx = Math.cos(a.facing + Math.PI); dy = Math.sin(a.facing + Math.PI); d = 1; }
          b.x = a.x + (dx / d) * gap;
          b.y = a.y + (dy / d) * gap;
        }
      }
      // 松弛后朝向按新的连杆方向重算
      for (let i = 1; i < cn; i++) {
        const a = chain[i - 1], b = chain[i];
        b.facing = Math.atan2(a.y - b.y, a.x - b.x);
      }
    }

    // ---- 5) 裁剪：只保留"整条链长度 + 余量"（复用第 2 步的 s，不再重复求距离）----
    const maxLen = acc + 320;
    let keep = m._trail.length;
    for (let i = 0; i < m._trail.length; i++) {
      if (m._trail[i].s > maxLen) { keep = i + 1; break; }
    }
    if (keep < m._trail.length) m._trail.length = keep;
},

// 链体 vs 玩家：_solveChains 是每步最后一步，会把前面推开的节按轨迹重新摆好 ——
// 于是玩家站在身体前方时，节会被摆回到玩家身上，看起来就是整条蜈蚣【直接从花朵身上穿过去】。
// 这里补一趟"只推玩家、不推节"的分离：节是刚体节点，推它只会脱节（下一帧又被摆回来）；
// 玩家是自由实体，被身体扫到就该被顶开，与"头节撞到玩家"是同一观感。
_pushPlayerOutOfChains() {
  const src = this._awake;
  if (!src) return;
  for (const sess of this.sessions.values()) {
    const p = sess.player;
    if (!p || p.dead || sess.detachedAt) continue;
    // 遁地（Shovel）：玩家没有碰撞箱，链体直接从"地下"扫过去
    if (p.burrowT > 0) continue;
    const pr = p.r || 0;
    for (let i = 0; i < src.length; i++) {
      const m = src[i];
      if (m.dead || m.sleeping || !m._chainLocked) continue;
      const dx = m.x - p.x, dy = m.y - p.y;
      const rr = (m.r || 0) + pr + 4;
      if (dx * dx + dy * dy > rr * rr) continue;
      const hit = mobHitTest(m, p.x, p.y, pr);
      if (!hit || hit.depth <= 0) continue;
      p.x += hit.nx * hit.depth;
      p.y += hit.ny * hit.depth;
    }
  }
}};

if (typeof LocalServer !== 'undefined') Object.assign(LocalServer.prototype, WorldSystem);
