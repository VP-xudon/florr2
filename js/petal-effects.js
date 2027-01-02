// petal-effects.js — 花瓣特殊效果引擎（检测 / 效果 / 物理能力自由组合的自定义框架）
// 'use strict';
//
// 设计目标：把「花瓣的特殊行为」从 _syncPetals / 战斗结算里彻底剥离。
// 任何花瓣只要在这里注册同名效果（key === card.type.slug，如 'rose'），引擎就会接管它：
//   · 在轨阶段：reload 完成后每帧 detect；命中即激活 start/update（玫瑰回血）；
//   · 被动阶段：passive 定义每帧 tick（叶子持续回血）；
//   · 物理侧  ：脱轨/喷射（detach）、飞行存活（flight）、硬碰撞（onHit）、仇恨吸引（canAttract）
//     —— 行为层（Player / LocalServer）只问引擎，不再按 slug 或字段写分支。
//
// —— 注册格式 ——
//   PetalFX.register(key, {
//     traits?: {...}                  可选：覆盖数据表里的能力字段（见 trait()）
//     detect(ctx)          -> bool    每帧检测（未激活时调用）；返回 true 触发
//     start(ctx)                      触发时初始化（状态挂在 ctx.petal.fxState）
//                                     ——【不能叫 fx】：那是 EntityFX 的视觉缓存字段
//     update(ctx, dt)      -> bool    激活后每帧；返回 true = 效果结束（花瓣解管）
//     draw?(ctx2d, ctx)               可选：额外绘制（在花瓣本体之后调用）
//     detach(ctx)          -> plan    可选：脱轨计划，见下方 detach()
//     flight?(ctx)         -> obj     可选：滞留期飞行参数（默认读 traits.launch）
//     onHit(ctx, hit)      -> bool    可选：与生物接触时的【动能传递】结算（不返回 = 走默认软碰撞）。
//                                     硬规则：花瓣与生物【不做任何位置分离】——花瓣穿过生物，
//                                     只在重合的一瞬间传一次冲量，伤害由战斗循环按重合结算。
//     canAttract?(body, player, mob)  可选：该实体能否吸引这只生物（默认只判 traits.attractMobs + 稀有度 + 半径）
//   });
//
// —— 被动形态（passive）——
//   PetalFX.register(key, { passive: true, tick(ctx, dt) });
//   每帧都会调用 tick，但【不接管位置、不跳过战斗】。用于"持续回血/持续光环"这类
//   必须与轨道运动和战斗结算并存的能力（如 Leaf）。
//
// —— ctx API ——
//   ctx.player / ctx.petal(=ctx.body) / ctx.type / ctx.rarity / ctx.stats / ctx.dt
//   ctx.onOrbit()       花瓣是否已弹出至轨道（age ≥ ORBIT_T，出场 Q 弹完成）
//   ctx.popped()        同上但阈值更早（age ≥ ORBIT_T*0.34）
//   ctx.heal(n)         给主角回血（自动 clamp 到 maxHp，返回实际回血量）
//   ctx.consumePetal()  消耗花瓣：转退场幽灵（放大渐隐）+ 该槽重新结算装填
//   激活期间引擎直接把 b.x/b.y 交给特效驱动（跳过轨道弹簧），战斗结算跳过
//   该花瓣（b.fxNoCombat），图层抬高到主角之上。
//
// —— 能力字段（traits）——
//   数据声明仍在 data.js 的 PETAL_TRAITS（构建 type 上的字段）；
//   注册项里的 traits 是可选覆盖，用于「同一个 slug 的某个变体要额外能力」。
//   trait(type, key) 的取值顺序：注册项 traits > type 字段（数据表）> undefined。

const PetalFX = {
  defs: {},
  ORBIT_T: 0.2,          // 弹出至轨道的判定阈值（出生 Q 弹 0.1s + 余量）
  _suppress: false,      // true = 静音表现层输出（服务端权威副本推进时置位）

  // 文字输出钩子：由 game.js 注入（内部转 spawnText）。
  // 特效层不直接持有 Game 实例，只通过这个单一出口弹字，保持「特效只描述意图」的分层。
  textSink: null,

  register(key, def) {
    if (!key || !def) return null;
    this.defs[key] = def;
    return def;
  },

  // 按 card.type 查定义（slug 才是稳定英文名；key 是 'p'+id，永远对不上注册名）。
  // type.fxKey 由数据表驱动（assets/data/behaviors-petals.json 的 local.fx，data.js 解析期写入），
  // 没写就退回 slug —— 两处最终都指向同一个 PetalFX.register 注册键。
  defOf(type) {
    const k = type && (type.fxKey || type.slug || type.key);
    return (k && this.defs[k]) || null;
  },

  // ---- 能力查询：所有「这个花瓣能不能……」的判定都从这里走 ----
  trait(type, key) {
    if (!type) return undefined;
    const def = this.defOf(type);
    if (def && def.traits && (key in def.traits)) return def.traits[key];
    return type[key];
  },

  // ---- 给主角的【装备加成】（装上就生效，与是否装填好无关；同类可叠加）----
  // 返回 { rotSpeed: 最大转速加成(rad/s), reach: reach 模式额外伸出距离(px), sight: 视野放大比例 }。
  // 数值默认来自数据表（PETAL_RARITY_OVERRIDES -> rarityStats），注册项可用 bonus() 追加，
  // Player.recompute() 只做求和，绝不按 slug 判断。
  bonus(type, rarity) {
    const def = this.defOf(type);
    // 注册项优先（同一种花瓣可能有数据表之外的额外加成）；
    // 没有注册项时退回数据表 —— 两处都以"该稀有度的实际数值"为准，绝不相加，避免翻倍。
    if (def && def.bonus) {
      const o = def.bonus(type, rarity) || {};
      return {
        rotSpeed: o.rotSpeed || 0, reach: o.reach || 0, sight: o.sight || 0,
        healBonus: o.healBonus || 0,   // 回血增幅（Basil）：同一个求和入口，Player.recompute 只做加法
        // Soil：装备即生效的额外半径 / 花朵生命上限 / 移速倍率（1 = 不变）
        extraRadius: o.extraRadius || 0,
        flowerHp: o.flowerHp || 0,
        speedMul: (o.speedMul != null) ? o.speedMul : 1,
        pullRange: o.pullRange || 0,  // 花瓣吸引范围（px）：加法叠加
        flowerHealthPerc: o.flowerHealthPerc || 0   // Relic：花朵生命上限百分比加成
      };
    }
    const st = (typeof petalStatsFor === 'function') ? petalStatsFor(type, rarity) : null;
    const soil = (type && type.soil) || null;
    return {
      rotSpeed: (st && st.rotSpeed) || 0,
      reach: (st && st.attackRange) || 0,
      sight: (st && st.sight) || 0,
      healBonus: (st && st.healBonus) || 0,
      // Soil（泥土）：额外半径与移速倍率来自能力声明，生命上限来自该稀有度数值表
      extraRadius: (st && st.extraRadius) || (soil && soil.radius) || 0,
      flowerHp: (st && st.flowerHp) || 0,
      speedMul: (soil && soil.speedMul != null) ? soil.speedMul : 1,
      pullRange: (st && st.pullRange) || 0,
      flowerHealthPerc: (st && st.flowerHealthPerc) || 0
    };
  },

  damageOf(body, mob, player, baseDamage) {
    const def = this.defOf(body && body.card && body.card.type);
    return def && def.damage ? def.damage(this._ctx(body, player, 0), mob, baseDamage) : baseDamage;
  },

  // ---- 装备型饰品（accessory）的绘制（可选）----
  // 返回 true  = 注册项自己画完了（高度自定义，比如 Third Eye 的白色眼珠）；
  // 返回 false = 用玩家层的默认实现（把素材原样画在头顶上方）。
  // 这样普通饰品不需要写任何绘制代码，特殊饰品才需要接管。
  // geom = { x, y }：绘制圆心。世界里是玩家坐标，左上角头像传自己的画布中心 ——
  // 注册项必须用它，不能直接读 player.x/player.y（否则头像上的挂件会画到画面外）。
  drawAccessory(ctx2d, acc, player, R, geom) {
    const def = acc && acc.card && this.defOf(acc.card.type);
    if (!def || !def.drawAccessory) return false;
    return !!def.drawAccessory(ctx2d, acc, player, R, geom);
  },

  // ---- 素材渲染接管（可选）----
  // 有些花瓣的贴图里【画死了】本该由代码驱动的部件（Third Eye 的白色眼珠就是）。
  // 只画贴图就会出现"两个眼珠"，只画代码又会丢掉贴图里的其它细节。
  // 于是给注册项两条通用钩子，让渲染器保持无特判：
  //   artVariant(svgId, svgText) -> string | null
  //       改写素材文本。渲染管线（卡面 / 世界实体 / 幽灵）统一使用改写后的素材，
  //       所以"去掉死部件"只需要在这里做一次。
  //   artOverlay(ctx, look, box) -> bool
  //       在素材之上按【运行状态】补画可动部件。look = 朝向角（世界），null = 静态（卡面）。
  //       box = { x, y, w, h, ux, uy, uw, uh }：素材被画到的矩形 + 它覆盖的素材窗口
  //       （窗口用素材自身坐标系）。有了它，注册项能把"素材里的某个位置/尺寸"精确换到像素，
  //       于是卡面（窗口 68×79）与世界（窗口 33×41）能画出同一个观感 —— 只按 w/h 取比例做不到。
  // 两条钩子都按 svgId 反查花瓣类型，因此 cards.js / sim 层都不需要认识任何 slug。
  _svgDef(svgId) {
    const t = (typeof getPetal === 'function') ? getPetal(svgId) : null;
    return t ? this.defOf(t) : null;
  },
  artVariant(svgId, txt) {
    const def = this._svgDef(svgId);
    if (!def || !def.artVariant || typeof txt !== 'string') return null;
    return def.artVariant(svgId, txt) || null;
  },
  artOverlay(ctx, svgId, look, box, card) {
    const def = this._svgDef(svgId);
    if (!def || !def.artOverlay) return false;
    return !!def.artOverlay(ctx, svgId, look, box, card);
  },
  // 卡面是否【持续】重画（不依赖朝向变化）：月石的斑点/描边时刻在变。
  overlayAnimated(svgId) {
    const def = this._svgDef(svgId);
    return !!(def && def.overlayAnimated);
  },
  // 这张素材有没有"可动部件"。卡面据此决定要不要进入动态重绘队列
  // （没有可动部件的卡必须保持"画一次就不动"，否则就是纯浪费）。
  hasOverlay(svgId) {
    const def = this._svgDef(svgId);
    return !!(def && def.artOverlay);
  },
  // 卡面的【底层素材要不要跳过】：注册项整张接管绘制时声明 skipSprite（幸运草就是 ——
  // 稀有度可能需要 4~6 片叶子，底图那固定三片会露出来）。
  // 世界实体那一侧由 drawBody 负责，两边用的是同一套叶子绘制。
  skipsSprite(svgId) {
    const def = this._svgDef(svgId);
    return !!(def && def.skipSprite);
  },
  // 静态界面（卡面 / 悬浮框）复现实装观感时，统一从这里取【本地客户端】的当前朝向。
  // 状态以本地显示为准（不做任何网络同步）；拿不到（未开局/已死亡）返回 null -> 画正中。
  lookAngle() {
    const g = (typeof window !== 'undefined') ? window.__game : null;
    const p = g && g.player;
    if (!p || p.dead) return null;
    return (typeof p.facing === 'number') ? p.facing : null;
  },

  // ---- 在轨花瓣的【目标点微调】（默认没有）----
  // 返回 true 表示把偏移写进了 out.{x,y}（相对应到位置的像素偏移）。
  // 由 Player._syncPetals 在算出轨道目标后调用 —— 花瓣仍然走同一套弹簧，只是目标点在飘。
  orbitOffset(body, player, dt, out) {
    const type = body && body.card && body.card.type;
    const def = this.defOf(type);
    if (!def || !def.orbitOffset) return false;
    return !!def.orbitOffset(this._ctx(body, player, dt), out);
  },

  // ---- 每帧推进（在轨花瓣）----
  tick(body, player, dt) {
    if (!body || body.dead || body.fxDone) return;
    const type = body.card && body.card.type;
    const def = this.defOf(type);
    if (!def) return;

    // 被动效果：每帧都跑，但不接管位置、不置 fxNoCombat（照常参与战斗）。
    if (def.passive) {
      if (def.tick) def.tick(this._ctx(body, player, dt), dt);
      return;
    }

    // 主动效果：detect -> start/update，命中后由特效驱动位置、战斗跳过。
    if (!body.fxActive) {
      if (!def.detect) return;
      const c = this._ctx(body, player, dt);
      if (!def.detect(c)) return;
      body.fxState = {};
      body.fxActive = true;
      body.fxNoCombat = true;
      if (def.start) def.start(c);
      return;
    }
    if (!def.update) { body.fxActive = false; return; }
    const done = def.update(this._ctx(body, player, dt), dt);
    if (done) { body.fxActive = false; body.fxNoCombat = false; body.fxDone = true; }
  },

  // ---------------- 物理 / 行为钩子（给 Player 与 LocalServer 调用） ----------------

  // 【统一实体接口】花瓣实体能否被其它实体攻击 / 参与伤害结算。
  // noHealth = 没有血量 = 不参与任何实体结算（Basil / Glass / Shovel / 饰品）。
  // 生物的体伤、Hornet 尾针、Pollen 弹等【所有外部伤害入口】只问这一个函数 ——
  // 各调用点不许再自己拼 noDamage/noPush/noHealth 的组合，否则必定漏一处。
  canBeHit(body) {
    const t = body && body.card && body.card.type;
    return !!(t && !t.noHealth);
  },

  // 这张卡是否具备「脱离轨道」能力（数据字段 detachAfter > 0）
  canDetach(body) {
    const type = body && body.card && body.card.type;
    return (this.trait(type, 'detachAfter') || 0) > 0;
  },

  // 素材尖端角（有方向的花瓣，如 Missile）：绘制与飞行朝向的【唯一来源】。
  // 返回 null = 未声明（不锁定朝向，按自转画）。
  artTip(type) {
    const def = this.defOf(type);
    if (!def || def.artTip == null) return null;
    // 可为常量（Missile）或函数（Dandelion：要等素材实测出绒球方位）
    return (typeof def.artTip === 'function') ? def.artTip(type) : def.artTip;
  },
  // 实体版尖端角：分体子弹（Broccoli 的 112_p1..p3 各自烘焙了不同朝向）用 shotTips[sub-1]，
  // 其余走 artTip(type)。飞行朝向与退出朝向统一走这里，避免子弹被整体 artTip 覆盖。
  artTipOf(body) {
    const type = body && body.card && body.card.type;
    const def = this.defOf(type);
    if (def && def.shotTips && body && (body.isShot || (body.stationary && (body.sub || 0) >= 1))) {
      const i = Math.max(0, Math.min(def.shotTips.length - 1, (body.sub || 1) - 1));
      return def.shotTips[i];
    }
    return this.artTip(type);
  },

  // 脱轨计划：返回 null = 不脱轨，否则 { vx, vy, holdReload }。
  // 默认实现按能力字段生成：有 launch 的喷射出去（Peas），否则保留一点惯性滑行（Pollen / Honey）。
  // 具体物种可以覆盖：detach(ctx) 返回自己的初速/参数。
  detach(body, player, mobs, orbitAngle) {
    const type = body && body.card && body.card.type;
    if (!type) return null;
    const def = this.defOf(type);
    if (def && def.detach) {
      const ctx = this._ctx(body, player, 0);
      ctx.mobs = mobs || [];
      ctx.orbitAngle = (orbitAngle == null) ? null : orbitAngle;
      return def.detach(ctx) || null;
    }
    const launch = this.trait(type, 'launch');
    if (launch) {
      // 喷射型：朝 N 个方向直直飞出去，速度 = speedK × 主角默认最高移速。
      // 基准必须是 PLAYER_BASE_SPEED（不含 SPEED_SCALE 与 /speed 倍率），
      // 否则豌豆一出膛就飞出屏幕（表现为"炸开一瞬间就没了"）。
      const dirs = launch.count || 4;
      // 方向：默认按 sub 均分一圈 + 自身朝向（Peas 的四向飞溅）；
      // launchRadial = 沿【脱轨瞬间的轨道角】径向飞出（Missile：只有一个实体且尖端朝外，
      // 均分公式对 count=1 只会得到 selfRot，与它的朝向差一个素材尖端角）。
      let dir;
      if (this.trait(type, 'launchRadial') && orbitAngle != null) {
        dir = orbitAngle;
      } else {
        // 【向外 = 沿"阵型中心 → 这一片"的延长线】，不是死板的上下左右。
        // 阵型子体自带簇内布局偏移 body.formOff；它在世界里的方向 = 整簇旋转角 R
        //（R = 轨道角 + π/2 + 簇自转，与 _syncPetals 摆放位置用的是同一个式子）
        // 加上 formOff 自身在簇内的方位角。于是每片沿"中点 → 自己"这条线飞出去。
        // 不能用"当前坐标 − 主角"来算：豌豆脱轨极快（detachAfter 0.05s），
        // 那一刻四片还挤在生成点上，算出来会是同一个方向（表现就是四瓣朝一处飞）。
        const fo = body.formOff;
        if (fo && (fo.x || fo.y)) {
          dir = ((orbitAngle == null ? 0 : orbitAngle) + Math.PI / 2 + (body.formSpin || 0))
            + Math.atan2(fo.y, fo.x);
        } else {
          // 没有布局偏移的（理论上只有单体花瓣）：退回"位置方位角 -> 均分"两级兜底
          const cx0 = player ? player.x : body.x;
          const cy0 = player ? player.y : body.y;
          const dx0 = body.x - cx0, dy0 = body.y - cy0;
          dir = (dx0 * dx0 + dy0 * dy0 > 1e-6)
            ? Math.atan2(dy0, dx0)
            : ((body.sub || 0) * (TAU / dirs) + (body.selfRot || 0));
        }
      }
      // ---- 发射前自动瞄准（官方 Wiki 的"特点"）----
      // 只要当前朝向和目标"差不多一致"，就把方向校准到目标身上；
      // 发射出去之后不再追踪（追踪是机导的事）。门槛按稀有度声明（missile: mythic+）。
      dir = this._autoAimDir(body, type, dir, player, mobs);
      const sp = (launch.speedK || 1.3) * PLAYER_BASE_SPEED;
      // 注册项声明了素材尖端角（artTip）的花瓣：飞行期朝向锁定为飞行方向（不旋转）；
      // 没声明的（Peas 的圆球）继续按 selfRot 自转，观感不变。
      if (def && def.artTip != null) body.flightRot = dir - def.artTip;
      return { vx: Math.cos(dir) * sp, vy: Math.sin(dir) * sp, holdReload: false };
    }
    // 滞留型（Pollen / Honey）：几乎停在原地 —— 它是"放在地上的一摊"，不是"飞出去的东西"。
    // 以前沿用全局 PETAL_DETACH_KICK(0.55) 保留轨道惯性：花瓣在轨道上的切向速度本身就不小
    //（ω×r，正常转速下约 150px/s），乘 0.55 还有 80px/s，脱轨后会窜出一两个身位才停 ——
    // 高速移动（/speed）时更明显，看起来就是"花粉实体乱飞"。
    // 这里单独用 0.12：只在脱手瞬间留一点点余韵，位置基本就落在脱轨点。
    const KICK = (this.trait(type, 'detachKick') != null)
      ? this.trait(type, 'detachKick') : 0.12;
    return {
      vx: (body.vx || 0) * KICK,
      vy: (body.vy || 0) * KICK,
      holdReload: !!this.trait(type, 'holdReloadUntilDeath')
    };
  },

  // 发射前【自动瞄准】：只在发射那一刻校准，飞行期不追踪。
  // 触发条件 = 花瓣声明了 autoAim 稀有度门槛，且当前稀有度 ≥ 它；
  // 目标 = 以【这一片花瓣自己的中心】为圆心、距离 ≤ autoAimRange、
  //        与当前方向夹角 ≤ autoAimCone 的【最近】生物（含召唤物）。
  // 没有合适目标就原样返回（照旧沿轨道角飞出去）。
  _autoAimDir(body, type, dir, player, mobs) {
    const minR = this.trait(type, 'autoAim');
    if (!minR || !body || !body.card) return dir;
    const idx = (typeof RARITY_ORDER !== 'undefined') ? RARITY_ORDER.indexOf(body.card.rarity) : -1;
    if (idx < 0 || idx < RARITY_ORDER.indexOf(minR)) return dir;
    const list = mobs || [];
    if (!list.length) return dir;
    const cone = this.trait(type, 'autoAimCone') || 1.309;
    const range = this.trait(type, 'autoAimRange') || 500;
    let best = null, bestD2 = Infinity;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (!m || m.dead) continue;
      // 圆心 = 花瓣中点（不是主角中心）：导弹自己是在轨道上的，感应圈跟着它走
      const dx = m.x - body.x, dy = m.y - body.y;
      const d2 = dx * dx + dy * dy;
      if (d2 > range * range || d2 < 1) continue;
      // 方向差：向量夹角，跨 ±π 时先归一到 [-π, π]
      const ang = Math.atan2(dy, dx);
      let diff = ang - dir;
      while (diff > Math.PI) diff -= TAU;
      while (diff < -Math.PI) diff += TAU;
      if (Math.abs(diff) > cone) continue;
      if (d2 < bestD2) { bestD2 = d2; best = ang; }
    }
    return (best == null) ? dir : best;
  },

  // 喷射型实体的飞行参数（Peas 用）：匀速直飞 + 到时移除；返回 null = 普通惯性滑行
  flightOf(body) {
    const type = body && body.card && body.card.type;
    const def = this.defOf(type);
    // 注意传的是【实体】：注册项要按实体自身状态决定怎么飞
    // （Web 成网之后就不再飞了，全靠这里判断 body.isWeb）。
    if (def && def.flight) return def.flight(body) || null;
    return this.trait(type, 'launch') || null;
  },

  // 滞留实体的存活上限（秒）：Infinity = 由血量决定（Honey）
  ttlOf(body) {
    const type = body && body.card && body.card.type;
    // 场地型（Web）：落地后按能力声明里的 duration 计时（10s），与装填无关
    if (body && body.isWeb) {
      const web = this.trait(type, 'web');
      return (web && web.duration > 0) ? web.duration : PETAL_DETACH_TTL;
    }
    return this.trait(type, 'holdReloadUntilDeath') ? Infinity : PETAL_DETACH_TTL;
  },

  // 滞留实体的飞行寿命到期（Peas 飞完 / Web 落地）。返回 true = 注册项自己处理了，
  // 调用方不要再走"退场幽灵 + 移除"（Web 就是在这里变成一张网）。
  onExpire(body, player) {
    if (!body) return false;
    const type = body.card && body.card.type;
    const def = this.defOf(type);
    if (!def || !def.expire) return false;
    return !!def.expire(this._ctx(body, player, 0));
  },

  // 实体被打碎（血量为 0 / 被强制移除）时的通知：注册项可以留下点什么。
  // Web 用它实现"飞行途中被打碎也立刻成网"；轨道上被打碎则什么都不做。
  // 调用方【仍然】照常走通用移除（退场幽灵、装填结算），这里只做额外的事。
  onPop(body, player) {
    if (!body) return false;
    const type = body.card && body.card.type;
    const def = this.defOf(type);
    if (!def || !def.pop) return false;
    return !!def.pop(this._ctx(body, player, 0));
  },

  // 花瓣 vs 生物的【接触帧】（每 tick、每次接触调一次；伤害不在这里）。
  // contact = { dt, mob, hit:{nx,ny,depth}, approach, relN, jmass, jshare, wP, wM, shareP, shareM, kbBoost }
  // 这里只做两件事：
  //   ① 命中脉冲（kbT 冷却）：给生物传一次击退冲量（见下方 _contactHit，不再挂 slowed）；
  //   ② 注册项自己的 onHit（PetalFX 注册表优先）。
  // 【位置分离不在这里】：物理碰撞的唯一实现在 js/sim/physics.js 的 petalMobPush
  // （生物一侧 side='mob' 在 LocalServer 的接触结算里调、花瓣一侧 side='petal' 在
  // Player._separatePetalFromMobs 里调；除了 Glass 与不可破坏花瓣，所有花瓣都与
  // 生物有直接物理碰撞）；这里只负责传能。
  // 注册项的 onHit 仍拥有最高优先级。
  onHit(body, player, contact) {
    const type = body && body.card && body.card.type;
    const def = this.defOf(type);
    const c = this._ctx(body, player, (contact && contact.dt) || 0);
    if (def && def.onHit) return !!def.onHit(c, contact);
    return this._contactHit(c, contact);
  },

  // 花瓣【受击后】通知：Bone 这类"每次受击损失护甲"的机制在这里统一处理。
  // 所有对花瓣扣血的结算点（生物/投射物/尾针）在算完伤害后调用。
  onPetalHurt(body) {
    if (!body || !body.card || !body.card.type) return;
    const frac = this.trait(body.card.type, 'armorLossFrac') || 0;
    if (frac > 0 && body.armor > 0) body.armor *= Math.max(0, 1 - frac);
  },

  _contactHit(ctx, c) {
    if (!c) return false;
    const b = ctx.petal, m = c.mob;
    // ① 一次接触只结算一次命中脉冲（kbT 冷却）。
    // 【击退】打中一下传一次冲量（位移），**不给生物挂减速**（用户 2026-12 口径：
    // 「不该有打到后减速；低等级打同级有一点点击退，等级越高越不明显，低打高还要大减益」）。
    //   total = PETAL_KB_BASE × 生物稀有度份额 × 撞击质量 × PETAL_KB_IMPACT
    //           × 质量悬殊(kbBoost) × 等级衰减(lvlK) ×（Heavy 额外倍率 HEAVY_KB_K）
    //   · 稀有度份额 KNOCKBACK_SHARE[生物稀有度][1]：common 0.85 → eternal 0.08；
    //   · kbBoost 由 LocalServer 按 sqrt(wP/wM) 钳在 [KB_DISPARITY_MIN, KB_DISPARITY_MAX]；
    //   · lvlK = 1/(1 + (生物等级-1)×KB_LEVEL_FALLOFF)。
    // 方向 = 【碰撞箱接触点的法线方向】（用户 2026-12 口径：「方向应该是碰撞箱接触点切线的
    // 垂线方向」）—— 也就是 contact.hit 的 (nx, ny) 取反：c.hit 的法线是「生物表面 → 花瓣」，
    // 取反即「花瓣 → 生物表面」，生物被沿着接触面法线推出去（径向弹开，不会沿切线打滑）。
    if (!(b.kbT > 0)) {
      if (typeof applyKnockback === 'function') {
        const ux = -(c.hit.nx || 0), uy = -(c.hit.ny || 0);
        const share = (typeof KNOCKBACK_SHARE !== 'undefined')
          ? (KNOCKBACK_SHARE[m.rarity] || KNOCKBACK_SHARE.common)[1] : 1;
        const lvlK = 1 / (1 + Math.max(0, ((m && m.level) || 1) - 1) * KB_LEVEL_FALLOFF);
        const heavyK = this.trait(ctx.type, 'knockback') ? HEAVY_KB_K : 1;
        applyKnockback(m, ux, uy, PETAL_KB_BASE * share * (c.jmass || 1)
          * PETAL_KB_IMPACT * (c.kbBoost || 1) * lvlK * heavyK);
      }
      b.kbT = PETAL_KB_CD;
    }
    // ② 【没有切向揉搓】：远端 bebccca 恢复的那段「沿表面摩擦把生物带走」已删。
    //    击退只有一条路：接触点法线的冲量（上面 ①），方向 = 切线的垂线；
    //    再叠一份切向速度会让生物沿表面打滑，方向就"不是打击方向"了。
    return true;
  },

  // 该实体能否把这只生物的仇恨拉过来。
  // 默认规则：① traits.attractMobs ② 稀有度不超过该卡的 Max Mob Rarity ③ 在 HONEY_PULL_R 内。
  canAttract(body, player, mob) {
    const card = body && body.card;
    const type = card && card.type;
    if (!type || !this.trait(type, 'attractMobs')) return false;
    const maxR = this.maxMobRarity(type, card.rarity);
    // 该稀有度【没登记上限】（如 common 蜜）-> 什么都吸引不了，而不是"什么都不限"。
    if (!maxR) return false;
    if (RARITY_ORDER.indexOf(mob.rarity) > RARITY_ORDER.indexOf(maxR)) return false;
    const def = this.defOf(type);
    if (def && def.canAttract) return !!def.canAttract(body, player, mob);
    return dist2(body.x, body.y, mob.x, mob.y) <= HONEY_PULL_R * HONEY_PULL_R;
  },

  // 某花瓣在某稀有度下的「Max Mob Rarity」：返回稀有度名或 null
  maxMobRarity(type, rarity) {
    const t = this.trait(type, 'maxMobRarity');
    if (t) return t[rarity] || null;
    return (typeof petalMaxMobRarity === 'function') ? petalMaxMobRarity(type, rarity) : null;
  },

  // 自走实体（Moon Rock）：由注册项自己推进位置 / 转向。
  // 只在【服务端权威副本】调用（见 Player._syncPetals 的 stationary 分支）；
  // 客户端副本一律用快照插值，否则两端各跑一套随机方向会持续抖动。
  tickSelfMove(body, player, dt) {
    if (!body) return false;
    const def = this.defOf(body.card && body.card.type);
    if (!def || !def.selfMove) return false;
    return !!def.selfMove(this._ctx(body, player, dt), dt);
  },

  // 世界实体的【程序化绘制】接管（可选）：返回 true 表示画完了，
  // 调用方不再画素材贴图（受伤红闪仍按碰撞圆走 EntityFX.drawHurtShape）。
  drawBody(ctx2d, body, size, rot) {
    const def = body && this.defOf(body.card && body.card.type);
    if (!def || !def.drawBody) return false;
    return !!def.drawBody(ctx2d, body, size, rot);
  },

  _ctx(body, player, dt) {
    const card = body && body.card;
    const type = card && card.type;
    return {
      player,
      petal: body,
      body,
      type,
      rarity: card && card.rarity,
      stats: petalStatsFor(type, card && card.rarity),
      dt,
      onOrbit: () => body.age >= this.ORBIT_T,
      // 弹出"一点点"（约 1/3 弹道）：用于"加载即结算"类特效——不等飞满整圈固定位，
      // 花瓣往外弹一点就被拉回主角中心（观感更优美）。
      popped: () => body.age >= this.ORBIT_T * 0.34,
      // 回血：返回【实际回血量】（血量有缺口不足时小于 n；满血返回 0）。
      // 【Healing Bonus（Basil）在这里最后结算】：所有回血来源（Leaf 持续 / Rose 一次性 /
      // 以后的任何新来源）都只能走这一个出口，于是"多个回血先加起来、再统一放大"天然成立。
      heal: (n) => {
        // 统一走 Player._healBy（增疗/减疗/过量治疗转护盾的唯一出口）
        if (typeof player._healBy === 'function') return player._healBy(n);
        const down = (typeof StatusFX !== 'undefined' && StatusFX.healMul) ? StatusFX.healMul(player) : 1;
        const k = (1 + (player.healBonus || 0)) * down;
        const before = player.hp;
        player.hp = Math.min(player.maxHp, player.hp + (n || 0) * k);
        return player.hp - before;
      },
      // 【预留接口：给友方回血】目前游戏里还没有友方治疗花瓣；以后新增（如群体治疗的 Rose/Leaf）
      // 必须走这个入口：用【施疗者 player】的 healBonus（Medic 天赋与 Basil 相加后的总加成）
      // 和【目标自己的减疗状态】统一结算 —— 这样 Medic 的 "Affects allies healed by your petals" 天然成立。
      // 返回实际回血量（目标满血/死亡返回 0）。
      healAlly: (target, n) => {
        if (!target || target === player || !(n > 0)) return 0;
        if (target.dead || typeof target.hp !== 'number' || typeof target.maxHp !== 'number') return 0;
        const down = (typeof StatusFX !== 'undefined' && StatusFX.healMul) ? StatusFX.healMul(target) : 1;
        const k = (1 + (player.healBonus || 0)) * down;
        const before = target.hp;
        const raw = n * k;
        target.hp = Math.min(target.maxHp, before + raw);
        const over = raw - (target.hp - before);
        if (over > 0 && typeof target._convertOverheal === 'function') target._convertOverheal(over);
        return target.hp - before;
      },
      // 弹飘字：走 textSink（game.spawnText），样式与攻击反馈完全一致（DamageText）。
      // _suppress 为 true 时静音 —— 服务端权威副本也会跑特效逻辑（为了结算治疗量），
      // 但表现层只能由客户端出，否则同一帧会弹两次。
      floatText: (text, color, x, y) => {
        if (PetalFX._suppress) return;
        if (PetalFX.textSink) PetalFX.textSink(x, y, text, color);
      },
      consumePetal: () => this._consume(body, player),
    };
  },

  // 消耗：与 _destroyPetal/_syncPetals 同语义 —— 只打 dead 标记，由 _syncPetals
  // 的差分转成退场幽灵（原地放大渐隐），装填立即重新结算。
  _consume(body, player) {
    body.dead = true;
    const c = body.card;
    // 装填时长只有一份来源（含按稀有度，Shovel）
    const dur = (typeof player.reloadTimeOf === 'function') ? player.reloadTimeOf(c) : petalReloadOf(c);
    player.reload[body.slotIndex] = { card: c, age: 0, dur };
  },
};

// ============================================================================
// 基础花瓣（无特效）—— 显式登记，表示「这些花瓣也由引擎统一分派」，
// 走默认的软碰撞 + 轨道运动；以后要给它们加能力，直接在这里补钩子即可。
// ============================================================================
PetalFX.register('basic', {});
PetalFX.register('light', {});
PetalFX.register('stinger', {});

// —— 内置特效 1：玫瑰（Rose）——
// 检测：reload 完成、已弹出至轨道，且主角血量不满（每帧检测，
//       因此"加载好之后的任何时候"血量不满都会立刻触发，而非只在出生瞬间）。
// 效果：1.5s smoothstep 从触发点飞向主角，结束时回 heal 血并消耗自己
//       （对应卡面冷却文本 "3.5s + 1.5s" 的后半段）。
PetalFX.register('rose', {
  detect(ctx) {
    // 【生成后先绕 0.75s 再贴上去】：花瓣长出来的那一刻就扑脸回血的话，
    // 玩家根本看不到它在轨道上转，观感像"凭空消失"。
    // 所以要求实体年龄 ≥ ROSE_ATTACH_DELAY_TICKS 才允许触发（时长是整数 tick）。
    const b = ctx.petal;
    const waited = (b.age || 0) >= ROSE_ATTACH_DELAY_TICKS * TICK_DT;
    // 满血但有 Amulet（过量治疗转护盾）时也要继续触发：回血溢出部分转成护盾
    const p = ctx.player;
    const canOverheal = (typeof p.overhealRate === 'function') && p.overhealRate() > 0;
    return waited && ctx.popped() && (ctx.stats.heal || 0) > 0 && (p.hp < p.maxHp || canOverheal);
  },
  start(ctx) {
    // 物理施力式起飞：初速 0，update 里持续朝主角加速，飞行途中自然跟随主角本体移动
    ctx.petal.fxState = { t: 0, vx: 0, vy: 0 };
  },
  update(ctx, dt) {
    const s = ctx.petal.fxState;
    s.t += dt;
    const p = ctx.player;
    const px = ctx.petal.x, py = ctx.petal.y;
    const dx = p.x - px, dy = p.y - py;
    const dist = Math.hypot(dx, dy) || 1e-6;
    const PULL = 1600;                       // 朝主角的吸引力（加速度，px/s^2）
    s.vx += (dx / dist) * PULL * dt;
    s.vy += (dy / dist) * PULL * dt;
    const damp = Math.exp(-2.6 * dt);        // 阻尼：避免无限加速，靠近时自然减速
    s.vx *= damp; s.vy *= damp;
    ctx.petal.x += s.vx * dt;
    ctx.petal.y += s.vy * dt;
    // 撞到主角（或超时兜底）即结算回血：飞行途中持续跟随主角本体，不锁死在触发点
    if (dist <= (p.r || 0) + 4 || s.t >= 1.5) {
      const got = ctx.heal(ctx.stats.heal);
      if (got > 0) {
        // 数值是【实际回血量】，颜色用 Heal 专用粉，位置在主角上方 —— 与攻击飘字同款式
        ctx.floatText(String(Math.round(got)), HEAL_TEXT_COLOR,
          p.x, p.y - (p.r || 0) - 6);
      }
      ctx.consumePetal();
      return true;
    }
    return false;
  },
});

// —— 内置特效 2：叶（Leaf）——
// 持续回血：只要实体在轨且未死亡，就按 heal/s 连续回血（封顶 maxHp，不弹字）。
// 被动形态：不接管位置、不跳过战斗 —— 叶子照常参与碰撞与伤害结算。
// 这段规则原先是 net/server.js 战斗循环里按 slug 特判、且被 25Hz 节流成阶梯回血；
// 现在和其它花瓣能力一样，由效果引擎按类型驱动。
PetalFX.register('leaf', {
  passive: true,
  tick(ctx, dt) {
    const heal = (ctx.stats.heal || 0) * dt;
    if (heal > 0 && ctx.player.hp < ctx.player.maxHp) ctx.heal(heal);
  },
});

// —— 内置特效 3：花粉（Pollen）——
// 滞留型：reach / detect 模式下加载 0.5s 后脱轨，留在原地形成一小摊"花粉"。
// 脱轨参数来自能力字段（detachAfter），物理由引擎默认 detach 处理（惯性滑行）。
PetalFX.register('pollen', {});

// —— 内置特效 4：豌豆（Peas）——
// 喷射型：加载后 0.05s 朝 4 个方向直直射出去（launch 参数来自能力字段），
// 飞行期间照常参与碰撞与伤害结算，2s 后强制移除。
// 这里不需要覆写钩子：引擎默认 detach 已经能读 launch 生成初速，
// flightOf 也能读到同一份参数；显式登记只是把"这只花瓣由引擎接管"写明。
PetalFX.register('peas', {});

PetalFX.register('orange', {
  damage(ctx, mob, baseDamage) {
    const previous = mob.lastHitByPlayer ? (mob.lastHitByPlayer.get(ctx.player) || 0) : 0;
    return Math.min(baseDamage + previous * 0.5, ctx.stats.maxDamage || Infinity);
  },
  artVariant(svgId, txt) {
    if (String(svgId) !== '50') return null;
    const root = txt.match(/<g\b[^>]*transform="translate\(-6\.103 9\.445\)"[^>]*>/);
    if (!root) return txt;
    const paths = [...txt.matchAll(/<path\b[^>]*>/g)].map((match) => match[0]);
    if (paths.length !== 12) return txt;
    const single = root[0] + paths.slice(0, 4).join('') + '</g>';
    return txt.replace(/<g\b[^>]*>[\s\S]*?<\/g>/,
      '<g transform="translate(55 55) scale(0.8) translate(-55 -55)">' + single + '</g>');
  }
});

// 行为：
//   · 不在 reach 模式：正常公转，尖端朝外（orientOutward），轨道紧贴本体、不吃 reach；
//   · 进入 reach：加载完成即脱轨，沿【脱轨瞬间的轨道角】直线飞出，飞满 2s 消失（launch.life）。
// 发射链路与 Peas 完全共用引擎默认实现（launch 能力字段驱动初速、flightOf 读同一份参数）；
// 差别只有两处声明：数据表的 launchRadial（方向取轨道角）与这里的 artTip（尖端角）。
PetalFX.register('missile', { artTip: MISSILE_TIP_ANGLE });

// —— 内置特效 12：蒲公英（Dandelion）——
// 一卡多体、非固定阵型（与 Light 同型）：每个实体各占一个轨道位、各自结算。
// 素材不是旋转对称的（白色绒球 + 深色茎），所以必须锁定朝向：
//   orientOutward（数据表）-> 每个实体都把自己的【绒球】朝外；
//   朝向角由 artTip 提供，而 artTip 不写死数字，而是从素材实测得出：
//   cards.js 测量每张花瓣素材里【每条 path 的包围盒】，绒球（#cfcfcf）中心相对
//   整张图形中心的方位就是"头部朝向"。素材换成另一张同构图时也会自动跟上。
const DANDELION_SVG_ID = 15;
const DANDELION_HEAD_FILL = '#cfcfcf';   // 素材里白色绒球的填充色（#333 是深色茎）
let _dandelionTip = null;
function dandelionHeadAngle() {
  if (_dandelionTip != null) return _dandelionTip;
  if (typeof CardRenderer === 'undefined' || !CardRenderer.partCenter) return 0;
  const head = CardRenderer.partCenter(DANDELION_SVG_ID, DANDELION_HEAD_FILL);
  const all = CardRenderer.contentBox ? CardRenderer.contentBox(DANDELION_SVG_ID) : null;
  if (!head || !all) return 0;                    // 素材还没量完：这一帧先不转
  const cx = all[0] + all[2] / 2, cy = all[1] + all[3] / 2;
  const dx = head[0] - cx, dy = head[1] - cy;
  // 【朝向校正】素材里 #cfcfcf 的实测方位是"根部"那一侧（绒球在它的反方向）：
  // 原先统一 +π；实机看又向左偏了 45°，所以从 +π 里【减 45°】（= +3π/4）。
  // 注意：绘制角 = 轨道角 − tip（见 player.js / cards.js），tip 越小图越顺时针，
  // 向左偏就要减 tip —— 加 π/4 会把它转得更左。
  // 实体（orientOutward）与卡面多体排布共用这一个 tip，两边不会再各偏各的。
  // 同心（无方向）时同样走校正后的基准角，避免拿噪点当方向
  const TIP_CORR = Math.PI - Math.PI / 4;
  if (Math.hypot(dx, dy) < Math.max(0.5, all[2] * 0.02)) { _dandelionTip = TIP_CORR; return _dandelionTip; }
  _dandelionTip = Math.atan2(dy, dx) + TIP_CORR;
  return _dandelionTip;
}
PetalFX.register('dandelion', { artTip: dandelionHeadAngle });

// —— 内置特效 5：蜜（Honey）——
// ① 实体碰撞：这条【不写在这里】。所有花瓣都是实体（分离 + 双向伤害由战斗循环统一处理），
//    蜜的区别只有 `sticky: true` —— 会被生物吸到表面"揉搓"（见 data.js PETAL_TRAITS）。
// ② 仇恨吸引：把周围生物的仇恨拉到自己身上（不造成伤害，只负责挨打）。
//    吸引范围与稀有度上限仍由数据字段声明，判定逻辑集中在 canAttract()。
PetalFX.register('honey', {
  canAttract(body, player, mob) {
    return dist2(body.x, body.y, mob.x, mob.y) <= HONEY_PULL_R * HONEY_PULL_R;
  },
});

// —— 内置特效 6：加速（Faster）——
// 数值层面它是普通花瓣（伤害/血量见 PETAL_RARITY_OVERRIDES）；
// 特殊的地方只有两处，都交给引擎：
//   ① bonus.rotSpeed：装备即生效，叠加到主角的【最大转速】（recompute 求和，与装填无关）；
//   ② orbitOffset：在"应到位置"周围做极小范围的不规则飘动 —— 两条不同频率的正弦叠加，
//      相位每片花瓣随机，所以一群 Faster 不会同步摆动，看起来毛茸茸的很活泼。
//      幅度只有 2.6px：手感上完全不影响轨道，只影响观感。
PetalFX.register('faster', {
  bonus(type, rarity) {
    return { rotSpeed: (petalStatsFor(type, rarity).rotSpeed || 0) };
  },
  orbitOffset(ctx, out) {
    const b = ctx.petal;
    if (!b.wob) b.wob = { p1: rand(0, TAU), p2: rand(0, TAU) };
    const t = (b.age || 0) * 3.45;     // 频率 ×3.45（再快 1.5 倍：2.3 → 3.45）
    const A = 5.85;                    // 幅度 3.9 × 1.5（原始 2.6 的 2.25 倍）
    out.x = (Math.sin(t * 5.3 + b.wob.p1) * 0.7 + Math.sin(t * 11.7 + b.wob.p2) * 0.3) * A;
    out.y = (Math.cos(t * 4.7 + b.wob.p2) * 0.7 + Math.sin(t * 13.1 + b.wob.p1) * 0.3) * A;
    return true;
  }
});

// —— 内置特效 7：第三只眼（Third Eye）——
// 装备型（accessory）：不进入轨道、没有装填、不参与战斗。
//   · 表现：固定在人物额头，随朝向转动（渲染见 Player.drawAccessories）；
//   · 数值：bonus.reach = 数据表里的 attackRange，reach 模式下把花瓣再向外伸那么远。
// 眼珠几何 —— 全部【由眼眶实测包围盒推导】，不再有魔法坐标。
// 为什么不能用贴图比例：卡面窗口 68.26×79.38、世界窗口 32.86×32.86，同一个"贴图比例"
// 在两条管线里对应的实际眼眶大小完全不同（卡面上眼眶只占 35% 宽，世界里占 73%），
// 按贴图比例画眼珠会让卡面那颗大出一倍多（就是之前的"巨大白眼球"）。
// 眼眶 = 素材内容包围盒（CardRenderer.contentBox，离屏 getBBox 实测），
// 所以"眼珠的移动中心"就是眼眶的正中间，与素材、窗口、管线都无关。
const EYE_PUPIL = {
  r: 0.2226 * 2,      // 眼珠半径 = 眼眶宽 × 0.445（直径 = 2× 基准）—— 【正圆】，横竖同一半径
  ox: 0.274,          // 朝向偏移（× 眼眶宽）
  oy: 0.159,          // 朝向偏移（× 眼眶高）
  clip: 0.98          // 裁剪 = 眼眶椭圆 × 0.98：眼珠永远不溢出眼眶（视觉上"在眼皮下面"）
};
// —— 内置特效 8：触角（Antennae）——
// 装备型（accessory）：不进入轨道、没有装填、不参与战斗（与 Third Eye 同款形态）。
//   · 效果 = 视野扩大：bonus.sight（0.10 = 看得远 10%）。
//     相机缩放系数 = 1 / (1 + sight) —— 世界里能看到的范围变大，屏幕上看起来是"镜头拉远"。
//     缩放由 Game 的相机实现，并且是【平滑过渡】的（装备/卸下都不会瞬变）。
//   · 同种不可堆叠：视野是全局能力，重复装没有意义（只有最左边那格生效）。
PetalFX.register('antennae', {
  bonus(type, rarity) {
    return { sight: (petalStatsFor(type, rarity).sight || 0) };
  },
  drawAccessory(ctx2d, acc, player, R, geom) {
    const svg = acc.card.type.svg;
    const img = CardRenderer.artImage(svg) || CardRenderer.artCanvas(svg, 256);
    if (!img) return true;
    const size = R * ACC_ART_SIZE_K;
    // 圆心可被调用方指定（左上角头像），没给就用世界坐标
    const px = (geom && geom.x != null) ? geom.x : player.x;
    const py = (geom && geom.y != null) ? geom.y : player.y;
    const baseY = py - R * ACC_ART_LIFT_K + size * ACC_ART_DROP_K;
    const scaledSize = size * 3;
    drawPetalArt(ctx2d, img, scaledSize, px, baseY - size * 2, 0, 1, 1);
    return true;
  }
});

// 这里显式登记，让"饰品"这一形态和其它花瓣能力一样由引擎声明，而不是散落在渲染/逻辑里。
PetalFX.register('third_eye', {
  bonus(type, rarity) {
    return { reach: (petalStatsFor(type, rarity).attackRange || 0) };
  },
  // 素材里那张脸已经画死了一个浅色眼珠；代码再画一个就会看到【两个眼珠】。
  // 这里把素材里那个浅色眼珠改成与眼眶同色（只改这一张素材的填充），
  // 于是渲染管线里只剩下 artOverlay 画的那一个 —— 世界、卡面、幽灵全部同时生效。
  artVariant(svgId, txt) {
    return txt.replace(/fill="#e+e+e+"/gi, 'fill="#111"');
  },
  // 可动部件：白色眼珠。世界里面朝哪就往哪偏（与主角自带的两个眼珠同一套做法）；
  // 卡面传 look = null -> 正中不动（给 0 会被当成"朝右"，看起来像眼珠错位）。
  artOverlay(ctx2d, svgId, look, box) {
    if (!box || !(box.uw > 0) || !(box.uh > 0)) return false;
    // 眼眶 = 素材内容包围盒（实测），它的中心就是眼珠的运动中心
    const cb = CardRenderer.contentBox(svgId);
    if (!cb || !(cb[2] > 0) || !(cb[3] > 0)) return false;
    const sx = box.w / box.uw, sy = box.h / box.uh;    // 素材单位 -> 像素
    const cx = box.x + (cb[0] + cb[2] / 2 - box.ux) * sx;   // 眼眶正中
    const cy = box.y + (cb[1] + cb[3] / 2 - box.uy) * sy;
    const sw = cb[2] * sx, sh = cb[3] * sy;            // 眼眶在屏幕上的宽 / 高
    const hasLook = (look != null);
    const ox = hasLook ? Math.cos(look) * sw * EYE_PUPIL.ox : 0;
    const oy = hasLook ? Math.sin(look) * sh * EYE_PUPIL.oy : 0;
    ctx2d.save();
    // 裁剪到眼眶内：眼珠再怎么偏、再怎么大也不会溢出 → 视觉上就是"在眼皮下面"
    ctx2d.beginPath();
    ctx2d.ellipse(cx, cy, sw * 0.5 * EYE_PUPIL.clip, sh * 0.5 * EYE_PUPIL.clip, 0, 0, TAU);
    ctx2d.clip();
    ctx2d.fillStyle = '#ffffff';
    ctx2d.beginPath();
    // 【正圆】：半径只取眼眶宽度（横竖同一个值，绝不压成椭圆）
    ctx2d.arc(cx + ox, cy + oy, sw * EYE_PUPIL.r, 0, TAU);
    ctx2d.fill();
    ctx2d.restore();
    return true;
  },
  // 世界绘制走【默认实现】（Player._drawAccessories：素材画在额头 + 调 artOverlay 补眼珠），
  // 与卡面共用同一套 box 换算，所以不需要在这里重复写一份。
});

// —— 内置特效 8：蛛网（Web）——
// 形态：reach 模式下脱离轨道 -> 顺惯性飞出 0.5s -> 【变成一张网】停在原地。
//   · 网是【场级实体】（权威侧 server.fields，客户端 netWebs 镜像），【没有碰撞箱、不结算伤害】；
//   · 网存活 Duration 秒（能力字段 web.duration），期间给半径内的敌对生物挂"蛛网减速"；
//   · 脱轨那一刻卡片就重新装填（holdReloadUntilDeath = false），与 Pollen 同款"放下就走"。
// 结算侧（谁被减速）不在这里：那是服务端的一次半径扫描（见 LocalServer._fieldTick），
// 效果本身注册在 sim/status.js 的 StatusFX 里 —— 渲染/模拟/数值三者互不知情。
const WEB_FLIGHT_TICKS = 13;   // 飞行 13 ticks（≈0.5s）后落地成网
PetalFX.register('web', {
  // 脱轨：顺着脱手瞬间的速度直接飞出去（不额外加速，也不阻尼）
  detach(ctx) {
    const b = ctx.petal;
    return { vx: (b.vx || 0), vy: (b.vy || 0), holdReload: false };
  },
  // 飞行参数：0.5s 到期；inertia = 像 Pollen 那样"阻尼滑行 -> 停住"（不是 Peas 的匀速直飞）
  flight(body) {
    if (body && body.isWeb) return null;
    return { life: WEB_FLIGHT_TICKS * TICK_DT, inertia: true };   // tick -> 秒（唯一换算点）
  },
  // 飞行到期 / 飞行途中被打碎 -> 在当前位置张开一张大网。
  // 【注意】它不接管实体本身：调用方紧接着照常走通用移除（渐大渐隐的退场幽灵）。
  expire(ctx) {
    spawnWebField(ctx);
    return true;
  },
  // 被打碎（服务端 _destroyPetal / 客户端 _killPetalBody 都会问一次）：
  // 只有"已经脱轨、还没落地"的 Web 才需要立刻成网；轨道上被打碎就只是碎掉。
  pop(ctx) {
    const b = ctx.petal;
    if (!b || !b.stationary || b.isWeb) return false;
    spawnWebField(ctx);
    return true;
  }
});

// 在花瓣当前位置张开一张网（半径/时长都来自该稀有度的数据）。
function spawnWebField(ctx) {
  const b = ctx.petal;
  const st = petalStatsFor(ctx.type, ctx.rarity);
  if (!b || !ctx.player || !(st.radius > 0)) return;
  // 标记：这张网已经由这个实体生成过了 —— 紧接着的通用移除（onPop）就不会再来一次
  b.isWeb = true;
  if (typeof ctx.player.spawnWeb !== 'function') return;
  ctx.player.spawnWeb(b.x, b.y, st.radius, st.duration || 10, b.card);
}

// —— 内置特效 9：蜡块（Wax）——
// 形态：加载好【立刻】脱轨（autoDetach），在玩家旁边随机落一块蜡；之后固定在原地。
//   · 没有伤害、不吸引生物（数值里 dmg=0，特性里没有 attractMobs）；
//   · 有碰撞箱：实体半径 = 该稀有度的 radius（见 b.cr），会挡住生物；
//   · 卡面跟着实体走，实体死了才重新装填（holdReloadUntilDeath）。
// 「玩家推它很轻、生物推它按同等级重量」由 server 的分离代码按推者阵营取值。
// 96.svg 的正六边形（归一化，外接圆半径 = 1）—— 见 detach 里的源码推导注释。
const WAX_HEX = [
  [0.540, 0.842], [-0.459, 0.889], [-0.999, 0.047],
  [-0.540, -0.842], [0.459, -0.889], [0.999, -0.047]
];

PetalFX.register('wax', {
  detach(ctx) {
    const b = ctx.petal, p = ctx.player;
    const st = petalStatsFor(ctx.type, ctx.rarity);
    const R = st.radius || 0;
    // 落点：贴着玩家外缘一圈，随机挑一个"不卡墙"的角度（最多试 16 次）。
    const map = p && p._mapRef;
    const dist = (p ? p.r : 16) + R * 0.86;
    const base = (p ? p.facing : 0) + Math.PI;      // 默认落在身后，避免糊脸
    let placed = false;
    // 【生成空间校验】：蜡块是 R 大小的实体，落点周围 R 内都不能有墙。
    // 先按正确角度找；找到后还要过一遍"沿半径采样"的校验（只查中心点会一半陷进墙里）。
    const fits = (cx, cy) => {
      if (!map || !map.solidAtPoint) return true;
      if (map.solidAtPoint(cx, cy)) return false;
      const rr = R * 0.92;
      for (let k = 0; k < 8; k++) {
        const th = (k / 8) * TAU;
        if (map.solidAtPoint(cx + Math.cos(th) * rr, cy + Math.sin(th) * rr)) return false;
      }
      // 【密道里也不许放】：密道区块（地图 shortcut 矩形对象）视觉上是墙、碰撞为空（能穿过去），
      // 一块蜡/一朵花粉落进去就等于把密道指给所有人看。
      // 所以落位判定要同时排除"实心"与"密道区块"，不能只看碰撞层。
      if (map.secretAt && map.secretAt(cx, cy)) return false;
      return true;
    };
    for (let i = 0; i < 16; i++) {
      const a = base + (b.slotIndex || 0) * 1.7 + rand(-1.1, 1.1);
      const x = p.x + Math.cos(a) * dist;
      const y = p.y + Math.sin(a) * dist;
      if (!fits(x, y)) continue;
      b.x = x; b.y = y; placed = true;
      break;
    }
    // 一圈都放不下（会被墙卡住且小幅偏移也躲不开）-> 【放弃这次生成，立刻重新装填】。
    // 引擎看到 cancelSpawn 会销毁这个实体并把该槽的装填清零，而不是硬塞一块蜡在墙里。
    if (!placed) {
      b.cancelSpawn = true;
      return { vx: 0, vy: 0, holdReload: false };
    }
    // 碰撞外形 = 【素材里的正六边形】，从 96.svg 源码抄出来的顶点：
    //   g translate(0 7.143)，path d="m66.578 65.889-21.405 1.01-11.578-18.03
    //                                      9.827-19.043 21.405-1.011 11.578 18.031z"
    //   六个绝对顶点（减去 translate）相对包围盒中心 (55,55)，除以外接圆半径 21.43 归一化。
    // 这样碰撞箱严格贴合形状，而不是笼统一个圆。
    b.shapePoly = WAX_HEX;
    b.cr = R;                 // 外接圆半径 = 数据表的 Radius
    b.artSize = R * 2;        // 绘制直径 = 2 × Radius
    b.anchor = true;          // 固定落地：不绕圈、不采信服务端位置插值
    b.selfRot = 0;            // 蜡块不转
    // ---- 【统一实体接口】：与生物完全同构的碰撞字段 ----
    // 生物的碰撞表示是  shape = { pts: 归一化多边形, r: 外接圆半径 }, collSize = 实际尺寸。
    // Wax 用同一套表示（WAX_HEX 本来就是归一化顶点）之后：
    //   mobHitTest(wax, x, y, r) / physicsPushMob(ent, wax) / physicsPush(a, wax)
    // 全部【原样可用】—— 玩家碰蜡块和玩家碰生物走的是同一个函数，零特判。
    // 蜡块不旋转：facing/artRot 恒 0，_mobRot 的旋转矩阵就是单位阵。
    // 从 assets/custom/crbs/petals/96.crb 读【同一份硬编码轮廓】；
    // 物理判定、F3 调试箱、渲染尺寸都以此为准，不会再"大一圈"。
    const crb = (typeof CRB !== 'undefined' && CRB.getPetal)
      ? CRB.getPetal(String(ctx.type.svg)) : null;
    b.shape = crb || { pts: WAX_HEX, r: 1 };
    b.shapePoly = crb ? crb.pts : WAX_HEX;
    b.collSize = R;
    b.r = R;                  // 等面积圆半径（粗判/网格用）
    b.facing = 0; b.artRot = 0;
    b.weight = (typeof rarityWeight === 'function') ? rarityWeight(ctx.rarity) : 1;
    // 重量：与生物完全同一规则（按稀有度）—— 所有实体一视同仁，
    // 玩家/生物推它的差异只来自各自的 weight（统一物理的反质量分配），没有任何特判。
    return { vx: 0, vy: 0, holdReload: true };
  }
});

// —— 内置特效 10：石头（Rock）——
// 普通攻击/坦克花瓣：数值全部在 PETAL_RARITY_OVERRIDES.rock，
// 行为与 Basic 完全同一套（轨道 + 实体分离 + 双向结算），这里只做显式登记。
PetalFX.register('rock', {});

// —— 内置特效 11：月石（Moon Rock）——
// 形态：加载好【立刻】脱轨（autoDetach），在玩家附近随机生成；之后自己游走。
//   · 不绕玩家公转：selfMove = 服务端权威副本自己推进位置（客户端只用快照插值）；
//   · 以玩家默认最高速度的 0.2 倍随机移动，每 2000 tick 换一次方向；
//     （60Hz 下 2000 tick ≈ 33.3s）
//   · 自转是【绝对角速度】15s 一圈 —— 与它自己的移动/公转无关；
//   · 有墙体碰撞：外接圆（= 实体碰撞圆）撞到墙【立即转向】，并且不在墙里移动；
//   · 与玩家没有碰撞箱：不设 shape，玩家侧的推挤只认 shape（Wax），天然不碰；
//   · 碰撞箱严格等于外形，就是半径 R 的圆（cr = R，由数据表的 radius 给出）；
//   · 描边与斑点都是程序化绘制：描边绝对粗细恒定，斑点数量随稀有度递增。
const MOON_SPIN_TICKS = 375;     // 自转一圈 375 ticks（= 15s）的绝对角速度
const MOON_MOVE_K = 0.2;         // 随机游走速度 = 玩家默认最高速度 × 0.2
const MOON_TURN_TICKS = 2000;    // 每 2000 tick 换一次方向
// 牵引（不许自己漂走）：离玩家超过 R + 玩家半径 + 这个余量就往回走；
// 回来时最快 MOON_PULL_MAX_K × 自走速度（= 1.2× 玩家移速，追得上跑动的玩家）。
const MOON_LEASH_PAD = 70;
const MOON_PULL_MAX_K = 6;
// 牵引不是"直冲花心"：往玩家方向【斜 66°】切回去 = 顺着牵引半径绕着玩家转（像颗月亮），
// 否则它会笔直穿过玩家再从另一边出去（实测在 3px ↔ 254px 之间来回穿，看着像抽风）。
const MOON_ORBIT_TILT = 1.15;
// 太贴脸（距离 < 牵引半径的这个比例）就往外推，别压在花心上（月石半径 175~225，压上去整个花都被盖住）
const MOON_NEAR_K = 0.6;
const MOON_RIM = 4;              // 外圈描边的绝对粗细（px）：用户在 common 半径 25 时定下的口径

// 墙体判定：中心 + 一圈采样点都要能站（圆 = 碰撞箱，所以按半径判）。
function moonBlocked(map, x, y, R) {
  if (!map) return false;
  if (typeof map.isInside === 'function' && !map.isInside(x, y)) return true;
  if (typeof map.solidAtPoint !== 'function') return false;
  if (map.solidAtPoint(x, y)) return true;
  const rr = R * 0.94;
  for (let k = 0; k < 12; k++) {
    const th = (k / 12) * TAU;
    if (map.solidAtPoint(x + Math.cos(th) * rr, y + Math.sin(th) * rr)) return true;
  }
  return false;
}

// ---- 幸运草（Clover）：叶片数随稀有度变化 ----
// 官方卡面：稀有度越高叶子越多（史诗及以下 3 叶 / 传奇 4 叶 / 神话 5 叶 / 究极及以上 6 叶）。
// 叶片的【形状与颜色】直接用官方素材 assets/petals/46.svg 里的那一片叶子
// （原样的 Path2D 路径 + 两档绿 #39b54a / #2e933c），只是绕花心复制 N 份 ——
// 不是我另画的形状：改档位就是"多摆一片同样的叶子"。
// 因为叶子数会超过素材画死的 3 片，卡面与世界都不再画那张固定三叶素材：
//   · 世界：drawBody 接管（引擎看到 true 就不画素材）
//   · 卡面：artSkipSprite 让 cards.js 跳过素材，只走 artOverlay 重画
const CLOVER_VB = 110;                 // 素材 viewBox 边长
const CLOVER_CX = 55;                  // 花心（素材坐标）
const CLOVER_CY = 47.857;
// 单叶（素材里第一片）：外层亮绿 + 内侧暗绿两段，均为官方原路径
const CLOVER_LEAF_LIGHT = 'M55 47.857c19.296 30.053-30.053 19.297 0 0';
const CLOVER_LEAF_DARK = 'M56.202 47.085q6.95 10.824 3.993 16.798-2.66 5.374-9.533 3.876t-7.055-7.492q-.202-6.662 10.621-13.612.119-.076.25-.127.13-.052.269-.077.138-.025.28-.022.14.002.277.032.138.03.267.086.129.057.244.137.116.08.213.182.098.1.174.22m-2.404 1.544L55 47.857l.772 1.202q-9.462 6.076-9.309 11.122.114 3.763 4.808 4.786 4.693 1.023 6.363-2.352 2.24-4.524-3.836-13.986';
const CLOVER_LIGHT = '#39b54a';
const CLOVER_DARK = '#2e933c';

// 稀有度 -> 叶片数（用户口径）：史诗及以下 3、传奇 4、神话 5、究极及以上 6。
// 改这一处就能调档；叶片形状永远是官方那一片。
function cloverLeaves(rarity) {
  const idx = (typeof RARITY_ORDER !== 'undefined') ? RARITY_ORDER.indexOf(rarity) : 0;
  if (idx <= 3) return 3;      // common / unusual / rare / epic
  if (idx === 4) return 4;     // legendary
  if (idx === 5) return 5;     // mythic
  return 6;                    // ultra / super / eternal / unique
}

let _cloverPaths = null;
function cloverPaths() {
  if (_cloverPaths) return _cloverPaths;
  if (typeof Path2D === 'undefined') return null;      // 服务端没有 canvas，不画
  _cloverPaths = { light: new Path2D(CLOVER_LEAF_LIGHT), dark: new Path2D(CLOVER_LEAF_DARK) };
  return _cloverPaths;
}

// 在【素材坐标系】里画 n 叶幸运草：调用方自己把素材坐标映射到画布。
// (cx, cy) = 花心落在素材坐标的哪里（一般就是裁剪窗口的中心）。
// 叶子路径自己的锚点是 (55, 47.857)，所以要把它搬到 (cx, cy) 再绕 (cx, cy) 旋转：
//   不搬的话，官方那张三叶图的内容包围盒中心与锚点并不重合（下方留白多一些），
//   照锚点摆出来的整颗会偏上 —— 表现就是"图标有点靠上"。
// 与官方素材一样的画法：先把所有亮绿叶铺满，再叠所有暗绿细节（顺序不能反）。
function cloverLeavesInArt(ctx2d, n, cx, cy) {
  const P = cloverPaths();
  if (!P) return false;
  const ox = (cx == null) ? CLOVER_CX : cx;
  const oy = (cy == null) ? CLOVER_CY : cy;
  const step = TAU / Math.max(1, n);
  const pass = (path, color) => {
    ctx2d.fillStyle = color;
    for (let i = 0; i < n; i++) {
      ctx2d.save();
      ctx2d.translate(ox, oy);
      ctx2d.rotate(i * step);
      ctx2d.translate(-ox, -oy);
      ctx2d.translate(ox - CLOVER_CX, oy - CLOVER_CY);   // 锚点搬到花心
      ctx2d.fill(path);
      ctx2d.restore();
    }
  };
  pass(P.light, CLOVER_LIGHT);
  pass(P.dark, CLOVER_DARK);
  return true;
}

// 把素材坐标里的幸运草画进【一个已裁好的素材窗口】：
// box = { x, y, w, h, ux, uy, uw, uh } —— w/h 是画到的像素矩形，ux/uy/uw/uh 是它覆盖的
// 素材坐标窗口。素材在绘制前被【裁到内容包围盒】了（卡面 / 实体都是），
// 所以绝不能按 110 的整张 viewBox 换算，否则画出来会小一大圈。
function cloverPaintInBox(ctx2d, box, n) {
  const uw = (box.uw > 0) ? box.uw : CLOVER_VB;
  const uh = (box.uh > 0) ? box.uh : CLOVER_VB;
  const kx = box.w / uw, ky = box.h / uh;
  // 花心 = 裁剪窗口中心：这样整颗在框里【正中对齐】，不会因为官方素材
  // 包围盒上下不对称而偏上/偏下。
  const cx = (box.ux || 0) + uw / 2;
  const cy = (box.uy || 0) + uh / 2;
  ctx2d.save();
  ctx2d.translate(box.x, box.y);
  ctx2d.scale(kx, ky);
  ctx2d.translate(-(box.ux || 0), -(box.uy || 0));
  const ok = cloverLeavesInArt(ctx2d, n, cx, cy);
  ctx2d.restore();
  return ok;
}

PetalFX.register('clover', {
  // 世界实体：程序化画整颗（素材只有三叶，稀有度可能要 4~6 叶）。
  // size = 实体的绘制直径；实体画布是【裁到内容】的正方形，所以窗口就是整张 size×size。
  drawBody(ctx2d, body, size) {
    if (typeof Path2D === 'undefined') return false;
    const svg = (body && body.card && body.card.type && body.card.type.svg) || '46';
    const win = (typeof CardRenderer !== 'undefined' && CardRenderer.entityWindow)
      ? CardRenderer.entityWindow(svg) : null;
    if (!win) return false;                      // 窗口没量出来：这一帧先不接管
    const s = size || ((typeof PETAL_ENT_SIZE === 'number') ? PETAL_ENT_SIZE : CLOVER_VB);
    const rarity = (body && body.card && body.card.rarity) || 'common';
    return cloverPaintInBox(ctx2d,
      { x: -s / 2, y: -s / 2, w: s, h: s, ux: win[0], uy: win[1], uw: win[2], uh: win[3] },
      cloverLeaves(rarity));
  },

  // 卡面：素材被 skipSprite 跳过，这里用同一套换算重画（box 直接来自 cards.js）。
  artOverlay(ctx2d, svgId, look, box, card) {
    if (String(svgId) !== '46' || !box) return false;
    if (typeof Path2D === 'undefined') return false;
    const rarity = (card && card.rarity) || 'common';
    return cloverPaintInBox(ctx2d, box, cloverLeaves(rarity));
  },

  // 卡面跳过底层素材：叶子数 > 3 时底图会露出多余的叶子，所以整张由上面重画。
  skipSprite: true
});

PetalFX.register('moon_rock', {
  detach(ctx) {
    const b = ctx.petal, p = ctx.player;
    const st = petalStatsFor(ctx.type, ctx.rarity);
    const R = st.radius || 25;
    const map = p && p._mapRef;
    // 落点：玩家附近随机一圈，优先玩家身后（不糊脸）。
    // 【分两级】先找一个整个圆都能站的位置（最理想）；找不到就退而求其次，
    // 只要中心点附近站得住 —— 月石半径大（最大 225），在灌木路口要求整圆空地
    // 会把每一次生成都判成失败，而失败 = 原地退场 + 100s 冷却（看起来就是"刚生成就没"）。
    // 就算真的贴着墙生成，移动阶段走 map.move 会把它沿墙滑开 / 贴墙转向，不会卡死。
    const base = (p ? p.facing : 0) + Math.PI;
    let placed = false, fallback = null;
    for (let i = 0; i < 32; i++) {
      const a = base + rand(-Math.PI, Math.PI);
      const d = (p ? p.r : 16) + R + rand(8, 140);
      const x = p.x + Math.cos(a) * d;
      const y = p.y + Math.sin(a) * d;
      const centerOK = (!map || typeof map.canStandAt !== 'function')
        ? true : map.canStandAt(x, y, Math.min(R, 48));
      if (!centerOK) continue;
      if (!fallback) fallback = { x, y };
      if (moonBlocked(map, x, y, R)) continue;   // 整圆有空地：最理想
      b.x = x; b.y = y; placed = true;
      break;
    }
    if (!placed && fallback) { b.x = fallback.x; b.y = fallback.y; placed = true; }
    // 连中心点都找不到（极端情况）：贴着玩家生成。绝不原地销毁实体。
    if (!placed) { b.x = p.x; b.y = p.y; }
    b.cr = R;                 // 碰撞圆半径 = 外形半径（隐藏属性：碰撞箱严格等于形状）
    b.r = R;
    b.artSize = R * 2;        // 绘制直径 = 2R（大小随稀有度递增）
    b.selfMove = true;        // 自走型：不绕玩家公转
    b.selfRot = rand(0, TAU);
    b.selfRate = TAU / (MOON_SPIN_TICKS * TICK_DT);   // 绝对自转角速度（纯表现）
    b.mv = { dir: rand(0, TAU), ticks: 0 };
    b.weight = (typeof rarityWeight === 'function') ? rarityWeight(ctx.rarity) : 1;
    b.facing = 0; b.artRot = 0;
    // 与玩家无碰撞箱：不写 shape/shapePoly（玩家推挤只认 shape）；
    // 战斗侧仍按 cr 的圆与生物结算（entityHitMob 读 cr）——两条体系互不干扰。
    return { vx: 0, vy: 0, holdReload: true };
  },

  // 服务端权威副本每帧推进（客户端副本不调用，直接走快照插值）。
  selfMove(ctx, dt) {
    const b = ctx.petal, p = ctx.player;
    if (!b.mv) b.mv = { dir: rand(0, TAU), ticks: 0, side: 0 };
    const mv = b.mv;
    // 自转：绝对 15s 一圈（不随移动/被绕改变）
    b.selfRot = (b.selfRot || 0) + (TAU / (MOON_SPIN_TICKS * TICK_DT)) * dt;
    const R = b.cr || 25;
    const map = p && p._mapRef;
    const sp = PLAYER_BASE_SPEED * MOON_MOVE_K;
    // 【牵引：月石不许自己漂走】（玩家反馈"月石机制有问题"）
    // 以前它是纯随机游走、没有任何回拉：实测 7 秒就飘到离玩家 950px 开外，
    // 而【其它花瓣是绕着月石公转的】—— 花瓣跟着它一起飞走，玩家等于光杆。
    // 现在分三档（都以"牵引半径 leash = R + 玩家半径 + 余量"为基准）：
    //   d > leash        : 斜 66° 往玩家那边切回去（绕着玩家转，不是直冲花心），越远越快，
    //                      上限 6× 自走速度 = 1.2× 玩家移速 —— 追得上跑动的玩家；
    //   d < leash·0.6    : 太贴脸（月石半径 175~225，压上去整个花都被盖住）-> 往外推开；
    //   其余              : 原来的慢速随机游走（每 2000 tick 换一次向，不取 180° 翻转）。
    let dir = mv.dir, mul = 1;
    if (p) {
      const vx = p.x - b.x, vy = p.y - b.y;
      const d = Math.hypot(vx, vy);
      const leash = R + (p.r || 22) + MOON_LEASH_PAD;
      if (!mv.side) mv.side = ((b.slotIndex | 0) & 1) ? 1 : -1;   // 绕行方向：按槽位固定（同一个槽永远同向）
      if (d > leash) {
        dir = Math.atan2(vy, vx) + mv.side * MOON_ORBIT_TILT;
        mv.dir = dir; mv.ticks = 0;
        mul = Math.min(MOON_PULL_MAX_K, 1 + (d - leash) / Math.max(1, leash * 0.5));
      } else if (d < leash * MOON_NEAR_K) {
        dir = Math.atan2(-vy, -vx) + mv.side * MOON_ORBIT_TILT;
        mv.dir = dir; mv.ticks = 0;
      } else {
        mv.ticks = (mv.ticks | 0) + 1;
        if (mv.ticks >= MOON_TURN_TICKS) { mv.ticks = 0; mv.dir += rand(0.6, TAU - 0.6); }
        dir = mv.dir;
      }
    }
    const step = sp * mul * dt;
    const dx = Math.cos(dir) * step;
    const dy = Math.sin(dir) * step;
    if (map && typeof map.move === 'function') {
      // 走地图自己的圆碰撞解算（沿墙滑动 / 被卡住时自动推出），
      // 只要有接触法线 = 撞到墙 -> 立即进行一次转向。
      const res = map.move(b.x, b.y, dx, dy, R);
      b.x = res.x; b.y = res.y;
      if (res.normals && res.normals.length) {
        mv.dir = rand(0, TAU);
        mv.ticks = 0;
      }
      return;
    }
    b.x += dx; b.y += dy;
  },

  // 程序化绘制（世界实体）：外圈描边绝对粗细恒定 + 斑点随稀有度递增。
  drawBody(ctx2d, body, size, rot) {
    const card = body && body.card;
    const type = card && card.type;
    if (!type) return false;
    const st = petalStatsFor(type, card.rarity);
    drawMoonArt(ctx2d, st.radius || 25, card.rarity, rot || 0, MOON_RIM);
    return true;
  },

  // 卡面：与 Third Eye 同一套 artOverlay 机制（cards.js 在素材之上调用）。
  // 整颗月石由代码重画（完全盖住 77.svg），所以斑点数 / 描边都按【该卡稀有度】
  // 实时生成，而不是用素材里烧死的 common 状态。
  artOverlay(ctx2d, svgId, look, box, card) {
    if (String(svgId) !== '77' || !box) return false;
    const rarity = (card && card.rarity) || 'ultra';
    // 素材内容包围盒 -> 像素半径（box = "画出的矩形 + 它覆盖的素材窗口"）
    let R = Math.min(box.w, box.h) / 2;
    const cb = (typeof CardRenderer !== 'undefined' && CardRenderer.contentBox)
      ? CardRenderer.contentBox(svgId) : null;
    const sx = box.uw > 0 ? box.w / box.uw : 1;
    const sy = box.uh > 0 ? box.h / box.uh : 1;
    if (cb && cb[2] > 0 && cb[3] > 0) R = 0.5 * Math.min(cb[2] * sx, cb[3] * sy);
    R *= 1.03;   // 多盖 3%：把底层素材的描边/抗锯齿盖干净
    // 动态：斑点跟着自转走（与世界里同一个 15s 一圈的绝对角速度）
    const t = (typeof performance !== 'undefined' ? performance.now() : Date.now()) / 1000;
    ctx2d.save();
    ctx2d.translate(box.x + box.w / 2, box.y + box.h / 2);
    drawMoonArt(ctx2d, R, rarity, (t * TAU) / (MOON_SPIN_TICKS * TICK_DT), Math.max(1, R * 0.055));
    ctx2d.restore();
    return true;
  },
  // 实时动画标记：cards.js 的动态队列据此不依赖朝向变化，按固定频率重画
  overlayAnimated: true
});

// 画一颗月石（原点 = 圆心）。rim = 描边粗细（px）：
// 世界用恒定绝对厚度（MOON_RIM）；卡面按图案大小取一个最小可见值。
function drawMoonArt(ctx2d, R, rarity, rot, rim) {
  const idx = Math.max(0, (typeof RARITY_ORDER !== 'undefined') ? RARITY_ORDER.indexOf(rarity) : 0);
  const spots = moonSpotsFor(idx);
  const w = Math.max(0.5, rim || 0);
  ctx2d.save();
  ctx2d.rotate(rot || 0);
  // 外圈：半径 R 的深灰圆；内圈半径 R-w 的浅灰圆 ——
  // 于是【描边的绝对粗细恒为 w】，与半径无关（半径变大只缩内圈）。
  ctx2d.fillStyle = '#6d6d6d';
  ctx2d.beginPath(); ctx2d.arc(0, 0, R, 0, TAU); ctx2d.fill();
  const Ri = Math.max(0.5, R - w);
  ctx2d.fillStyle = '#878787';
  ctx2d.beginPath(); ctx2d.arc(0, 0, Ri, 0, TAU); ctx2d.fill();
  // 本体阴影（素材里的 #7c7c7c 那一层）：裁进内圈，留一道柔和暗边。
  ctx2d.save();
  ctx2d.beginPath(); ctx2d.arc(0, 0, Ri, 0, TAU); ctx2d.clip();
  ctx2d.fillStyle = '#7c7c7c';
  ctx2d.beginPath(); ctx2d.arc(-R * 0.10, -R * 0.12, Ri * 0.985, 0, TAU); ctx2d.fill();
  // 斑点（#999）：数量与瓢虫同一口径（2 + 稀有度序号），固定种子 -> 分布一致。
  ctx2d.fillStyle = '#999999';
  for (const sp of spots) {
    ctx2d.beginPath();
    ctx2d.arc(Math.cos(sp.a) * sp.d * Ri, Math.sin(sp.a) * sp.d * Ri, sp.r * Ri, 0, TAU);
    ctx2d.fill();
  }
  ctx2d.restore();
  ctx2d.restore();
}

// 斑点分布（按稀有度序号缓存）：同一序号永远同一套位置，世界与卡面完全一致。
const _moonSpotCache = {};
function moonSpotsFor(idx) {
  let list = _moonSpotCache[idx];
  if (list) return list;
  const n = 2 + idx;
  let s = ((77 * 131 + idx * 17) | 0) || 1;
  const rng = () => { s = (s * 1664525 + 1013904223) | 0; return ((s >>> 8) & 0xffffff) / 0x1000000; };
  list = [];
  for (let i = 0; i < n; i++) {
    list.push({ a: rng() * TAU, d: Math.sqrt(rng()) * 0.58, r: 0.055 + 0.05 * rng() });
  }
  _moonSpotCache[idx] = list;
  return list;
}

// 蛛网【自己画的】素材（放射线 + 内凹环），不用 Web 花瓣本身的贴图。
// 懒加载一次，未就绪时返回 null（调用方不画）。
const WEB_NET_KEY = 'web_net';
const WEB_NET_SRC = 'assets/petals/web_net.svg?v=2';   // 改素材内容时改这里（与 ?v= 同一套规则）
PetalFX.netImage = function () {
  if (typeof SpriteStore === 'undefined') return null;
  const img = SpriteStore.get(WEB_NET_KEY);
  if (img) return img;
  if (!this._netLoading) { this._netLoading = true; SpriteStore.load(WEB_NET_KEY, WEB_NET_SRC); }
  return null;
};


// ============================================================================
// 第二批：ant_hell 掉落花瓣（Triangle / Tomato / Broccoli / Carrot / Plank / Bone /
// Yucca / Amulet / Relic / Compass）。行为层只读数据字段/能力声明，不按 slug 写分支。
// ============================================================================

// —— Triangle：基础伤害 + 每个额外同稀有度 Triangle 的加成 ——
// 数据：rarities[].dmg = 基础伤害、damagePerTriangle = 每个额外副本的加成（官方 tooltip 第二参数）。
// 规则（维基）：N 个同稀有度 → 每个造成 base + bonus×(N-1)；Eternal/Unique 被 Super 三角加成
// （不吃同稀有度加成）；Duplicator 额外副本不计入（按槽位计数）。
PetalFX.register('triangle', {
  damage(ctx, mob, baseDamage) {
    const p = ctx.player, st = ctx.stats;
    const per = (st && st.damagePerTriangle) || 0;
    if (!(per > 0) || !p || !p.slots) return baseDamage;
    const slug = ctx.type && ctx.type.slug;
    const rar = ctx.rarity;
    const countOf = (r) => {
      let n = 0;
      for (const c of p.slots) {
        if (!c || !c.type || c.type.slug !== slug || c.rarity !== r) continue;
        n++;
      }
      return n;
    };
    if (rar === 'eternal') {
      // Eternal/Unique：只被 Super 三角加成
      return baseDamage + per * countOf('super');
    }
    return baseDamage + per * Math.max(0, countOf(rar) - 1);
  }
});

// ---- 多体素材拆分：从官方整张 SVG 里只保留指定的 <path>（按出现顺序的下标）----
// 葡萄(10.svg 4 颗) / 大丽花(38.svg 3 朵) / 尘埃(111.svg 3 粒) 的官方素材把 N 个完全相同的
// 单体画在一张图里；这里在读取素材时只留 1 个单体，再按 FORMATION_LAYOUTS 里的官方实测
// 排布把它们摆回原样 —— 卡面、世界实体、红闪剪影、幽灵全部走同一条改写。
function keepSvgPaths(txt, keep) {
  let i = 0;
  return String(txt).replace(/<path\b[^>]*\/>/g, (m) => (keep.indexOf(i++) >= 0 ? m : ''));
}

// —— Tomato / Clay：成长型（尺寸/碰撞/卡面同步放大）——
// 卡面（装备槽 live 卡）实时显示成长大小：跳过底层素材，由 artOverlay 按本体当前 growK 重画。
function liveGrowK(card) {
  if (!card || card.slot == null) return 0;
  const g = (typeof window !== 'undefined') ? window.__game : null;
  const p = g && g.player;
  if (!p || p.dead || !p.petals) return 0;
  for (const b of p.petals) {
    if (!b || b.dead || b.slotIndex !== card.slot) continue;
    const t = b.card && b.card.type;
    if (t && (t.grow || t.clay)) return b.growK || 0;
  }
  return 0;
}
// 成长卡面的统一重画（Tomato / Clay 共用）：按当前 growK 把单体素材放大重画。
function drawGrowOverlay(ctx2d, svgId, box, card) {
  if (!box) return false;
  const svg = String(svgId);
  const k = liveGrowK(card);
  const scale = 1 + 1.2 * k;
  const cv = (typeof CardRenderer !== 'undefined' && CardRenderer.artCanvas)
    ? CardRenderer.artCanvas(svg, 128) : null;
  if (!cv) return true;                 // 素材未就绪：保持空白，动态队列下一帧重画
  // 素材从"卡面窗口"换成"实体窗口"（内容贴边）后要按内容占比折回原卡面大小
  let f = 0.82;
  const win = CardRenderer.artWindow ? CardRenderer.artWindow(svg) : null;
  const cb = CardRenderer.contentBox ? CardRenderer.contentBox(svg) : null;
  if (win && cb && win[2] > 0) f = Math.max(cb[2], cb[3]) / win[2];
  const S = Math.min(box.w, box.h) * f * scale;
  ctx2d.save();
  ctx2d.imageSmoothingQuality = 'high';
  ctx2d.drawImage(cv, box.x + box.w / 2 - S / 2, box.y + box.h / 2 - S / 2, S, S);
  ctx2d.restore();
  return true;
}
PetalFX.register('tomato', {
  passive: true,
  tick(ctx, dt) {
    const b = ctx.petal;
    if (!b) return;
    const g = ctx.type.grow || {};
    const secs = g.seconds || 1;
    const k = Math.min(1, Math.max(0, (b.age || 0) / secs));
    b.growK = k;
    // 碰撞半径随成长放大（基础 PETAL_R × (1 + 1.2k)），与绘制尺寸同一倍率
    b.cr = (typeof PETAL_R === 'number' ? PETAL_R : 16) * (1 + 1.2 * k);
  },
  damage(ctx, mob, baseDamage) {
    const b = ctx.petal;
    const g = ctx.type.grow || {};
    const k = (b && b.growK) || 0;
    const mul = 1 + ((g.maxMul || 14) - 1) * k;
    const hpK = (b && b.maxHp > 0 && b.hp != null) ? Math.max(0, b.hp) / b.maxHp : 1;
    return baseDamage * mul * hpK;
  },
  skipSprite: true,
  overlayAnimated: true,
  artOverlay(ctx2d, svgId, look, box, card) {
    return drawGrowOverlay(ctx2d, svgId, box, card);
  }
});

// —— Bone：护甲 = 耐久；每次受击护甲减半（由 PetalFX.onPetalHurt 统一处理）——
PetalFX.register('bone', {});

// —— Plank：对投射物造成 20× 伤害（伤害随当前血量缩放）；不可伸长（noReach）——
PetalFX.register('plank', {});

// —— Yucca：防御姿态（detect）下持续回血（Player._tickHealStance 统一处理，花瓣碎了也继续）——
PetalFX.register('yucca', {});

// —— Amulet：过量治疗按比例转护盾（Player._convertOverheal 统一处理）——
PetalFX.register('amulet', {});

// —— Relic：花朵生命上限 +% 与灵能连接（Player.recompute / 灵能分摊统一处理）——
PetalFX.register('relic', {});

// —— Carrot：发射与弹跳（launch/launchMode/launchRadial/bounce 由能力字段驱动；
//    墙反弹在 Player._syncPetals 的飞行分支里按法线镜面反射）——
// 尖端角：57.svg 橙色根部离内容框中心最远的点（55,55 -> 76.77,70.40），
// 公转时 orientOutward 让它尖端朝外，飞行时 flightRot 让尖端对准速度方向。
const CARROT_TIP_ANGLE = 0.6155;
PetalFX.register('carrot', { artTip: CARROT_TIP_ANGLE });

// —— Broccoli：官方单瓣（112.svg = 3 个分体不同角度叠放 + 统一边缘）——
// 被打碎时爆出 3 枚子弹（explodeOnBreak，见 Player._queueBreakShots / _spawnBreakShotsNow）：
// 飞出去的 3 个分体用从官方素材拆出的单瓣素材 112_p1..p3（角度已按原图烘焙，彼此差异与素材一致），
// 整体朝向跟随主花瓣当时朝向（drawRot）；主花瓣本身仍按默认贴图绘制整张 112.svg。
const BROCCOLI_SHOT_SVGS = ['112_p1', '112_p2', '112_p3'];
// 112.svg 的花球（#226e2d 包围盒中心）相对内容框中心的方向：-75.7°，公转时 orientOutward 花球朝外。
const BROCCOLI_TIP_ANGLE = -1.3208;
// 三片分体素材各自的花球相对其内容框中心的方向（112_p1..p3 实测）：-90° / -81.6° / -35.8°。
// 爆炸子弹按各自速度方向 − 该角度旋转，于是每片都"尖端（花球）朝前飞行"。
const BROCCOLI_SHOT_TIPS = [-Math.PI / 2, -1.4246, -0.6250];
PetalFX.register('broccoli', {
  artTip: BROCCOLI_TIP_ANGLE,
  shotTips: BROCCOLI_SHOT_TIPS,
  // 只有爆炸子弹需要直线飞行寿命；主花瓣不在轨/滞留阶段（返回 null 走默认）
  flight(body) {
    if (!body || !(body.isShot || (body.stationary && (body.sub || 0) >= 1))) return null;
    const cfg = (body.card && body.card.type && body.card.type.explodeOnBreak) || {};
    return { life: cfg.life || 1.2 };
  },
  drawBody(ctx2d, body, size, rot) {
    if (!body || !body.card || !body.card.type) return false;
    if (!(body.isShot || (body.stationary && (body.sub || 0) >= 1))) return false;
    const type = body.card.type;
    const cfg = type.explodeOnBreak || {};
    const idx = Math.max(0, Math.min(BROCCOLI_SHOT_SVGS.length - 1, (body.sub || 1) - 1));
    const base = (body.netDrawRot != null) ? body.netDrawRot
      : (body.drawRot != null ? body.drawRot : 0);
    const shotSize = size * (cfg.sizeK || 0.62);
    const cv = (typeof CardRenderer !== 'undefined' && CardRenderer.artCanvas)
      ? (CardRenderer.artCanvas(BROCCOLI_SHOT_SVGS[idx], 128) || CardRenderer.artCanvas(type.svg, 128))
      : null;
    // 飞行朝向：速度方向 − 该分体的花球尖端角（尖端朝前）。无速度时退回整簇基准角。
    const vx = body.vx || 0, vy = body.vy || 0;
    const drawRot = (vx || vy) ? (Math.atan2(vy, vx) - BROCCOLI_SHOT_TIPS[idx]) : base;
    if (cv) drawPetalArt(ctx2d, cv, shotSize, 0, 0, drawRot, 1, null);
    return true;
  }
});

// —— Compass：Ultra+ 指向最近的 Super+ 生物（按激活延迟刷新方向）；低档损坏（随机方向）——
// 指针绘制：在素材之上叠一支白色指针（按 cmpAng 指向世界方向）。
PetalFX.register('compass', {
  passive: true,
  tick(ctx, dt) {
    const b = ctx.petal, p = ctx.player, st = ctx.stats || {};
    if (!b) return;
    const period = Math.max(0.2, ((st.activationTicks != null ? st.activationTicks : 75) * TICK_DT));
    b.cmpT = (b.cmpT || 0) - dt;
    if (b.cmpT > 0 && b.cmpAng != null) return;
    b.cmpT = period;
    if (st.broken) { b.cmpAng = rand(0, TAU); return; }
    const minRi = (typeof RARITY_ORDER !== 'undefined') ? RARITY_ORDER.indexOf('super') : 7;
    const list = (p && p._mobsRef) || [];
    let best = null, bestD2 = Infinity;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (!m || m.dead) continue;
      const ri = (typeof RARITY_ORDER !== 'undefined') ? RARITY_ORDER.indexOf(m.rarity) : -1;
      if (ri < minRi) continue;
      const dx = m.x - b.x, dy = m.y - b.y;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) { bestD2 = d2; best = m; }
    }
    if (best) b.cmpAng = Math.atan2(best.y - b.y, best.x - b.x);
    else b.cmpAng = rand(0, TAU);
  },
  drawBody(ctx2d, body, size, rot) {
    if (typeof CardRenderer === 'undefined' || !CardRenderer.artCanvas) return false;
    const type = body && body.card && body.card.type;
    if (!type) return false;
    const cv = CardRenderer.artCanvas(type.svg, 128);
    if (!cv) return false;
    drawPetalArt(ctx2d, cv, size, 0, 0, rot, 1, null);
    // 指针：白色细长菱形 + 中心圆点（纯色、无渐变）
    const ang = (body.cmpAng != null) ? body.cmpAng : 0;
    const L = size * 0.40, W = size * 0.075;
    ctx2d.save();
    ctx2d.rotate(ang);
    ctx2d.fillStyle = '#ffffff';
    ctx2d.beginPath();
    ctx2d.moveTo(L, 0); ctx2d.lineTo(0, -W); ctx2d.lineTo(-L * 0.55, 0); ctx2d.lineTo(0, W);
    ctx2d.closePath(); ctx2d.fill();
    ctx2d.beginPath(); ctx2d.arc(0, 0, W * 1.5, 0, TAU); ctx2d.fill();
    ctx2d.restore();
    return true;
  }
});


// ============================================================================
// 第三批：ocean 花瓣（Claw / Sand / Air / Bubble / Jelly / Lightning / Sponge /
// Coral / Fang / Pearl / Shell / Magnet / Starfish / Salt / Conch / Dead Leaf）
// ============================================================================

// —— Claw：目标血量 ≥ 80% 时附加 extraDamage（基础伤害另算）——
PetalFX.register('claw', {
  damage(ctx, mob, baseDamage) {
    const st = ctx.stats || {};
    const extra = st.extraDamage || 0;
    if (!(extra > 0) || !mob || !(mob.maxHp > 0)) return baseDamage;
    const ratio = (mob.hp != null ? mob.hp : mob.maxHp) / mob.maxHp;
    return (ratio >= 0.8) ? (baseDamage + extra) : baseDamage;
  }
});

// —— Sand：4 粒子多体（subCount 来自官方 numCopies），普通接触花瓣 ——
PetalFX.register('sand', {});

// —— Air：不可见饰品（装备即加额外半径；由 Player.recompute 的 bonus 累加）——
PetalFX.register('air', {});

// —— Bubble（花瓣）：防御姿态（detect）下把玩家沿花瓣反向弹射；每片加载完成触发一次 ——
PetalFX.register('bubble', {
  passive: true,
  tick(ctx, dt) {
    const b = ctx.petal, p = ctx.player;
    const cfg = PetalFX.trait(ctx.type, 'propel');
    if (!b || !p || !cfg || b.propelled) return;
    if (p.mode !== (cfg.stance || 'detect')) return;
    const act = ((ctx.stats && ctx.stats.activationTicks != null) ? ctx.stats.activationTicks : 18) * TICK_DT;
    if ((b.age || 0) < act) return;
    const a = Math.atan2(b.y - p.y, b.x - p.x);   // 花瓣相对玩家的方位（朝外）
    const imp = cfg.impulse || 520;
    p.vx = (p.vx || 0) - Math.cos(a) * imp;       // 反方向推进
    p.vy = (p.vy || 0) - Math.sin(a) * imp;
    b.propelled = true;
    ctx.consumePetal();
  }
});

// —— Jelly：接触时按 st.knockback 像素额外击退目标（叠加在普通接触击退之上）——
PetalFX.register('jelly', {
  onHit(ctx, contact) {
    PetalFX._contactHit(ctx, contact);
    const st = ctx.stats || {};
    const kb = st.knockback || 0;
    const m = contact && contact.mob;
    if (kb > 0 && m && !m.dead && typeof applyKnockback === 'function') {
      const h = contact.hit || {};
      applyKnockback(m, -(h.nx || 0), -(h.ny || 0), kb);
    }
    return true;
  }
});

// —— Lightning：连锁闪电在 combat 的接触结算里触发（见 LocalServer._chainLightning）——
PetalFX.register('lightning', {});

// —— Sponge：装备即生效（减半生命 + 伤害债务，Player.recompute/_tickDebt/hurt 处理）——
PetalFX.register('sponge', {});

// —— Coral：一卡多体，碎裂成多块不完整小实体（1 → 2 → 4 块，最多分裂 2 次）——
// 分裂/换代状态由 Player._coralStage / _coralBreak 管理；这里只按阶段缩放伤害
// （每级 ×ratio：0 完整 1× / 1 两块 0.5× / 2 四块 0.25×）。
PetalFX.register('coral', {
  damage(ctx, mob, baseDamage) {
    const b = ctx.petal;
    const stage = (b && b.coralStage) || 0;
    if (!stage) return baseDamage;
    const ratio = (ctx.type && ctx.type.coralSplit && ctx.type.coralSplit.ratio) || 0.5;
    return baseDamage * Math.pow(ratio, stage);
  }
});

// —— Fang：造成伤害的 damageHealed 比例转治疗（combat 接触结算里调用 p._healBy）——
PetalFX.register('fang', {});

// —— Pearl：投掷回拉（tether 由 Player._syncPetals 飞行分支处理）——
PetalFX.register('pearl', {});

// —— Shell（花瓣）：加载完成后给自身（及附近友方，简化：仅自身）加临时护盾，然后重新装填 ——
PetalFX.register('shell', {
  passive: true,
  tick(ctx, dt) {
    const b = ctx.petal, p = ctx.player, st = ctx.stats || {};
    if (!b || !p || b.shieldGiven) return;
    const act = ((st.activationTicks != null) ? st.activationTicks : 38) * TICK_DT;
    if ((b.age || 0) < act) return;
    const add = st.shield || 0;
    if (!(add > 0)) return;
    b.shieldGiven = true;
    const grant = (pl) => {
      if (!pl || pl.dead) return;
      pl.shield = Math.min(pl.maxHp, (pl.shield || 0) + add);
    };
    grant(p);
    // 附近同阵营友方（仅服务端有玩家列表；客户端预测只给自己，服务端权威会同步其他人的盾）
    const cfg = PetalFX.trait(ctx.type, 'shieldGrant') || {};
    const R = cfg.radius || 600;
    const srv = p._srv;
    if (srv && srv.sessions) {
      for (const s2 of srv.sessions.values()) {
        const q = s2.player;
        if (!q || q === p || q.dead || s2.detachedAt) continue;
        if (typeof sameFaction === 'function' && !sameFaction(q, p)) continue;
        const dx = q.x - p.x, dy = q.y - p.y;
        if (dx * dx + dy * dy <= R * R) grant(q);
      }
    }
    ctx.consumePetal();
  }
});

// —— Magnet：拾取范围加成（Player.recompute 累加 pickupBonus）——
PetalFX.register('magnet', {});

// —— Starfish（花瓣）：低于 healBelow 血量比例时回血（Player._tickHealStance 处理）——
PetalFX.register('starfish', {});

// —— Salt：反弹伤害（combat 玩家受击前 _saltReflect 处理）——
PetalFX.register('salt', {});

// —— Conch：被击碎时给护盾 ——
PetalFX.register('conch', {
  pop(ctx) {
    const p = ctx.player, st = ctx.stats || {};
    const add = st.shield || 0;
    if (!p || !(add > 0)) return false;
    p.shield = Math.min(p.maxHp, (p.shield || 0) + add);
    return true;
  }
});

// —— Dead Leaf：花瓣血量加成 + 装填惩罚（Player.recompute 处理）——
PetalFX.register('dead_leaf', {});

// —— Dahlia：3 颗迷你玫瑰（同 Rose 的贴脸回血，每颗按自身 heal 各自结算）——
PetalFX.register('dahlia', {
  // 官方 38.svg 是 3 朵同款迷你玫瑰（每朵 = 底色圆 + 高光圆两条 path）：只保留第 1 朵，
  // 由 FORMATION_LAYOUTS.dahlia 按官方实测位置排回三角（卡面与实体同一份素材/布局）。
  artVariant(svgId, txt) {
    return (String(svgId) === '38') ? keepSvgPaths(txt, [0, 1]) : null;
  },
  detect(ctx) {
    const b = ctx.petal;
    const waitT = ((ctx.stats && ctx.stats.activationTicks) || 38) * TICK_DT;
    const waited = (b.age || 0) >= waitT;
    const p = ctx.player;
    const canOverheal = (typeof p.overhealRate === 'function') && p.overhealRate() > 0;
    return waited && ctx.popped() && (ctx.stats.heal || 0) > 0 && (p.hp < p.maxHp || canOverheal);
  },
  start(ctx) {
    ctx.petal.fxState = { t: 0, vx: 0, vy: 0 };
  },
  update(ctx, dt) {
    const s = ctx.petal.fxState;
    s.t += dt;
    const p = ctx.player;
    const px = ctx.petal.x, py = ctx.petal.y;
    const dx = p.x - px, dy = p.y - py;
    const dist = Math.hypot(dx, dy) || 1e-6;
    const PULL = 1600;
    s.vx += (dx / dist) * PULL * dt;
    s.vy += (dy / dist) * PULL * dt;
    const damp = Math.exp(-2.6 * dt);
    s.vx *= damp; s.vy *= damp;
    ctx.petal.x += s.vx * dt;
    ctx.petal.y += s.vy * dt;
    if (dist <= (p.r || 0) + 4 || s.t >= 1.5) {
      const got = ctx.heal(ctx.stats.heal);
      if (got > 0) {
        ctx.floatText(String(Math.round(got)), HEAL_TEXT_COLOR, p.x, p.y - (p.r || 0) - 6);
      }
      ctx.consumePetal();
      return true;
    }
    return false;
  }
});

// —— Jungle 其余花瓣：能力字段驱动的注册占位（Root/GoldenLeaf/Rubber 在 Player.recompute；
//    Bur/Iris/Grapes 在 combat 命中；Cotton/Rubber 吸收在 Player._absorbByPetal；
//    Monstera 放置型（detachAfter，类似 Pollen）在 combat._monsteraTick 按落点位置治疗；
//    Bulb 在 combat 吸引；Battery 在 jungle._batteryTrigger；
//    Blood Stinger 自伤在 _spawnPetalBody；Yin Yang 在 Player._syncPetals）——
PetalFX.register('root', {});
PetalFX.register('golden_leaf', {});
PetalFX.register('bur', {});
PetalFX.register('cotton', {});
PetalFX.register('monstera', {});
PetalFX.register('battery', {});
PetalFX.register('blood_stinger', {});
PetalFX.register('iris', {});
// Grapes：官方 10.svg 是 4 颗同款葡萄（每颗 = 底色圆 + 高光圆两条 path）：只保留第 1 颗，
// 由 FORMATION_LAYOUTS.grapes 按官方实测菱形排回原样。
PetalFX.register('grapes', {
  artVariant(svgId, txt) {
    return (String(svgId) === '10') ? keepSvgPaths(txt, [0, 1]) : null;
  }
});
PetalFX.register('yin_yang', {});
PetalFX.register('rubber', {});

// ============================================================================
// Sewers 花瓣（Poo / Bulb / Rubber / Battery / Dust / Clay / Talisman / Lotus）
// ============================================================================
// —— Poo：缩小生物对玩家的仇恨距离（Player.update 计算 aggroRangeMul；不叠加、仅存活生效）——
PetalFX.register('poo', {});

// —— Bulb：吸引附近中立/敌对生物（combat.js 的仇恨块处理；Moth 等被动但可挑衅生物也吃）——
// 视觉：周围一圈半透明黄色光圈，半径微微脉动（纯色填充、无渐变）；世界实体与 live 卡面共用。
function drawBulbGlow(ctx2d, cx, cy, R, t) {
  const pulse = 1 + Math.sin(t * 2.4) * 0.07;
  ctx2d.save();
  ctx2d.globalAlpha = 0.28;
  ctx2d.fillStyle = '#ffe51c';
  ctx2d.beginPath();
  ctx2d.arc(cx, cy, R * pulse, 0, TAU);
  ctx2d.fill();
  ctx2d.restore();
}
PetalFX.register('bulb', {
  skipSprite: true,
  overlayAnimated: true,
  drawBody(ctx2d, body, size, rot) {
    const svg = (body && body.card && body.card.type) ? String(body.card.type.svg) : '55';
    const cv = (typeof CardRenderer !== 'undefined' && CardRenderer.artCanvas)
      ? CardRenderer.artCanvas(svg, 128) : null;
    drawBulbGlow(ctx2d, 0, 0, size * 0.70, body.age || 0);
    if (cv) drawPetalArt(ctx2d, cv, size, 0, 0, 0, 1, null);
    return true;
  },
  artOverlay(ctx2d, svgId, look, box) {
    if (!box) return false;
    const svg = String(svgId);
    const cv = (typeof CardRenderer !== 'undefined' && CardRenderer.artCanvas)
      ? CardRenderer.artCanvas(svg, 128) : null;
    if (!cv) return true;
    let f = 0.82;
    const win = CardRenderer.artWindow ? CardRenderer.artWindow(svg) : null;
    const cb = CardRenderer.contentBox ? CardRenderer.contentBox(svg) : null;
    if (win && cb && win[2] > 0) f = Math.max(cb[2], cb[3]) / win[2];
    const S = Math.min(box.w, box.h) * f;
    const t = ((typeof performance !== 'undefined') ? performance.now() : Date.now()) / 1000;
    const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
    drawBulbGlow(ctx2d, cx, cy, S * 0.70, t);
    ctx2d.save();
    ctx2d.imageSmoothingQuality = 'high';
    ctx2d.drawImage(cv, cx - S / 2, cy - S / 2, S, S);
    ctx2d.restore();
    return true;
  }
});

// —— Rubber：增加受到的击退（Player.recompute 的 knockbackMul）+ 吸收闪电（_absorbByPetal）——
PetalFX.register('rubber', {});

// —— Battery：体伤触发放电（combat._batteryTrigger；充能次数由实体 chargesLeft 记录）——
PetalFX.register('battery', {});

// —— Dust：3 粒子多体；中性/防御聚成一簇（Sand 式），进攻（reach）散成弧（Light 式）。
// 布局/轨道位由 Player._syncPetals 的 dustSpread 动态选择，这里不额外改位置。
// 官方 111.svg 是 3 颗正六边形（旋转对称，60° 步进完全相同）：只保留第 1 颗，
// 由 FORMATION_LAYOUTS.dust 按官方实测三角排回原样。
PetalFX.register('dust', {
  artVariant(svgId, txt) {
    return (String(svgId) === '111') ? keepSvgPaths(txt, [0]) : null;
  }
});

// —— Clay：随【玩家移动距离】成长（与官方 wiki 一致：按花朵本体位移累计，速度增益会加快成长；
//    伤害最高 20× 基础、碰撞半径最大 30；达上限距离 = (30-PETAL_R)/0.025）。
//    卡面与 Tomato 同一套动态成长（skipSprite + artOverlay 按 growK 实时放大）。
PetalFX.register('clay', {
  passive: true,
  tick(ctx, dt) {
    const b = ctx.petal, p = ctx.player, st = ctx.stats || {};
    if (!b || !p) return;
    if (b._clayGen !== (b.gen | 0) || b.age < 0.05 || b._clayPX == null) {
      b._clayGen = b.gen | 0;
      b.clayTravel = 0;
      b._clayPX = p.x; b._clayPY = p.y;
    }
    const dx = p.x - b._clayPX, dy = p.y - b._clayPY;
    b._clayPX = p.x; b._clayPY = p.y;
    const moved = Math.hypot(dx, dy);
    if (moved > 0 && moved < 200) b.clayTravel = (b.clayTravel || 0) + moved;   // 传送大跳不计
    const baseR = (typeof PETAL_R === 'number') ? PETAL_R : 16;
    const maxR = 30;
    const travel = b.clayTravel || 0;
    const rad = Math.min(maxR, baseR + travel * 0.025);
    b.cr = rad;
    const maxMul = (st.damageRangeMax > 0 && st.damageRange > 0) ? (st.damageRangeMax / st.damageRange) : 20;
    const maxTravel = Math.max(1, (maxR - baseR) / 0.025);
    const k = Math.min(1, travel / maxTravel);
    b.clayMul = 1 + (maxMul - 1) * k;
    // 视觉同步放大（与 Tomato 同一个 growK 口径：artSize = size × (1 + 1.2·growK)）
    const scale = rad / baseR;
    b.growK = Math.max(0, (scale - 1) / 1.2);
  },
  damage(ctx, mob, baseDamage) {
    const b = ctx.petal;
    return baseDamage * ((b && b.clayMul > 0) ? b.clayMul : 1);
  },
  skipSprite: true,
  overlayAnimated: true,
  artOverlay(ctx2d, svgId, look, box, card) {
    return drawGrowOverlay(ctx2d, svgId, box, card);
  }
});

// —— Talisman：花朵闪避（Player.recompute 计算 evasion，Player.hurt 判定并弹白字）——
PetalFX.register('talisman', {});

// —— Lotus：每秒毒伤减免（Player.recompute 计算 poisonResist，Player._tickPoison 扣减）——
PetalFX.register('lotus', {});
