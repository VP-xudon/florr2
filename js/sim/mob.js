// sim/mob.js — 生物实体：AI 驱动、血量、表现计时
'use strict';

class Mob {
  constructor(type, x, y, level, rarity) {
    this.type = type; this.name = type.name; this.svg = type.svg; this.zh = type.zh || '';
    this.hideHpBar = !!type.hideHpBar;
    // 多节生物非头节是否隐藏血条（Leech：只有头部一节显示血量条）
    this.hideBodyHpBar = !!type.hideBodyHpBar;
    // 物种级状态免疫（data.js MOB_TRAITS[x].immuneStatus）：例如蜘蛛不会被自己的蛛网减速。
    // 统一在 StatusFX.add 里拦掉，结算侧不需要各自判断"这只怪怕不怕网"。
    this.immuneStatus = type.immuneStatus || null;
    this.level = level || 1;
    this.rarity = rarity || 'common';
    this.aiConf = type.ai || null;      // 官方 AI 配置（aggro/chase/flee/retaliate…）
    // 运行时 AI 状态由 MobAI.attach() 在构造函数【末尾】建立：
    // 它必须先看到算好的 wanderSpeed / chaseSpeed，才能按物种覆盖速度口径
    // （蜈蚣就是在这里把游荡压到 0.65×、追击拉回通用倍率的）。
    this.ai = null;
    this.aiDef = null;
    this.aiKey = null;
    // 名牌显示模式（多节生物用）：
    //   'classic' = 经典名牌：名称 + 血条 + 稀有度，常显（普通生物与蜈蚣【头节】）
    //   'player'  = 主角血条模式：只有血条，满血不显示、掉血渐显，不显示名称与稀有度
    // 模式在【生成时】定死：非头节即使后来因被打断而升为一段的头，也仍然是 'player'。
    this.plateStyle = 'classic';
    // 血条下方的额外标签（召唤物 = 'Summon'；普通生物为 null）
    this.hpBarTag = null;
    // 永久显示血条（与普通生物一致的 classic 名牌；召唤物显式置 true）
    this.noHpBar = false;          // 实体级隐藏名牌（召唤物用）；类型级见 type.hideHpBar
    this.hpBarA = 0;                    // 'player' 模式的血条淡入淡出透明度
    // 各稀有度数值：有表就整表取用（hp/dmg），否则退回基础值
    const rs = type.rarityStats && type.rarityStats[this.rarity];
    const baseHp = rs ? (rs.hp || 0) : type.hp;
    // Bush 等生命为随机区间的生物：每只个体在 [hpMin, hpMax] 内掷一次上限
    const rollHp = (rs && rs.hpMin != null && rs.hpMax != null)
      ? rand(rs.hpMin, rs.hpMax) : baseHp;
    const baseDmg = rs ? (rs.dmg || 0) : type.dmg;
    // 视觉直径 = 稀有度倍率 × 等级缩放 × 该物种的等比体型倍数（数据表 MOB_TRAITS.sizeScale）
    // × 【体型档位偏移】(sizeTier)：±1 档 = ×/÷ MOB_DIAM_STEP（整族一起平移一档，
    //   比给每个物种手写一个小数倍率更好读，也不会和稀有度表脱节）。
    // 【直径可被外部直接指定】（type.forceDiam）：召唤物要对本体做"精确 k 倍"。
    // 常规路径统一 round 到整数像素；但 round(body×k) / round(body) 恒不等于 k
    //（round(110×0.25)=28 -> 0.2545，误差最大 2%）。所以召唤物由调用方给出
    // 【未取整的 body×k】，这里原样采用 —— 取整只发生在绘制/缓存层
    //（assets.js 建图时 Math.round(drawSize)），碰撞与比例关系保持精确。
    const sizeScale = type.sizeScale || 1;
    const tierK = type.sizeTier ? Math.pow(MOB_DIAM_STEP, type.sizeTier) : 1;
    const diam = (type.forceDiam > 0) ? type.forceDiam
      : Math.round(PLAYER_VISUAL_D * (MOB_DIAM[this.rarity] || MOB_DIAM_BASE)
        * mobScale(this.level) * sizeScale * tierK);
    this.visualD = diam;
    this.drawSize = diam;               // 视觉裁剪框（含体型倍数，决定画多大）
    // 碰撞尺寸 = 绘制尺寸：画多大就判多大，不按物种再折算。
    this.collSize = diam;
    this.r = this.collSize / 2;
    this.shape = null;                  // 碰撞外形：SVG 轮廓多边形 { pts, r }（玩家/接触判定用）
    this.hull = null;                   // 同一轮廓的凸包（伤害/推挤口径的几何外形）
    // ---- 行走碰撞箱（只用于墙体/禁行地形，见 _ensureShape）----
    // 与上面的 r / shape 完全解耦：伤害与玩家推挤永远用 r，走路进墙用下面这三个。
    // 轮廓就绪后会被改写成 min(自身, 1 格瓦片 0.9 倍的内接圆)。
    this.walkR = this.r;
    this.walkSize = this.collSize;
    this.walkHull = null;
    this.x = x; this.y = y; this.vx = 0; this.vy = 0;
    this.maxHp = rollHp; this.hp = rollHp;
    this.dmg = baseDmg;
    // 障碍型生物（registry type=障碍型生物 或 speed=0）：几乎不可移动
    // 速度标记解析：type.speed === 'player' = "与玩家基础移速相同"（data.js 执行时
    // constants 还没加载，所以只能在这里解析 —— Mob 构造一定晚于 constants）。
    const rawSpeed = (type.speed === 'player') ? PLAYER_BASE_SPEED : type.speed;
    this.obstacle = (type.type === 'Obstacle') || !(rawSpeed > 0);
    // 速度统一（瓢虫为原型，全体非障碍生物通用）：
    //   仇恨追击 = 玩家默认最高速度 0.90 倍；随机游荡 = 基准 0.95 × (0.3~0.5)
    //   个别物种的差异走数据表（chaseMult / wanderFactor），这里不再判断 slug：
    //   蜜蜂追击 1.05 倍（走 S 型所以实际推进更慢）、游荡 = 瓢虫游荡 ×1.2
    const ladybugWander = MOB_WANDER_MULT * PLAYER_BASE_SPEED * rand(MOB_WANDER_RANGE[0], MOB_WANDER_RANGE[1]);
    const chaseMult = (type.chaseMult != null) ? type.chaseMult : MOB_CHASE_MULT;
    // 【物种整体速度系数】：追击与游荡【一起】乘同一个 k（用户口径：蚁后两个都 0.6x）。
    // 用独立的 speedK 而不是去改 chaseMult / wanderFactor 两个字段，
    // 是为了让"这个物种整体慢一点"只写一个数，且不会影响别人对 chaseMult 的解读。
    const speedK = (type.speedK != null && type.speedK > 0) ? type.speedK : 1;
    this.chaseSpeed = chaseMult * PLAYER_BASE_SPEED * speedK;
    this.wanderSpeed = this.obstacle ? 0
      : (ladybugWander * (type.wanderFactor || 1)) * MOB_WANDER_SCALE * speedK;
    this.speed = this.wanderSpeed;
    // 物种自报的游荡速度倍率（× 玩家默认最高移速）：只有自己接管速度口径的 AI 会用
    //（目前是熊蜂，见 ai.js 的 bumble_bee.init）。以前这个数据字段写在 data.js 里却
    // 没人读，代码里另有一个硬编码常量，两边各写一份、还互相不一致。
    this.wanderSpeedK = type.wanderSpeedK || 0;
    // 物种差异（蜈蚣的慢速游荡 + 高速追击、蜜蜂的 S 型摆头等）
    // 全部由各自的 AI 定义在 init(mob) 里声明，构造函数不再按物种写分支。
    // 这里只保留一个数据标记，方便调试屏幕识别多节生物。
    this._isCentipede = !!type.segmented;
    this.chainHead = null;      // 共享血量链的链头（Leech）；null = 不是共享链
    this.chainShared = false;
    // 视野半径（px）：超出或中间隔墙 -> 看不见（见 canSee / topThreat）
    this.sightR = type.sightR || MOB_SIGHT_R;
    if (type.sightRByRadius > 0) this.sightR = type.sightRByRadius * (this.r || 12);   // Leech：80×头半径
    this._map = null;                 // 当前地图（update 里写入，canSee 的视线检测要用）
    this._seeCache = null;            // 视线结果缓存（同一目标 0.15s 内复用，避免每帧采样）
    this.fleeT = 0;                   // >0 = 正在"逃离看不见的攻击者"
    this.fleeAX = 0; this.fleeAY = 0; // 逃离的原点（攻击者位置）
    // S 型路线的摆幅/频率由 bee AI 的 init 写入（稀有度越高越沉稳）。
    this.sPath = !!type.sPath;
    // 障碍型【无穷重量】（数据表 MOB_TRAITS.ant_egg）：反质量 0 —— 不可被推挤/击退。
    // 这不是"所有障碍型都这样"，而是该物种自己声明的属性，其它障碍型照旧。
    this.immovable = !!type.immovable;
    this.noKnockback = this.immovable;
    // 数据声明的可穿透关系（蚁穴）：推挤时这类配对直接跳过，别的物种没有这个字段。
    this.passWith = type.passWith || null;
    // 无敌（Boss 召唤的临时蚁卵）：受击结算直接归零，走通用 hurt 入口，不会被打死。
    this.invincible = !!type.invincible;
    // 重量：按横截面积(直径²)；障碍型 ×5（几乎推不动）
    this.weight = this.immovable ? Infinity : rarityWeight(this.rarity) * (this.obstacle ? 5 : 1);
    this.color = type.color; this.boss = !!type.boss;
    this.facing = rand(0, TAU);         // 朝向（无呼吸/浮动动画，用户要求生物保持静止姿态）
    const svgKey = String(this.svg);    // type.svg 是数字 id，查表统一转字符串
    // 多节生物（蜈蚣）的每一节【必须】用本节自己的贴图 key：
    //   头节 = 12_h、身体节 = 12_b（由 _spawnChain 赋值）。
    // 但 /summon 等路径可能不经过链生成 -> artSvg 为空 -> 会回落到 'mob12'，
    // 那是【整条蜈蚣】的图和轮廓，套在一节上就是"鬼样子 + 不规则碰撞箱"。
    // 所以这里给一个贴图级默认（身体节），绝不回落到 mob12。
    if (!this.artSvg && type.segmented) this.artSvg = (type.chainArt && type.chainArt.body) || '12_b';
    if (!this.artSvg && typeof MobFX !== 'undefined') this.artSvg = MobFX.artSvgOf(this);
    // 贴图朝向补偿：按【实际用的贴图】取（sim/mob-shape.js 的 mobArtRot，
    // 未登记例外的贴图一律走通用默认 +135°）。
    this.artRot = mobArtRot(this.artSvg || this.svg);
    this.seed = (Math.random() * 0x7fffffff) | 0;
    this.dots = (svgKey === '3' || svgKey === '19') ? this._makeDots() : null;   // 瓢虫：程序化随机斑点
    this.dotColor = (svgKey === '19') ? '#c0392b' : '#111';    // 丛林瓢虫：浅红斑点
    this.hasRing = (svgKey === '3');
    this.hostility = (rs && rs.hostility) || type.hostility || 'neutral';   // 仇恨按稀有度（瓢虫 common/unusual 被动、rare+ 中立）
    // 阵营：默认 FACTION.WILD(1) = 普通生物；生成区写了 team 的由生成逻辑改成那个数，
    // 玩家阵营的召唤物是 FACTION.PLAYER(0)。AI 的目标按阵营选取，见 _pickTarget。
    this.faction = FACTION.WILD;
    // 跟随型（召唤物）：数据表声明了 follow 才有，行为和普通生物完全一样，
    // 只是多一个"离领队太远就回去"的属性（实现在 ai.js 的通用 wander 里）。
    this.follow = type.follow || null;
    this.followEnt = null;      // 领队实体（由服务端在生成时挂上）
    this.following = false;     // 迟滞状态：是否正在返回
    this.queen = type.queen || null;    // 蚁后产卵参数（AI 读它判断何时该停下产卵）
    this.hole = type.hole || null;      // 蚁穴产卵参数（服务端消费）
    this.threat = [];                   // 仇恨表 [{ ent, dmg }]：死亡前永久累计，追击累计伤害最高的来源
    this.brood = null;                  // 蚁后：自己产下的蚁卵/孵出的兵蚁（存活计数用）
    this.avenger = null;                // 复仇型幼蚁：只会死追这个玩家（无视距离），玩家死亡后清空
    this.lastHitByPlayer = new Map();   // 每只生物分别记录各玩家最近一次实际非毒单击伤害（Orange 连击要用）
    // 累计伤害（掉落分发用）：与 lastHitByPlayer 分开 —— 后者是"最近一击"，会互相覆盖，
    // 拿它当"总伤害"会让高血量生物永远达不到 3% 门槛（单次伤害只是它的零头）。
    this.dmgByPlayer = new Map();
    this.honeyT = 0;                    // 被蜜影响的累计时长（秒）
    this.honeyImmune = false;           // 被蜜影响满 40s 后永久免疫所有蜜
    this.kbX = 0; this.kbY = 0; // 反弹冲量速度（px/s，指数衰减到 0）
    // 血条平滑管线（与花朵同款）：主条快速跟随 + 缓冲条慢速过冲
    this.dispHp = null; this.ghostHp = null; this.ghostV = 0;
    this.dead = false;
    // 出场 / 退场 / 红闪状态全部由 sim/exit.js 的 EntityFX.spawn 初始化并推进。
    // 想让这只生物消失，唯一入口是 EntityFX.despawn(this)，
    // 回收只由 EntityFX.done 判定（见 server.js 的 sysMobs）。
    // 大招（Super / Eternal 专属）：【状态由 MobFX 引擎维护】（js/mob-fx.js）
    //   ultActive    = 大招进行中（服务端权威，客户端只做表现镜像）
    //   ultHold      = 大招期间"定在原地"的锚点（null = 不锁位置）
    //   ultFieldReq  = 大招结束时的【产出请求】（由 LocalServer 消费，例如超大蛛网）
    // 这一层只"读"这些状态（锁位 / 不参与推挤），不自己发明大招规则。
    this.ultActive = false; this.ultHold = null; this.ultFieldReq = null;
    this.aggro = false;                 // 仇恨：暂不启用（还没有伤害）
    // 护甲（armor）：registry 有就整表取用，否则按稀有度默认表；攻击结算 = max(攻-甲, 0)
    this.armor = (rs && rs.armor != null) ? rs.armor
      : (type.armor != null) ? type.armor : (MOB_ARMOR[this.rarity] || 0);
    // 闪避（Fly 等）：物理伤害有概率被完全闪避（毒/电无视），见 combat._hitMob
    this.evasion = (rs && rs.evasion > 0) ? rs.evasion : 0;
    // 仇恨半径覆盖（Fly：aggroRadius 600 + 目标半径，而不是通用 sightR）
    this.aggroR = type.aggroR || 0;
    this.xpVal = rs ? (rs.exp || 0) : (4 + type.tier * 4);
    // 中毒（蜘蛛等）：命中玩家后施加【总量 poison】的中毒，按每秒 poisonRate 均摊扣完。
    // 结算在 LocalServer._combatTick（施加）与 Player 的状态推进（扣血），这里只是携带数值。
    this.poison = (rs && rs.poison) || 0;
    this.poisonRate = (rs && rs.poisonRate) || 0;
    // 接触放电（Firefly）：闪电伤害与弹跳次数（来自数据表 rarityStats）
    this.lightning = (rs && rs.lightning) || 0;
    this.bounces = (rs && rs.bounces) || 0;
    // 生物护盾（Shell 生物：护盾 = 初始血量，先吸收伤害，无伤一段时间后再生）
    this.shield = type.mobShield ? baseHp : 0;
    this.shieldHitT = -999;
    // 灵能连接（Psionic Connection）：白蚁全族带（rarityStats.psionicConnection）；伤害分摊见 LocalServer._psionicApply
    this.psionic = !!(rs && rs.psionicConnection) || !!type.psionic;
    // 伤害类型 / 体质类型（官方 Attribute 类型标注，存于 rarityStats.types；缺省 normal）
    // 属性只在 ultra 及以上生效：common~mythic 直接按裸数据（normal）
    const _typeOn = (typeof combatTypeActive === 'function') ? combatTypeActive(this.rarity) : false;
    this.hpType = (_typeOn && rs && rs.types && rs.types.hp) || 'normal';
    this.dmgType = (_typeOn && rs && rs.types && rs.types.dmg) || 'normal';
    // 换帧步态（蜘蛛）：gait 累计"走过的距离"，渲染时按它选帧（见 render/spider-gait.js）
    this.gaitSprite = !!type.gait;
    this.gait = 0;
    // ---- 最后一步：挂上这个物种的 AI ----
    // init 会覆盖 wanderSpeed/chaseSpeed/turnRate 等（必须放在速度算完之后），
    // create 建立运行时状态。未注册的物种自动回落到通用游走。
    if (typeof MobFX !== 'undefined') MobFX.initMob(this);
    MobAI.attach(this);
    EntityFX.spawn(this, 'mob');      // 统一实体引擎：出场计时/退场/红闪从 0 开始
  }

  // 受击结算：返回 { applied, killed }。
  //   applied = 本击【实际造成的伤害】，不会超过剩余血量 —— 伤害飘字只认这个值，
  //             所以"打出 80000 秒杀只剩 300 血的怪"只会弹 300，绝不会超额。
  //   killed  = 是否被这一击致死（调用方据此立即弹飘字，保证秒杀也有反馈）。
  // 护甲已在调用方扣减；src = 伤害来源实体（花瓣造成的伤害由调用方统一记到玩家头上）。
  hurt(dmg, src) {
    if (this.dead || dmg <= 0) return { applied: 0, killed: false };
    if (this.invincible) return { applied: 0, killed: false };
    const applied = Math.min(dmg, this.hp);
    this.hp -= applied;
    EntityFX.hurt(this);                // 红闪统一走实体引擎（时长/强度只有一个来源）
    // 【被墙后的敌人偷袭 -> 逃开一段】：判定必须在 noteThreat 之前做，
    // 因为记完仇恨 topThreat() 就会返回攻击者（若可见）。
    // 条件：① 攻击者与它之间隔着墙（视野 360° 无死角，只有墙挡视线）
    //       ② 自己当前没在追任何看得见的目标
    // 满足就往反方向、以追击速度跑 MOB_FLEE_DIST 距离。
    // 判定只看墙，不看距离与减速瓦片，否则正对面的正常攻击也会被当成偷袭。
    if (src && applied > 0 && this.wallBlocked(src) && !this.topThreat()) {
      this.fleeT = MOB_FLEE_DIST / Math.max(1, this.chaseSpeed);
      this.fleeAX = src.x; this.fleeAY = src.y;
    }
    // 仇恨：永久累计（死亡前不清零）。被动型（passive）不记仇恨、永不追击。
    this.noteThreat(src, applied);
    // AI 受击通知（预留接口）：物种可以据此换阶段/召唤/暴走，默认实现什么都不做。
    if (applied > 0) MobAI.onHurt(this, src, applied);
    if (this.hp <= 0) {
      this.hp = 0;
      this.dead = true;
      // 【退场的唯一入口】生物死亡 = 进入通用退场（放大 + 渐隐）。
      EntityFX.despawn(this);
      return { applied, killed: true };
    }
    return { applied, killed: false };
  }

  // 追加仇恨值（纯记录，不做传播）
  _addThreat(src, amount) {
    const e = this.threat.find((t) => t.ent === src);
    if (e) e.dmg += amount; else this.threat.push({ ent: src, dmg: amount });
  }

  // 并入另一只生物的仇恨表（多节生物断链时，新段首继承旧段首的账本）。
  // 同一目标的伤害相加，于是"谁打得最狠就追谁"在新的一段里同样成立。
  inheritThreat(from) {
    if (!from || !from.threat || !from.threat.length) return;
    for (const t of from.threat) {
      if (!t || !t.ent || t.ent.dead) continue;
      this._addThreat(t.ent, t.dmg || 0);
    }
  }

  // 记仇恨的唯一入口（由 hurt() 调用，amount = 本击【实际造成】的伤害）。
  //
  // 只有真受伤才记仇：被护甲全额吸收（applied = 0）的情况【不记】，
  // 那是刻意保留的规则 —— 打不动就不要有仇恨。
  //
  // 多节生物是一个【个体】：任一节受伤，段首也要记同一笔，
  // 否则打身体后半段时整条毫无反应（段首没有威胁值就不追击）。
  //
  // 【唯一的例外是尾巴】：最尾一节只是被拖着走的那一截，挨打不会让整条掉头 ——
  // 打它连自己的仇恨也不记（否则玩家用远程点尾巴就能把整条拉过来）。
  // "尾巴"按【当前】形态判断（后面没有活着的节），所以断了半截之后新露出的尾节同样适用。
  noteThreat(src, amount) {
    if (!src || this.hostility === 'passive') return;
    // 低稀有度保持被动（Firefly：common/unusual 不会因受伤而追人）
    if (this.type && this.type.aggroMinRarity) {
      const idx = (typeof RARITY_ORDER !== 'undefined') ? RARITY_ORDER.indexOf(this.rarity) : -1;
      const mi = RARITY_ORDER.indexOf(this.type.aggroMinRarity);
      if (idx >= 0 && mi >= 0 && idx < mi) return;
    }
    // 同阵营不记仇：召唤物绝不恨自己的主人，同一方的召唤物之间也互不算账，
    // 生成区 team=2 的机械生物之间同理。（阵营就是实体上的一个数字，通用规则，无物种特判。）
    if (sameFaction(src, this)) return;
    if (this.segIdx != null && (!this._next || this._next.dead)) return;
    this._addThreat(src, amount);
    if (this.segIdx != null) {
      let h = this;
      while (h._lead && !h._lead.dead) h = h._lead;
      if (h !== this) h._addThreat(src, amount);
    }
  }

  // 当前最恨的实体：蜜（Honey）**强制排首位**（官方：蜜会强行抢走仇恨），
  // 其余按累计伤害最高且还活着；被蜜影响满 40s 后永久免疫所有蜜（honeyImmune）。
  // 【只算在脱战范围内且没被墙挡住的】：仇恨记账永久保留，但这一帧不算数 ——
  //   ① 距离 > 2 × 仇恨半径（MOB_DEAGGRO_K）-> 取消追击，改选下一个有效目标；
  //   ② 没有有效目标 -> 返回 null，AI 自动回到游荡；
  //   ③ 目标回到范围内（且视线不被墙挡）时会自动重新被选中 —— 仇恨表从未被抹除。
  topThreat() {
    let honey = null, best = null;
    for (const t of this.threat) {
      if (!t.ent || t.ent.dead) continue;
      if (!this.canChase(t.ent)) continue;
      if (t.ent.honey) {
        if (!this.honeyImmune && (!honey || t.dmg > honey.dmg)) honey = t;
        continue;
      }
      if (!best || t.dmg > best.dmg) best = t;
    }
    const pick = honey || best;
    return pick ? pick.ent : null;
  }

  // 视线判定：360° 无死角，只受距离与墙体遮挡两条约束。
  // 减速瓦片不提供隐身（生物本就无法踏入，见 map.mobBlockedAt）。
  // 视线采样（lineBlocked）较贵，同一目标 0.15s 内复用上一次结果。
  canSee(ent) {
    if (!ent || ent.dead) return false;
    // 遁地（Shovel）：隐身 —— 视觉/追击/仇恨判定全部看不见（仇恨记录保留，出来后自动恢复）
    if (ent.stealth) return false;
    const dx = ent.x - this.x, dy = ent.y - this.y;
    let sr = (this.aggroR > 0) ? (this.aggroR + (ent.r || 0)) : (this.sightR || MOB_SIGHT_R);
    // Poo：玩家的生物仇恨距离缩减（只对玩家本体生效；花瓣被毁后倍率恢复 1，附近敌对生物立刻重新索敌）
    if (ent && ent.aggroRangeMul != null) sr *= ent.aggroRangeMul;
    if (dx * dx + dy * dy > sr * sr) return false;
    return !this._losBlocked(ent);
  }

  // 追击判定 = 脱战范围（仇恨半径 × MOB_DEAGGRO_K）+ 视线不被墙挡。
  // 与 canSee 的唯一区别是距离：看见目标用 sightR，保持追击可以用到 2 倍。
  canChase(ent) {
    if (!ent || ent.dead) return false;
    // 遁地（Shovel）：隐身 —— topThreat() 因此自动跳过它（仇恨表本身不清，出来立刻恢复追击）
    if (ent.stealth) return false;
    const dx = ent.x - this.x, dy = ent.y - this.y;
    const rr = (this.sightR || MOB_SIGHT_R) * MOB_DEAGGRO_K;
    if (dx * dx + dy * dy > rr * rr) return false;
    return !this._losBlocked(ent);
  }

  // 只看墙的视线结果（带 0.15s 缓存）；canSee / canChase / wallBlocked 共用一份采样。
  _losBlocked(ent) {
    const map = this._map;
    if (!ent || !map || !map.lineBlocked) return false;
    const now = this.age || 0;
    const c = this._seeCache;
    if (c && c.ent === ent && now - c.t < 0.15) return c.blocked;
    const blocked = !!map.lineBlocked(this.x, this.y, ent.x, ent.y,
      (this.r || 12) + 8, (ent.r || 12) + 8);
    this._seeCache = { ent, t: now, blocked };
    return blocked;
  }

  // 视线是否被【墙】挡住。与 canSee 分开：canSee 还带距离限制，
  // 而"偷袭"只认墙（被墙后打 = 措手不及；正面隔着再远也看得见）。
  // 两端按各自半径跳过采样：贴着墙站 ≠ 被墙挡住（否则一挨打就往反方向跑）。
  wallBlocked(ent) {
    return this._losBlocked(ent);
  }

  // 瓢虫鞘翅斑点（运行时随机生成）：
  //   · 数量随稀有度递增：common 2 -> super 9
  //   · 位置在鞘翅内圈随机撒、允许重叠；每只生物生成时定型，此后每帧稳定
  //   · 半径围绕标准值 0.075×drawSize 波动（±35%）——标准值随稀有度等比缩放
  _makeDots() {
    const n = 2 + Math.max(0, RARITY_ORDER.indexOf(this.rarity));
    let s = this.seed || 1;
    const rng = () => { s = (s * 1664525 + 1013904223) | 0; return ((s >>> 8) & 0xffffff) / 0x1000000; };
    const dots = [];
    for (let i = 0; i < n; i++) {
      const a = rng() * TAU;
      const d = Math.sqrt(rng()) * 0.38;              // 均匀圆盘分布（clip 在鞘翅内圈）
      dots.push({ x: Math.cos(a) * d, y: Math.sin(a) * d, r: 0.11 * (0.65 + 0.7 * rng()) });
    }
    return dots;
  }

  // 血条平滑管线（与花朵血条完全同款，只是没有"非满血才显示"的透明度逻辑）：
  //   dispHp  = 主条，指数阻尼【快速】跟随真实血量；
  //   ghostHp = 淡灰缓冲条，欠阻尼弹簧【慢速】跟随主条并轻微过冲再回稳。
  // 平时两者重合，掉血瞬间缓冲条才露出来 —— 这就是"掉血时露白条再追平"的观感。
  _tickHpSmooth(dt) {
    if (this.dispHp == null) { this.dispHp = this.hp; this.ghostHp = this.hp; this.ghostV = 0; }
    this.dispHp = damp(this.dispHp, this.hp, 18, dt);
    const gk = 34, gd = 9;                      // 刚度低 + 阻尼欠 -> 追赶时过冲一小段
    this.ghostV += (gk * (this.dispHp - this.ghostHp) - gd * this.ghostV) * dt;
    this.ghostHp = clamp(this.ghostHp + this.ghostV * dt, 0, this.maxHp);
  }

  // 建立碰撞外形。服务端在 update 里建；客户端视图不跑 update，
  // 因此 draw 路径也必须调用它，否则 shape 为空、调试碰撞箱显示不出来。
  _ensureShape() {
    // _shapeLocked = 由 MobFX 钩子给出的外形（Rock）：顶点只随实例种子变化，
    // 建一次就够，不必每帧重建（draw 每帧都会调到这里）。
    if (this.shape && (this._crbApplied === CRB.ready || this._shapeLocked)) return;
    let ct = null;
    // ---- 1) 硬编码碰撞箱 .crb（唯一权威来源，生物/花瓣/F3 共用）----
    if (typeof CRB !== 'undefined' && CRB.ready) {
      // artSvg 可能是派生贴图（Hornet 的 '11_empty'）：先按它找，
      // 找不到再回落到物种 id（'11'）—— crb 文件是按素材 id 命名的。
      ct = CRB.get(this.artSvg || this.svg) || CRB.get(this.svg);
      if (ct) this._crbApplied = true;
    }
    // ---- 2) 没实装的物种 / crb 加载失败：退回素材轮廓（仅兜底）----
    if (!ct) {
    // ---- 2a) 物种自绘外形的碰撞箱（MobFX 钩子，目前只有 Rock）----
    // 与绘制同源：返回归一化顶点，这里只负责转成 shape { pts, r }。
    if (typeof MobFX !== 'undefined' && MobFX.colliderPts) {
      const pts = MobFX.colliderPts(this);
      if (pts && pts.length >= 3) {
        let rad = 0;
        for (const p of pts) { const d = Math.hypot(p[0], p[1]); if (d > rad) rad = d; }
        ct = { pts, r: rad || 0.5 };
        this._shapeLocked = true;
      }
    }
    // ---- 手写碰撞箱（可选覆盖，默认【不走】）----
    // 默认口径 = 从【素材】提取轮廓（蜘蛛走"去掉腿的身体"素材，见下）。
    // 只有物种显式声明 MOB_TRAITS[slug].collider = { type:'circle', k } 时才手写：
    // k = 圆半径 / 视觉直径，现场合成正多边形当轮廓，r / hull / walkHull 均由它推导。
    const tr = (typeof MOB_TRAITS !== 'undefined' && MOB_TRAITS[this.type.slug]) || {};
    const col = tr.collider;
    if (col && col.type === 'circle' && col.k > 0) {
      const k = col.k;
      const pts = [];
      for (let i = 0; i < 24; i++) {
        const a = (i / 24) * TAU;
        pts.push([Math.cos(a) * k, Math.sin(a) * k]);
      }
      ct = { pts, r: k };
      // 顶点是纯常量（不随种子/朝向变），建一次即可 —— 与 MobFX.colliderPts 同口径。
      this._shapeLocked = true;
    }
    if (!ct) {
      // 换帧步态的生物（蜘蛛）：碰撞轮廓用【去掉腿的身体】——
      // 腿只是表现，计入轮廓会让碰撞箱大出近 3 倍、还会随步态抖动。
      // 身体检材由 SpiderGait.bodyUrl() 现场生成（同一次素材解析），加载就绪后才用。
      let shapeKey = 'mob' + (this.artSvg || this.svg);
      // 【碰撞箱只算身体】Hornet / Bumble Bee：触角（stroke 细线）和尾针不属于碰撞体，
      // 用 MobFX 预先生成的"只有中间椭圆"的素材（mob11_body / mob27_body）。
      const bodyKey = 'mob' + this.svg + '_body';
      if (!this.gaitSprite && SpriteStore.ready(bodyKey)) shapeKey = bodyKey;
      if (this.gaitSprite && typeof SpiderGait !== 'undefined') {
        const url = SpiderGait.bodyUrl();
        if (url) {
          if (!SpriteStore.ready('mob21_body') && !SpriteStore.images['mob21_body']) {
            SpriteStore.load('mob21_body', url);
          }
          if (SpriteStore.ready('mob21_body')) {
            shapeKey = 'mob21_body';
          } else {
            // 去腿素材还没就绪：【不缓存】含腿轮廓（那会让碰撞箱大一大圈），
            // 下一帧素材就绪了再来提取。
            this._shapeWait = (this._shapeWait || 0) + 1;
            if (this._shapeWait < 180) return;      // 等素材（最多等 ~3 秒）
            // 素材迟迟不来（SVG 加载失败）：降级用含腿轮廓，宁可偏大也不能没有碰撞。
          }
        } else {
          // SpiderGait 还没拿到 SVG 文本：同样先等，别急着把含腿轮廓定死。
          this._shapeWait = (this._shapeWait || 0) + 1;
          if (this._shapeWait < 180) return;
        }
      }
      ct = SpriteStore.contour(shapeKey, this.drawSize);
      // 本节贴图缺失时退回物种贴图（多节生物 = 整条外形，虽然不准，但总比没有碰撞/不可见好）
      if (!ct && this.artSvg && this.artSvg !== this.svg) {
        ct = SpriteStore.contour('mob' + this.svg, this.drawSize);
      }
    }
    }
    if (!ct) return;                       // 素材未就绪：不缓存失败，下一帧再试
    this.shape = ct;
    const uniq = [];
    for (const p of ct.pts) {
      if (!uniq.some((q) => Math.abs(q[0] - p[0]) < 1e-6 && Math.abs(q[1] - p[1]) < 1e-6)) uniq.push(p);
    }
    this.hull = uniq.length >= 3 ? convexHull(uniq) : null;
    // 【关键】圆形半径 = 同一份轮廓的【等面积圆半径】。
    // physicsPush 用圆（r 相加），伤害判定用多边形（缩放 collSize），
    // 两者必须同源同尺寸，否则就是"走路一套、打人一套"。
    //   绘制框一半会让细长生物偏大；外接半径又会被翅膀与尖角撑大。
    // 等面积圆：圆形主体精确等于真实半径，带尖角的形状取等效值。
    let area2 = 0;
    for (let i = 0, n2 = ct.pts.length; i < n2; i++) {
      const a = ct.pts[i], b = ct.pts[(i + 1) % n2];
      area2 += a[0] * b[1] - b[0] * a[1];
    }
    const seqR = Math.sqrt(Math.abs(area2) * 0.5 / Math.PI);
    this.r = (seqR > 0 ? seqR : ct.r) * this.drawSize;
    // 【顶点平均半径】= 轮廓在"任意方向"的典型半径（外接半径 r 是最大值，
    // 等面积半径会偏小 1~2%）。链式生物（蜈蚣）的节间距必须按它来排，
    // 否则相邻两节之间会留一道随体型放大的细缝（高等级一眼就能看出来）。
    {
      let sumR = 0;
      for (let i = 0; i < ct.pts.length; i++) {
        sumR += Math.hypot(ct.pts[i][0], ct.pts[i][1]);
      }
      this.rMean = (sumR / ct.pts.length) * this.drawSize;
    }
    // ---- 行走碰撞箱 ----
    // 同一份凸包，但尺寸换成 min(视觉直径, 1 格瓦片 0.9 倍)：
    // 反推方式 = 让"凸包外接圆半径"不超过 MOB_WALK_LIMIT_R（= 0.45 格 = 0.9 格正方形的内接圆半径），
    // 于是巨型生物（Eternal 蜈蚣直径 600+px）撞墙时也只按 0.9 格宽的箱子走 —— 必然能挤进 1 格通道。
    // 体型没有超过上限的生物 walkSize === drawSize，行为与改动前完全一致。
    const polyR = Math.max(0.05, ct.r || 0.5);       // 轮廓的归一化外接半径
    // 两道钳子取小：① 箱子尺寸不超过 0.9 格；② 凸包外接圆不超过 0.45 格（= 0.9 格正方形的内接圆）。
    // ② 才是"一定塞得进 1 格通道"的充要条件，① 只是别让轮廓特别"扁"的贴图占满整格。
    this.walkSize = Math.min(this.drawSize, MOB_WALK_LIMIT_R * 2, MOB_WALK_LIMIT_R / polyR);
    this.walkHull = this.hull;
    // 圆形口径（追击探路 / 禁行地形判定）：等面积半径与上限取小
    this.walkR = Math.min(this.r, MOB_WALK_LIMIT_R);
  }

  // 血条淡入淡出（【主角血条模式】专用，见 Mob.draw 的 'player' 分支）：
  // 非满血 -> 0.3s 渐显；回到满血 -> 0.3s 渐隐，与主角血条同一手感与时长。
  // 视图生物不走 Mob.update，因此由 game.js _tickMobViews 调用推进
  //（不推进的话 hpBarA 恒为 0，血条永远不出现）。
  _tickHpBarA(dt) {
    // 有护盾（Shell 生物 / Hermit Crab）时血条一定显示（满血也不隐藏）
    const target = (this.hp < this.maxHp || (this.shield || 0) > 0) ? 1 : 0;
    const step = dt / 0.3;
    this.hpBarA = target > this.hpBarA
      ? Math.min(target, this.hpBarA + step)
      : Math.max(target, this.hpBarA - step);
  }

  // 名牌（名称 + 血条 + 稀有度）是否隐藏，两个来源：
  //   · 类型级 type.hideHpBar：这个物种本来就不该有血条（Pollen 等）
  //   · 实体级 noHpBar：这一次生成不带名牌（召唤物，见 _spawnSummon）
  get hiddenHpBar() { return !!(this.type.hideHpBar || this.noHpBar); }

  // 阵营与目标：所有生物都按"非本方阵营"选目标，而不是一律盯着玩家。
  //   · faction = FACTION.WILD(1)（默认，普通生物）：目标 = 玩家 + 玩家阵营的召唤物，取更近的
  //   · faction = FACTION.PLAYER(0)（召唤物）：目标 = 最近的敌对生物（不打玩家、不互殴）
  //   · faction >= 2（生成区 team）：既打玩家也打野生生物，取最近的异阵营实体
  _pickTarget(player, others) {
    // 【性能】按阵营分组选目标（others 可以是旧的扁平数组，也可以是 sysMobs 预分组好的 Map<faction, mob[]>）：
    //   以前每只生物每步都对全部醒着生物逐个调 factionOf() + 算距离（O(n²)，实测占 step 20%+）。
    //   绝大多数生物是 WILD(1)，它们只需要看「玩家阵营(0)的召唤物」这一小撮；
    //   分组后 WILD 生物在单人局里直接零候选，只剩对玩家的距离比较。
    const fv = this.faction;
    const mine = (typeof fv === 'number' && fv === fv) ? fv : FACTION.WILD;
    let best = null, bestD2 = Infinity;
    // 遁地（Shovel）中的玩家：隐身，不能被任何生物选为目标（仇恨记录保留）
    const pVisible = !!(player && !player.dead && !player.stealth);
    if (mine !== FACTION.PLAYER && pVisible) {
      best = player;
      const pdx = player.x - this.x, pdy = player.y - this.y;
      bestD2 = pdx * pdx + pdy * pdy;
    }
    // 比较用【平方距离】：平方根在这里没有任何用处（Math.hypot 比手写乘法慢一个数量级）。
    // 候选半径上限 = 自己的脱战范围（与 canChase 同一口径），防止锁定地图另一头的敌人。
    const lim = (this.sightR || MOB_SIGHT_R) * MOB_DEAGGRO_K;
    const lim2 = lim * lim;
    const sx = this.x, sy = this.y;
    if (others) {
      if (Array.isArray(others)) {
        for (let i = 0; i < others.length; i++) {
          const m = others[i];
          if (!m || m === this || m.dead) continue;
          const mfv = m.faction;
          const mf = (typeof mfv === 'number' && mfv === mfv) ? mfv : FACTION.WILD;
          if (mf === mine) continue;
          const dx = m.x - sx, dy = m.y - sy;
          const d2 = dx * dx + dy * dy;
          if (d2 > lim2) continue;
          if (d2 < bestD2) { best = m; bestD2 = d2; }
        }
      } else if (typeof others.get === 'function') {
        for (const [f, list] of others) {
          if (f === mine) continue;
          for (let i = 0; i < list.length; i++) {
            const m = list[i];
            if (!m || m === this || m.dead) continue;
            const dx = m.x - sx, dy = m.y - sy;
            const d2 = dx * dx + dy * dy;
            if (d2 > lim2) continue;
            if (d2 < bestD2) { best = m; bestD2 = d2; }
          }
        }
      }
    }
    if (mine === FACTION.PLAYER) return best || null;
    return best || (pVisible ? player : null);
  }

  update(dt, player, map, others) {
    // 死亡：只推进退场动画（放大渐隐），退场播完才由 EntityFX.tickList 回收。
    if (this.dead) { EntityFX.tickEntity(this, dt); return; }
    // 出场计时 / 受伤红闪：统一由实体引擎推进（与客户端视图同一条曲线）
    EntityFX.tickEntity(this, dt);
    this._map = map || this._map;      // canSee 的视线检测要用（每帧刷新引用，成本为零）
    this._tickHpSmooth(dt);
    tickKnockback(this, dt);          // 反弹冲量衰减（在 moveEntity 之前）
    if (typeof StatusFX !== 'undefined') StatusFX.tick(this, dt);   // 状态效果时长推进
    if (typeof MobFX !== 'undefined') {
      const artSvg = MobFX.artSvgOf(this);
      if (artSvg && artSvg !== this.artSvg) {
        this.artSvg = artSvg;
        this.artRot = mobArtRot(artSvg);
        this.shape = this.hull = null;
      }
    }
    // 碰撞外形统一由 _ensureShape 建立（客户端 draw 也走它）。
    if (!this.shape) this._ensureShape();

    // 多节生物里被刚性粘合的节：位置与朝向全由 net/server.js 的 _solveChains 解算，
    // 这里不跑 AI / 位移。
    // 但【击退冲量不能丢】：把它积分成"相对轨迹槽位的局部偏移"（pushX/pushY），
    // 由链解算叠加上去并沿相邻节扩散，然后按弹性速率回位。
    // 少了这一段，冲量只会写进 kbX 又被下一帧的解算覆盖 —— 打中段等于没打。
    if (this._chainLocked) {
      const kx = this.kbX || 0, ky = this.kbY || 0;
      if (kx || ky) {
        this.pushX = (this.pushX || 0) + kx * dt;
        this.pushY = (this.pushY || 0) + ky * dt;
        // 上限 = 自身半径 × CHAIN_PUSH_MAX：绝不允许一节被顶进邻节里
        const lim = (this.r || 12) * CHAIN_PUSH_MAX;
        const d = Math.sqrt(this.pushX * this.pushX + this.pushY * this.pushY);
        if (d > lim) { const s = lim / d; this.pushX *= s; this.pushY *= s; }
      }
      this.pushX = damp(this.pushX || 0, 0, CHAIN_PUSH_RECOVER, dt);
      this.pushY = damp(this.pushY || 0, 0, CHAIN_PUSH_RECOVER, dt);
      if (Math.abs(this.pushX) < 0.05) this.pushX = 0;
      if (Math.abs(this.pushY) < 0.05) this.pushY = 0;
      return;
    }
    // —— 1) 问 AI：现在想怎么动。AI 只给"移动欲望"，不直接改坐标 ——
    // 这里只服务【段首】（头节）：非头节在上面的 _chainLocked 分支就已返回，
    // 位置全部由 _solveChains 沿头的真实路径解算（不是"跟随前一节"）。
    // 敌对型（aggressive，如蜘蛛）：看见即仇 —— 不必先挨打才反击。
    // 只记 0 伤害的"存在感"：优先级仍由真实伤害决定，不会抢走真正仇恨目标的位次。
    // 目标按阵营选取（见 _pickTarget）：敌对生物同时仇视玩家与玩家阵营召唤物。
    // others 由 sysMobs 按阵营分组传入（Map<faction, mob[]>）；旧的扁平数组也兼容。
    const target = this._pickTarget(player, others);
    if (this.hostility === 'hostile' && target && !target.dead && this.canSee(target)) {
      this._addThreat(target, 0);
    }
    let want;
    if (this.keepCourse > 0) {
      // 【保持航向】（蜈蚣断链继承仇恨后）：这段时间不问 AI、不转向新目标，
      // 沿继承前那一刻的航向直行 —— 打断处自然衔接，不会"绕很大一圈再过来"。
      this.keepCourse -= dt;
      const sp = this.chaseSpeed || this.speed || 0;
      want = { x: this.keepDir.x * sp, y: this.keepDir.y * sp };
    } else {
      // 传给 AI 的"玩家"也必须是【能被感知到的】：遁地中的玩家不参与任何目标计算
      want = MobAI.step(this.ai, dt, this,
        target || (player && !player.stealth ? player : null) || this);
    }
    // 物种硬上限（蜈蚣要保证整条一定比普通生物慢）：
    // 由该物种的 AI 定义声明自己的 speedLimit，引擎统一钳制。
    MobAI.limitSpeed(this, want);
    // 【追击标记】纯表现用（蚁族的翅膀/牙抖得更快）。
    // 判据 = AI 想走的速度明显高于游荡速度 —— 直接看"它实际想怎么走"，
    // 而不是"有没有看见目标"，否则站在远处发呆的个体也会被算成追击。
    const wantSp = Math.sqrt(want.x * want.x + want.y * want.y);
    this.chasing = wantSp > Math.max(this.wanderSpeed || 0, 1) * 1.25;
    // 大招期间"定在原地"（蜘蛛大招自转）：位置锁死、速度清零，
    // AI 给的移动欲望一律忽略；连击退冲量也不能把它推走（见下方 ultHold 归位）。
    if (this.ultHold) {
      want.x = 0; want.y = 0;
      this.vx = 0; this.vy = 0;
      this.kbX = 0; this.kbY = 0;
    }
    // 状态效果（蛛网减速等）：统一乘在"想走多快"上，AI 与移动之间只有这一个入口。
    if (typeof StatusFX !== 'undefined') {
      const k = StatusFX.speedMul(this);
      if (k !== 1) { want.x *= k; want.y *= k; }
    }
    // —— 2) 底层引擎响应欲望：与主角同一套指数阻尼，渐渐起步、渐渐停住 ——
    const desire = (want.x !== 0 || want.y !== 0);
    const rate = desire ? 9 : 4;        // 9 = 起步(约0.3s到位)，4 = 收尾(约0.5s停住)
    this.vx = damp(this.vx, want.x, rate, dt);
    this.vy = damp(this.vy, want.y, rate, dt);
    // —— 3) 位移 + 墙体碰撞（与主角同一条管线）——
    // 撞墙判定必须用【移动前】的速度：moveEntity 撞墙后会削掉法向分量，
    // 用削完的速度去比，会把"确实被挡住"又算成"没走满"，判定变得时灵时不灵。
    const px = this.x, py = this.y;
    const preVx = this.vx, preVy = this.vy;
    // 障碍型（蚁穴 / 蚁卵）：位置【强制锁死】—— 不积分自主速度，也不积分击退，
    // 连地形解算都不跑。moveEntity 在"实体压住墙体/减速瓦片"时会把位置推出去，
    // 那正是"蚁穴在特定情况下会动"的来源（重量 Infinity 只挡住了推挤，挡不住解算）。
    if (this.immovable) {
      this.vx = 0; this.vy = 0; this.kbX = 0; this.kbY = 0;
    } else {
      moveEntity(this, dt, map);
    }
    // 大招期间归位：moveEntity 可能因为墙体推出/击退冲量挪动它，
    // 这里把它按回锚点，保证"定在原地"是字面意思（自转但不位移）。
    if (this.ultHold) {
      this.x = this.ultHold.x; this.y = this.ultHold.y;
      this.vx = 0; this.vy = 0;
    }
    // —— 3.2) 减速瓦片 = 生物的墙 ——
    // 玩家能走进去（只是减速 + 花瓣停摆），生物不行：不生成、也进不去。
    // 撞上时按单轴滑动绕开（只允许一条轴通过），两条都不行就原地停住，
    // 并给 AI 打一个 blocked 标记让它换方向（见 ai.js），避免顶着墙一直蹭。
    // 【口径】同样用行走碰撞箱（walkR），不是 r：减速瓦片对生物来说是"墙"，
    // 墙体判定就必须与走路箱同源，否则大怪会被一丛叶子卡死。
    if (map && map.mobBlockedAt && map.mobBlockedAt(this.x, this.y, (this.walkR || this.r) * 0.9)) {
      const blockedR = (this.walkR || this.r) * 0.9;
      const okX = !map.mobBlockedAt(this.x, py, blockedR);
      const okY = !map.mobBlockedAt(px, this.y, blockedR);
      if (okX && !okY) { this.y = py; this.vy = 0; }
      else if (okY && !okX) { this.x = px; this.vx = 0; }
      else { this.x = px; this.y = py; this.vx = 0; this.vy = 0; }
      // 【脱困：方向只选一次】以前这里只打 blockedT，AI 每 tick 都看不到"哪条轴是通的"，
      // 只能自己瞎转 —— 熊蜂没有游走状态机，表现就是贴着墙左右抖（看着像一直撞墙）。
      // 现在用单轴滑动的结果直接给一个可行方向，并在 escapeT 内不许再改：
      //   只有 x 通 -> 沿 ±x 走；只有 y 通 -> 沿 ±y 走；都不通 -> 反着来 + 一点随机。
      if (this.ai) {
        this.ai.blockedT = 0.6;
        if (!(this.ai.escapeT > 0)) {
          let a = (this.ai.dirA == null) ? (this.facing + Math.PI) : this.ai.dirA;
          if (okX && !okY) a = (preVx >= 0) ? 0 : Math.PI;
          else if (okY && !okX) a = (preVy >= 0) ? Math.PI / 2 : -Math.PI / 2;
          else a = wrapAngle(this.facing + Math.PI + rand(-0.5, 0.5));
          if (this.ai.dirA != null || this.ai.sPath) this.ai.dirA = wrapAngle(a);
          this.ai.escapeT = 0.7;
        }
      }
    }
    // —— 3.3) 墙体（瓦片碰撞）也算堵住 ——
    // 判定口径：用移动前的真实速度算期望位移，且必须持续 ≥0.2s：
    // 刚起步/刚转向的几帧里阻尼还没把速度拉满，实际位移天然只有 30%，
    // 拿 AI 的 want 去比会把"正常起步"误判成撞墙 —— 全体生物每走一步就被打断、
    // 停下、随机换个方向再起步，表现就是"原地不动、疯狂转头"。
    const moved = dist(px, py, this.x, this.y);
    const spPre = Math.sqrt(preVx * preVx + preVy * preVy);
    if (this.ai && spPre > 20) {
      const expect = spPre * dt;
      if (expect > 0.4 && moved < expect * 0.25) this.ai.stuckT = (this.ai.stuckT || 0) + dt;
      else this.ai.stuckT = 0;
      if ((this.ai.stuckT || 0) >= 0.2) {
        this.ai.blockedT = Math.max(this.ai.blockedT || 0, 0.5);
        this.ai.stuckT = 0;
      }
    }
    // —— 4) 把实际位移回馈给 AI，它靠这个判断"这趟走完了" ——
    MobAI.notifyMoved(this.ai, moved, this, dt);
    // —— 5) 朝向跟随真实移动方向；停下来就保持当前朝向（下一趟再转）——
    // 【大招期间例外】：自转的朝向由大招自己驱动（蜘蛛自转），这里绝不能覆盖。
    const sp = Math.sqrt(this.vx * this.vx + this.vy * this.vy);
    if (!this.ultHold && !(typeof MobFX !== 'undefined' && MobFX.facingLocked(this))
      && sp > this.speed * 0.12) {
      // wrapAngle：绕圈追击时朝向会无限累加（AI 的 heading 也是），写回时归一
      this.facing = wrapAngle(lerpAngle(this.facing, Math.atan2(this.vy, this.vx), clamp(dt * 7, 0, 1)));
    }
    if (typeof MobFX !== 'undefined') MobFX.tickMob(this, dt, player);
  }

  draw(ctx) {
    this._ensureShape();          // 客户端视图也要建外形（见 _ensureShape）
    // 出场/退场/红闪全部由 EntityFX 统一算好；这里只读取合成后的 alpha/scale。
    // 生物不做呼吸/浮动特效（用户明确要求），尺寸只由出场 Q 弹与退场缩放决定。
    const fx = EntityFX.visual(this);
    // 多节生物：头节/身体节用不同贴图。本节贴图【没加载成功】时退回物种贴图，
    // 否则 drawMob 会直接 return —— 表现就是"整条蜈蚣没有头"（12_h 素材 404/缓存损坏时）。
    let key = 'mob' + (this.artSvg || this.svg);
    if (!SpriteStore.ready(key) && this.artSvg && this.artSvg !== this.svg) {
      key = 'mob' + this.svg;
    }
    const rot = this.facing + this.artRot;  // 头始终朝向移动方向
    // drawSize = 视觉直径 = 碰撞箱直径；贴图已按图案包围盒裁剪，正好撑满它
    // 步态（蜘蛛等）：按本帧位移累计 gait，站立不动时腿就停住。
    // 在 draw 里算而不是 update 里，是为了让客户端视图（不走 update）也同步摆动。
    if (this.gaitSprite && !this.dead) {
      if (this._gaX != null) {
        const gd = Math.hypot(this.x - this._gaX, this.y - this._gaY);
        if (gd > 0.01 && gd < this.drawSize) this.gait += gd;   // 传送/回插不计数
      }
      this._gaX = this.x; this._gaY = this.y;
      if (typeof SpiderGait !== 'undefined') SpiderGait.ensure();
    }
    const gait = (this.gaitSprite && typeof SpiderGait !== 'undefined' && SpiderGait.ready())
      ? SpiderGait.legs(this.drawSize, this.gait) : null;
    // 步态生物（蜘蛛）的实际绘制键 = 无腿身体：红闪剪影必须跟它同源，
    // 否则红闪用的还是【带腿的旧剪影】，腿摆起来红闪却不动（观感就是"红闪没跟上"）。
    let keyBody = key;
    if (gait) keyBody = 'mob21_body';
    // 挂在身上的子实体（Hornet 尾针）：图层在【身体之下】。它用世界坐标绘制，
    // 所以放在 EntityFX.draw 之外，但 alpha/scale 仍取引擎合成值（唯一来源）。
    if (!this.dead && typeof MobFX !== 'undefined') {
      this._drawScale = fx.scale;
      this._drawAlpha = fx.alpha;
      MobFX.drawMob(ctx, this);
      this._drawScale = null; this._drawAlpha = null;
    }
    // ★ 本体统一走 EntityFX.draw：入场/退场/渐隐由引擎施加，paint 里全部用局部坐标 (0,0)。
    EntityFX.draw(ctx, this, () => {
      ctx.save();
      if (gait) {
        // 八条腿【矢量绘制】（在身体之下）+ 无腿身体贴图：
        // 腿的相位由 gait 连续驱动 —— 不预渲染帧，任何缩放/角度都是矢量锐边。
        if (!SpriteStore.ready(keyBody)) {
          const url = SpiderGait.bodyUrl();
          if (url && !SpriteStore.images[keyBody]) SpriteStore.load(keyBody, url);
        }
        ctx.save();
        if (rot) ctx.rotate(rot);
        const pv = SpriteStore.mobPivot(keyBody);   // 与身体贴图同一轴心，腿才压得准
        ctx.translate(-this.drawSize / 2 - pv.x * this.drawSize,
          -this.drawSize / 2 - pv.y * this.drawSize);
        // 受击时腿【一起变红】：红闪剪影只覆盖身体贴图，腿是矢量画的，必须自己变红
        ctx.strokeStyle = (this.hurtT > 0 && !this.dead) ? '#ff4040' : '#333';
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.lineWidth = gait.lw;
        ctx.beginPath();
        for (const l of gait.legs) {
          ctx.moveTo(l[0], l[1]);
          ctx.quadraticCurveTo(l[2], l[3], l[4], l[5]);
        }
        ctx.stroke();
        ctx.restore();
        // ② 身体（无腿贴图，压在腿上面）
        drawMob(ctx, keyBody, this.drawSize, 0, 0, rot, 1, null);
      } else {
        // 物种自绘本体（可选）：返回 true = 本体已画完，跳过贴图。
        // 引擎不认识具体物种，只问 MobFX（与 PetalFX.drawBody 完全对称）；
        // 红闪/名牌/碰撞仍走下面的通用链路。
        const painted = (typeof MobFX !== 'undefined' && MobFX.drawBody) ? MobFX.drawBody(ctx, this) : false;
        if (!painted) drawMob(ctx, key, this.drawSize, 0, 0, rot, 1, null);
      }
      // 物种自绘的叠加层（引擎只问 MobFX，不认识具体物种）：兵蚁的翅膀/小牙摆动走这里。
      if (typeof MobFX !== 'undefined') MobFX.drawOver(ctx, this);
      // 瓢虫随机斑点：与本体同变换（旋转/缩放/透明度），受击由整体红色滤镜统一表现。
      // clip 在红色鞘翅内圈（0.48×drawSize），保证圆点永远不越界到圈外；
      // 画完后把独立的描边圈图层盖回最上层 -> 圆点压在描边之下。
      if (this.dots && this.dots.length) {
        ctx.save();
        ctx.rotate(rot);
        ctx.beginPath();
        ctx.arc(0, 0, 0.48 * this.drawSize, 0, TAU);
        ctx.clip();
        ctx.fillStyle = this.dotColor || '#111';   // 斑点颜色（瓢虫黑 / 丛林瓢虫浅红）；受击由整体红色滤镜统一表现
        for (const d of this.dots) {
          ctx.beginPath();
          ctx.arc(d.x * this.drawSize, d.y * this.drawSize, d.r * this.drawSize, 0, TAU);
          ctx.fill();
        }
        ctx.restore();
        // 描边圈盖回（与本体同变换，按对齐矩形落位；仅普通瓢虫有独立描边圈素材）
        const ring = this.hasRing ? SpriteStore.getImage(LADYBUG_RING_KEY) : null;
        if (ring) {
          ctx.save();
          ctx.rotate(rot);
          const R = LADYBUG_RING_RECT;
          ctx.drawImage(ring,
            (R[0] - 0.5) * this.drawSize, (R[1] - 0.5) * this.drawSize,
            R[2] * this.drawSize, R[3] * this.drawSize);
          ctx.restore();
        }
      }
      // 受伤红闪（0.3s）：画的就是【碰撞箱形状】（多边形轮廓，没有轮廓才退回半径圆），
      // 和判定/技能/调试箱同一份数据，所以永远与看到的碰撞箱对齐、永不偏球。
      if (this.hurtT > 0 && !this.dead) {
        ctx.save();
        ctx.rotate(rot);
        EntityFX.drawHurtShape(ctx, this, 0, 0,
          (this.shape && this.shape.pts) || null, this.drawSize, this.r);
        ctx.restore();
      }
      ctx.restore();
    });
    // 名牌（参照 生物.png）：名称(上) + 血条(中) + 稀有度(下)。
    // 文字统一 Ubuntu 800 + 纯黑描边（与卡牌/悬浮框同款漫画字）；名称白色，稀有度用其本色。
    // 名牌模式：'classic'（普通生物 / 蜈蚣【头节】）= 名称 + 血条 + 稀有度，常显；
    //           'player' （蜈蚣【非头节】）= 只有血条、满血不显示、无名称无稀有度（见下方分支）。
    // 图像设置「显示生物血量条」关掉时整块名牌（名称 + 血条 + 稀有度）一起隐藏。
    const showHpBar = (typeof Settings === 'undefined') || Settings.get('showMobHpBar') !== false;
    if (showHpBar && !this.dead && !this.hiddenHpBar && (this.plateStyle || 'classic') === 'classic') {
      // 名牌（血条/名称/稀有度）一律用【common 等级的基准尺寸】，不随稀有度缩放 ——
      // 这样大怪小怪的名牌大小一致，远看也读得清。只有"比 common 还小"的生物才按比例收一点，
      // 免得血条比身体还宽。（当前所有生物都 ≥ common，所以实际上就是固定大小。）
      const fs = 12.6 * 0.6 * 1.2;        // 字号（名称/稀有度，当前 1.2 倍）
      const bh = HPBAR_H;
      const bodyBottom = this.y + this.r;                  // 图案实际底边（半径即 r）
      const nameY = bodyBottom + fs * 1.05;                // 名称基线（血条上方）
      const barY = nameY + fs * 0.34;                      // 血条顶
      const rarY = barY + bh + fs * 1.0;                   // 稀有度基线（血条下方）

      const rarCol = (typeof RARITIES !== 'undefined' && RARITIES[this.rarity])
        ? RARITIES[this.rarity].color : '#fff';
      const rarName = (typeof I18N !== 'undefined')
        ? I18N.t('Rarities/' + this.rarity + '/Name', this.rarity) : this.rarity;

      ctx.save();
      ctx.font = `800 ${fs.toFixed(1)}px ${CardRenderer.FONT}`;
      // 血条宽度按两端文字自动放宽（规则见 render/hp-bar.js 的 plateBarWidth）：
      // 上边一行只有名称，下边一行是 Summon 标签(左) + 稀有度(右) —— 两行分开判定，
      // 上下之间没有间距要求，只有同一行左右都有字时才需要 4 个半角间隔。
      // 这几段文字在个体的生命周期内不会变，所以只量一次（同屏几百只，别每帧 measureText）。
      if (!(this._plateW > 0)) {
        this._plateW = plateBarWidth(ctx, {
          base: HPBAR_W,
          rows: [
            { left: this.name, right: '' },
            { left: this.hpBarTag || '', right: rarName }
          ],
          stroke: fs * 0.16
        });
      }
      const bw = this._plateW;
      const bx = this.x - bw / 2, br = this.x + bw / 2;
      ctx.textBaseline = 'alphabetic';
      ctx.lineJoin = 'round'; ctx.miterLimit = 2;
      ctx.lineWidth = fs * 0.16;
      ctx.strokeStyle = '#000';

      // 名称（白色，左对齐到血条左端）
      ctx.textAlign = 'left';
      ctx.strokeText(this.name, bx, nameY);
      ctx.fillStyle = '#fff';
      ctx.fillText(this.name, bx, nameY);

      // 血条：圆角 + 深色描边，填充色随比例 绿→黄→红。
      // 黑框内先画淡灰缓冲条（慢速跟随、轻微过冲），再画主条（快速跟随）；
      // 两者平时重合，掉血瞬间缓冲条才露出来 —— 由 _tickHpSmooth 驱动。
      const rad = Math.min(bh / 2, 6);
      const gRatio = clamp((this.ghostHp == null ? this.hp : this.ghostHp) / this.maxHp, 0, 1);
      const dRatio = clamp((this.dispHp == null ? this.hp : this.dispHp) / this.maxHp, 0, 1);
      drawHpBar(ctx, {
        x: bx, y: barY, w: bw, h: bh, radius: rad,
        ratio: dRatio, ghost: gRatio, back: 'rgba(0,0,0,0.55)'
      });

      // 稀有度（本色，右对齐到血条右端）
      ctx.textAlign = 'right';
      ctx.lineWidth = fs * 0.16;
      ctx.strokeText(rarName, br, rarY);
      ctx.fillStyle = rarCol;
      ctx.fillText(rarName, br, rarY);

      // 额外标签（召唤物 = "Summon"）：与稀有度同一行、同一字号/描边，
      // 稀有度右对齐到血条右端，这个【左对齐】到血条左端，颜色固定 Unusual。
      if (this.hpBarTag) {
        const tagCol = (typeof RARITIES !== 'undefined' && RARITIES.unusual)
          ? RARITIES.unusual.color : '#5ee06a';
        ctx.textAlign = 'left';
        ctx.lineWidth = fs * 0.16;
        ctx.strokeText(this.hpBarTag, bx, rarY);
        ctx.fillStyle = tagCol;
        ctx.fillText(this.hpBarTag, bx, rarY);
      }
      ctx.restore();
    } else if (!this.dead && !this.hiddenHpBar && !this.hideBodyHpBar && showHpBar && (this.hpBarA || 0) > 0.001) {
      // 【主角血条模式】（多节生物的非头节，且生成后即使升为一段的头也保持此模式）：
      // 只画一条血条，贴在本体底边下方；满血不显示、掉血才渐显；不显示名称与稀有度。
      const bw = HPBAR_W, bh = HPBAR_H;
      const bx = this.x - bw / 2, barY = this.y + this.r + 4;
      const dRatio = clamp((this.dispHp == null ? this.hp : this.dispHp) / this.maxHp, 0, 1);
      ctx.save();
      ctx.globalAlpha = this.hpBarA;
      drawHpBar(ctx, { x: bx, y: barY, w: bw, h: bh, ratio: dRatio, back: 'rgba(0,0,0,0.55)' });
      const shR = clamp((this.shield || 0) / this.maxHp, 0, 1);
      if (shR > 0) {
        const sH = Math.max(3, bh * 0.78);         // 加粗（原 0.56）
        const sY = barY + (bh - sH) / 2;
        roundRectPath(ctx, bx + 1, sY, Math.max(sH, (bw - 2) * shR), sH, sH / 2);
        ctx.fillStyle = '#ffffff'; ctx.fill();     // 纯白、无黑描边
      }
      ctx.restore();
    }
  }
}
