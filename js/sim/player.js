// sim/player.js — 玩家实体：移动/装填/花瓣轨道/无敌/死亡状态
'use strict';

// 花朵本体的红闪强度：比花瓣淡一点（时长与曲线仍由 sim/exit.js 统一给）。
const PLAYER_HURT_A = 0.4;
const PLAYER_POISON_HURT_T = 0.08;
// 换卡动画期间"装填暂停"（reloadHold）的冻结上限：0.4s = 10 tick（25Hz × 10）。
// 必须 > UI 的换卡动画时长（飞入 / 翻转各 0.22s），又要远小于任何装填时间，
// 这样"上行丢了放行那一拍"的权威副本最多多吃 0.4s，不会永久卡死。
// 详细来龙去脉见 Player._reloadHeld。
const RELOAD_HOLD_TICKS = 10;
// 换卡锁基础时长：官方「换卡后最低装填时间」= 2.5s（25Hz -> round(2.5*25)=63 ticks）。
// Reload 天赋逐级缩短（L1 2.0s / L2 1.5s / L3 1.0s / L4 0.5s / L5+ 0，取自官方
// assets/data/talents.json 的 tiers[].params[2]）；锁定期内该卡槽不能再次切换。
const SWAP_LOCK_TICKS_BASE = 63;

// 颜色插值（中毒脸的平滑过渡用）：#rrggbb -> #rrggbb
function lerpHex(a, b, t) {
  const pa = [1, 3, 5].map((i) => parseInt(a.slice(i, i + 2), 16));
  const pb = [1, 3, 5].map((i) => parseInt(b.slice(i, i + 2), 16));
  const c = pa.map((v, i) => Math.round(v + (pb[i] - v) * t));
  return '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('');
}

// 死因字符串：优先下发【文案键】（生物类型的 nameKey），让客户端按自己的语言翻译。
// 直接下发翻译好的名字是不行的 —— 快照由服务端产生，服务端只有一种语言，
// 中文玩家就会看到英文死因（或键名占位符）。客户端用 I18N.t(cause, cause) 兜底：
// 不是已知键的普通字符串原样显示。
// 服务端/客户端同源：src 是 Mob 时读 type.nameKey，没有就退回 type.name。
function deathCauseOf(src) {
  if (!src) return null;
  const ty = src.type || src;
  if (ty && ty.nameKey) return ty.nameKey;
  return (src.name || ty.name) ? (src.name || ty.name) : null;
}

class Player {
  constructor() {
    this.x = 0; this.y = 0; this.vx = 0; this.vy = 0;
    this.r = PLAYER_R_STD;   // 主角半径 = 原来的 0.6 倍 (≈13.2)
    this.baseR = this.r;     // 不含 Soil 加成的半径（平滑过渡的基准）
    this.facing = 0;
    this.baseSpeed = PLAYER_BASE_SPEED; this.speed = this.baseSpeed;  // 人物移速 = 当前(0.4倍)再放慢一半 = 0.5 倍于当前
    this.weight = rarityWeight('unusual');   // 花朵本体视为 unusual 生物的重量（玩家也是实体，参与重量推挤）
    // 阵营：玩家 = FACTION.PLAYER(0)（召唤物同阵营）。Mob.noteThreat 按阵营判"是不是敌人"，
    // 没有这个字段时玩家会被当成野生阵营，与所有普通生物同阵营 ——
    // 于是中立生物（工蚁 / 高稀有度瓢虫）挨打【永远不记仇】，只剩敌对型会主动追。
    this.faction = FACTION.PLAYER;
    this.maxHp = FLOWER_BASE_HP; this.hp = FLOWER_BASE_HP;   // Lv1 基础 200（随等级成长，见 recompute）
    this.baseMaxHp = this.maxHp;   // 不含 Soil 的生命上限（平滑过渡的基准）
    // Soil（泥土）装备加成：多件叠加。extraRadius 相加、flowerHp 相加、
    // speedMul（每件 0.75）按【乘积】叠加；实际生效值在 update 里平滑逼近。
    this.soilRadius = 0;
    this.soilHp = 0;
    this.soilSpeedMul = 1;
    this.xp = 0; this.level = 1; this.xpNext = (typeof xpForLevel === 'function') ? xpForLevel(1) : 15;
    this.slots = emptySlots();      // 花朵花瓣（主槽，已装备）
    this.subSlots = emptySlots();   // 副槽（临时存储，不参与装备）
    this.invBar = [];                              // 即时物品栏（底部常驻淡灰卡槽）
    this.backpack = [];                            // 背包库存（仅在背包面板可见）
    this.maxInvBar = 8;
    this.maxBackpack = 24;
    this.invuln = 0;
    // Second Chance 冷却：用模拟时钟 this.clock（秒）记到期时刻；重生时清零（重生后不再冷却）
    this.scCdUntil = 0;
    this.clock = 0;             // 单调递增计时器：InvulnFX 的时间基准（绝对到期时间）
    this.invulnSrc = {};        // 无敌来源表：{ 'spawn'|'hurt'|'petal:xxx': 到期时刻 }
    this.invulnTotal = 0;       // 本段无敌总时长（供光晕/血条做淡入淡出包络）
    this.invulnA = 0;           // 无敌视觉强度（平滑 0..1：光晕亮度、血条金白程度）
    this.poisonFx = 0;          // 中毒视觉强度（平滑 0..1：脸色/嘴型过渡）
    this.hurtInvuln = 0;        // 受伤无敌帧计时（只免伤、不出任何无敌特效）
    this.armor = 0;             // 花朵护甲：受击结算 = max(攻-甲, 0)
    // ---- Jungle 装备型被动 ----
    this.rootLayers = 0;        // Root：已积累的护甲层数
    this.rootT = 0;             // Root：下一层计时
    this.rootArmorPer = 0;      // Root：每层护甲值
    this.rootInterval = 2;
    this.rootLimit = 10;
    this.knockbackMul = 1;      // Rubber：受到击退的倍率
    this.evasion = 0;           // Talisman：花朵闪避概率（多张乘法叠加，0~<1）
    this.poisonResist = 0;      // Lotus：每秒毒伤减免（多张加法叠加）
    this.aggroRangeMul = 1;     // Poo：生物对玩家的仇恨距离倍率（存活时生效，不叠加）
    this.goldenReloadMul = 1;   // Golden Leaf：装填缩减（乘积）
    this.yinYangCount = 0;      // 阴阳数量
    this.spinDir = 1;           // 花瓣公转方向（偶顺奇逆）
    this.moundFreeT = 0;        // 离开白蚁丘后的免再入冷却（秒）
    // ---- 护盾（Amulet：过量治疗转化）----
    // 上限 = maxHp，随时间缓慢衰减（每秒 -2% maxHp）；受伤先扣盾再扣血。
    this.shield = 0;
    // Relic：花朵生命上限百分比加成（在 Health 天赋 / Soil 之后乘算）与灵能连接
    this.relicPerc = 0;
    this.hpScale = null;        // 上次应用的（天赋血量倍率 × Relic 倍率）签名
    this.psionic = false;       // 自身带灵能连接（装备 Relic）
    this.psionicAura = false;   // Eternal+ Relic：给附近友方花朵附加灵能连接
    // ---- ocean 花瓣相关 ----
    this.dmgDebt = 0;           // Sponge：待偿还的伤害债务（每秒按 period 均匀扣血）
    this.spongeK = 1;           // Sponge：花朵生命倍率（0.5 = 减半）
    this.spongePeriod = 0;      // Sponge：债务偿还周期（秒，0 = 未装备）
    this.deadLeafBonus = 0;     // Dead Leaf：花瓣血量加成（加算、基于基础血量）
    this.reloadPenaltyMul = 1;  // Dead Leaf：所有花瓣装填时长惩罚（乘法）
    this._coralStage = {};      // Coral：每槽当前碎裂阶段（0 完整 1 两块 2 四块）
    this.saltRarity = null;     // Salt：反弹用的最高稀有度（未装备 = null）
    this.saltK = 0;             // Salt：反弹比例（st.damageReflection）
    this.bodyDmg = FLOWER_BODY_DMG;  // 花朵本体攻击（体伤）；recompute() 会再次同步

    this.hurtT = 0;             // 受伤红色滤镜剩余时间（由 EntityFX.hurt 设定，update 里衰减）
    this.kbX = 0; this.kbY = 0; // 反弹冲量速度（px/s，指数衰减到 0）
    this.hpBarA = 0;            // 血条显示透明度（非满血渐显 0.3s / 满血渐隐 0.3s）
    this.deathRot = 0;          // 死亡时本体固定的随机旋转角
    this.dead = false; this.corpseT = 0;
    this.breath = 0; this.moving = false;
    this.spin = 0;              // 花瓣环绕角度
    this.petals = [];           // 花瓣实体（各自有实际坐标与速度）
    // 已离场的花瓣实体：走 EntityFX 退场，播完由这张受控表回收。
    this.petalExit = createEntitySet('petal');
    // 场级实体（网）的唯一客户端容器：服务端下发的玩家网 + 蜘蛛网合并成一张表。
    // 网没有碰撞箱、不占轨道位、不参与伤害，只按半径挂状态（服务端算，客户端只画）。
    this.netWebs = null;
    // 权威侧的网容器（只有 LocalServer 会注入，指向 server.fields）：
    // 客户端没有它，于是"客户端自己造一张有减速效果的网"在结构上不可能发生。
    this.webSink = null;
    // 一卡多批（Pollen / Honey）：每个槽一个"世代号"。脱轨的实体【继续留在 this.petals】
    // 里（stationary），新一批实体用递增的世代号区分 —— 花瓣实体始终是同一套东西，
    // 不区分"跟着玩家的"和"放在地上的"，绘制/碰撞/战斗/仇恨全部复用同一条路径。
    this._petalGen = [];
    this.reload = [];           // 主槽装填状态：{ card, age, dur } | null（与 slots 等长）
    this.reloadHold = [];       // 主槽装填暂停标记：换卡动画播放期间为 true（UI 置位/清除）
    this.swapLock = [];         // 换卡锁：每列剩余 tick（换卡后短暂禁止再次切换该列）
    this.swapLockDur = SWAP_LOCK_TICKS_BASE;   // 换卡锁时长（tick，受 Reload 天赋缩短）
    this.slowTile = false;      // 是否站在减速瓦片（foliage/seaweed/vine）上：移速 ×0.4 + 花瓣待加载
    this.name = 'Flower';
    // 模式状态：空格=reach、Shift=detect
    this.mode = 'normal';        // 'normal' | 'reach' | 'detect'
    this.modeT = 0;              // 模式过渡进度 0->1（0.15s）
    this.age = 0;                // 出场计时：脸部 Q 弹（EntityFX.pop，重生时归零重播）
    this.killedBy = null;        // 死因（生物名称），死亡界面显示用
    // 遁地（Shovel）：burrowT = 剩余时长（秒）、burrowDur = 本次总时长、stealth = 隐身+无碰撞箱。
    // 客户端预测副本与服务端权威副本都按同一份装备/模式/装填状态推进，两端自然一致。
    this.burrowT = 0;
    this.burrowDur = 0;
    this.stealth = false;
  }

  recompute() {
    // 装备加成（装上即生效，与装填进度无关；同类可叠加）。数值由 PetalFX.bonus 提供：
    //   rotSpeed：Faster   → 最大转速
    //   reach   ：Third Eye → reach 模式的花瓣外伸距离
    //   sight   ：Antennae  → 视野放大比例，相机缩放 = 1/(1+sight)
    // 花瓣的 type.spd 只描述花瓣自身飞行速度，不参与玩家移速。
    let rotBonus = 0, reachBonus = 0, sightBonus = 0, healBonus = 0, pullBonus = 0;
    // Soil（泥土）：额外半径 / 花朵生命上限（相加）、移速倍率（相乘）
    let extraRadius = 0, flowerHp = 0, speedMul = 1;
    let relicPerc = 0, hasRelic = false, relicAura = false;
    let spongeK = 1, spongePeriod = 0, deadLeafBonus = 0, reloadPenaltyMul = 1;
    let magnetPickup = 0, saltRarity = null, saltK = 0;
    const seenType = Object.create(null);
    this.slotActive = [];        // 每格是否生效（不可堆叠花瓣的重复件为 false）
    this.accessories = [];       // 装备型饰品：不进入轨道，直接画在人物身上
    for (let i = 0; i < this.slots.length; i++) {
      const p = this.slots[i];
      let active = !!p;
      // 不可堆叠：只有最左边那格生效，其余同类显示为未装填
      if (p && p.type.stackable === false) {
        if (seenType[p.type.key]) active = false;
        else seenType[p.type.key] = 1;
      }
      this.slotActive[i] = active;
      if (!p || !active) continue;
      if (typeof PetalFX !== 'undefined' && PetalFX.bonus) {
        const b = PetalFX.bonus(p.type, p.rarity);
        rotBonus += b.rotSpeed || 0;
        reachBonus += b.reach || 0;
        sightBonus += b.sight || 0;
        healBonus += b.healBonus || 0;      // Healing Bonus（Basil）：同类可叠加，求和
        extraRadius += b.extraRadius || 0;  // Soil：额外半径（可叠加）
        flowerHp += b.flowerHp || 0;        // Soil：花朵生命上限（可叠加）
        speedMul *= (b.speedMul == null) ? 1 : b.speedMul;   // Soil：移速倍率（乘积）
        pullBonus += b.pullRange || 0;      // 花瓣吸引范围（px，可叠加）
      }
      if (p.type.accessory && !p.type.invisible) this.accessories.push({ card: p, slot: i });
      // ---- ocean 花瓣的装备型被动（与 Soil 同路：装备即生效，求和/乘积进同一批字段）----
      if (p.type.sponge) {
        const ss = (typeof petalStatsFor === 'function') ? petalStatsFor(p.type, p.rarity) : null;
        if (ss) {
          spongeK = 1 - (ss.flowerHealthPercNeg || 0);
          spongePeriod = ss.period || 0;
        }
      }
      if (p.type.petalHealthBuff) {
        const ss = (typeof petalStatsFor === 'function') ? petalStatsFor(p.type, p.rarity) : null;
        if (ss) {
          deadLeafBonus += ss.petalHealthBonus || 0;
          reloadPenaltyMul *= 1 + (ss.reloadPercInc || 0);
        }
      }
      if (p.type.pickupRange) {
        const ss = (typeof petalStatsFor === 'function') ? petalStatsFor(p.type, p.rarity) : null;
        if (ss) magnetPickup += ss.pickUpRange || 0;
      }
      if (p.type.reflect) {
        const ss = (typeof petalStatsFor === 'function') ? petalStatsFor(p.type, p.rarity) : null;
        // Salt 不可堆叠；按【最高稀有度】那片生效
        if (ss && (!saltRarity || (typeof RARITY_ORDER !== 'undefined' && RARITY_ORDER.indexOf(p.rarity) > RARITY_ORDER.indexOf(saltRarity)))) {
          saltRarity = p.rarity; saltK = ss.damageReflection || 0;
        }
      }
      // Relic：花朵生命上限 +%（在 Health 天赋 / Soil 之后乘算）；装备即生效（不可堆叠）
      if (p.type.relic) {
        const rs = (typeof petalStatsFor === 'function') ? petalStatsFor(p.type, p.rarity) : null;
        relicPerc += (rs && rs.flowerHealthPerc) || 0;
        hasRelic = true;
        if (rs && rs.relicAura) relicAura = true;
      }
    }
    this.relicPerc = relicPerc;
    this.psionic = hasRelic;
    this.psionicAura = relicAura;
    const hadSponge = this.spongePeriod > 0;
    this.spongeK = spongeK;
    this.spongePeriod = spongePeriod;
    this.deadLeafBonus = deadLeafBonus;
    this.reloadPenaltyMul = reloadPenaltyMul;
    this.saltRarity = saltRarity;
    this.saltK = saltK;
    // Sponge 卸下（或换掉）：剩余债务一次性结算
    if (hadSponge && !(spongePeriod > 0) && this.dmgDebt > 0) {
      const d = this.dmgDebt; this.dmgDebt = 0;
      this.hp -= d; this.dmgTaken = (this.dmgTaken || 0) + d;
      if (this.hp <= 0) { this.hp = 0; if (typeof this.die === 'function') this.die(); }
    }
    // maxHp 只由构造函数与重生入口维护，换装不重置（?hp=N 依赖这一点）。
    // Soil：移速倍率是"乘积叠加"，直接乘在基础移速上（上限移速同步下降）。
    this.speed = this.baseSpeed * speedMul;
    // Soil 的目标加成（实际生效值在 update 里平滑逼近，见 _tickSoil）
    this.soilRadius = extraRadius;
    this.soilHp = flowerHp;
    this.soilSpeedMul = speedMul;
    // 等级成长（wiki）：基础体伤/基础生命每级 ×1.0565，54 级封顶；体伤再乘 Sharp Edges。
    const lvlBaseHp = (typeof flowerBaseHpForLevel === 'function')
      ? flowerBaseHpForLevel(this.level) : FLOWER_BASE_HP;
    const prevBaseHp = this.baseMaxHp;
    this.baseMaxHp = lvlBaseHp;
    this.bodyDmg = (typeof flowerBodyDmgForLevel === 'function')
      ? flowerBodyDmgForLevel(this.level) : FLOWER_BODY_DMG;
    // 最大转速 = 基础 + 所有 Faster 加成 − 所有 Heavy 的隐藏减速（两者一起求和）。
    // Heavy 的 rotSpeed 是【负值】（每张 -0.4 rad/s），所以这里只做加法就完成了"共同结算"，
    // 不需要按 slug 分支；它也不会出现在悬浮框里（tooltip 只显示 rotSpeed > 0 的行）。
    // 下限 0.1 rad/s：再重也还能转（用户口径）。
    this.rotMax = Math.max(ROT_MIN, PETAL_SPIN + rotBonus);
    this.reachBonus = reachBonus;
    // 视野（Antennae）：0 = 正常视野。相机缩放 = 1/(1+sight)（看得更远）。
    // 天赋区的 Antennae 与装备区的 Antennae 取【较大值】（Max），不是叠加。
    this.sightBonus = sightBonus;
    this.luck = 0;
    // 回血增幅：给 PetalFX.ctx.heal 用（最后结算，只乘一次）
    this.healBonus = healBonus;
    // 花瓣吸引范围（px）：花瓣【到生物轮廓边缘】的距离 ≤ 这个值就被强吸引过去。
    // 默认 PETAL_PULL_BASE_RANGE，数据/能力可加成（PetalFX.bonus 的 pullRange）。
    this.pullRange = Math.max(0, PETAL_PULL_BASE_RANGE + pullBonus);
    // 掉落物（花瓣）拾取半径加成（Magnetism 天赋，px）：花瓣被玩家捡进背包的范围
    this.pickupBonus = 0;
    // 【没有"换卡缓冲"】：装上 / 换上一张卡的装填时间 = 这张卡自己的 reload（reloadTimeOf，
    // 已含 Reload 天赋倍率）。曾经额外加过 2.5s 缓冲（Reload L1~L5 缩到 2.0~0.0s），
    // 结果卡面写着 Light 0.8s、实际要等 3.3s —— 用户口径"reload 完全货不对板"，已删除。

    // ---------------- 天赋加成（唯一入口）----------------
    // 天赋是"账户级永久加成"，和装备加成一样在 recompute 里【叠加到同一个字段】，
    // 不另开第二套属性通道。数值口径见 js/talents-data.js 的 effect 字段。
    //   · 倍率类（血量/伤害）与装备加成【相乘】：两者来源不同，都该生效；
    //   · 加算类（距离/视野/转速）直接加到对应字段。
    const tal = (this.talents && typeof Talents !== 'undefined') ? this.talents : null;
    if (tal) {
      const lvOf = (k) => (typeof tal[k] === 'number' ? tal[k] : 0);
      const effOf = (k) => {
        const l = lvOf(k);
        if (l <= 0) return null;
        const t = Talents.tier(k, l);
        return (t && typeof t.effect === 'number') ? t.effect : null;
      };
      // 花朵基础血量倍率（Health）：按 baseMaxHp × 倍率 + Soil 重算目标上限，
      // 再按原血量百分比缩放当前血量 —— 重复 recompute / 快照先到都不会叠乘。
      const hpMul = effOf('health') || 1;
      const prevHpMul = this.talentHpMul || 1;
      this.talentHpMul = hpMul;
      if (hpMul !== prevHpMul) {
        const baseHp = (this.baseMaxHp > 0) ? this.baseMaxHp : FLOWER_BASE_HP;
        const prevMax = (this.maxHp > 0) ? this.maxHp : baseHp;
        const targetMax = (baseHp * hpMul + (this.soilHp || 0)) * (1 + (this.relicPerc || 0)) * (this.spongeK || 1);
        if (targetMax > 0) {
          const ratio = Math.max(0, Math.min(1, this.hp / prevMax));
          const k = targetMax / prevMax;
          this.maxHp = targetMax;
          this.hp = Math.min(this.maxHp, ratio * this.maxHp);
          if (this.dispHp != null) this.dispHp = Math.min(this.maxHp, this.dispHp * k);
          if (this.ghostHp != null) this.ghostHp = Math.min(this.maxHp, this.ghostHp * k);
        }
      }
      // 花瓣血量倍率（Petal Health）：生成实体时乘到 maxHp 上
      const phMul = effOf('petalHealth');
      this.talentPetalHpMul = phMul || 1;
      // 身体伤害倍率（Sharp Edges）
      const bdMul = effOf('sharpEdges');
      if (bdMul) this.bodyDmg = this.bodyDmg * bdMul;
      // 攻击距离（Reach，px 加算）
      const reachAdd = effOf('reach');
      if (reachAdd) this.reachBonus = (this.reachBonus || 0) + reachAdd;
      // 视野（Antennae）：天赋与装备触角取 Max，不是相加（官方口径：两者不叠加）
      const sightAdd = effOf('antennae');
      this.sightBonus = Math.max(sightBonus, sightAdd || 0);
      // 花瓣转速（Petal Rotation，rad/s 绝对值：天赋直接定死上限）
      const rotAbs = effOf('petalRotation');
      if (rotAbs) this.rotMax = Math.max(this.rotMax, rotAbs);
      // 装填时间缩减（Reload，比例）：存成倍率，reloadTimeOf 消费（L1~L5 = -10%~-40%）
      const rl = effOf('reload');
      this.talentReloadMul = rl ? Math.max(0.05, 1 - rl) : 1;
      // Reload 天赋附带：换卡后最低装填时间（2.5s 起，每级 -0.5s，L5+ 为 0）→ 换卡锁时长（tick）
      {
        const rlLv = lvOf('reload');
        let swapSec = 2.5;
        if (rlLv > 0 && typeof Talents !== 'undefined' && Talents.tier) {
          const rt = Talents.tier('reload', rlLv);
          if (rt && Array.isArray(rt.params) && rt.params.length > 2 && Number.isFinite(rt.params[2])) {
            swapSec = rt.params[2];
          }
        }
        this.swapLockDur = Math.max(0, Math.round(swapSec * TICK_HZ));
      }
      // 治疗倍率（Medic）：healBonus 是"加成量"，天赋给的是"倍率"（1.15 = +15%），与 Basil 相加
      const medMul = effOf('medic');
      if (medMul) this.healBonus = (this.healBonus || 0) + (medMul - 1);
      // Magnetism（磁力，px 加算）：只加【花瓣拾取半径】pickupBonus ——
      // 即花瓣（掉落物）被玩家捡进背包的范围（服务端 combat.js 的 pickRange / 客户端预测的 pickR）。
      // 【不是】花瓣吸引范围 pullRange（那是花瓣被拉向生物轮廓的"吸附距离"，与拾取无关）。
      const magAdd = effOf('magnetism');
      this.pickupBonus = magAdd || 0;
      // 额外主槽（Loadout）：由槽位数量入口消费（见 Game._resizeSlots / 服务端 slotsOf）
      const slotAdd = effOf('loadout');
      this.talentExtraSlots = slotAdd || 0;
      // Rigid Body：碰撞不吃冲量（physicsPush 读这个标记）
      this.noKnockback = !!lvOf('rigidBody');
      // 毒伤倍率（Poison）：所有玩家造成的毒伤 ×1.0625^级（eff 已累乘）
      const pMul = effOf('poison');
      this.talentPoisonMul = pMul || 1;
      // Concentrated Poison：毒每秒 +20%、持续 -16.7%（施加毒时由 _applyMobPoison 消费）
      this.talentConcPoison = !!lvOf('concentratedPoison');
      // Body Toxicity：碰撞时附带 0.6×体伤的毒，持续 1 秒（0 = 未点）
      const bt = effOf('bodyToxicity');
      this.talentBodyToxicity = bt || 0;
      // Summoner：召唤物血量倍率（_spawnSummon 生成时乘到 maxHp 上）
      const sm = effOf('summoner');
      this.talentSummonerMul = sm || 1;
      // Duplicator 等级（_syncPetals 的多体花瓣副本数消费）
      this.talentDuplicator = lvOf('duplicator');
    } else {
      this.talentHpMul = 1;
      this.talentPetalHpMul = 1;
      this.talentReloadMul = 1;
      this.swapLockDur = SWAP_LOCK_TICKS_BASE;
      this.talentExtraSlots = 0;
      this.talentPoisonMul = 1;
      this.talentConcPoison = false;
      this.talentBodyToxicity = 0;
      this.talentSummonerMul = 1;
      this.talentDuplicator = 0;
      this.noKnockback = false;
      this.luck = 0;
      this.pickupBonus = 0;
    }
    // Magnet 花瓣：拾取范围加成只在【花瓣存活（装填完成）时】生效（见 _tickMagnet）——
    // 这里只记录不含 Magnet 的基数（Magnetism 天赋）。
    this._pickupBase = this.pickupBonus || 0;
    this._magnetStatic = magnetPickup;   // 兼容旧字段（不再直接计入）
    // ---- Jungle 装备型被动：Root / Golden Leaf / Rubber / Yin Yang ----
    {
      let rootPer = 0, rootInt = 2, rootLim = 10, rootCount = 0;
      let goldenMul = 1, kbBonus = 0, yy = 0;
      for (let i = 0; i < this.slots.length; i++) {
        const c = this.slots[i];
        if (!c || !c.type) continue;
        if (this.slotActive && this.slotActive[i] === false) continue;
        const ss = (typeof petalStatsFor === 'function') ? petalStatsFor(c.type, c.rarity) : null;
        if (!ss) continue;
        if (c.type.rootArmor) {
          rootCount++;
          rootPer = ss.flowerArmor || 0;
          if (ss.interval > 0) rootInt = ss.interval;
          if (ss.limit > 0) rootLim = ss.limit;
        }
        if (c.type.goldenReload) goldenMul *= Math.max(0, 1 - (ss.reloadPerc || 0));
        if (c.type.rubber) kbBonus += ss.flowerKnockback || 0;
        if (c.type.yinYang) yy++;
      }
      this.goldenReloadMul = goldenMul;
      this.knockbackMul = 1 + kbBonus;
      this.yinYangCount = yy;
      this.spinDir = (yy % 2 === 1) ? -1 : 1;
      if (!rootCount) { this.rootLayers = 0; this.rootT = 0; this.rootArmorPer = 0; this.armor = 0; }
      else {
        if (this.rootArmorPer !== rootPer) { this.rootLayers = 0; this.rootT = 0; }
        this.rootArmorPer = rootPer; this.rootInterval = rootInt; this.rootLimit = rootLim;
        if (this.rootLayers > rootLim) this.rootLayers = rootLim;
        this.armor = this.rootLayers * rootPer;
      }
    }
    // ---- Sewers 装备型被动：Talisman（花朵闪避，乘法叠加）/ Lotus（毒抗，加法叠加）----
    {
      let evadeKeep = 1, hasTalisman = false, poisonResist = 0;
      for (let i = 0; i < this.slots.length; i++) {
        const c = this.slots[i];
        if (!c || !c.type) continue;
        if (this.slotActive && this.slotActive[i] === false) continue;
        const ss = (typeof petalStatsFor === 'function') ? petalStatsFor(c.type, c.rarity) : null;
        if (!ss) continue;
        if (c.type.talisman && ss.flowerEvasion > 0) {
          evadeKeep *= (1 - Math.min(0.999, ss.flowerEvasion));
          hasTalisman = true;
        }
        if (c.type.lotus && ss.poisonResistance > 0) poisonResist += ss.poisonResistance;
      }
      // 闪避永远到不了 100%（官方口径）；装备多张按 1-∏(1-p) 叠乘
      this.evasion = hasTalisman ? Math.min(0.999, 1 - evadeKeep) : 0;
      this.poisonResist = poisonResist;
    }
    // ---- 生命上限统一重算（天赋血量倍率 × Relic 倍率）----
    // 天赋块里只处理「天赋倍率本身变了」的情况；这里再兜一次 Relic 变化（没点天赋也要生效）。
    {
      const hpMulF = this.talentHpMul || 1;
      const relicK = 1 + (this.relicPerc || 0);
      const scale = hpMulF * relicK * (this.spongeK || 1);
      const prevScale = this.hpScale;
      const baseChanged = Math.abs((prevBaseHp || lvlBaseHp) - lvlBaseHp) > 1e-6;
      this.hpScale = scale;
      if (baseChanged || (prevScale == null ? Math.abs(scale - 1) > 1e-6 : Math.abs(scale - prevScale) > 1e-6)) {
        const baseHp = (this.baseMaxHp > 0) ? this.baseMaxHp : lvlBaseHp;
        const prevMax = (this.maxHp > 0) ? this.maxHp : baseHp;
        const targetMax = (baseHp * hpMulF + (this.soilHp || 0)) * relicK * (this.spongeK || 1);
        if (targetMax > 0 && prevMax > 0) {
          const ratio = Math.max(0, Math.min(1, this.hp / prevMax));
          const k = targetMax / prevMax;
          this.maxHp = targetMax;
          this.hp = Math.min(this.maxHp, ratio * this.maxHp);
          if (this.dispHp != null) this.dispHp = Math.min(this.maxHp, this.dispHp * k);
          if (this.ghostHp != null) this.ghostHp = Math.min(this.maxHp, this.ghostHp * k);
        }
        this.hpScale = scale;
      }
    }
  }

  // 花瓣装填时长（秒）：唯一入口 petalReloadOf × Reload 天赋倍率。
  // 客户端预测副本与服务端权威副本共用这一份，保证两端冷却完全一致。
  reloadTimeOf(card) {
    const base = petalReloadOf(card);
    if (!(base > 0)) return base;
    const mul = (this.talentReloadMul > 0) ? this.talentReloadMul : 1;
    return base * mul * (this.reloadPenaltyMul || 1) * (this.goldenReloadMul || 1);
  }

  // Second Chance：致命伤时若天赋已点且冷却好了，给一段无敌并留 1 点血。
  // 冷却用 tick 数（TICK_HZ），由 update 每 tick 递减。
  _trySecondChance() {
    const lv = (this.talents && this.talents.secondChance) | 0;
    if (lv <= 0) return false;
    if (this.clock < (this.scCdUntil || 0)) return false;    // 冷却按模拟时钟算（秒）
    const dur = (lv >= 2) ? 1.5 : 0.3;                       // 无敌时长（秒）
    const cdSec = (lv >= 2) ? 30 : 60;
    // 必须走 InvulnFX（多来源无敌的唯一入口）：直接写 this.invuln 会被 InvulnFX.tick 的
    // sync 覆盖回 0（invulnSrc 里没有这一条）→ 实际只有 1 点血、没有无敌，下一击立刻死。
    // 无敌期间 invulnA -> 1：光晕 + 血条（头顶与左上角 HUD）插值到金色。
    if (typeof InvulnFX !== 'undefined') InvulnFX.add(this, 'secondChance', dur);
    else { this.invuln = Math.max(this.invuln || 0, dur); this.invulnTotal = Math.max(this.invulnTotal || 0, dur); }
    this.scCdUntil = this.clock + cdSec;
    this.hp = 1;
    return true;
  }

  // 受击结算：返回本次是否真正扣血（护甲已在调用方扣减），
  // 与是否致死无关（致死看 this.dead / this.hp）。
  // src = 伤害来源（Mob），致死时记录死因用于死亡界面。
  // invuln > 0 或 hurtInvuln > 0 时完全免伤，也不触发红闪。
  // Cotton / Rubber（仅闪电）：把对花朵的伤害转由花瓣吸收（按槽位从左到右）。
  // 返回剩余需要由花朵承担的伤害。
  _absorbByPetal(dmg, dtype) {
    if (!(dmg > 0) || !this.slots || !this.petals || !this.petals.length) return dmg;
    const lightning = (dtype === 'lightning');
    for (let i = 0; i < this.slots.length && dmg > 0; i++) {
      const c = this.slots[i];
      if (!c || !c.type) continue;
      if (this.slotActive && this.slotActive[i] === false) continue;
      const isCotton = !!c.type.cotton;
      const isRubber = lightning && !!c.type.rubber;
      if (!isCotton && !isRubber) continue;
      for (const b of this.petals) {
        if (!b || b.dead || b.slotIndex !== i) continue;
        if (!b.card || b.card.type !== c.type || b.card.rarity !== c.rarity) continue;
        if (!(b.hp > 0)) continue;
        const use = Math.min(b.hp, dmg);
        b.hp -= use; dmg -= use;
        if (typeof EntityFX !== 'undefined') EntityFX.hurt(b);
        if (b.hp <= 0) {
          b.hp = 0;
          if (this._srv && typeof this._srv._destroyPetal === 'function') this._srv._destroyPetal(b, this);
          else if (typeof this._killPetalBody === 'function') this._killPetalBody(b);
        }
        if (!(dmg > 0)) break;
      }
    }
    return Math.max(0, dmg);
  }

  hurt(dmg, src, dmgType) {
    if (this.dead || dmg <= 0) return false;
    if (this.invuln > 0 || this.hurtInvuln > 0) return false;
    const dtype = dmgType || 'normal';
    // Talisman：花朵闪避（物理伤害实例有概率被完全闪避；毒 / 电 / Sponge 债务不参与）
    if (this.evasion > 0 && dtype !== 'sponge' && dtype !== 'poison' && dtype !== 'lightning'
      && ((typeof combatTypeIsPhysical !== 'function') || combatTypeIsPhysical(dtype))) {
      if (Math.random() < this.evasion) {
        if (this._srv && typeof this._srv._evadeText === 'function') this._srv._evadeText(this);
        return false;
      }
    }
    // Cotton / Rubber：伤害先由花瓣吸收（Sponge 装备时碰撞伤害先转债务，不在此吸收）
    if (!(this.spongePeriod > 0) && typeof this._absorbByPetal === 'function') {
      dmg = this._absorbByPetal(dmg, dtype);
      if (!(dmg > 0)) {
        EntityFX.hurt(this);
        this.hurtInvuln = FLOWER_HURT_INVULN;
        return true;
      }
    }
    // 护盾先吸收：扣完盾还有剩余才扣血（盾吸收也触发红闪与受伤无敌帧）
    if (this.shield > 0) {
      const use = Math.min(this.shield, dmg);
      this.shield -= use;
      dmg -= use;
      if (dmg <= 0) {
        EntityFX.hurt(this);
        this.hurtInvuln = FLOWER_HURT_INVULN;
        return true;
      }
    }
    // Sponge：把本次伤害转成债务（在 period 秒内均匀扣完）；不立即扣血
    if (this.spongePeriod > 0) {
      this.dmgDebt += dmg;
      EntityFX.hurt(this);
      this.hurtInvuln = FLOWER_HURT_INVULN;
      return true;
    }
    this.hp -= dmg;
    // 本帧真实受到的伤害：抖屏/反馈只认这个数，不去猜"hp 变小了没" ——
    // 卸下 Soil 时 maxHp 变小会把 hp 钳下来，那不是挨打。
    this.dmgTaken = (this.dmgTaken || 0) + dmg;
    // Root：受到物理伤害移除一层护甲（毒/闪电不移除）
    if (this.rootLayers > 0) {
      const phys = (typeof combatTypeIsPhysical === 'function') ? combatTypeIsPhysical(dtype) : true;
      if (phys) { this.rootLayers--; this.armor = this.rootLayers * (this.rootArmorPer || 0); }
    }
    EntityFX.hurt(this);                // 红闪统一走实体引擎（时长/强度只有一个来源）
    this.hurtInvuln = FLOWER_HURT_INVULN;   // 受伤无敌帧：独立计时，只挡连续扣血，不产生任何无敌特效
    if (this.hp <= 0) {
      // 【Second Chance】：致命伤先问一次天赋，能保就不死（wiki：0.3s / 1.5s，冷却 60s / 30s）
      if (this._trySecondChance()) return true;
      this.hp = 0;
      this.killedBy = deathCauseOf(src);
      this.die();
    }
    return true;
  }

  // 离场朝向 = 【进入退场那一刻的画面朝向】（与 _drawPetalEntity 的取角规则逐条对应）。
  // 飞行体（Missile）的朝向由速度决定（flightRot）：死亡时若切回"轨道径向"，
  // 就会在消失的一瞬间歪一下 —— 所以退场必须定格在它当前看到的那个角度。
  _petalExitRot(b) {
    if (!b) return 0;
    if (b.flightRot != null) return b.flightRot + (b.flightSpin || 0);
    if (b.anchor) return 0;
    if (b.fxActive) return Math.atan2(b.y - this.y, b.x - this.x) + Math.PI / 2;
    return (b.stationary ? 0 : (b.drawRot != null ? b.drawRot : 0)) + (b.selfRot || 0);
  }

  // 花朵死亡：花瓣原地快速渐隐消失，本体随机旋转一个角度后保持不动（叉叉眼 + 哭脸）
  die() {
    this.dead = true; this.corpseT = 0;
    this.deathRot = rand(0, TAU);
    // 遁地中死亡：先取消隐身/无碰撞，否则尸体仍然"感知不到"
    this.burrowT = 0; this.burrowDur = 0; this.stealth = false;
    // 每个花瓣实体各自进入通用退场（多体花瓣本就是 N 个实体，无需特殊处理）
    for (const b of this.petals) {
      if (b.dead || b.exiting) continue;
      b.exitRot = this._petalExitRot(b);
      EntityFX.despawn(b);
      this.petalExit.adopt(b);
    }
    this.petals = [];
    this.vx = 0; this.vy = 0;
  }

  // Sponge 债务：每帧按 period 均匀扣血（不走 hurt 无敌帧；致死走同一条 die）
  _tickDebt(dt) {
    if (this.dead || !(this.dmgDebt > 0)) return;
    if (!(this.spongePeriod > 0)) { this.dmgDebt = 0; return; }
    let d = Math.min(this.dmgDebt, (this.dmgDebt / this.spongePeriod) * dt);
    this.dmgDebt -= d;
    if (typeof this._absorbByPetal === 'function') d = this._absorbByPetal(d, 'sponge');
    if (!(d > 0)) return;
    this.hp -= d;
    this.dmgTaken = (this.dmgTaken || 0) + d;
    if (this.hp <= 0) { this.hp = 0; if (!this.killedBy) this.killedBy = 'UI/Death/Cause/Sponge'; this.die(); }
  }

  // 中毒：按 StatusFX 记录的 dps 每帧连续扣血。
  // 不走 hurt()：它有 0.2s 受伤无敌帧，会把持续伤害吃掉大半。
  // 无敌期间不吃毒；致死仍走同一条 die()。
  _tickPoison(dt) {
    if (this.dead || typeof StatusFX === 'undefined') return;
    if (this.invuln > 0 || this.hurtInvuln > 0) return;   // 无敌不吃毒
    const rec = StatusFX.get(this, 'poison');
    if (!rec || !(rec.value > 0)) return;
    // Lotus：每秒毒伤先减去毒抗（多张加法叠加；减到 <=0 完全免疫）
    const dps = rec.value - (this.poisonResist || 0);
    if (!(dps > 0)) return;
    let dmg = dps * dt;
    if (!(dmg > 0)) return;
    if (typeof this._absorbByPetal === 'function') {
      dmg = this._absorbByPetal(dmg, 'poison');
      if (!(dmg > 0)) { EntityFX.hurt(this, PLAYER_POISON_HURT_T); return; }
    }
    if (this.shield > 0) {
      const use = Math.min(this.shield, dmg);
      this.shield -= use;
      dmg -= use;
      if (!(dmg > 0)) return;
    }
    this.hp -= dmg;
    this.dmgTaken = (this.dmgTaken || 0) + dmg;   // 真实伤害：抖屏口径（见 game.js）
    EntityFX.hurt(this, PLAYER_POISON_HURT_T);
    if (this.hp <= 0) {
      this.hp = 0;
      // 死因存【文案键】而不是译文：快照由服务端产生，服务端只有一种语言。
      if (!this.killedBy) this.killedBy = 'Status/Poison/Name';
      this.die();
    }
  }

  // ---- 场地型实体（Web 落地后的那张大网）----
  // 只有权威侧能造网：webSink 指向 server.fields（由 LocalServer.attach 注入），
  // 客户端没有 sink 时返回 null，其网一律来自快照（p.netWebs）。
  spawnWeb(x, y, radius, duration, card) {
    const sink = this.webSink;
    if (!sink || !(radius > 0)) return null;
    const f = {
      x, y, r: radius, t: 0,
      dur: (duration > 0) ? duration : 10,
      card: card || null,
      owner: 'player',     // 玩家网：只给【生物】挂减速（_fieldTick 按 owner 区分）
    };
    sink.add(f);           // add() 负责分配全局单调 netId（见 createEntitySet 的 idGen）
    return f;
  }

  // 按当前 slots 重建装填状态：出生 / 重生 / 传送 / 载入存档时用。
  _initReloads() {
    this.reload = this.slots.map((c) => c ? {
      card: c, age: 0,
      dur: this.reloadTimeOf(c)
    } : null);
    this.reloadHold = this.slots.map(() => false);
    this.swapLock = this.slots.map(() => 0);
  }

  // 出生 / 重生的唯一重置入口：客户端预测副本与服务端权威副本都必须走这里。
  // 重置字段必须覆盖花瓣实体、_petalGen 与 reloadHold：
  // 世代号残留会让快照键永久失配（花瓣不掉血、不碎），reloadHold 残留会让该槽卡在暂停态。
  resetForSpawn(pos) {
    if (pos) { this.x = pos.x; this.y = pos.y; }
    this.vx = 0; this.vy = 0;
    this.hp = this.maxHp;
    this.shield = 0;
    this._coralStage = {};
    this.dmgDebt = 0;
    this.dmgTaken = 0;              // 复活清掉"上一世最后一击"的抖屏计数
    this.dead = false; this.corpseT = 0; this.deathRot = 0;
    this.hurtT = 0; this.killedBy = null;
    this.hurtInvuln = 0;
    this.rootLayers = 0; this.rootT = 0; this.armor = 0;
    this.moundFreeT = 0;
    this.swapLock = this.slots ? this.slots.map(() => 0) : [];
    this.aggroRangeMul = 1;
    // 状态效果一并清空：重生不继承毒伤
    if (typeof StatusFX !== 'undefined') this.status = [];
    this.poisonFx = 0;                     // 脸色/嘴型从"中毒"平滑回到正常
    this.invuln = 0; this.invulnSrc = {}; this.invulnTotal = 0; this.invulnA = 0;
    this.age = 0;
    this.dispHp = this.hp; this.ghostHp = this.hp; this.ghostV = 0;
    // 花瓣实体：【走退场通道】而不是直接清空数组。
    // 以前这里是 this.petals = [] —— 上一世的花瓣瞬间蒸发，玩家点 Continue 重生时
    // 看到的就是"啪一下没了"，没有渐大渐隐（用户报的"continue 没有按退场动画处理"）。
    this._clearPetalsAnimated();
    this._petalGen = [];
    // 场上的网不属于这条命的状态：权威侧由 LocalServer 自己按时长回收，
    // 客户端镜像表 netWebs 只跟随快照，这里都不动。
    this.netPetals = null;                 // 旧快照键映射作废，避免重生瞬间串状态
    // 遁地状态不属于"下一条命"：重生必须清掉，否则会带着隐身出生。
    this.burrowT = 0; this.burrowDur = 0; this.stealth = false;
    this._initReloads();
    // Second Chance 冷却：重生后不再有冷却（直接清零）
    this.scCdUntil = 0;
    // 传送门状态不属于"下一条命"：重生/换图后不该带着上一次的冷却与旋转
    this.portalSpin = 0; this.portalPull = 0; this.portalFreeT = 0;
    InvulnFX.add(this, 'spawn', FLOWER_SPAWN_INVULN);
    return this;
  }

  // 【清空花瓣的唯一通道】：所有"花瓣该下架"的场景（重生 / 换图 / 遁地）都走这里。
  // 以前三个地方各写一遍，其中两处是 `this.petals = []` 直接抹掉 ——
  // 那些实体会瞬间消失（没有渐大渐隐退场），玩家看到的就是"啪一下没了"。
  // 走 EntityFX.despawn + petalExit.adopt 之后，它们会正常播完退场再由 sweep 回收。
  _clearPetalsAnimated() {
    for (const b of this.petals) {
      if (!b || b.dead) continue;
      b.dead = true;
      b.exitRot = this._petalExitRot(b);
      if (typeof EntityFX !== 'undefined') EntityFX.despawn(b);
      if (this.petalExit) this.petalExit.adopt(b);
    }
    this.petals = [];
  }

  // 传送（换地图）的唯一入口：只搬位置 + 清花瓣实体/世代号 + 重新装填。
  // 【刻意不复用 resetForSpawn】：传送不是重生 —— 不能回血、不能清中毒、不能给出生无敌，
  // 否则"穿一道门"就成了免费治疗。走路进新地图和走路进隔壁房间应当完全等价。
  warpTo(pos) {
    if (pos) { this.x = pos.x; this.y = pos.y; }
    this.vx = 0; this.vy = 0;
    // 花瓣实体属于上一张地图：走同一条退场通道（新地图从待加载开始，观感与换装一致）
    this._clearPetalsAnimated();
    this._petalGen = [];
    this.netPetals = null;                 // 旧快照键映射作废
    this.portalSpin = 0; this.portalPull = 0;
    // 传送落地冷却（秒）：> 0 时不吃任何门的引力、也不累计读条。
    // 落点就在门心，没有这个时间窗就会被同一道门立刻吸回去。
    // 服务端 warp 时置成 PORTAL_COOLDOWN，随快照同步到客户端。
    this.portalFreeT = 0;
    this._initReloads();
    return this;
  }

  // 血条平滑管线（黑框内的填充部分，与黑框无关）：
  //   hpBarA  = 显隐包络（非满血 0.3s 渐显 / 满血 0.3s 渐隐）；
  //   dispHp  = 绿色主条，指数阻尼【快速】跟随真实血量；
  //   ghostHp = 淡灰缓冲条，欠阻尼弹簧【慢速】跟随主条并轻微过冲再回稳。
  // 平时两者与 hp 重合，缓冲条被主条完全盖住（不可见）；掉血瞬间才露出来。
  // 本地玩家与远端玩家共用这一段（别人头顶的血条也要有同样的淡入淡出）。
  _tickHpBar(dt) {
    // 有护盾（Amulet/Shell）时血条一定显示（满血也不隐藏）
    const barTarget = (this.hp < this.maxHp || (this.shield || 0) > 0) ? 1 : 0;
    const barStep = dt / 0.3;
    this.hpBarA = barTarget > this.hpBarA
      ? Math.min(barTarget, this.hpBarA + barStep)
      : Math.max(barTarget, this.hpBarA - barStep);
    if (this.dispHp == null) { this.dispHp = this.hp; this.ghostHp = this.hp; this.ghostV = 0; }
    this.dispHp = damp(this.dispHp, this.hp, 18, dt);
    const gk = 34, gd = 9;                      // 刚度低 + 阻尼欠 -> 追赶时过冲一小段
    this.ghostV += (gk * (this.dispHp - this.ghostHp) - gd * this.ghostV) * dt;
    this.ghostHp = clamp(this.ghostHp + this.ghostV * dt, 0, this.maxHp);
  }

  // 远端玩家不走 Player.update（位置 / 血量 / 花瓣全部来自快照），
  // 但【纯表现的计时】必须照常推进，否则别人身上的死亡旋转、无敌光晕、中毒脸色、
  // 出场 Q 弹、呼吸、模式过渡全都会停在第一帧（= "动画没有同步"）。
  // 这里只放"不需要权威数据"的计时，公式与 update 里的同名段完全一致。
  tickRemoteVisuals(dt) {
    this.breath = (this.breath || 0) + dt;
    // 尸体：0.35s 从当前姿态平滑旋到 deathRot（_drawDeadBody 按 corpseT 取进度）
    if (this.dead) this.corpseT = (this.corpseT || 0) + dt;
    // 无敌视觉强度（光晕亮度 + 血条金白）：只跟 invuln，受伤无敌帧不产生视觉
    this.invulnA = damp(this.invulnA || 0, this.invuln > 0 ? 1 : 0, 8, dt);
    // 中毒脸色 / 嘴型：快照给的是服务端已平滑过的强度，这里再 damp 一次抹掉 25Hz 台阶
    this.poisonFx = damp(this.poisonFx || 0, this.poisoned ? 1 : 0, 6, dt);
    // 模式过渡（reach / detect 的眼睛形状）：与 update 里同一套 0.15s 过渡
    const targetT = (this.mode === 'normal') ? 0 : 1;
    this.modeT = damp(this.modeT || 0, targetT, 1 / 0.15, dt);
    // 传送门自转：远端玩家不走 update()，但他们的"被卷住"必须看得见。
    // 强度由服务端已同步的坐标推出（同一个纯函数），不需要额外的网络字段。
    // 冷却期内的玩家不显示"被吸"（与服务端一致）。
    if (this.portalFreeT > 0) this.portalFreeT = Math.max(0, this.portalFreeT - dt);
    const mp = this._mapRef;
    const pt = (this.portalFreeT > 0) ? null
      : ((mp && mp.portals && mp.portals.length) ? portalNearest(mp, this.x, this.y) : null);
    this.portalPull = pt ? portalPull01(pt.portal, pt.dist) : 0;
    if (this.portalPull > 0) {
      this.portalSpin = (this.portalSpin || 0) + dt * (2.4 + 9 * this.portalPull);
      if (Math.abs(this.portalSpin) > 64 * TAU) this.portalSpin %= TAU;
    } else if (this.portalSpin) {
      const tgt = Math.round(this.portalSpin / TAU) * TAU;
      this.portalSpin = damp(this.portalSpin, tgt, 6, dt);
      if (Math.abs(this.portalSpin - tgt) < 0.004) this.portalSpin = 0;
    }
  }

  update(dt, dir, map, mobs) {
    // 【花瓣插值的时间基准】必须用"模拟时钟"，不能用 performance.now()：
    // 固定步长累加器会在同一个渲染帧里连跑 2~3 步（帧率 30fps / 144Hz 都会），
    // 那几步的 performance.now() 完全相同 -> 插值不前进 -> 一半的步数是 0 位移，
    // 然后下一帧补 2 步。表现就是"花瓣一抖一抖、像刷新率很低"。
    // 模拟时钟每步稳定 +dt，插值步长因此严格均匀。
    this.simT = (this.simT || 0) + dt;
    // 场级实体（网）镜像表的退场推进：与花瓣/生物同一套 EntityFX 通道
    if (this.netWebs) this.netWebs.sweep(dt);
    // 出场计时（脸部 Q 弹）与受伤红闪：统一由实体引擎推进，只有一份来源
    EntityFX.tickEntity(this, dt);
    if (this.dead) {
      this.corpseT += dt;
      // 死亡瞬间放出的花瓣退场实体继续播完渐隐（0.1s）
      this.petalExit.sweep(dt);
      // 血条平滑也要继续推进：否则 dispHp/ghostHp 停在死前那一刻，
      // 左上角状态框会一直挂着一条灰条（血量其实是 0，条应该是空的）。
      this._tickHpBar(dt);
      return;
    }
    // 花瓣退场表始终推进（换装/碎裂的实体在播完前仍需计时）
    this.petalExit.sweep(dt);
    // Soil：额外半径 / 生命上限的平滑过渡（必须在血量条平滑之前）
    this._tickSoil(dt);
    this._tickShield(dt);
    this._tickHealStance(dt);
    this._tickMagnet();
    // 地形减速：站在 foliage / seaweed / vine 这类瓦片上时——
    //   · 移动速度 = 默认值的 40%
    //   · 所有花瓣强制回到"待加载"状态（装填进度清零、不生成实体），离开后重新装填
    this.slowTile = !!(map && map.slowAt && map.slowAt(this.x, this.y));
    // 血条透明度：非满血 -> 0.3s 线性渐显；回到满血 -> 0.3s 线性渐隐
    this._tickHpBar(dt);
    const len = Math.hypot(dir.x, dir.y);
    let ax = 0, ay = 0;
    if (len > 0) {
      // dir 模长 = 目标速度占比(0..1)：鼠标移动模式用"指针距离"映射速度；
      // 键盘 dir 恒 ≥1（单键=1、对角=√2），min(len,1)=1 对键盘零影响。
      const sc = Math.min(len, 1);
      // 减速瓦片：×0.4；遁地（Shovel）期间同样按这个系数减速（用户口径：幅度与树丛一致）。
      // 移速倍率【是玩家属性】（/speed 设置，服务端权威）：客户端预测与服务端权威读同一个
      // 字段，两边算出来的目标速度必然一致 —— 只改本地会被服务端拽回来（一卡一卡）。
      // 状态效果（如踩到蛛网）：统一走 StatusFX.speedMul —— 与上面的倍率相乘。
      const spd = this.speed * (this.speedMult || MOVE_MULT)
        * ((this.slowTile || this.burrowT > 0) ? SLOW_TILE_SPEED : 1)
        * ((typeof StatusFX !== 'undefined') ? StatusFX.speedMul(this) : 1);
      // 目标速度换成"推进加速度"：稳态 v = spd×sc，但转向时旧速度会保留一小段。
      // k = 1-exp(-drag×dt) 是离散阻尼系数；a = spd×k/dt 保证稳态精确等于 spd。
      const k = 1 - Math.exp(-MOVE_DRAG_ACTIVE * dt);
      const a = spd * k / Math.max(dt, 1e-4);
      ax = dir.x / len * a * sc;
      ay = dir.y / len * a * sc;
    }
    // 速度 = 旧速度按阻尼保留 + 本帧加速度增量（物理惯性，不再直接把速度设为目标值）。
    const drag = len > 0 ? MOVE_DRAG_ACTIVE : MOVE_DRAG_IDLE;
    const keep = Math.exp(-drag * dt);
    // 传送门引力：外部场力，与输入加速度走【同一套积分】—— 稳态速度 = 加速度 / 阻尼。
    // 只作用于玩家（生物不受影响）。两端（本地预测 / 服务端权威）读同一份 map.portals，
    // 所以不会出现"客户端觉得被吸、服务端觉得没有"的拉扯。
    // 【落地冷却】期间完全不吃引力（portalFreeT 由服务端在传送时置位并同步）。
    if (this.portalFreeT > 0) this.portalFreeT = Math.max(0, this.portalFreeT - dt);
    const pt = (this.portalFreeT > 0) ? null
      : ((map && map.portals && map.portals.length)
        ? portalNearest(map, this.x, this.y) : null);
    if (pt) {
      const f = portalAccel(pt.portal, this.x, this.y);
      ax += f.x; ay += f.y;
    }
    this.portalPull = pt ? portalPull01(pt.portal, pt.dist) : 0;
    this.vx = this.vx * keep + ax * dt;
    this.vy = this.vy * keep + ay * dt;
    tickKnockback(this, dt);          // 反弹冲量衰减（必须在 moveEntity 之前：本帧的位移要带上它）
    moveEntity(this, dt, map);
    this.moving = len > 0;
    if (this.moving) {
      const ta = Math.atan2(this.vy, this.vx);
      // wrapAngle：持续同向转圈时朝向会无限累加，必须每帧归一到 (-PI, PI]
      this.facing = wrapAngle(lerpAngle(this.facing, ta, clamp(dt * 12, 0, 1)));
    }
    this.breath += dt;
    // 传送门自转（纯表现，不影响任何判定）：
    //   · 在引力圈里越靠内转得越快（外圈 2.4 rad/s、门心约 11 rad/s）；
    //   · 离开后回正到【最近的整圈】—— 旋转是周期的，回到整圈在画面上就等于"回正"，
    //     而且不会为了回正突然反向甩一大圈。
    const pull01 = this.portalPull || 0;
    if (pull01 > 0) {
      this.portalSpin = (this.portalSpin || 0) + dt * (2.4 + 9 * pull01);
      // 长时间卡在门外圈时别让角度无限累加（周期量，取模后画面完全一致）
      if (Math.abs(this.portalSpin) > 64 * TAU) this.portalSpin %= TAU;
    } else if (this.portalSpin) {
      const tgt = Math.round(this.portalSpin / TAU) * TAU;
      this.portalSpin = damp(this.portalSpin, tgt, 6, dt);
      if (Math.abs(this.portalSpin - tgt) < 0.004) this.portalSpin = 0;
    }
    InvulnFX.tick(this, dt);            // 无敌时间推进（多来源，取最晚到期）
    if (typeof StatusFX !== 'undefined') {
      StatusFX.tick(this, dt);      // 状态效果时长
      this._tickPoison(dt);         // 中毒持续掉血
      this._tickDebt(dt);           // Sponge：伤害债务逐帧偿还
      // 中毒的【视觉强度】：0..1 平滑过渡（脸色/嘴型都按它插值，不硬切）
      this.poisonFx = damp(this.poisonFx || 0, StatusFX.has(this, 'poison') ? 1 : 0, 6, dt);
    }
    // 无敌视觉强度平滑跟随：进入/退出都是渐变，绝不硬切换（光晕亮度与血条金白共用它）。
    // 只跟随 invuln（出生/召唤/花瓣类）；受伤无敌帧走独立的 hurtInvuln，不产生任何视觉。
    this.invulnA = damp(this.invulnA, this.invuln > 0 ? 1 : 0, 8, dt);
    this.hurtInvuln = Math.max(0, this.hurtInvuln - dt);   // 受伤无敌帧衰减

    // 转速 = 【动态最大转速】× 倍率。最大转速由装备（Faster）决定，倍率由 /rot-speed 决定。
    this.spin += (this.rotMax || PETAL_SPIN) * (this.rotScale || ROT_SCALE) * dt * (this.spinDir || 1);
    // Root：每 interval 秒叠一层花朵护甲（上限 limit）
    if (this.rootArmorPer > 0 && this.rootLayers < this.rootLimit) {
      this.rootT = (this.rootT || 0) + dt;
      while (this.rootT >= (this.rootInterval || 2) && this.rootLayers < this.rootLimit) {
        this.rootT -= (this.rootInterval || 2);
        this.rootLayers++;
      }
      this.armor = this.rootLayers * this.rootArmorPer;
    }
    if (this.moundFreeT > 0) this.moundFreeT = Math.max(0, this.moundFreeT - dt);
    // 换卡锁倒计时（tick）：换卡后短暂禁止再次切换该列（时长受 Reload 天赋缩短）
    if (this.swapLock && this.swapLock.length) {
      const dtT = dt * TICK_HZ;
      for (let i = 0; i < this.swapLock.length; i++) {
        if (this.swapLock[i] > 0) this.swapLock[i] = Math.max(0, this.swapLock[i] - dtT);
      }
    }
    // 装填计时必须在 _syncPetals 之前：新换上来的卡要先有 reload 状态（age=0 -> 未完成），
    // 这一步之后花瓣实体才会被放出来
    this._tickReload(dt);
    // 模式过渡动画：0.15s平滑过渡
    const targetT = (this.mode === 'normal') ? 0 : 1;
    const modeRate = 1 / 0.15;  // 0.15秒完成过渡
    this.modeT = damp(this.modeT, targetT, modeRate, dt);
    // 落位型花瓣（Wax）要在脱轨那一刻找一个"不卡墙"的位置，需要地图
    this._mapRef = map;
    // Poo：只统计【存活】的 Poo 花瓣，取最高缩减比例（不叠加）；花瓣碎了立刻恢复 1
    {
      let pooMax = 0;
      if (this.petals && this.petals.length) {
        for (let i = 0; i < this.petals.length; i++) {
          const b = this.petals[i];
          if (!b || b.dead || b.exiting || !b.card || !b.card.type || !b.card.type.poo) continue;
          const st = petalStatsFor(b.card.type, b.card.rarity);
          if (st && st.mobAggroRange > pooMax) pooMax = st.mobAggroRange;
        }
      }
      this.aggroRangeMul = 1 - Math.min(0.99, pooMax);
    }
    this._syncPetals(dt, map, mobs);
  }

  // ---------------- 遁地（Shovel）----------------
  // 唯一入口：装填完成 + 处于 burrow.mode（detect）-> 立即遁地 dur 秒。
  // 遁地期间：所有花瓣强制下架（走通用退场）、装填冻结、生物感知不到、没有碰撞箱。
  // 客户端预测副本与服务端权威副本调用的是同一份逻辑，因此两端表现一致。
  _startBurrow(dur) {
    if (this.dead || this.burrowT > 0) return false;
    // Sponge：被铲子取下（removed with Shovel）→ 剩余债务一次性结算
    if (this.spongePeriod > 0 && this.dmgDebt > 0) {
      const d = this.dmgDebt; this.dmgDebt = 0;
      this.hp -= d; this.dmgTaken = (this.dmgTaken || 0) + d;
      if (this.hp <= 0) { this.hp = 0; if (typeof this.die === 'function') this.die(); return true; }
    }
    const d = (dur > 0) ? dur : 2;
    this.burrowT = d;
    this.burrowDur = d;
    this.stealth = true;
    // 花瓣全部下架：不是凭空消失 —— 统一走 EntityFX 退场，播完由 petalExit 回收
    this._clearPetalsAnimated();
    // 所有槽位从头装填（遁地期间冻结，恢复后重新计时）
    for (let i = 0; i < this.slots.length; i++) {
      this._petalGen[i] = (this._petalGen[i] | 0) + 1;
      const c = this.slots[i];
      this.reload[i] = c
        ? { card: c, age: 0, dur: this.reloadTimeOf(c), frozen: true }
        : null;
    }
    return true;
  }

  _endBurrow() {
    const was = this.burrowT > 0;
    this.burrowT = 0;
    this.burrowDur = 0;
    this.stealth = false;
    if (!was) return;
    // 恢复：所有槽位从 0 开始重新装填（不继承遁地前的进度）
    for (let i = 0; i < this.reload.length; i++) {
      const r = this.reload[i];
      if (!r) continue;
      r.frozen = false;
      r.age = 0;
      r.hold = false;
    }
  }

  // Soil（泥土）：装备即生效的加成 —— 额外半径 / 花朵生命上限【平滑】逼近目标值。
  //   · 多件 Soil 叠加（recompute 已把目标值求和/求积算好）；
  //   · 装上变大、卸下变小都是渐变（指数阻尼），绝不瞬移/瞬变；
  //   · 生命上限变化时，当前血量与血条的两条平滑值按【同一比例】缩放，
  //     于是血条的剩余百分比在加减 Soil 的整个过程中保持不变。
  // ---- 治疗唯一出口（含 Basil/Medic 增疗、StatusFX 减疗、过量治疗转护盾）----
  // 返回【实际回血量】（不含转成护盾的部分）。所有回血来源（Leaf/Rose/Yucca/...）都走这里。
  _healBy(n) {
    const down = (typeof StatusFX !== 'undefined' && StatusFX.healMul) ? StatusFX.healMul(this) : 1;
    const k = (1 + (this.healBonus || 0)) * down;
    const raw = Math.max(0, n || 0) * k;
    if (!(raw > 0)) return 0;
    const before = this.hp;
    const after = Math.min(this.maxHp, before + raw);
    this.hp = after;
    const overheal = raw - (after - before);
    if (overheal > 0) this._convertOverheal(overheal);
    return after - before;
  }

  // 当前装备的 Amulet 的过量治疗转化率（加法叠加；只有未碎 = 装填完成的卡生效）
  overhealRate() {
    let r = 0;
    for (let i = 0; i < this.slots.length; i++) {
      const c = this.slots[i];
      if (!c || !c.type || !c.type.overhealShield) continue;
      if (this.slotActive && this.slotActive[i] === false) continue;
      if (typeof this.reloadDone === 'function' && !this.reloadDone(i)) continue;
      const st = (typeof petalStatsFor === 'function') ? petalStatsFor(c.type, c.rarity) : null;
      r += (st && st.overhealConversion) || 0;
    }
    return r;
  }

  // 过量治疗 → 护盾（上限 maxHp）
  _convertOverheal(amount) {
    const rate = this.overhealRate();
    if (!(rate > 0) || !(amount > 0)) return 0;
    const room = Math.max(0, this.maxHp - this.shield);
    const add = Math.min(room, amount * rate);
    if (add > 0) this.shield += add;
    return add;
  }

  // Magnet：拾取范围加成只在花瓣存活（该槽装填完成、实体在轨）时生效；碎了/重装填期间失效。
  _tickMagnet() {
    let add = 0;
    if (this.slots) {
      for (let i = 0; i < this.slots.length; i++) {
        const c = this.slots[i];
        if (!c || !c.type || !c.type.pickupRange) continue;
        if (this.slotActive && this.slotActive[i] === false) continue;
        if (typeof this.reloadDone === 'function' && !this.reloadDone(i)) continue;
        const st = (typeof petalStatsFor === 'function') ? petalStatsFor(c.type, c.rarity) : null;
        add += (st && st.pickUpRange) || 0;
      }
    }
    const base = (this._pickupBase != null) ? this._pickupBase : 0;
    this.pickupBonus = base + add;
  }

  // 护盾衰减：每秒 -2% 最大生命（缓慢自然消退）
  _tickShield(dt) {
    if (!(this.shield > 0)) return;
    this.shield = Math.max(0, this.shield - this.maxHp * 0.02 * dt);
  }

  // 姿态持续回血（Yucca）：detect = 防御姿态；只看装备栏（花瓣碎了也继续）
  _tickHealStance(dt) {
    if (this.dead || !this.slots) return;
    let heal = 0;
    const hpRatio = (this.maxHp > 0) ? (this.hp / this.maxHp) : 1;
    for (let i = 0; i < this.slots.length; i++) {
      const c = this.slots[i];
      if (!c || !c.type) continue;
      if (this.slotActive && this.slotActive[i] === false) continue;
      const st = (typeof petalStatsFor === 'function') ? petalStatsFor(c.type, c.rarity) : null;
      if (!st) continue;
      // Yucca：只在指定姿态下回血（detect = 防御）
      if (c.type.healStance) {
        if (this.mode === c.type.healStance) heal += st.heal || 0;
        continue;
      }
      // Starfish：血量低于阈值时回血（不需要姿态、装填中也生效）
      if (c.type.healBelow > 0 && hpRatio < c.type.healBelow) heal += st.heal || 0;
    }
    if (heal > 0) this._healBy(heal * dt);
  }

  _tickSoil(dt, radiusOnly) {
    // 过渡速率 3（= 原来的 6 的 0.5 倍）：装上/卸下都是更缓慢的渐变。
    const RATE = 3;
    const targetR = this.baseR + (this.soilRadius || 0);
    if (Math.abs(this.r - targetR) > 0.01) this.r = damp(this.r, targetR, RATE, dt);
    // radiusOnly：远端玩家只做体型过渡（血量上限由快照权威下发，不能再被本地拉走）
    if (radiusOnly) return;
    const targetMax = (this.baseMaxHp * (this.talentHpMul || 1) + (this.soilHp || 0)) * (1 + (this.relicPerc || 0)) * (this.spongeK || 1);
    if (Math.abs(this.maxHp - targetMax) > 0.05) {
      const prev = this.maxHp;
      this.maxHp = damp(this.maxHp, targetMax, RATE, dt);
      const k = (prev > 0) ? (this.maxHp / prev) : 1;
      if (k > 0 && k !== 1) {
        this.hp = Math.min(this.maxHp, this.hp * k);
        if (this.dispHp != null) this.dispHp *= k;
        if (this.ghostHp != null) this.ghostHp *= k;
      }
    }
  }

  // 滞留型花瓣（Pollen / Honey）的脱轨条件：
  // 只要处在 reach / detect 模式就立刻生效 —— 按下按键那一刻模式就已经切换，
  // 不能等花瓣飞到扩展轨道的位置（那是"外观过渡"，与机制无关）。
  // normal 模式下一律跟随轨道。
  _detachReady() {
    if (this.dead) return false;
    return this.mode === 'reach' || this.mode === 'detect';
  }

  // 客户端侧销毁一朵花瓣实体：进入通用退场（放大 + 渐隐），该槽按规则重新装填。
  // 与服务端 _destroyPetal 语义一致，但这里只做表现。
  // Coral 碎裂：1 块 → 2 块 → 4 块（最多 2 次分裂）；满级 4 块各自碎掉不再分裂，
  // 全部碎完后复位为完整并进入装填。两端（服务端权威 / 客户端预测）共用同一逻辑。
  _coralBreak(b) {
    const c = b && b.card, t = c && c.type;
    if (!t || !t.coralSplit) return false;
    const slot = b.slotIndex;
    if (!this._coralStage) this._coralStage = {};
    const stage = this._coralStage[slot] || 0;
    const cfg = t.coralSplit || {};
    const maxStage = (cfg.maxStage != null) ? cfg.maxStage : 2;
    const gen = this._petalGen[slot] | 0;
    if (stage < maxStage) {
      this._coralStage[slot] = stage + 1;
      this._petalGen[slot] = gen + 1;
      for (const o of this.petals) {
        if (o.slotIndex !== slot || o.card !== c) continue;
        if (o !== b && !o.dead) { o.dead = true; o.exitRot = this._petalExitRot(o); EntityFX.despawn(o); }
        if (o.dead) this.petalExit.adopt(o);
      }
      if (!b.exiting) { b.dead = true; b.exitRot = this._petalExitRot(b); EntityFX.despawn(b); }
      this.petalExit.adopt(b);
      this._coralUiRefresh();
      return true;
    }
    // 满级：不再分裂；统计同槽其余存活块
    let alive = 0;
    for (const o of this.petals) {
      if (o === b || o.dead || o.slotIndex !== slot || o.card !== c) continue;
      alive++;
    }
    if (alive <= 0) {
      this._coralStage[slot] = 0;
      this._petalGen[slot] = gen + 1;
      const dur = (typeof this.reloadTimeOf === 'function') ? this.reloadTimeOf(c) : 0;
      this.reload[slot] = { card: c, age: 0, dur };
      // 服务端权威：通知客户端复位碎裂状态并进入同一段装填（客户端预测副本没有 _srv）
      if (this._srv && this.sess && typeof this._srv._event === 'function') {
        this._srv._event(this.sess, { kind: 'coralReset', slot, dur });
      }
      this._coralUiRefresh();
    }
    return true;
  }
  // 仅客户端本地预测副本：槽位卡面立刻按新的碎裂/完整状态重画
  _coralUiRefresh() {
    if (typeof UI === 'undefined' || typeof window === 'undefined') return;
    const g = window.__game;
    if (!g || g.player !== this) return;
    if (UI.renderInvBar) UI.renderInvBar(this);
  }

  // Broccoli 等声明 explodeOnBreak 的花瓣：被击碎时排队爆出 N 枚子弹。
  // 【不能当场 push 进 this.petals】：服务端此时正 for..of 遍历花瓣结算伤害，新子弹会被同一只怪
  // 在同一 tick 立刻再判定一次（刚出膛就被秒）。统一在下一帧 _syncPetals 开头生成。
  _queueBreakShots(b) {
    const type = b && b.card && b.card.type;
    const cfg = type && type.explodeOnBreak;
    if (!cfg || b.isShot) return;
    const slot = b.slotIndex;
    if (!(slot >= 0) || !this.slots || !this.slots[slot]) return;
    const q = this._breakShotQ || (this._breakShotQ = []);
    q.push({
      card: b.card,
      slot,
      gen: (b.gen != null) ? (b.gen | 0) : ((this._petalGen && this._petalGen[slot]) | 0),
      x: b.x, y: b.y,
      drawRot: (b.drawRot != null) ? b.drawRot : (b.selfRot || 0),
      lastHitMob: b.lastHitMob || null,
      cfg,
    });
  }

  // 真正生成爆炸子弹（在 _syncPetals 开头调用）：
  // 子弹走【同一套花瓣实体】：stationary + 直线速度 + 独立血量，靠 sub=1..N 与主花瓣(sub=0)区分；
  // card 必须复用槽位上的同一张卡（stationary 分支按 card 引用判断是否还在装备）。
  // 血量/伤害取官方 Missile Health / Missile Damage（combat 里经 petalBodyStats 覆盖）。
  _spawnBreakShotsNow(d) {
    if (!d || !d.card || !this.slots || this.slots[d.slot] !== d.card) return 0;
    const type = d.card.type;
    const cfg = d.cfg || (type && type.explodeOnBreak) || {};
    const st = petalStatsFor(type, d.card.rarity);
    const count = Math.max(1, Math.floor(cfg.missiles || st.missiles || 3));
    const spread = ((cfg.spreadDegrees != null) ? cfg.spreadDegrees : 120) * Math.PI / 180;
    const speed = (cfg.speedK || 1.1) * PLAYER_BASE_SPEED;
    const hp = Math.max(1, st.missileHp || Math.max(1, (st.hp || 10) / count));
    const base = d.drawRot || 0;
    const cr0 = (typeof PETAL_R === 'number') ? PETAL_R : 16;
    let n = 0;
    for (let i = 0; i < count; i++) {
      const body = this._spawnPetalBody(d.card, d.slot, i + 1, d.gen | 0, hp, hp);
      body.stationary = true;
      body.isShot = true;
      body.shotIdx = i;
      body.x = d.x; body.y = d.y;
      const dir = base + i * spread;
      body.vx = Math.cos(dir) * speed;
      body.vy = Math.sin(dir) * speed;
      body.life = 0;
      // 分体素材 112_p1..p3 各自的花球尖端朝速度方向（尖端飞行）：记录每片自己的飞行朝向。
      const shotTips = (typeof PetalFX !== 'undefined' && PetalFX.defs
        && PetalFX.defs.broccoli && PetalFX.defs.broccoli.shotTips) || null;
      if (shotTips && shotTips[i] != null) body.flightRot = dir - shotTips[i];
      body.drawRot = base;
      body.ignoreMob = d.lastHitMob || null;   // 不伤击杀西兰花的那只生物
      body.cr = Math.max(6, cr0 * 0.62);
      this.petals.push(body);
      n++;
    }
    return n;
  }

  _killPetalBody(b) {
    if (b.dead) return;
    // 客户端本地预测：Broccoli 被击碎时立刻排 3 枚子弹（与服务端 _destroyPetal 同一份规则）。
    // 远端玩家不在这里生成：服务端快照里的子弹记录由 _mirrorNetPetalBodies 建出来。
    if (!this.isRemote && !this._srv && b.card && b.card.type && b.card.type.explodeOnBreak && !b.isShot) {
      this._queueBreakShots(b);
    }
    // 先问引擎（与服务端同一套语义）：飞行途中的 Web 被打碎要立刻成网
    if (typeof PetalFX !== 'undefined' && PetalFX.onPop) PetalFX.onPop(b, this);
    b.dead = true;
    b.exitRot = this._petalExitRot(b);
    EntityFX.despawn(b);                 // 入场/退场/红闪统一由实体引擎打标记
    this.petalExit.adopt(b);             // 退场播完由 petalExit.sweep 回收
    // 与服务端 _destroyPetal 同一规则：放在地上的滞留实体（Pollen / Honey）碎了就是碎了，
    // 不触发卡片重装。少了这一条，客户端会把该槽冷却重置一遍 -> 之后每次装填都比服务端慢一拍。
    if (b.stationary) return;
    const c = b.card;
    // Coral：碎裂分裂（1→2→4）由槽状态机处理，不走普通重装填
    if (c && c.type && c.type.coralSplit) { this._coralBreak(b); return; }
    const dur = this.reloadTimeOf(c);
    const cnt = (typeof CardRenderer.petalCountOf === 'function')
      ? CardRenderer.petalCountOf(this, c, b.slotIndex)
      : ((CardRenderer.lightSubCount) ? CardRenderer.lightSubCount(c.type, c.rarity) : 1);
    if (cnt > 1) {
      // 多实体卡：只有这一个实体进入自己的重装填（服务端权威计时），卡片【不】进入
      // reload —— 所以卡面不会出现扇形阴影；同槽其它实体照常飞舞。
      // 这里也记下 respawnT：_syncPetals 靠它区分"多体死体（等 respawnT / 快照复活）"
      // 与"0 装填单体死体（当场就地复活）"，否则多体死体会被当成 0 装填直接复活。
      b.respawnT = dur;
      return;
    }
    this.reload[b.slotIndex] = { card: c, age: 0, dur };
  }

  // 同槽同子号的记录分组（每份快照重建一次）。一个 (slot, sub) 可能同时有多条记录：
  // 同一张卡的两代实体都在场（旧导弹还在飞、新导弹已出膛）。
  _netPetalGroups() {
    const np = this.netPetals;
    const g = this._netGroups || (this._netGroups = new Map());
    g.clear();
    if (!np) return g;
    for (const [k, o] of np) {
      if (!o) continue;
      const gk = o.slot + '|' + (o.sub || 0);
      let arr = g.get(gk);
      if (!arr) { arr = []; g.set(gk, arr); }
      arr.push(k);
    }
    return g;
  }

  // 给一个花瓣实体认领一条快照记录（每帧由 _applyNetPetalStates / 镜像维护调用）。
  // 【身份不是世代号】：gen 是两端各自维护的计数器（脱轨那一刻 +1），客户端预测会和服务端
  // 差一拍。用 gen 当唯一键就会出现"在轨的那片被喂成飞行体的坐标" —— 表现就是
  // 导弹乱飞 / 飞到半路停住 / 凭空多一个。
  // 真正的身份 = (槽位, 子序号) + 【是否已脱轨】 + 位置最近；gen 只做平手裁决。
  // claimed 由调用方逐帧清空，保证一条记录只喂给一个实体。
  _netPetalFor(b, claimed, groups) {
    const np = this.netPetals;
    if (!np) return null;
    const sub = b.sub || 0;
    const g = groups && groups.get(b.slotIndex + '|' + sub);
    // 没有分组索引（兼容旧调用点）：精确键 -> 同槽同子号的唯一未认领记录
    if (!g) {
      const key = petalNetKey(b.slotIndex, sub, b.gen || 0);
      const exact = np.get(key);
      if (exact && !(claimed && claimed.has(key))) { if (claimed) claimed.add(key); return exact; }
      let one = null, oneKey = null, n = 0;
      for (const [k, x] of np) {
        if (!x || x.slot !== b.slotIndex || (x.sub || 0) !== sub) continue;
        if (claimed && claimed.has(k)) continue;
        n++; one = x; oneKey = k;
        if (n > 1) break;
      }
      if (n !== 1) return null;
      if (claimed) claimed.add(oneKey);
      return one;
    }
    // 候选：本组内还没被认领的记录
    const live = [];
    for (let i = 0; i < g.length; i++) {
      const k = g[i];
      if (claimed && claimed.has(k)) continue;
      const o = np.get(k);
      if (o) live.push([k, o]);
    }
    if (!live.length) return null;
    // 【是否已脱轨是单向的】：实体一旦脱轨就永远不会回到轨道。于是：
    //   · 在轨实体优先认领"在轨记录"；一条都没有时，才认领飞行记录
    //     （= 服务端已经把这一个发射出去了，本地实体随后被单向提升为飞行体）；
    //   · 飞行实体【只认飞行记录】。它绝不能认领服务端新造的那一个在轨实体，
    //     否则新实体永远分不到记录（被当成孤儿回收），而旧飞行体被"复活"成在轨的那片
    //     —— 这正是"一枚导弹变成两枚 / 停住不动"的来源。
    const pool = [];
    for (let i = 0; i < live.length; i++) {
      const o = live[i][1];
      if (b.stationary) { if (o.st) pool.push(live[i]); }
      else if (!o.st) pool.push(live[i]);
    }
    if (!pool.length) {
      if (b.stationary) return null;
      for (let i = 0; i < live.length; i++) if (live[i][1].st) pool.push(live[i]);
    }
    if (!pool.length) return null;
    // 位置最近者优先；距离相同再按世代号（位置是权威值，gen 可能差一拍）。
    // 【死亡记录必须能选中】：服务端为"有卡但已无实体"的槽补的占位记录 x/y 是 0（不带位置），
    // 若把它按 Infinity 距离参与比较就永远选不中 —— 实体随后被当成"孤儿"直接回收，
    // `_killPetalBody` 不执行 -> 卡面装填不重置 -> 表现为"没有装填动画，阴影直接消失"。
    // 所以死亡记录单独兜底：所有活记录都挑不到时才用它。
    let best = null, bestKey = null, bestD = Infinity;
    let dead = null, deadKey = null;
    for (let i = 0; i < pool.length; i++) {
      const k = pool[i][0], o = pool[i][1];
      if (o.dead || o.x == null) {
        // 多条死亡记录（多体卡）时优先同世代的那条
        if (!dead || ((o.gen | 0) === (b.gen | 0) && (dead.gen | 0) !== (b.gen | 0))) { dead = o; deadKey = k; }
        continue;
      }
      const d = (o.x - b.x) * (o.x - b.x) + (o.y - b.y) * (o.y - b.y);
      if (d < bestD - 0.01 || (Math.abs(d - bestD) <= 0.01 && (o.gen | 0) === (b.gen | 0))) {
        bestD = d; bestKey = k; best = o;
      }
    }
    if (!best) { best = dead; bestKey = deadKey; }
    if (!best) return null;
    if (claimed) claimed.add(bestKey);
    return best;
  }

  // 服务端此刻这一槽有没有活着的实体（按 slot 判断，不参与世代号匹配：gen 可能差一拍）。
  // 没有快照（首帧 / 远端模式还没连上）时一律放行，退回纯本地计时。
  // 【为什么需要它】：本地 reload 计时与服务端不是同一个钟，客户端会早一两帧跑完，
  // 于是画出一片服务端还不存在的花瓣 —— 它从生物身上飘过去却什么都不结算。
  _netSlotHasLive(slot) {
    const np = this.netPetals;
    if (!np) return true;
    let any = false, live = false;
    for (const [, o] of np) {
      if (!o || o.slot !== slot) continue;
      any = true;
      if (!o.dead) live = true;
    }
    return any ? live : true;
  }

  _applyNetPetalStates() {
    if (!this.netPetals) return;
    // 一条快照记录只能喂给一个实体：记下本帧已被认领的键（见 _netPetalFor）。
    const claimed = this._netClaimed || (this._netClaimed = new Set());
    claimed.clear();
    const groups = this._netPetalGroups();
    for (const b of this.petals) {
      const ns = this._netPetalFor(b, claimed, groups);
      if (!ns) {
        // 服务端已经没有这个实体的记录了（飞出去的导弹到期 / 被打碎后连退场都播完了）：
        // 走通用退场，绝不允许它冻在最后一帧继续挂在场上（那就是"停住卡住了 / 多一个"）。
        // 用实体自己的 age 做宽限：刚建好、还没等到第一份快照的那 1~2 帧不能被误杀。
        if (!b.exiting && (b.age || 0) > 0.25) {
          b.dead = true;
          b.exitRot = this._petalExitRot(b);
          EntityFX.despawn(b);
          this.petalExit.adopt(b);
        }
        continue;
      }
      b.hp = ns.hp; b.maxHp = ns.maxHp;
      // 实体形态也以服务端为准：是否已脱轨（飞行体/落位体）、碰撞圆、绘制直径、自转角速度。
      // 少了这几个字段，远端玩家的月石只有半个大、导弹飞出去也不转向。
      // 【只做单向提升】：脱轨是不可逆的，快照晚一拍时不能把刚落地的实体又按回轨道。
      const wasStationary = !!b.stationary;
      if (ns.st) b.stationary = true;
      if (ns.sm) b.selfMove = true;
      if (ns.an) {
        b.anchor = true;
        // 落位型（Wax）的碰撞多边形不进快照（每帧几百字节不划算）：
        // 从【同一份】CRB 预制表里取，与 PetalFX.detach 服务端那份完全一致。
        // 少了它，F3 的蜡块碰撞箱和红闪都会退回一个圆。
        if (!b.shapePoly && typeof CRB !== 'undefined' && CRB.getPetal) {
          const crb = CRB.getPetal(String(b.card && b.card.type ? b.card.type.svg : ''));
          if (crb) { b.shapePoly = crb.pts; b.shape = crb; }
        }
      }
      if (ns.cr) { b.cr = ns.cr; if (!b.r) b.r = ns.cr; }
      if (ns.as) b.artSize = ns.as;
      // Coral：以服务端快照的碎裂阶段同步本地槽状态（卡面碎裂素材 + 生成 1/2/4 块实体）
      if (b.card && b.card.type && b.card.type.coralSplit) {
        const cst = ns.cst || 0;
        if (!this._coralStage) this._coralStage = {};
        if ((this._coralStage[b.slotIndex] || 0) !== cst) {
          this._coralStage[b.slotIndex] = cst;
          this._coralUiRefresh();
        }
        b.coralStage = cst;
        if (cst > 0) b.formK = 0.8;
      }
      if (ns.sr) b.selfRate = ns.sr;
      // 阵型整簇的绘制朝向（含簇自转）：服务端算好直接下发。
      // 客户端【不再】用"整簇中心方位 + 固定偏移"自己还原 —— 那样拿不到簇自转，
      // 各子体朝向会和位置布局错开（整簇看起来被慢慢拧散）。
      if (ns.dr != null) b.netDrawRot = ns.dr;
      // 世代号只增不减地跟随服务端：联机时客户端不再本地预测脱轨，
      // 槽位换代（下一批实体用哪个 gen）只能由快照决定。
      if (!this.isRemote && (ns.gen | 0) > (this._petalGen[b.slotIndex] | 0)) {
        this._petalGen[b.slotIndex] = ns.gen | 0;
      }
      // 花瓣位置与速度一律取服务端权威值，客户端只负责渲染与插值。
      // 插值而不是直接赋值：快照 25Hz，直接采信会按台阶跳变。
      // 【死亡记录不带位置】：服务端为"有卡无实体"的槽补的占位记录 x/y 是 0，
      // 采信它会把正在退场的实体朝世界原点拽；死亡位置一律保持在最后一帧。
      if (!ns.dead && ns.x != null) {
        // 起点 = 【当前渲染位置】（不是上一条快照点）。
        // 为什么必须这样：快照到达间隔本身是不均匀的（60Hz 步长下 25Hz 快照 = 2 或 3 帧交替，
        // 实测 span 在 0.0333 / 0.05 之间跳）。用"上一条快照点"当起点，插值必然在新快照到达时
        // 还没走完 -> 位置被硬拉到新起点，就是肉眼可见的"一顿一顿"。
        // 从当前渲染位置重新起步 = 位置连续，剩下的距离在剩下的时间里走完，速度略有起伏但不跳。
        if (b.nToX == null || Math.abs(ns.x - b.nToX) > 0.001 || Math.abs(ns.y - b.nToY) > 0.001) {
          // 存【相对玩家的偏移】而不是绝对坐标：花瓣环永远跟着花心，
          // 玩家预测位置和权威位置有偏差时也不会整圈"拖在后面"。
          // 同一份快照里的玩家位置（netSelf）才是偏移的基准 —— 不能用 this.x，
          // 那是客户端预测值，拿它当基准等于把预测误差灌进偏移里。
          const sx = (this.netSelf && this.netSelf.x != null) ? this.netSelf.x : this.x;
          const sy = (this.netSelf && this.netSelf.y != null) ? this.netSelf.y : this.y;
          // rel = 是否"相对玩家"：绕轨的花瓣用相对偏移（跟着花心）；
          // 滞留实体（Pollen / Honey / Web）用绝对坐标（放在地上不动）。
          const rel = !b.stationary;
          const ox = rel ? (ns.x - sx) : ns.x;
          const oy = rel ? (ns.y - sy) : ns.y;
          const now = this.simT || 0;      // 模拟时钟：与 _netLerp 同一基准
          b.nA = b.nB || { t: now - SNAP_DT, ox, oy, rel };
          b.nB = { t: now, ox, oy, rel };
          b.nFromX = b.x; b.nFromY = b.y;
          b.nToX = ns.x; b.nToY = ns.y;
          b.nT = 0;
          b.nDur = SNAP_DT;
        }
        b.vx = ns.vx || 0; b.vy = ns.vy || 0;
        // 飞行朝向由速度唯一决定。快照刚把 vx/vy 换成服务端权威值，必须【当场】
        // 同步重算 flightRot：否则要等下一帧 player.update 才对齐，发射瞬间会歪一下。
        if (b.flightRot != null && (b.vx || b.vy) && typeof PetalFX !== 'undefined') {
          const tip = (PetalFX.artTipOf ? PetalFX.artTipOf(b) : PetalFX.artTip(b.card && b.card.type));
          if (tip != null) b.flightRot = Math.atan2(b.vy, b.vx) - tip;
        } else if (b.flightRot == null && b.stationary && (b.vx || b.vy)
          && typeof PetalFX !== 'undefined') {
          // 远端玩家的发射型花瓣（Missile / Broccoli 子弹）：客户端没有跑脱轨那一刻，
          // 只能从快照的"已脱轨 + 速度"还原出与 PetalFX.detach 完全相同的飞行朝向。
          const type = b.card && b.card.type;
          if (PetalFX.trait(type, 'launch') || (type && type.explodeOnBreak && (b.sub || 0) >= 1)) {
            const tip = (PetalFX.artTipOf ? PetalFX.artTipOf(b) : PetalFX.artTip(type));
            if (tip != null) b.flightRot = Math.atan2(b.vy, b.vx) - tip;
          }
        }
      }
      // 受伤红闪取"更亮"的那个，避免本地已衰减到一半时被覆盖掉
      if (ns.hurtT > (b.hurtT || 0)) b.hurtT = ns.hurtT;
      // 服务端刚把这片花瓣脱轨（发射 / 落地）：卡面按【与本地预测完全相同】的规则进入重装。
      if (ns.st && !wasStationary) this._onNetDetach(b);
      if (ns.dead && !b.dead) {
        this._killPetalBody(b);
      } else if (!ns.dead && b.dead && (ns.gen | 0) === (b.gen | 0)) {
        // 多实体卡的单个实体装填完成 -> 复活：取消上一次离场并重新入场（Q 弹）。
        // 【只有同一世代才算"复活"】：世代号不同 = 服务端造了一个新实体，
        // 旧的那片必须留在 petalExit 里播完退场。跨世代复活出来的"第二片"
        // 既没有装填也没有判定，就是"一个玩家同时拥有两份围绕的花瓣"。
        // 必须走 petalExit.reclaim：只把 dead 置回 false 会留下 exiting=true 的退场标记，
        // 实体就永远停在"退场最后一帧"（alpha≈0）-> 看不见但仍参与判定。
        // 坐标同样拉回花朵中心：否则它会从"死亡处"（可能正贴着生物）原地冒出，
        // 看起来就像从生物身上突然出现、而不是从花瓣中心飞出去。
        b.dead = false;
        b.hp = b.maxHp;
        b.respawnT = null;
        b.propelled = false;
        b.shieldGiven = false;
        b.cancelSpawn = false;
        this.petalExit.reclaim(b);
        // 坐标与插值起终点一并拉回花朵中心：只改 x/y 会留着上一次（死亡处）的
        // nFrom/nTo，下一帧插值会把它从原地"拽"回去，表现就是从生物身上冒出来。
        b.x = this.x; b.y = this.y;
        b.nFromX = b.nToX = this.x;
        b.nFromY = b.nToY = this.y;
        b.nA = null;               // 丢掉死亡前的偏移样本，直接落在本快照给的新位置上
        b.nBlend = 1;
        b.vx = 0; b.vy = 0;
      }
    }
  }

  // 服务端把一片花瓣脱轨（Missile 发射 / Pollen 甩出 / Wax 落位）时，
  // 卡面按与本地预测完全相同的规则进入重装。联机时这是唯一时机来源。
  _onNetDetach(b) {
    if (this.isRemote || !b) return;
    const card = this.slots[b.slotIndex];
    if (!card) return;
    const r = { card, age: 0, dur: this.reloadTimeOf(card) };
    // Honey / Wax / 月石：实体还活着的时候卡面不装填（由 _tickReload 的 r.hold 释放）
    if (typeof PetalFX !== 'undefined' && PetalFX.trait(card.type, 'holdReloadUntilDeath')) r.hold = true;
    this.reload[b.slotIndex] = r;
  }

  // ---------------- 快照驱动的花瓣实体（本地玩家与远端玩家共用） ----------------

  // 花瓣实体的唯一工厂。本地玩家、远端玩家、权威副本全部从这里建实体 ——
  // 字段表只有一份，不存在"别人的花瓣少几个字段"。
  // 位置由调用方随后写入（本地 = 花心，快照 = 权威坐标），这里只定义"实体是什么"。
  _spawnPetalBody(card, slotIndex, sub, gen, hp, maxHp, countOverride) {
    const st = petalStatsFor(card.type, card.rarity);
    const body = {
      slotIndex, sub, gen, card, x: this.x, y: this.y,
      hp: (hp == null) ? maxHp : hp, maxHp,
      // 重量与 Mob / Player 共用 rarityWeight 模型（common=1 … eternal≈249）
      weight: rarityWeight(card.rarity),
      // 护甲走同一张数据表（花瓣与生物同一套伤害口径：dmg - armor）
      armor: st.armor || 0,
      kbT: 0,                   // 传能冷却（伤害没有冷却：每 tick 都结算）
    };
    // 天然大碰撞箱（数据表 traits.hitboxK，如 Plank 1.5×）：显式写 b.cr，
    // 所有命中/吸附/受击/F3 都读 b.cr || PETAL_R，客户端与服务端同一工厂同口径。
    if (card.type.hitboxK > 1) {
      body.cr = (typeof PETAL_R === 'number' ? PETAL_R : 16) * card.type.hitboxK;
    }
    // Coral：记录当前碎裂阶段；碎裂块用更小的不完整素材（formK 缩放）
    if (card.type.coralSplit) {
      const cst = (this._coralStage && this._coralStage[slotIndex]) || 0;
      body.coralStage = cst;
      if (cst > 0) body.formK = 0.8;
    }
    EntityFX.spawn(body, 'petal');   // 出场计时/退场/红闪统一由实体引擎维护
    // ---- 阵型多体：子实体按登记布局锁定偏移 + 各自朝向 ----
    // 每个子实体仍是完全独立的个体（各自结算碰撞、各自有血量），
    // 只是位置/朝向常年被布局锁定成卡面那一坨的形状。
    if (card.type.formation) {
      const lay = (typeof CardRenderer !== 'undefined' && CardRenderer.entityFormationLayout)
        ? CardRenderer.entityFormationLayout(card.type.svg, card.rarity, countOverride)
        : ((typeof CardRenderer !== 'undefined' && CardRenderer.multiLayout)
          ? CardRenderer.multiLayout(card.type.svg, card.rarity) : null);
      const s = (lay && lay[sub]) ? lay[sub] : null;
      if (s) {
        // 与其它花瓣（Stinger）【完全相同的公式】：k = 1，单位就是 D。
        // 实体必须用【与卡面同一个比例基准】换算 D（见 _syncPetals 的历史注释）：
        //   卡面 D = ball / 卡面窗口 × dw；实体 D = ball / 实体窗口 × PETAL_ENT_SIZE
        // 两边共用 lightDRatio(svg, true) 这一个比例，只是各乘自己的基准尺寸。
        const _dr = (typeof CardRenderer !== 'undefined' && CardRenderer.lightDRatio)
          ? CardRenderer.lightDRatio(String(card.type.svg), true) : 1;
        const entD = _dr * PETAL_ENT_SIZE;
        body.formK = s.k || 1;
        body.formD = entD;
        body.formArcBase = !!card.type.formationArcBase;
        body.formOff = body.formArcBase ? null : { x: s.x * entD, y: s.y * entD };
        body.formRot = s.rot || 0;
      }
    }
    // 标记"会吸引仇恨的花瓣"：AI 据此判断"被吸引"的生物连被动型也会主动过来啃
    body.honey = !!PetalFX.trait(card.type, 'attractMobs');
    // Battery：充能次数
    if (card.type.battery && st.charges > 0) body.chargesLeft = st.charges | 0;
    // Blood Stinger：生成时自伤（不致死，最低留 1 点血；无敌时跳过；不触发 Second Chance）
    if (st.selfDamage > 0 && !this.dead && !(this.invuln > 0) && !this.isRemote) {
      const before = this.hp;
      this.hp = Math.max(1, this.hp - st.selfDamage);
      if (this.hp !== before && typeof EntityFX !== 'undefined') EntityFX.hurt(this);
    }
    return body;
  }

  // 快照驱动的花瓣实体：帧间插值 + 朝向 + 自转（本地玩家与远端玩家【同一段代码】）。
  // 位置是服务端权威值，这里只把 25Hz 的台阶还原成每帧的连续位移，不做任何本地物理。
  _tickNetPetalBodies(dt) {
    if (!this.netPetals) return;
    const dtc = Math.min(dt, 0.05);
    // 旋转中心：有月石时花瓣绕月石转、尖端朝月石；否则绕花朵本体。
    let rock = null;
    for (const b of this.petals) {
      if (!b.dead && b.selfMove && b.stationary) { rock = b; break; }
    }
    // 阵型多体（Stinger / Peas / Orange）：整簇必须共用【同一个朝向基准】。
    // 位置来自服务端后，不能再拿"每个子体自己的位置角"当朝向 —— Orange 的弧线布局会把
    // 三瓣各转不同角度，整簇看起来被掰开。这里按（槽位, 世代）取整簇中心还原共同基准角。
    let formAng = null;
    if (this.petals.length) {
      formAng = this._formAng || (this._formAng = new Map());
      formAng.clear();
      for (const b of this.petals) {
        if (b.dead) continue;
        const pt = b.card && b.card.type;
        if (!pt || !pt.formation || b.nToX == null) continue;
        const key = b.slotIndex + '|' + (b.gen | 0);
        let s = formAng.get(key);
        if (!s) { s = { x: 0, y: 0, n: 0 }; formAng.set(key, s); }
        s.x += b.nToX; s.y += b.nToY; s.n++;
      }
    }
    for (const b of this.petals) {
      if (b.dead) continue;         // 已碎实体：留在原位等重装填完成（不绘制、不运动）
      const pt = b.card && b.card.type;
      // 自转：独立于公转，从加载好起持续转动（喷射飞行的实体也照样转）。
      // 阵型子体例外：它们的朝向由整簇基准角统一给出（含簇自转），各自再转就会散架。
      if (pt && !pt.orientOutward && !b.anchor && !this._isFormBody(b)) {
        b.selfRot = (b.selfRot || 0) + this._petalSelfRate(b) * dtc;
      }
      if (b.nToX == null) continue;
      this._netLerp(b, dtc);
      // 朝向仍由本地按"实体相对【旋转中心】的方位"还原（位置权威，朝向纯表现）：
      // 尖端朝外（Missile / Dandelion）朝向相对旋转中心 —— 有月石时朝月石，否则朝玩家。
      // 飞行体（flightRot 已定）不参与：它的朝向由速度唯一决定。
      if (pt && pt.orientOutward && b.flightRot == null) {
        const tip = (typeof PetalFX !== 'undefined') ? PetalFX.artTip(pt) : null;
        const cx = rock ? rock.x : this.x;
        const cy = rock ? rock.y : this.y;
        b.selfRot = Math.atan2(b.y - cy, b.x - cx) - (tip || 0);
      } else if (this._isFormBody(b)) {
        // 阵型整簇：朝向【只】取服务端下发的整簇基准角（含簇自转），子体自身不再叠加自转。
        // 服务端没有下发（旧记录 / 刚出生）时才退化成按整簇中心还原，且不含簇自转。
        if (b.netDrawRot != null) {
          // 整簇基准角是 25Hz 下发的：直接赋值会让整簇每 40ms 跳一下（看着像低刷新率）。
          // 这里按最短弧平滑跟随，60Hz 输出 —— 位置本来就是插值的，朝向跟上才不"错位"。
          if (b.drawRot == null) b.drawRot = b.netDrawRot;
          else {
            const k = 1 - Math.exp(-dtc / 0.015);
            b.drawRot = lerpAngle(b.drawRot, b.netDrawRot, k);
          }
        } else {
          const s = formAng && formAng.get(b.slotIndex + '|' + (b.gen | 0));
          if (s && s.n) {
            const ca = Math.atan2(s.y / s.n - this.y, s.x / s.n - this.x);
            // 弧形阵型（Orange）没有可用的布局角（卡面是环形 120°，实体是弧形 ±half），
            // 兜底时直接取整簇基准方向，不叠加 formRot —— 与 _syncPetals 的主路径同一口径。
            b.drawRot = ca + Math.PI / 2 + (b.formArcBase ? 0 : (b.formRot || 0));
          }
        }
      }
    }
  }

  // 远端玩家的花瓣集合：完全由快照记录决定（客户端不预测别人的装填 / 脱轨）。
  // 实体本身与本地玩家同一套：同一个工厂、同一个插值、同一个退场引擎。
  _mirrorNetPetalBodies() {
    const np = this.netPetals;
    if (!np) { this.petals = []; return; }
    const claimed = this._netClaimed2 || (this._netClaimed2 = new Set());
    claimed.clear();
    const groups = this._netPetalGroups();
    const keep = [];
    for (const b of this.petals) {
      // 换装：实体必须跟着槽位上的那张卡走。卡变了就下架（旧实体不认领任何记录），
      // 否则别人换卡之后，客户端会一直画着"旧卡外形 + 新卡位置"的幽灵。
      if (b.card !== this.slots[b.slotIndex]) {
        if (!b.exiting) { b.exitRot = this._petalExitRot(b); EntityFX.despawn(b); }
        this.petalExit.adopt(b);
        continue;
      }
      const ns = this._netPetalFor(b, claimed, groups);
      // 退场已经播完的旧壳不再保留：视觉早已交给 petalExit，留着只会被下一次认领
      // "复活"成第二个实体（就是"同时拥有两份围绕的花瓣"）。
      if (!ns || (b.dead && EntityFX.done(b))) {
        if (!b.exiting) { b.exitRot = this._petalExitRot(b); EntityFX.despawn(b); }
        this.petalExit.adopt(b);
        continue;
      }
      keep.push(b);
    }
    this.petals = keep;
    // 还没被认领的活记录 -> 新实体（服务端有什么就有什么，不多不少）
    for (const [k, ns] of np) {
      if (!ns || ns.dead || claimed.has(k)) continue;
      const card = this.slots[ns.slot];
      if (!card) continue;                 // 装备还没同步到：下一份快照再说
      const sub = ns.sub || 0;
      const body = this._spawnPetalBody(card, ns.slot, sub, ns.gen || 0, ns.hp, ns.maxHp);
      body.ord = 0; body.n = 1; body.cnt = 1; body.spot = 0;
      // 阵型子体的自转恒为 0：朝向完全由服务端下发的整簇基准角（dr）决定。
      body.selfRot = this._isFormBody(body) ? 0 : (this.spin + sub * 0.9 + Math.PI / 2);
      body.selfRate = this._petalSelfRate(body);
      // 出生位置直接落在权威坐标上：新实体不该从花心飞过来（那是"凭空多一个"的观感）
      const bx = (ns.x != null) ? ns.x : this.x;
      const by = (ns.y != null) ? ns.y : this.y;
      body.x = body.nFromX = body.nToX = bx;
      body.y = body.nFromY = body.nToY = by;
      body.nBlend = 1;
      // 偏移样本也要初始化：否则第一份快照到来前 _netLerp 没有基准，会钉在 (0,0) 附近
      {
        const sx = (this.netSelf && this.netSelf.x != null) ? this.netSelf.x : this.x;
        const sy = (this.netSelf && this.netSelf.y != null) ? this.netSelf.y : this.y;
        const now = this.simT || 0;
        body.nA = { t: now - SNAP_DT, ox: bx - sx, oy: by - sy, rel: true };
        body.nB = { t: now, ox: bx - sx, oy: by - sy, rel: true };
      }
      this.petals.push(body);
      claimed.add(k);
    }
  }

  // 远端玩家每帧的花瓣推进：维护集合 -> 回填状态 -> 计时 -> 插值（与本地玩家同序）。
  // 退场表也在这里推进（本地玩家的那一份在 update 里，同一套 sweep）。
  _syncMirrorPetals(dt) {
    // 远端玩家不走 update()，模拟时钟在这里推进（与本地玩家同一基准）
    this.simT = (this.simT || 0) + dt;
    this._mirrorNetPetalBodies();
    for (const b of this.petals) { if (!b.dead) EntityFX.tickEntity(b, dt); }
    this._applyNetPetalStates();
    for (const b of this.petals) { if (!b.dead) PetalFX.tick(b, this, dt); }
    this._tickNetPetalBodies(dt);
    if (this.petalExit.length) this.petalExit.sweep(dt);
  }

  // ---------------- 主槽装填（reload） ----------------
  // 每条主槽记录「当前这张卡 + 已装填时长 + 总时长」，总时长 = 该花瓣的 reload 秒数（type.spd）。
  // 判定"是否换卡"用【对象身份】而不是 key：同一张卡卸下再装回、或两槽互换，都算"刚替换上来"，
  // 必须重新结算（没装填完就被替换下去 -> 新上来的卡从头开始装填）。
  // reloadHold[i] = true 时暂停计时：卡牌"换上来"的动画（互换翻转 / 飞入卡槽）播放期间不结算冷却，
  // 等卡牌完全落进卡槽后才开始（由 UI 在动画结束时置回 false）。
  // 【hold 必须有界，见 _reloadHeld】：放行那一拍的上行会丢，权威副本会永久冻死这个槽。
  _tickReload(dt) {
    for (let i = 0; i < this.slots.length; i++) {
      const c = this.slots[i];
      if (!c) { this.reload[i] = null; this.reloadHold[i] = false; continue; }
      const r = this.reload[i];
      // 【同一张卡的对象换了 ≠ 换了卡】：换排（R）交换的是卡对象本身，重连重建也会换对象。
      // 服务端 syncLoadout 按 (key, rarity) 复用旧对象，判定口径是"这一格还是不是同一张卡"，
      // 所以客户端这里也必须按 key/rarity 判 —— 只认对象身份会让换排被判成"整排换了卡"、
      // 装填清零、实体下架，而服务端照旧在打：屏幕上那几格就空着（用户报的"洞"）。
      const sameCard = r && r.card && c.type && r.card.type === c.type && r.card.rarity === c.rarity;
      if (sameCard) r.card = c;                 // 沿用进度，只把对象换成新的
      if (!r || (!sameCard && r.card !== c)) {
        // 换上一张卡：装填时长 = 这张卡自己的 reload（reloadTimeOf 已含 Reload 天赋倍率）。
        // 【不再额外加"换卡缓冲"】：卡面写 0.8s 就要 0.8s 出来，加 2.5s 缓冲就是货不对板。
        // reloadHold（换卡动画 0.22s 期间暂停）照旧由 _reloadHeld 兜住。
        this.reload[i] = { card: c, age: 0, dur: this.reloadTimeOf(c) };
      } else if (this.burrowT > 0) {
        // 遁地（Shovel）：所有花瓣强制禁用 —— 装填进度清零并冻结，
        // 恢复（_endBurrow）后全部从 0 重新装填。
        r.age = 0;
        r.frozen = true;
      } else if (this.slowTile) {
        // 减速瓦片（foliage / seaweed / vine）：所有花瓣强制回到"待加载"，进度清零。
        r.age = 0;
        r.frozen = true;
      } else if (r.frozen) {
        // 离开瓦片：不是"直接变好"，而是【重新计算 reload】—— 从 0 开始重新装填。
        // 所有"待加载 -> 正常"的转换都遵循这条规则（不保留、不继承旧进度）。
        r.frozen = false;
        r.age = 0;
      } else if (!this._reloadHeld(i, r, dt) && !r.hold && !r.paused) {
        // r.paused：/reload pause 冻结该槽的装填计时（再执行一次 resume）
        r.age += dt;
      }
      // r.hold：Honey 卡在"放在地上的实体"存活期间暂停冷却，实体全部消失后才开始冷却。
      // 判据直接看 petals 里的滞留实体（客户端/服务端同一份数据，不需要额外同步）。
      // 注意 r 可能为 undefined（本帧刚建好 reload 记录）：必须判空，否则每帧抛异常 -> 黑屏。
      if (r && r.hold) {
        let alive = false;
        for (const b of this.petals) {
          if (b.stationary && !b.dead && b.slotIndex === i) { alive = true; break; }
        }
        if (!alive) { r.hold = false; r.age = 0; }
      }
    }
  }
  // ---- 换卡动画的"装填暂停"是有界的（重要，别改回无限）----
  // reloadHold[i] 是【客户端表现层状态】：拖卡/翻转入槽的动画（0.22s）期间暂停该槽装填。
  // 它随 loadout 上行同步给权威副本，但客户端【只在槽位签名变化时】才上行（js/game.js 的 _upSig）——
  // 动画结束那一拍的 hold=false 永远不会再发一次，于是权威副本的 reloadHold[i] 永久停在 true：
  //   · 权威副本该槽 reload.age 恒为 0 -> 世界里一片花瓣都不生成（战斗也真的没有那片花瓣）；
  //   · 客户端按 _netSlotHasLive 拒绝本地预测 -> 画面上也没有。
  // 表现 = "拖一张卡进卡槽之后，这个槽有时候一片花瓣都没有；点着装进来就正常；
  //         之后随便动一下别的槽位（签名变了，hold 全 false 重发）又会自己好"。
  // 根因是【上行去重把放行那一拍吞掉了】，不是装填逻辑错。这里按 tick 有界：
  // 连续冻结超过 RELOAD_HOLD_TICKS 就当作动画早已结束，两端各自照常计时（两端同一份规则，不会跑偏）。
  // 数值 > 最长换卡动画（飞入 / 翻转 0.22s = 5.5 tick），所以正常路径的手感完全不变。
  _reloadHeld(i, r, dt) {
    const on = !!(this.reloadHold && this.reloadHold[i]);
    // 放行（false）-> 重新武装：下一次换卡的动画照样能暂停装填
    if (!on) { r.holdTicks = 0; r.holdExpired = false; return false; }
    // 已经判定"这次 hold 失效"（放行那一拍被上行去重吞了）-> 不再冻结，直到它真的变回 false
    if (r.holdExpired) return false;
    r.holdTicks = (r.holdTicks || 0) + dt * TICK_HZ;   // dt -> tick 的唯一换算点
    if (r.holdTicks > RELOAD_HOLD_TICKS) { r.holdExpired = true; return false; }
    return true;
  }

  // /reload <done|redo|pause>：直接操作自己的装填计时（客户端预测副本与服务端权威副本共用）。
  //   done  = 所有带装填的花瓣剩余时间归零（立刻加载好）
  //   redo  = 重新计算装填时间（按当前稀有度重取 dur，并从 0 重新计时）
  //   pause = 暂停 / 继续（对所有带装填的槽位一起切换）
  // 返回 { n, paused }：n = 实际受影响的槽位数（0 = 没有可操作的花瓣），
  // paused = 暂停类操作后的状态（供指令回执选文案）。
  cmdReload(mode) {
    let n = 0, paused = false;
    for (let i = 0; i < this.slots.length; i++) {
      const c = this.slots[i];
      if (!c) continue;
      // 只有【带装填】的花瓣参与（饰品 / 无冷却花瓣的 reload 为 0）
      if (!(this.reloadTimeOf(c) > 0)) continue;
      let r = this.reload[i];
      if (!r || r.card !== c) {
        r = { card: c, age: 0, dur: this.reloadTimeOf(c) };
        this.reload[i] = r;
      }
      // 滞留/落位型（Honey / Wax / 月石）：实体还在场时【没有剩余装填】可操作。
      // 不跳过的话，/reload done 会让已经存在的实体再长出一份（撕下检测的 hold 语义）。
      if (r.hold) continue;
      let held = false;
      for (const b of this.petals) {
        if (b && b.stationary && !b.dead && b.slotIndex === i) { held = true; break; }
      }
      if (held) continue;
      if (mode === 'done') {
        r.age = r.dur;
        r.hold = false;
        r.paused = false;
      } else if (mode === 'redo') {
        r.dur = this.reloadTimeOf(c);
        r.age = 0;
        r.hold = false;
        r.paused = false;
      } else if (mode === 'pause') {
        r.paused = !r.paused;
        paused = !!r.paused;
      } else {
        return { n: 0, paused: false };
      }
      n++;
    }
    return { n, paused };
  }

  // 该主槽是否装填完成（dur<=0 视为无需装填，立即完成）
  reloadDone(i) {
    if (this.slowTile) return false;      // 减速瓦片上：一律视为"待加载"
    if (this.burrowT > 0) return false;   // 遁地期间：所有花瓣强制禁用
    const r = this.reload[i];
    return !!r && r.age >= r.dur;
  }

  // 某片花瓣的自转速率（rad/s）——【生成时算一次并记住】，之后不再随公转变化。
  // 口径：公转 + 自转 = PETAL_SELF_TURN_TICKS 一圈（75 ticks = 3s，玩家看到的整圈速度）；
  // 花瓣自带 selfSpin 时优先用它。
  // 注：绘制角 = drawRot(公转角) + selfRot，所以这里必须减去公转，
  // 否则两段叠加会让花瓣转得比设定值快（1.07s 一圈）。
  _petalSelfRate(b) {
    if (b.selfRate != null) return b.selfRate;
    const type = b && b.card && b.card.type;
    // 【0 = 没有声明】数据层统一写成 `selfSpin: tr.selfSpin || 0`，
    // 所以"没写"和"写了 0"在运行时长得一模一样。旧代码把 0 当成显式速率直接返回，
    // 于是【所有】没声明 selfSpin 的花瓣自转恒为 0 —— 看起来就是"有些花瓣根本不转"。
    const own = (type && typeof type.selfSpin === 'number' && type.selfSpin !== 0)
      ? type.selfSpin : null;
    if (own != null) return own;
    const orbit = (this.rotMax || PETAL_SPIN) * (this.rotScale || ROT_SCALE);
    const target = (PETAL_SELF_TURN_TICKS > 0)
      ? (TAU / (PETAL_SELF_TURN_TICKS * TICK_DT))   // tick -> 秒，唯一换算点
      : PETAL_SELF_SPIN;
    return (target - orbit) || PETAL_SELF_SPIN;
  }

  // 快照插值（位置）：在【最近两份快照之间】按真实时间插值，k 严格夹在 [0,1]。
  //
  // 为什么不是"从当前位置朝最新快照点追"（旧做法）：
  //   花瓣在圆周上跑，线性外推会沿切线冲出去；下一份快照的目标点在弧上，
  //   于是每份快照都要"冲过头再被拉回来" —— 半径方向来回抖，肉眼就是"一直在抖"。
  // 现在的做法：渲染时刻固定滞后一份快照（NET_PETAL_LAG），
  //   永远落在两个已知点之间，速度均匀、无外推、无回拉。
  // 位置用【相对玩家的偏移】表达（nA/nB 存的是 offset），
  //   所以玩家自己的预测位置怎么变，花瓣环都牢牢跟住花心，不会"拖着走"。
  _netLerp(b, dtc) {
    const A = b.nA, B = b.nB;
    if (!B) return;
    if (!A || !(B.t > A.t)) {          // 只有一份样本：直接钉在它上面
      b.x = (B.rel ? this.x : 0) + B.ox;
      b.y = (B.rel ? this.y : 0) + B.oy;
      return;
    }
    const rt = (this.simT || 0) - NET_PETAL_LAG;
    let k = (rt - A.t) / (B.t - A.t);
    // k > 1 = 样本已走完、下一份还没到：允许少量【外推】继续往 B 的方向走。
    // 夹在 1 会让花瓣在每两份快照之间"停住半帧"，移速越快越明显（就是"一卡一卡"）。
    // 外推超出的部分由"下一份快照从当前渲染位置重新起步"吸收，不会累积。
    // 上限取 net/interp.js 的 KMAX：与远端玩家/投射物同一个提前量，否则同屏两种实体
    // 被拉到不同的外推位置，高移速下看起来就像花瓣被往回拽。
    // （player.js 比 interp.js 先加载，但这里在运行时才取值，那时两个脚本都已就位；
    //   单机/测试环境没加载 interp.js 时退回 1.6，与 KMAX 同值。）
    const kCap = (typeof KMAX === 'number') ? KMAX : 1.6;
    if (k < 0) k = 0; else if (k > kCap) k = kCap;
    b.nBlend = k;
    // 【rel 决定坐标系】：挂载/绕轨的花瓣用"相对玩家"的偏移（环永远跟着花心）；
    // 滞留实体（Pollen / Honey / Web）是【放在地上的】，必须用绝对坐标 ——
    // 用相对偏移会把它们跟着玩家一起拖走（"放置花瓣不停在原地"的根因）。
    // 两个端点各自按自己的坐标系还原成绝对坐标，再插值：跨越"挂载 -> 滞留"那一刻也不会跳。
    const ax0 = (A.rel ? this.x : 0) + A.ox;
    const ay0 = (A.rel ? this.y : 0) + A.oy;
    const ax1 = (B.rel ? this.x : 0) + B.ox;
    const ay1 = (B.rel ? this.y : 0) + B.oy;
    b.x = ax0 + (ax1 - ax0) * k;
    b.y = ay0 + (ay1 - ay0) * k;
  }

  // ---------------- 阵型整簇的【刚体自转】 ----------------
  // 一卡多体的阵型花瓣（Stinger / Peas / Orange …）在卡面上是一坨固定形状。
  // 每个子体各自自转 = 各转各的 -> 相对布局的角度每秒都在漂，整簇外观一直在变形。
  // 正确口径：整簇共用一个自转角，位置偏移与各自朝向【一起】转 —— 刚体旋转，外观恒定。
  // 该角度只在这里推进一次（每簇每帧一次），随后写进 b.formSpin 供布局与朝向共用。
  _formSpinStep(dt) {
    const map = this._formSpin || (this._formSpin = new Map());
    const tick = (this._formTick = (this._formTick || 0) + 1);
    const live = this._formLive || (this._formLive = new Set());
    live.clear();
    // 整簇朝向 = 轨道角 ang + π/2 + formSpin（见 _syncPetals 的阵型分支）。
    // ang 本身以 orbit 的速率在涨，所以整簇的【视觉转速】= orbit + formSpin'。
    // 普通单片花瓣的视觉转速 = selfRate = target - orbit（_petalSelfRate 就是这么设计的：
    // 自转抵消公转，让它在屏幕上"慢慢自己转"）。
    // 要让阵型花瓣和普通花瓣【转得一样快】，就得让 orbit + formSpin' = selfRate，
    // 即 formSpin' = selfRate - orbit。以前直接推进 selfRate，整簇比别的花瓣快整整一个
    // orbit —— 这就是"橘子等花瓣的旋转和其它不同步"。
    const orbit = (this.rotMax || PETAL_SPIN) * (this.rotScale || ROT_SCALE);
    for (const b of this.petals) {
      if (b.dead || !b.card || !b.card.type) continue;
      if (!this._isFormBody(b)) continue;
      // 【弧形阵型（Orange）不自转】：官方口径是三个橘瓣【尖始终朝外】，只跟着公转走。
      // formSpin 恒为 0 时，下面的朝向/站位只剩 ang 一项 —— 于是整簇和别的花瓣
      // 用同一个公转方向和速度，看起来就是"跟着花心一起转、不额外自转"。
      if (b.formArcBase) { b.formSpin = 0; continue; }
      const key = b.slotIndex + '|' + (b.gen | 0);
      live.add(key);
      let s = map.get(key);
      if (!s) { s = { a: 0, t: 0 }; map.set(key, s); }
      if (s.t !== tick) { s.t = tick; s.a += (this._petalSelfRate(b) - orbit) * dt; }
      b.formSpin = s.a;
    }
    // 回收已消失的簇（换卡 / 碎裂 / 换代），避免 Map 无限增长
    if (map.size > live.size) {
      for (const k of map.keys()) if (!live.has(k)) map.delete(k);
    }
  }

  // 是否是"阵型布局里的子体"：只有这些实体的朝向必须由整簇共用基准给出。
  _isFormBody(b) {
    return !!(b && (b.formOff || b.formArcBase) && b.card && b.card.type && b.card.type.formation);
  }

  // 花瓣运动：自由跟随主角（位移积分），实体碰撞由 _separatePetalFromMobs 负责。
  _resolvePetal(b, mx, my) {
    b.x += mx; b.y += my;
  }

  // ---- 生物对花瓣的引力：加速度（唯一实现）----
  // 轨道上的花瓣、脱轨飞行的花瓣（Missile / Peas / Web）、滞留滑行的花瓣（Pollen / Honey）
  // 全都走这一份：**有物理碰撞不等于没有引力**（用户口径）。
  // a = G·M·r/(r²+s²)^1.5，方向【从花瓣指向源点】；源点 = 生物碰撞轮廓上离花瓣最近的那一点
  //（不是圆心：大怪圆心隔着上百像素）。触发 = 花瓣【表面】到轮廓的距离 ≤ pullRange。
  // 结果写进复用的 this._gravOut（每片花瓣每帧不 new 对象）。
  _petalGravAccel(b, mobs) {
    const out = this._gravOut || (this._gravOut = { x: 0, y: 0 });
    out.x = 0; out.y = 0;
    if (!mobs || !mobs.length) return out;
    // 落位实体（Wax）与阵型子体不参与：位置被布局锁死，拉了会散架
    if (b.anchor || this._isFormBody(b)) return out;
    if (typeof mobShapeNearest !== 'function') return out;
    const pr = b.cr || PETAL_R;
    const gRange = (this.pullRange > 0) ? this.pullRange : PETAL_PULL_BASE_RANGE;
    for (let mi = 0; mi < mobs.length; mi++) {
      const m = mobs[mi];
      if (!m || m.dead) continue;
      const mR = (m.rMean > 0 ? m.rMean : (m.r || 0));
      // 粗筛用【最大半径估计】（外接圆）：真实碰撞箱一定在它里面，所以先按它排掉
      // 那些连外接圆都够不着的生物，省下轮廓最近点这一趟（O(顶点数)）。
      const boundR = Math.max((m.shape && m.shape.r > 0 && m.collSize > 0) ? m.shape.r * m.collSize : 0, mR);
      const cdx0 = m.x - b.x, cdy0 = m.y - b.y;
      const cd0 = Math.hypot(cdx0, cdy0);
      if (cd0 - boundR - pr > gRange) continue;
      // 源点 = 碰撞箱（外形多边形）上离这片花瓣最近的那一点；dist = 花瓣中心到轮廓
      //（在轮廓内为负）。轮廓是懒建的，mobShapeNearest 内部会补一次 _ensureShape。
      const near = mobShapeNearest(m, b.x, b.y);
      if (!near) continue;               // 没有矢量外形 = 没有碰撞箱，也就没有源点
      if (near.dist - pr > gRange) continue;
      const dx = near.x - b.x, dy = near.y - b.y;
      const d2 = dx * dx + dy * dy;
      if (d2 < 1) continue;              // 花瓣中心已经贴在轮廓上：方向不定，不给力
      const soft = Math.max(mR, PETAL_GRAV_SOFT);
      const mwRaw = (m.weight > 0) ? m.weight : 1;
      const mass = Number.isFinite(mwRaw) ? Math.min(mwRaw, PETAL_GRAV_MAX_MASS) : PETAL_GRAV_MAX_MASS;
      const k0 = PETAL_GRAV_G * mass / Math.pow(d2 + soft * soft, 1.5);
      const dd = Math.sqrt(d2);
      // 加速度封顶（通用上限，不按物种分档）：大怪的质量是 common 的 100 多倍，
      // 不封顶的话一进范围就把花瓣整根拽走（用户抱怨过"到一定位置再拉"）。
      const k = (k0 * dd > PETAL_GRAV_MAX_ACC) ? (PETAL_GRAV_MAX_ACC / dd) : k0;
      out.x += dx * k;
      out.y += dy * k;
    }
    return out;
  }

  // 给"没有轨道弹簧"的花瓣（脱轨飞行 / 滞留滑行）加一帧引力 + 限速。
  // 质量口径与轨道花瓣完全一致（PETAL_SPRING_MASS：弹簧、阻尼、引力一起除）。
  _addPetalGravity(b, mobs, dtc) {
    const g = this._petalGravAccel(b, mobs);
    if (!g.x && !g.y) return false;
    const invM = PETAL_SPRING_MASS > 0 ? (1 / PETAL_SPRING_MASS) : 1;
    b.vx = (b.vx || 0) + g.x * invM * dtc;
    b.vy = (b.vy || 0) + g.y * invM * dtc;
    const sp = Math.hypot(b.vx, b.vy);
    if (sp > PETAL_MAX_SPEED) { const k = PETAL_MAX_SPEED / sp; b.vx *= k; b.vy *= k; }
    return true;
  }

  // 花瓣 vs 生物【实体分离】（碰撞的"花瓣一侧"）：把花瓣推出生物轮廓。
  // 【判定与位移只有一份实现】= js/sim/physics.js 的 petalMobPush(b, m, 'petal')：
  // 几何用 entityHitMob（与伤害结算同一个入口）、位移用与 physicsPush 同一套反质量份额，
  // 花瓣独有的响应差异（接触皮肤 PETAL_CONTACT_SKIN / 位移比例 PETAL_SEP_K / 法向反弹
  // PETAL_BOUNCE）全在那边；口径闸门（Glass 与不可破坏花瓣穿透、Wax 交给 sysPush、
  // 没有碰撞箱的场地实体不参与）也在那边。这里只剩"这一帧要检查哪些生物"的循环。
  // 客户端与服务端跑同一段代码（服务端 mobs 权威、客户端是视图），位移只有几像素
  // 且随即被弹簧拉回，两端不会累积偏差。生物那一侧在 LocalServer 的接触结算里调
  // 同一个函数（side='mob'）—— 生物只有服务端能动。
  _separatePetalFromMobs(b, mobs) {
    if (!mobs || !mobs.length) return;
    for (const m of mobs) {
      if (!m || m.dead) continue;
      petalMobPush(b, m, 'petal');
    }
  }

  // 花瓣 = 实体：每片都有"此刻应在的位置"(target) 与 "实际位置"，平滑吸附过去。
  //   · 按「当前装备数量」平分一圈：2 片 180° 相对、3 片三角、5 片五角……（空槽不占位）
  //   · 刚上场的花瓣初始位置就在人物中心，再慢慢"冒"到应在位置
  //   · 人物跑起来时目标点跟着跑，花瓣会被甩在后面一小段距离，再平滑吸附（故意保留的缓冲感）
  //   · 装备数量变化引起间距重排时，同样走这套吸附过程，绝不瞬移
  _syncPetals(dt, map, mobs) {
    this._mobsRef = mobs || this._mobsRef || [];
    // 远端玩家：花瓣完全由快照驱动（客户端不预测别人的装填 / 脱轨），
    // 但实体本身与本地玩家【同一套】—— 同一个工厂、同一个插值、同一个退场引擎。
    if (this.isRemote) { this._syncMirrorPetals(dt); return; }
    // ---- 遁地（Shovel）状态机：唯一入口 ----
    if (this.burrowT > 0) {
      this.burrowT = Math.max(0, this.burrowT - dt);
      if (this.burrowT <= 0) this._endBurrow();
      else return;                       // 遁地期间：不生成、不更新任何花瓣实体
    }
    // 爆炸子弹队列（Broccoli 被击碎时登记）：统一在这里生成，避免在战斗遍历中改 this.petals
    if (this._breakShotQ && this._breakShotQ.length) {
      const q = this._breakShotQ.splice(0);
      for (let i = 0; i < q.length; i++) this._spawnBreakShotsNow(q[i]);
    }
    // 装填完成 + 处于 burrow.mode 指定的模式 -> 立即遁地。
    // 判定放在实体生成【之前】：那一片铲子直接被"用掉"，不会先飞出去再消失。
    if (!this.dead) {
      for (let i = 0; i < this.slots.length; i++) {
        const c = this.slots[i];
        const bt = c && (typeof PetalFX !== 'undefined') && PetalFX.trait(c.type, 'burrow');
        if (!bt || !this.reloadDone(i)) continue;
        if (this.mode !== (bt.mode || 'detect')) continue;
        if (this._startBurrow(bt.dur)) return;
      }
    }
    // 【装上就算数】：所有已装备的主槽都参与排列（n = 装备总数），
    // 装填中/被打碎重冷的槽位照样占一个位置 —— 其它花瓣自动给它留出空位。
    const equipped = [];
    for (let i = 0; i < this.slots.length; i++) {
      const c = this.slots[i];
      if (!c) continue;
      // 不可堆叠花瓣的重复件不参与轨道（它们本来就是暗灰未装填态）
      if (this.slotActive && this.slotActive[i] === false) continue;
      // 装备型饰品（Third Eye）固定贴在人物身上，不占轨道位、不生成花瓣实体
      if (c.type.accessory) continue;
      equipped.push(i);
    }
    const n = equipped.length;

    // Light 多体：一个槽由 N 个独立光点组成（等同装了 N 个单体 Light），
    // 每个光点各占一个轨道位 —— 所以轨道总数 = Σ 各槽光点数。
    // 【Duplicator 天赋】有效子体数唯一口径 = CardRenderer.dupCount（卡面/快照/重装同源）：
    //   Lv1/Lv2 多体每级 +1；Lv3 最左侧花瓣再 +1（单体变 2 体）；Lv4 解除 eternal/unique 限制。
    // baseOf 是不含天赋的基础副本数（血量仍按它均分，新增那份不摊薄原副本血量）；
    // cntOf 是实际生成的实体数。
    const dupLv = this.talentDuplicator | 0;
    const leftmostIdx = equipped.length ? equipped[0] : -1;
    const baseOf = (card) => (card && CardRenderer.lightSubCount)
      ? CardRenderer.lightSubCount(card.type, card.rarity) : 1;
    const cntOf = (card, slotIndex) => {
      if (!card || !card.type) return 1;
      if (typeof CardRenderer.dupCount === 'function') {
        return CardRenderer.dupCount(card.type, card.rarity, dupLv, slotIndex === leftmostIdx);
      }
      return baseOf(card);
    };
    // 【阵型多体】：整坨共享中心角；formationOrbitSpots 可额外预留角位（Orange 用于避让邻瓣）。
    // 其余一卡多体（Light / Pollen）仍然是每个实体各占一个轨道位、各自独立飞。
    // Coral（一卡多体 + 分裂）：槽内实体数 = 1 / 2 / 4（按 _coralStage），不受 Duplicator 影响
    const cntOfSlot = (card, slotIndex) => {
      if (card && card.type && card.type.coralSplit) {
        return 1 << ((this._coralStage && this._coralStage[slotIndex]) || 0);
      }
      return cntOf(card, slotIndex);
    };
    // Dust：中性/防御（normal/detect）聚成一簇（同占 1 轨道位，Sand 式阵型），
    // 进攻（reach）散开成弧（Light 式：每颗粒子各占一个轨道位）
    const dustSpread = (card) => !!(card && card.type && card.type.dust && this.mode === 'reach');
    const spotOf = (card, slotIndex) => {
      if (card && card.type && card.type.dust) return dustSpread(card) ? cntOfSlot(card, slotIndex) : 1;
      return (card && card.type && card.type.formation)
        ? Math.max(1, card.type.formationOrbitSpots || 1) : cntOfSlot(card, slotIndex);
    };
    let totalSpots = 0;
    for (let k = 0; k < n; k++) totalSpots += spotOf(this.slots[equipped[k]], equipped[k]);
    const spotStep = totalSpots > 0 ? TAU / totalSpots : 0;
    // ---- Yin Yang：按“列 × 层”排布（每列最少 L 层，层叠在径向外侧）----
    // 维基：2-3 个阴阳 → 每列最少 2 层；4-5 → 3；6-7 → 4；8-9 → 5；10 → 6。
    const yyCount = this.yinYangCount | 0;
    let yyCols = 0, yyLayerStep = 0, yySpot = null;
    if (yyCount >= 2 && totalSpots > 0) {
      const L = Math.floor(yyCount / 2) + 1;
      const C = Math.max(1, Math.floor(totalSpots / L));
      yyCols = C;
      const base = Math.floor(totalSpots / C), rem = totalSpots % C;
      yySpot = [];
      let idx = 0;
      for (let c = 0; c < C; c++) {
        const cnt = base + (c < rem ? 1 : 0);
        for (let l = 0; l < cnt; l++) yySpot[idx++] = { col: c, layer: l };
      }
      yyLayerStep = (typeof PETAL_R === 'number' ? PETAL_R : 16) * 1.75;
    }

    // 同步实体列表：同一张卡保留其运动状态；新出现的实体从人物中心出生。
    // 【一张卡 ≠ 一个实体】：Light 这类多体花瓣，一个槽生成 N 个【独立实体】——
    // 各自占一个轨道位、各自有血量、各自结算伤害与碰撞，等同装了 N 个单体花瓣。
    // 只有【装填完成】的槽位才生成实体；轨道位按实体数分配 -> 空位保留。
    const bodies = [];
    // ① 滞留实体（Pollen / Honey 脱轨后的那一批）：仍然是 petals 里的实体，
    //    只是不再跟随轨道。原样保留，并累计存活时间（Pollen 有存活上限）。
    for (const b of this.petals) {
      if (!b.stationary) continue;
      // 已碎的滞留实体：走通用退场后由 petalExit 回收，不留在 petals 里越积越多。
      if (b.dead) {
        if (!b.exiting) {
          b.exitRot = this._petalExitRot(b);
          EntityFX.despawn(b);
          this.petalExit.adopt(b);
        }
        continue;
      }
      // 卡片 ↔ 实体严格对应：这张卡被切下/换掉，地上的实体立刻消失。
      // （否则切下 Honey 再切回来会凭空多出一批实体，越切越多。）
      if (this.slots[b.slotIndex] !== b.card) {
        b.dead = true;
        b.exitRot = this._petalExitRot(b);
        EntityFX.despawn(b);
        this.petalExit.adopt(b);
        continue;
      }
      b.life = (b.life || 0) + dt;

      // 自走型实体（Moon Rock）：服务端权威副本自己推进随机游走；
      // 客户端副本（有 netPetals）不跑第二套随机方向，直接落到下面的快照插值。
      if (b.selfMove && !this.netPetals) {
        if (typeof PetalFX !== 'undefined' && PetalFX.tickSelfMove) {
          PetalFX.tickSelfMove(b, this, dt);
        }
        // 【必须放回本帧实体列表】：少了这一句，末尾 this.petals = bodies 会把它丢掉，
        // 之后既不绘制也不进快照 -> 客户端收到该槽的 dead 占位 -> 直接退场消失。
        bodies.push(b);
        continue;
      }
      // 客户端副本：位置用快照插值，但自转是纯表现 —— 按同一个绝对角速度本地推进
      //（不推的话月石在客户端是死的，只有服务端在转）。
      if (b.selfMove) {
        b.selfRot = (b.selfRot || 0) + (b.selfRate != null ? b.selfRate : TAU / 15) * dt;
      }

      // 存活上限：Pollen 有；Honey 靠血量撑（Infinity）。
      // 口径由 PetalFX.ttlOf 统一给出（能力字段 holdReloadUntilDeath 决定）。
      const lim = PetalFX.ttlOf(b);
      if (b.life >= lim) {
        this._killPetalBody(b);      // 通用移除（自带渐大渐隐退场）
        continue;
      }
      bodies.push(b);
    }
    // ---- 月石（Moon Rock）：本人在场时，所有在轨花瓣改为绕月石公转 ----
    // 月石自己走 stationary 分支（不参与这段），于是玩家身边"光禚"。
    // 只影响它的拥有者：别的玩家的花瓣不许被别人的月石拉走。
    let orbitC = this;
    for (const b of bodies) {
      if (!b.dead && b.stationary && b.selfMove) { orbitC = b; break; }
    }

    let spotBase = 0;
    for (let k = 0; k < n; k++) {
      const slotIndex = equipped[k];
      const card = this.slots[slotIndex];
      const cnt = cntOfSlot(card, slotIndex);
      const baseCnt = baseOf(card);
      const nSpot = spotOf(card, slotIndex);   // 本槽占用几个轨道位（阵型型恒为 1）
      const myBase = spotBase;      // 该槽占用的第一个轨道位（装填中也照占，保持排布稳定）
      spotBase += nSpot;
      if (!this.reloadDone(slotIndex)) continue;    // 装填中：占位但不生成
      const st = petalStatsFor(card.type, card.rarity);
      // 血量按【卡面总 hp】均分：一张卡有 N 个实体，每个实体占卡面 hp 的 1/N。
      // 卡槽的"水缸"阴影则按存活实体的血量总和 / 卡面总 hp 计算（见 ui.js _reloadTick）。
      // 例外：【阵型型】（Stinger / Peas）不均分 —— 每个子实体就是给出的"单个体"数值
      // （如 Peas 单球 5 血；卡面按【合并口径】显示合计 20，见 PETAL_STAT_DISPLAY），
      // 否则会被除以 N 变成 1.25，完全失真。
      // 没有血量的花瓣（Glass）：实体也没有 hp（打不碎），不能走 "hp 缺失就补 30" 的回退
      // Dead Leaf：花瓣血量加成基于基础血量加算（不与 Petal Health 天赋乘算）
      const cardHp = (st.hp > 0 ? st.hp : (card.type.noHealth ? 0 : 30))
        * ((this.talentPetalHpMul || 1) + (this.deadLeafBonus || 0));
      const maxHp = (baseCnt > 1 && !card.type.formation) ? cardHp / baseCnt : cardHp;
      const gen = this._petalGen[slotIndex] | 0;
      // 【匹配同一张卡不能只认对象身份】：换排 / 主副槽互换交换的是卡对象本身，
      // 服务端 syncLoadout 按 (key, rarity) 复用旧对象、客户端 _tickReload 也按它判，
      // 只有这里还认 `b.card === card` —— 一旦对象换了，旧实体匹配不上、新实体又建一个，
      // 结果就是"这一槽占着轨道位却看不见花瓣"（旧实体被当成过期丢掉、新实体刚建还没跟上）。
      // 与 _tickReload 的 sameCard 同一口径。
      const sameCardAs = (b) => b.card === card
        || (b.card && b.card.type && card.type
          && b.card.type === card.type && b.card.rarity === card.rarity);
      for (let sub = 0; sub < cnt; sub++) {
        let body = null;
        for (const b of this.petals) {
          // 匹配本世代的同一子体。死亡的独立子体也保留在 petals 中：
          // 权威副本靠它推进 respawnT / holdRespawn，客户端靠它等待快照复活；
          // 退场绘制与计时仍由 petalExit 负责，战斗、运动和正常绘制均跳过 dead。
          if (!b.stationary && (b.gen | 0) === gen
            && b.slotIndex === slotIndex && sameCardAs(b) && b.sub === sub) { body = b; break; }
        }
        // 世代号差一拍（客户端预测的脱轨 vs 服务端记录）：退回"同槽同卡同子号的在轨实体"。
        // 少了这一条，同一片花瓣会被再建一个实体 —— 表现就是"一个玩家有两份围绕的花瓣"。
        if (!body) {
          for (const b of this.petals) {
            if (!b.stationary && !b.dead && b.slotIndex === slotIndex
              && sameCardAs(b) && b.sub === sub) { body = b; break; }
          }
        }
        // 匹配上的是"同一个卡的不同对象"：把实体上的卡指针同步成新的，
        // 否则后续按 b.card 取数值 / 画图拿到的是旧对象（新卡换了稀有度就会画错）。
        if (body && body.card !== card) body.card = card;
        if (body && body.dead) {
          // 多体卡（Light 等）：单个子体有自己的重装填计时（服务端 sysPlayer 的 respawnT），
          // 这里只保留死体占位，等 respawnT 到点由服务端复活（客户端靠快照同世代复活）。
          // 单体卡走到这里 = 该槽 reloadDone 已为真但死体还留在 petals 里：典型是
          // 【装填时长为 0 或短于一帧】的卡（Eternal Bubble 官方 reload=0，炸掉后下一帧就
          // reloadDone=true）。若继续当占位保留，死体永远不会被替换 —— 表现就是
          // "炸掉直接没了、不再重装"。这里当场复活：取消离场、重新入场、回满血、拉回花心
          // （与 _applyNetPetalStates 里多体卡的同世代复活同一套语义）。
          if (body.respawnT == null) {
            // 联机本地预测：快照里这一槽还全是死记录（服务端尚未复活）时不要抢先复活 ——
            // 否则同一份快照的 _applyNetPetalStates 又会按死记录把它杀掉，一帧生一帧死地闪。
            if (this.netPetals && !this._netSlotHasLive(slotIndex)) {
              bodies.push(body);
              continue;
            }
            body.dead = false;
            body.hp = body.maxHp;
            body.life = 0;
            // Battery：重装填复活时充能次数恢复满（3 次）
            if (card.type.battery && st.charges > 0) body.chargesLeft = st.charges | 0;
            // Clay：重装填复活时成长清零
            if (card.type.clay) { body.clayTravel = 0; body.clayMul = 1; body._clayGen = null; body.cr = 0; body.growK = 0; }
            // 复活 = 重新出生：清掉上一次生命周期里 PetalFX 打在实体上的"已触发"标记
            // （propelled / shieldGiven / cancelSpawn）。不清的话 0 装填花瓣（Eternal Bubble）
            // 复活后再也不会弹射 —— 第一次弹完就永远不再触发。
            body.propelled = false;
            body.shieldGiven = false;
            body.cancelSpawn = false;
            this.petalExit.reclaim(body);
            body.x = this.x; body.y = this.y;
            body.vx = 0; body.vy = 0;
            // 旧的插值样本/终点全部作废：从花心重新出生，下一份快照再接管位置
            body.nA = null; body.nB = null;
            body.nToX = null; body.nToY = null;
            body.nBlend = 1;
          } else {
            bodies.push(body);
            continue;
          }
        }
        if (!body) {
          // 新实体只在服务端确实有它时才生成：本地 reload 可能早一两帧跑完，
          // 那几帧里服务端还没有这片花瓣，客户端生成出来也无法结算伤害。
          if (!this._netSlotHasLive(slotIndex)) continue;
          body = this._spawnPetalBody(card, slotIndex, sub, gen, maxHp, maxHp, cnt);
        }
        body.ord = k; body.n = n;
        body.cnt = cnt;
        // Dust 双形态：中性/防御保留簇偏移（Sand 式），进攻(reach)清掉簇偏移（Light 式各占轨道位）
        if (card.type.dust) {
          if (body._dustFormOff === undefined) {
            body._dustFormOff = body.formOff || null;
            body._dustFormRot = body.formRot || 0;
          }
          const spread = this.mode === 'reach';
          body.formOff = spread ? null : body._dustFormOff;
          body.formRot = spread ? 0 : body._dustFormRot;
          body.formArcBase = false;
        }
        body.spot = (nSpot === 1) ? myBase
          : ((card.type.formation && !dustSpread(card)) ? myBase + (nSpot - 1) * 0.5 : myBase + sub);
        // 出生朝向：【底边朝着花朵】= 公转角度 + 90°（素材默认"下方"指向花心），
        // 自转速率也在这里定死（见 _petalSelfRate），之后公转变化不再影响它。
        if (body.selfRot == null) {
          // 阵型子体恒为 0（朝向由整簇基准角给出），其余花瓣按出生公转相位初始化。
          body.selfRot = this._isFormBody(body) ? 0 : (this.spin + body.spot * spotStep + Math.PI / 2);
          body.selfRate = this._petalSelfRate(body);
        }
        // ---- 滞留型花瓣（Pollen / Honey / Peas）：reach / detect 模式加载完成后脱轨 ----
        // 只有这两种模式才会"甩出去留在原地"（normal 模式永远跟着轨道）。
        // 脱轨时机、初速、装填策略全部由 PetalFX 的注册定义决定（能力字段 + detach 钩子），
        // 这里只负责把计划套到实体与卡片状态上，不再判断"是不是哪种花瓣"。
        const detachAt = PetalFX.trait(card.type, 'detachAfter') || 0;
        const launchMode = PetalFX.trait(card.type, 'launchMode');
        const launchDelay = PetalFX.trait(card.type, 'launchDelay') || 0;
        let detachReady = this._detachReady();
        // 自动落地型（Wax）：加载好就脱轨，不需要 reach/detect ——
        // 它自己会在玩家旁边找位置（见 PetalFX 的 wax.detach）。
        // 【必须同时进入外层条件】只改 detachReady 没用：外层原本要求
        // detachAfter > 0 或 launchMode，Wax 两个都没有 -> 永远走不进脱轨分支。
        const autoDetach = !!PetalFX.trait(card.type, 'autoDetach');
        if (autoDetach) detachReady = true;
        if (launchMode) {
          body.launchModeT = this.mode === launchMode ? (body.launchModeT || 0) + dt : 0;
          // 【必须真的在 launchMode 里】才允许脱轨：launchDelay 默认 0，
          // 只判 launchModeT >= 0 的话，normal 模式下第一次同步就满足条件
          // —— 表现就是"没按空格导弹自己飞出去了"（Missile 的老 bug）。
          detachReady = (this.mode === launchMode) && body.launchModeT >= launchDelay;
        }
        // 【联机时脱轨只由服务端决定】：客户端本地也跑一次 detach 就会凭空多出一枚
        // 服务端并不存在的导弹（两枚：一枚在飞、一枚停住），而位置/血量只有服务端那一份。
        // 快照里 st=1 才是"脱轨了"，见 _applyNetPetalStates 的 _onNetDetach。
        if (!this.netPetals && (detachAt > 0 || launchMode || autoDetach) && !body.dead
          && body.age >= detachAt && detachReady) {
          // 把【当前轨道角】一并交给引擎：Missile 要沿"它此刻指向的方向"飞出去，
          // 而它可能刚生成（位置还在本体中心），光看坐标算不出方向。
          const plan = PetalFX.detach(body, this, mobs,
            this.spin + (body.spot || 0) * spotStep);
          // 落位型实体（Wax）判定"这块地方放不下"：销毁实体、该槽立刻重新装填，
          // 绝不把半块蜡塞进墙里（这是"生成空间不足就重新加载"的落点）。
          if (body.cancelSpawn) {
            body.dead = true;
            body.exitRot = this._petalExitRot(body);
            EntityFX.despawn(body);
            this.petalExit.adopt(body);
            this._petalGen[slotIndex] = gen + 1;
            this.reload[slotIndex] = { card, age: 0, dur: this.reloadTimeOf(card) };
            continue;
          }
          body.stationary = true;                   // 脱离轨道：不再跟随
          body.life = 0;
          if (plan) {
            body.vx = plan.vx || 0;
            body.vy = plan.vy || 0;
          }
          bodies.push(body);                        // 仍然是实体，只是换了运动规则
          this._petalGen[slotIndex] = gen + 1;      // 本槽换代：下一批实体用新世代号
          // 卡面进入冷却：Pollen / Peas 立刻重新装填；Honey 等实体死亡（r.hold，见 _tickReload）
          const r = { card, age: 0, dur: this.reloadTimeOf(card) };
          const hold = plan ? plan.holdReload : PetalFX.trait(card.type, 'holdReloadUntilDeath');
          if (hold) r.hold = true;
          this.reload[slotIndex] = r;
          continue;
        }
        bodies.push(body);
      }
    }
    // 已不在装备栏里的实体：转入退场（放大 + 渐隐）
    for (const b of this.petals) {
      if (b.stationary) continue;                  // 滞留实体由 ① 保留
      let kept = false;
      for (const nb of bodies) {
        if (nb.slotIndex === b.slotIndex && nb.card === b.card && nb.sub === b.sub && !nb.stationary) { kept = true; break; }
      }
      // 已碎的独立子体已在死亡时离场，这里不重复
      if (!kept && !b.exiting) {
        // 卸下 = 离场：必须 despawn 后再收养，否则实体既不计时也无法被回收
        b.exitRot = this._petalExitRot(b);
        EntityFX.despawn(b);
        this.petalExit.adopt(b);
      }
    }
    this.petals = bodies;
    // 统一步长：每片在场花瓣的 age / hurtT 只在这里推进一次；
    // 已碎的（dead）已经进 petalExit，退场计时由 petalExit.sweep 推进 —— 不重复计时。
    for (const b of this.petals) if (!b.dead) EntityFX.tickEntity(b, dt);

    // ---- 服务端花瓣战斗状态回填 ----
    // 客户端不跑战斗（战斗在服务端），所以花瓣的 hp / 受伤红闪 / 是否已碎
    // 全部由快照下发到这里。缺了这一步，服务端花瓣掉血碎掉而客户端毫无反应，
    // 外观上就是"花瓣永远不受伤、永远不会碎"。
    this._applyNetPetalStates();

    // 花瓣特效引擎：对每片在轨花瓣跑 detect/update（玫瑰等特殊行为在此触发）。
    // 必须在弹簧之前：激活的特效会直接驱动 b.x/b.y，弹簧随后跳过它们。
    // 已碎的实体（多体卡的单个光点）不参与特效与运动。
    for (const b of this.petals) { if (!b.dead) PetalFX.tick(b, this, dt); }

    // ---- 服务端权威：花瓣位置 / 朝向只按快照渲染 ----
    // 花瓣是【实体】，位置/速度/血量全部由服务端计算（轨道、吸附、分离、脱轨、地形）。
    // 客户端不再自行积分第二套花瓣物理 —— 那会与服务端判定错位，表现就是
    // "看着撞上了却掉血很晚""花瓣碎得比画面晚一拍"。
    // 本地玩家与远端玩家走【同一段】插值代码（见 _tickNetPetalBodies）。
    if (this.netPetals) { this._tickNetPetalBodies(dt); return; }

    // 计算应在位置，用欠阻尼弹簧吸附过去（帧率无关；目标突变时平滑追赶，绝不瞬移）
    // 目标角 = 该实体自己的轨道位（多体花瓣的每个实体各占一位，独立飞舞）。
    // 花瓣距离：reach模式×2，detect模式×0.5，normal×1
    let reachMult = 1;
    if (this.mode === 'reach') reachMult = 1 + this.modeT;              // 1 -> 2
    else if (this.mode === 'detect') reachMult = 1 - (1 - PETAL_DETECT) * this.modeT;  // 1 -> 0.5
    // 轨道半径只由【基础半径 + 延伸参数】决定，与 Soil 的体型加成无关：
    // Soil 只让花朵变大（更耐打、更好看），不该顺手把花瓣轨道也推远 ——
    // 花瓣到花朵【边缘】的距离必须始终等于设计值，否则装了 Soil 就变成"花瓣整体外扩"。
    const baseReach = this.baseR * (1 + PETAL_REACH) * 1.105;
    const dtc = Math.min(dt, 0.05);   // 弹簧积分步长上限（防掉帧时数值爆炸）
    // ---- 月石：公转角速度按【半径比例】降速 ----
    // 目标：绕月石时的【绝对线速度】与绕玩家时相同（= ω × r 守恒），而不是保持圈速。
    // 基础角速度已包含 Faster 等加成（rotMax 由 recompute 把加成求和），这里只乘半径比。
    // 目标角与公转搬运必须用【同一个相位/同一个速度】，否则弹簧会把花瓣拉回全速。
    const orbitRate = (this.rotMax || PETAL_SPIN) * (this.rotScale || ROT_SCALE);
    let orbitSpin = this.spin;
    let rockK = 1;
    if (orbitC !== this) {
      const orb = Math.max(1, baseReach * reachMult);
      rockK = orb / (orb + (orbitC.cr || 0));
      this._rockAng = (this._rockAng == null)
        ? this.spin
        : this._rockAng + orbitRate * rockK * dtc;
      orbitSpin = this._rockAng;
    } else {
      this._rockAng = null;   // 回到玩家：直接用 this.spin（相位立即对齐）
    }
    // 吸附候选：先在玩家附近筛一遍（轨道半径 + 最大吸附跨度 + 余量），
    // 避免全图 1600+ 只生物时每片花瓣都扫全表。
    // 最大吸附跨度 = 4× 吸引范围（花瓣被拉离轨道目标的极限），再留 2 个花瓣直径余量。
    // （原来额外加 240px，导致"生物离玩家很远也算附近"，花瓣黏住后永远不松手。）
    const _pr = (this.pullRange > 0) ? this.pullRange : PETAL_PULL_BASE_RANGE;
    const pullR = baseReach + Math.max(_pr * PETAL_PULL_BREAK_K, PETAL_D * 2) + PETAL_D * 2;
    let nearMobs = null;
    // 只有存在活花瓣时才需要预筛：装填期间 petals 为空，整段扫描是纯浪费。
    // 距离判定用平方距，避免每帧数千次 sqrt（全图 4500+ 只，客户端与服务端各跑一遍）。
    if (mobs && mobs.length && this.petals.length) {
      nearMobs = [];
      // 【有月石时预筛中心跟着换成月石】：花瓣围着月石转，离玩家最远可到
      // 月石半径 + 轨道半径（175+ ≈ 250+px）。还用"玩家位置 + pullR"筛，
      // 就会把"贴在月石旁边的生物"整批筛掉 —— 花瓣明明贴着它却没有引力/吸附。
      const oc = (orbitC !== this) ? orbitC : null;
      const cx0 = oc ? oc.x : this.x, cy0 = oc ? oc.y : this.y;
      const extra = oc ? ((oc.cr || 0) + baseReach * 2) : 0;
      for (const m of mobs) {
        if (!m || m.dead) continue;
        // 同阵营（自己的召唤物）：玩家与召唤物没有碰撞/引力 —— 花瓣不吸、不撞、不推
        if (sameFaction(m, this)) continue;
        const dx = m.x - cx0, dy = m.y - cy0;
        const reach = pullR + (m.r || 0) + extra;
        if (dx * dx + dy * dy > reach * reach) continue;
        nearMobs.push(m);
      }
    }
    // 阵型整簇的自转角：本帧先推进一次（每簇一个），下面布局与朝向共用同一个值。
    this._formSpinStep(dtc);
    for (const b of this.petals) {
      if (b.dead) continue;         // 已碎实体：留在原位等重装填完成（不绘制、不运动）
      // 自转：独立于公转，从加载好起持续转动（喷射飞行的实体也照样转）。
      // 阵型子体【不】各自自转 —— 它们的外观完全由整簇基准角决定（见 _formSpinStep），
      // 各自再叠一份自转就会让"卡面那一坨"随公转相位不断变形。
      if (!b.card.type.orientOutward && !b.anchor && !this._isFormBody(b)) {
        b.selfRot = (b.selfRot || 0) + this._petalSelfRate(b) * dtc;
      }

      // 滞留实体（Pollen / Honey）：脱离轨道后只用惯性滑行 -> 阻尼停住。
      // 【脱轨/滞留的花瓣照样走物理 + 引力】（用户口径：这个应该走物理；
      // 而且"有物理碰撞"不等于"没有引力"）：位置积分之后调 _separatePetalFromMobs，
      if (b.stationary) {
        const flight = PetalFX.flightOf(b);
        if (flight) {
          // Pearl（tether）：按住攻击（reach）向外飞到牵引距离后悬停；松手拉回身边并消耗；
          // 与玩家之间的路径被墙完全挡住 -> 直接消失（槽已在脱轨时进入装填）。
          const tether = (typeof PetalFX !== 'undefined') ? PetalFX.trait(b.card && b.card.type, 'tether') : null;
          if (tether) {
            // Pearl 机制（用户口径）：按攻击把它【放出去】到牵引半径（300）停住；
            // 松手后留在原地；只有离玩家超过 300 时，才以【玩家当前移速】朝玩家方向跟随
            //（等价于玩家周围有一道半径 300 的隐形圆墙，把珍珠刮着走）。不再松手拉回回收。
            const leash = tether.leash || 300;
            const throwSp = (flight.speedK || 1.5) * PLAYER_BASE_SPEED;
            const dxp = this.x - b.x, dyp = this.y - b.y;
            const dist = Math.hypot(dxp, dyp) || 1e-6;
            if (b.life >= (flight.life || (PEAS_FLIGHT_TICKS * TICK_DT))) {
              PetalFX.onExpire(b, this);
              this._killPetalBody(b);
              continue;
            }
            // 路径完全被墙挡住（离手后）→ 直接消失并重新装填
            if (dist > 80 && map && typeof map.solidAtPoint === 'function') {
              const mx = (this.x + b.x) / 2, my = (this.y + b.y) / 2;
              if (map.solidAtPoint(mx, my)) { this._killPetalBody(b); continue; }
            }
            if (dist > leash) {
              // 超出 300：以玩家当前移速跟随，且不超过"刚好回到 300"所需位移
              const spd = this.speed * (this.speedMult || MOVE_MULT)
                * ((this.slowTile || this.burrowT > 0) ? SLOW_TILE_SPEED : 1)
                * ((typeof StatusFX !== 'undefined') ? StatusFX.speedMul(this) : 1);
              const step = Math.min(spd * dtc, dist - leash);
              const ux = dxp / dist, uy = dyp / dist;
              b.vx = ux * spd; b.vy = uy * spd;
              this._resolvePetal(b, ux * step, uy * step);
            } else if (this.mode === 'reach' && dist < leash - 0.5) {
              // 按住攻击：从花心朝外飞出，到达 300 停住
              let ox = -dxp / dist, oy = -dyp / dist;
              if (dist < 2 && (b.vx || b.vy)) {
                const v = Math.hypot(b.vx, b.vy) || 1;
                ox = b.vx / v; oy = b.vy / v;
              }
              const step = Math.min(throwSp * dtc, leash - dist);
              b.vx = ox * throwSp; b.vy = oy * throwSp;
              this._resolvePetal(b, ox * step, oy * step);
            } else {
              b.vx = 0; b.vy = 0;
            }
            continue;
          }
          // 注意：b.life 已在上面的"滞留实体"循环（_syncPetals 开头）每帧 +dt，
          // 这里再加一次会让存活时长减半 —— 绝不重复累加。
          if (b.life >= (flight.life || (PEAS_FLIGHT_TICKS * TICK_DT))) {
            // 到期：先让引擎做"落地"该做的事（Web 在这里原地张开大网），
            // 再走【通用移除接口】—— 小 web 实体因此照样有"渐大渐隐"的退场表现。
            PetalFX.onExpire(b, this);
            this._killPetalBody(b);
            continue;
          }
          // 飞行花瓣（Missile / Peas / Web）：按服务端下发的 vx/vy 直飞，
          // 客户端与服务端速度口径一致，位置自然对齐，不再覆盖插值（避免 25Hz 快照
          // 导致的逐帧位置跳变 / 闪现）。无服务端数据时回退到本地惯性预测。
          if (flight.spinRate) b.flightSpin = (b.flightSpin || 0) + flight.spinRate * dtc;
          // inertia：与 Pollen 同款"阻尼滑行 -> 停住"（Web 落地前就是这样滑一小段），
          // 而不是 Peas 那种"匀速直飞"。
          if (flight.inertia) {
            b.vx = damp(b.vx || 0, 0, PETAL_DETACH_DRAG, dt);
            b.vy = damp(b.vy || 0, 0, PETAL_DETACH_DRAG, dt);
            if (Math.abs(b.vx) < 1 && Math.abs(b.vy) < 1) { b.vx = 0; b.vy = 0; }
          }
          // 弹跳型飞行体（Carrot）：用地图真实碰撞走位移，再按碰撞法线做【镜面反射】
          // v' = v - 2(v·n)n —— 斜墙/墙角都得到正确反弹角（旧实现只按 x/y 轴分别翻转，
          // 撞斜墙或墙角时方向是错的）。半径取花瓣碰撞半径：贴到墙面即反弹，不会穿进墙里。
          let movedByWall = false;
          if (typeof PetalFX !== 'undefined' && PetalFX.trait(b.card && b.card.type, 'bounce')
            && map && typeof map.move === 'function' && (b.vx || b.vy)) {
            const rr = Math.min(b.cr || PETAL_R, (typeof PETAL_R === 'number' ? PETAL_R : 16));
            const res = map.move(b.x, b.y, (b.vx || 0) * dtc, (b.vy || 0) * dtc, rr);
            b.x = res.x; b.y = res.y;
            const norms = res.normals || [];
            for (let ni = 0; ni < norms.length; ni++) {
              const n = norms[ni];
              const vn = (b.vx || 0) * n.x + (b.vy || 0) * n.y;
              if (vn < 0) {
                b.vx = (b.vx || 0) - 2 * vn * n.x;
                b.vy = (b.vy || 0) - 2 * vn * n.y;
              }
            }
            movedByWall = true;
          }
          if (!movedByWall && (b.vx || b.vy)) this._resolvePetal(b, (b.vx || 0) * dtc, (b.vy || 0) * dtc);
          // 物理碰撞（花瓣一侧）：飞行中的花瓣一样不许和生物重合（Glass/不可破坏照旧穿透）
          this._separatePetalFromMobs(b, nearMobs);
          // 飞行朝向：声明了素材尖端角的花瓣（Missile）朝向【每帧由速度唯一决定】——
          // 不等快照、也不会因为被弹开/偏转而留下旧朝向（那就是"看起来在平移"）。
          if (b.flightRot != null && (b.vx || b.vy)) {
            const tip = (typeof PetalFX !== 'undefined')
              ? (PetalFX.artTipOf ? PetalFX.artTipOf(b) : PetalFX.artTip(b.card && b.card.type)) : null;
            if (tip != null) b.flightRot = Math.atan2(b.vy, b.vx) - tip;
          }
          continue;
        }
        // 落位型实体（Wax）：自己就"长"在原地，不采信服务端位置插值
        //（两端各自落点，插值反而会把它拽来拽去）。
        // 自走型（月石）不走这条：它与玩家没有碰撞箱，位置由服务端游走决定。
        if (b.shape && !b.selfMove) {
          // 玩家阵营推蜡块：重量≈0（一碰就动），与服务端 4b 段同一口径、同一函数。
          // 位移必须过地形（physicsPushOnMap）：否则会被一路推进墙里。
          b.static = false; b.weight = 1e-4;
          if (typeof physicsPushOnMap === 'function') physicsPushOnMap(this, b, this._mapRef);
          else if (typeof physicsPushMob === 'function') physicsPushMob(this, b);
          continue;
        }
        // 服务端权威位置插值（25Hz 快照 -> 每帧）：这是"推动时一卡一卡"的主因，
        // 直接采信快照坐标就会按 25Hz 台阶跳。改为帧间线性插值，位移连续平滑。
        // 有权威位置时不再叠加本地惯性 —— 两者同时跑会互相打架，观感发"粘"。
        // 引力 / 分离在权威端（服务端跑同一段代码）已经算过，这里不再叠一次。
        if (b.nToX != null) {
          this._netLerp(b, dtc);
          continue;
        }
        if (b.vx == null) { b.vx = 0; b.vy = 0; }
        b.vx = damp(b.vx, 0, PETAL_DETACH_DRAG, dt);
        b.vy = damp(b.vy, 0, PETAL_DETACH_DRAG, dt);
        if (Math.abs(b.vx) < 1 && Math.abs(b.vy) < 1) { b.vx = 0; b.vy = 0; }
        if (b.vx || b.vy) this._resolvePetal(b, b.vx * dtc, b.vy * dtc);
        this._separatePetalFromMobs(b, nearMobs);
        continue;
      }
      if (b.fxActive) continue;     // 特效驱动中（如玫瑰飞向主角）：位置由引擎接管
      // 逐个花瓣取倍率：标了 noReach 的花瓣（Rose / Peas）【不计算 reach 的延长】。
      // fixedReach（Peas）= 恒定使用某个模式的距离，不受当前模式的伸/缩幅度影响 ——
      // 它只结算模式的【特殊效果】（reach 的派生行为、detect 的判定），不再改轨道半径。
      const ptype = b.card && b.card.type;
      const noReach = !!(ptype && ptype.noReach);
      const fixed = ptype && ptype.fixedReach;
      const mult = (fixed === 'detect') ? PETAL_DETECT
        : (noReach ? Math.min(1, reachMult) : reachMult);
      // Third Eye 的 reach 加成：只在 reach 模式下生效，并按模式过渡量平滑放大，
      // 松开按键时同样平滑收回（modeT 回落到 0）。
      // 【reach 免疫的花瓣（Rose 等）连这份加成也不吃】—— 它们必须永远待在基础轨道距离上。
      // 之前只把倍率钳到 1、却照样加 reachBonus，表现就是"玫瑰还是被 reach 出去了，只是短一点"。
      const rb = noReach ? 0 : (this.reachBonus || 0) * (this.mode === 'reach' ? this.modeT : 0);
      const formationOffset = (ptype && ptype.formationOrbitOffset || 0) * PETAL_D;
      // orbitK：贴花系数（Missile 这类需要紧贴本体的花瓣），只缩放基础轨道半径，
      // 不吃 reach 加成（它本身也是 reach 免疫的）。
      const orbitK = (ptype && ptype.orbitK) || 1;
      // reachWave（Wing）：reach 模式下轨道距离在
      //   [正常reach距离, 正常reach距离 + spanK×天然reach距离]
      // 之间按三角函数平滑往复，period 秒一个周期。
      // 天然reach距离 = baseReach（未加任何附加效果的默认值）。
      // 用 modeT 做进出 reach 的收敛，退出时不会瞬移回基础距离。
      let waveAdd = 0;
      const wv = ptype && ptype.reachWave;
      if (wv) {
        if (this.mode === 'reach') {
          b._waveT = (b._waveT || 0) + dtc;
          waveAdd = baseReach * wv.spanK * (0.5 - 0.5 * Math.cos(b._waveT / wv.period * TAU));
        } else {
          b._waveT = 0;
        }
        waveAdd *= (this.mode === 'reach' ? 1 : 0) * (typeof this.modeT === 'number' ? this.modeT : 1);
      }
      // 绕月石时，公转中心换成月石、半径加上月石的半径：花瓣就绕着它转。
      const rockR = (orbitC !== this) ? (orbitC.cr || 0) : 0;
      let ang, layerAdd = 0;
      if (yyCols > 0 && yySpot) {
        const si = Math.max(0, Math.min(totalSpots - 1, Math.floor((b.spot || 0) + 1e-6)));
        const info = yySpot[si] || { col: 0, layer: 0 };
        ang = orbitSpin + info.col * (TAU / yyCols);
        layerAdd = info.layer * yyLayerStep;
      } else {
        ang = orbitSpin + (b.spot || 0) * spotStep;
      }
      const reach = baseReach * mult * orbitK + rb + formationOffset + waveAdd + rockR + layerAdd;
      let tx = orbitC.x + Math.cos(ang) * reach;
      let ty = orbitC.y + Math.sin(ang) * reach;
      // 尖端朝外（Missile 公转时）：尖端角同样只问 PetalFX，不在这里引特定素材的常量。
      if (b.card.type.orientOutward) {
        b.selfRot = ang - ((typeof PetalFX !== 'undefined' ? PetalFX.artTip(b.card.type) : null) || 0);
      }
      // 引擎钩子：花瓣可以微调自己的"应到位置"（Faster 的活泼飘动走这里）
      if (typeof PetalFX !== 'undefined' && PetalFX.orbitOffset) {
        if (!this._wob) this._wob = { x: 0, y: 0 };
        if (PetalFX.orbitOffset(b, this, dtc, this._wob)) {
          tx += this._wob.x; ty += this._wob.y;
        }
      }
      // 阵型偏移：整坨跟着同一个轨道位走，各子体再叠加【旋转到本瓣朝向】的布局偏移 ——
      // 于是它们恒保持卡面那一坨的形状（"被神秘力量锁定排列在一起"）。
      // 旋转基准取 R = ang + π/2 + 簇自转：
      //   · 位置布局用它（整簇跟着轨道位走）；
      //   · 朝向对【非弧形】阵型也用它（布局角 + 基准角 = 卡面那一坨整体旋转 R）；
      //   · 弧形阵型（Orange）的朝向【不用】它算布局角，而是由实际站位角给出 —— 见下面。
      if (b.formArcBase) {
        // 整簇刚体旋转：弧形的三个站位角一起加上簇自转角（= 绕整簇中心转）。
        const R = ang + Math.PI / 2 + (b.formSpin || 0);
        const A = ang + (b.formSpin || 0);
        const edge = 5 * (b.formD || PETAL_ENT_SIZE);
        const half = Math.asin(Math.min(1, edge / (2 * reach)));
        // 【朝向必须由实际站位角给出，不能用布局里的 formRot】：
        // 弧形阵型（Orange）的卡面布局是 evenlyRotated 出来的环形角（0 / 120° / 240°），
        // 而这里的实际站位是 apex + 两侧 ±half（half 通常只有十几度）。
        // 把 120° 套到十几度的站位上，三个橘子就会各朝各的方向 —— 看起来"旋转不同步"。
        // 顶点朝基准方向、侧翼沿弧的法向偏 half：三个都朝外，整簇跟着 R 一起转。
        if (b.sub === 0) {
          b.drawRot = R;
          const apexR = reach * Math.cos(half) + edge * Math.sqrt(3) / 2;
          tx = orbitC.x + Math.cos(A) * apexR;
          ty = orbitC.y + Math.sin(A) * apexR;
        } else {
          const side = b.sub === 1 ? -1 : 1;
          b.drawRot = R + side * half;
          tx = orbitC.x + Math.cos(A + side * half) * reach;
          ty = orbitC.y + Math.sin(A + side * half) * reach;
        }
      } else if (b.formOff && !(ptype && ptype.dust && this.mode === 'reach')) {
        const R = ang + Math.PI / 2 + (b.formSpin || 0);
        // 绘制朝向也要【由阵型基准统一给出】：否则每个子体各自按自身位置算朝向，
        // Ultra Stinger 的"尖端朝向中心"会被各子体自己那点偏移带偏而失真。
        b.drawRot = R + (b.formRot || 0);
        const cR = Math.cos(R), sR = Math.sin(R);
        tx += b.formOff.x * cR - b.formOff.y * sR;
        ty += b.formOff.x * sR + b.formOff.y * cR;
      }

      // ---- 花瓣吸附（自动锁敌）【回退 4cf0bc5：恢复 pullMob 吸附落点】----
      // 触发口径：花瓣实体到生物【轮廓边缘】的距离 ≤ 玩家属性"花瓣吸引范围"（pullRange）
      //（用 mobShapeNearest 算真实外形，不是外接圆，也不是中心距）。
      // 吸住后落点 = 轮廓最近点沿外法线往体内嵌 PETAL_EMBED_K×花瓣半径；
      // 只改径向速度（切向/公转照旧），吸满 PETAL_PULL_HOLD_TICKS 松手并进冷却。
      if (b.pullCd > 0) b.pullCd = Math.max(0, b.pullCd - dtc);
      const PETAL_PULL_ON = true;
      const canPull = PETAL_PULL_ON && !b.anchor && !this._isFormBody(b);
      const pullRange = (this.pullRange > 0) ? this.pullRange : PETAL_PULL_BASE_RANGE;
      let gx = tx, gy = ty, K = PETAL_SPRING_K, D = PETAL_SPRING_D;
      let hasPull = false, pux = 0, puy = 0, prd = 0, ptar = 0;
      let mob = (canPull && b.pullMob && !b.pullMob.dead) ? b.pullMob : null;
      if (!canPull && b.pullMob) b.pullMob = null;
      const orbitGap = dist(tx, ty, b.x, b.y);
      if (mob) {
        b.pullT = (b.pullT || 0) + dtc;
        const mobFar = Math.hypot(mob.x - this.x, mob.y - this.y) > pullR + (mob.r || 0);
        if (mobFar) {
          mob = null;
          b.pullT = 0;
          b.pullCd = PETAL_PULL_CD;
        }
      }
      if (canPull && !mob && !(b.pullCd > 0) && nearMobs && nearMobs.length) {
        const pr = b.cr || PETAL_R;
        let best = null, bestEdge = pullRange;
        for (const m of nearMobs) {
          if (!m || m.dead) continue;
          if (factionOf(m) === FACTION.PLAYER) continue;   // 自己的召唤物：不吸
          const q = mobShapeNearest(m, b.x, b.y);
          if (!q) continue;
          const edge = q.dist - pr;
          if (edge <= bestEdge) { bestEdge = edge; best = m; }
        }
        if (best) { mob = best; b.pullD0 = orbitGap; b.pullT = 0; b.pullHold = 0; }
      }
      if (mob) {
        b.pullHold = (b.pullHold || 0) + dtc;
        if (b.pullHold >= PETAL_PULL_HOLD_TICKS * TICK_DT) {
          b.pullCd = PETAL_PULL_CD;
          b.pullHold = 0; b.pullT = 0;
          mob = null;
        }
      } else b.pullHold = 0;
      b.pullMob = mob;
      if (mob) {
        const ox = b.x - orbitC.x, oy = b.y - orbitC.y;
        const rd = Math.hypot(ox, oy) || 1;
        const ux = ox / rd, uy = oy / rd;
        const mdx = mob.x - orbitC.x, mdy = mob.y - orbitC.y;
        const md = Math.hypot(mdx, mdy) || 1;
        const mR2 = (mob.rMean > 0 ? mob.rMean : (mob.r || 0));
        const inset = Math.min(PETAL_R * PETAL_EMBED_K, mR2 * 0.5);
        const near = md - mR2 + inset;
        const cosA = clamp(((mob.x - orbitC.x) * ux + (mob.y - orbitC.y) * uy) / md, 0, 1);
        const w = cosA * cosA;
        hasPull = true; pux = ux; puy = uy; prd = rd;
        ptar = reach + (near - reach) * w;
      }

      // 欠阻尼弹簧：速度带惯性，离目标越远加速越大；
      // 模式切换 / 数量重排 / 急转向都表现为"甩一下再归位"的自然追赶
      if (b.vx == null) { b.vx = 0; b.vy = 0; }
      // ---- 公转解耦（重要）----
      // 轨道点是匀速公转的。若让弹簧直接追这个高速旋转的目标，显式积分误差会随角速度累积，
      // 稳态半径随转速漂移（表现为转速越高、reach 伸距越短）。
      // 解法：先把花瓣随轨道整体搬运同一角度（解析公转，零积分误差），弹簧只修残差；
      // 于是轨道半径严格等于 reach、与转速无关；
      // 玩家位移造成的拖尾感（故意保留的缓冲）仍然来自残差弹簧，手感不变。
      // 【公转永远不冻结】：吸附只有径向分量，切向（圆周运动）一点都不受它影响。
      const dang = orbitRate * rockK * dtc;
      if (dang) {
        const cw = Math.cos(dang), sw = Math.sin(dang);
        const dxp = b.x - orbitC.x, dyp = b.y - orbitC.y;
        b.x = orbitC.x + dxp * cw - dyp * sw;
        b.y = orbitC.y + dxp * sw + dyp * cw;
        const v0x = b.vx, v0y = b.vy;
        b.vx = v0x * cw - v0y * sw;
        b.vy = v0x * sw + v0y * cw;
      }
      if (hasPull) {
        // 【吸附期只改径向速度】切向速度原样保留；径向用弹簧 + 临界阻尼滑进去就停住。
        const vr = b.vx * pux + b.vy * puy;
        let vtx = b.vx - vr * pux, vty = b.vy - vr * puy;
        const kt = 1 - PETAL_SPRING_D * dtc;
        vtx *= kt; vty *= kt;
        const nr = vr + (K * (ptar - prd) - PETAL_PULL_DAMP * vr) * dtc;
        b.vx = vtx + nr * pux;
        b.vy = vty + nr * puy;
      } else {
        // 相对阻尼（只吃"相对目标的晃动"，不影响跟手/拖尾）：见 sim/constants.js 的说明。
        const DREL = (typeof PETAL_SPRING_D_REL === 'number') ? PETAL_SPRING_D_REL : 0;
        // 【除以质量 = 惯性】（用户口径：弹性和惯性都乘 2，见 PETAL_SPRING_MASS）。
        const invM = PETAL_SPRING_MASS > 0 ? (1 / PETAL_SPRING_MASS) : 1;
        const wRate = orbitRate * rockK;
        const vtx = clamp((this.vx || 0) - wRate * (gy - orbitC.y), -600, 600);
        const vty = clamp((this.vy || 0) + wRate * (gx - orbitC.x), -600, 600);
        const dvx = DREL ? (b.vx - vtx) : 0;
        const dvy = DREL ? (b.vy - vty) : 0;
        b.vx += (K * (gx - b.x) - D * b.vx - DREL * dvx) * invM * dtc;
        b.vy += (K * (gy - b.y) - D * b.vy - DREL * dvy) * invM * dtc;
      }
      const sp = Math.hypot(b.vx, b.vy);
      if (sp > PETAL_MAX_SPEED) { const s = PETAL_MAX_SPEED / sp; b.vx *= s; b.vy *= s; }
      // 自由运动（花瓣是【实体】，与生物的分离见 _separatePetalFromMobs）
      this._resolvePetal(b, b.vx * dtc, b.vy * dtc);
      // 与生物做实体分离：花瓣不许和生物重合（碰撞的"花瓣一侧"）
      this._separatePetalFromMobs(b, nearMobs);
    }

    // 绘制直接读 this.petals（实体字段齐全），不再每帧复制一份 projection。
  }

  // 装备型花瓣（饰品）绘制：不进入轨道，固定贴在人物身上。
  // 版面（尺寸 / 头顶高度 / 下压量）统一在 sim/constants.js 的 ACC_* 里，默认实现与
  // 注册项共用同一套，避免"默认画一个尺寸、接管又画另一个尺寸"。
  //
  // cx/cy 可指定圆心：世界里传空（用 this.x/this.y），左上角头像传它自己的画布中心 ——
  // 于是头像能复用【同一份】饰品绘制，不会出现"世界里戴了、头像上没有"。
  _drawAccessories(ctx, R, cx0, cy0, opts) {
    const list = this.accessories;
    if (!list || !list.length) return;
    const hud = !!(opts && opts.hud);
    const cx = (cx0 == null) ? this.x : cx0;
    const cy = (cy0 == null) ? this.y : cy0;
    for (const a of list) {
      const t = a && a.card && a.card.type;
      // 本体皮肤（starowo）：它换的是 drawFace 里的本体，不是额头挂件。
      // 这里再画一次会变成"贴图 + 额头上又一张贴图"。
      if (t && t.bodySkin) continue;
      // 头顶大装饰（触角）不进左上角头像：46px 的框装不下，只会被裁掉半截。
      if (hud && t && t.hudHide) continue;
      // 引擎优先：注册项可以完全接管绘制（Third Eye 的可动眼珠就是自定义的）
      if (typeof PetalFX !== 'undefined' && PetalFX.drawAccessory
        && PetalFX.drawAccessory(ctx, a, this, R, { x: cx, y: cy })) continue;
      // 默认实现：素材原样画在【额头】—— 不随朝向绕圈，普通饰品不需要写绘制代码。
      // 素材用【矢量】版（SVG <img>），任意尺寸都清晰；位图只作未就绪时的兜底。
      const svg = a.card.type.svg;
      const img = CardRenderer.artImage(svg) || CardRenderer.artCanvas(svg, 256);
      if (!img) continue;
      const size = R * ACC_ART_SIZE_K;
      const ox = cx;
      const oy = cy - R * ACC_ART_LIFT_K + size * ACC_ART_DROP_K;
      drawPetalArt(ctx, img, size, ox, oy, 0, 1, 1);
      // 可动部件（如果这张花瓣声明了的话）由引擎统一补画，默认实现不必知道细节。
      // box = 画出的矩形 + 它覆盖的素材窗口（引擎据此把素材坐标换成像素）。
      const win = CardRenderer.entityWindow(svg);
      if (win && typeof PetalFX !== 'undefined' && PetalFX.artOverlay) {
        PetalFX.artOverlay(ctx, svg, this.facing, {
          x: ox - size / 2, y: oy - size / 2, w: size, h: size,
          ux: win[0], uy: win[1], uw: win[2], uh: win[3]
        });
      }
    }
  }

  // 场地型实体（网）绘制：地面层 —— 在【掉落物与生物之下】（由 game.render 调用），半透明。
  // 网只有一个来源：服务端下发的 netWebs（玩家网 + 蜘蛛网合并成一张表）。
  // 入场弹出与到期退场都在这张表里走 EntityFX，这里只负责画。
  drawWebs(ctx) {
    if (!this.netWebs || !this.netWebs.length) return;
    const img = (typeof PetalFX !== 'undefined' && PetalFX.netImage) ? PetalFX.netImage() : null;
    drawWebList(ctx, this.netWebs, img);
  }

  // 画一片花瓣实体：入场/退场/红闪统一由 EntityFX 施加，paint 里只画局部坐标 (0,0)。
  // exitMode = true 时使用离场那一刻定格的朝向（旧幽灵就是"相对主角的方向"）。
  _drawPetalEntity(ctx, b, exitMode) {
    if (!b) return;
    let svg = b.svg || (b.card && b.card.type ? b.card.type.svg : null) || null;
    // Coral 碎裂块：用不完整的碎裂素材（90_broken）
    if (b.coralStage > 0 && b.card && b.card.type && b.card.type.brokenSvg) svg = b.card.type.brokenSvg;
    // 绘制直径：与卡面同一套比例（素材窗口 / Basic 参考窗口）。
    // 窗口尺寸由素材实测得出（素材未就绪前拿不到），所以下面在【拿到画布之后】再取值。
    const entSize = () => ((b.artSize != null) ? b.artSize
      : ((typeof CardRenderer !== 'undefined' && CardRenderer.entityArtSize)
        ? CardRenderer.entityArtSize(svg, PETAL_ENT_SIZE) : PETAL_ENT_SIZE));
    if (b.anchor) {
      // 落位型实体（Wax）：直径 = 2×radius、不旋转、按自己的外形闪红
      EntityFX.draw(ctx, b, (c) => {
        const img = svg ? (CardRenderer.artImage(svg) || CardRenderer.artCanvas(svg, 256)) : null;
        if (img) drawPetalArt(c, img, entSize(), 0, 0, 0, 1, null);
        EntityFX.drawHurtPoly(c, b, 0, 0, b.shapePoly, (b.cr || PETAL_R));
      });
      return;
    }
    let rot;
    if (exitMode && b.exitRot != null) {
      rot = b.exitRot;
    } else if (b.fxActive) {
      // 特效驱动中（玫瑰飞向主角）：朝向沿用"由花心指向花瓣"的旧口径
      rot = Math.atan2(b.y - this.y, b.x - this.x) + Math.PI / 2;
    } else if (b.flightRot != null) {
      rot = b.flightRot + (b.flightSpin || 0);
    } else {
      rot = (b.stationary ? 0 : (b.drawRot != null ? b.drawRot : 0)) + (b.selfRot || 0);
    }
    const so = b.card && b.card.type ? b.card.type.spinOrigin : null;
    EntityFX.draw(ctx, b, (c) => {
      // 程序化绘制（月石）：注册项整片接管外形（描边绝对粗细 / 斑点随稀有度）。
      // 受伤红闪仍按碰撞圆（碰撞箱严格等于外形）走 EntityFX。
      if (typeof PetalFX !== 'undefined' && PetalFX.drawBody
        && PetalFX.drawBody(c, b, entSize(), rot)) {
        const hurtA0 = EntityFX.hurtAlpha(b);
        if (hurtA0 > 0) EntityFX.drawHurtShape(c, b, 0, 0, null, 0, b.cr || PETAL_R);
        return;
      }
      const cv = svg ? CardRenderer.artCanvas(svg, 128) : null;
      // 拿到画布 = 素材已就绪 => 实体窗口也已实测出来，尺寸可以取准。
      const size = entSize();
      const growK = (b.growK > 0) ? (1 + 1.2 * b.growK) : 1;   // 成长型（Tomato）实体放大
      const artSize = size * (b.formK != null ? b.formK : 1) * growK;
      const ox = so ? so.x : 0, oy = so ? so.y : 0;
      if (cv) drawPetalArt(c, cv, artSize, 0, 0, rot, 1, null, ox, oy);
      // 花瓣受伤红闪 = 【贴图自己的形状】（用户口径：跟随形状，不是一个圆）：
      // 用同一张素材染红后的剪影、同一个变换（含 spinOrigin 轴心偏移）叠上去，
      // 所以任何形状（导弹的长条、翅膀的弯月、多体子瓣）都严丝合缝。
      // 素材还没就绪时退回碰撞半径圆（PETAL_R），保证任何时候都有受击反馈。
      const hurtA = EntityFX.hurtAlpha(b);
      if (!(hurtA > 0)) return;
      const red = svg ? CardRenderer.redArtCanvas(svg) : null;
      if (red) {
        // drawArt 会【赋值】globalAlpha，这里把实体自身的入场/退场透明度乘进去
        drawPetalArt(c, red, artSize, 0, 0, rot, 1, c.globalAlpha * hurtA, ox, oy);
      } else {
        EntityFX.drawHurtShape(c, b, 0, 0, b.shapePoly || null, b.cr || 0, b.cr || PETAL_R);
      }
    });
  }

  // 图层高于生物的花瓣（Glass）：Player.draw 里跳过它们，由 game.render 在生物与
  // 主角都画完之后调用这里补一遍 —— 于是它们永远压在所有生物之上（与生物一样高）。
  // 遁地阴影：与主人物【完全相同大小】的灰色半透明纯色圆（无渐变、无描边），
  // 画在【所有实体之下】（见 game.render）。
  // 遁地期间本体完全不画（Player.draw 直接 return），所以画面里只剩这一个圆。
  drawBurrowShadow(ctx) {
    if (!(this.burrowT > 0) || this.dead) return;
    const R = this.r * 1.2 * EntityFX.pop(this.age);   // 与脸部半径同一口径（R = r × 1.2）
    if (!(R > 0)) return;
    ctx.save();
    ctx.globalAlpha = 0.45;
    ctx.fillStyle = '#3a3f43';
    ctx.beginPath();
    ctx.arc(this.x, this.y, R, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  drawOverMobs(ctx) {
    if (this.dead || this.burrowT > 0) return;
    for (const b of this.petals) {
      if (b.dead || b.fxActive) continue;
      const t = b.card && b.card.type;
      if (t && t.overMobs) this._drawPetalEntity(ctx, b, false);
    }
  }

  draw(ctx) {
    // 遁地：本体完全不可见（只剩 game.render 在最底层画的那片阴影）
    if (this.burrowT > 0) return;
    // 死亡：先播完花瓣退场（渐隐），再画死亡本体（随机角度 + 叉叉眼 + 哭脸）
    if (this.dead) {
      for (const b of this.petalExit) this._drawPetalEntity(ctx, b, true);
      this._drawDeadBody(ctx);
      return;
    }
    // 花瓣实体：入场/退场统一由 EntityFX 施加（特效驱动的延后到主角之后再画）
    for (const b of this.petals) {
      if (b.fxActive || b.dead) continue;
      // 图层在生物之上的花瓣（Glass）留给 drawOverMobs，不在这一层画
      if (b.card && b.card.type && b.card.type.overMobs) continue;
      this._drawPetalEntity(ctx, b, false);
    }
    // 被卸下/移除/碎裂的花瓣：留原地播放通用退场（放大 + 渐隐），播完由 petalExit 回收。
    for (const b of this.petalExit) this._drawPetalEntity(ctx, b, true);

    // 主角：黄色笑脸（整体固定正放，不随朝向旋转；只有眼睛里的白色随移动方向偏移）。
    // 半径乘 EntityFX.pop：出生/重生时 Q 弹弹出（过冲回落），五官全按 R 缩放同步跟随。
    const R = this.r * 1.2 * EntityFX.pop(this.age);   // 脸部半径
    // 【与左上角状态框头像共用同一份绘制代码】：drawFace 只看 this 的实时状态
    //（mode/modeT/poisonFx/facing/dead），所以头像永远是"这张脸的放大版"，不会走样。
    if (this.portalSpin) {
      // 被传送门卷住：整张脸绕本体中心打转（"凹槽里滚进去的球"）。
      // 摄像头与花瓣都不跟着转 —— 只转这一个本体，观感才是"人在转"而不是"世界在转"。
      ctx.save();
      ctx.translate(this.x, this.y);
      ctx.rotate(this.portalSpin);
      // Q 弹：越靠近门心挤压越明显，沿旋转方向的正弦往复（体积感不变，只是软）
      const sq = 1 + 0.09 * (this.portalPull || 0) * Math.sin(this.portalSpin * 2);
      ctx.scale(1 / sq, sq);
      ctx.translate(-this.x, -this.y);
      this.drawFace(ctx, this.x, this.y, R);
      ctx.restore();
    } else {
      this.drawFace(ctx, this.x, this.y, R);
    }

    // 装备型饰品（Third Eye / Antennae / Starowo 等）：贴在【朝向那侧的额头】上，随朝向绕本体移动并自转。
    // 被传送门卷住时与本体【同一个旋转/挤压变换】（之前只转了 drawFace，饰品留在原地不跟着转）。
    if (this.portalSpin) {
      ctx.save();
      ctx.translate(this.x, this.y);
      ctx.rotate(this.portalSpin);
      const sq = 1 + 0.09 * (this.portalPull || 0) * Math.sin(this.portalSpin * 2);
      ctx.scale(1 / sq, sq);
      ctx.translate(-this.x, -this.y);
      this._drawAccessories(ctx, R);
      ctx.restore();
    } else {
      this._drawAccessories(ctx, R);
    }

    // 受伤红色滤镜：时长与曲线来自实体引擎，只有"花朵本体比花瓣淡一点"这一处自带强度。
    // 花朵本体的碰撞箱就是一个圆（R），所以红闪也是这个圆
    EntityFX.drawHurtShape(ctx, this, this.x, this.y, null, 0, R, PLAYER_HURT_A);
    // 无敌光晕：淡白色、平滑闪烁（每秒 INVULN_PULSE_HZ 下），进入与退出都有淡入淡出包络。
    // 与受伤红闪/白闪互不干扰：三者 alpha 叠加，视觉上仍是"很淡地一闪一闪"。
    if (this.invulnA > 0.002) {
      const pulse = 0.5 + 0.5 * Math.sin(this.clock * Math.PI * 2 * INVULN_PULSE_HZ);   // 平滑 0..1
      const env = Math.min(1, this.invuln / 0.25, Math.max(0, (this.invulnTotal - this.invuln) / 0.25));
      ctx.save();
      ctx.globalAlpha = pulse * env * this.invulnA * INVULN_PULSE_MAX;
      ctx.fillStyle = '#fff';
      ctx.beginPath(); ctx.arc(this.x, this.y, R, 0, TAU); ctx.fill();
      ctx.restore();
    }
    // 特效驱动中的花瓣：画在主角本体之上（图层比人物高）
    for (const b of this.petals) {
      if (!b.fxActive || b.dead) continue;
      this._drawPetalEntity(ctx, b, false);
    }
    // 花朵血条：仅在非满血时显示（0.3s 渐显 / 0.3s 渐隐）。
    // 粗细/长度与昆虫完全同一份数据（HPBAR_W/HPBAR_H）；不显示名称与稀有度。
    // 【只对自己生效】：别人头顶走恒显示名牌（drawRemotePlate），不在这里画。
    if (!this.isRemote && this.hpBarA > 0.001) {
      const bw = HPBAR_W;
      const bh = HPBAR_H;
      const bx = this.x - bw / 2, barY = this.y + R + 7;
      const rad = Math.min(bh / 2, 6);
      ctx.save();
      ctx.globalAlpha = this.hpBarA;
      // 黑框 + 灰残影 + 主条：与生物/Boss/状态框共用同一份绘制（render/hp-bar.js）
      const gold = this.invulnA || 0;
      const dRatio = clamp((this.dispHp == null ? this.hp : this.dispHp) / this.maxHp, 0, 1);
      const gRatio = clamp((this.ghostHp == null ? this.hp : this.ghostHp) / this.maxHp, 0, 1);
      drawHpBar(ctx, {
        x: bx, y: barY, w: bw, h: bh, radius: rad,
        ratio: dRatio, ghost: gRatio, invulnA: gold
      });
      // 护盾白条（与左上角 HUD 同一风格：白色、更窄、覆盖在血条之上）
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

  // ---------------- 别人头顶名牌（自己视角） ----------------
  // 与生物 classic 名牌【同款恒显示】：名称(上) + 血条(中) + 等级(下)。
  // 尺寸 / 字号 / 描边全部沿用 Mob.draw 的同一套公式（HPBAR_W/HPBAR_H + fs），
  // 只有两处不同：① 名称是玩家名 ② 血条下方那行不再是稀有度，而是 "Lv. n"，
  // 颜色取对方【当前装备的最高稀有度】并快速平滑过渡（见 _tickPlateColor）。
  // 自己头顶不画这个：本地玩家仍走 draw() 里的惰性血条（hpBarA 渐显/渐隐）。
  drawRemotePlate(ctx) {
    const show = (typeof Settings === 'undefined') || Settings.get('showMobHpBar') !== false;
    if (!show || this.dead || this.burrowT > 0) return;   // 遁地 = 隐身，名牌一起收
    const fs = 12.6 * 0.6 * 1.2;                          // 与 Mob.draw 完全同一字号
    const bh = HPBAR_H;
    const bodyBottom = this.y + this.r * 1.2;             // 脸的实际底边（draw 里 R = r × 1.2）
    const nameY = bodyBottom + fs * 1.05;
    const barY = nameY + fs * 0.34;
    const lvY = barY + bh + fs * 1.0;
    // 官方文案：UI/Flower/Level = "Lvl {0}" / "{0}级"（与左上角状态框的 UI/LevelBar/Level 同文）
    const lvTxt = (typeof I18N !== 'undefined')
      ? I18N.tf('UI/Flower/Level', { 0: this.level || 1 })
      : ('Lv' + (this.level || 1));

    ctx.save();
    ctx.font = `800 ${fs.toFixed(1)}px ${CardRenderer.FONT}`;
    // 血条宽度按两端文字自动放宽（规则见 render/hp-bar.js 的 plateBarWidth）：
    // 上边一行只有玩家名、下边一行只有等级 —— 两行分开判定，上下之间没有间距要求。
    // 名字与等级都不常变，按字符串签名缓存，避免每帧 measureText。
    const sig = (this.name || '') + '|' + lvTxt;
    if (this._plateSig !== sig) {
      this._plateSig = sig;
      this._plateW = plateBarWidth(ctx, {
        base: HPBAR_W,
        rows: [
          { left: this.name || '', right: '' },
          { left: '', right: lvTxt }
        ],
        stroke: fs * 0.16
      });
    }
    const bw = this._plateW || HPBAR_W;
    const bx = this.x - bw / 2, br = this.x + bw / 2;
    ctx.textBaseline = 'alphabetic';
    ctx.lineJoin = 'round'; ctx.miterLimit = 2;
    ctx.lineWidth = fs * 0.16;
    ctx.strokeStyle = '#000';

    // 名称（白色，左对齐到血条左端）
    if (this.name) {
      ctx.textAlign = 'left';
      ctx.strokeText(this.name, bx, nameY);
      ctx.fillStyle = '#fff';
      ctx.fillText(this.name, bx, nameY);
    }

    // 血条：与生物/状态框共用 render/hp-bar.js；灰残影由 _tickHpBar 平滑推进
    const dRatio = clamp((this.dispHp == null ? this.hp : this.dispHp) / this.maxHp, 0, 1);
    const gRatio = clamp((this.ghostHp == null ? this.hp : this.ghostHp) / this.maxHp, 0, 1);
    drawHpBar(ctx, {
      x: bx, y: barY, w: bw, h: bh, radius: Math.min(bh / 2, 6),
      ratio: dRatio, ghost: gRatio, invulnA: this.invulnA || 0,
      back: 'rgba(0,0,0,0.55)'
    });

    // 等级（右对齐到血条右端），颜色 = 对方装备的最高稀有度色
    ctx.textAlign = 'right';
    ctx.lineWidth = fs * 0.16;
    ctx.strokeText(lvTxt, br, lvY);
    ctx.fillStyle = this._plateHex || '#7EEF6D';
    ctx.fillText(lvTxt, br, lvY);
    ctx.restore();
  }

  // 名牌文字颜色的目标值 = 当前装备里最高的那档稀有度的本色（纯色表 RARITIES）。
  // 每帧重算：对方换装 -> 快照换 slots -> 目标色立刻变，不需要额外的通知通道。
  _plateTargetHex() {
    const order = (typeof RARITY_ORDER !== 'undefined') ? RARITY_ORDER : null;
    let best = -1;
    for (const c of this.slots || []) {
      if (!c || !c.rarity || !order) continue;
      const i = order.indexOf(c.rarity);
      if (i > best) best = i;
    }
    const key = (order && best >= 0) ? order[best] : 'common';
    return (typeof RARITIES !== 'undefined' && RARITIES[key]) ? RARITIES[key].color : '#7EEF6D';
  }

  // 颜色过渡：显示色按指数阻尼快速追上目标色（rate 16 ≈ 0.15s 到位）。
  // 与中毒脸色同一个做法（lerpHex 逐通道插值），不引入第二种颜色工具。
  _tickPlateColor(dt) {
    const target = this._plateTargetHex();
    if (!this._plateHex) { this._plateHex = target; return; }
    if (this._plateHex === target) return;
    const k = 1 - Math.exp(-16 * Math.max(0, dt || 0.016));
    if (!(k > 0)) return;
    const next = lerpHex(this._plateHex, target, k);
    // 逐通道取整会让最后几级永远追不上：这一帧完全没有位移就说明已经收敛，直接吸附。
    this._plateHex = (next === this._plateHex) ? target : next;
  }

  // 饰品素材是否全部就绪（左上角头像用）。
  // 头像只在签名变化时重画一次；素材没就绪就画不出来，而签名已经缓存 = 永远不会补画。
  // 所以头像那边要靠这个判断"要不要把签名留空、下一帧再试"。
  _accessoryArtReady() {
    const list = this.accessories;
    if (!list || !list.length) return true;
    if (typeof CardRenderer === 'undefined' || !CardRenderer.artImage) return true;
    for (const a of list) {
      const t = a && a.card && a.card.type;
      if (!t || t.bodySkin || t.hudHide) continue;    // 这两类头像不画，不用等
      const img = CardRenderer.artImage(t.svg);
      if (!(img && img.complete && img.naturalWidth > 0)) return false;
    }
    return true;
  }

  // 本体皮肤饰品（starowo）：返回那张贴图的 Image，没装备/未就绪时 null。
  // 只认 type.bodySkin —— 普通饰品（Third Eye / Antennae）贴在额头，不换本体。
  _bodySkinImage() {
    const list = this.accessories;
    if (!list || !list.length) return null;
    if (typeof CardRenderer === 'undefined' || !CardRenderer.artImage) return null;
    for (const a of list) {
      const t = a && a.card && a.card.type;
      if (!t || !t.bodySkin) continue;
      const img = CardRenderer.artImage(t.svg);
      if (img && img.complete && img.naturalWidth > 0) return img;
    }
    return null;
  }

  // 把贴图铺进本体圆：贴图的【最大内接圆】映射到本体圆（半径 R），其余部分被圆裁掉。
  // 128×128 的方图 => 内接圆直径 = 边长，所以整张图正好撑满本体。
  _drawBodySkin(ctx, cx, cy, R, img) {
    const iw = img.naturalWidth || img.width || 1;
    const ih = img.naturalHeight || img.height || 1;
    const k = R / (Math.min(iw, ih) / 2);
    const dw = iw * k, dh = ih * k;
    ctx.save();
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU); ctx.clip();
    ctx.drawImage(img, cx - dw / 2, cy - dh / 2, dw, dh);
    ctx.restore();
    // 描边：与普通脸同一粗细，只换颜色（粉色）
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU);
    ctx.lineWidth = R * 0.085;
    ctx.strokeStyle = BODY_SKIN_RING;
    ctx.stroke();
  }

  // 死亡本体：随机旋转一个角度后保持不动；叉叉眼 + 哭脸嘴（配色与存活时一致）
  // 主角笑脸 —— 世界里画在 (this.x, this.y)，左上角状态框的头像画在画布中心。
  // 【唯一一份绘制代码】：五官、中毒变色、reach/detect 眼型、哭/笑脸、死亡叉眼
  // 全部跟随 this 的实时状态，所以头像永远等于"这张脸放大 0.6 倍"。
  // opts.dead 可强制画死亡脸（头像在死亡界面也保持同步）。
  drawFace(ctx, cx, cy, R, opts) {
    opts = opts || {};
    const pf = clamp(this.poisonFx || 0, 0, 1);
    let FACE_FILL = lerpHex('#fae26a', '#d9bce8', pf);
    let FACE_LINE = lerpHex('#dfbc4e', '#a882c6', pf);
    // Relic（非轨道饰品）：主人物颜色微微变得更橙棕色（纯色混色）
    if ((this.relicPerc || 0) > 0) {
      const rk = Math.min(1, (this.relicPerc || 0) * 0.35);
      FACE_FILL = lerpHex(FACE_FILL, '#c8813c', rk);
      FACE_LINE = lerpHex(FACE_LINE, '#8f5a24', rk);
    }
    ctx.save();
    // 本体皮肤（starowo）：内部换成贴图、描边转粉，五官不再画（贴图自己有脸）。
    // 【死亡时不用皮肤】：叉叉眼是"死了"的唯一视觉信号，不能被贴图盖掉。
    if (!(opts.dead || this.dead)) {
      const skin = this._bodySkinImage();
      if (skin) {
        this._drawBodySkin(ctx, cx, cy, R, skin);
        ctx.restore();
        return;
      }
    }
    // 脸
    ctx.fillStyle = FACE_FILL;
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU); ctx.fill();
    ctx.lineWidth = R * 0.085;
    ctx.strokeStyle = FACE_LINE;
    ctx.stroke();
    // 死亡：叉叉眼 + 哭脸（与 _drawDeadBody 同一套几何，这里不旋转）
    if (opts.dead || this.dead) {
      ctx.strokeStyle = '#25252a';
      ctx.lineWidth = R * 0.07;
      ctx.lineCap = 'round';
      for (const s of [-1, 1]) {
        const ex = cx + s * R * 0.275, ey = cy - R * 0.20, e = R * 0.15;
        ctx.beginPath();
        ctx.moveTo(ex - e, ey - e); ctx.lineTo(ex + e, ey + e);
        ctx.moveTo(ex - e, ey + e); ctx.lineTo(ex + e, ey - e);
        ctx.stroke();
      }
      const mHwD = R * 0.2408, mYD = cy + R * 0.4032;
      ctx.beginPath();
      ctx.moveTo(cx - mHwD, mYD);
      ctx.quadraticCurveTo(cx, mYD - 2 * R * 0.1133, cx + mHwD, mYD);
      ctx.stroke();
      ctx.restore();
      return;
    }
    // 眼睛：黑色竖椭圆；reach/detect 时用「斜切顶边」重塑眼睛轮廓（不是叠加小三角）
    const look = this.facing;
    const erx = R * 0.138, ery = R * 0.2592;
    const eyeK = 0.45 * this.modeT;
    const base = (this.mode === 'detect' ? 1 : -1) * eyeK;
    for (const s of [-1, 1]) {
      const ex = cx + s * R * 0.275, ey = cy - R * 0.20;
      ctx.save();
      ctx.beginPath(); ctx.ellipse(ex, ey, erx, ery, 0, 0, TAU);
      ctx.clip();
      ctx.fillStyle = '#25252a';
      ctx.fillRect(ex - erx, ey - ery, erx * 2, ery * 2);
      const wk = 0.46;
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.ellipse(
        ex + Math.cos(look) * erx * 0.5,
        ey + Math.sin(look) * ery * 0.42,
        erx * wk, ery * wk, 0, 0, TAU
      );
      ctx.fill();
      if (this.modeT > 0.001) {
        const k = base * s;
        const top = ey - ery, big = R * 2;
        ctx.fillStyle = FACE_FILL;
        ctx.beginPath();
        ctx.moveTo(ex - big, top - k * big - big);
        ctx.lineTo(ex + big, top + k * big - big);
        ctx.lineTo(ex + big, top + k * big);
        ctx.lineTo(ex - big, top - k * big);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }
    // 嘴：微笑 -> 直线 -> 哭脸（两端点固定，只翻转鼓起方向）
    ctx.strokeStyle = '#25252a';
    ctx.lineWidth = R * 0.07;
    ctx.lineCap = 'round';
    const mHw = R * 0.2408, mY = cy + R * 0.4032;
    const mood = Math.min(1, Math.max(this.modeT, pf));
    const bulge = R * 0.1133 * (1 - 2 * mood);
    ctx.beginPath();
    ctx.moveTo(cx - mHw, mY);
    ctx.quadraticCurveTo(cx, mY + 2 * bulge, cx + mHw, mY);
    ctx.stroke();
    ctx.restore();
  }

  _drawDeadBody(ctx) {
    const R = this.r * 1.2;
    ctx.save();
    ctx.translate(this.x, this.y);
    // 死亡瞬间转身：0.35s easeOutCubic 从当前姿态平滑旋到随机角 deathRot（每死一次随机）
    const rk = Math.min(1, this.corpseT / 0.35);
    ctx.rotate(this.deathRot * (1 - Math.pow(1 - rk, 3)));
    ctx.fillStyle = '#fae26a';
    ctx.beginPath(); ctx.arc(0, 0, R, 0, TAU); ctx.fill();
    ctx.lineWidth = R * 0.085;
    ctx.strokeStyle = '#dfbc4e';
    ctx.stroke();
    ctx.strokeStyle = '#25252a';
    ctx.lineWidth = R * 0.07;
    ctx.lineCap = 'round';
    for (const s of [-1, 1]) {
      const ex = s * R * 0.275, ey = -R * 0.20, e = R * 0.15;
      ctx.beginPath();
      ctx.moveTo(ex - e, ey - e); ctx.lineTo(ex + e, ey + e);
      ctx.moveTo(ex - e, ey + e); ctx.lineTo(ex + e, ey - e);
      ctx.stroke();
    }
    const mHw = R * 0.2408, mY = R * 0.4032;
    ctx.beginPath();
    ctx.moveTo(-mHw, mY);
    ctx.quadraticCurveTo(0, mY - 2 * R * 0.1133, mHw, mY);
    ctx.stroke();
    ctx.restore();
  }
}

// 生物视觉直径 = 主角视觉直径 × 各稀有度倍率。
// 主角绘制半径 = r×1.2 = 13.2×1.2 = 15.84 → 视觉直径 31.68。
// common→mythic 按 5 级等比变化：step = (mythic 倍率 / common 倍率)^(1/5) ≈ 1.4118，
// ultra / super / eternal 顺势等比。
