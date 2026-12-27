// data.js — 游戏数据：稀有度、花瓣、生物、掉落
// 单一数据源 = assets/data/registry.js（由 scripts/build_manifest.py 从 wikimod.html / wikipetal.html 生成）。
// 原则（按用户要求）：
//   1) 完全忽略“二创”内容（registry 注明 花瓣 1..94 为真实，95..116 为二创；生物 1..83 为真实）。
//   2) 不臆造名称：名称缺失的项不进入游戏，并汇总到 NEEDS_MANUAL 交用户手填。
'use strict';

// ---------------- 数据来源：assets/data/*.json（素材库） ----------------
// 本文件只保留「派生 / 构建 / 查询函数」；所有数值与行为表都在 assets/data/ 下：
//   rarities.json  levels.json  petals.json  mobs.json  talents.json
//   behaviors-mobs.json / behaviors-petals.json（维基行为描述 + local 本地实现关联）
// 浏览器：js/data-load.js 在 data.js 之前同步 XHR 读入 window.GAME_DATA；
// 服务端：server.js 的 loadWorld() 直接读盘注入 sandbox.window.GAME_DATA（同一结构）。
const _GD = (typeof window !== 'undefined' && window.GAME_DATA) || {};
const _GR = _GD.rarities || {};
const _GP = _GD.petals || {};
const _GM = _GD.mobs || {};
const _GL = _GD.levels || {};
if (!_GR.order || !_GP.traits || !_GM.traits) {
  throw new Error('[data] assets/data/*.json 未加载（需要 js/data-load.js 在 data.js 之前，或服务端注入 window.GAME_DATA）');
}

// 稀有度（用户指定的精确配色，从低到高）：纯色底板，无渐变
const RARITIES = (() => {
  const out = {};
  for (const k of _GR.order) {
    const m = (_GR.meta && _GR.meta[k]) || {};
    out[k] = { name: I18N.t('Rarities/' + k + '/Name'), color: m.color, weight: m.weight };
  }
  return out;
})();
const RARITY_ORDER = _GR.order.slice();

// ---------------- 经验 / 等级 ----------------
// 官方等级表（1~300 级）：LEVEL_XP[i] = 从 (i+1) 级升到 (i+2) 级所需的 XP。
// 累计值 = 前面所有项之和（官方表里的 Cumulative XP Required 列）。
// 数据量太大，用紧凑字符串存，启动时 split 一次；游戏运行时只读数组。
const LEVEL_XP = (_GL.xp || []).slice();

const XP_MAX_LEVEL = LEVEL_XP.length;      // 300

// 升到下一级所需 XP（1 级 -> 2 级 = LEVEL_XP[0] = 15）。满级返回 Infinity。
function xpForLevel(level) {
  const i = Math.max(1, level | 0) - 1;
  return (i < LEVEL_XP.length) ? LEVEL_XP[i] : Infinity;
}


// 合成成功率表（按【目标稀有度】）——服务端权威计算与客户端显示共用同一份，
// 不允许在 UI 里另存一份。目标一律由服务端从材料稀有度推导，不采信客户端上报。
const CRAFT_CHANCE = _GR.craftChance;
function craftTargetOf(rarity) {
  const i = RARITY_ORDER.indexOf(rarity);
  return (i >= 0 && i + 1 < RARITY_ORDER.length) ? RARITY_ORDER[i + 1] : null;
}

// 生物护甲（armor）默认表：registry 暂无 armor 字段，按稀有度给默认值；
// rarityStats.armor / type.armor 存在时优先生效（瓢虫等被动生物也走这条链路）。
const MOB_ARMOR = _GR.mobArmor;

// 治疗（Heal）专用色：卡牌悬浮框的 Heal 属性行、玫瑰回血飘字共用同一份，
// 绝不与伤害红(#ff4040) / 生命绿(#7fe08a) 混用。
const HEAL_TEXT_COLOR = _GR.colors.healText;
// 伤害飘字色（花朵/花瓣对生物造成的伤害），与 Heal 区分开。
const DAMAGE_TEXT_COLOR = _GR.colors.damageText;
// 中毒（Poison）专用色：生物悬浮框的 Poison 属性行用。
// 官方只给了 {#Colors/poison} 引用（颜色表在游戏本体里，不在语言包里），
// 这里定一支自己的：紫罗兰 —— 与生命绿(#7fe08a)/伤害红(#ff6b6b)/护甲灰蓝都区分得开。
const MOB_POISON_COLOR = _GR.colors.poison;

// ---------------- 可用花瓣白名单 ----------------
// 只有列在这里的花瓣会真正进入游戏（按 slug，slug = 英文名小写、空格转下划线）。
// 其余已识别的花瓣视为「冗余素材」——文件保留但不加载，日后直接往此表加 slug 即可启用。
//   basic  = id 1（Basic / 基本）
//   light  = id 2（Light / 轻：外观同 Basic 但更小，按稀有度由 1 个圆组成 1~5 个）
//   rose   = id 5（Rose / 玫瑰，治疗属性非常惊人，不过在战斗时就没那么好用了）
const ENABLED_PETAL_SLUGS = new Set(_GP.enabled);
// 不受 reach 模式影响的花瓣（按住空格时轨道半径不放大，保持基础距离）：
//   rose = 治疗型，延长轨道只会让回血更难命中主角，不计算延长效果。
// reach 对它【完全无效】：轨道半径不随空格放大，永远保持在正常轨道半径上。
const REACH_IMMUNE_SLUGS = new Set(_GP.reachImmune);
const DISABLED_PETALS = [];   // 未启用的冗余素材清单（含 id/名称，便于日后检索）

// 二创边界（依据 registry 顶部 note）。如需启用某 ID，请手填 registry 后修改此处。
const FANMADE_PETAL_FROM = _GP.fanmadeFrom;   // 花瓣 1..94 真实；95..116 二创
const FANMADE_MOB_FROM = _GM.fanmadeFrom;   // 生物 1..83 真实

// 生物随“等级/稀有度”放大的尺寸系数：common≈当前大小，之后逐级 1.5 / 1.75 / 1.8225 … 收敛增长
const MOB_LEVEL_SCALE = _GR.mobLevelScale;
function mobScale(level) {
  if (level <= 4) return MOB_LEVEL_SCALE[level] || 1.0;
  return 1.8225 * Math.pow(1.05, level - 4);   // 之后温和收敛
}

// 需要用户手动识别/填写的项汇总（不臆造）
const NEEDS_MANUAL = [];
function flagManual(kind, id, name, reason) {
  NEEDS_MANUAL.push({ kind, id, name: name || ('#' + id), reason });
}

// ---------------- 花瓣 ----------------
// 手工校正的花瓣稀有度数值（键 = slug）。registry 里这两张卡只有 common 一行，
// 这里按官方 wiki 补齐整表（dmg/hp 直接写实数值，不用倍率推算）。
const PETAL_RARITY_OVERRIDES = _GP.rarityOverrides;

// 一卡多体的【数量】表：某稀有度这张卡实际由几个独立实体组成（表外稀有度 = 1）
//   light  : common 1 / unusual·rare 2 / epic·legendary 3 / mythic·ultra 5 / super·eternal 6
//            （按约定【不存在 4 个】这种排布；顶层 6 个对应 Duplicator 天赋效果）
//   pollen : common 1 / unusual 2 / rare 2 / epic 及以上 3（等同"一次放出 N 个 pollen 实体"）
//   stinger: Mythic 3 个 / Ultra 及以上 5 个
const PETAL_SUB_COUNT = _GP.subCount;

const PETAL_FORMATION_ORBIT_SPOTS = _GP.formation.orbitSpots;
const PETAL_FORMATION_ORBIT_OFFSET = _GP.formation.orbitOffset;
const PETAL_FORMATION_ARC_BASE = new Set(_GP.formation.arcBase);
const PETAL_FORMATION_AUTO_ROTATE = new Set(_GP.formation.autoRotate);

// ================= 一卡多体的两种排布模型（重要） =================
// A.【独立多体】Light / Pollen
//    每个实体各占【一个轨道位】，各自独立地绕着主角飞舞、各自被吸附。
//    卡面用通用 LIGHT_LAYOUTS（按数量查表）画出紧凑排布，实体端不套用该布局。
// B.【阵型多体】Stinger / Peas / Orange —— 同类花瓣按这里登记
//    所有子实体按固定布局围绕阵型中心锁定；可按需额外预留轨道角位以避免与其它花瓣重叠。
//    整体运动；外观与卡面一致。但每个子实体仍是独立个体：各自结算碰撞、各自有血量。
//    —— 即"被神秘力量锁定排列在一起"。
//
// 以后要新增这类花瓣，只需两步：
//   1) 在 PETAL_FORMATION_SLUGS 里加上它的 slug
//   2) 在 cards.js 的 FORMATION_LAYOUTS 里登记它的布局：
//      { <实体数>: [ {x, y, k, rot}, ... ] }  // x/y 单位 = 单体直径 D，k = 相对单体缩放，
//                                             // rot = 相对"单体朝向"的额外旋转（弧度）
// 【Ant Egg 不在这里】：它是【light 型】—— 4 个蛋各占一个轨道位、各自公转，
// 不保持紧凑阵型（做成 Peas 那种菱形阵型是错的）。
// 【阵型中心必须落在与其它花瓣【同一个轨道半径】上】（见 Player._syncPetals 的阵型分支）——
// 阵型只是"把子实体锁成一坨"，位置不在花心附近。
const PETAL_FORMATION_SLUGS = new Set(_GP.formation.slugs);

// ---------------- 一卡多体的【数值显示口径】----------------
// 有些花瓣的官方模板是【合并显示】的：卡面/悬浮框上写的是"这一整张卡合计"的数值，
// 而不是单个实体的数值（Peas：4 个绿色小球合计一份伤害/血量，官方就是这么写的）。
// 这类花瓣必须【显式登记】，否则很容易把"合并值"当成"单体值"用 ——
// 表现就是每个小球都拿到了合计值（伤害翻 4 倍），或者卡面水缸永远是满的。
//   'each'  = 显示【单个实体】的数值（Light / Stinger / Pollen：默认口径）
//   'total' = 显示【整张卡合计】的数值（= 单体值 × 实体数；目前只有 Peas）
// 注意：这只影响【显示】（悬浮框 / 卡面数值 / 卡槽水缸分母）；
// 【实体结算】永远用数据表里的单体值（每个实体各拿一份），两者严格分开。
const PETAL_STAT_DISPLAY = _GP.statDisplay;

// 把"数据表里的单体数值"换算成【对外显示的数值】。
// 返回 { dmg, hp, heal, count, mul }：mul = 显示倍数（'total' 口径下 = 实体数）。
// 悬浮框、卡面数值、卡槽水缸分母都走这一个入口，避免三处各写一遍换算而对不上。
function petalDisplayStats(type, rarity) {
  const st = petalStatsFor(type, rarity);
  const n = (type && type.subCount) ? (type.subCount[rarity] || 1) : 1;
  const total = !!(type && type.statDisplay === 'total') && n > 1;
  const mul = total ? n : 1;
  return {
    // 先【原样透传】数据表里的其余字段（rotSpeed / attackRange / sight / radius / duration …），
    // 只覆盖"会随显示口径换算"的三项。
    // 少透传一项，那个属性就会在悬浮框里整行消失（Third Eye / Antennae / Faster 都栽过这里）。
    ...st,
    dmg: (st.dmg || 0) * mul,
    hp: (st.hp || 0) * mul,
    heal: (st.heal || 0) * mul,
    count: n,
    mul: mul
  };
}

// Honey 的「Max Mob Rarity」：只能吸引到这一档及以下的生物（颜色 #d2eb34）
//   · common  【没有这项属性】-> 什么都吸引不了（缺失 = 无吸引，绝不能当成"不限"）
//   · unusual 起才生效：unusual 最高只能吸引 common，之后每档高一档
// 注意：表里【没有】的稀有度必须被视为"吸引不到任何生物"，由 petal-effects.js 的判定保证。
const HONEY_MAX_MOB_RARITY = _GP.honeyMaxMobRarity;
const MAX_MOB_RARITY_COLOR = _GR.colors.maxMobRarity;

// ---- 属性【标签文字】颜色（唯一来源）----
// 每种属性固定一个颜色，与“这一行排在第几位”完全无关。
// （曾用“按行序取色”的数组：只要某张卡缺一项、或新增一项属性，后面所有属性的颜色就会串位。）
// 数值列一律白色；只有需要强调数值的地方才用 row.valueColor 覆盖（如 Max Mob Rarity 的稀有度名）。
const STAT_LABEL_COLORS = _GR.colors.statLabel;

// ---- 花瓣能力声明 ----
// 行为层（运动 / 装填 / 战斗 / UI）只读这些字段，不再按 slug 写分支。
// 新增一种花瓣：registry 登记 + 加进 ENABLED_PETAL_SLUGS，需要特殊能力时在这里声明。
// 字段含义：
//   detachAfter            脱轨延时（>0 = 滞留型：脱离轨道后留在原地）
//   launch                 脱轨瞬间喷射 { count 方向数, speedK 速度倍率, life 存活秒数 }
//   launchRadial           launch 的方向取【脱轨瞬间的轨道角】而不是按 sub 均分（单实体 + 尖端朝外）
//   sticky                 【会不会被生物"吸"过去黏在表面揉搓】。只影响吸附/落点，不影响碰撞——
//                          所有花瓣都是实体、都和生物结算碰撞（分离 + 双向伤害），
//                          该字段不决定"能不能穿过去"。
//   attractMobs            把周围生物的仇恨拉到自己身上
//   holdReloadUntilDeath   实体未死亡前卡片不重新装填
//   noDamage               不造成伤害（只挨打）
//   healOverTime           持续回血，数值单位为「每秒」（展示为 x/s）
//   maxMobRarity           可吸引的最高生物稀有度表
const PETAL_TRAITS = _GP.traits;

function buildPetalTypes() {
  const reg = (window.REGISTRY && window.REGISTRY.petals) ? window.REGISTRY.petals : [];
  const out = [];
  const PETAL_BY_ID = {};
  for (const p of reg) {
    const id = p.id;
    // 忽略二创 —— 但【显式列进白名单的优先】：Wax 的 registry id = 96 落在 95+ 区间，
    // 而它确实是官方花瓣；只看 id 区间会把它误判成二创直接丢掉。
    const slugDraft = (p.name && String(p.name).trim())
      ? String(p.name).trim().toLowerCase().replace(/ /g, '_') : '';
    if (id >= FANMADE_PETAL_FROM && !ENABLED_PETAL_SLUGS.has(slugDraft)) {
      flagManual('petal', id, p.name, '二创内容已忽略（如需启用请手填 registry）');
      continue;
    }
    // 标记为二创的项忽略
    if (p.fanmade) { flagManual('petal', id, p.name, '标记为二创，已忽略'); continue; }
    // 名称缺失：不臆造，登记待手填
    if (!p.name || !String(p.name).trim()) {
      if (p.zh) {
        // 中文名存在但英文名缺失：用中文名展示，仍登记待补英文名
        flagManual('petal', id, p.zh, '英文名缺失（暂用中文名 ' + p.zh + '，待手填英文名）');
      } else {
        flagManual('petal', id, ('#' + id), '名称完全缺失，已忽略（待手填）');
        continue;
      }
    }
    const slug = (p.name && String(p.name).trim()) ? String(p.name).trim().toLowerCase().replace(/ /g, '_') : '';
    const name = I18N.t('Petals/' + slug + '/Name', (p.name && String(p.name).trim()) ? p.name : p.zh);
    // 白名单：不在可用花瓣表中的一律视为冗余素材（文件保留，不加载；日后加 slug 即可启用）
    if (!ENABLED_PETAL_SLUGS.has(slug)) { DISABLED_PETALS.push({ id, name }); continue; }
    const key = 'p' + id;   // 稳定 key，避免名称冲突
    const tr = PETAL_TRAITS[slug] || {};   // 该花瓣声明的能力（见 PETAL_TRAITS）
    const t = {
      id, key, name,
      slug,                                    // 供 I18N 查 Description（Petals/<slug>/Description）
      zh: p.zh || '',
      svg: id,                                  // 素材 key（= id；与文件扩展名无关）
      // 素材来源：registry 的 file 优先（位图花瓣要指到 .png），否则沿用 <id>.svg 约定。
      // 全项目只在这里推导路径，加载方（main.js 的 ASSET_LIST、cards.js 的 loadRaw）都读它。
      art: p.file || ('assets/petals/' + id + '.svg'),
      // raster = 位图素材：跳过"取 SVG 文本 + 量 bbox + 改 viewBox"那一整套矢量流程，
      // 直接把 Image 画进目标矩形（见 cards.js 的 asset/artImage/artCanvas）。
      raster: !!p.raster || /\.(png|jpe?g|webp)$/i.test(p.file || ''),
      dmg: (p.stats && p.stats.dmg) || 0,
      hp: (p.stats && p.stats.hp) || 0,
      heal: (p.stats && p.stats.heal) || 0,      // 治疗量：只有部分花瓣有（如 Rose），0 = 无此属性
      // stats.spd = 【花瓣自身的移动速度】修正（Wing 44 = 飞得快、Rose -12 = 飞得慢），
      // 不是玩家移速加成 —— 绝不能累加到 Player.speed 上（装多张 Wing 会让角色越跑越快）。
      // 玩家侧真正生效的加成只有 PetalFX.bonus 给的 rotSpeed / reach / sight。
      spd: (p.stats && p.stats.spd) || 0,
      // 冷却秒数：优先用显式的 reload；否则取 stats.spd（目前只有 Basic 走这条）。
      // 注意 stats.spd 的本义是移动速度修正值（Rose 为 -12），所以有 reload 字段时以它为准。
      reloadTicks: Math.round(((p.reload != null) ? p.reload : Math.max(0, (p.stats && p.stats.spd) || 0)) * TICK_HZ),
      reloadText: p.reloadText || null,          // 冷却的展示文本（如 "3.5s + 1.5s"），为空则按 reload 生成
      rarityMultipliers: p.rarityMultipliers || null,  // 稀有度倍率表（仅Basic有）
      rarityStats: p.rarityStats || null,        // 各稀有度数值表（Rose 有：dmg/hp/heal）
      kind: p.kind || 'misc',
      // ---- 能力字段：全部来自 PETAL_TRAITS，行为层只读字段、不判断 slug ----
      detachAfter: tr.detachAfter || 0,            // 滞留型：脱轨延时（>0 生效）
      launch: tr.launch || null,                    // 喷射参数（Peas）
      // 喷射方向取【脱轨瞬间的轨道角】（Missile）：漏了这一行，方向会退化成"按 sub 均分 + 自转"，
      // 起手就比轨道朝向歪一个素材尖端角（看起来就是"发射瞬间轉一个向"）。
      launchRadial: !!tr.launchRadial,
      launchMode: tr.launchMode || null,
      launchDelay: tr.launchDelay || 0,
      orientOutward: !!tr.orientOutward,
      sticky: !!tr.sticky,                          // 会被生物吸住揉搓（唯一来源，见 PETAL_TRAITS 注释）
      attractMobs: !!tr.attractMobs,                // 吸引周围生物仇恨（Honey）
      holdReloadUntilDeath: !!tr.holdReloadUntilDeath,
      noDamage: !!tr.noDamage,
      // 穿透型（Glass）：没有碰撞箱、不传击退、没有血量（永远打不碎）
      noPush: !!tr.noPush,
      noKnockback: !!tr.noKnockback,
      noHealth: !!tr.noHealth || !!tr.accessory,
      // 自带多边形碰撞箱的落位实体（Wax）：它的碰撞只有一条路 —— sysPush 的 4b 段用
      // physicsPush（玩家推得动、生物被硬阻挡）。花瓣↔生物那条通用分离因此按字段跳过它，
      // 行为层只看这个字段，不再判断"有没有 shape"。
      polyBody: !!tr.wax,
      // 图层高于生物（Glass）：Player.draw 跳过，由 game.render 在生物之后补画
      overMobs: !!tr.overMobs,
      // 场地型（Web）：{ duration } —— 落地那张网的存在时长（半径按稀有度，在 rarityStats 里）
      web: tr.web || null,
      // 遁地型（Shovel）：{ mode, dur } —— 该模式下载荷完成后立即遁地 dur 秒
      burrow: tr.burrow || null,
      // 装备加成型（Soil）：{ radius, speedMul } —— 装备即生效的额外半径与移速倍率
      soil: tr.soil || null,
      // 自动落地（Wax）：加载好立刻脱轨，不需要 reach/detect
      autoDetach: !!tr.autoDetach,
      // 自走型（Moon Rock）：脱轨后自己随机移动，不绕玩家公转
      selfMove: !!tr.selfMove,
      // 攻击磨损系数（1 = 标准）：体积型花瓣压住的生物多，按数据缩小自磨损
      wearK: (tr.wearK != null) ? tr.wearK : 1,
      // 减疗型（Dandelion）：{ amount, dur, max } —— 命中时给目标叠一层减疗状态
      healDown: tr.healDown || null,
      // 装备型（饰品）：不进入轨道、无装填，固定在人物身上（Third Eye）
      accessory: !!tr.accessory,
      // 本体皮肤型饰品（starowo）：换的是主人物本体本身，不是额头挂件。
      // 渲染见 Player.drawFace（画贴图 + 粉色描边），_drawAccessories 会跳过它。
      bodySkin: !!tr.bodySkin,
      // 不在左上角头像里画：只有"头顶大装饰"需要（触角画到头顶上方 3 倍尺寸，
      // 46px 的头像框装不下，硬画只会被裁掉半截）。默认都画。
      hudHide: !!tr.hudHide,
      // 同种能否多件同时生效；false = 只有最左边那格生效，其余为暗灰未装填态
      stackable: tr.stackable !== false,
      healOverTime: !!tr.healOverTime,              // 持续回血，数值单位为「每秒」（Leaf）
      maxMobRarity: tr.maxMobRarity || null,
      // 一卡多体（Pollen / Stinger）：每个实体各占一个轨道位、各自结算
      subCount: PETAL_SUB_COUNT[slug] || null,
      // 数值显示口径（'each' 单体 / 'total' 合并）：见 PETAL_STAT_DISPLAY。
      // 只影响显示（悬浮框 / 卡面数值 / 卡槽水缸分母），不改实体结算。
      statDisplay: PETAL_STAT_DISPLAY[slug] || 'each',
      // 【阵型多体】（Stinger 起）：整坨只占一个轨道位，子实体按卡面布局锁定成一坨，
      // 外观与卡面一致，但各子实体仍独立结算碰撞与血量
      formation: PETAL_FORMATION_SLUGS.has(slug),
      formationOrbitSpots: PETAL_FORMATION_ORBIT_SPOTS[slug] || 0,
      formationOrbitOffset: PETAL_FORMATION_ORBIT_OFFSET[slug] || 0,
      formationArcBase: PETAL_FORMATION_ARC_BASE.has(slug),
      formationAutoRotate: PETAL_FORMATION_AUTO_ROTATE.has(slug),
      // reach 模式免疫：轨道半径不随空格（reach）放大（见 sim/player.js _syncPetals）
      noReach: REACH_IMMUNE_SLUGS.has(slug),
      // 轨道半径系数（1 = 标准；< 1 = 更贴近本体，如 Missile 的贴花）
      orbitK: (tr.orbitK != null) ? tr.orbitK : 1,
      // 固定轨道距离（'detect'）：无论当前模式如何，都按该模式的距离公转
      fixedReach: tr.fixedReach || null,
      // reach 模式下的轨道距离摆动（Wing）：{ spanK, period }
      //   区间 = [reach, reach + spanK × 天然reach]，按正弦平滑来回，period 秒一个周期
      reachWave: tr.reachWave || null,
      // 命中的【推移】能力（Heavy）：true = 打中时把生物沿【打击方向】推出去。
      // 其它花瓣没有这一项（默认 false）—— 它们命中只减速。
      knockback: !!tr.knockback,
      // 【发射前自动瞄准】（Missile mythic+）：稀有度门槛 / 允许的偏差锥角 / 找目标距离。
      // 这三个必须在白名单里显式透传：type 是逐字段构建的，漏掉就等于 trait() 永远拿不到。
      autoAim: tr.autoAim || null,
      autoAimCone: (tr.autoAimCone != null) ? tr.autoAimCone : 1.309,    // ±75°，共 150°
      autoAimRange: (tr.autoAimRange != null) ? tr.autoAimRange : 900,
      // 自转角速度（Wing = 每秒 2 圈），独立于公转
      selfSpin: tr.selfSpin || 0,
      // 自转轴心偏移（图形中心相对轴心的距离，归一化到绘制尺寸）
      spinOrigin: tr.spinOrigin || null,
      // 内容物：本体死亡时召唤的物种（Ant Egg -> Soldier Ant）
      summon: tr.summon || null,
      holdReloadUntilSummonDead: !!tr.holdReloadUntilSummonDead,
      identified: true,
      wiki: p.wiki || null
    };
    // ---- 手工补全（registry 里这些卡只有 common 一行 / 没有冷却字段）----
    const ov = PETAL_RARITY_OVERRIDES[slug];
    if (ov) {
      t.rarityStats = Object.assign({}, t.rarityStats || {});
      for (const rk in ov) t.rarityStats[rk] = Object.assign({}, t.rarityStats[rk] || {}, ov[rk]);
    }
    // 冷却与展示文案同样来自 PETAL_TRAITS。
    // registry 里这些卡没有 reload 字段，若走 stats.spd 回退会取到"移速修正"值，
    // 得到 16s 这种错误冷却 —— 所以冷却必须由数据表显式声明。
    if (tr.reloadTicks != null) t.reloadTicks = tr.reloadTicks;
    if (tr.reloadText) t.reloadText = tr.reloadText;
    t.auraUltra = !!tr.auraUltra;      // 高稀有度光环的额外门槛（见 petalHasAura）
    out.push(t);
    PETAL_BY_ID[id] = t;
  }
  return { list: out, byId: PETAL_BY_ID };
}

// 某花瓣在某稀有度下的「Max Mob Rarity」（Honey 专用）：返回稀有度名或 null
function petalMaxMobRarity(type, rarity) {
  if (!type || !type.maxMobRarity) return null;
  return type.maxMobRarity[rarity] || null;
}

// 花瓣是否冒【高稀有度光环】：稀有度 ≥ super 一律冒；另外个别类型声明了 auraUltra，
// 在 ultra 档也冒（当前只有 Basic）。判定只读数据，不按 slug 分支。
function petalHasAura(type, rarity) {
  if (!type) return false;
  const ri = RARITY_ORDER.indexOf(rarity);
  if (ri < 0) return false;
  if (ri >= RARITY_ORDER.indexOf('super')) return true;
  return ri === RARITY_ORDER.indexOf('ultra') && !!type.auraUltra;
}

// 按稀有度取花瓣数值：优先 rarityStats（整表，如 Rose），其次 rarityMultipliers（倍率表，如
// Basic），最后退回基础 stats。dmg/hp/heal 都走这里——绝不在战斗/装填里直接读 type.dmg。
function petalStatsFor(type, rarity) {
  // 时长这类"与稀有度无关"的字段没有逐档表，统一从能力声明里兜底（Web: 10s）。
  const dur = (type.web && type.web.duration) || 0;
  const pick = (o) => ({
    dmg: o.dmg || 0, hp: o.hp || 0, heal: o.heal || 0, maxDamage: o.maxDamage || 0,
    // 装备加成类属性（0 = 没有这一项）：转速加成 / reach 加成 / 视野放大
    rotSpeed: o.rotSpeed || 0, attackRange: o.attackRange || 0,
    sight: o.sight || 0,
    // 环境幸运值加成（Clover）/ 两次伤害之间的间隔秒数（Glass）：0 = 没有这一项
    luck: o.luck || 0, interval: o.interval || 0,
    // 额外掉落概率（%）：目前只有传奇幸运草有（卡面附注行 + 击杀时多掷一份掉落）
    extraDrop: o.extraDrop || 0,
    // 回血增幅（Basil）：0 = 没有这一项（0.45 = 回血 +45%）
    healBonus: o.healBonus || 0,
    // 场地型花瓣（Web）：落地网的半径 + 存在时长（0 = 没有这一项）
    radius: o.radius || 0, duration: o.duration || dur,
    // 装填秒数（Shovel 等按稀有度递减的卡）：null = 该稀有度没单独声明
    reloadTicks: (o.reloadTicks != null) ? o.reloadTicks : null,
    // 花朵生命上限加成（Soil 的 Flower Health）：装备时加到主人物身上
    flowerHp: o.flowerHp || 0
  });
  const rs = type.rarityStats && type.rarityStats[rarity];
  if (rs) return pick(rs);
  const mult = type.rarityMultipliers && type.rarityMultipliers[rarity];
  const s = type;
  if (mult) {
    return {
      dmg: (s.dmg || 0) * (mult.dmg || 1),
      hp: (s.hp || 0) * (mult.hp || 1),
      heal: (s.heal || 0) * (mult.heal || 1),
      maxDamage: (s.maxDamage || 0) * (mult.maxDamage || 1),
      rotSpeed: (s.rotSpeed || 0) * (mult.rotSpeed || 1),
      attackRange: (s.attackRange || 0) * (mult.attackRange || 1),
      sight: (s.sight || 0) * (mult.sight || 1),
      luck: (s.luck || 0) * (mult.luck || 1),
      interval: s.interval || 0,
      healBonus: s.healBonus || 0,
      radius: (s.radius || 0) * (mult.radius || 1),
      duration: s.duration || dur,
      reloadTicks: null,
      flowerHp: 0
    };
  }
  return pick(s);
}

// 某张卡【按稀有度】的装填秒数 —— 装填计时的唯一入口。
// 取值顺序：rarityStats[rarity].reload（Shovel：15.0s -> 2.0s）> type.reload > stats.spd。
// 客户端预测副本与服务端权威副本都读它，卡面/悬浮框展示也读它，永远不会出现
// "客户端按 15s 装填、服务端按 2s 装填"这种两端各算一套的情况。
// 花瓣的【攻击磨损系数】—— 磨损计算的唯一入口。
// 每次命中按「最大耐久 × PETAL_ATTACK_DUR × wearK」磨损；默认 1。
// 体积型花瓣（月石）会同时压住大量生物，而磨损是按【每只生物】结算的，
// 不缩放就会在一秒内被磨碎（超过血量本身的含义）。系数由 PETAL_TRAITS 声明，
// 行为层只读它，绝不按 slug 分支。
function petalWearK(body) {
  const t = body && body.card && body.card.type;
  return (t && t.wearK != null) ? t.wearK : 1;
}

// 某张卡【按稀有度】的装填秒数 —— 装填计时的唯一入口，也是 tick -> 秒的唯一换算点。
// 取值顺序：rarityStats[rarity].reloadTicks > type.reloadTicks > stats.spd（注册表给的秒，兜底）。
// 客户端预测副本与服务端权威副本都读它，两端永远不会各算一套。
function petalReloadOf(card) {
  const t = card && card.type;
  if (!t) return 0;
  const st = petalStatsFor(t, card.rarity);
  const ticks = (st && st.reloadTicks != null) ? st.reloadTicks
    : (t.reloadTicks != null ? t.reloadTicks : null);
  if (ticks != null) return ticks * TICK_DT;      // tick -> 秒
  return Math.max(0, t.spd || 0);
}

// ---------------- 生物 ----------------
// registry 已统一为英文（type / rarities 键均为英文），无需二次转译：
//   · rarities 的键直接就是英文稀有度（与 RARITY_ORDER 对齐）；
//   · type 为英文类型串，仅 被动/中立/敌对 需映射仇恨代码，其余（Obstacle/Friendly/NPC/…）按 neutral。
const MOB_HOSTILITY = _GM.hostility;
// Missile 素材（assets/petals/9.svg，已含 translate(3.606 9.458)）的三角形三点：
//   底边 (67.096,70.538) - (42.903,48.723)，尖端 (57.328,39.461)。
// 旋转轴心是内容包围盒中心 (55,55)，尖端朝向必须按「中心 -> 尖端」计算。
// SVG 源码（9.svg，viewBox 0 0 110 110，g transform="translate(3.606 9.458)"）：
//   path d="m63.49 61.08-9.768-31.077-14.425 9.262z" 的三个绝对顶点：
//     A(67.096, 70.538) / B(57.328, 39.461) / C(42.903, 48.723)
//   A 的夹角约 30.6°（B、C 各约 74.7°），即尖端在右下方向。
const MISSILE_TIP_ANGLE = Math.atan2(70.538 - 55, 67.096 - 55);
// 手工校正的稀有度数值表（键 = 生物 id）。
// registry 中部分生物缺少字段或数值不完整，
// 这里按官方数据整表覆盖：hp = Health、dmg = Damage、armor = Armor、exp = XP Reward。
// 只覆盖列出的稀有度，其余沿用 registry。
const MOB_RARITY_OVERRIDES = _GM.rarityOverrides;

// ---- 生物行为/体型声明 ----
// 行为代码（Mob 构造、AI、生成器）只读这些字段，不再按 slug 写分支。
//   segmented     一次生成整条（多节生物），由 LocalServer._spawnChain 展开
//   sizeScale     等比体型倍数（绘制与碰撞同一尺寸：diam = 基础直径 × sizeScale，collSize = diam）
//   sPath         走 S 型（持续左右摆头）
//   chaseMult     追击速度 = 该倍率 × 玩家默认最高速度
//   wanderFactor  游荡速度相对同类基准的倍率
const MOB_TRAITS = _GM.traits;

// ---- 生物生成播报的专属台词（i18n key，文案在 js/i18n-extra.js）----
// 没登记的生物走默认模板 Chat/Sys/Spawn/Default：A <rarity> <mobname> has been spawned!
// 刻意【不用】官方 Chat/MobSpawned* 模板，也不用 registry 里每只生物的 spawn 文本 ——
// 那套是"某处生成"的官方台本，我们要自己控制默认文案与专属台词。
const MOB_SPAWN_LINES = _GM.spawnLines;

// 物种 slug → 官方语言包里的词条键。
// 官方 i18n 用的是【ant_ 前缀】的旧写法（ant_worker / ant_baby / ant_soldier / ant_queen），
// 而 registry 的英文名是 "Worker Ant" → slug = worker_ant。不映射的话
// Mobs/worker_ant/Name 查不到 → 回落英文名，中文环境里整族蚂蚁都是英文且没有简介。
const MOB_I18N_ALIASES = _GM.i18nAliases;
function mobI18nKey(slug) { return MOB_I18N_ALIASES[slug] || slug; }

function buildMobTypes() {
  const reg = (window.REGISTRY && window.REGISTRY.mobs) ? window.REGISTRY.mobs : [];
  const out = [];
  const MOB_BY_ID = {};
  for (const m of reg) {
    const id = m.id;
    if (id >= FANMADE_MOB_FROM) { flagManual('mob', id, m.name, '二创/超范围内容已忽略（如需启用请手填 registry）'); continue; }
    if (m.fanmade) { flagManual('mob', id, m.name, '标记为二创，已忽略'); continue; }
    if (!m.name || !String(m.name).trim()) { flagManual('mob', id, ('#' + id), '名称缺失，已忽略（待手填）'); continue; }
    // 各稀有度数值表：键即英文稀有度（hp/dmg/exp/type）
    let rarityStats = null;
    if (m.rarities) {
      rarityStats = {};
      for (const rk in m.rarities) {
        if (RARITY_ORDER.indexOf(rk) < 0) continue;
        const v = m.rarities[rk] || {};
        rarityStats[rk] = { hp: v.hp || 0, dmg: v.dmg || 0, exp: v.exp || 0, armor: v.armor, hostility: MOB_HOSTILITY[v.type] };
      }
    }
    // 手工覆盖：按 id 整表替换 hp/dmg/armor/exp（见 MOB_RARITY_OVERRIDES）
    const ov = MOB_RARITY_OVERRIDES[id];
    if (ov) {
      rarityStats = rarityStats || {};
      for (const rk in ov) {
        if (RARITY_ORDER.indexOf(rk) < 0) continue;
        rarityStats[rk] = Object.assign({}, rarityStats[rk] || {}, ov[rk]);
      }
    }
    // slug = 官方英文名的小写下划线形式：i18n 的键（Mobs/<slug>/Name、Mobs/<slug>/Description）
    // 与显示语言无关，必须用【原始英文名】算，不能拿翻译后的 name 反推。
    const slug = (m.name || '').toLowerCase().replace(/ /g, '_');
    const mt = MOB_TRAITS[slug] || {};
    const t = {
      id, slug,
      // 词条键走别名表（蚂蚁家族的官方键是 ant_*），否则中文名/简介全会缺失
      name: I18N.t('Mobs/' + mobI18nKey(slug) + '/Name', m.name), zh: m.zh || '', svg: id,
      // 名字的【文案键】：死因（Player.killedBy）下发的是键，由客户端按自己的语言翻译。
      // 只下发翻译好的 name 不行 —— 服务端只有一种语言。
      nameKey: 'Mobs/' + mobI18nKey(slug) + '/Name',
      // 速度：优先用 traits 显式声明，否则用 registry。
      // traits 里 speed === 'player' 是【标记】，表示"与玩家基础移速相同"；
      // 在 Mob 构造时才解析成 PLAYER_BASE_SPEED —— data.js 的执行早于 constants.js，
      // 在这里直接引用常量会 ReferenceError（buildMobTypes 是顶层调用）。
      // registry 里没写 speed 的物种（如 Soldier Ant）必须补上，
      // 否则 Mob 的 `!(type.speed > 0)` 会把它判为障碍物，wanderSpeed 恒 0 —— 原地摇晃。
      hp: m.hp, dmg: m.dmg,
      speed: (mt.speed != null) ? mt.speed : m.speed,
      size: m.size, tier: m.tier,
      color: m.color || '#888', boss: !!m.boss,
      type: m.type || '', biome: m.biome || '', desc: m.desc || '',
      // 仇恨类型代码：'passive' 被动（永不反击追击）/ 'neutral' 中立（被打才追击）/
      // 'hostile' 敌对（见人就追）。由注册表的中文类型串映射，未识别的按 neutral 处理。
      hostility: MOB_HOSTILITY[m.type] || 'neutral',
      rarities: m.rarities || null,
      rarityStats,                       // 英文稀有度键 -> { hp, dmg, exp, armor }
      ai: m.ai || null,                  // 官方 AI 开关（aggro/chase/flee/retaliate…）
      // ---- 行为/体型字段：全部来自 MOB_TRAITS，行为层只读字段、不判断 slug ----
      segmented: !!mt.segmented,          // 多节生物：一次生成整条
      segCount: mt.segCount || null,      // 多节生物：稀有度 -> [最少节, 最多节]（越高越短）
      sizeScale: mt.sizeScale || 1,       // 等比体型倍数（绘制与碰撞同尺寸）
      sizeTier: mt.sizeTier || 0,         // 体型档位偏移（±1 档 = 稀有度表整档，见 Mob 构造）
      sPath: !!mt.sPath,                  // S 型游荡
      sightR: mt.sightR || null,          // 视野/仇恨半径（null = 通用 MOB_SIGHT_R）
      immovable: !!mt.immovable,          // 无穷重量：不被推挤/击退（障碍型）
      queen: mt.queen || null,            // 产卵参数（蚁后）：{ minRarity, max, eggCd, hatch }
      passWith: mt.passWith || null,      // 可穿透的物种 slug（蚁穴：蚂蚁家族可在其上行走）
      hole: mt.hole || null,              // 蚁穴产卵参数：{ step, queenAt, init, pool }
      spawnMin: mt.spawnMin || 0,         // 结构型生成物：生成区里列出它时至少保底几只
      // 每区唯一：同一生成区同时最多 1 只（蚁后）。生成逻辑按生物归属判定，
      // 游荡出区仍算该区的（见 net/spawn.js 的 _zoneUniqueCapped）。
      uniquePerZone: !!mt.uniquePerZone,
      follow: mt.follow || null,          // 跟随型（召唤物）：{ start, stop } 两个迟滞阀值
      gait: !!mt.gait,                    // 有换帧步态（蜘蛛：八条腿摆动）
      immuneStatus: mt.immuneStatus || null,   // 状态免疫（{ web: true } = 不受蛛网减速）
      chaseMult: (mt.chaseMult != null) ? mt.chaseMult : null,   // null = 通用追击倍率
      wanderFactor: (mt.wanderFactor != null) ? mt.wanderFactor : 1,
      // 物种整体速度系数：追击与游荡【一起】乘它（1 = 不变）。蚁后 0.6。
      speedK: (mt.speedK != null && mt.speedK > 0) ? mt.speedK : 1,
      hideHpBar: !!mt.hideHpBar,
      // 生命周期钩子：数据表声明"受伤/死亡时调哪个服务端行为"，系统代码按名字分派，
      // 不再写 `m.type.slug === 'xxx'`。新增物种行为 = 数据加一行 + 加一个方法。
      onHurt: mt.onHurt || null,
      onDeath: mt.onDeath || null,
      holeTick: !!mt.holeTick,
      antRole: mt.antRole || null,
      // 弹幕型（Hornet）：每次射击后的冷却秒数，按稀有度给（common 3 → eternal 0.8）
      shootCd: mt.shootCd || null,
      // 受伤齐射（Dandelion）：{ count, phaseDeg, stepDeg, puffDist…, life, healDown }
      // 纯数据：引擎只问"有没有这个字段"，不判断 slug。
      puffSalvo: mt.puffSalvo || null,
      // 产卵型（Bumble Bee）：每 pollenEvery 秒在尾部生一颗同等级 Pollen（0 = 不产）
      pollenEvery: mt.pollenEvery || 0,
      missileHp: 0, missileDmg: 0, missileDur: 0
    };
    for (const rk in t.rarityStats || {}) {
      const rs = t.rarityStats[rk];
      rs.missileHp = rs.missileHp || 0;
      rs.missileDmg = rs.missileDmg || 0;
      rs.missileDur = rs.missileDur || 0;
    }
    out.push(t);
    MOB_BY_ID[id] = t;
  }
  return { list: out, byId: MOB_BY_ID };
}

const _petals = buildPetalTypes();
const _mobs = buildMobTypes();
const PETAL_TYPES = _petals.list;
const MOB_TYPES = _mobs.list;
const PETAL_BY_ID = _petals.byId;
const MOB_BY_ID = _mobs.byId;

// slug -> 类型 的索引：系统代码里"按名字取一个类型"一律走这里，
// 不再写 `XXX_TYPES.find(t => t.slug === 'yyy')`（线性扫全表，而且满屏都是特判的样子）。
// 表在构建期一次性建好；运行期只读。
const PETAL_BY_SLUG = Object.create(null);
for (const t of PETAL_TYPES) if (t && t.slug) PETAL_BY_SLUG[t.slug] = t;
const MOB_BY_SLUG = Object.create(null);
for (const t of MOB_TYPES) if (t && t.slug) MOB_BY_SLUG[t.slug] = t;

function petalTypeOf(slug) { return (slug && PETAL_BY_SLUG[slug]) || null; }
function mobTypeOf(slug) { return (slug && MOB_BY_SLUG[slug]) || null; }

// ---------------- 维基行为描述（assets/data/behaviors-*.json）与本地实现关联 ----------------
// 每条行为记录带 local 字段：aiKey/aiSource/aiFields（MobAI）、mobFx/mobFxUltimate/mobFxFields（MobFX）、
// traits（数据表里的行为开关）；花瓣为 fx/fxSource/fxFields（PetalFX）+ traits。
// 生物的 AI 实现选择由数据驱动：type.aiKey 取 local.aiKey（未注册物种 = 'wander' 通用 AI）。
const BEHAVIOR_MOBS = Object.create(null);
const BEHAVIOR_PETALS = Object.create(null);
(() => {
  const b = _GD.behaviors || {};
  // 维基 sid 与本地 slug 可能不同（ant_soldier ↔ soldier_ant、moon ↔ moon_rock）：
  // local.slug 是关联后的本地 slug，两个键都登记，保证按本地 slug 一定查得到。
  for (const e of (b.mobs || [])) {
    BEHAVIOR_MOBS[e.sid] = e;
    if (e.local && e.local.slug) BEHAVIOR_MOBS[e.local.slug] = e;
  }
  for (const e of (b.petals || [])) {
    BEHAVIOR_PETALS[e.sid] = e;
    if (e.local && e.local.slug) BEHAVIOR_PETALS[e.local.slug] = e;
  }
  for (const t of MOB_TYPES) {
    const bm = BEHAVIOR_MOBS[t.slug] || null;
    t.behavior = bm;
    if (bm && bm.local && bm.local.aiKey) t.aiKey = bm.local.aiKey;
  }
  for (const t of PETAL_TYPES) {
    const bp = BEHAVIOR_PETALS[t.slug] || null;
    t.behavior = bp;
    if (bp && bp.local && bp.local.fxSource === 'registered' && bp.local.fx) t.fxKey = bp.local.fx;
  }
})();

// Bumble Bee 尾部产出的 Pollen：它是【静止的敌对实体】，走生物实体链路。
// 客户端 _applySnap 用 MOB_BY_ID[typeId] 建视图，所以必须在这里正式登记一个类型，
// 否则服务端生成了、快照也发了，客户端却因为找不到 typeId 直接 continue -> 永远看不见。
const POLLEN_SHOT_ID = 9901;
const POLLEN_SHOT_TYPE = {
  id: POLLEN_SHOT_ID, slug: 'pollen_shot',
  // 名字同样走 i18n（Mobs/pollen_shot/*，见 js/i18n-extra.js）：
  // 它是「生物实体」而不是花瓣，不能借 Petals/pollen 的词条。
  name: I18N.t('Mobs/pollen_shot/Name'),
  nameKey: 'Mobs/pollen_shot/Name',
  svg: 'pollen', artSvg: 'pollen', type: 'Hostile',
  tier: 1, hp: 1, dmg: 0, armor: 0, exp: 0, speed: 0,
  sizeScale: 0.5, hideHpBar: true,
  rarityStats: {}
};
MOB_BY_ID[POLLEN_SHOT_ID] = POLLEN_SHOT_TYPE;

// ---------------- 掉落物表 ----------------
// 官方维基口径：【掉落稀有度分布只取决于生物的稀有度】，所有生物共用同一张表。
//   key   = 生物稀有度
//   value = [[掉落花瓣的稀有度, 概率(0~1)], ...]；概率之和 < 1 的部分表示"本次不掉落"
const MOB_DROP_TABLE = _GM.dropTable;

// 每种生物掉哪些花瓣（顺序 = 悬浮框里的展示顺序）。
// Mana Orb 是日后魔法变种的专属掉落：**只登记在数据表里**，
// 既不出现在悬浮框、也不参与实际掷骰掉落（见 DROP_HIDDEN_SLUGS）。
// 键用 slug（稳定英文名），不用 registry 的数字 id：
// 数字 id 一旦随 registry 重排就会静默错位到别的生物身上，且没有任何报错。
const MOB_DROP_ITEMS = _GM.dropItems;

// 个别生物的每种掉落物有【各自】的稀有度分布。蜜蜂的 Stinger / Pollen / Honey 是三张不同的表：
//   · stinger 没有专属表 -> 沿用 MOB_DROP_TABLE（正好就是官方 Stinger 表）
//   · pollen / honey 用下面这两张；某档稀有度没写 = 这只生物在这一档不掉这件
const MOB_DROP_TABLE_ITEM = _GM.dropTableItem;

// 【按生物】的掉落分布：同一件花瓣在不同生物身上可以完全不同表。
//   · 工蚁/幼蚁的 Leaf 表与通用表不同（最低档是 Unusual，且不是通用分布）；
//     Leaf 同时是蜈蚣的掉落，所以【不能】把 Leaf 写成全局专属表 —— 那会把蜈蚣一起改掉；
//   · Magic Leaf（隐藏魔法变种）与 Leaf 同表，工蚁/幼蚁各一份。
// 键：mob slug -> item slug -> 分布（结构与 MOB_DROP_TABLE_ITEM 完全一致）
const MOB_DROP_TABLE_MOB = _GM.dropTableMob;

// 某件掉落物在某生物稀有度下的稀有度分布；null = 这件不掉。
// 优先级：【该生物对该件花的专属表】 > 【该件花的全局专属表】 > 官方通用表。
function dropDistFor(slug, rarity, mobSlug) {
  const perMob = mobSlug ? MOB_DROP_TABLE_MOB[mobSlug] : null;
  if (perMob && perMob[slug]) return perMob[slug][rarity] || null;
  const own = MOB_DROP_TABLE_ITEM[slug];
  if (own) return own[rarity] || null;      // 有专属表：没写这一档就是不掉
  return MOB_DROP_TABLE[rarity] || null;    // 没有专属表：走官方通用表
}
// 仅入库、不展示/不掉落的花瓣 slug。
//  · mana_orb      : 瓢虫魔法变种的隐藏掉落（Rose -> Mana Orb）
//  · blueberries   : 蜈蚣魔法变种隐藏掉落（Peas -> Blueberries）
//  · magic_leaf    : 蜈蚣魔法变种隐藏掉落（Leaf -> Magic Leaf）
// 三者与 Mana Orb 同款：仅登记进掉落表"不实装"，被替换后不显示、不参与实际掷骰掉落。
const DROP_HIDDEN_SLUGS = new Set(_GM.dropHidden);

// 魔法变种替换：仅对【特定生物】生效（其他生物掉落照旧，未来由你口述扩展）。
// 当击杀者拥有 magician 战斗属性时，把原始掉落物替换为未实装变种（见 DROP_HIDDEN_SLUGS）。
//   · 瓢虫(3)         : Rose -> Mana Orb
//   · 蜈蚣(14)        : Leaf -> Magic Leaf，Peas -> Blueberries
const MOB_DROP_MAGICIAN = _GM.dropMagician;

// 掉落表查询入口：对外仍接受「数字 id / slug / type 对象」，内部统一转 slug。
// 这样调用方（服务端事件、图鉴、悬浮框）不必关心 id 与 slug 的区别。
function mobSlugOf(mobKey) {
  if (mobKey && typeof mobKey === 'object') return mobKey.slug || null;
  if (typeof mobKey === 'string' && !/^\d+$/.test(mobKey)) return mobKey;
  const t = (typeof MOB_BY_ID !== 'undefined' && MOB_BY_ID) ? MOB_BY_ID[mobKey] : null;
  return t ? t.slug : null;
}
function mobDropList(mobKey) {
  const slug = mobSlugOf(mobKey);
  return (slug && MOB_DROP_ITEMS[slug]) ? MOB_DROP_ITEMS[slug] : null;
}
function mobMagicianMap(mobKey, magician) {
  if (!magician) return null;
  const slug = mobSlugOf(mobKey);
  return (slug && MOB_DROP_MAGICIAN[slug]) ? MOB_DROP_MAGICIAN[slug] : null;
}

// 展示用花瓣素材索引：即使花瓣未实装（如 Mana Orb），悬浮框也要能画出它的卡面。
// 直接扫 registry 建立 slug -> { svg, name }，与 ENABLED_PETAL_SLUGS 无关。
const PETAL_ART_BY_SLUG = {};
(function buildPetalArtIndex() {
  const reg = (window.REGISTRY && window.REGISTRY.petals) ? window.REGISTRY.petals : [];
  for (const p of reg) {
    // 同上：白名单里的花瓣（Wax）不受 id 区间限制，否则它的掉落物找不到素材
    {
      const sl = (p.name ? String(p.name).trim() : '').toLowerCase().replace(/ /g, '_');
      if (p.fanmade || (p.id >= FANMADE_PETAL_FROM && !ENABLED_PETAL_SLUGS.has(sl))) continue;
    }
    const nm = p.name ? String(p.name).trim() : (p.zh || '');
    if (!nm) continue;
    const slug = (p.name ? String(p.name).trim() : nm).toLowerCase().replace(/ /g, '_');
    if (PETAL_ART_BY_SLUG[slug]) continue;
    PETAL_ART_BY_SLUG[slug] = { slug, svg: p.id, name: I18N.t('Petals/' + slug + '/Name', nm) };
  }
})();
// 取某 slug 的展示素材；索引里没有时【现场回查 registry 并补进索引】——
// 这样即使索引构建时 registry 尚未就绪（或漏项），悬浮框的掉落物也照样能显示。
function petalArtOf(slug) {
  const hit = PETAL_ART_BY_SLUG[slug];
  if (hit) return hit;
  const reg = (window.REGISTRY && window.REGISTRY.petals) ? window.REGISTRY.petals : [];
  for (const p of reg) {
    const nm = p.name ? String(p.name).trim() : (p.zh || '');
    if (!nm) continue;
    if (String(nm).toLowerCase().replace(/ /g, '_') !== slug) continue;
    PETAL_ART_BY_SLUG[slug] = { slug, svg: p.id, name: I18N.t('Petals/' + slug + '/Name', nm) };
    return PETAL_ART_BY_SLUG[slug];
  }
  return null;
}

// 把掉落【宽度表】换算成各档的【有效概率】。
// dist = [[rarity, width], ...]（width 是概率宽度，不是累积阈值！）。
// 掷骰（rollMobDrops）是这样走的：r = 随机数，逐档 `if (r < ch) 命中; r -= ch`。
// 于是第 i 档的真实命中区间 = 该档宽度 与 "前面扣完之后还剩的空间" 取较小者：
//   effective_i = max(0, min(width_i, 1 - Σ(前面各档声明宽度)))
// 这样显示值与实际抽取严格一致，且永远不会为负。
function dropChances(dist) {
  const out = [];
  let used = 0;                                    // 前面各档【声明】宽度之和（与掷骰的 r -= ch 同构）
  for (const [r, c] of dist) {
    const room = Math.max(0, 1 - used);            // 还剩多少概率空间
    out.push({ rarity: r, chance: Math.max(0, Math.min(c, room)) });
    used += c;
  }
  return out;
}

// 某生物在某稀有度下的掉落物，按【花瓣种类】分组（悬浮框里一种一行）：
//   [{ slug, name, svg, items: [{ rarity, chance }] }]
function mobDropRows(mobId, rarity, magician) {
  const list = mobDropList(mobId);
  if (!list || !list.length) return [];
  const magicMap = mobMagicianMap(mobId, magician);
  const mobSlug = mobSlugOf(mobId);              // 按生物区分的掉落表要用它
  const out = [];
  for (const slugRaw of list) {
    const slug = (magicMap && magicMap[slugRaw]) ? magicMap[slugRaw] : slugRaw;  // 魔法变种替换
    if (DROP_HIDDEN_SLUGS.has(slug)) continue;   // Mana Orb 等：只入库，不在悬浮框显示
    const dist = dropDistFor(slug, rarity, mobSlug);   // 每件掉落物各自的稀有度分布
    if (!dist || !dist.length) continue;         // 这一档不掉这件：整行不显示
    // 素材取不到也要出行（卡面缺失时只是没有贴图，概率照常显示）
    const art = petalArtOf(slug) || { slug, svg: null, name: slug };
    out.push({
      slug, name: art.name, svg: art.svg,
      // chance = 该稀有度的【真实】概率宽度，见 dropChances()：
      // 不能直接显示源表里的宽度 —— 掷骰是按顺序 "r -= ch" 逐档扣减的，
      // 源表各档之和略大于 1（如 pollen.ultra = 0.628+0.371+0.002 = 1.001），
      // 末档实际只剩被前面挤剩下的空间（Ultra 显示 0.2% 但实际只有 0.1%）。
      items: dropChances(dist)
    });
  }
  return out;
}

// 超长蜈蚣（chainLong）每一节的【隐藏掉落】：
//   · 不进入 MOB_DROP_TABLE / MOB_DROP_ITEMS，所以【不会显示在生物信息栏】；
//   · 每节死亡独立掷骰一次，且与普通掉落【并存】（不是替换）；
//   · 全部是 Basic 花瓣，靠稀有度体现价值。
const CHAIN_LONG_DROPS = _GM.chainLongDrops;

// 掷骰掉落（生物死亡时调用）：**每种掉落物各自掷一次**——
// 按该生物【当前稀有度】那一行的分布决定这一件掉落的稀有度，落在"不掉落"区间就没有这一件。
// 返回 [{ slug, svg, name, rarity, chance }, ...]（可能为空 = 这次什么都不掉）。
//   chance = 命中那一档的【有效概率】（0~1，口径与 dropChances 完全一致）：
//            地面卡片的粒子特效时长按它分级（越稀有喷得越久，见 sim/drops.js）。
function rollMobDrops(mobId, rarity, magician) {
  const list = mobDropList(mobId);
  if (!list || !list.length) return [];
  // 魔法变种替换表（仅特定生物）：击杀者带 magician 属性时启用第二套掉落物表
  const magicMap = mobMagicianMap(mobId, magician);
  const mobSlug = mobSlugOf(mobId);              // 按生物区分的掉落表要用它
  const out = [];
  for (const slugRaw of list) {
    const slug = (magicMap && magicMap[slugRaw]) ? magicMap[slugRaw] : slugRaw;  // 先替换，再判断是否隐藏
    if (DROP_HIDDEN_SLUGS.has(slug)) continue;     // 只入库、不实际掉落
    const dist = dropDistFor(slug, rarity, mobSlug);    // 每件掉落物各自的稀有度分布
    if (!dist || !dist.length) continue;           // 这一档不掉这件
    const chances = dropChances(dist);             // 与掷骰同口径的有效概率
    let r = Math.random();
    let hit = null, hitChance = 0;
    for (let i = 0; i < dist.length; i++) {
      const ch = dist[i][1];
      if (r < ch) { hit = dist[i][0]; hitChance = chances[i] ? chances[i].chance : ch; break; }
      r -= ch;
    }
    if (!hit) continue;                            // 落在剩余区间：本次这件不掉
    // 【没实装的花瓣不掉落】：命中这一件时该有的位置就是空的 —— 不重掷、不把概率让给别的掉落，
    // 每件掉落仍是各自独立掷骰，其余掉落的概率完全不变。
    if (typeof petalTypeOf === 'function' && !petalTypeOf(slug)) continue;
    const art = petalArtOf(slug);
    out.push({
      slug, svg: art ? art.svg : null, name: art ? art.name : slug,
      rarity: hit, chance: hitChance
    });
  }
  return out;
}

function getPetal(id) { return PETAL_BY_ID[id] || null; }

// 调试/手填提示
if (NEEDS_MANUAL.length) {
  console.warn('[数据] 以下项被忽略或需手填（二创/缺失名称，不臆造）：');
  for (const n of NEEDS_MANUAL) console.warn('  -', n.kind, 'id=' + n.id, n.name, '->', n.reason);
}

// 权重选择生物（低 tier 更常见）
function rollMobType(level) {
  const entries = [];
  let total = 0;
  for (const m of MOB_TYPES) {
    const unlock = m.tier <= Math.max(1, Math.ceil(level / 3));
    const w = unlock ? (1 / (m.tier * m.tier)) * (m.boss ? 0.4 : 1) : 0;
    entries.push([m, w]); total += w;
  }
  if (total <= 0) return MOB_TYPES[0];
  let r = Math.random() * total;
  for (const [m, w] of entries) { if ((r -= w) <= 0) return m; }
  return MOB_TYPES[0];
}

// 起始装备（非调试模式）：主槽 = 4 张 common Basic + 1 张 common Rose；
// 背包里天然只留 1 张 common Basic（其余卡全部移除，想拿就靠打怪掉落）。
const starterKeyOf = (slug, fallback) => {
  const t = PETAL_TYPES.find((p) => p.slug === slug);
  return t ? t.key : fallback;
};
const STARTER_BASIC_KEY = starterKeyOf('basic', PETAL_TYPES[0] ? PETAL_TYPES[0].key : 'p1');
const STARTER_ROSE_KEY = starterKeyOf('rose', null);
// 起手装备：槽里 4 张 Basic + 1 张 Rose（装满 5 格），第 5 张 Basic 在背包里
//（= STARTER_INV_KEY，见下）。【唯一口径】：客户端 Game._resetPlayer 与服务端
// LocalServer._starterSlots 都读它，以前两处各写一个 4，改数量必须记得改两边。
const STARTER_BASIC_N = (_GP.starter && _GP.starter.basicN) || 4;
// 背包初始库存的唯一一张卡（键 = type.key|rarity，与 ui.js 的 _gc 一致）
const STARTER_INV_KEY = STARTER_BASIC_KEY + '|common';

// ---------------- 生物生成（地图自带生成区） ----------------
// garden.tmj 的 mobs / mobs2 对象层就是官方生成区：每个 spawn_mobs 对象带
//   polygon(范围) + difficulty(难度) + density(密度) + mobs(物种权重串)。
// 但 mobs 里像 "garden" 这样的项是【组名】，组成员在 florr 的服务端配置里，
// 地图文件内并不包含 —— 所以这里按公开组成登记一张组表。
// 只登记"已完整实现（渲染/掉落/AI）"的物种；以后加物种只需往数组里加 slug。
// 组内成员写成 [slug, 组内权重]；权重只在组内比较，外层 ":w" 会再乘上来。
// 用户口径：Ant Hole 是【全图物种】—— 它和瓢虫/蜜蜂一样参与 garden 组的轮盘，
// 不是蚂蚁区专属。所以它必须在组表里，而不是只靠某一个生成区里那一条 ant_hole:0.05。
// 权重 0.05 = 与地图里那条专属权重同口径：全图 garden 区合计约 1500 只时，
// 期望 7~8 个蚁穴（各区 0.5% 概率），分散而不是扎堆。
const MOB_GROUPS = _GM.groups;

// 全图附加权重：不管区里写了什么物种，轮盘上都【再加】这一份。
// 【按地图分表】：以前这里是一张全局表，结果蚁丘（ant_hill）也长出了蒲公英和额外的蚁穴 ——
// 蒲公英只属于 garden，蚁丘里出现它是数据错误（用户实测反馈）。以后新地图想加什么，
// 就在自己那一栏里写，不许影响别人。
//
// 数值口径 = 石头（rock）在 garden 组里的基准权重 0.5：
//   · ant_hole  += 0.4 × 0.5 = 0.2   （蚁穴）
//   · dandelion += 1.0 × 0.5 = 0.5   （蒲公英，与石头等权）
// 只作用于"确实会刷怪的区"（_noSpawn 区仍然不刷）。
const SPAWN_ROCK_WEIGHT = _GM.spawnRockWeight;
const SPAWN_GLOBAL_BONUS = _GM.spawnGlobalBonus;

// 按地图的【权重缩放】：在挑选物种时乘上去，不碰地图数据本身。
// tmj 是 Tiled 导出的资产，重新导出会把改动覆盖掉；而"某张图里某个物种
// 刷得太多"是纯数值调整，放这里一处就能看全，也不用去改 16 个生成区。
//   · ant_hill 的蚁后在 16 个区里写着 ant_queen:1（同区 worm 只有 0.3），
//     实测全图刷出 35~57 只蚁后 —— 蚁后是精英单位，不该满地爬。
//   注意键必须是【正式 slug】(queen_ant)，不是生成表里的写法(ant_queen)：
//   解析时会经 MOB_SPAWN_ALIASES 归一。
const SPAWN_WEIGHT_SCALE = _GM.spawnWeightScale;

// 按地图的【存活上限】：某些区里蚁后是唯一【已实装】的物种（worm 还没做），
// 轮盘退化成 100% 蚁后 —— 这时"权重 ×0.1"根本不起作用（只有一个候选，缩多少都还是它）。
// 上限按"这张图上这个物种总共允许多少只"算。
// 【蚁后已改为"每区 1 只"】（见 MOB_TRAITS.queen_ant.uniquePerZone）：
// 那是正确机制，全图总数 = 写了它的区数（ant_hill 16 个），不再用这张表压。
// 这张表保留给"某张图上某个物种总数就是不能太多"的其它情况。
const SPAWN_ALIVE_CAP = _GM.spawnAliveCap;

// 把全图附加权重并进某个区的物种表（已有该物种就加权重，没有就追加一条）。
function applySpawnBonus(list, mapName) {
  if (!list) return list;
  const table = SPAWN_GLOBAL_BONUS[mapName];
  if (!table) return list;                    // 这张图没有附加物种
  for (const slug in table) {
    const add = table[slug];
    if (!(add > 0)) continue;
    const t = MOB_TYPES.find((m) => m.slug === slug);
    if (!t) continue;
    const it = list.find((x) => x.type === t);
    if (it) it.weight += add;
    else list.push({ type: t, weight: add });
  }
  return list;
}

// 按地图缩放某些物种的权重（乘，不是加；缩到 0 就等于这张图不刷它）
function applySpawnScale(list, mapName) {
  if (!list) return list;
  const table = SPAWN_WEIGHT_SCALE[mapName];
  if (!table) return list;
  for (const it of list) {
    const k = it && it.type && table[it.type.slug];
    if (k > 0 && k !== 1) it.weight *= k;
  }
  return list;
}

// 兜底物种（生成区解析不出任何有效物种时使用）
const DEFAULT_SPAWN_SLUG = _GM.defaultSpawn;

// 难度 -> 稀有度。difficulty 由地图生成区提供（实测 -5 ~ 75）：
// 每个稀有度有一个"门槛"，难度超过门槛越多，掷中的概率越接近 1（S 型曲线）。
// 所以出生区(-5~0)几乎只有 common/unusual，高难区才会有 legendary 以上。
const RARITY_DIFF_THRESHOLD = _GR.rarityDiffThreshold;   // unusual..super 的门槛
function rollMobRarityByDifficulty(diff) {
  const d = isFinite(diff) ? diff : 0;
  let idx = 0;
  for (let r = 0; r < RARITY_DIFF_THRESHOLD.length; r++) {
    const p = 1 / (1 + Math.exp(-(d - RARITY_DIFF_THRESHOLD[r]) / 6));
    if (Math.random() >= p) break;
    idx = r + 1;
  }
  return RARITY_ORDER[Math.min(idx, RARITY_ORDER.length - 1)];
}

// ---------------- 生物衰减值 / 环境幸运值（Clover） ----------------
// 规则（用户口径）：每个【自然生成】的生物出生时，按所在位置的环境幸运值 L 调整稀有度。
//   L = -0.6（默认）-> 60% 概率降一级（这就是"生物衰减 60%"的数值体现）；
//   L = 1.3 -> 必定升一级，另有 30% 概率再升一级；L = 3.5 -> 必定升三级，另有 50% 升四级。
// 统一公式：shift = sign(L) × (floor(|L|) + (rand < frac(|L|) ? 1 : 0))。
// 上限给 4.0（超过按 4.0 取）；自然生成永远不可能到 Eternal（封顶 super）。
const LUCK_BASE = _GR.luck.base;
const LUCK_MAX = _GR.luck.max;
const LUCK_MAX_RARITY = _GR.luck.maxRarity;
// Clover 抬高环境幸运值的半径（px，圆心 = 玩家）
const CLOVER_LUCK_R = _GR.luck.cloverR;

function luckRarityShift(luck) {
  const L = Math.min(isFinite(luck) ? luck : 0, LUCK_MAX);
  const a = Math.abs(L);
  const whole = Math.floor(a);
  const frac = a - whole;
  const dir = L < 0 ? -1 : 1;
  return dir * (whole + (Math.random() < frac ? 1 : 0));
}

// 把一次掷骰结果按环境幸运值调整；结果钳在 [common, LUCK_MAX_RARITY]。
function applyLuckToRarity(rarity, luck) {
  const i0 = RARITY_ORDER.indexOf(rarity);
  if (i0 < 0) return rarity;
  const cap = RARITY_ORDER.indexOf(LUCK_MAX_RARITY);
  const i = Math.max(0, Math.min(cap, i0 + luckRarityShift(luck)));
  return RARITY_ORDER[i];
}

// 解析生成区的 mobs 权重串："rock:0.25;\nant_soldier:1;\ngarden:1;"
//   · "名字:权重" -> 权重（省略按 1）
//   · 纯组名 -> 展开 MOB_GROUPS
// 返回 [{ type, weight }]（只保留 registry 里真实存在的生物）
// 只有"行为已完整实现"的物种才参与地图生成。地图里的 dandelion 是花瓣（不是生物），
// 会被跳过并在控制台提示一次；蚂蚁全家（ant_hole / queen_ant / ant_egg / soldier_ant /
// worker_ant / baby_ant）与障碍型 Rock 都已收录。
// 蜈蚣 slug = registry 英文名小写转下划线："Centipede" -> "centipede"（id 12）
const SPAWNABLE_MOB_SLUGS = new Set(_GM.spawnable);

// 地图（官方导出的 .tmj）里的名字 → 物种 slug。
// 兵蚁在 TMJ 里的旧写法是 ant_soldier（"兵蚁"词序），而官方英文名是 Soldier Ant（slug = soldier_ant），
// 两者指的是同一只生物。没有这张表，生成表里的 ant_soldier 会被当成"未实装物种"静默跳过。
const MOB_SPAWN_ALIASES = _GM.spawnAliases;

// 未实装物种的提示（每个 slug 只提示一次）：地图表里有、场上却没有，
// 过去只能靠人猜 —— 现在打开控制台就能看到到底跳过了什么。
const _spawnSkipWarned = new Set();

function parseSpawnMobs(str) {
  const out = [];
  const push = (slug, w) => {
    if (!(w > 0)) return;                 // 显式写 0 = 关掉这个物种（组内也一样）
    if (!SPAWNABLE_MOB_SLUGS.has(slug)) {
      // 【没实装的生物不生成，但权重原样保留】：不把它从轮盘里删掉，而是留一个
      // type=null 的"空槽"（weight 仍是原权重）。轮盘按原权重抽取，命中空槽就什么都不生成。
      // 这样已实装物种之间的相对权重、以及它们在该区的出现概率都不会被改变
      // （该有的时候没有，而不是让别的物种顶替它）。
      if (!_spawnSkipWarned.has(slug)) {
        _spawnSkipWarned.add(slug);
        console.info('[spawn] 生成表里的 "' + slug + '" 尚未实装（或不是生物），保留权重但不会生成');
      }
      out.push({ type: null, weight: w, missing: slug });
      return;
    }
    const t = MOB_TYPES.find((m) => m.slug === slug);
    if (!t) { out.push({ type: null, weight: w, missing: slug }); return; }
    out.push({ type: t, weight: w });
  };
  for (const rawLine of String(str || '').split(/[;\n]+/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const ci = line.indexOf(':');
    const raw = (ci >= 0 ? line.slice(0, ci) : line).trim().toLowerCase().replace(/ /g, '_');
    const slug = MOB_SPAWN_ALIASES[raw] || raw;
    // 权重：省略 = 1；显式写数字就用它（0 表示禁用）。
    // 旧写法 `parseFloat(x) || 1` 会把 :0 吞成 1 —— 写 0 反而变成正权重。
    let w = 1;
    if (ci >= 0) {
      const v = parseFloat(line.slice(ci + 1));
      w = Number.isFinite(v) ? Math.max(0, v) : 1;
    }
    if (MOB_GROUPS[slug]) {
      for (const g of MOB_GROUPS[slug]) push(g[0], w * (g[1] || 1));
      continue;
    }
    push(slug, w);
  }
  return out;
}
