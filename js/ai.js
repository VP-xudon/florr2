// ai.js — 生物 AI 引擎（注册式，接口与 PetalFX 对齐）
// 'use strict';
//
// 设计原则（重点）：AI 只负责输出「移动欲望」，绝不直接改坐标。
//   · create(mob)              -> 运行时状态（挂在 mob.ai 上）
//   · step(ctx, dt, mob)       -> { x, y } 期望速度向量（0,0 = 想停下）
//   · notifyMoved(ctx, d, mob) -> 底层引擎把本次【实际位移】回馈给 AI
//   · facing(ctx)              -> 当前期望朝向（弧度），仅供贴图朝向参考
//   · init(mob)                -> 可选：由 AI 自己声明该物种的移速/转向/游走节奏
//   · speedLimit(mob)          -> 可选：期望速度的硬上限（蜈蚣用）
//   · onHurt(mob, src, applied)-> 可选：受击通知（内置实现走 Mob.hurt 的 fleeT）
// 真正的加速/减速/位移由底层引擎完成（Mob.update 里与主角同一套 damp + moveEntity），
// 因此生物和人物一样是「渐渐起步、渐渐停住」，不会有瞬移和抖动。
//
// —— 注册表结构（与 PetalFX 同一套路）——
//   1. 引擎只负责「问 AI -> 限速 -> 位移 -> 回馈」这条固定管线；
//   2. 每个物种的 AI 是一个独立注册项（key = type.slug，如 'ladybug' / 'bee' / 'centipede'）；
//   3. 新增生物只要 MobAI.register('slug', {...})，不必动内核，也不会串味。
// 未注册的物种自动回落到 'wander'（通用游走 + 仇恨追击 + 逃离），即原有行为。
//
// —— 唤醒/休眠 ——
// 休眠由服务端按 activeR()（客户端视野 + 余量）控制（远处不调 update），AI 侧不需要知道。
//
// —— 多节生物（蜈蚣）——
// 只有段首跑 AI；其余节由 LocalServer._solveChains 沿头的真实轨迹刚性摆放。
// 段首被击杀后，后一节自动升为新段首（_lead 置空），继续由本引擎驱动。

const MobAI = {
  defs: {},
  DEFAULT_KEY: 'wander',

  // 注册一套 AI。def 里的字段全部可选，缺省即「什么都不做」。
  register(key, def) {
    if (!key || !def) return null;
    this.defs[key] = Object.assign({ key }, def);
    return this.defs[key];
  },

  // 按物种取 AI 定义：优先 type.aiKey（数据表显式指定），其次 slug，最后回落通用。
  defFor(type) {
    if (!type) return this.defs[this.DEFAULT_KEY] || null;
    const k = type.aiKey || type.slug;
    return (k && this.defs[k]) || this.defs[this.DEFAULT_KEY] || null;
  },

  // 由 Mob 构造函数调用：选定义 -> 让定义配置本体参数 -> 建运行时状态。
  // init 可能改写 wanderSpeed / chaseSpeed / speed / turnRate 等，
  // 所以必须在 Mob 算完基础速度之后再调（见 Mob 构造函数末尾）。
  attach(mob) {
    const def = this.defFor(mob.type);
    mob.aiDef = def;
    mob.aiKey = def ? def.key : null;
    if (def && def.init) def.init(mob);
    mob.ai = (def && def.create) ? def.create(mob) : null;
    if (mob.ai) mob.ai.key = mob.aiKey;
    return mob.ai;
  },

  // 引擎主入口：推进一帧并返回移动欲望。
  step(ai, dt, mob, player) {
    if (!ai || !mob) return { x: 0, y: 0 };
    const def = mob.aiDef;
    if (!def || !def.step) return { x: 0, y: 0 };
    // 撞墙标记统一在这里衰减：各 AI 只需判断 ai.blockedT > 0。
    if (ai.blockedT > 0) ai.blockedT = Math.max(0, ai.blockedT - dt);
    // 脱困计时（见 Mob.update 3.2）：卡住时只选一次方向，这段时间内不许再改。
    if (ai.escapeT > 0) ai.escapeT = Math.max(0, ai.escapeT - dt);
    // ---- 大招接管（Super / Eternal 专属）----
    // 调度与通用表现全部在【MobFX 引擎】里（js/mob-fx.js）：
    // 物种只声明"要不要大招 / 什么参数"，这里只负责把控制权交出去。
    // 一旦开始，期间由物种声明里的 during/通用表现决定行为，结束后自动恢复普通 AI。
    const r = MobFX.stepUltimate(mob, dt);
    if (r) return r;                     // 大招接管中（返回移动欲望）
    return def.step(ai, dt, mob, player) || { x: 0, y: 0 };
  },

  // ---------------- 大招调度委托 MobFX ----------------
  // 调度与物种参数统一在 js/mob-fx.js：新增物种的大招只需一条 MobFX.register。
  // 下面两个薄封装供调试面板与 MobAI 内部读取。
  _ultimateOf(def, mob) {
    if (!def || !def.ultimate) return null;
    const probe = { type: { slug: mob && mob.type && mob.type.slug }, rarity: mob && mob.rarity };
    return MobFX.ultimateOf(probe);
  },

  // 位移回馈：AI 靠它判断「这一趟走完了」。
  // 需要累计时长时必须用传入的 dt，不能假设固定步长。
  notifyMoved(ai, d, mob, dt) {
    if (!ai || !mob) return;
    const def = mob.aiDef;
    if (def && def.notifyMoved) { def.notifyMoved(ai, d, mob, dt); return; }
    if (ai.phase === 'walk' && d > 0) ai.remain -= d;
  },

  // 期望朝向
  facing(ai, mob) {
    if (!ai) return null;
    const def = mob && mob.aiDef;
    if (def && def.facing) return def.facing(ai, mob);
    return Math.atan2(ai.dirY, ai.dirX);
  },

  // 期望速度的物种硬上限（返回 0/undefined = 不限）
  limitSpeed(mob, want) {
    const def = mob && mob.aiDef;
    const lim = (def && def.speedLimit) ? def.speedLimit(mob) : 0;
    if (!(lim > 0)) return want;
    const d = Math.hypot(want.x, want.y);
    if (d > lim && d > 1e-6) {
      want.x = want.x / d * lim;
      want.y = want.y / d * lim;
    }
    return want;
  },

  // 受击通知（引擎在 Mob.hurt 尾部调用；没有注册就不做事）
  onHurt(mob, src, applied) {
    const def = mob && mob.aiDef;
    if (def && def.onHurt) def.onHurt(mob, src, applied, mob.ai);
  },

  // ---------------- 共用工具（不属于任何单一物种） ----------------
  _util: {
    // 角度归一化到 (-PI, PI]
    angNorm(a) {
      while (a > Math.PI) a -= TAU;
      while (a <= -Math.PI) a += TAU;
      return a;
    },

    // 以不超过 maxStep 的角度，从 cur 转向 want
    turnToward(cur, want, maxStep) {
      const d = MobAI._util.angNorm(want - cur);
      if (maxStep <= 0 || Math.abs(d) <= maxStep) return want;
      return cur + (d > 0 ? maxStep : -maxStep);
    },

    // 行走碰撞半径（墙体口径）：Mob.walkR = min(等面积半径, 1 格瓦片 0.9 倍的内接圆半径)。
    // AI 的所有"能不能走过去"判断都必须用它，而不是伤害口径的 r。
    walkR(mob) {
      return (mob.walkR != null) ? mob.walkR : (mob.r || 12);
    },

    // 追击路线规划（只看【行走碰撞箱】）：把"直冲目标"的期望角修正成一条走得通的方向。
    // 为什么不做 A*：全图 4000+ 生物逐只栅格寻路不现实，真正在追击的只有看得见目标的
    // 少数个体；"前方一格能不能站"（canStandAt 用 walkR）就足够让它们绕墙、挤进 1 格口。
    //   · 直行通畅 -> 原方向（1 次采样，且只有每 0.3s 一次）；
    //   · 否则按 22.5° / 45° / 67.5° / 90° 左右交替找一个通畅方向（最多 8 次采样）；
    //   · 【缓存的是偏转角 pathOff，不是绝对角】：目标在移动时方位角每帧都在变，
    //     缓存绝对角会因"漂移过大"每帧重算 —— 数百只追击者会把 canStandAt 打成热点。
    //     偏转角在 0.3s 内保持不变，既省采样，又不会让绕行方向滞后于目标。
    steer(mob, ai, wantA, dt) {
      const map = mob._map;
      if (!map || typeof map.canStandAt !== 'function') return wantA;
      const U = MobAI._util;
      ai.pathT = (ai.pathT || 0) - dt;
      if (ai.pathT > 0 && ai.pathOff != null) return wantA + ai.pathOff;
      ai.pathT = 0.3;

      const r = U.walkR(mob);
      const D = Math.max(r * 1.5, MOB_WALK_LOOKAHEAD);
      const free = (a) => map.canStandAt(mob.x + Math.cos(a) * D, mob.y + Math.sin(a) * D, r);
      let off = 0;
      if (!free(wantA)) {
        const side = ai.pathSide || 1;               // 上次的绕行方向（默认右侧）
        let found = null;
        for (let k = 1; k <= 4 && found == null; k++) {
          const d = k * MOB_WALK_STEP_A;
          if (free(wantA + d * side)) found = d * side;
          else if (free(wantA - d * side)) found = -d * side;
        }
        // ±90° 内全不通：沿上次那一侧继续绕，撞墙由 blockedT 兜底重新选向
        off = (found == null) ? side * Math.PI * 0.5 : found;
        if (found != null) ai.pathSide = (found > 0) ? 1 : -1;
      }
      ai.pathOff = off;
      return wantA + off;
    },

    // 仇恨追击：返回移动欲望，或 null 表示「这一帧没有看得见的目标」。
    // 中立/敌对生物优先冲向【累计伤害最高】的来源（被动型 passive 永不追击）。
    // 唯一例外：被蜜（Honey）吸引的目标，连被动型也会主动过去 —— 否则瓢虫
    // 这类生物永远不会理会地上的蜜，看起来就像「蜜没有吸引效果」。
    chase(mob, ai, dt) {
      // 复仇型（Ant Egg 被击碎时召出的幼蚁）：唯一目标就是那个玩家，无视距离、
      // 仇恨永不转移；玩家死亡后清空复仇目标，它回到本物种的常态（Passive → 游荡）。
      // 走墙仍是引擎的路线规划（steer），所以"无视距离"不等于穿墙。
      let tgt = null;
      let ignoreRange = false;
      if (mob.avenger) {
        if (mob.avenger.dead) mob.avenger = null;
        // 遁地（Shovel）：复仇目标隐身时不再追（目标不丢，出来继续追）
        else if (!mob.avenger.stealth) { tgt = mob.avenger; ignoreRange = true; }
      }
      if (!tgt) tgt = mob.topThreat ? mob.topThreat() : null;
      if (!tgt || (!ignoreRange && mob.hostility === 'passive' && !tgt.honey)) {
        ai.hadTgt = false;
        return null;
      }
      const dx = tgt.x - mob.x, dy = tgt.y - mob.y;
      const d = Math.hypot(dx, dy) || 1;
      // 路线规划按【行走碰撞箱】修正期望角：大怪也不会顶着 1 格宽的墙口原地磨
      const wantA = MobAI._util.steer(mob, ai, Math.atan2(dy, dx), dt);
      const tr = mob.turnRate || 0;
      if (tr > 0) {
        if (ai.heading == null) ai.heading = wantA;
        const fresh = !ai.hadTgt;                 // 这一帧才刚获得仇恨
        ai.hadTgt = true;
        const behind = Math.abs(MobAI._util.angNorm(wantA - ai.heading)) > Math.PI * 0.55;
        // 唯一允许的锐角：刚获得仇恨 且 目标在身后 -> 立刻掉头。
        // 其余情况一律按 turnRate 平滑转弯（否则会走成折线、身体跟着折）。
        if (fresh && behind) ai.heading = wantA;
        else ai.heading = MobAI._util.turnToward(ai.heading, wantA, tr * dt);
        ai.dirX = Math.cos(ai.heading); ai.dirY = Math.sin(ai.heading);
        return { x: ai.dirX * mob.chaseSpeed, y: ai.dirY * mob.chaseSpeed };
      }
      ai.dirA = wantA; ai.dirX = dx / d; ai.dirY = dy / d;
      return { x: dx / d * mob.chaseSpeed, y: dy / d * mob.chaseSpeed };
    },

    // 逃离（被看不见的敌人偷袭）：触发点在 Mob.hurt，这里只负责跑。
    // 用【追击速度】跑，计时结束回到正常游荡（不是永久脱战）。
    flee(mob, ai, dt) {
      if (!(mob.fleeT > 0)) return null;
      mob.fleeT = Math.max(0, mob.fleeT - dt);
      const dx = mob.x - mob.fleeAX, dy = mob.y - mob.fleeAY;
      const d = Math.hypot(dx, dy) || 1;
      const wantA = Math.atan2(dy, dx);          // 背离攻击者
      const tr = mob.turnRate || 0;
      if (tr > 0) {
        if (ai.heading == null) ai.heading = wantA;
        // 逃跑要果断：允许 3 倍转向速率，但不能瞬间掉头（那样身体会折）
        ai.heading = MobAI._util.turnToward(ai.heading, wantA, tr * 3 * dt);
        ai.dirX = Math.cos(ai.heading); ai.dirY = Math.sin(ai.heading);
      } else {
        ai.dirX = dx / d; ai.dirY = dy / d;
      }
      if (mob.fleeT <= 0) { ai.phase = 'idle'; ai.t = rand(0.2, 0.6); }
      return { x: ai.dirX * mob.chaseSpeed, y: ai.dirY * mob.chaseSpeed };
    },

    // 跟随（召唤物）：离领队太远就往回走。
    //   · 两个阀值做【迟滞】（start / stop）—— 单阀值会在边界上每帧来回切，看起来就是抽搯；
    //   · 转向同样受 turnRate 限制（与追击同一条曲线），不会突然折线；
    //   · 只读 mob.followEnt / mob.follow 两个【属性】，任何生物都能配，不是召唤物专属分支。
    follow(mob, ai, dt) {
      const cfg = mob.follow;
      const lead = mob.followEnt;
      if (!cfg || !lead || lead.dead) return null;
      const stop = cfg.stop || 220, start = cfg.start || 400;
      const dx = lead.x - mob.x, dy = lead.y - mob.y;
      const d = Math.hypot(dx, dy) || 1;
      // 迟滞：没在返回状态时，必须超过 start 才起步；已经在返回时，走到 stop 以内才算完
      if (!mob.following) {
        if (d < start) return null;
        mob.following = true;
      }
      if (d < stop) { mob.following = false; ai.remain = 0; return null; }
      const wantA = MobAI._util.steer(mob, ai, Math.atan2(dy, dx), dt);
      const tr = mob.turnRate || 0;
      if (tr > 0) {
        if (ai.heading == null) ai.heading = wantA;
        ai.heading = MobAI._util.turnToward(ai.heading, wantA, tr * dt);
        ai.dirX = Math.cos(ai.heading); ai.dirY = Math.sin(ai.heading);
      } else {
        ai.dirX = dx / d; ai.dirY = dy / d;
      }
      // 快到 stop 半径时自动减速：停在应有的距离上，不会一头撞上去再被弹开
      const k = clamp((d - stop) / 140, 0, 1);
      const sp = (mob.chaseSpeed || mob.speed || 0) * (0.45 + 0.55 * k);
      return { x: ai.dirX * sp, y: ai.dirY * sp };
    },

    // 通用随机游走：行走一段距离 -> 停下来 -> 等一会儿 -> 换个新方向 -> 再走 …
    // 一趟之内方向恒定；turnRate > 0 时以有限角速度逼近目标角（走圆弧而非折线）。
    wanderStep(ai, dt, mob) {
      ai.t -= dt;

      if (ai.phase === 'walk') {
        // 撞到禁行地形：这一趟作废，立刻重新选方向（否则会贴着边界来回蹭）
        if (ai.blockedT > 0) {
          ai.blockedT = 0;
          ai.phase = 'idle';
          ai.t = rand(0.1, 0.4);
          return { x: 0, y: 0 };
        }
        // 走够了距离（或超时兜底：被墙卡住也不会永远走不完）-> 停下来等一会儿
        if (ai.remain <= 0 || ai.t <= 0) {
          ai.phase = 'idle';
          ai.t = rand(2, 6) * 0.4; // 原地停留缩短为 0.4x（体验优化：游荡停顿不再过久）
          return { x: 0, y: 0 };
        }
        // 一趟之内方向【恒定】—— 不做任何正弦摆动（S 型只属于配了 sPath 的蜜蜂）。
        const aNow = ai.dirA;
        // 航向限速：目标角每帧只逼近一小步 -> 走出来是圆弧（有转弯半径），不是折线。
        const tr = mob.turnRate || 0;
        if (tr > 0) {
          if (ai.heading == null) ai.heading = aNow;
          ai.heading = MobAI._util.turnToward(ai.heading, aNow, tr * dt);
          ai.dirX = Math.cos(ai.heading); ai.dirY = Math.sin(ai.heading);
          return { x: ai.dirX * mob.wanderSpeed, y: ai.dirY * mob.wanderSpeed };
        }
        ai.dirX = Math.cos(aNow); ai.dirY = Math.sin(aNow);
        return { x: ai.dirX * mob.wanderSpeed, y: ai.dirY * mob.wanderSpeed };
      }

      // idle：等够了就换一个新方向，开始下一趟
      if (ai.t <= 0) {
        // 每趟距离由生物自身配置（mob.wanderRange）：默认 [120,280]，
        // 蜈蚣这类「一次要走很远」的生物会配成几百像素。
        const rr = (mob.wanderRange && mob.wanderRange.length === 2) ? mob.wanderRange : [120, 280];
        // 转向角限制（mob.maxTurn，弧度）：不配 = 完全随机方向（原有行为）；
        // 配了就在【上一次方向】的基础上最多偏 ±maxTurn —— 这样不会突然掉头。
        let a;
        if (mob.maxTurn > 0 && ai.dirA != null) {
          a = ai.dirA + rand(-mob.maxTurn, mob.maxTurn);
        } else {
          a = rand(0, TAU);
        }
        ai.dirA = a;
        ai.remain = rand(rr[0], rr[1]);   // 这趟要走的距离
        // 超时兜底必须按【走完这趟所需的时间】给，不能写死 8s：
        // 慢速生物 8 秒只走几百像素，还不到下限，于是每一趟都在走完之前被强行换向。
        // 留 2.5 倍余量，被墙卡住时仍能兜底；上限 24s 避免僵太久。
        ai.t = Math.min(24, Math.max(8, (rr[1] / Math.max(1, mob.wanderSpeed || 1)) * 2.5));
        ai.phase = 'walk';
        // 起步同样受限速约束：不会一开走就朝新方向猛拐
        let aNow = a;
        const tr = mob.turnRate || 0;
        if (tr > 0) {
          if (ai.heading == null) ai.heading = a;
          ai.heading = MobAI._util.turnToward(ai.heading, a, tr * dt);
          aNow = ai.heading;
        }
        ai.dirX = Math.cos(aNow); ai.dirY = Math.sin(aNow);
        return { x: ai.dirX * mob.wanderSpeed, y: ai.dirY * mob.wanderSpeed };
      }
      return { x: 0, y: 0 };
    },
  },
};

// ============================================================================
// 内置 AI 1：通用游走（wander）—— 默认回落
// 仇恨追击 -> 逃离 -> 行走/停顿状态机。瓢虫等绝大多数生物直接用它。
// ============================================================================
MobAI.register('wander', {
  create() {
    return {
      kind: 'wander',
      phase: 'idle',                 // 'idle' 停下等待 | 'walk' 行走
      t: rand(0, 1.4),               // 当前阶段剩余时间（初始错开，避免几只怪同节奏）
      dirA: rand(0, TAU),            // 这一趟的目标方向（角度）
      dirX: 0, dirY: 0,              // 实际航向（单位向量）
      heading: null,                 // 实际航向（角度，受 turnRate 限速）；null = 还没建立
      remain: 0,                     // 这一趟还要走多远（世界像素）
      hadTgt: false                  // 上一帧是否有仇恨目标（用于识别「刚获得仇恨」）
    };
  },
  step(ai, dt, mob) {
    const U = MobAI._util;
    const chase = U.chase(mob, ai, dt);
    if (chase) return chase;
    const flee = U.flee(mob, ai, dt);
    if (flee) return flee;
    const follow = U.follow(mob, ai, dt);     // 跟随型（数据表声明了 follow 才有）
    if (follow) return follow;
    return U.wanderStep(ai, dt, mob);
  },
  notifyMoved(ai, d) {
    if (ai.phase === 'walk' && d > 0) ai.remain -= d;
  },
  facing(ai) {
    return Math.atan2(ai.dirY, ai.dirX);
  },
});

// ============================================================================
// 内置 AI 2：蜜蜂（bee）—— 通用游走 + 持续摆头的 S 型路径
// 把「移动欲望」整体旋转一个随时间正弦变化的角度：速度大小不变，于是一边前进
// 一边左右绕。稀有度越高越沉稳（摆幅按比例收窄、单个 S 拉长）。
// ============================================================================
MobAI.register('bee', {
  init(mob) {
    mob.sPath = true;
    const ri = (typeof RARITY_ORDER !== 'undefined') ? RARITY_ORDER.indexOf(mob.rarity) : 0;
    const t01 = ri < 0 ? 1 : clamp(ri / Math.max(1, RARITY_ORDER.length - 1), 0, 1); // 0=common 1=eternal
    mob.sAmp = BEE_S_AMP * (1 + (BEE_S_AMP_MIN_K - 1) * t01);
    mob.sHz = BEE_S_HZ / (1 + (BEE_S_LEN_MAX_K - 1) * t01);
  },
  create() {
    const ai = MobAI.defs.wander.create();
    ai.kind = 'bee';
    ai.sT = rand(0, 1);              // S 型相位错开
    return ai;
  },
  step(ai, dt, mob) {
    const v = MobAI.defs.wander.step(ai, dt, mob);
    if (!v.x && !v.y) return v;
    ai.sT = (ai.sT || 0) + dt;
    const a = Math.sin(ai.sT * (mob.sHz || 0.85) * TAU) * (mob.sAmp || 0.6);
    const c = Math.cos(a), s = Math.sin(a);
    return { x: v.x * c - v.y * s, y: v.x * s + v.y * c };
  },
  notifyMoved(ai, d) { MobAI.defs.wander.notifyMoved(ai, d); },
  facing(ai) { return Math.atan2(ai.dirY, ai.dirX); },
});

MobAI.register('hornet', {
  init(mob) {
    MobAI.defs.bee.init(mob);
    mob.chaseSpeed = 0.95 * PLAYER_BASE_SPEED;
    mob.wanderSpeed = (MOB_WANDER_MULT * PLAYER_BASE_SPEED
      * rand(MOB_WANDER_RANGE[0], MOB_WANDER_RANGE[1])) * MOB_WANDER_SCALE * 1.2;
    mob.speed = mob.wanderSpeed;
  },
  create() {
    const ai = MobAI.defs.bee.create();
    ai.kind = 'hornet';
    return ai;
  },
  step(ai, dt, mob, player) {
    const special = MobFX.stepMob(mob, dt, player);
    return special || MobAI.defs.bee.step(ai, dt, mob, player);
  },
  notifyMoved(ai, d) { MobAI.defs.bee.notifyMoved(ai, d); },
  facing(ai, mob) { return mob.facing; },
});

// 召唤物 / 敌对 Soldier Ant —— AI 与蜘蛛【完全相同】：通用游走（追击 -> 逃离 -> 跟随 ->
// 随机游走），速度口径来自数据表（MOB_TRAITS.soldier_ant.speed = 'player'），外观来自贴图。
// 这里刻意【没有】自己的状态机：以前那段"距离 > 350 就直冲玩家、否则走通用 AI"的分支
// 就是抽搯与丢仇恨的来源（单阀值边界每帧来回切、方向突变不受 turnRate 约束、
// 而且 newThreat 读的是 topThreat() 的返回值本身而不是 .ent，永远为假）。
MobAI.register('soldier_ant', {
  init(mob) {
    // 一趟跑得比通用（120~280）远一点：追人时不会刚出几步就停下换向
    mob.wanderRange = [120 * 1.5, 280 * 1.5];
  },
  create() {
    const ai = MobAI.defs.wander.create();
    ai.kind = 'soldier_ant';
    return ai;
  },
  step(ai, dt, mob, player) { return MobAI.defs.wander.step(ai, dt, mob, player); },
  notifyMoved(ai, d, mob, dt) { MobAI.defs.wander.notifyMoved(ai, d, mob, dt); },
  facing(ai) { return Math.atan2(ai.dirY, ai.dirX); },
});

// Queen Ant 蚁后：AI 与兵蚁基本一致（同一套通用游走：追击 -> 逃离 -> 跟随 -> 随机游走），
// 额外只在【执行 AI 的同时】做一个判定：Rare+ 且自己产下的蚁卵 + 孵出的兵蚁存活数 < 7，
// 就停下并在尾部请求生成一枚低一级的蚁卵（至少间隔 cfg.eggCd 秒）。
// 真正的生成/孵化由服务端消费 queenEggReq 完成（权威侧），AI 只写请求。
MobAI.register('queen_ant', {
  init(mob) { MobAI.defs.soldier_ant.init(mob); },
  create() {
    const ai = MobAI.defs.wander.create();
    ai.kind = 'queen_ant';
    return ai;
  },
  step(ai, dt, mob, player) {
    const cfg = mob.queen;
    if (cfg) {
      mob.eggCd = Math.max(0, (mob.eggCd || 0) - dt);
      const ri = RARITY_ORDER.indexOf(mob.rarity);
      const minRi = RARITY_ORDER.indexOf(cfg.minRarity || 'rare');
      if (ri >= minRi) {
        let alive = 0;
        for (const e of mob.brood || []) if (e && !e.dead) alive++;
        if (mob.eggCd <= 0 && alive < (cfg.max || 7)) {
          mob.eggCd = cfg.eggCd || 1.5;
          // 低自己一级；common 不会走到这里（minRarity = rare）
          mob.queenEggReq = { rarity: RARITY_ORDER[Math.max(0, ri - 1)] };
          return { x: 0, y: 0 };          // 停下产卵，下一帧继续追击
        }
      }
    }
    return MobAI.defs.wander.step(ai, dt, mob, player);
  },
  notifyMoved(ai, d, mob, dt) { MobAI.defs.wander.notifyMoved(ai, d, mob, dt); },
  facing(ai) { return Math.atan2(ai.dirY, ai.dirX); },
});

// ============================================================================
// 内置 AI：Bumble Bee（bumble_bee）—— 被动、S 形游荡、没有停顿
// 口径（用户要求）：
//   · 被动生物：永不产生仇恨（hostility=passive 时 chase() 本来就不会选中玩家）；
//   · S 形路径，但【没有停顿】—— 不走通用的"走一段->停下->换向"状态机；
//   · 转向直接转（turnRate 对它是 0，方向每帧由正弦算出）；
//   · 游荡速度 = 1.5 × 玩家默认最高移速。
// 尾部产 Pollen 由服务端定时器负责（见 LocalServer._bumbleTick）。
// ============================================================================
MobAI.register('bumble_bee', {
  init(mob) {
    // 速度只认数据表（MOB_TRAITS.bumble_bee.wanderSpeedK）；BUMBLE_SPEED_K 只是兜底，
    // 两边以前各写一份，改一处不动另一处就会出现代码与数据对不上的怪速度。
    const k = mob.wanderSpeedK || BUMBLE_SPEED_K;
    mob.chaseSpeed = mob.wanderSpeed = k * PLAYER_BASE_SPEED;
    mob.speed = mob.wanderSpeed;
    mob.sPath = true;
    mob.sAmp = BEE_S_AMP;
    mob.sHz = BEE_S_HZ;
    mob.turnRate = 0;                    // 不做航向限速：方向就是正弦算出来的那个
  },
  create() {
    const ai = MobAI.defs.wander.create();
    ai.kind = 'bumble_bee';
    ai.sT = rand(0, 1);
    ai.dirA = rand(0, TAU);
    return ai;
  },
  step(ai, dt, mob) {
    ai.sT = (ai.sT || 0) + dt;
    // 撞墙：方向已经由 Mob.update 的脱困逻辑选好（ai.dirA），这里【不再自己乱翻】——
    // 以前这里也加 π+随机，两份判断互相覆盖，贴墙时每 tick 掉一次头。
    if (ai.blockedT > 0) ai.blockedT = 0;
    const a = ai.dirA + Math.sin(ai.sT * (mob.sHz || 0.85) * TAU) * (mob.sAmp || 0.6);
    ai.dirX = Math.cos(a); ai.dirY = Math.sin(a);
    return { x: ai.dirX * mob.wanderSpeed, y: ai.dirY * mob.wanderSpeed };
  },
  // 【撞墙只有一份实现】：通用管线（Mob.update 3.3 + 减速瓦片 3.2）已经把
  // 想走却没走动折算成 ai.blockedT，step() 据它反向。这里以前又写了一份
  // stuckT + 换向，两套判据在同一帧里互相覆盖 -> 贴墙时方向被改两次、原地发抖。
  facing(ai) { return Math.atan2(ai.dirY, ai.dirX); },
});

// ============================================================================
// 内置 AI 4：蜘蛛（spider）—— aggressive 敌对，追击极快、游荡也很快
// 口径（用户要求）：
//   · 仇恨半径 500（数据层 MOB_TRAITS.spider.sightR，比通用 1200 小得多）；
//   · 追击速度 = 1.10 × 玩家默认最高速；
//   · 游荡速度 = 追击速度 × 0.9 —— 不是通用那套"0.3~0.5 随机慢走"，
//     所以它在花园里看起来一直是小跑着乱窜，而不是慢吞吞地晃。
// 行为本身复用通用游走（追击 -> 逃离 -> 走/停 状态机），这里只改速度口径。
// ============================================================================
MobAI.register('spider', {
  init(mob) {
    mob.chaseSpeed = SPIDER_CHASE_K * PLAYER_BASE_SPEED;
    mob.wanderSpeed = mob.chaseSpeed * SPIDER_WANDER_K;
    mob.speed = mob.wanderSpeed;
    // 单次游荡距离 ×2.0（通用是 120~280）：蜘蛛小跑着乱窜，一趟要跑得更远
    mob.wanderRange = [120 * 2.0, 280 * 2.0];
  },
  create() {
    const ai = MobAI.defs.wander.create();
    ai.kind = 'spider';
    return ai;
  },
  step(ai, dt, mob, player) { return MobAI.defs.wander.step(ai, dt, mob, player); },
  notifyMoved(ai, d) { MobAI.defs.wander.notifyMoved(ai, d); },
  facing(ai) { return Math.atan2(ai.dirY, ai.dirX); },

  // ---- 大招（Super / Eternal 专属）----
  // 调度、参数、服务端产出与客户端表现统一在 MobFX 引擎（js/mob-fx.js）：
  //   MobFX.register('spider', { ultimate: { minRarity, cooldownTicks, duration,
  //     hold, spin, gaitRate, field } })
  // 这里的 AI 只负责平时的游荡/追击，大招期间由引擎接管。
});

// ============================================================================
// 内置 AI 3：蜈蚣（centipede）—— 全程弧线，不存在任何角度突变
//
// 硬性规则：不存在「角度转向」—— 换向、追击、逃跑、撞墙
// 一律通过连续变化的曲率实现，掉头也只能绕大弯。
//
// 做法：AI 从不直接改 heading，而是维护一个【角速度 curv】：
//   1) 每帧先算「目标角速度」curvTarget：
//        · 游荡：±arcRate（长弧爬行）；
//        · 追击 / 逃跑：按航向误差做比例控制，并钳到 chaseTurn / fleeTurn；
//        · 撞墙 / 换向：只翻转 curvTarget 的符号，绝不碰 heading。
//   2) 让 curv 以指数阻尼逼近 curvTarget（turnK）——
//      曲率本身连续，轨迹就永远是光滑弧线；换向时是平滑的 S 弯，而不是尖角。
//   3) heading += curv * dt。
// 速度口径：游荡 = 0.65× 瓢虫游荡；追击 = 通用 0.90× 玩家最高速。
// ============================================================================
MobAI.register('centipede', {
  init(mob) {
    const base = mob.wanderSpeed || (MOB_WANDER_MULT * PLAYER_BASE_SPEED);
    mob.wanderSpeed = base * 0.65;
    mob.chaseSpeed = MOB_CHASE_MULT * PLAYER_BASE_SPEED;
    mob.speed = mob.wanderSpeed;
    mob._centSpeedCap = mob.chaseSpeed;
    // 最小转弯半径 = 1 倍单个体节直径：只给【追击 / 逃跑 / 避墙】这类必须回到窄口的转向用。
    // 曲率上限 = 速度 / 半径 —— 于是任何角度变化都是弧，不存在折角。
    mob.turnRadius = Math.max(16, mob.visualD || (mob.r || 12) * 2);
    // 游荡路径 = 大半径长弧：半径 = 10.8 × turnRadius，下限 540px；
    // 稀有度越高体型越大（turnRadius ∝ visualD），弧半径随之等比变大。
    // 曲率 = 游荡速度 / 半径；半径越大，同样速度下轨迹越平缓。
    mob.arcRadius = Math.max(540, mob.turnRadius * 10.8);
    mob.arcRate = mob.wanderSpeed / mob.arcRadius;
    mob.chaseTurn = mob.chaseSpeed / mob.turnRadius;
    mob.fleeTurn = mob.chaseSpeed / (mob.turnRadius * 0.85);
    // 与墙保持至少 1 个瓦片的距离（探测距离 = 瓦片边长）
    mob.wallKeep = (typeof GARDEN_TILE === 'number') ? GARDEN_TILE : 288;
    mob.turnK = 5;                  // 曲率逼近速度（1/s）：约 0.2s 完成过渡
    mob.segmentedAI = true;
  },
  create() {
    return {
      kind: 'centipede',
      heading: rand(0, TAU),
      curv: 0,                      // 当前角速度（rad/s）：它连续，heading 才连续
      dirX: 0, dirY: 0,
      blockedT: 0,
      arcT: 0,                      // 当前弧段已持续时间
      arcSign: Math.random() < 0.5 ? -1 : 1,
      arcHold: rand(8, 16),         // 本段长弧持续 8~16s：半径 900px 时只转 20~40°，弧很长
      probeT: 0,                    // 避墙探测的冷却（0.2s 一次，别每帧查地图）
      probeDir: 0                   // -1 左弯 / 0 正常 / +1 右弯
    };
  },
  // 避墙探测：前方 / 左侧 / 右侧各取「1 个瓦片」距离，判断能不能站人。
  // 返回 -1（向左弯）/ 0（不需要避）/ +1（向右弯）。
  // 朝向左手法线 = heading - PI/2（屏幕 y 向下时是左上方），右侧 = heading + PI/2。
  _wallProbe(mob, ai) {
    const map = mob._map;
    if (!map || typeof map.canStandAt !== 'function') return 0;
    // 走路口径：walkR 已被钳在 0.9 格内接圆以内，巨型个体也判得出"能过 1 格口"
    const r = MobAI._util.walkR(mob);
    const D = mob.wallKeep || 288;
    const h = ai.heading;
    const ok = (a) => map.canStandAt(mob.x + Math.cos(a) * D, mob.y + Math.sin(a) * D, r);
    const okF = ok(h);
    const okL = ok(h - Math.PI / 2);
    const okR = ok(h + Math.PI / 2);
    if (!okF) {
      // 前面 1 个瓦片内就有墙：朝空的一侧弯；两侧都不空就顺着当前弧向拐出去
      if (okL && !okR) return -1;
      if (okR && !okL) return +1;
      return ai.arcSign || 1;
    }
    // 前面通畅，但侧向已经贴墙：朝远离墙的一侧弯，把距离拉回 1 个瓦片
    if (!okL && okR) return +1;
    if (!okR && okL) return -1;
    return 0;
  },
  step(ai, dt, mob) {
    const U = MobAI._util;
    if (ai.heading == null) ai.heading = rand(0, TAU);

    // ---- 1) 目标曲率 ----
    let curvTarget = 0;
    let speed = mob.wanderSpeed;
    const tgt = mob.topThreat ? mob.topThreat() : null;
    const chasing = !!tgt && (mob.hostility !== 'passive' || tgt.honey);

    if (chasing) {
      // 比例控制：误差越大转得越快，但硬上限保证「只能绕弧」。
      // 【不再保留「目标在身后就立刻掉头」】—— 那正是尖角/钝角折返的来源。
      // 期望角先按【行走碰撞箱】做一次扇形探路：只改"想去的方向"，不碰曲率本身，
      // 所以仍然是连续弧线（走 1 格窄口时也只是把大弯对准通道）。
      const wantA = U.steer(mob, ai, Math.atan2(tgt.y - mob.y, tgt.x - mob.x), dt);
      curvTarget = clamp(U.angNorm(wantA - ai.heading) * 2.2,
        -(mob.chaseTurn || 0.8), (mob.chaseTurn || 0.8));
      speed = mob.chaseSpeed;
      ai.arcT += dt;                // 追击期间弧段计时照走，脱战后不会立刻换向
    } else if (mob.fleeT > 0) {
      mob.fleeT = Math.max(0, mob.fleeT - dt);
      const wantA = Math.atan2(mob.y - mob.fleeAY, mob.x - mob.fleeAX);   // 背离攻击者
      curvTarget = clamp(U.angNorm(wantA - ai.heading) * 2.6,
        -(mob.fleeTurn || 1.1), (mob.fleeTurn || 1.1));
      speed = mob.chaseSpeed;
      ai.arcT += dt;
    } else {
      // ---- 游荡：长弧 + 很久才换弯 ----
      ai.arcT += dt;
      // 撞墙/禁行：只翻转目标曲率的符号，由下面的阻尼平滑过零（绝不瞬转）
      if (ai.blockedT > 0) {
        ai.blockedT = 0;
        ai.arcSign = -ai.arcSign;
        ai.arcHold = ai.arcT + rand(6, 12);
      }
      if (!ai.arcHold || ai.arcT >= ai.arcHold) {
        // 换弯间隔 8~16s：半径 900px 时一次只弯 20~40°，
        // 轨迹是长弧而不是左右摆动的 S 形。
        ai.arcHold = ai.arcT + rand(8, 16);
        ai.arcSign = -ai.arcSign;
      }
      curvTarget = ai.arcSign * (mob.arcRate || 0.10);
    }

    // ---- 2) 避墙：与墙体保持至少 1 个瓦片距离 ----
    // 探测降频到 5Hz（canStandAt 要查碰撞多边形，没必要每帧三次）。
    // 需要避让时把目标曲率拉到「半径 = 1 节直径」对应的角速度：
    // 方向取探测结果，大小取 max(当前, 最小转弯曲率) —— 始终是弧，不是折角。
    ai.probeT = (ai.probeT || 0) - dt;
    if (ai.probeT <= 0) {
      ai.probeDir = MobAI.defs.centipede._wallProbe(mob, ai);
      ai.probeT = 0.25;
    }
    if (ai.probeDir) {
      const minCurv = speed / (mob.turnRadius || 32);
      curvTarget = ai.probeDir * Math.max(Math.abs(curvTarget), minCurv);
    }

    // ---- 3) 曲率平滑：所有方向变化都发生在这里，而不是直接改 heading ----
    ai.curv = damp(ai.curv || 0, curvTarget, mob.turnK || 4, dt);
    ai.heading += ai.curv * dt;
    ai.dirX = Math.cos(ai.heading); ai.dirY = Math.sin(ai.heading);
    return { x: ai.dirX * speed, y: ai.dirY * speed };
  },
  speedLimit(mob) { return mob._centSpeedCap; },
  facing(ai) { return Math.atan2(ai.dirY, ai.dirX); },
});


// ============================================================================
// ant_hell 新生物 AI（火蚁 / 白蚁）：复用已有实现，差异全部来自数据表（速度/仇恨/体型）。
//   · Baby / Overmind：通用游走（被动/中立，不主动追人）
//   · Worker / Soldier：与 soldier_ant 同一套（更远的游走段、追击/逃离/跟随）
//   · Queen Fire Ant：与 queen_ant 同一套（产卵请求由数据表 queen 配置驱动）
// ============================================================================
for (const slug of ['fire_ant_baby', 'termite_baby', 'termite_overmind']) {
  MobAI.register(slug, {
    create() { const ai = MobAI.defs.wander.create(); ai.kind = slug; return ai; },
    step(ai, dt, mob, player) { return MobAI.defs.wander.step(ai, dt, mob, player); },
    notifyMoved(ai, d, mob, dt) { MobAI.defs.wander.notifyMoved(ai, d, mob, dt); },
    facing(ai) { return Math.atan2(ai.dirY, ai.dirX); },
  });
}
for (const slug of ['fire_ant_worker', 'fire_ant_soldier', 'termite_worker', 'termite_soldier']) {
  MobAI.register(slug, {
    init(mob) { MobAI.defs.soldier_ant.init(mob); },
    create() { const ai = MobAI.defs.wander.create(); ai.kind = slug; return ai; },
    step(ai, dt, mob, player) { return MobAI.defs.soldier_ant.step(ai, dt, mob, player); },
    notifyMoved(ai, d, mob, dt) { MobAI.defs.wander.notifyMoved(ai, d, mob, dt); },
    facing(ai) { return Math.atan2(ai.dirY, ai.dirX); },
  });
}
MobAI.register('fire_ant_queen', {
  init(mob) { MobAI.defs.soldier_ant.init(mob); },
  create() { const ai = MobAI.defs.wander.create(); ai.kind = 'fire_ant_queen'; return ai; },
  step(ai, dt, mob, player) { return MobAI.defs.queen_ant.step(ai, dt, mob, player); },
  notifyMoved(ai, d, mob, dt) { MobAI.defs.wander.notifyMoved(ai, d, mob, dt); },
  facing(ai) { return Math.atan2(ai.dirY, ai.dirX); },
});


// ============================================================================
// ocean 生物 AI（crab / jellyfish / shell / starfish / leech / hermit_crab / diver）
// 维基 + calibration：crab 绕圈后冲刺；jellyfish 保持距离；shell 静止+周期冲刺；
// starfish 低血逃跑；leech 极快直追；hermit_crab / ant_soldier_diver 复用兵蚁游走。
// ============================================================================
MobAI.register('crab', {
  init(mob) {
    mob.chaseSpeed = 1.05 * PLAYER_BASE_SPEED;
    mob.strafeSpeed = 0.85 * PLAYER_BASE_SPEED;     // 环绕时左右行走幅度调小（不再高速绕圈）
  },
  create() {
    const ai = MobAI.defs.wander.create();
    ai.kind = 'crab';
    ai.orbitDir = Math.random() < 0.5 ? 1 : -1;
    ai.orbitFlipT = rand(1.2, 2.2);
    ai.orbitT = rand(2.6, 4.6);
    ai.phase = 'orbit';                             // orbit -> backup -> pause(0.5s) -> dash
    ai.dashT = 0; ai.dashX = 0; ai.dashY = 0;
    ai.backT = 0; ai.pauseT = 0;
    return ai;
  },
  step(ai, dt, mob, player) {
    const tgt = mob.topThreat ? mob.topThreat() : null;
    if (!tgt || tgt.dead) {
      ai.phase = 'orbit'; ai.dashT = 0; ai.backT = 0; ai.pauseT = 0;
      const want = MobAI.defs.wander.step(ai, dt, mob, player);
      if (want && (want.x || want.y)) mob.facing = Math.atan2(want.y, want.x);
      return want;
    }
    const dx = tgt.x - mob.x, dy = tgt.y - mob.y;
    const d = Math.hypot(dx, dy) || 1;
    const ux = dx / d, uy = dy / d;
    const dashSp = 1.95 * PLAYER_BASE_SPEED;
    // 冲刺前：先后退一小段，停下 0.5s，再冲刺
    if (ai.phase === 'backup') {
      ai.backT -= dt;
      mob.facing = Math.atan2(dy, dx);
      const sp = 0.85 * PLAYER_BASE_SPEED;
      if (ai.backT <= 0) { ai.phase = 'pause'; ai.pauseT = 0.5; }
      return { x: -ux * sp, y: -uy * sp };
    }
    if (ai.phase === 'pause') {
      ai.pauseT -= dt;
      mob.facing = Math.atan2(dy, dx);
      if (ai.pauseT <= 0) {
        ai.phase = 'dash'; ai.dashT = 1.8; ai.dashX = ux; ai.dashY = uy;
      }
      return { x: 0, y: 0 };
    }
    if (ai.phase === 'dash') {
      ai.dashT -= dt;
      mob.facing = Math.atan2(ai.dashY, ai.dashX);
      if (ai.dashT <= 0) { ai.phase = 'orbit'; ai.orbitT = rand(2.6, 4.6); }
      return { x: ai.dashX * dashSp, y: ai.dashY * dashSp };
    }
    // 环绕：头部朝向玩家；左右小幅往返（定期换向，不一直绕圈），保持 ~260 距离
    ai.orbitT -= dt;
    ai.orbitFlipT -= dt;
    if (ai.orbitFlipT <= 0) { ai.orbitDir = -ai.orbitDir; ai.orbitFlipT = rand(1.2, 2.2); }
    mob.facing = Math.atan2(dy, dx);
    if (ai.orbitT <= 0) {
      ai.phase = 'backup'; ai.backT = 0.30;
      const sp = 0.85 * PLAYER_BASE_SPEED;
      return { x: -ux * sp, y: -uy * sp };
    }
    const tx = -uy * ai.orbitDir, ty = ux * ai.orbitDir;
    const d0 = 260;
    const radial = (d > d0 + 50) ? 1 : ((d < d0 - 50) ? -1 : 0);
    // 横向速度带一点来回起伏（左右行走幅度小）
    const strafe = mob.strafeSpeed * (0.7 + 0.3 * Math.sin((ai.orbitT || 0) * 2.4));
    return { x: ux * mob.chaseSpeed * radial + tx * strafe, y: uy * mob.chaseSpeed * radial + ty * strafe };
  },
  notifyMoved(ai, d, mob, dt) {},
  facing(ai, mob) { return mob.facing; },
});

MobAI.register('jellyfish', {
  // 移速：0.33×玩家 ×1.2 ≈ 0.4×玩家（游荡同比例，数据表 speedK=0.4）
  init(mob) { mob.chaseSpeed = 0.4 * PLAYER_BASE_SPEED; },
  create() { const ai = MobAI.defs.wander.create(); ai.kind = 'jellyfish'; return ai; },
  step(ai, dt, mob, player) {
    const tgt = mob.topThreat ? mob.topThreat() : null;
    if (!tgt || tgt.dead) return MobAI.defs.wander.step(ai, dt, mob, player);
    const dx = tgt.x - mob.x, dy = tgt.y - mob.y;
    const d = Math.hypot(dx, dy) || 1;
    const want = Math.max(220, mob.drawSize * 1.6);
    if (d > want + 12) return { x: dx / d * mob.chaseSpeed, y: dy / d * mob.chaseSpeed };
    if (d < want - 60) return { x: -dx / d * mob.chaseSpeed, y: -dy / d * mob.chaseSpeed };
    return { x: 0, y: 0 };
  },
  notifyMoved(ai, d, mob, dt) {},
  facing(ai, mob) { return mob.facing; },
});

MobAI.register('shell', {
  init(mob) { mob.wanderSpeed = 0; mob.speed = 0; },
  create() {
    const ai = MobAI.defs.wander.create();
    ai.kind = 'shell'; ai.dashT = 0; ai.idleT = 1.0; ai.dx = 0; ai.dy = 0;
    return ai;
  },
  step(ai, dt, mob, player) {
    const tgt = mob.topThreat ? mob.topThreat() : null;
    if (!tgt || tgt.dead) return { x: 0, y: 0 };
    const sp = 3.2 * PLAYER_BASE_SPEED;
    if (ai.dashT > 0) { ai.dashT -= dt; return { x: ai.dx * sp, y: ai.dy * sp }; }
    ai.idleT -= dt;
    if (ai.idleT <= 0) {
      const dx = tgt.x - mob.x, dy = tgt.y - mob.y;
      const d = Math.hypot(dx, dy) || 1;
      ai.dx = dx / d; ai.dy = dy / d; ai.dashT = 0.22; ai.idleT = 1.3;
      return { x: ai.dx * sp, y: ai.dy * sp };
    }
    return { x: 0, y: 0 };
  },
  notifyMoved(ai, d, mob, dt) {},
  facing(ai, mob) { return mob.facing; },
});

MobAI.register('starfish', {
  init(mob) { mob.chaseSpeed = 0.9 * PLAYER_BASE_SPEED; },
  create() { const ai = MobAI.defs.wander.create(); ai.kind = 'starfish'; return ai; },
  step(ai, dt, mob, player) {
    if (mob.defensive) {
      const tgt = (mob.topThreat && mob.topThreat()) || player;
      if (tgt && !tgt.dead) {
        const dx = mob.x - tgt.x, dy = mob.y - tgt.y;
        const d = Math.hypot(dx, dy) || 1;
        const sp = 0.85 * PLAYER_BASE_SPEED;
        return { x: dx / d * sp, y: dy / d * sp };
      }
      return { x: 0, y: 0 };
    }
    // 平时静止（自转由渲染层缓慢驱动）；看见目标才追（追击时渲染层 1s 一圈）
    const tgt = (mob.topThreat && mob.topThreat()) || null;
    if (tgt && !tgt.dead) {
      const dx = tgt.x - mob.x, dy = tgt.y - mob.y;
      const d = Math.hypot(dx, dy) || 1;
      return { x: dx / d * mob.chaseSpeed, y: dy / d * mob.chaseSpeed };
    }
    return { x: 0, y: 0 };
  },
  notifyMoved(ai, d, mob, dt) {},
  facing(ai, mob) { return mob.facing; },
});

MobAI.register('leech', {
  init(mob) { mob.chaseSpeed = 2.1 * PLAYER_BASE_SPEED; },
  create() { const ai = MobAI.defs.wander.create(); ai.kind = 'leech'; return ai; },
  step(ai, dt, mob, player) {
    // 附着态：贴住目标（保持 victimRadius + 0.6×headRadius 距离），不再冲撞
    if (mob.leechOn) {
      const tgt = (mob.topThreat && mob.topThreat()) || player;
      if (tgt && !tgt.dead) {
        const dx = tgt.x - mob.x, dy = tgt.y - mob.y;
        const d = Math.hypot(dx, dy) || 1;
        const want = (tgt.r || 20) + (mob.r || 10) * 0.6;
        if (d > want + 4) {
          const sp = mob.chaseSpeed * 0.5;
          return { x: dx / d * sp, y: dy / d * sp };
        }
      }
      return { x: 0, y: 0 };
    }
    return MobAI.defs.wander.step(ai, dt, mob, player);
  },
  notifyMoved(ai, d, mob, dt) { MobAI.defs.wander.notifyMoved(ai, d, mob, dt); },
  facing(ai) { return Math.atan2(ai.dirY, ai.dirX); },
});

for (const slug of ['hermit_crab', 'ant_soldier_diver']) {
  MobAI.register(slug, {
    init(mob) { MobAI.defs.soldier_ant.init(mob); },
    create() { const ai = MobAI.defs.wander.create(); ai.kind = slug; return ai; },
    step(ai, dt, mob, player) { return MobAI.defs.soldier_ant.step(ai, dt, mob, player); },
    notifyMoved(ai, d, mob, dt) { MobAI.defs.wander.notifyMoved(ai, d, mob, dt); },
    facing(ai) { return Math.atan2(ai.dirY, ai.dirX); },
  });
}

// ============================================================================
// Jungle 新生物 AI：Mantis（螳螂）/ Firefly（萤火虫）/ Wasp（黄蜂，驱动在 MobFX）
// ============================================================================
MobAI.register('mantis', {
  init(mob) {
    mob.chaseSpeed = 0.85 * PLAYER_BASE_SPEED;
    mob.wanderSpeed = (MOB_WANDER_MULT * PLAYER_BASE_SPEED
      * rand(MOB_WANDER_RANGE[0], MOB_WANDER_RANGE[1])) * MOB_WANDER_SCALE;
    mob.speed = mob.wanderSpeed;
  },
  create() {
    return {
      kind: 'mantis',
      burst: null,          // 进行中的三连发 { i, t, tx, ty, tvx, tvy }
      burstCd: rand(0.5, 1.4),
      strafeDir: Math.random() < 0.5 ? 1 : -1,
      strafeT: 0
    };
  },
  step(ai, dt, mob, player) {
    const U = MobAI._util;
    if (ai.burstCd > 0) ai.burstCd = Math.max(0, ai.burstCd - dt);
    const tgt = mob.topThreat();
    if (!tgt || !mob.canSee(tgt)) {
      ai.burst = null;
      return MobAI.defs.wander.step(ai, dt, mob, player);
    }
    const dx = tgt.x - mob.x, dy = tgt.y - mob.y;
    const d = Math.hypot(dx, dy) || 1;
    const wantF = Math.atan2(dy, dx);
    mob.facing = wrapAngle(lerpAngle(mob.facing || 0, wantF, clamp(dt * 12, 0, 1)));
    const scale = PLAYER_BASE_SPEED / 300;
    const standoff = 500 * scale + mob.r + (tgt.r || 0);
    const strafeSp = 50 * scale;

    // 三连发进行中：每 0.36s 射出一颗豌豆
    if (ai.burst) {
      ai.burst.t -= dt;
      if (ai.burst.t <= 0) {
        const b = ai.burst;
        const i = b.i;
        const rs = (mob.type.rarityStats && mob.type.rarityStats[mob.rarity]) || {};
        const peaSpeed = 1.1 * PLAYER_BASE_SPEED;   // 用户口径：螳螂导弹 = 1.1× 玩家移速
        const T = Math.hypot(b.tx - mob.x, b.ty - mob.y) / Math.max(1, peaSpeed);
        const moving = Math.hypot(b.tvx, b.tvy) > 20;
        let ax = b.tx, ay = b.ty;
        if (moving && i === 1) { ax += b.tvx * T; ay += b.tvy * T; }
        else if (moving && i === 2) { ax -= b.tvx * T; ay -= b.tvy * T; }
        const dir = Math.atan2(ay - mob.y, ax - mob.x);
        const mTypes = ((typeof combatTypeActive === 'function' && combatTypeActive(mob.rarity)) && rs.types) ? rs.types : {};
        const pr = {
          id: mob.netId + ':pea:' + (MobFX._projectileSeq++),
          parentId: mob.netId, kind: 'pea',
          x: mob.x + Math.cos(dir) * (mob.r || 16) * 0.7,
          y: mob.y + Math.sin(dir) * (mob.r || 16) * 0.7,
          facing: dir,
          vx: Math.cos(dir) * peaSpeed, vy: Math.sin(dir) * peaSpeed,
          hp: rs.mantisPeaHealth || 1, maxHp: rs.mantisPeaHealth || 1,
          dmg: rs.mantisPeaDamage || 0, armor: 0,
          dmgType: mTypes.mantisPeaDamage || 'soft',
          hpType: mTypes.mantisPeaHealth || 'soft',
          flight: true, dead: false, age: 0,
          radius: 8, drawSize: 16, life: 2.5,
          armorDebuff: rs.armorDebuff || 0,
          debuffTicks: Math.max(1, Math.round((rs.duration || 10) * TICK_HZ))
        };
        if (typeof EntityFX !== 'undefined' && EntityFX.spawn) EntityFX.spawn(pr, 'projectile');
        (mob.pendingProjectiles || (mob.pendingProjectiles = [])).push(pr);
        if (typeof applyKnockback === 'function') applyKnockback(mob, -Math.cos(dir), -Math.sin(dir), 26);
        b.i++;
        if (b.i >= 3) { ai.burst = null; ai.burstCd = 3.3333; }
        else b.t = 0.36;
      }
    } else if (ai.burstCd <= 0 && d <= standoff + 140) {
      ai.burst = { i: 0, t: 0, tx: tgt.x, ty: tgt.y, tvx: tgt.vx || 0, tvy: tgt.vy || 0 };
    }

    // 走位：超出站桩距离就靠近；否则横向环绕并微调距离
    if (d > standoff + 18) {
      const a = U.steer(mob, ai, Math.atan2(dy, dx), dt);
      return { x: Math.cos(a) * mob.chaseSpeed, y: Math.sin(a) * mob.chaseSpeed };
    }
    ai.strafeT = (ai.strafeT || 0) + dt;
    if (ai.strafeT > 2.5) { ai.strafeT = 0; ai.strafeDir = -(ai.strafeDir || 1); }
    const sd = ai.strafeDir || 1;
    const rad = clamp((d - standoff) / 120, -1, 1);
    return {
      x: (-dy / d) * sd * strafeSp + (dx / d) * rad * strafeSp,
      y: (dx / d) * sd * strafeSp + (dy / d) * rad * strafeSp
    };
  },
  notifyMoved(ai, d, mob, dt) { MobAI.defs.wander.notifyMoved(ai, d, mob, dt); },
  facing(ai, mob) { return mob.facing; }
});

MobAI.register('firefly', {
  init(mob) {
    mob.sPath = true;
    mob.sAmp = 0.7;
    mob.sHz = 0.85;
    mob.chaseSpeed = 1.2083 * PLAYER_BASE_SPEED;   // 362.5 / 300 × 玩家基准速度
    mob.wanderSpeed = 0.42 * PLAYER_BASE_SPEED;    // 被动时缓慢曲线游荡
    mob.speed = mob.wanderSpeed;
  },
  create() {
    const ai = MobAI.defs.wander.create();
    ai.kind = 'firefly';
    ai.sT = rand(0, 1);
    return ai;
  },
  step(ai, dt, mob, player) {
    const v = MobAI.defs.wander.step(ai, dt, mob, player);
    if (!v.x && !v.y) return v;
    ai.sT = (ai.sT || 0) + dt;
    const a = Math.sin(ai.sT * 0.85 * TAU) * 0.7;
    const c = Math.cos(a), s = Math.sin(a);
    return { x: v.x * c - v.y * s, y: v.x * s + v.y * c };
  },
  notifyMoved(ai, d, mob, dt) { MobAI.defs.wander.notifyMoved(ai, d, mob, dt); },
  facing(ai) { return Math.atan2(ai.dirY, ai.dirX); }
});

MobAI.register('wasp', {
  init(mob) {
    mob.chaseSpeed = 0.95 * PLAYER_BASE_SPEED;
    mob.wanderSpeed = (MOB_WANDER_MULT * PLAYER_BASE_SPEED
      * rand(MOB_WANDER_RANGE[0], MOB_WANDER_RANGE[1])) * MOB_WANDER_SCALE;
    mob.speed = mob.wanderSpeed;
  },
  create() {
    const ai = MobAI.defs.wander.create();
    ai.kind = 'wasp';
    return ai;
  },
  step(ai, dt, mob, player) {
    const sp = MobFX.stepMob(mob, dt, player);
    if (sp) return sp;
    return MobAI.defs.wander.step(ai, dt, mob, player);
  },
  notifyMoved(ai, d, mob, dt) { MobAI.defs.wander.notifyMoved(ai, d, mob, dt); },
  facing(ai, mob) { return mob.facing; }
});

// ============================================================================
// Sewers 生物 AI（fly / roach / moth / silverfish）
//   · fly：Garbage 产出的苍蝇，正弦 S 型追击；有巢时离巢 >1200 回巢并脱战；
//     无巢（Garbage 已毁）时无限追击。
//   · roach：中立；被激怒后直线追击，速度随剩余血量开方衰减（满血最快）。
//   · moth：被动，永不反击；第一次被玩家打伤后沿 S 型路线逃跑，
//     挑衅者死亡/离开视线后回到被动；被蜜或灯泡吸引时主动靠近。
//   · silverfish：敌对；默认抱着同稀有度 Garbage 慢速转向追击；Garbage 碎了
//     先逃跑一段时间，再找附近同稀有度 Garbage 捡起来；找不到就恢复普通追击。
// ============================================================================
const SEWERS_FLY_IDLE_K = 0.9;          // 苍蝇被动游荡 = 0.9×玩家基础速（calibration 300 / 333）
const SEWERS_FLY_CHASE_K = 1.6875;      // 苍蝇追击 = 1.6875×（calibration 562.5 / 333）
const SEWERS_FLY_RETURN_K = 1.65;       // 回巢速度（calibration 550 / 333）
const SEWERS_FLY_SINE_AMP = 1.0;        // 追击 S 型摆幅（rad）
const SEWERS_FLY_SINE_FREQ = 3.0;       // 追击 S 型角速度（rad/s；约 2.1s 一个周期）
const SEWERS_FLY_IDLE_AMP = 0.5;
const SEWERS_FLY_IDLE_FREQ = 2.0;
const SEWERS_FLY_LEASH = 1200;          // 离巢超过该距离就回巢
const SEWERS_FLY_HOME_STOP = 600;       // 回到离巢该距离内即解除回巢

MobAI.register('fly', {
  init(mob) {
    mob.chaseSpeed = SEWERS_FLY_CHASE_K * PLAYER_BASE_SPEED;
    mob.wanderSpeed = SEWERS_FLY_IDLE_K * PLAYER_BASE_SPEED;
    mob.speed = mob.wanderSpeed;
    mob.turnRate = 0;
  },
  create() {
    return {
      kind: 'fly',
      sT: rand(0, 2.2),
      dirA: rand(0, TAU),
      dirX: 0, dirY: 0,
      phaseT: rand(4, 8),
      returning: false,
      blockedT: 0
    };
  },
  step(ai, dt, mob) {
    const U = MobAI._util;
    ai.sT = (ai.sT || 0) + dt;
    // 巢（Garbage）：死了就没有巢，苍蝇无限追击
    const home = mob.home;
    if (home && home.dead) mob.home = null;
    if (mob.home) {
      const hdx = mob.home.x - mob.x, hdy = mob.home.y - mob.y;
      const hd = Math.hypot(hdx, hdy) || 1;
      if (!ai.returning && hd > SEWERS_FLY_LEASH) {
        ai.returning = true;
        if (mob.threat && mob.threat.length) mob.threat.length = 0;   // 回巢途中脱战
      }
      if (ai.returning) {
        if (hd <= SEWERS_FLY_HOME_STOP) {
          ai.returning = false;
          ai.phaseT = rand(4, 8);
        } else {
          const sp = SEWERS_FLY_RETURN_K * PLAYER_BASE_SPEED;
          ai.dirX = hdx / hd; ai.dirY = hdy / hd;
          return { x: ai.dirX * sp, y: ai.dirY * sp };
        }
      }
    } else {
      ai.returning = false;
    }
    const tgt = mob.topThreat ? mob.topThreat() : null;
    if (tgt && !tgt.dead) {
      // 追击：朝目标方向叠加正弦左右摆动（S 型路径）
      const dx = tgt.x - mob.x, dy = tgt.y - mob.y;
      const baseA = Math.atan2(dy, dx);
      const a = baseA + Math.sin(ai.sT * SEWERS_FLY_SINE_FREQ) * SEWERS_FLY_SINE_AMP;
      ai.dirX = Math.cos(a); ai.dirY = Math.sin(a);
      return { x: ai.dirX * mob.chaseSpeed, y: ai.dirY * mob.chaseSpeed };
    }
    // 被动：无停顿曲线游荡（每 4~8s 换一次基准方向，叠加较弱的 S 摆）
    ai.phaseT -= dt;
    if (ai.phaseT <= 0) {
      ai.phaseT = rand(4, 8);
      ai.dirA = wrapAngle(ai.dirA + rand(-Math.PI, Math.PI));
    }
    const a = ai.dirA + Math.sin(ai.sT * SEWERS_FLY_IDLE_FREQ) * SEWERS_FLY_IDLE_AMP;
    ai.dirX = Math.cos(a); ai.dirY = Math.sin(a);
    return { x: ai.dirX * mob.wanderSpeed, y: ai.dirY * mob.wanderSpeed };
  },
  notifyMoved(ai, d, mob, dt) {},
  facing(ai) { return Math.atan2(ai.dirY, ai.dirX); }
});

MobAI.register('roach', {
  init(mob) {
    mob.wanderSpeed = 0.36 * PLAYER_BASE_SPEED;
    mob.chaseSpeed = 2.25 * PLAYER_BASE_SPEED;
    mob.speed = mob.wanderSpeed;
  },
  create() {
    const ai = MobAI.defs.wander.create();
    ai.kind = 'roach';
    return ai;
  },
  step(ai, dt, mob, player) {
    // 速度与剩余血量开方成正比：满血 2.25×，空血 0.75×（250 + 500*sqrt(hp/maxHp) 的归一化）
    const ratio = (mob.maxHp > 0) ? clamp(mob.hp / mob.maxHp, 0, 1) : 1;
    mob.chaseSpeed = (0.75 + 1.5 * Math.sqrt(ratio)) * PLAYER_BASE_SPEED;
    return MobAI.defs.wander.step(ai, dt, mob, player);
  },
  notifyMoved(ai, d, mob, dt) { MobAI.defs.wander.notifyMoved(ai, d, mob, dt); },
  facing(ai) { return Math.atan2(ai.dirY, ai.dirX); }
});

MobAI.register('moth', {
  init(mob) {
    mob.chaseSpeed = 1.5 * PLAYER_BASE_SPEED;       // calibration 500 / 333
    mob.wanderSpeed = 0.36 * PLAYER_BASE_SPEED;     // calibration 120 / 333
    mob.speed = mob.wanderSpeed;
  },
  create() {
    const ai = MobAI.defs.wander.create();
    ai.kind = 'moth';
    ai.sT = rand(0, 2);
    return ai;
  },
  onHurt(mob, src) {
    if (!src || mob.dead) return;
    // 只有玩家（或玩家召唤物）打伤才会触发逃跑；被动生物本身不记仇
    if (!(src.sess || src.isSummon)) return;
    mob.mothFleeSrc = src;
  },
  step(ai, dt, mob, player) {
    const U = MobAI._util;
    ai.sT = (ai.sT || 0) + dt;
    // ---- 逃跑：背离挑衅者，沿 S 型（正弦）路线 ----
    const src = mob.mothFleeSrc;
    if (src) {
      if (src.dead || !mob.canSee(src)) {
        mob.mothFleeSrc = null;
      } else {
        const dx = mob.x - src.x, dy = mob.y - src.y;
        const baseA = Math.atan2(dy, dx);
        const a = baseA + Math.sin(ai.sT * 3.2) * 1.0;
        const wantA = U.steer(mob, ai, a, dt);
        ai.dirX = Math.cos(wantA); ai.dirY = Math.sin(wantA);
        return { x: ai.dirX * mob.chaseSpeed, y: ai.dirY * mob.chaseSpeed };
      }
    }
    // ---- 被蜜 / 灯泡挑衅时主动靠近 ----
    const tgt = mob.topThreat ? mob.topThreat() : null;
    if (tgt && !tgt.dead && mob.threat) {
      let provoked = false;
      for (let i = 0; i < mob.threat.length; i++) {
        const t = mob.threat[i];
        if (t && t.ent === tgt && (t.bulb || t.honey || tgt.honey)) { provoked = true; break; }
      }
      if (provoked) {
        const dx = tgt.x - mob.x, dy = tgt.y - mob.y;
        const baseA = Math.atan2(dy, dx);
        const a = baseA + Math.sin(ai.sT * 2.0) * 0.5;
        const wantA = U.steer(mob, ai, a, dt);
        ai.dirX = Math.cos(wantA); ai.dirY = Math.sin(wantA);
        return { x: ai.dirX * mob.chaseSpeed, y: ai.dirY * mob.chaseSpeed };
      }
    }
    // ---- 被动游荡：缓慢弧线 + 停顿（通用 wander），叠加轻微曲线 ----
    const v = U.wanderStep(ai, dt, mob);
    if (!v.x && !v.y) return v;
    const a = Math.sin(ai.sT * 2.0) * 0.5;
    const c = Math.cos(a), s = Math.sin(a);
    return { x: v.x * c - v.y * s, y: v.x * s + v.y * c };
  },
  notifyMoved(ai, d, mob, dt) { MobAI.defs.wander.notifyMoved(ai, d, mob, dt); },
  facing(ai) { return Math.atan2(ai.dirY, ai.dirX); }
});

MobAI.register('silverfish', {
  init(mob) {
    mob.wanderSpeed = 0.36 * PLAYER_BASE_SPEED;
    mob.chaseSpeed = 0.9 * PLAYER_BASE_SPEED;
    mob.speed = mob.wanderSpeed;
  },
  create() {
    const ai = MobAI.defs.wander.create();
    ai.kind = 'silverfish';
    return ai;
  },
  step(ai, dt, mob, player) {
    const U = MobAI._util;
    const carrying = !!(mob.heldGarbage && !mob.heldGarbage.dead);
    mob.turnRate = carrying ? 2 : 4;                // 抱着 Garbage 时转向很慢（carryTurnRate 2）
    const st = mob.sfState || 'normal';
    if (st === 'flee') {
      const src = mob.sfFleeSrc;
      if (src && !src.dead) {
        const dx = mob.x - src.x, dy = mob.y - src.y;
        const d = Math.hypot(dx, dy) || 1;
        mob.chaseSpeed = 0.9 * PLAYER_BASE_SPEED;
        ai.dirX = dx / d; ai.dirY = dy / d;
        return { x: ai.dirX * mob.chaseSpeed, y: ai.dirY * mob.chaseSpeed };
      }
      mob.sfState = 'normal';
    }
    if (mob.sfState === 'seek') {
      const g = mob.sfSeek;
      if (g && !g.dead && !g.carriedBy) {
        const dx = g.x - mob.x, dy = g.y - mob.y;
        const wantA = U.steer(mob, ai, Math.atan2(dy, dx), dt);
        mob.chaseSpeed = 0.9 * PLAYER_BASE_SPEED;
        if (mob.turnRate > 0) {
          if (ai.heading == null) ai.heading = wantA;
          ai.heading = U.turnToward(ai.heading, wantA, mob.turnRate * dt);
          ai.dirX = Math.cos(ai.heading); ai.dirY = Math.sin(ai.heading);
        } else { ai.dirX = Math.cos(wantA); ai.dirY = Math.sin(wantA); }
        return { x: ai.dirX * mob.chaseSpeed, y: ai.dirY * mob.chaseSpeed };
      }
      mob.sfState = 'normal';
    }
    // 抱 Garbage 时追击速度更慢（calibration 212 / 333）；空手恢复 0.9×
    mob.chaseSpeed = (carrying ? 0.636 : 0.9) * PLAYER_BASE_SPEED;
    const chase = U.chase(mob, ai, dt);
    if (chase) return chase;
    return U.wanderStep(ai, dt, mob);
  },
  notifyMoved(ai, d, mob, dt) { MobAI.defs.wander.notifyMoved(ai, d, mob, dt); },
  facing(ai) { return Math.atan2(ai.dirY, ai.dirX); }
});
