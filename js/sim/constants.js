// sim/constants.js — 模拟层常量与纯规则（无 DOM，可在 Node 加载）
'use strict';

// ---------------- 阵营（faction）----------------
// 一个数字，实体上的 `e.faction`。规则只有一条：【同阵营互不影响，不同阵营才结算】。
// 伤害（_hitMob / p.hurt）、仇恨（Mob.noteThreat）、选目标（Mob._pickTarget）、
// 花瓣与召唤物的接触结算全部按它判定，没有第二套。
//   · 0 = 玩家侧：花朵本体、花瓣、召唤物（Ant Egg 孵出来的那些）
//   · 1 = 野生：地图生成表刷出来的普通生物，以及它们自己的附属实体（尾针、花粉…）
//   · 2+ = 生成区 `team` 属性指定的阵营（garden 的 mobs2 机械区 = 2）
// 阵营 > 1 的生物【既打玩家也打野生生物】，所以以后机械区实装后会和普通生物内讧。
// 数值可以随便加，只要求"同一个数字 = 同一伙"。
const FACTION = { PLAYER: 0, WILD: 1 };

// 实体所属阵营（没写 = 野生）。任何读阵营的地方都走这个函数，
// 不要各自写 `e.faction || 1` —— 那样 0（玩家侧）会被当成假值吞掉。
function factionOf(e) {
  const f = (e && e.faction != null) ? e.faction : FACTION.WILD;
  return (typeof f === 'number' && isFinite(f)) ? f : FACTION.WILD;
}

// 是不是一伙的（同阵营不结算伤害、不记仇恨、不选为目标）
function sameFaction(a, b) {
  return factionOf(a) === factionOf(b);
}

const SPEED_SCALE = 5;

// 玩家基础最大移速（生物仇恨追击速度以此为基准）
const PLAYER_BASE_SPEED = 232 * SPEED_SCALE * 0.2;
// ---- 生物移动速度口径（全部以"玩家默认最高速度"为基准）----
const MOB_CHASE_MULT = 0.90;          // 通用追击速度 = 0.90×（瓢虫及默认追击）
const MOB_WANDER_MULT = 0.95;         // 游荡速度的基准倍率（与追击解耦，保持原有游荡手感）
const MOB_WANDER_RANGE = [0.3, 0.5];  // 游荡速度 = 基准 ×(0.3~0.5) 随机
const MOB_WANDER_SCALE = 0.75;        // 游荡速度在基础值上再打 0.75 折（全生物统一）
// 蜘蛛（aggressive）：追击 1.10× 玩家最高速；游荡 = 追击 × 0.9（不是通用那套随机慢走）
const SPIDER_CHASE_K = 1.10;
const SPIDER_WANDER_K = 0.90;
// Bumble Bee（被动）：S 形游荡、没有停顿；游荡速度 = 1.5× 玩家默认最高移速
const BUMBLE_SPEED_K = 1.05;   // 1.5 × 0.7
const BUMBLE_POLLEN_EVERY = 0.6;      // 每 0.6s 在尾部生一颗 Pollen
// 召唤物的统一体型稀有度：所有召唤物都按【epic 生物大小】画，与蛋/卡的稀有度无关。
// 以前是按卡的稀有度取 MOB_DIAM：低稀有度的蛋召出比花还小的蚂蚁、高稀有度又大得离谱。
const SUMMON_SIZE_RARITY = 'epic';
// 全场 Pollen 上限（颗）。Pollen 是完整 Mob（有自己的目标筛选、快照、绘制），
// 没有上限时一波熊蜂能把同屏实体数翻几倍 —— 这是蜜蜂类掉帧的主要来源。
// 到上限后熊蜂继续飞，只是不再产新的；旧的到寿命（或被打掉）就腾出名额。
const POLLEN_MAX = 48;
// Hornet：完全转向后停住、把尾部实体尾针稳稳对准玩家的时间（秒）
const HORNET_AIM_HOLD = 0.3;
// Hornet 射击距离系数
const HORNET_RANGE_K = 1.5;
// Hornet 尾针飞行速度 = 该倍率 × 玩家基础移速。
// 发射（js/mob-fx.js 的 hornet step）与预判（hornetAimPoint）必须用同一个值：
// 两处一旦不一致，预判的飞行时间就与实际飞行时间不同，瞄准点必然偏。
const HORNET_MISSILE_SPEED_K = 1.3;
// Hornet 尾针的位置与画幅由 11.svg 的 getBBox() 推导：
//   整体内容框  (9.47, 9.47) 90.13 × 90.13   -> 裁剪窗口边长 W = 90.13，其中心 (54.535,54.535)
//   身体 #ffd363 (33.27,33.27) 55.24 × 55.24   -> 身体中心 (60.89, 60.89)，半径 27.62
//   尾针 path0/1 (72.74,72.74) 26.87 × 26.87   -> 尾针中心 (86.17, 86.17)
//
// 【关键】贴图中心 ≠ 身体中心，两者差 (6.355, 6.355) = 8.99 单位。
// 尾针应该在"身体中心"外侧，所以偏移要用【身体中心 -> 尾针中心】：
//     Δ = (86.17-60.89, 86.17-60.89) = (25.28, 25.28)，模长 35.75，方向 45°（正后方）
//     归一化到 drawSize（drawSize 覆盖整个窗口 W）：
//     OFF  = 35.75 / 90.13 = 0.3967
//     SIZE = 26.87 / 90.13 = 0.2982
// 【尖端对齐法】：尾针画的是 9.svg 的三角形，它有 stroke(7.143) 外扩，
// "画布中心 -> 尖端"的距离并不是 0，必须把它减掉才是尾针【中心】应放的位置：
//   · 11.svg：尖端(含小圆头 99.6) 相对贴图中心 = (99.6-54.535) = 45.1 单位
//              × drawSize/90.13 = 0.500 × drawSize —— 这是尖端该在的地方
//   · 9.svg：尖端(57.3,39.5) 相对其内容窗口中心 (55,55) = 15.7 单位，
//            窗口 38.2 -> 画进 size 画布后 = 15.7/38.2 × SIZE = 0.411 × SIZE
//   ⇒ 中心偏移 OFF = 0.500×drawSize − 0.411×(0.2982×drawSize) = 0.377×drawSize
// 这样 9.svg 画出来的尖端正好落在原图尖端的位置（像素实测 33px→27px 对齐）。
// 运行时 prepareAssets 从 11.svg（尾针 bbox）与 9.svg（尖端）解析，
// 存到 MobFX.hornetTail / missileTipBack，素材变化会自动跟随。
// 生物贴图的有效图形占比：SpriteStore 用固定裁剪框（不是内容包围盒），
// 花瓣素材的内容只占画布约 30%。需要"看起来一样大"的地方（Pollen）按它反算。
const MOB_ART_FILL = 0.30;
// ---- 视野 / 脱战 ----
// 生物的"看见"= 距离 ≤ 视野半径 且 两点之间没有墙。
// 看不见的目标会被【暂时忽略】（仇恨仍记账，等重新看见才会继续追）——
// 所以贴着墙、卡住拐角就能甩掉仇恨。
const MOB_SIGHT_R = 1200;             // 基础视野半径（px）
// 被"看不见的敌人"偷袭（自己当前也没在追人）时：以追击速度沿反方向逃开的距离（px）
const MOB_FLEE_DIST = 320;
// 蜜蜂的追击倍率 / 游荡倍率 / S 型开关已迁到数据表（data.js 的 MOB_TRAITS），
// 行为层只读 type.chaseMult / type.wanderFactor / type.sPath，不再按 slug 判断。
const BEE_S_AMP = 0.62;               // 摆头幅度（弧度 ≈ 35°）
const BEE_S_HZ = 0.85;                // Common 蜜蜂的摆头频率（Hz）
// 蜜蜂 S 型的【稀有度渐变】：稀有度越高越"沉稳" —— 摆幅越小、单个 S 越长（越接近直线行走）。
// Common -> Eternal 线性插值，终点的要求：
//   Eternal 单个 "S" 的弧度 = Common 的 0.2 倍；长度 = Common 的 2 倍（=> 频率 = 1/2）。
const BEE_S_AMP_MIN_K = 0.2;          // Eternal 摆幅 / Common 摆幅
const BEE_S_LEN_MAX_K = 2.0;          // Eternal 单个 S 长度 / Common 长度
// 花瓣实体的绘制尺寸（与 draw() 里的 size 必须同一套，阵型偏移要用它换算）
const PETAL_ENT_SIZE = 15 * 0.9;      // 13.5：花瓣视觉缩至原 0.9
const PEAS_FLIGHT_TICKS = 50;         // Peas 喷射后的存活时长：2s × 25 = 50 ticks
// 蜈蚣（多节生物）的移速不在这里定：由它自己的 AI 定义（js/ai.js 的 centipede.init）
// 从基础 wanderSpeed 推出 0.65×，并记录 _centSpeedCap 供引擎做硬上限。
// 新增物种的移速口径同理 —— 写在各自 AI 的 init 里，不再往这张常量表里堆特判。
// 主角【标准】半径（不含 Soil 之类的额外半径）。
// 主角标准半径（未含 Soil 加成的基准）。花瓣轨道半径按 Player.r（当前实际半径）算，
// 让花瓣到主角【边缘】的距离保持设计比例：本体变大时花瓣跟着边缘一起外移。
const PLAYER_R_STD = 22 * 0.6;        // ≈13.2
// 花瓣【自转】：独立于公转（绕主角的轨道运动），从实体加载好那一刻起持续、缓慢地转。
// 绘制朝向 = 公转朝向(阵型基准) + 自转；普通花瓣则完全用自转（不再由轨道位置反推）。
// 【默认口径】「公转 + 自转 = PETAL_SELF_TURN_TICKS 一圈」（用户口径：3 秒 = 75 ticks）。
// 这是【所有没声明 selfSpin 的花瓣】的默认自转；声明了 selfSpin 的（Wing = 每秒 2 圈）用它。
// 绘制角 = 公转角(drawRot) + selfRot，所以 selfRate 要减去公转角速度，
// 两者叠加后才是玩家看到的那一圈。
// 每片花瓣在生成那一刻算出并固定 b.selfRate，之后改变公转（/rot-speed、Faster）
// 不会反过来修改它。
// 不同花瓣要不同的自转速度时，在它的注册项/数据里声明 selfSpin（rad/s，优先于上式）；
// orientOutward（Missile）与落位实体（Wax）不走默认自转。
const PETAL_SELF_TURN_TICKS = 75;     // 一圈 75 ticks（= 3 秒 × 25）；单位是 tick，不是秒
const PETAL_SELF_SPIN = 0.9;          // 兜底自转速度（rad/s，仅当上面的 tick 数非法时）
// 实体重量按【横截面积(直径²)】换算：直径差 N 倍 -> 重量差 N² 倍。
// 例：super 直径约为 common 的 ~11 倍 -> ~121 倍重（用户要求面积而非线性）。
// 障碍型生物 ×5；花朵本体 = unusual 重量；花瓣 = 对应稀有度重量。
// MOB_DIAM/MOB_DIAM_BASE 在文件后段定义，这里用函数惰性取用（调用发生在实体构造期，晚于其定义）。
function rarityWeight(rarity) {
  const d = MOB_DIAM[rarity] || MOB_DIAM_BASE;
  return Math.pow(d / MOB_DIAM.common, 2);
}
// ---- 花瓣在【击退引擎】里的物理重量 ----
// 按花瓣【自己的稀有度】取（rarityWeight），再乘一个归一常数（"legendary 档份额"），
// 使 legendary 花瓣的重量与旧口径完全一致。
// 【曾经的错误】这里写死 rarityWeight('legendary') 并丢掉参数 —— 于是 common 花瓣与
// eternal 花瓣的击退**完全一样**（用户 2026-12：「我说的是同级花瓣打生物」）。
const PETAL_KB_WEIGHT_SHARE_LEGENDARY = 0.5 * Math.pow(0.05 / 0.5, 4 / 8);
function petalKnockbackWeight(rarity) {
  return rarityWeight(rarity || 'common') * PETAL_KB_WEIGHT_SHARE_LEGENDARY;
}
// ---- 装备型饰品（accessory）的版面 ----
// 统一在"本体半径 R"上取比例：尺寸 / 上浮距离（头顶）/ 再往下压的距离（占自身尺寸）。
// 世界里画饰品、以及任何需要复用这套版面的地方都读这里，避免各处再写一份魔法数。
// 饰品眼眶再缩 0.8 倍：0.624 × 0.8 = 0.4992（眼珠不跟着缩，见 petal-effects.js 的 PUPIL_*）
const ACC_ART_SIZE_K = 0.4992;
const ACC_ART_LIFT_K = 0.95;    // 头顶高度 = R × 0.95
const ACC_ART_DROP_K = 0.65;    // 再往下移 = 自身尺寸 × 0.65（0.5 落在额头，再下压 0.15 高度）

// ---- 本体皮肤饰品（starowo）----
// 装备后主角色的【内部】换成贴图：贴图的最大内接圆 = 本体圆，描边改成这个粉色。
// 所有稀有度共用同一个颜色/尺寸 —— 用户口径是"不同等级无效果区别"。
const BODY_SKIN_RING = '#ff7ab8';

// ---- 召唤物底部光环（纯表现，只在客户端画）----
// 用来一眼分辨"这是我召唤的"。金色半透明、粗细缓慢起伏、半径随等级略增。
const SUMMON_HALO_COLOR = '#ffd24a';
const SUMMON_HALO_ALPHA = 0.34;
const SUMMON_HALO_R_K = 1.5;        // 光环半径 = 本体 r × 该值
const SUMMON_HALO_LEVEL_K = 0.03;   // 每级 +3%
const SUMMON_HALO_LEVEL_MAX = 0.6;  // 最多 +60%（高等级不会变成一个大圈）
// 实体推挤的恢复系数（0=不弹，1=完全弹性）：低值主要表现为"推挤/阻力"而非弹飞
const PUSH_RESTITUTION = 0.2;

// ---- 行走碰撞箱（只用于【与墙体/禁行地形】的碰撞）----
// 伤害结算、被玩家推动、花瓣命中判定全部继续用 Mob.r（等面积圆）与 Mob.shape（SVG 轮廓），
// 这里只是一套独立的"走路箱"。上限 = 1 格瓦片 0.9 倍正方形的【内接圆】：
//   边长 0.9×瓦片 = 259.2px，内接圆半径 = 129.6px。
// 于是无论生物多大，走路箱都塞得进 1 格瓦片宽的通道（0.9 格宽的箱子 + 两侧各 0.05 格余量）。
const MOB_WALK_LIMIT_R = 0.45 * ((typeof GARDEN_TILE === 'number') ? GARDEN_TILE : 288);
// 追击寻路时向前探路的距离（px）：至少一个瓦片，让 AI 能"看见"下一个格口再决定拐弯
const MOB_WALK_LOOKAHEAD = ((typeof GARDEN_TILE === 'number') ? GARDEN_TILE : 288) * 0.9;
// 探路的扇形档位（弧度）：直行不通时左右各扫 15°/30°/…/90°
const MOB_WALK_STEP_A = Math.PI / 12;

// 花朵本体数值（体伤 / 血量 / 受击保护）。集中在此，避免散落的魔法数。
// wiki 口径（Flower / Levels）：
//   · Lv1 基础：200 生命、25 体伤；
//   · 每升一级，基础生命与基础体伤都 ×1.0565（同一成长系数）；
//   · 2025-12-15 平衡更新后成长在 54 级封顶（此前为 75 级封顶）——
//     即 Lv≥54 时按 Lv54 的数值（200×1.0565^53 / 25×1.0565^53），再升级不再提升。
const FLOWER_BASE_HP     = 200;   // Lv1 花朵基础血量（装备花瓣不再额外增加 maxHp）
const FLOWER_BODY_DMG    = 25;    // Lv1 花朵本体伤害（体伤）基础值
const FLOWER_LEVEL_GROWTH = 1.0565;        // 每级基础生命/体伤的成长倍率
const FLOWER_LEVEL_STAT_CAP = 54;          // 成长封顶等级（达到该级后不再增长）
// 等级 -> 成长倍率（1 级 = 1）：唯一入口，客户端与服务端共用同一份公式。
function flowerLevelStatK(level) {
  const lv = Math.max(1, Math.min(FLOWER_LEVEL_STAT_CAP, Math.floor(Number(level) || 1)));
  return Math.pow(FLOWER_LEVEL_GROWTH, lv - 1);
}
function flowerBaseHpForLevel(level) {
  return FLOWER_BASE_HP * flowerLevelStatK(level);
}
function flowerBodyDmgForLevel(level) {
  return FLOWER_BODY_DMG * flowerLevelStatK(level);
}
// 受伤后的无敌帧：只挡掉「同一 tick 里多只生物同时命中」的双扣，
// 不改变战斗本身每 tick 结算的节奏（体伤/接触伤害都是每 tick 正常结算）。
const FLOWER_HURT_INVULN = 0.2;
// 场地型实体（Web 的网）给站在上面的实体刷状态的间隔：略大于一次 tick，
// 这样"离开网之后大约这么久自然解除"，不会一走出来就瞬间失效、也不会残留。
// 场地状态（蛛网减速）每次刷新给的时长：0.25s × 25 = 6 ticks
const STATUS_FIELD_REFRESH_TICKS = 6;
// 濒死晕影的起始血量比例：≤ 这个值屏幕四周开始出现暗角，越低越浓，死亡时最大。
const LOW_HP_RATIO = 0.40;
// 濒死晕影的最大不透明度（血量 0 / 死亡时）。层内阴影的浓度写在 CSS 里，
// 这个值只压整体强度：太小看不清、太大会挡住视线，0.62 是"压暗但不瞎"的档位。
const LOW_HP_VIG_MAX_OPACITY = 0.62;
// Legend+ 蜘蛛的自铺蛛网：每 SPIDER_WEB_EVERY_TICKS 在原地铺一张，SPIDER_WEB_DUR_TICKS 后消失。
// 网的存在时间到了【不是凭空消失】，而是走通用退场（见 sim/exit.js 的 EntityFX）。
// 网的半径按蜘蛛稀有度取 Web 花瓣同档的 radius（见 LocalServer._fieldTick）。
const SPIDER_WEB_EVERY_TICKS = 38;     // 1.5s × 25 = 37.5 -> 38
const SPIDER_WEB_DUR_TICKS = 125;      // 5s × 25

// ============================================================================
// 【时间单位：tick —— 引擎里唯一允许的计数方式】
//   1 tick = 1 / TICK_HZ 秒，TICK_HZ = 25。
//   tick 与【服务端 step 强绑定】：LocalServer.step() 跑一次 = 1 tick，
//   战斗结算 / 快照 / 生物 AI / 状态时长 / 冷却 全部按 tick 计数。
//   规则：
//     · 任何"多久一次 / 持续多久 / 冷却多长"的数值，一律写成【整数 tick】，
//       常量名以 _TICKS 结尾（例：3 秒一圈 = 75 ticks）；
//     · 只有参与物理积分（dt 是秒）的那一刻才乘 TICK_DT 换算，
//       换算点越少越好，且必须就地注明"这里把 tick 换成秒"；
//     · 新增计时器请直接数 tick（`t += 1` 每 step 一次），不要再累加 dt。
//   TICK_HZ 是唯一来源：SNAP_HZ / SNAP_DT 是它的别名（同一个 tick，不是第二种单位）。
// ============================================================================
const TICK_HZ = 25;
const TICK_DT = 1 / TICK_HZ;
// 【快照降频】模拟仍按 tick 跑（战斗结算就是 tick），但【下行快照】每 N 个 tick 发一次：
//   部署到真机上 25Hz × 每份几 KB 的帧数太多（DevTools 里一屏全是 Binary message），
//   而客户端本来就是【在两份快照之间插值】，降到 12.5Hz 观感差别很小、发包量和
//   服务端序列化 CPU 直接减半。改这一条就同时改了：服务端发帧节奏、本地模拟的发帧节奏、
//   花瓣/远端玩家插值的滞后量（NET_PETAL_LAG = SNAP_DT）、以及"多久没快照算脱节"的基准。
const SNAP_EVERY_TICKS = 2;            // 2 tick = 12.5Hz；改成 3 就是 8.3Hz
const SNAP_HZ = TICK_HZ / SNAP_EVERY_TICKS;
const SNAP_DT = 1 / SNAP_HZ;
// 掉线保留时长：WS 断开后会话先不销毁，客户端带着旧 id 重连可原地接上。
// 超过这个时间没回来才算真的离开（服务端 removeSession）。
const DETACH_GRACE_TICKS = 750;        // 30s × 25

// 掉落展示与服务端认领共用一份稀有度寿命表。有限值均为模拟 tick；
// super / eternal 按原有口径永久有效，由服务端认领容量上限约束资源占用。
const DROP_LIFETIME_TICKS = {
  common: 750, unusual: 1500, rare: 2250, epic: 3000, legendary: 3750,
  mythic: 4500, ultra: 5250, super: Infinity, eternal: Infinity
};
// 拾取时允许的最大距离（比客户端判定半径略宽松，容忍位置插值误差）。
const DROP_PICK_RANGE = 140;
// 认领距离容差（px）：客户端把多张掉落物围绕【死亡点】散开（最多 DROP_SIZE×4=144），
// 还会把 120px 内的同类卡叠成同一张（各 id 的认领点仍是各自的死亡点），
// 而客户端是按【卡面位置】触发拾取的、服务端认领点只有死亡点坐标。
// 少了这份容差，靠外的卡必然出现"客户端已吸、服务端判过远"→ retryable → 拾取无法确认。
const DROP_CLAIM_PAD = 260;
// 掉落分发门槛（防"躺赢"与"资源不够分"）：每个玩家【各自】掷一份，
// 但只有【造成伤害 ≥ 生物最大血量的 3%】且【在伤害榜前 20 名】的玩家才分得到。
const DROP_MIN_DMG_RATIO = 0.03;
const DROP_TOP_N = 20;

// ---- 客户端断线判定（毫秒）----
// 【例外说明】这三条是【墙钟】超时（判断"多久没收到网络包"），不是模拟时间，
// 所以用毫秒而不是 tick —— tick 只在模拟/服务端时间轴上计数。
// 多久收不到快照算"脱节"（25Hz 下 1.2s = 30 份，绝不误报）
const NET_LOST_MS = 1200;
// 脱节超过这么久：强制换一条连接（普通 resync 只在 socket 已死时才重连）
const NET_FORCE_MS = 6000;
// 再久就放弃，回开始界面重新 Connecting -> Ready
const NET_GIVEUP_MS = 25000;

// 花瓣位置插值的【渲染延迟】。
// 客户端总是渲染"上一份快照到这一份快照之间"的位置：k 严格落在 [0,1]，
// 不外推就不会冲过头再被拉回（那正是"花瓣一直抖、像低刷新率"的根因）。
// 【必须正好一份间隔】：延迟 <1 份会在两份快照之间"提前停住"，
// 延迟 >1 份会让 rt 落到上一份之前、k 恒为 0（整段卡住等快照，实测 2 份时 25% 的步数是 0 位移）。
// 时间基准是【模拟时钟 simT】而不是 performance.now()：同一渲染帧里连跑 2 步时
// 墙钟完全相同，插值不会前进 —— 一半步数 0 位移、下一帧补两步，就是"一抖一抖"。
// 代价只有 40ms 的相位延迟 —— 绕圈的花瓣完全看不出来。
const NET_PETAL_LAG = SNAP_DT;

// ---- 大招（Super / Eternal 专属）----
// "1000 tick" = 40 秒（25 tick/s，见 SNAP_DT）。
// 大招冷却（tick）：每隔 1000~1500 tick 放一次大招（= 40~60 秒）。
const MOB_ULT_COOLDOWN_TICKS = [1000, 1500];
// 大招期间腿的摆动速率（步态 px/s）：蜘蛛原地自转时腿也要摆，
// 但它不走位（步态不会自然推进），所以按固定速率补。
const MOB_ULT_GAIT_RATE = 120;
// 蜘蛛大招：自转速度 = 3 秒 2 圈 -> rad/s；一共转 3 圈（因此整个大招约 4.5 秒）。
const SPIDER_ULT_TURNS_PER_SEC = 2 / 3;
const SPIDER_ULT_TURNS = 3;
// 蜘蛛大招产出的网：半径 = 同等级蛛网 × 2（Super 250 -> 500，Eternal 300 -> 600）。
const SPIDER_ULT_WEB_MUL = 2;
// 碰撞反弹：被非己方实体打伤时，本体沿远离方向位移的距离（占主角直径的比例）。
const FLOWER_KNOCKBACK = 0.3;
// 反弹总位移在双方之间的分配比例 [玩家份额, 生物份额]（按稀有度查表，份额和恒为 1）。
// 稀有度越高体型越大、越"重"：common 基本是生物被弹开，super 则基本是玩家被弹开。
const KNOCKBACK_SHARE = {
  common: [0.15, 0.85], unusual: [0.25, 0.75], rare: [0.35, 0.65], epic: [0.45, 0.55],
  legendary: [0.55, 0.45], mythic: [0.65, 0.35], ultra: [0.75, 0.25], super: [0.85, 0.15],
  eternal: [0.92, 0.08]
};
// 反弹是「速度冲量 + 指数衰减」，不是瞬移：
//   施加时给一个初速度 v0 = 目标总位移 × KNOCKBACK_DECAY，随后每帧 damp 回 0，
//   位移对时间的积分正好收敛到目标总位移（∫v0·e^(-kt)dt = v0/k）。
// 观感上是"被撞得滑出去一小段再停住"，而不是"位置突然跳一下"。
const KNOCKBACK_DECAY = 12;
// 脱战距离：目标离自己超过【仇恨半径（sightR）× 该倍数】就取消追击，改选下一个有效目标或游荡。
// 仇恨表本身不清空 —— 目标回到范围内会自动继续追。
const MOB_DEAGGRO_K = 2;
// ---- 多节生物（刚性链）对击退的响应 ----
// 被粘合的体节位置由链解算给出，冲量如果只写进 kbX/kbY 就会被下一帧覆盖 ——
// 这正是"打蜈蚣中段几乎没反应"的原因。所以冲量分为两路：
//   ① 局部偏移（pushX/pushY）：本节相对轨迹槽位被顶开一点，再弹性回位；
//   ② 传给段首（CHAIN_KB_SHARE）：整条被推着动一下，身体自然跟着走。
// 局部偏移还会在链解算里沿相邻节扩散一次，于是"打中间、两边都跟着动"。
const CHAIN_KB_SHARE = 0.45;        // 冲量转给段首的比例（其余留作本节局部偏移）
const CHAIN_PUSH_MAX = 1.2;         // 单节局部偏移上限（× 节半径，防止穿进邻节）
const CHAIN_PUSH_RECOVER = 6;       // 局部偏移的弹性回位速率（1/s）

// 生物被击退的总位移硬上限（px）：不随稀有度 / 等级 / 装备变化。
// 曾经是 22.4（理论上限的 1/4）—— 那条上限把 low 档全压平了，用户嫌同级击退太少；
// 放到 50 之后 Heavy（×3）又被削平，所以现在提 80：普通花瓣同级 common→common 仍是 30.1px，
// Heavy 同级（rare→rare）69px、Heavy 打高一级（rare→epic）41.4px，都留得出量级差。
// 上限只用来挡极端叠乘（epic/heavy 打 common 这种 = 250px，会飞出去半个屏幕）。
const MOB_KB_MAX = 80;

// 施加反弹冲量：ux/uy 为单位方向，total 为希望的总位移（世界像素）
function applyKnockback(ent, ux, uy, total) {
  // 障碍型 / 无穷重量的实体不吃击退（数据表 MOB_TRAITS 声明 immovable）。
  if (!ent || ent.immovable || ent.noKnockback) return;
  // 生物（有 type.slug）统一钳到硬上限；玩家本体不吃这个上限。
  if (ent.type && ent.type.slug && total > MOB_KB_MAX) total = MOB_KB_MAX;
  const v = total * KNOCKBACK_DECAY;
  ent.kbX = (ent.kbX || 0) + ux * v;
  ent.kbY = (ent.kbY || 0) + uy * v;
  // 刚性链：本节动不了（位置由解算覆盖），把一部分冲量交给段首 ——
  // 「体节之间有物理连接」的落点就在这里，而不是在调用方按物种写分支。
  if (ent._chainLocked && CHAIN_KB_SHARE > 0) {
    let root = ent;
    for (let guard = 0; guard < 64; guard++) {
      if (!root._lead || root._lead.dead) break;
      root = root._lead;
    }
    if (root !== ent && !root.dead) {
      root.kbX = (root.kbX || 0) + ux * v * CHAIN_KB_SHARE;
      root.kbY = (root.kbY || 0) + uy * v * CHAIN_KB_SHARE;
    }
  }
}
// 每帧推进反弹速度衰减（实体 update 里调用）
function tickKnockback(ent, dt) {
  if (!ent.kbX && !ent.kbY) return;
  ent.kbX = damp(ent.kbX || 0, 0, KNOCKBACK_DECAY, dt);
  ent.kbY = damp(ent.kbY || 0, 0, KNOCKBACK_DECAY, dt);
  if (Math.abs(ent.kbX) < 1) ent.kbX = 0;   // 低于 1px/s 直接归零，避免长尾抖动
  if (Math.abs(ent.kbY) < 1) ent.kbY = 0;
}
// 出生无敌时长（秒）：开局 3 秒保护，配合光晕与金/白血条提示。
const FLOWER_SPAWN_INVULN = 3;
// 无敌光晕：每秒 2 个完整闪烁周期（4π/s），峰值 alpha 0.22 —— 很淡。
const INVULN_PULSE_HZ = 2;
const INVULN_PULSE_MAX = 0.22;
// 无敌血条配色（金色填充 + 白底）。
const INVULN_BAR_FILL = '#ffd75e';
const INVULN_BAR_BACK = '#ffffff';

// ---- 无敌模式（通用，非出生专属） ----
// 设计要点：内部按【绝对到期时间】记录每个来源，取最晚的到期时间作为当前无敌剩余。
// 这样"长无敌生效中又叠加一个短无敌"不会像普通倒计时那样被短的那个提前解除。
// 任何想获得无敌表现的东西（出生保护、受伤无敌帧、未来的无敌花瓣/技能）都调用同一接口：
//   InvulnFX.add(ent, 'petal:rose', 1.5)   // 来源名随意，同一来源重复 add 会覆盖而非叠加
//   InvulnFX.remove(ent, 'petal:rose')     // 提前撤销某个来源
// 视觉（光晕 / 金白血条）由持有 invuln 的实体自行按 invulnA 插值绘制，本模块只管时间。
const InvulnFX = {
  add(ent, src, dur) {
    if (!ent || dur <= 0) return;
    if (!ent.invulnSrc) ent.invulnSrc = {};
    ent.invulnSrc[src] = ent.clock + dur;      // 到期时刻 = 当前时刻 + 时长
    this.sync(ent);
  },
  remove(ent, src) {
    if (!ent || !ent.invulnSrc) return;
    if (!(src in ent.invulnSrc)) return;
    delete ent.invulnSrc[src];
    this.sync(ent);
  },
  // 重算 invuln（剩余秒数）与 invulnTotal（本段无敌的总时长，供淡入淡出取包络）
  sync(ent) {
    if (!ent) return;
    let latest = -Infinity;
    for (const k in ent.invulnSrc) if (ent.invulnSrc[k] > latest) latest = ent.invulnSrc[k];
    const left = Math.max(0, latest - ent.clock);
    // 本段总时长 = 进入本段时的剩余量（只增不减，整段结束才归零）。
    // (invulnTotal - invuln) 即距本段开始的时间，用于淡入包络。
    // 不能与上一帧的 ent.invuln 取 max：那会让 invulnTotal 只比 invuln 大一个 dt，
    // 包络恒为 dt/0.25，光晕被压到接近不可见。
    if (left > (ent.invulnTotal || 0)) ent.invulnTotal = left;
    ent.invuln = left;
    if (left <= 0) { ent.invulnSrc = {}; ent.invulnTotal = 0; }
  },
  // 每帧推进：clock 单调递增，过期来源自然失效
  tick(ent, dt) {
    if (!ent) return;
    ent.clock += dt;
    if (ent.invulnSrc) {
      let dirty = false;
      for (const k in ent.invulnSrc) if (ent.invulnSrc[k] <= ent.clock) { delete ent.invulnSrc[k]; dirty = true; }
      if (dirty || ent.invuln > 0) this.sync(ent);
    }
  }
};
// 花瓣物理参数
// 采用「弹簧 + 阻尼」：加速度 = K·(目标-位置) - D·速度 - D_REL·(速度-目标点速度)
//   · 回复力与距离成正比、速度无上限 —— 越远拉得越快，磁力吸附感
//   · 稳态跟随滞后 = |v目标|·D/K（奔跑时花瓣环整体落后玩家 v·D/K 像素）
//   · 阻尼比 ζ = (D + D_REL) / (2√(K·m))（m = PETAL_SPRING_MASS）决定"被推开之后晃几下"
const PETAL_SPRING_K  = 600;    // 回复刚度(1/s²)：越大回位越干脆（用户口径：花瓣要更弹）
// ---- 阻尼拆两份（用户口径 2026-12：「原来那个阻尼很好，唯一问题就是来回晃悠」）----
//   · D（= 7.5，原值不动）：对【世界速度】的阻尼 —— 决定跟手/拖尾，
//     稳态拖尾 = |v目标|·D/K（满速 232px/s 时实测 ~1px）。把它调大会"变肉"（用户已否掉 D=28）。
//   · D_REL（= 20）：只对【相对目标的晃动】的阻尼 —— 被撞开 / 被引力拽走之后
//     那个来回摆的自由响应靠它吃掉，稳态（v == v目标）时它一点力都不出，
//     所以【跟手感与原来完全一致】，只有晃动被掐掉。
// dev/_spring_sim.js（同一套方程逐步积分，世界坐标）实测：
//   纯绝对 7.5（原）：拖尾 -0.9px；撞开 25px 摆动 17.4→12.1→8.3→6.2→4.3→3.0→2.1→1.6px（1.4s 还在晃）；
//                        急停前冲 11.1px，之后 10.4→7.8→5.4→3.7→2.6→1.9→1.3
//   纯绝对 28（已否）：拖尾 7.0px（肉）；撞开 5.3→1.2
//   D 7.5 + D_REL 20：拖尾 -1.0px（= 原来）；撞开 5.5→1.3px（= 晃一次）；急停前冲 7.0px，之后 6.5→1.6
//   D 7.5 + D_REL 14：撞开 8.5→2.9（还看得出第二下）；D_REL 27：3.3px 一次（更僵）
// 【惯性只有这一个口径】：弹簧/阻尼/引力三项加速度共用 PETAL_SPRING_MASS。
const PETAL_SPRING_D  = 7.5;
const PETAL_SPRING_D_REL = 20;  // 相对目标的阻尼(1/s)：只吃晃动，不影响跟手（见上）
const PETAL_SPRING_MASS = 2;    // 花瓣惯性（= 质量，无量纲）：加速度一律除以它
const PETAL_MAX_SPEED = 2600;   // 安全速度上限（正常游玩永远碰不到，仅防积分爆炸）
const PETAL_DETECT    = 0.5;    // detect 模式收缩系数：轨道半径 ×0.5
const PETAL_REACH    = 2;     // 花瓣中点到主角边缘的距离 = 主角直径(2r) -> reach = r + 2r
// 花瓣【碰撞半径】：所有命中判定（花瓣↔生物、花瓣↔投射物、吸附、F3 箱子）都读它。
// 历史：14 → 12.6 → 16 → 32（曾按用户口径翻倍）→ 16（32 太大：F3 圆比花瓣大一大圈，
// 看着像隔空命中，还把吸附压没了）。现在回到 16：碰撞圆只比花瓣图形略大，
// 打怪靠"进入 pullRange 后被吸到生物轮廓上"再接触结算（见 PETAL_PULL_* / PETAL_EMBED_K）。
// 个别花瓣天然碰撞箱更大（如 Plank）：走数据表 traits.hitboxK（×PETAL_R），不要改这里。
const PETAL_R        = 16;
const PETAL_SPIN     = 1.375 * 2; // 2.75：默认花瓣转速 2 倍
// 最大转速的【硬下限】（rad/s）：Heavy 的隐藏减速再叠加也不能把转速压到这条线以下。
// 与 PETAL_SPIN 同一个量纲（rad/s），只由 Player.recompute 读取。
const ROT_MIN = 0.1;
let ROT_SCALE = 1;                // 花瓣转速缩放（/rot-speed 0.0~1.0；全局，客户端/服务端共用保持同步）
// 主人物【最高移动速度】倍率（/speed 指令设置；1 = 默认）。
// 用全局而不是每个 Player 实例各存一份：客户端预测副本与服务端权威副本必须同速，
// 否则两边位移不一致（表现为持续被快照拉回/橡皮筋）。
let MOVE_MULT = 1;

// ---- 玩家移动的"推进加速度 + 阻尼"模型（惯性/物理感）----
// 每帧沿输入方向加一份速度增量，旧速度按阻尼保留：转向有一小段侧滑，松开靠阻尼滑停。
// 稳态速度 = 加速度 / 阻尼 = 目标速度，加减速时间常数 = 1/阻尼（两端同一份代码，预测一致）。
const MOVE_DRAG_ACTIVE = 5;    // 有输入时的阻尼(1/s)：加速 / 转向时间常数 ≈0.2s
const MOVE_DRAG_IDLE = 3.5;    // 松开输入时的阻尼：滑行时间常数 ≈0.29s

// ---- 花瓣吸附（果冻手感）----
// 【回退 4cf0bc5：恢复吸附落点（pullMob）实现】
// 生物【轮廓边缘】到花瓣的距离 ≤ 玩家属性"花瓣吸引范围"（默认 11.25px）-> 强力吸过去
//（吸力远大于回轨力，吸上就难回来）。吸住后贴附在生物轮廓表面，被轨道拖着"揉搓"，
// 满足任一条件即松手回轨道：
//   ① 该生物已离开玩家附近（不在吸附有效范围内）
//   ② 吸满 PETAL_PULL_HOLD_TICKS 后松手并进入 PETAL_PULL_CD 冷却
const PETAL_D = PETAL_R * 2;
// 【花瓣吸引范围】= 玩家属性（px），默认 11.25（= 22.5 × 0.5）。口径：花瓣实体到生物
//【轮廓边缘】（不是中心）的距离 ≤ 该值 -> 受到一个远大于回轨力的吸引，朝生物撞上去。
// 数值可在 PetalFX.bonus 里加 pullRange 扩展，这里只是默认值。
// 历史：15 -> 22.5（用户要 1.5x）-> 11.25（用户觉得 F3 那个圈太大，要 0.5x）。
const PETAL_PULL_BASE_RANGE = 11.25;
// 旧口径（× 花瓣直径）保留给 nearMobs 的预筛余量，不再作为触发距离。
const PETAL_PULL_RANGE = 0.75;
const PETAL_PULL_BREAK_K = 4;      // 松手阈值（× 吸引范围）：与【正常轨道目标】的距离超过它即脱钩
const PETAL_PULL_BREAK = 2.5;      // 旧口径（× 花瓣直径），仅在 pullRange 非法时兜底
const PETAL_PULL_K = 3.2;          // 【已不用】吸附期不再改刚度（改了会甩飞，见 _syncPetals 注释）
const PETAL_PULL_CD = 1.0;         // 松手后对该生物的再吸附冷却（秒）：晃回去之后先正常绕一圈

// ---- 滞留型花瓣（Pollen / Honey）脱离轨道后的物理 ----
const PETAL_DETACH_KICK = 0.55;   // 脱离瞬间保留的惯性比例（其余能量在"脱手"时损耗）
const PETAL_DETACH_DRAG = 3.2;    // 惯性衰减速率：越大越快停住（3.2 ≈ 一两秒滑停）
const PETAL_DETACH_TTL = 20;      // Pollen 实体最长存在时间（秒）；Honey 由血量决定
// 滞留实体跟随服务端权威位置的插值时长 = 快照间隔（SNAP_DT）：
// 直接采信快照坐标会让它在 60fps 下按 25Hz 台阶跳 -> 被推挤时"一卡一卡/发粘"。

// 花瓣打中生物的击退基准（px，系数 1.0 时）：所有花瓣都传一次冲量，见下方 PETAL_KB_IMPACT。
// 26 -> 50 -> 33 -> 18：33 那档 common→common 实测 30.1px，用户仍嫌大；现在 18 → ≈16.4px
//（约 0.75 个 common 生物半径，看得见但不夸张）。
const PETAL_KB_BASE = 18;          // px：单次接触传递的位移（系数 1.0 时）
// Heavy（重）的击退倍率：官方卡面「这东西太重了，什么都挡不住它 / nothing gets in the way」。
// 【Heavy 和其他花瓣一样有物理碰撞，不会穿过去】；它的区别只在击退冲量这一层 ——
// 用它打【同级】和【高一级】生物时，击退量都要比其它花瓣打同级生物大得多
// （用户 2026-12：「heavy 不会穿过去，有物理碰撞，而且击退同级和高一级比同级其他花瓣大得多」）。
// 0.85 -> 2.0 -> 3.0：0.85 是"只有 Heavy 有击退"那版的旧值，现在是所有花瓣都推、
// Heavy 再乘 3 倍（BASE 18 下：同级 rare→rare 其它花瓣 ≈12.5px、Heavy ≈37.6px；
//   Heavy rare→epic ≈22.6px，比同级其它花瓣打 epic 的 7.5px 大 3 倍）。
const HEAVY_KB_K = 3.0;

// ---- 花瓣 ↔ 生物：接触（所有花瓣一视同仁，不再按 solid 分支）----
// 接触时必须【保留】的穿透量(px)：落位型实体（Wax）的分离用它，
// 把两者推成"刚好相切"的话，下一 tick 的命中判定就变成 depth<=0。
const PETAL_CONTACT_SKIN = 2.2;
// 吸附落点【往生物体内嵌多深】：花瓣中心沿轮廓外法线向内嵌 PETAL_EMBED_K×花瓣半径。
const PETAL_EMBED_K = 0.35;        // × 花瓣半径（沿外法线向内）
// 吸满 PETAL_PULL_HOLD_TICKS 就松手（黏住不松 = 每 tick 结算接触伤害 25 次/秒且永远卡在生物身上）。
const PETAL_PULL_HOLD_TICKS = 12;  // 吸附上限：12 tick = 0.48s —— 够弹簧甩过去并稳住，观众看清"吸住了"
// 吸附期的阻尼(1/s)：ζ = D/(2√K) = 1.0（临界阻尼）。
const PETAL_PULL_DAMP = 2 * Math.sqrt(PETAL_SPRING_K);
// 生物 ↔ 生物（召唤物 vs 敌对生物）的接触皮肤（px）。
// physicsPush 会把重叠完全消掉，所以伤害判定必须自带一点余量才判得到"贴着"；
// 花瓣早就有 PETAL_CONTACT_SKIN、花朵本体用 +0.5，唯独召唤物这条链路漏了 ——
// 结果就是"生物要贴到召唤物中心才掉血"。
const MOB_CONTACT_SKIN = 1.5;
// 单次接触分离的重叠比例：一次推不完，剩下的下一帧继续（避免分离时"弹一下"和数值跳变）。
const PETAL_SEP_K = 0.6;
// 生物那一侧单帧最多被推开多少像素：一发把巨型生物顶开半张屏是错的，剩下的下一帧继续。
// （落位型实体 Wax 不走这条：它由 sysPush 4b 段用 physicsPush 做硬阻挡，见 physics.js）
const PETAL_SEP_CAP = 16;
// 接触后沿法线的反弹比例（0 = 不反弹，只吸收内向速度）。
const PETAL_BOUNCE = 0.45;
// ---- 接触伤害的结算口径（全实体统一）----
// 【每 tick 结算一次，一次就是完整面板值】：没有任何伤害冷却/摊平系数。
//   · 贴着生物 = 25 次/秒，每次结算 = 面板 dmg - 对方 armor（钳到 0）；
//   · 唯一由【受击方自己】节流的通道是花朵本体（FLOWER_HURT_INVULN 受伤无敌帧），
//     所以"花朵挨打"不会每 tick 掉血，其余实体（花瓣 / 生物）没有无敌帧，照常每 tick 掉。
// 击退是另一回事：它仍是【离散事件】，但只存在于"生物 vs 玩家本体"之间
// （combat.js 的互撞段），花瓣打生物不再产生任何位移。
// 注意：花瓣【没有】"单次受伤上限"。伤害 ≥ 耐久就是当 tick 直接碎 —— 这是官方口径：
//   common 瓢虫 dmg 10 打 common basic hp 10 -> 一下没；
//   rare 瓢虫  dmg 90 打任何低稀有度花瓣   -> 一下没。
// 花瓣与生物都不带无敌帧，只有花朵本体有（FLOWER_HURT_INVULN）。
// 花瓣的【撞击质量】：所有花瓣统一取 Legendary 档（与 petalKnockbackWeight 同一口径）。
// 只作为 contact 载荷里的 jmass 下发给注册项，接触本身已经不再用它算位移。
// 1.8 = clamp(sqrt(legendaryHp/30), 0.8, 1.8) 的饱和值（绝大多数 legendary 花瓣都已封顶）。
const PETAL_KB_MASS_LEGENDARY = 1.8;
// Wax（落位实体）：玩家来源的推力放大 50 倍；单帧位移封顶，保证是"被推动"而非飞出去
const WAX_PLAYER_PUSH_K = 50;
const WAX_PLAYER_PUSH_MAX = 3;      // px/帧（60fps 下约 180px/s 上限）
const PETAL_KB_CD = 0.28;          // 同一片花瓣两次传能的最小间隔（秒）

// ---- Rose（玫瑰）：生成后先等这么久才允许"贴上去回血" ----
// 用户口径：玫瑰长出来时玩家没满血，它要先像普通花瓣那样绕 0.75s，之后才扑上去回血。
// 之前是"一加载就贴脸回血"，等于看不到花瓣在转，观感像凭空消失。
const ROSE_ATTACH_DELAY_TICKS = 19;   // 0.75s = 19 tick（25Hz）

// ---- 花瓣命中生物 = 【击退】，不是减速（用户 2026-12 口径）----
// 「低等级打同级有一点点击退，随着等级变高击退效果变得很不明显；低等级打高等级击退也会有很大减益；
//   而且不该有"打到后减速"」
// 一次接触传一次冲量（位移），量级 = PETAL_KB_BASE × 生物稀有度份额 × 撞击质量 × PETAL_KB_IMPACT
//   × 质量悬殊(kbBoost) × 等级衰减(KB_LEVEL_FALLOFF) × (Heavy 额外倍率 HEAVY_KB_K)。
//   · jshare = KNOCKBACK_SHARE[生物稀有度][1]：common 0.85 → eternal 0.08（怪越高级被撞得越轻）；
//   · kbBoost = clamp(sqrt(wP/wM), KB_DISPARITY_MIN, KB_DISPARITY_MAX)：低等级打高等级的大减益；
//   · lvlK = 1/(1 + (level-1)×KB_LEVEL_FALLOFF)：等级越高越不明显。
// 方向 = 花瓣这一刻的飞行方向（不是接触法线，见 petal-effects.js 的 _contactHit）。
// 【减速不再由花瓣触发】：`slowed` 状态本身仍登记在 sim/status.js（保留给别的来源用），
//   但花瓣命中不再挂它 —— 以前"命中只减速、位置不动"那一版是错的。
const PETAL_KB_IMPACT = 1.5;        // 撞击强度基准（乘在 PETAL_KB_BASE 上）
const KB_LEVEL_FALLOFF = 0.35;      // 每高一级击退的衰减系数
// 旧"命中减速"口径的数值：已不再被花瓣使用，保留常量是为了别的来源要挂 slowed 时有个出处。
const MOB_SLOW_ON_HIT_MUL = 0.5;    // 移速乘数（0.5 = 只剩一半速度）
const MOB_SLOW_ON_HIT_TICKS = 15;   // 持续 0.6s = 15 tick

// 花瓣对生物的"果冻碰撞"基础推力（px，每 1/25s tick 一次）。
// applyKnockback 的语义是"希望造成的总位移"，冲量 = total × KNOCKBACK_DECAY(12)，
// 每 40ms 衰减到 62%，所以持续接触时的稳态速度 ≈ total × 31.5 px/s。
//   基础 5.5 × 份额0.85(common) × 重量0.8 × 摩擦0.8 ≈ 2.99 -> 稳态约 94px/s
//   （比生物自己的游荡速度还快，贴着就能把怪推着走）；高速撞击约 280px/s。
//   高稀有度生物份额降到 0.08 -> 约 9px/s（几乎推不动，符合"重"的直觉）
const PETAL_JELLY_PUSH = 5.5;
// 撞击强度：花瓣朝生物方向的速度越大推得越狠（贴住摩擦用小推力，飞过来撞是大推力）
const PETAL_JELLY_IMPACT_V = 500;   // 速度归一到这个值时 ≈ 1.9 倍推力
const PETAL_JELLY_IMPACT_MIN = 0.8;
const PETAL_JELLY_IMPACT_MAX = 2.4;

// 地形减速瓦片（foliage / seaweed / vine，见 map.js slowAt）上的移速系数：
// 默认速度的 40%；同时所有花瓣被打回"待加载"（见 Player._tickReload / reloadDone）。
const SLOW_TILE_SPEED = 0.4;

// 通用出场 / 退场动画统一由 sim/exit.js 的 EntityFX 维护（曲线参数也在那里）：
//   出场：渐显 + Q 弹缩放；退场：放大 + 渐隐 / 只渐隐。
// 任何实体离场都必须先 EntityFX.despawn()，再由 EntityFX.tickList/tickEntity 回收；
// 绝不允许直接 splice/pop（那会让实体凭空消失）。

// ---- 头顶说话气泡 ----
// 只在收到普通聊天（kind === 'chat'）的一方生成，跟随说话者头顶、零延迟。
// 入场 0.2s 内从 0.4 倍"冒泡式"涨到 1（带一点回弹），最后 0.7s 渐隐。
const BUBBLE_LIFE = 5.2;
const BUBBLE_IN = 0.2;
const BUBBLE_OUT = 0.7;
const BUBBLE_MAX_W = 210;    // 单行最大宽度（px，世界坐标）；超出按字符折行
const BUBBLE_MAX_LINES = 4;  // 最多几行，多的用省略号

// ---------------- 传送门（地图 warp 对象） ----------------
// 传送门是【地图数据】而不是某个物种的特性：tmj 的 warps 对象组里每个 warp 点
// 就是一个门，两端（客户端预测 / 服务端权威）读同一份 map.portals。
//
// 口径：
//   · CORE_R  内环半径：站进这个圈里才开始读条（圈就是画面上那个固定内环）
//   · PULL_R  引力半径：外侧那个"呼吸"的环，进圈就有吸力（环半径取它的均值）
//   · 引力是【恒定加速度场】，稳态速度 = PULL_ACC / MOVE_DRAG_ACTIVE
//     取 0.756×玩家最高移速（= 0.42 × 1.8）：全速朝外跑得掉（净剩 0.244×232 ≈ 57px/s），
//     站着不动或者只是慢慢挪，就一定会被卷进去。
//   · 读条 = CORE_TICKS 个 tick（2s）待在核心圈内；离开核心圈按 2 倍速回退。
//
// 尺寸：两个环都按"一眼能看清是个门、但不占掉半个屏幕"来定。
// 原来的 52 / 172 画在屏幕上直径 344px，比玩家大十几倍，太抢眼了 —— 统一缩到 0.5x。
const PORTAL_CORE_R = 26;
const PORTAL_PULL_R = 86;
// 引力强度：稳态漂移速度 = PULL_SPEED（0.42 → 0.756 = ×1.8，用户要求"吸力再大一些"）
const PORTAL_PULL_SPEED = PLAYER_BASE_SPEED * 0.756;
const PORTAL_PULL_ACC = PORTAL_PULL_SPEED * MOVE_DRAG_ACTIVE;   // 稳态 v = a/drag
const PORTAL_CORE_TICKS = 50;          // 2s @ 25Hz（小圆里按 1.5x 累计，实际约 1.33s）
// 【读条速度按圈分档】用户口径：
//   · 大圆（pullR 内、coreR 外）：0.7x —— 进去就开始读，但比核心慢；
//   · 小圆（coreR 内）：1.5x —— 站到中心明显更快。
// 以前大圆内是【回退】(dt*2)，所以"进了大圆完全不计时"，看起来像门没反应。
const PORTAL_STAY_BIG_K = 0.7;
const PORTAL_STAY_CORE_K = 1.5;
// 【落地冷却】传过去之后 5 秒内：不计停留时间、不施加引力。
// 这是防止"刚出来就被同一道门吸回去"的唯一手段 —— 落点就在门心上，
// 光靠几何（往外推）挡不住，必须有一个时间窗。
const PORTAL_COOLDOWN = 5;
// 到达新地图时的落点：直接落在门【正中心】（用户口径），
// 靠上面的冷却窗保证不会被立刻吸走，不再需要往外推。
const PORTAL_ARRIVE_K = 0;
