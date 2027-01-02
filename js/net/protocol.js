// net/protocol.js — 传输协议与生成参数（纯数据，可在 Node 中 require）
//
// 快照频率与战斗 tick 频率是同一个数（SNAP_HZ / SNAP_DT），定义在 sim/constants.js，
// 本文件不重复定义 —— 一个节奏只能有一份声明。
'use strict';

// ---- 快照里的表现字段表（服务端 _fillEnts 与客户端 _applySnap 共用这一份）----
// 加一个表现字段 = 在这里加一行，服务端按 get() 取值、客户端按 as/merge 回填，
// 两端都不需要再写一遍"哪个字段叫什么、怎么合并"。
//   get   : (实体) => 值，服务端写快照时调用
//   as    : 客户端视图实体上的字段名
//   merge : 'max'（本地同时在按时间衰减，不能把更亮的覆盖成更暗）/ 'bool'（直接采信）
const FX_FIELDS = {
  hurt: { merge: 'max', as: 'hurtT', get: (m) => m.hurtT || 0 },
  exitT: { merge: 'max', as: 'exitT', get: (m) => m.exitT || 0 },
  ult: { merge: 'bool', as: 'ultActive', get: (m) => (m.ultActive ? 1 : 0) },
};

// ---- 生物快照里【按值省略】的字段（服务端写、客户端补，唯一声明）----
// 这些字段对同一只生物"大部分时间不变"：typeId / rarity / level / maxHp / 贴图 /
// 节序号 / 名牌样式 / 标签 / 阵营 / 召唤物 / 花粉 / 绒球状态位 / 追击 / 死亡 / 血量。
// 服务端每帧跟"上次实际发出去的值"比对，一样就不发；客户端按同一张表用缓存补齐，
// 下游代码看到的字段永远是齐的（见 js/game-snap.js 的 _applySnap）。
//
// 【为什么这份清单必须只有一处】：两端各写一份，加字段时漏一边就会静默出错
//（服务端省了、客户端没补 -> 下游读到 undefined，表现是"血条不见了 / 名字错了"）。
const SNAP_ENT_THIN = ['typeId', 'rarity', 'level', 'maxHp', 'artSvg', 'segIdx',
  'lead', 'chainNext', 'starArms',
  'plateStyle', 'hpBarTag', 'faction', 'isSummon',
  'pollenShot', 'puff', 'chase', 'dead', 'hp'];

// 只在【两边都为空】时才省略的字段：它们的值是"对象引用"，引用稳定但内容会变
//（尾针弹体按母体复用同一个对象），按引用比对会把"内容变了"误判成"没变"。
const SNAP_ENT_THIN_NULL = ['hornetMissile'];

// 表现层状态表（FX_FIELDS）不是标量，按"全零签名"省略：见 server.js 的 thinMobConst。

// ---- 花瓣快照里【按值省略】的字段 ----
// 一片花瓣每帧真正在变的只有位置和速度；hp / 是否脱轨 / 碰撞圆 / 绘制直径 / 自转
// 这些对它整段生命周期都是常量。10 片花瓣 × 每个 12 个常量字段 = 每帧几百字节的纯重复，
// 而且是【每个远端玩家各一份】—— 多人局里这是快照最大的一块。
// 始终下发的只有身份（slot / sub / gen）与位置速度。
const SNAP_PETAL_THIN = ['hp', 'maxHp', 'hurtT', 'dead', 'st', 'sm', 'an', 'cr', 'as', 'sr', 'dr'];

// 花瓣身份键：完整保留槽位、子序号与世代号，避免不同实体共享数值编码。
function petalNetKey(slot, sub, gen) { return slot + '|' + (sub || 0) + '|' + (gen || 0); }

// ---- 快照裁剪半径（服务端下发口径，唯一声明）----
// 【为什么在服务端裁，而不是让客户端收到再丢】
// 全图人口是上千只（garden 满员 2700+），而一个玩家真正看得见的只有一百来只。
// 过去快照是"先全量组装、再在 server.js 里按距离筛掉 96%"——筛是筛了，
// 但组装那一趟 O(全图人口) 的字段拷贝已经付掉了：实测 8 人时组装占快照 CPU 的 73%。
// 现在把判据前移：组装时直接跳过远处个体的完整记录，只把坐标写进 farMobs（F3 小地图全图显示），
// 数量记在 farTotal（F3 人口数）。
//   SNAP_NEAR_MIN：裁剪半径下限（px）。窗口很小 / 客户端还没上报视野时的兜底。
//   SNAP_NEAR_PAD：在客户端上报的视野半径外多留一圈 ——
//     生物要能从视野边缘外"走"进来，而不是贴着边缘凭空出现。
const SNAP_NEAR_MIN = 1400;
const SNAP_NEAR_PAD = 700;

// ---- 生物生成参数（按地图生成表，服务端全局管理） ----
// 【密度口径】所有数值都是"生物总只数"，与物种种类数无关：
// 一个区先算出总目标，再按权重【挑】物种（每次生成只出一条），
// 所以以后往 mobs 串里加多少物种，总密度都不变 —— 只会改变构成比例。
const DENSITY_SCALE = 15.0;         // 整体密度倍率（唯一调参入口：下面三个上限都按它缩放）
const PER_ZONE_MAX = Math.round(6 * DENSITY_SCALE);              // 90：单区目标上限
const SPAWN_PER_TILE = 0.012 * DENSITY_SCALE;                    // 0.18：每格面积贡献的目标数量
const GLOBAL_MAX_MOBS = Math.round(110 * DENSITY_SCALE);         // 1650：全图存活上限
const SPAWN_INTERVAL = 0.1;         // 每 0.1s 补一轮人口（缺口大时一轮多补几只，见 spawnOne）
const SPAWN_BATCH_MAX = 32;         // 单轮最多补几只（全图被清空后也能在几秒内补足）
// ---- 醒/睡半径（AI 计算范围）----
// 不再是"玩家周围一个固定半径"：客户端每帧把【它实际能看到的范围】上报给服务端
// （上行 input.viewR = 视口半对角线，含相机偏移与缩放），服务端按 viewR + PAD 决定谁醒着。
// 于是装了 Antennae 把镜头拉远之后，视野里的生物仍然在跑 AI（过去会僵在原地）。
const MOB_ACTIVE_PAD = 480;         // 视野外多醒一圈：AI 要提前起步，不能"刚进屏才开始动"
const MOB_ACTIVE_MIN = 1200;        // 下限：窗口很小 / 客户端还没上报过视野时的兜底
const MOB_ACTIVE_R = 2200;          // 客户端从未上报视野时的默认半径（等价旧口径）
// 客户端上报视野的【硬上限】。这是安全边界：viewR 是客户端自报的，
// 不钳的话改个数字就能让服务端把全图生物塞进快照（免费透视 + 自我 DoS）。
//
// 但"一刀切 12000"还不够：那等于所有玩家都允许看到 12000 半径，
// 没装触角的人也能报这个数（整改计划 §15.2-5）。所以真正生效的上限是
// 【按这个玩家服务端权威装备算出来的视野】再留一点屏幕余量，见 viewCapOf()。
//   · VIEW_R_BASE = 1920×1200 视口的半对角线（camZoom=1 时看到的半径，≈1132px）；
//   · VIEW_R_SLACK = 相机偏移 / 超宽屏 / 视口圆角的余量；
//   · VIEW_R_MAX = 绝对天花板（Eternal 触角 900% ≈ 11300，再留余量），防浮点炸掉。
const VIEW_R_BASE = 1132;
const VIEW_R_SLACK = 1.4;
const VIEW_R_MAX = 16000;
// 视野上限的【唯一口径】：按服务端权威的 sightBonus 算（那是装备算出来的，
// 客户端改不了）。会话还没建好 / 旧数据没有这个字段时按"没有触角"处理。
const viewCapOf = (player) => {
  const sight = Math.max(0, (player && Number(player.sightBonus)) || 0);
  const cap = VIEW_R_BASE * (1 + sight) * VIEW_R_SLACK;
  return Math.min(VIEW_R_MAX, Math.max(MOB_ACTIVE_MIN, cap));
};
// 附近聊天的接收半径（px）。local 频道只发给【同地图 + 这个距离内】的玩家 ——
// 以前 _recipients 完全忽略 channel，一律返回全服所有会话，于是"附近聊天"全服可见（C3）。
// 取值 = 一屏多一点：站在地图中间喊话，隔壁屏幕的人听得见，隔半张图的人听不见。
const CHAT_LOCAL_R = 1600;
// 默认/兜底重生点所在的地图：所有地图都是 lv0 时回这里（"重生点改为 spring 地图"）。
// 会话登记表 sess.respawns 也以它起手（见 net/session.js 的复活点一节）。
const RESPAWN_DEFAULT_MAP = 'spring';
const HONEY_PULL_R = 700;           // Honey 吸引仇恨的半径（px）：范围要足够大，否则"只吸引到一只"
const HONEY_IMMUNE_T = 40;          // 被蜜影响累计满 40s -> 该生物永久免疫所有蜜
const PETAL_ATTACK_DUR = 0.004;     // 花瓣每次命中(25Hz)按最大耐久比例磨损：攻击也耗耐久，与其它花瓣一视同仁

// 多节生物（一次生成整条、每一节独立结算）由数据表字段 MOB_TYPES[].segmented 声明。
// 这里只保留唯一读取入口，不再维护 slug 白名单 —— 新增多节物种只改数据表。
function isSegmentMob(type) { return !!(type && type.segmented); }
// 所有花瓣使用 Legendary 档的固定击退质量（见 sim/constants.js）。
// 与 b.weight 区分：后者是实体分离用的真实重量，两者口径不同，不能混用。
function petalWeight(b) {
  const r = (b && b.card && b.card.rarity) || 'common';
  if (typeof petalKnockbackWeight === 'function') return petalKnockbackWeight(r);
  return (typeof rarityWeight === 'function') ? rarityWeight(r) : 1;
}
// 质量悬殊带来的传递增益区间：以"同等级实体之间的击退"为基准 1。
//   MAX = 1.5：重物砸轻物最多放大到 1.5 倍（用户要求的上限）；
//   MIN = 0.2 ：轻物砸重物最多衰减到 0.2 倍。
// 仅作用于【生物击退】；实体之间的推动 / 位移分离不设上限，按反质量自然分配。
const KB_DISPARITY_MAX = 1.5;
const KB_DISPARITY_MIN = 0.2;

// ---------------- 传输层抽象 ----------------
// 只约定「消息」这一种形态：上行 send()、下行 onMessage()。
// 快照是消息的一种（t:'snap'），事件也是（t:'evt'），聊天同样（t:'chat'）。
