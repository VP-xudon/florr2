// net/spawn.js — 生物生成（LocalServer 的 mixin）
//
// 覆盖：区域人口目标 -> 选物种 -> 取落点 -> 建实体 -> 初始化铺满 -> 结构型保底。
// 全是"读地图生成表 + 往权威世界加实体"的逻辑，没有自己的成员；
// 挂到 LocalServer.prototype 上，方法体里的 this 仍然是服务器实例。
// 新增/修改生成规则只改这个文件（别再往 server.js 里加 spawn* / zone* 方法）。

const SpawnSystem = {
// ---------------- 生物生成（按地图生成表，服务端全局管理） ----------------
// 生成表是【地图/服务端数据】，不围绕玩家转：
//   · 每个 spawn_mobs 区有自己的目标数量 = 面积(格) × density × SPAWN_PER_TILE（单区封顶）
//   · 全图总和超过 GLOBAL_MAX_MOBS 时按比例缩减（保持各区相对比例）
//   · /init <map> 一次性把全图补到目标；之后每 SPAWN_INTERVAL 秒补最缺的那一只
//   · 稀有度由该区 difficulty 决定；位置在区多边形内随机（不挑玩家附近）
//   · 远处生物休眠（只保留位置，不跑 AI），所以全图人口不等于全图负载
aliveMobs() {
  let n = 0;
  for (const m of this.ents) if (!m.dead && !m.isSubEntity) n++;
  return n;
},

_zoneCount(zone) {
  let n = 0;
  for (const m of this.ents) if (!m.dead && m.spawnZone === zone) n++;
  return n;
},

// 生成表 -> Map(zone -> 目标数量)；总和超过全局上限时等比缩减。
// 【密度口径：只按"总只数"算】—— 每个区只算一个总数，物种用权重【挑】（见 _pickSpawnType），
// 一次生成只出一条。所以一个区里写 1 个物种还是 10 个物种，总密度完全一样，
// 只是构成比例不同。以后扩表也不会把密度顶飞。
zoneTargets() {
  const zones = (this.map && this.map.spawnZones) || [];
  const raw = [];
  let sum = 0;
  for (const z of zones) {
    const list = parseSpawnMobs(z.mobs);
    const impl = list.filter((it) => it && it.type);
    // 生成表里写的全是我们还没实现的物种/组（如 desert / cactus / termite_mound）：
    // 这个区不参与人口分配，也不会退回默认物种（否则空区里会长出瓢虫）。
    if (z._noSpawn === undefined) {
      z._noSpawn = !!String(z.mobs || '').trim() && impl.length === 0;
    }
    if (z._noSpawn) continue;
    const tiles = z.area / (GARDEN_TILE * GARDEN_TILE);
    let want = Math.round(tiles * z.density * SPAWN_PER_TILE);
    // 【每区唯一的物种会把目标"压死"】：ant_hill 里有 16 个区只写了 ant_queen:1;，
    // 按密度算目标是 3~7 只，但那个区永远只可能有 1 只蚁后。
    // 不在这里压下来的话，bootFill 会永远判"还没铺满"（have 永远 < want），
    // 于是这张图永远交不回常规维持逻辑，表现就是"新图人口卡在半路"。
    // 只在该区【全是】唯一物种时才压；还有普通物种的区照常按密度铺。
    let uniq = 0, plain = 0, wAll = 0, wImpl = 0;
    for (const it of list) {
      const w = it.weight || 0;
      wAll += w;
      if (it.type) {
        wImpl += w;
        if (it.type.uniquePerZone) uniq++;
        else plain++;
      }
    }
    if (uniq > 0 && plain === 0) {
      want = Math.min(want, uniq);
    } else if (wAll > 0 && wImpl < wAll) {
      // 未实装物种在轮盘里占着空槽（该有的时候没有）：本区实际能生成的数量
      // = 原目标 × 已实装权重占比 —— 保持官方期望密度，不让剩下的物种填满空位。
      want = Math.round(want * (wImpl / wAll));
    }
    want = clamp(want, 0, PER_ZONE_MAX);
    if (want <= 0) continue;
    raw.push([z, want]);
    sum += want;
  }
  const out = new Map();
  const k = (sum > GLOBAL_MAX_MOBS) ? (GLOBAL_MAX_MOBS / sum) : 1;
  let total = 0;
  for (const [z, want] of raw) {
    const v = (k === 1) ? want : Math.round(want * k);
    out.set(z, v);
    total += v;
  }
  return { map: out, total };
},

// 从该区的物种权重里【挑一个】—— 注意不是"每个物种各生成一批"，
// 否则密度会随物种数量线性膨胀（这正是要保持不变的东西）。
_pickSpawnType(zone) {
  if (zone && zone._noSpawn) return null;      // 全是不存在的物种：这个区不刷怪
  const list = zone ? parseSpawnMobs(zone.mobs) : [];
  if (!list.length) {
    const t = mobTypeOf(DEFAULT_SPAWN_SLUG) || MOB_TYPES[0] || null;
    return t ? { type: t, weight: 1 } : null;
  }
  // 全图附加权重（蚁穴 / 蒲公英）+ 按地图的权重缩放（蚁后）：见 data.js。
  // 两者都【按地图】生效 —— 蒲公英只属于 garden，蚁丘里不该出现。
  const mapName = (this.map && this.map.name) || '';
  if (typeof applySpawnBonus === 'function') applySpawnBonus(list, mapName);
  if (typeof applySpawnScale === 'function') applySpawnScale(list, mapName);
  // 【每区唯一的物种】先剔掉：这个区已经有一只活着（蚁后），就不能再抽到它。
  // 必须在加权轮盘之前过滤 —— 过滤之后只剩别的物种，轮盘才会把权重让给它们；
  // 全被剔光就返回 null，调用方记冷却（否则这个区会以"缺口最大"的身份一直霸占预算）。
  if (zone) {
    for (let i = list.length - 1; i >= 0; i--) {
      const t = list[i] && list[i].type;
      if (t && t.uniquePerZone && this._zoneUniqueCapped(t, zone)) list.splice(i, 1);
    }
    if (!list.length) return null;
  }
  let total = 0;
  for (const it of list) total += it.weight;
  let r = Math.random() * total;
  let picked = list[list.length - 1];
  for (const it of list) { if ((r -= it.weight) <= 0) { picked = it; break; } }
  // 命中"未实装"空槽（type=null）：保留原权重与概率 —— 本次什么都不生成（该有的时候没有）
  if (!picked || !picked.type) return picked || null;
  // 存活上限：这张图上这个物种已经够多了 —— 本轮不补。
  // 返回 null 的调用方（_spawnInZone）会给这个区记一个冷却，否则它会以
  // "缺口最大"的身份一直霸占生成预算，把别的区饿死。
  if (this._spawnCapped(picked.type.slug)) return null;
  return picked;
},

// 这张图上某个物种是否已经到存活上限（见 data.js 的 SPAWN_ALIVE_CAP）。
// 没有配置上限的物种直接 false，不扫 ents。
_spawnCapped(slug) {
  const t = SPAWN_ALIVE_CAP[this.map && this.map.name];
  const cap = t && t[slug];
  if (!cap) return false;
  let n = 0;
  for (const m of this.ents) {
    if (!m.dead && m.type && m.type.slug === slug) n++;
    if (n >= cap) return true;
  }
  return false;
},

// 生成区的阵营：写了 team 就用它（garden 的 mobs2 机械区 = 2），没写 = 野生(1)。
_zoneFaction(zone) {
  const t = zone && zone.team;
  return (typeof t === 'number' && t > 0) ? t : FACTION.WILD;
},

// 【每区唯一的物种】该区是不是已经有一只了（蚁后）。
// 观测标的是【生物】不是区域：靠 m.spawnZone 记录它出生的区，这个字段永不改变，
// 所以蚁后游荡出区、甚至跑到地图另一头，仍然算它那个区的"那一只"，
// 只有它死了该区才会再生成 —— 这正是用户要的语义。
_zoneUniqueCapped(type, zone) {
  if (!type || !type.uniquePerZone || !zone) return false;
  for (const m of this.ents) {
    if (!m.dead && !m.isSubEntity && m.type === type && m.spawnZone === zone) return true;
  }
  return false;
},

// 生成成功后的【区级冷却】= 生成表的 extra_spawn_delay（秒）。
// 语义（用户口径）：该区每生成一只之后，要比基础节奏再等这么久才能再生成一只；
// 填得很大就等于"稀有怪"，玩家得守更久才可能刷出来。
// 【初始铺满阶段不适用】：否则一张图要花 N 分钟才长满，开服就是空图。
_zoneAfterSpawn(zone) {
  if (!zone || !this._inited) return;
  const d = zone.extraSpawnDelay || 0;
  if (d > 0) zone.nextTry = (this.t || 0) + d;
},

// 在指定区里取一个生成点（全区随机；不落在任何玩家 180px 内，避免刷脸）
// 尝试次数刻意压小：取不到点说明这个区全是墙（地图里确实有这样的区），
// 由 _spawnInZone 记冷却，避免每 0.1s 重试几万次采样。
_zoneSpawnPoint(zone) {
  const near = (x, y) => {
    for (const s of this.sessions.values()) {
      const p = s.player;
      if (p && !p.dead && dist(x, y, p.x, p.y) <= 180) return true;
    }
    return false;
  };
  let first = null;
  for (let i = 0; i < 8; i++) {
    const pos = this.map.randomPointInZone
      ? this.map.randomPointInZone(zone)
      : null;
    if (!pos) continue;
    // 减速瓦片是生物的禁区：不在这里生成（玩家能进，生物不能进/不能站）
    if (this.map.mobBlockedAt && this.map.mobBlockedAt(pos[0], pos[1], 24)) continue;
    if (!first) first = pos;
    if (!near(pos[0], pos[1])) return pos;
  }
  // 退而求其次的那个点也必须是"生物站得住"的
  if (first && this.map.mobBlockedAt && this.map.mobBlockedAt(first[0], first[1], 24)) return null;
  // 8 次都落在玩家 180px 内（人就站在这个区的中间）：退而求其次也要生成，
  // 否则这个区会白白进入 5s 冷却，越打越空。
  return first;
},

// 自然生成的稀有度：难度掷骰 -> 按环境幸运值升/降级 -> 封顶 super（Eternal 永不自然生成）
_rollSpawnRarity(x, y, diff, zone) {
  let rarity;
  if (zone && Number.isFinite(zone.forceRarity)) {
    // 官方生成区属性 force_rarity：直接指定稀有度序号（0=common … 8=eternal）
    rarity = RARITY_ORDER[Math.max(0, Math.min(RARITY_ORDER.length - 1, zone.forceRarity | 0))];
  } else {
    rarity = applyLuckToRarity(rollMobRarityByDifficulty(diff), this._ambientLuck(x, y));
  }
  if (zone && zone.maxRarity) {
    // 官方生成区属性 max_rarity：稀有度上限（如 rare / unusual）
    const cap = RARITY_ORDER.indexOf(String(zone.maxRarity).toLowerCase());
    const cur = RARITY_ORDER.indexOf(rarity);
    if (cap >= 0 && cur > cap) rarity = RARITY_ORDER[cap];
  }
  return rarity;
},

// "这个点放得下这只生物吗" —— 【自然生成贴墙判定的唯一入口】（与移动同一口径）：
//   · mobBlockedAt：减速瓦片对生物来说就是墙；
//   · canStandAt：点本身及其半径内不压墙（含瓦片碰撞多边形），比只看一个点准确。
// 半径用 min(r, 1 格行走上限)：轮廓没建好时 r 是视觉外接半径，会大出一大截。
_canSpawnAt(x, y, r) {
  const map = this.map;
  if (!map) return true;
  const rad = Math.max(2, Math.min(r || 24, MOB_WALK_LIMIT_R));
  if (map.mobBlockedAt && map.mobBlockedAt(x, y, rad)) return false;
  if (typeof map.canStandAt === 'function') return map.canStandAt(x, y, rad);
  if (map.solidAtPoint && map.solidAtPoint(x, y)) return false;
  return true;
},

// 在某个区里生成一只（内部用）。forcedType = 结构型保底时强制指定物种。
_spawnInZone(zone, forcedType) {
  const pick = forcedType ? { type: forcedType, weight: 1 } : this._pickSpawnType(zone);
  if (!pick || !pick.type) {
    // 抽不出物种 = 命中了"未实装"空槽（该有的时候没有），或者命中的物种已经到存活上限。
    // 上限给 3s 冷却：zoneTargets 的 want 不会因为上限而变小，不给冷却的话
    // 它会一直以"缺口最大"的身份被 spawnOne 选中，白吃生成预算、把别的区饿死。
    // 空槽只给很短的冷却：这是正常的概率结果，不该把整区的生成节奏拖慢。
    if (zone && !forcedType) zone.nextTry = (this.t || 0) + ((pick && pick.missing) ? 0.2 : 3);
    return false;
  }
  // 保底路径（forcedType）绕过了轮盘，所以"每区唯一"要在这里再判一次，
  // 否则结构型保底会给同一个区刷出第二只蚁后。
  if (forcedType && this._zoneUniqueCapped(forcedType, zone)) return false;
  // 落点重试（最多 4 次）：单点失败就换点。
  // 只失败一次就给整区记 2s 冷却，会让"大半径生物 + 窄区"永远刷不满（密度极小的根因）。
  let gotPoint = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    const pos = this._zoneSpawnPoint(zone);
    if (!pos) break;                       // 真的取不到可站立的点
    gotPoint = true;
    const rarity = this._rollSpawnRarity(pos[0], pos[1], zone ? zone.difficulty : 0, zone);
    // 多节生物（蜈蚣）：一次生成【一整条】，而不是一只（尾部压墙会就地截断）
    if (isSegmentMob(pick.type)) {
      if (this._spawnChain(pick.type, pos[0], pos[1], rarity, zone) > 0) {
        this._zoneAfterSpawn(zone);
        return true;
      }
      continue;
    }
    const m = new Mob(pick.type, pos[0], pos[1], 1, rarity);
    m.x = pos[0]; m.y = pos[1];
    // 轮廓先建：贴墙判定要用【真实碰撞半径】（walkR），不能拿视觉外接半径去判。
    m._ensureShape();
    if (!this._canSpawnAt(pos[0], pos[1], m.r)) continue;
    m.spawnZone = zone || null;
    m.faction = this._zoneFaction(zone);      // 生成区的 team -> 阵营（省略 = 野生）
    m.netId = this.nextEntityId();
    this._addEnt(m);
    this._announceBossSpawn(m);          // super / eternal 才真的播（内部判）
    this._zoneAfterSpawn(zone);          // extra_spawn_delay：这个区下次再等 N 秒
    return true;
  }
  // 取不到点 = 整块是墙（5s）；只是落点站不住 = 2s 后换点再试
  if (zone) zone.nextTry = (this.t || 0) + (gotPoint ? 2 : 5);
  return false;
},

// 多节生物（蜈蚣）：一次生成【一整条】——
//   · 节数按稀有度【递减】（数据表 MOB_TRAITS.centipede.segCount）：
//     common 8~15 -> … -> super / eternal 3~5（越高等级越短）
//   · 【自然生成】只有 common 才有 0.3% 概率长成超长个体（45~60 节）
//   · /summon 可以显式指定 mode：'long'（强制超长，任意稀有度）/ 'normal'（强制普通）
//   · 只有【头节】带触角（12_h.svg），其余节是身体（12_b.svg）
//   · 每一节都是【独立实体】：各自血量、各自结算碰撞与伤害（像多个生物黏在一起）
//   · 链只决定"谁跟着谁"：_lead 为 null 的那节就是【头】，跑自己的 AI 驱动它后面那整段；
//     前节一死，后节的 _lead 自动置空 -> 分裂成多段，每段由自己最前一节的 AI 控制
//     （不管那节有没有触角）。
//   · 超长个体（chainLong）的每一节额外带一套【隐藏掉落】，不写进掉落表、不显示在生物信息栏。
//   · 【绝不生成在墙体内】：某一节要落的位置压墙，就在那里直接截断（后面的节不再生成）；
//     头节本身就在墙里则整条不生成（返回 0）。
_spawnChain(type, x, y, rarity, zone, mode) {
  const huge = (mode === 'long')
    || (mode !== 'normal' && type.hugeChain === true && rarity === 'common' && Math.random() < 0.003);
  // 节数按稀有度递减：区间闭合，均匀过渡（common 平均 11.5 -> super/eternal 平均 4）。
  const sc = (type.segCount && type.segCount[rarity]) || null;
  const nBase = sc
    ? (sc[0] + Math.floor(Math.random() * (sc[1] - sc[0] + 1)))
    : (8 + Math.floor(Math.random() * 8));
  const n = huge ? (45 + Math.floor(Math.random() * 16)) : nBase;
  const a = Math.random() * TAU;                        // 头的朝向（前进方向）
  const rs = type.rarityStats && type.rarityStats[rarity];
  let prev = null;
  let chainHeadM = null;
  const segs = [];                                     // 本链全部节（用于预置轨迹）
  // 出生摆位：带一点【随机弯曲】—— 每条链随机一个总弯曲角（±23°~±69°），
  // 再按节数均摊到每一节，所以有的个体几乎笔直、有的明显盘着。
  // 弯曲量是总角度而不是每节固定角：后者会让长链的总弯曲随节数线性放大。
  const bendTotal = rand(0.4, 1.2) * (Math.random() < 0.5 ? -1 : 1);
  const CURVE = (n > 1) ? bendTotal / (n - 1) : 0;     // 相邻两节之间的转角(rad)
  let px = x, py = y, dir = a + Math.PI;               // dir = 由头指向尾的方向
  for (let i = 0; i < n; i++) {
    const m = new Mob(type, x, y, 1, rarity);
    m.netId = this.nextEntityId();
    m.spawnZone = zone || null;
    m.faction = this._zoneFaction(zone);      // 整条链同一个阵营
    m.segIdx = i;
    m.chainLong = huge;                                // 超长个体：每节都带隐藏掉落
    m.isHeadSeg = (i === 0);                           // 只有头节带触角
    // 链节贴图：数据表 chainArt 声明（Leech = 34）；缺省走蜈蚣的 12_h / 12_b
    const ca = type.chainArt;
    m.artSvg = ca ? (m.isHeadSeg ? ca.head : ca.body) : (m.isHeadSeg ? '12_h' : '12_b');
    if (i === 0) chainHeadM = m;
    m.chainHead = chainHeadM;                          // 共享血量链的链头（Leech）
    m.chainShared = !!type.sharedHealth;
    // 名牌模式【生成时定死】：只有最初那个带触角的头节用经典名牌，其余节一律主角血条模式。
    // 之后即使某一节因被打断而升为一段的头，也保持它出生时的模式（不再变回经典名牌）。
    m.plateStyle = m.isHeadSeg ? 'classic' : 'player';
    // 经验在链生成完之后按【实际节数】均分（见下方 segs 循环）——
    // 贴墙截断会少几节，按设计节数分会让整条的经验对不上表。
    // 碰撞轮廓先建（能建就建）：节间距用的是轮廓的 rMean，
    // 不能让出生摆位继续拿"视觉半径的一半"当间距（那比真实半径大 20%+，一节一节全散开）。
    m._ensureShape();
    // 沿弧推进到本节的位置：间距与 _solveChains【同一口径】（_chainRad 之和，GLUE = 1.0）。
    // 必须"先按 gap(prev, m) 走一步，再落位"，否则第二节会落在头的位置上。
    if (prev) {
      const sp = this._chainGap(prev, m);
      px += Math.cos(dir) * sp;
      py += Math.sin(dir) * sp;
      dir += CURVE;
    }
    // 【压墙就截断】：这一节要落的位置站不住（墙 / 减速瓦片），就此收尾 ——
    // 后面的体节不再生成，链保持"头到尾完整"，不会有一条尾巴插在墙里。
    if (!this._canSpawnAt(px, py, m.r)) break;
    m.x = px; m.y = py;
    // 【朝向必须显式给】：Mob 构造里是随机 facing。不设的话头会"歪着"长在身体上
    // （身体沿固定方向铺开、头却朝任意方向）—— 这就是看起来"头部分离"的原因。
    // 朝向 = 朝向前方（头），即 dir 的反方向。
    m.facing = dir + Math.PI;
    m._lead = prev;                                    // 前一节（null = 自己是头）
    // 链锚点：醒/睡按【整条链】判定（见 _isAwake），所有节都指向同一个头。
    m._head = prev ? prev._head : m;
    // 被粘合的节不跑自己的 AI/移动：位置与朝向只由 _solveChains 刚性解算。
    m._chainLocked = !!prev;
    if (prev) prev._next = m;                          // 后一节（用于刚性粘合解算）
    this._addEnt(m);
    segs.push(m);
    prev = m;
  }
  // 头节就落在墙里：整条不生成（一个实体都不留）
  if (!segs.length) return 0;
  // 经验按【实际生成的节数】均分：打完整条合计 = 表里给的 XP Reward
  // （不做均分的话 8~60 节会翻好几倍；按设计节数分则在截断后偏低）。
  if (rs && rs.exp) {
    const each = Math.max(1, Math.round(rs.exp / segs.length));
    for (const sm of segs) sm.exp = each;
  }
  // 生成播报：整条链只播一次，且只认【头节】（其余节在 _announceBossSpawn 里也会被挡掉）
  this._announceBossSpawn(segs[0]);

  // 【预置轨迹】：_solveChains 是按"沿头走过的弧长倒退"摆放每一节的。
  // 若轨迹从空开始，尾节需要的弧长远大于头在最初几秒内走过的距离 ->
  // _trailAt 只能一路外推 -> 所有节落在同一条直线上 -> 看起来就是【整条平移】。
  // 这里先按各节的真实（弧形）位置铺一遍，再沿同一弧度继续延长，
  // 保证第一帧起所有节的弧长都有解；之后随头的移动逐步被真实路径替换。
  const head = segs[0];
  if (head) {
    const tr = [];
    for (const sm of segs) tr.push({ x: sm.x, y: sm.y });   // tr[0] = 头
    let ex = tr.length ? tr[tr.length - 1].x : x;
    let ey = tr.length ? tr[tr.length - 1].y : y;
    let ed = dir;                                       // 接着最后一节的切线继续
    for (let k = 0; k < 120; k++) {                     // 约 960px，足够覆盖整链
      ex += Math.cos(ed) * 8;
      ey += Math.sin(ed) * 8;
      ed += CURVE * 0.6;
      tr.push({ x: ex, y: ey });
    }
    head._trail = tr;
    // 整条链的总长：醒/睡判定的唤醒余量（链尾进视野时，链头也要醒过来驱动解算）。
    head._chainLen = this._chainLenOf(head);
    // 【首次摆位】：出生时素材可能还没加载（rMean 算不出来），间距只能按视觉半径估，
    // 于是远处的链会一直"一节一节散着"，直到玩家走近、链头进入视野才被一次性收拢。
    // 这里把它挂进待摆位表：素材一就绪就按 _solveChain 的同一套口径重新摆一次（见 _settleChains）。
    head._chainSettled = false;
    (this._chainSettle || (this._chainSettle = [])).push(head);
  }
  return segs.length;
},

// /init <map>：按生成表把全图一次性补到目标数量。
// 返回 { ok, spawned, total } 供指令回显；不 ok 时附原因键。
initMap(mapName) {
  if (!this.map) return { ok: false, err: 'Chat/Command/init/NoMap' };
  const name = String(this.map.name || '').toLowerCase();
  if (mapName && name && String(mapName).toLowerCase() !== name) {
    return { ok: false, err: 'Chat/Command/init/BadMap', cur: this.map.name };
  }
  const { map: targets, total } = this.zoneTargets();
  // 一次性统计各区现存数量，后面用计数器推进 —— 否则 550 只 × 41 区 × 每轮回查会非常慢
  const counts = new Map();
  for (const zone of targets.keys()) counts.set(zone, this._zoneCount(zone));
  let alive = this.aliveMobs();
  let spawned = 0, guard = 0;
  // 按缺口从大到小补，避免小区域的最后几只被上限挡住
  const order = [...targets.entries()].sort((a, b) => (b[1] - counts.get(b[0])) - (a[1] - counts.get(a[0])));
  let progress = true;
  const now = this.t || 0;
  while (progress && guard++ < 400) {
    progress = false;
    for (const [zone, want] of order) {
      if (alive >= GLOBAL_MAX_MOBS) break;
      if (counts.get(zone) >= want) continue;
      if (zone.nextTry && zone.nextTry > now) continue;    // 整块是墙的区：冷却中
      if (this._spawnInZone(zone)) {
        spawned++; alive++; progress = true;
        counts.set(zone, counts.get(zone) + 1);
      }
    }
  }
  // 第二轮：初始化期间记上的冷却（`now` 是固定值，冷却在整个 init 内都不会过期）
  // 会把一些区永久挡在外面 —— 清掉冷却后逐区补满，避免"个别区域密度极小"。
  for (const [zone, want] of order) {
    if (counts.get(zone) >= want) continue;
    if (alive >= GLOBAL_MAX_MOBS) break;
    zone.nextTry = 0;
    let fails = 0;
    while (counts.get(zone) < want && fails < 3) {
      if (this._spawnInZone(zone)) {
        spawned++; alive++; progress = true;
        counts.set(zone, counts.get(zone) + 1);
        fails = 0;
      } else {
        fails++;
      }
    }
  }
  // 结构型物种的【全图保底】（蚁穴）：正常路径已经按权重随机过一轮，
  // 这里只兜住"一整局一个都没随机到"的极小概率。
  this._ensureStructureSpawns();
  this.spawnT = 0;
  this._inited = true;
  console.info('[spawn] init ' + (this.map.name || 'map') + ': spawned ' + spawned +
    ' (target ' + total + '), alive=' + alive);
  // 物种构成快照（只打一次）：一眼能看出"生成表里有的物种是不是真的都刷出来了"。
  // 以前跳过的物种是完全静默的，只能靠人去地图里找。
  const byType = new Map();
  for (const m of this.ents) {
    if (m.dead || m.isSubEntity || !m.type) continue;
    const slug = m.type.slug || '?';
    byType.set(slug, (byType.get(slug) || 0) + 1);
  }
  const parts = [...byType.entries()].sort((a, b) => b[1] - a[1])
    .map(([slug, n]) => slug + '=' + n);
  console.info('[spawn] population: ' + parts.join(', '));
  return { ok: true, spawned, total };
},

// 结构型物种的全图保底：数据表里的 spawnMin（蚁穴 = 1）表示【整张地图】至少要有几只。
// 注意不是"每个生成区一只" —— 蚁穴平时和其它生物一样参与各区权重轮盘，
// 这里只在"随机结果为空"时补一只，且只在生成表里确实列了它的区里补。
_ensureStructureSpawns() {
  if (!this.map) return;
  const zones = this.map.spawnZones || [];
  for (const type of MOB_TYPES) {
    const min = (type && type.spawnMin) || 0;
    if (min <= 0) continue;
    let alive = 0;
    for (const m of this.ents) {
      if (!m.dead && !m.isSubEntity && m.type === type) alive++;
    }
    if (alive >= min) continue;
    for (const zone of zones) {
      if (!parseSpawnMobs(zone.mobs).some((it) => it.type === type)) continue;
      for (let t = 0; t < 4 && alive < min; t++) {
        if (this._spawnInZone(zone, type)) alive++;
      }
      if (alive >= min) break;
    }
  }
},

// 分帧铺满：每次最多补 budget 只；全部区都达标（或连续空转）返回 true。
// 与 initMap 同一套目标/选点/贴墙判定，只是把 for 循环拆到多个 tick 里。
// 【为什么需要】：一次 initMap 会同步刷 1600 只生物，把整个进程卡住 1~2s。
// 多地图之后那不是"开服慢一点"，而是"所有地图上的人一起掉帧"。
bootFill(budget) {
  if (!this.map) return true;
  const { map: targets } = this.zoneTargets();
  if (!targets.size) return true;
  let alive = this.aliveMobs();
  if (alive >= GLOBAL_MAX_MOBS) return true;
  const counts = new Map();
  for (const m of this.ents) {
    if (m.dead || !m.spawnZone) continue;
    counts.set(m.spawnZone, (counts.get(m.spawnZone) || 0) + 1);
  }
  let n = 0, full = true;
  for (const [zone, want] of targets) {
    const have = counts.get(zone) || 0;
    if (have >= want) continue;
    full = false;
    if (n >= budget) continue;
    if (zone.nextTry && zone.nextTry > (this.t || 0)) continue;
    if (this._spawnInZone(zone)) { n++; alive++; }
  }
  if (full) { this._ensureStructureSpawns(); return true; }
  // 空转兜底：整张图取不到落点（全墙 / 素材还没就绪）时别无限空转
  this._bootIdle = n > 0 ? 0 : (this._bootIdle || 0) + 1;
  return this._bootIdle > 400;
},

// 维持：每秒若干次，挑"缺口最大"的区补 1 只（全图轮转，不偏袒玩家附近）
spawnOne() {
  if (!this.map || !this.sessions.size) return false;
  if (this.aliveMobs() >= GLOBAL_MAX_MOBS) return false;
  const { map: targets } = this.zoneTargets();
  // 单趟统计各区现存数量（避免 "每区都扫一遍 ents" 的 O(区×生物)）
  const counts = new Map();
  for (const m of this.ents) {
    if (m.dead || !m.spawnZone) continue;
    counts.set(m.spawnZone, (counts.get(m.spawnZone) || 0) + 1);
  }
  let bestZone = null, bestGap = 0;
  for (const [zone, want] of targets) {
    if (zone.nextTry && zone.nextTry > (this.t || 0)) continue;   // 冷却中的区（整块是墙）
    const gap = want - (counts.get(zone) || 0);
    if (gap > bestGap) { bestGap = gap; bestZone = zone; }
  }
  if (bestZone) return this._spawnInZone(bestZone);
  // 所有区都达标：不再额外补（★ 不能"玩家附近兜底"，那就是偏袒玩家、会持续超量）。
  // 只有地图本身没有生成区（如简易圆形地图）时，才在玩家周围保底生成。
  if (targets.size > 0) return false;
  const p = this.player;
  if (!p) return false;
  const a = Math.random() * TAU;
  const d = 420 + Math.random() * 480;
  const x = p.x + Math.cos(a) * d, y = p.y + Math.sin(a) * d;
  if (this.map.solidAtPoint && this.map.solidAtPoint(x, y)) return false;
  const pick = this._pickSpawnType(null);
  if (!pick || !pick.type) return false;
  const m = new Mob(pick.type, x, y, 1, this._rollSpawnRarity(x, y, 0));
  m.x = x; m.y = y;
  m._ensureShape();
  // 与区生成同一口径：半径内压墙就不生成（下一帧换个角度再来）。
  if (!this._canSpawnAt(x, y, m.r)) return false;
  m.spawnZone = null;
  m.netId = this.nextEntityId();
  this._addEnt(m);
  return true;
}
};

if (typeof LocalServer !== 'undefined') Object.assign(LocalServer.prototype, SpawnSystem);
