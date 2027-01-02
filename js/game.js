// game.js — 核心循环与系统编排
'use strict';

const WORLD_R = 1500 * 0.75;  // 1125：地图/世界缩至原 0.75（主角不变）
// 【初始视野基准】相机缩放的基础倍率（1 = 以前那套；越大 = 看得越近、元素越大）。
// 官方默认视野比我们之前那套近得多（用户口径："初始视野太大，应该砍半"），
// 这里给 2：sight=0 时 camZoom = 2，可见世界范围正好是原来的一半。
// Antennae 的 (1/(1+sight)) 和大屏补偿都叠在它上面。
// 【视野基准 = 1】（用户："玩家视野让你改了吗怎么大的可怕，请改回正常的"）。
// 之前被设成 2：相机整体放大 2 倍、瓦片/花瓣/生物看起来大一倍、能看到的范围小一半。
// 现在回到 1 = 和更早版本一致；sight 天赋/触角仍然在此基础上按 1/(1+sight) 拉远。
const VIEW_BASE = 1;
// 真实受伤时的屏幕抖动峰值（像素）。按反馈放大到 2.3 倍（原 2.6 -> 5.98），更明显。
// 衰减沿用既有的 shake -= dt*30。实际绘制时还要乘 camZoom（见 render），
// 视野拉远（camZoom 变小）时屏幕抖动等比例变小，世界内的相对抖动幅度保持一致。
const HURT_SHAKE = 5.98;
const DEATH_SHAKE = HURT_SHAKE * 1.6;   // 死亡瞬间额外一次更明显的抖动

// 视野滚轮调节（仅在有 Antennae 加成时生效）：
// 用归一化视野档位 _viewT ∈ [0,1]（0=默认视野，1=增加后的最大视野）+ 速度惯性。
// 每格滚轮给速度一个冲量，摩擦按指数衰减；撞到 0/1 边界立刻把速度归零（硬停，不反弹）。
const VIEW_WHEEL_IMPULSE = 2.2;    // 速度冲量（档位/秒，每 100px 滚轮；一格约走 49% 视野范围）
const VIEW_WHEEL_FRICTION = 4.5;   // 指数摩擦（1/s）
const VIEW_WHEEL_MAX_VEL = 5.0;    // 最大调整速度（档位/秒）
// 【UI 缩放口径】回到原始设计尺寸：以 1920×1080 为 1.0，取 min(宽比, 高比)，
// 只放大不缩小（夹在 1~1.6）：1080p 及以下 = 1.0（卡槽 54px、左上 HUD 184×55 等原始尺寸），
// 2560×1440 = 1.33，4K = 1.6。之前按 1280×720 做基准会把 1080p 放大到 1.5 倍
// （卡槽/左上 HUD 都大一圈），已回退。准备页 / HUD / 窗口 / 卡槽 / 卡面画布共用 --ui-k。
const UI_ZOOM_MAX = 1.6;

// 客户端预测位置向服务端权威位置收敛的速率（每秒）与硬吸附阈值（像素）。
// 客户端只预测"自主移动 + 击退"，接触推挤由服务端计算，所以每帧会有几像素偏差：
// 用速率收敛代替"攒到 90px 再瞬移"，避免贴怪行走时的橡皮筋。
const RECONCILE_RATE = 14;    // ≈70ms 时间常数，几乎不可感知
const RECONCILE_HARD = 400;   // 偏离预测轨迹超过它才视为"脱节/漏了传送事件"直接吸附
// 客户端预测轨迹（用于对账时把权威位置对齐到"同一时刻的预测位置"）：
// 服务端拿到输入有延迟，它的位置天然落在我们几百毫秒前走过的轨迹上；
// 保留 0.75s / 最多 240 个采样点足够覆盖常见 RTT（144Hz 下 0.75s ≈ 108 点）。
const PRED_HIST_S = 0.75;
const PRED_HIST_MAX = 240;

// 高稀有度花瓣光环的冒粒子间隔。基准 0.09s，密度倍率 1.6 -> 0.05625s（每片热花瓣）。
const AURA_INTERVAL = 0.09 / 1.6;

// 输入上行的保活间隔（秒，墙钟口径，不属于模拟时间轴）：
// 输入意图只在"变了"时才发（见 update 的上行节），这条只是让连接保持活着的底噪。
const INPUT_KEEPALIVE_S = 0.5;

// 物理键位 -> 逻辑动作。用 e.code 而非 e.key：e.key 会被输入法吞成 'Process'、
// 且受键盘布局影响；这里每个物理键各占一个标记，方向键之间互不干扰，
// 按住空格/Shift 时四个方向（含右方向）依然能任意组合。
const KEY_ACTION = {
  KeyW: 'up', ArrowUp: 'up',
  KeyS: 'down', ArrowDown: 'down',
  KeyA: 'left', ArrowLeft: 'left',
  KeyD: 'right', ArrowRight: 'right',
  Space: 'mode1',                        // reach
  ShiftLeft: 'sLeft', ShiftRight: 'sRight' // detect（左右 Shift 分开记，避免同时按下一个松开即整体取消）
};
// 个别环境 e.code 缺失时，用 e.key 反查物理键位。
// 映射目标必须是 e.code 形式（KeyW / ArrowRight …）而不是逻辑动作：
// 方向由按住的物理键位集合推导，中间再加一层动作映射会丢失组合键。
const KEY_CODE_FALLBACK = {
  w: 'KeyW', a: 'KeyA', s: 'KeyS', d: 'KeyD', x: 'KeyX', z: 'KeyZ',
  arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight',
  ' ': 'Space', shift: 'ShiftLeft'
};

// 背包堆叠：同类（类型+稀有度）合并为 { type, rarity, count }；种类槽上限 max
function addStack(arr, card, max) {
  for (const s of arr) if (s.type === card.type && s.rarity === card.rarity) { s.count++; return true; }
  if (arr.length >= max) return false;
  arr.push({ type: card.type, rarity: card.rarity, count: 1 });
  return true;
}
// 从堆叠取一张：数量-1，归零则移除该堆叠（UI 端 FLIP 平滑补位）
function takeOne(arr, i) {
  const s = arr[i]; if (!s) return false;
  if (--s.count <= 0) arr.splice(i, 1);
  return true;
}

// 服务端事件分派表：key = ev.kind，value = handler（以 this = Game 调用）。
// 新增一种服务端事件 = 这里加一行 + 服务端发一条，不再动 _applyEvt 的 if 链。
const EVT_HANDLERS = {
  dmg(ev) {
    this.spawnText(ev.x + rand(-ev.r * 0.2, ev.r * 0.2), ev.y, ev.text, ev.color);
  },
  kill(ev) {
    // 掉落不在这里：每人的掉落由服务端【单独掷骰】后私发（见 'drops'）
  },
  drops(ev) {
    // 自己那一份掉落（服务端按伤害门槛 + 排名分发，别人看不到也捡不走）
    if (ev.drops && ev.drops.length) this.spawnServerDrops(ev.drops, ev.x, ev.y);
  },
  hurt(ev) {
    // 玩家份额的反弹：以【速度冲量】施加到预测实体上（随后指数衰减 -> 平滑滑出去）。
    // 抖动必须在 p.dead 判断之前触发：致死一击也要有死亡抖动。
    const p = this.player;
    if (!p) return;
    if (ev && ev.shake) this.shake = Math.max(this.shake, HURT_SHAKE);
    if (p.dead) return;
    applyKnockback(p, ev.ux, ev.uy, ev.total);
    // 中毒：状态效果不进快照，靠这条事件在本地副本上挂同一份毒（dur/dps 与服端一致）。
    // 本地预测会照常每帧扣血 —— 下一份权威快照会把血量拉回服务端的真实值。
    if (ev.poison && typeof StatusFX !== 'undefined') {
      StatusFX.add(p, 'poison', { durTicks: ev.poison.durTicks, value: ev.poison.rate, src: ev.poison.src });
    }
    // 减疗（Dandelion 本体接触）：与 poison 同一条通道 —— 状态不进快照，只能靠事件挂。
    if (ev.healDown && typeof StatusFX !== 'undefined') {
      StatusFX.add(p, 'heal_down', { durTicks: ev.healDown.durTicks || 750, value: ev.healDown.amount || 0.2 });
    }
  },
  levelUp(ev) {
    // 新手教程：升级事件（条件轮询也会检查等级，这里只是更即时）
    if (typeof Tutorial !== 'undefined' && Tutorial.notify) Tutorial.notify('levelUp', ev && ev.level);
    // 升级：飘一条系统提示（等级本身以快照里的 level 为准，这里只做表现）
    if (typeof Chat !== 'undefined' && Chat.push) {
      Chat.push({ kind: 'sys', text: I18N.tf('UI/Level/Up', { 0: ev.level }) });
    }
    // 左上角状态框：从等级条位置迸发黄色方块粒子（粒子层在血条/等级条之下）
    if (typeof UI !== 'undefined' && UI.burstXpParticles) UI.burstXpParticles(46);
    // 等级提升 = 基础生命/体伤成长 + 天赋点增加：天赋窗口开着就立刻刷新（不等 1.5s 轮询）
    if (typeof TalentsUI !== 'undefined' && TalentsUI.isOpen && TalentsUI.isOpen()) TalentsUI.refresh();
  },
  // /set-level（仅静态模式）：服务端直接改等级并重算属性，随事件推一份最新天赋摘要过来。
  // 收到即把天赋点/等级/属性面板刷新到最新，并让本地预测副本重算基础生命/体伤。
  talentsSync(ev) {
    const info = ev && ev.info;
    if (typeof TalentsUI !== 'undefined') {
      if (info && typeof TalentsUI._apply === 'function') TalentsUI._apply(info);
      else if (TalentsUI.refresh) TalentsUI.refresh();
    }
    const p = this.player;
    if (p && typeof p.recompute === 'function') p.recompute();
  },
  healDown(ev) {
    // 减疗（Dandelion 本体/绒球）：状态不进快照，靠这条事件在本地副本上挂同一份。
    const p = this.player;
    if (p && !p.dead && typeof StatusFX !== 'undefined') {
      StatusFX.add(p, 'heal_down', { durTicks: ev.durTicks || 750, value: ev.amount || 0.2 });
    }
  },
  armorDown(ev) {
    // 护甲削弱（Mantis 豌豆）：状态不进快照，靠事件在本地副本挂同款（可叠加）。
    const p = this.player;
    if (p && !p.dead && typeof StatusFX !== 'undefined' && ev) {
      StatusFX.add(p, 'armor_down', { durTicks: ev.durTicks || 250, value: ev.value || 0 });
    }
  },
  chat(ev) {
    if (typeof Chat !== 'undefined') Chat.push(ev);
    // 头顶气泡：只对"普通聊天"生效（系统消息、指令回执一律没有气泡）。
    // 公会 / 小队频道是跨地图的私域频道（服务端不再带 sid），不上头顶气泡 ——
    // 否则远处看不到的人也会在屏幕边上冒泡。
    const groupChan = ev && (ev.channel === 'guild' || ev.channel === 'squad');
    if (ev.from && !groupChan) this._pushBubble(ev);
  },
  sys(ev) {
    if (typeof Chat !== 'undefined') Chat.push(ev);
  },
  whisper(ev) {
    // 密语：私聊内容不上头顶气泡（只有收发双方看得到，冒泡会泄给别人）
    if (typeof Chat !== 'undefined') Chat.push(ev);
  },
  profileChanged(ev) {
    // 管理员改了等级 / 经验 / 背包：重新拉一次账户状态覆盖本地
    this._pullProfile().catch(() => null).then(() => {
      if (UI && UI.syncInventoryFromServer) UI.syncInventoryFromServer().catch(() => null);
      if (typeof Account !== 'undefined' && Account.refresh) Account.refresh();
    });
  },
  // 白蚁主宰者（Super+）：禁用一个花瓣槽一段时间 —— 客户端把该槽置入同长的 reload（禁用冷却）
  slotDisable(ev) {
    const p = this.player;
    if (!p || !ev || ev.slot == null || !p.slots) return;
    const card = p.slots[ev.slot];
    if (!card || !card.type) return;
    p.reload[ev.slot] = { card, age: 0, dur: Math.max(0.5, ev.dur || 4) };
  },
  // 闪电链（Jellyfish 放电 / Lightning 花瓣）：短命折线
  bolt(ev) {
    if (!ev || !this.bolts) return;
    this.bolts.push({ x1: ev.x1, y1: ev.y1, x2: ev.x2, y2: ev.y2, t: 0 });
  },
  // 爆炸冲击环（Bubble 生物死亡击退）
  burst(ev) {
    if (!ev || !this.bursts) return;
    this.bursts.push({ x: ev.x, y: ev.y, r: ev.r || 200, t: 0 });
  },
  // Coral 全部碎完：复位为完整状态并进入装填（卡面恢复完整素材 + 冷却进度）
  coralReset(ev) {
    const p = this.player;
    if (!p || !ev || ev.slot == null || !p.slots) return;
    const card = p.slots[ev.slot];
    if (!card || !card.type || !card.type.coralSplit) return;
    if (!p._coralStage) p._coralStage = {};
    p._coralStage[ev.slot] = 0;
    p.reload[ev.slot] = { card, age: 0, dur: Math.max(0.1, ev.dur || 1) };
    p._petalGen[ev.slot] = (p._petalGen[ev.slot] | 0) + 1;
    if (p._coralUiRefresh) p._coralUiRefresh();
  },
  // 图鉴：服务端权威记录（谁杀的记谁），客户端只负责刷界面
  dex(ev) {
    if (!ev || ev.mobId == null) return;
    this.recordDefeat(ev.mobId, ev.rarity);
    // 新手教程：服务端权威记账"玩家击杀过生物"（新账户图鉴为空，首杀必发 dex）
    if (typeof Tutorial !== 'undefined' && Tutorial.notify) Tutorial.notify('kill', ev);
  },

  invSync(ev) {
    // 服务端结算过背包（卸下装备退回、管理员发卡）：整份覆盖本地镜像
    if (ev && ev.inventory && typeof UI !== 'undefined' && UI._applyInventory) {
      UI._applyInventory(ev.inventory);
    }
  },
  respawned(ev, force) {
    // 服务端复活（含 /resphere 原地复活）：客户端走同一个 resetForSpawn，
    // 保证花瓣实体、世代号、装填状态与服务端一致。
    const p = this.player;
    if (!p) return;
    // 跨图重生：服务端先发 warp 再发 respawned；转场/加载新图期间先记下，
    // 等 setMap 换好地图后再套用（否则会在旧地图上把主角瞬移到新图坐标）。
    if (this._warping && !force) { this._pendingRespawn = ev; return; }
    p.resetForSpawn(ev);
    this._netPos = null; this._predHist = [];
    this.camera.x = p.x; this.camera.y = p.y;
  },
  teleported(ev) {
    // 传送：位置直接搬过去，相机直接到位（避免长距离滑行）
    const p = this.player;
    if (!p) return;
    p.x = ev.x; p.y = ev.y; p.vx = 0; p.vy = 0;
    this._netPos = null; this._predHist = [];
    this.camera.x = ev.x; this.camera.y = ev.y;
    this.tpTarget = null;
  },
  slotsAuth(ev) {
    // 服务端下发的【权威槽位】（管理员改槽位 / 库被外部改写）：整体覆盖本地镜像。
    // 不能等 profileChanged 那个回拉 —— 回拉要一个往返，这期间本地还是旧槽位，
    // 一旦玩家此时动了卡，上行的旧镜像就会把服务端的修改顶回去。
    const p = this.player;
    if (!p || !ev || !Array.isArray(ev.slots)) return;
    if (Number.isFinite(ev.epoch)) this._slotEpoch = ev.epoch;
    const card = (c) => ((c && c.key) ? makePetal(c.key, c.rarity) : null);
    // 有一张卡本地认不出来（数据表对不上）就整份不采信，改走回拉，别把槽位清成空
    const main = ev.slots.map(card);
    if (ev.slots.some((c) => c && !card(c))) { this._pullProfile().catch(() => null); return; }
    p.slots = main;
    if (Array.isArray(ev.subSlots)) p.subSlots = ev.subSlots.map(card);
    const resize = (arr, n, fill) => {
      const out = Array.isArray(arr) ? arr.slice(0, n) : [];
      while (out.length < n) out.push(fill);
      return out;
    };
    p.reload = resize(p.reload, main.length, null);
    p.reloadHold = resize(p.reloadHold, main.length, false);
    p._petalGen = resize(p._petalGen, main.length, 0);
    p.swapLock = main.map(() => 0);
    p.recompute();
    // 用这份刷新上行签名：槽位已经是服务端那份了，下一帧不要再把同一份发一遍。
    this._upSig = this._loadoutSig(p);
    if (typeof UI !== 'undefined') {
      if (UI.renderInvBar) UI.renderInvBar(p);   // 底部两行卡槽一起重画
      if (UI.renderInventory) UI.renderInventory();
      if (UI.renderCraft && UI.isCraftVisible && UI.isCraftVisible()) UI.renderCraft();
    }
  },
  warp(ev) {
    // 传送门换图：服务端已经把这个会话搬到另一张地图了，客户端只负责表现
    //（黑屏收圆 -> 加载目标地图 -> 换图 -> 黑屏散开，见 js/game-map.js）。
    if (!ev || !ev.map) return;
    this.warpTo(ev.map, ev.x, ev.y, !!ev.instant);
  }
};

class Game {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    // 主画布上下文丢失/恢复监听：GPU 重置后由 CanvasGuard 统一触发各模块重建离屏缓存
    // （否则瓦片/生物贴图/卡面这些"只画一次"的位图会永久空白）。
    if (typeof CanvasGuard !== 'undefined') CanvasGuard.watch(canvas);
    // 世界层要大比例缩小采样（贴图按设备像素烘焙，见 SpriteStore._pix），
    // 高质量插值让缩小后的边缘更锐；不设的话某些浏览器会走低质量路径。
    this.ctx.imageSmoothingQuality = 'high';
    this.dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.W = 0; this.H = 0;
    this.keys = {};
    this.camera = { x: 0, y: 0 };
    this.shake = 0;
    this.tpTarget = null;    // /tp 标出的待传送点（世界 + 小地图红点）
    // 碰撞箱开关：F3 调试屏幕打开时自动置 true，屏幕内按 C 可单独关掉
    this.showHitbox = false;
    this.touchDir = null;    // 移动端摇杆输出（{x,y}，null = 未推杆）
    this.last = 0;
    // 固定步长调度器（唯一实现见 sim/scheduler.js）；_pump 只负责喂时间
    this.sched = createScheduler({ hz: 60, maxSteps: 3, maxDt: 0.25,
      onStep: (dt) => this.update(dt) });
    this.selectedSlot = 0;
    this._netPos = null; this._predHist = [];     // 服务端下发的权威位置（预测软校正的目标）
    this._snapDt = SNAP_DT;  // 最近一次快照覆盖的模拟时长（插值步长基准）
    // F3 调试屏幕用的运行时指标（只做累加/赋值，不做任何计算密集的事）
    this.perf = {
      updateMs: 0, renderMs: 0, frameMs: 0,
      snapAge: 0, predErr: 0, tick: 0
    };

    this.player = null;
    this.mobs = [];          // 【视图层】生物：由服务端快照按 id 镜像而来（含插值坐标）
    this.mobViews = new Map();   // netId -> 视图 Mob（快照差分创建/销毁用）
    this.hornetProjectiles = new Map();
    this.bolts = [];         // 闪电链视觉（服务端 bolt 事件 → 短命折线）
    this.bursts = [];        // 爆炸冲击环视觉（bubble 死亡）
    // 远端生物【只留坐标】：屏幕外的个体不建视图（视图对象很重，全图 4000+ 只各建一个
    // 会把内存与 GC 拖垮），只有小地图/F3 需要知道它们在哪。
    this._farX = new Float32Array(1024);
    this._farY = new Float32Array(1024);
    this._farN = 0;
    this._mobTotal = 0;      // 快照里的生物总数（视图 + 远端点）
    this._nearR = 0;         // 近处半径（视口外接圆 + 余量），随窗口大小变化
    this.drops = [];         // 生物死亡掉落的地面卡（可被玩家拾取）

    this.dropFx = [];        // 掉落物粒子（正方形小块）
    this.particles = [];
    // 高稀有度花瓣光环粒子：独立一份，因为它的【图层在花瓣之下】，
    // 不能和普通粒子一起压在玩家/花瓣上面（见 render 里 player.draw 之前那一行）。
    this.dmgTexts = [];
    // 头顶说话气泡：{ sid, text, t }。只在【收到 chat 事件】的一方生成（=
    // 聊天框能收到这句话的人），系统消息/指令没有 from 所以不会产生气泡。
    this.bubbles = [];
    this.dex = {};   // 图鉴：mobId -> Set(已击败的稀有度)
    // 公会 / 小队（只做快照镜像，权威状态在服务端）：
    //   sq = 自己的小队（snap.sq，不在队里为 null）-> 小队面板 + 小地图粉点 + 队员死亡标记
    //   gd = 同一张图里的会友位置（snap.gd）        -> 小地图蓝点
    //   _squadSids = 同队其它成员的会话 id 集合     -> 名牌按粉色名字画
    this.sq = null;
    this.gd = null;
    this._squadSids = new Set();

    this.gardenData = window.GARDEN_DATA || null;
    this.map = (this.gardenData && this.gardenData.layers.length)
      ? createGardenMap(this.gardenData) : createMap(WORLD_R);
    // 多地图：登记"当前地图"并建缓存（见 js/game-map.js）
    this._initMaps();
  }

  init() {
    this._resize();
    // 【实时监测视口】窗口缩放 / 浏览器缩放(Ctrl+/-) / 手机横竖屏 / 全屏切换 /
    // 移动端地址栏显隐(visualViewport) 都要重算 UI 缩放与画布尺寸。
    window.addEventListener('resize', () => this._syncViewport());
    window.addEventListener('orientationchange', () => this._syncViewport());
    document.addEventListener('fullscreenchange', () => this._syncViewport());
    if (window.visualViewport && window.visualViewport.addEventListener) {
      window.visualViewport.addEventListener('resize', () => this._syncViewport());
    }

    // 输入：把当前按住的物理键位记进 _down 集合，方向直接由集合推导（见 _readDir）。
    // 用集合而不是逻辑动作布尔值：多个方向键可同时按住且互不覆盖，
    // 与 Shift/空格组合时也不会互相干扰。
    this._down = new Set();
    const codeOf = (e) => e.code || KEY_CODE_FALLBACK[(e.key || '').toLowerCase()] || '';
    window.addEventListener('keydown', (e) => {
      // 焦点在输入框（聊天、账户、管理面板）时一律不抢键：这里会把 w/a/s/d/c/x/z/r/m/数字
      // 拦下来做游戏操作，不跳过就会导致"输入框里打不出这些字母"。
      if (isTypingTarget(e.target)) return;
      // 【触控模式下键鼠输入一律无视】（用户口径）：手机/平板接的实体键盘、
      // 或者触屏笔记本的键盘，都不该在触控模式里抢走操作。只保留两个"通用"键：
      // Escape（关窗口）与 F3（调试屏幕，管理员用），其余全部不响应。
      if (this.inputMode === 'touch') {
        const c0 = e.code || '';
        if (c0 !== 'Escape' && c0 !== 'F3') return;
      }
      // 管理端大弹窗开着时，游戏热键一律不响应：弹窗要独占鼠标与键盘（滚动、输入、拖卡），
      // 否则在弹窗里按 X/Z/C/R 会把底下的天赋、背包、合成窗口打开，看起来像"点透了蒙版"。
      if (typeof AdminModal !== 'undefined' && AdminModal.isOpen()) return;
      const code = codeOf(e);
      if (!code) return;
      const act = KEY_ACTION[code];
      if (act) {
        if (act === 'up' || act === 'down' || act === 'left' || act === 'right') {
          this._down.add(code);
          e.preventDefault();          // 方向键默认会滚动/移动焦点，一律拦掉
        } else {
          this.keys[act] = true;       // mode1(reach) / mode2(detect)
        }
      }
      if (e.repeat) return;            // 长按不重复触发开关类热键
      const k = (e.key || '').toLowerCase();
      // F3：调试屏幕（仅管理员账户）
      if (e.code === 'F3' || k === 'f3') {
        e.preventDefault();
        if (!this.isAdmin()) return;
        if (typeof DebugScreen !== 'undefined') DebugScreen.toggle();
      }
      // C：调试屏幕打开时切碰撞箱；平时开关合成窗口（与左下角图标同一入口）
      if (k === 'c') {
        e.preventDefault();
        if (typeof DebugScreen !== 'undefined' && DebugScreen.on) {
          this.showHitbox = !this.showHitbox;
        } else {
          this.toggleCraft();
        }
      }
      // 天赋与背包：键盘和左下角按钮统一转到各自的 Game toggle，再由 UI 窗口表处理。
      if (k === 'x') { e.preventDefault(); this.toggleTalents(); }
      if (k === 'z') { e.preventDefault(); this.toggleBag(); }
      if (k === 'r') { e.preventDefault(); this.swapSlotRows(); }
      if (k === 'm') { e.preventDefault(); if (UI.cycleMinimapMode) UI.cycleMinimapMode(); }
      const d = '1234567890'.indexOf(e.key);   // 1-9 -> 第1~9槽，0 -> 第10槽
      if (d >= 0) { e.preventDefault(); this.swapSlotColumn(d); }
    });
    window.addEventListener('keyup', (e) => {
      const code = codeOf(e);
      if (!code) return;
      this._down.delete(code);
      const act = KEY_ACTION[code];
      if (act === 'mode1' || act === 'sLeft' || act === 'sRight') this.keys[act] = false;
    });
    // 失焦时清空按键：避免切窗后"松手了仍在移动 / 模式卡住"
    window.addEventListener('blur', () => { this._down.clear(); this.keys = {}; });

    // —— 鼠标：① 左右键切换模式（左=reach / 右=detect，长按保持）；
    //     ② 移动方式：默认【鼠标移动】，设置窗口里勾选"键盘移动"才切成 WASD/方向键 ——
    // 输入模式是【互斥】的两套：
    //   · 'keyboard'（默认，含既有触屏+键盘的多媒体设备）：键鼠全部生效，触控摇杆完全不响应；
    //   · 'touch'：只认摇杆，键盘/鼠标【一律忽略】—— 否则触屏上"手指点一下空白处"
    //     会被当成鼠标停留在那里（人物朝那个点走），这就是用户报的那个现象。
    this.inputMode = (typeof Settings !== 'undefined' && Settings.get('touchMode')) ? 'touch' : 'keyboard';
    this.moveMode = (this.inputMode === 'touch') ? 'touch'
      : ((typeof Settings !== 'undefined' && Settings.get('keyboardMove')) ? 'keyboard' : 'mouse');
    this.mouse = null;                       // 画布坐标指针位置（鼠标移动模式用）
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());   // 右键不弹系统菜单
    this.canvas.addEventListener('mousemove', (e) => {
      if (this.inputMode === 'touch') return;      // 触控模式：不记录指针，避免"点空位=停留"
      const r = this.canvas.getBoundingClientRect();
      this.mouse = { x: e.clientX - r.left, y: e.clientY - r.top };
    });
    this.canvas.addEventListener('mousedown', (e) => {
      if (this.inputMode === 'touch') return;
      if (e.button === 0) this.keys['mouse1'] = true;        // 左键按住 -> reach
      else if (e.button === 2) this.keys['mouse2'] = true;   // 右键按住 -> detect
    });
    // mouseup 挂 window：拖到画布外松手也能正确取消模式
    window.addEventListener('mouseup', (e) => {
      if (e.button === 0) this.keys['mouse1'] = false;
      else if (e.button === 2) this.keys['mouse2'] = false;
    });

    // 游戏是一个统一的"窗口"：屏蔽 Ctrl+滚轮 触发的浏览器整页缩放（避免不同元素被单独放大）
    // 非 Ctrl 滚轮：有视野加成时用于调节视野档位（默认视野 ↔ 增加后的最大视野）。
    // 用捕获阶段挂在 window 上：即使鼠标下方某个元素吞掉了冒泡，滚轮仍能到达这里。
    // 只有真正在窗口/聊天记录上滚动时让给它们（天赋窗口滚轮旋转、列表滚动等）。
    window.addEventListener('wheel', (e) => {
      if (e.ctrlKey) { e.preventDefault(); return; }
      if (!this.joined || !this.player) return;
      if (isTypingTarget(e.target)) return;
      if (typeof AdminModal !== 'undefined' && AdminModal.isOpen()) return;
      const t = e.target;
      if (t && t.closest && t.closest('.window, #chatLog')) return;
      if (this._wheelViewImpulse(e.deltaY, e.deltaMode)) e.preventDefault();
    }, { passive: false, capture: true });

    // UI 由 ui.js 动态生成；绑定回调
    UI.onBagToggle = () => this.toggleBag();
    UI.onTalentsToggle = () => this.toggleTalents();
    UI.onCraftToggle = () => this.toggleCraft();
    UI.onDexToggle = () => this.toggleDex();
    UI.onSettingsToggle = () => this.toggleSettings();
    // 退出服务器 = 主动退出：断开连接（服务端 removeSession）并回主界面
    UI.onQuitToggle = () => this.leaveServer();
    // 设置项即时生效（Cookie 的写入在 UI 侧完成，这里只负责应用到运行时）
    UI.onSettingChange = (key, value) => {
      if (key === 'keyboardMove') this.moveMode = value ? 'keyboard' : 'mouse';
      else if (key === 'touchMode') {
        // 切输入模式 = 换一整套输入机制，必须重载（摇杆 DOM、键盘监听、指针状态都要重建）。
        // 同时把 keyboardMove 归位：触控模式下它没有意义（用户口径：自动禁用且不可调）。
        try {
          if (value && typeof Settings !== 'undefined') Settings.set('keyboardMove', false);
          location.reload();
        } catch (e) { /* file:// 等环境忽略 */ }
      }
      else if (key === 'lang') {
        // 【语言必须整页重载】：绝大多数文案是在【加载期】就求值并写进 DOM / 常量的
        // （PETAL_TYPES 的花瓣名、RARITIES、各窗口 innerHTML、悬浮框模板……）。
        // 只调 I18N.setLang 的话，只有"之后才新建"的 DOM 会变成新语言，其余全部
        // 留在旧语言 —— 表现就是"选了中文但大部分还是英文"。
        // 这里直接重载，保证所有常量与 DOM 都用新语言重建。
        try { location.reload(); } catch (e) { /* 极端环境（file://）忽略 */ }
      }
      else if (key === 'debug') {
        // 槽位数量由 slotCount() 读 window.__debug 决定，但玩家的 slots 数组是在建会话时
        // 按当时的数量分配的 —— 只改开关不重建数组，界面就会画出 10 格而玩家只有 5 格。
        window.__debug = !!value;
        this._resizeSlots();
      }
    };
    UI.onSlotClick = (i) => this.swapSlotColumn(i);         // 点击主槽卡 -> 与副槽同列互换（不再飞回背包）
    // 【Shift + 左键点装备槽上的卡 = 直接卸装】（官方口径，用户 2026-12）：主槽 / 副槽都算。
    // 卸装走的是既有那两条路（主槽 moveSlotToInv / 副槽 moveSubToBag，与"拖回背包"完全同一条），
    // 只是自己补一段"飞回背包"的幽灵动画（flySlotCardToBag，与替换卡时同一个函数）——
    // 否则点完毫无反馈。必须在卸下【之前】调：卡一旦被卸下，槽位 DOM 就重建了、量不到起飞矩形。
    UI.onSlotUnequip = (i, isSub) => {
      const p = this.player;
      const card = isSub ? (p.subSlots[i] || null) : (p.slots[i] || null);
      if (!card) return false;
      if (typeof UI !== 'undefined' && UI.flySlotCardToBag) {
        UI.flySlotCardToBag(i, card, isSub ? 'sub' : 'slot');
      }
      return isSub ? this.moveSubToBag(i) : this.moveSlotToInv(i);
    };
    // 合成粒子：与掉落/起土同一套方形粒子，直接在花朵当前位置炸开（世界坐标）
    UI.onCraftBurst = (color, n) => {
      const p = this.player;
      if (p && !p.dead && n > 0) this.spawnParticles(p.x, p.y, color, n);
    };
    UI.onInvBarClick = (i) => this.equipFirstEmptyFromInv(i); // 点击物品栏卡 -> 装备到花朵
    UI.onSubClick = (i) => this.swapSlotColumn(i);          // 点击副槽卡 -> 与主槽同列互换
    UI.onBagCardClick = (i) => this.moveBagToInv(i);        // 点击背包卡 -> 进物品栏（无空槽则无反应）
    UI.onGalleryCardClick = (card, target) => {            // 点击画廊卡 -> 装备到空槽（含副槽）；满槽无反应
      // target 由 UI 的飞行动画预先确定并回传（保证"飞向哪格就装进哪格"）；
      // 没有回传时才现场检索：主槽优先、从左到右，主槽满则副槽。
      const t = target || this.firstEmptyAny();
      if (!t) return false;
      // 注意字段名：firstEmptyAny() 给的是 {row,index}，而 addGalleryCard/dispatchDrop 认的是
      // {type,index}。不归一化的话 target.type 为 undefined，会穿过所有分支返回 false ——
      // 表现就是"卡飞进空槽后消失被吞、槽位却仍然空着，还能继续放、继续吞"。
      const tg = t.type ? t : { type: t.row, index: t.index };
      // 【等 take 回执再落槽】：动画 0.22s 经常比服务端回执快，loadout 先行会被服务端
      // 判成"凭空装备"而丢弃 —— 客户端槽上有卡、世界里没有花瓣（幽灵花瓣）。
      // take 被服务端驳回时【不要装】：服务端没扣库存，装上去的卡没有台账支撑，
      // 下一帧就被 slotsAuth 抹掉（"点了没反应/有时装不上"就是这么来的）。
      const apply = (takeOk) => {
        if (takeOk === false) { UI.renderInventory(); return false; }   // 镜像已由服务端回执纠正，不要再 inc
        // 落槽前再确认一次目标真的还空着（动画期间状态可能变）：不空就重新找空槽，
        // 真没有空槽了就把这张还回背包（不吞）。
        const p2 = this.player;
        const rowArr = (tg.type === 'subslot') ? p2.subSlots : p2.slots;
        if (rowArr && rowArr[tg.index]) {
          const again = this.firstEmptyAny();
          if (!again) { UI._incGallery(card); UI.renderInventory(); return false; }
          tg.type = again.row; tg.index = again.index;
        }
        const ok = this.addGalleryCard(card.type, card.rarity, tg);
        if (!ok) UI._incGallery(card);
        return ok;
      };
      const wait = (UI._takeConfirmed && UI._takeConfirmed()) || null;
      if (wait && wait.then) {
        wait.then((r) => apply(!(r && r.error))).catch(() => apply(false));
      } else apply(true);
      return true;                     // 已经受理（真正的失败在 apply 里回滚）
    };
    UI.onCloseAll = () => this.closeAllWindows();
    UI.onDrop = (drag, target) => this.dispatchDrop(drag, target);
    UI.onRespawn = () => this.respawn();   // 死亡界面 Continue 按钮 -> 重生

    // 移动端触控层（粗指针设备才创建元素）：自缩放摇杆 + A(reach)/B(detect)
    if (typeof TouchCtl !== 'undefined') TouchCtl.init(this);
    // F3 调试屏幕：坐标 / 移速 / 花瓣转速 / 碰撞箱 / 引擎计数
    if (typeof DebugScreen !== 'undefined') DebugScreen.init(this);
    // 屏幕顶部 Boss 血条（Super 生物，视野内或外扩 150% 内才显示）
    if (typeof BossBar !== 'undefined') BossBar.init(this);
    // 天赋窗口：整屏可拖动大图，数据/账目都走服务端（req 'talents'）
    if (typeof TalentsUI !== 'undefined') TalentsUI.init(this);

    // 花瓣特效（如玫瑰回血）的文字输出口：统一走 spawnText，样式与攻击飘字一致
    PetalFX.textSink = (x, y, text, color) => this.spawnText(x, y, text, color);

    // ---- 网络层：客户端只通过 Net 与"服务端"往来（上行输入 / 下行快照+事件） ----
    // 连接与入服都推迟到准备页（见 connectServer / joinServer）：
    // Loading 阶段不建连接、不跑模拟、不生成玩家实体。
    this.net = null;
    this.joined = false;
    this.netLocal = false;
    // ---- 断线与重连 ----
    // 一段时间收不到快照 = 与服务端脱节（界面照常渲染，但世界是死的）。
    this._lastSnapAt = 0;      // 最近一次收到快照的时刻
    this._netLost = false;     // 当前是否处于"脱节"状态（悬浮框显示中）
    this._netLostT = 0;        // 已脱节时长（秒）
    this._netRetryT = 0;       // 距离上次重试的计时
    // 槽位权威版本号：joined / slotsAuth 事件里服务端给的那个数，随每条 loadout 上行回传。
    // 服务端据此丢弃"管理端改槽位之前在途的旧镜像"（见 js/net/session.js 的 syncLoadout）。
    this._slotEpoch = 0;
    this.remotePlayers = new Map();
    this._onNetMessage = (msg) => {
      if (msg.t === 'snap') this._applySnap(msg.snap);
      else if (msg.t === 'evt') this._applyEvt(msg.ev);
      // 服务端要求这个连接换身份（被退登 / 账户被删 / 号段被覆盖）：只能重新加载
      else if (msg.t === 'kick') this._onKicked(msg.reason, msg);
    };

    // 聊天走同一条网络通道（服务器全局设定）：上行发送、下行收事件
    if (typeof Chat !== 'undefined') {
      // /tp -> 先标点（世界 + 小地图红点）；/sure -> 交服务端校验后真正传送
      Chat.onTpTarget = (x, y) => { this.tpTarget = { x, y }; };
      Chat.onTpCancel = () => { this.tpTarget = null; };
      Chat.onTpConfirm = (x, y) => {
        if (!this.net) return 'Chat/CommandError/InternalError';
        // 先本地判可行走（地图在本地，与服务端同一份数据）：不可走就直接拒绝，人不动
        const m = this.map;
        const inside = !m || typeof m.isInside !== 'function' || m.isInside(x, y);
        const solid = m && typeof m.solidAtPoint === 'function' && m.solidAtPoint(x, y);
        const stand = !m || typeof m.canStandAt !== 'function' || m.canStandAt(x, y, this.player.r || 22);
        if (!inside || solid || !stand) return 'Chat/Command/tp/Blocked';
        // 服务端仍是权威：乐观把相机挪过去（避免长距离滑行），回执若否决再提示
        this.tpTarget = null;
        this.camera.x = x; this.camera.y = y;
        this.net.request('teleport', { x, y }).then((err) => {
          if (err && typeof Chat !== 'undefined' && Chat.push) Chat.push({ kind: 'sys', text: err });
        }).catch(() => {});
        return null;
      };
    }

    // 玩家与初始装备
    this.player = new Player();
    this.player.magician = !!(window.__queryParams && window.__queryParams.magician);  // 调试：?magician 开启魔法变种掉落 用
    this._resetPlayer(true);
    // 【?hp=N 已移除】（用户口径）：血量成长现在由 Health 天赋负责（wiki 口径 125% -> 1060%），
    // 再留一个 URL 参数直接改上限，等于给了一个绕过天赋的作弊口子，
    // 而且它会把服务端副本和客户端的 maxHp 搞成不一致（之前踩过"一碰就死"）。
    // 要测血量就点 Health 天赋 / 用管理面板发等级。
    // 游客名：本地实现没有账号系统，按官方游客样式给一个随机编号（聊天里显示）
    this.player.name = 'Guest #' + (1000 + Math.floor(Math.random() * 9000));
    // 连接与入服由准备页的 Ready 触发（connectServer / joinServer）。
    // 走 Net 接口而不是直连 net.server：客户端不该知道自己连的是进程内服务端还是真服务器。
    this.camera.x = this.player.x; this.camera.y = this.player.y;
    // 相机缩放（1 = 正常；<1 = 看得更远）。由 Antennae（触角）的视野加成驱动，平滑过渡。
    this.camZoom = 1; this.camZoomTarget = 1;
    // 视野滚轮调节状态：0=默认视野，1=增加后的最大视野；速度带惯性，超出边界直接截停。
    // _sightShown 只负责装备/天赋改变视野上限时的平滑过渡；滚轮档位直接映射到 camZoom，
    // 不再额外阻尼（避免接近边界时出现被"吸附/拉过去"的观感）。
    this._viewT = 0; this._viewVel = 0; this._viewSightMax = 0; this._sightShown = 0;
    // 预取蜘蛛的步态素材（8 条腿曲线 + 无腿身体图）：与场上有没有蜘蛛无关。
    // 早点拿到，蜘蛛的碰撞轮廓才能第一时间就是"去掉腿的身体"（见 Mob._ensureShape），
    // 否则要等第一只蜘蛛出现后才会开始加载，那之前它的碰撞箱会一直是含腿的大圈。
    if (typeof SpiderGait !== 'undefined') SpiderGait.ensure();
    // 注意：生物一律由服务端按【地图自带的生成区】生成（tmj 的 mobs/mobs2 对象层），
    // 客户端只在快照里按 id 镜像出视图实体（见 _applySnap）。
  }


  // ---------------- 准备页：连接 / 入服 ----------------
  // 只建立传输（WebSocket 握手）。纯静态托管（python -m http.server）连不上时，
  // WebSocketNet 内部会自动回退 LocalNet，本函数不会抛错。
  connectServer() {
    if (this.net) return Promise.resolve({ ok: true, local: this.netLocal });
    const proto = (typeof location !== 'undefined' && location.protocol === 'https:') ? 'wss://' : 'ws://';
    const url = proto + location.host + '/ws';
    let net = null;
    try { net = new WebSocketNet(url); } catch (e) { net = null; }
    if (!net) {
      net = new LocalNet();
      this.netLocal = true;
    }
    this.net = net;
    this.net.onMessage(this._onNetMessage);
    // 断线重连成功：服务端要么把原会话接回来（gone=false，继续玩），
    // 要么只能给新会话（gone=true，回开始界面重新 Ready）。
    net.onReconnect = (info) => this._afterReconnect(info);
    this.player.net = net;        // 供花瓣系统（如 Peas 炸开）上行 RPC
    // 聊天走同一条网络通道
    if (typeof Chat !== 'undefined') Chat.bindNet(net);
    return net.connect({ map: this.map, playerTemplate: this.player, name: this.player.name })
      .then((res) => {
        this.netLocal = !!res.local;
        return res;
      });
  }

  // 真正的入服：此时服务端才创建玩家实体并开始下发快照。
  joinServer() {
    if (this.joined) return Promise.resolve();
    // 准备页 → 游戏是场景切换：无论之前开着设置/图鉴/账户等哪个窗口，入服前统一收掉。
    this.closeAllWindows();
    const ready = this.net ? Promise.resolve() : this.connectServer();
    return ready.then(() => this.net.join({
      map: this.map,
      playerTemplate: this.player,
      name: this.player.name,
      // 仅本地单机读取：按教程进度决定初始地图（新玩家进 training_grounds）
      startMap: (typeof Tutorial !== 'undefined' && Tutorial.startMap) ? Tutorial.startMap() : null,
    })).then((res) => {
      if (res && res.name) this.player.name = res.name;
      this._netPos = null; this._predHist = [];
      this.netLocal = !!(this.net && this.net.isLocal);
      // 槽位权威版本号跟着会话走：重连接回原会话时服务端会重发一次（joined.slotEpoch）
      if (res && Number.isFinite(res.slotEpoch)) this._slotEpoch = res.slotEpoch;
    this._upSig = null;             // 新会话：loadout 必须重发一次（见 update 的上行节流）
    this._upInSig = null;           // 输入同理：新连接的第一条输入不能省
    this._upInAcc = 0;
      // 服务端选定的初始世界（新账户 = 训练场）：入服后在转场黑幕揭开前把客户端地图切过去。
      // 单机与联机走同一条路：LocalNet.join 返回同一字段，联机由 joined.map 给出。
      return this._switchToJoinMap(res && res.map).then(() => this._pullProfile().catch(() => null));
    }).then(() => {
      this.joined = true;
      // 自动组队（Auto-join squads）的意愿：入服即上报一次，判定在服务端
      this.sendSquadAuto();
      // 「接收小队邀请」同理：入服即上报，服务端据此决定别人的邀请能不能发出去
      this.sendSquadInv();
      // 退出按钮（左上角红叉）只在【真正进入游戏之后】出现：准备页上没有退出可言。
      if (UI && typeof UI.setQuitVisible === 'function') UI.setQuitVisible(true);
      // 背包是服务端权威：入服后拉一次镜像
      if (UI && typeof UI.syncInventoryFromServer === 'function') {
        return UI.syncInventoryFromServer().catch(() => null);
      }
      return null;
    }).then(() => {
      this.syncInventory();
      // 教程：点击 Ready 入服即完成 start 步，进入第一步游戏内引导
      if (typeof Tutorial !== 'undefined' && Tutorial.onJoined) Tutorial.onJoined();
    });
  }

  // 入服时服务端指定了别的初始地图（新账户 -> training_grounds）：加载并切换。
  // 不走 warpTo 转场：此时还在准备页/展开黑幕之下，直接换图即可。
  async _switchToJoinMap(name) {
    if (!name || name === this.mapName) return;
    try {
      const rec = await this.loadMapAssets(name);
      if (this.net && typeof this.net.provideMap === 'function') this.net.provideMap(name, rec.map);
      const p = this.player;
      const sp = (rec.map && rec.map.spawnCheckpointPoint) ? rec.map.spawnCheckpointPoint(p.r || 22) : null;
      const pos = sp || { x: 0, y: 0 };
      this.setMap(name, rec, pos.x, pos.y);
    } catch (e) { console.error('[join map]', e); }
  }

  // 账户是否有管理员权限。静态托管（无账户系统）时视为管理员，那是开发沙盒。

  // 装备签名：用来判断"要不要重发 loadout"。只拼卡的身份（key|rarity）与 hold 标记，
  // 不拼对象引用 —— 同一个卡换了对象也算同签名，避免无意义的上行。
  // 自动组队（官方 Auto-join squads）的【意愿上行】：判定完全在服务端（同图 + 等级相近 + 双方都开）。
  sendSquadAuto(on) {
    if (!this.joined || !this.net) return;
    const v = (on === undefined)
      ? (typeof Settings !== 'undefined' && !!Settings.get('autoJoinSquads'))
      : !!on;
    if (this._sqAutoSent === v) return;
    this._sqAutoSent = v;
    this.net.send({ t: 'squadauto', on: v ? 1 : 0 });
  }

  // 「接收小队邀请」的意愿上行（官方 UI/Settings/ReceiveSquadInvites）。
  // 默认开；关掉之后服务端在 /squad-invite 里直接回 CannotJoin，不会弹邀请框。
  sendSquadInv(on) {
    if (!this.joined || !this.net) return;
    const v = (on === undefined)
      ? (typeof Settings !== 'undefined' && Settings.get('receiveSquadInvites') !== false)
      : !!on;
    if (this._sqInvSent === v) return;
    this._sqInvSent = v;
    this.net.send({ t: 'squadinv', on: v ? 1 : 0 });
  }

  _loadoutSig(p) {
    if (!p) return '';
    let s = p.reloadHold ? '1' : '0';
    const arr = p.slots || [];
    for (let i = 0; i < arr.length; i++) {
      const c = arr[i];
      s += '|' + (c && c.type ? (c.type.key + ':' + c.rarity) : '');
    }
    s += '#';
    const sub = p.subSlots || [];
    for (let i = 0; i < sub.length; i++) {
      const c = sub[i];
      s += '|' + (c && c.type ? (c.type.key + ':' + c.rarity) : '');
    }
    return s;
  }
  isAdmin() {
    if (typeof Account === 'undefined') return true;
    return Account.isAdmin();
  }

  // 按当前账户身份重算"权限相关"的运行时状态：调试模式默认值 + 设置项可见性 + 槽位数量。
  // 启动（main.js）与运行中换身份（登录/注册/退登/被踢）都走这一处，避免两份规则漂移。
  applyAccountRuntime() {
    const admin = (typeof Account === 'undefined') ? true : Account.isAdmin();
    // 管理员默认开调试模式；用户自己关过就尊重（Settings.has 区分"没设过"与"设成 false"）。
    // 非管理员一律关掉 —— 同一个浏览器之前开过，换了账户也不该继承。
    // 【管理员不再默认开调试模式】：调试模式会把背包变成全卡 ∞、装备不扣料，
    // 结果就是管理员一进游戏，背包里所有花瓣的所有稀有度全在。用户口径：
    // 管理员也应该是正常一份背包（要发卡走管理面板 /give；要测试自己开设置）。
    window.__debug = admin ? !!Settings.get('debug') : false;
    if (typeof UI !== 'undefined' && UI.applyAccountPermissions) UI.applyAccountPermissions(admin);
    this._resizeSlots();
  }

  // 按当前 slotCount() 调整槽位数组长度（调试模式开关即时生效，不用重开页面）。
  // 只增不减：缩小会把已装备的卡直接丢掉，那是有损操作，等下次入服再按新数量重建。
  _resizeSlots() {
    const p = this.player;
    if (!p) return;
    const n = (typeof slotCount === 'function') ? slotCount(p) : 0;
    if (!n) return;
    const grow = (arr) => {
      const out = Array.isArray(arr) ? arr.slice() : [];
      while (out.length < n) out.push(null);
      return out;
    };
    p.slots = grow(p.slots);
    p.subSlots = grow(p.subSlots);
    if (Array.isArray(p.swapLock)) { while (p.swapLock.length < n) p.swapLock.push(0); }
    p.recompute();
    if (typeof UI !== 'undefined') this.syncInventory();
  }

  // 拉取账户完整状态并覆盖本地（装备 / 物品栏 / 背包 / 等级 / 经验）
  _pullProfile() {
    if (!this.net) return Promise.resolve(null);
    return this.net.request('profile').then((p) => {
      if (!p || p.error) return null;
      this._applyProfile(p);
      return p;
    });
  }

  _applyProfile(p) {
    const pl = this.player;
    if (!pl || !p) return;
    if (p.name) pl.name = p.name;
    if (p.level) {
      pl.level = p.level;
      pl.xpNext = (typeof xpForLevel === 'function') ? xpForLevel(p.level) : pl.xpNext;
    }
    if (Number.isFinite(p.xp)) pl.xp = p.xp;
    const st = p.state || {};
    // 天赋状态与装备同属账户权威 profile；先同步客户端预测副本，确保后续扩槽/属性重算同服端。
    const talentLevels = {};
    if (st.talents && typeof st.talents === 'object' && typeof Talents !== 'undefined') {
      for (const key of Object.keys(st.talents)) {
        const t = Talents.byKey(key);
        const level = t ? Math.max(0, Math.min(t.tiers.length, Math.floor(Number(st.talents[key]) || 0))) : 0;
        if (level > 0) talentLevels[key] = level;
      }
    }
    pl.talents = talentLevels;
    const card = (c) => ((c && c.key) ? makePetal(c.key, c.rarity) : null);
    // 服务端存档是权威的，包括"空"：玩家把花瓣全卸了也要照空着还原。
    // 不能因为"全是 null 就跳过"，否则每次重新入服都会白送一套初始花瓣。
    // 新账户不用担心：服务端建会话时用的是客户端上行的那份模板，本来就有初始花瓣。
    //
    // 【必须区分"从没存过"和"存成了空"】：
    //   从没存过 = 空数组 []（库里的 data 还是 '{}'），此时**不能覆盖**本地起手装备，
    //   否则新玩家一入服就被清成 5 个空槽（这就是"槽位没保存"的真身）。
    //   存成了空 = 长度够的数组里全是 null（玩家自己卸光的），照原样还原。
    if (Array.isArray(st.slots) && st.slots.length > 0) {
      const arr = st.slots.map(card);
      // 【不截断】：存档可能比当前槽位数更长（调试模式 10 格存的档，普通模式只显示 5 格）。
      // 以前这里 slice(0, pl.slots.length) 会把后 5 格的卡直接丢掉 ——
      // 表现就是"账户不保存 5 槽之后的槽位"。数据全留着，UI 只渲染前 slotCount() 格。
      while (arr.length < pl.slots.length) arr.push(null);
      pl.slots = arr;
      // 存档载入不是"换卡"：按存档槽位重建装填状态（每张卡按自己的 reload 计时）
      if (typeof pl._initReloads === 'function') pl._initReloads();
    }
    if (Array.isArray(st.subSlots) && st.subSlots.length > 0) {
      const arr = st.subSlots.map(card);
      while (arr.length < pl.subSlots.length) arr.push(null);
      pl.subSlots = arr;
    }
    // 图鉴（服务端权威、一人一份）：整体覆盖本地镜像
    if (st.dex && typeof st.dex === 'object') {
      this.dex = {};
      for (const id of Object.keys(st.dex)) {
        const arr = Array.isArray(st.dex[id]) ? st.dex[id] : [];
        if (arr.length) this.dex[id] = new Set(arr);
      }
      if (typeof UI !== 'undefined' && UI.isDexVisible && UI.isDexVisible()) UI.renderDex(this);
    }
    if (Array.isArray(st.invBar) && st.invBar.length > 0) pl.invBar = st.invBar.map(card).filter(Boolean);
    if (Array.isArray(st.backpack) && st.backpack.length > 0) pl.backpack = st.backpack.map(card).filter(Boolean);
    // 合成槽（pendingCraft = 已装进合成台的那几张、pendingResult = 已出但没拿走的结果）
    // 同样是持久状态：管理端改库 / 换设备后必须跟着变，否则窗口里还挂着上一份的花瓣，
    // 点 Craft 会按旧数量扣库存 —— 库存明明被改过，却按改之前的花瓣数结算。
    // 存到 player 上只做"事实镜像"，真正的装载 UI 状态由 craft-ui 自己按库存重建。
    if (st.pendingCraft && st.pendingCraft.key) {
      pl.pendingCraft = { key: String(st.pendingCraft.key), n: Math.max(1, Math.floor(Number(st.pendingCraft.n) || 1)) };
    } else pl.pendingCraft = null;
    if (st.pendingResult && st.pendingResult.key) {
      pl.pendingResult = { key: String(st.pendingResult.key), count: Math.max(1, Math.floor(Number(st.pendingResult.count) || 1)) };
    } else pl.pendingResult = null;
    pl.recompute();
    // 载入天赋后按当前权益补齐槽位；服务端 profile 若已给出更长的权威数组则原样保留。
    this._resizeSlots();
    // 装备/物品栏被服务端改写后（管理员改档、作弊上行被拒），界面要跟着回到权威状态。
    // 物品栏与合成窗口都要刷：合成列表读的是背包镜像，不刷就会留着已不存在的卡。
    if (typeof UI !== 'undefined') {
      if (UI.renderInventory) UI.renderInventory();
      if (UI.renderCraft && UI.isCraftVisible && UI.isCraftVisible()) UI.renderCraft();
    }
    // 教程进度以服务端存档为准（在线）；离线沙盒由 localStorage 自己管（见 Tutorial.applyServerProfile）
    if (typeof Tutorial !== 'undefined' && Tutorial.applyServerProfile) Tutorial.applyServerProfile(st.tutorial);
  }

  // 服务端要求换身份（退登 / 账户被删 / 游客号被覆盖）：旧会话里的玩家实体已经不属于我们了。
  // 不刷新页面 —— 重新拉一次账户摘要（改名/删号后旧摘要失效），再退回准备页重连即可。
  // 主动退出服务器：断开连接、清掉本地预测状态、回主界面。
  // 与"掉线"不同：服务端会立刻 removeSession，世界里不会再留下这具身体。
  leaveServer() {
    // 【先发一条明确的 leave 再断线】：直接 close 会走服务端的"掉线保留"（DETACH_GRACE），
    // 身体会在世界里再站 30 秒 —— 别人看到的就是"他明明退出了还站在那"。
    // leave = 主动退出，服务端立刻 removeSession，世界里不留这具身体。
    try { if (this.net && this.net.send) this.net.send({ t: 'leave' }); } catch (e) { /* ignore */ }
    try { if (this.net && this.net.close) this.net.close(); } catch (e) { /* ignore */ }
    this.net = null;
    this.joined = false;
    this.returnToStartScreen();
  }

  _onKicked(reason, msg) {
    if (this._kicked) return;
    this._kicked = true;
    // 【封禁】服务端把封禁信息随 kick 一起带过来了 -> 当场铺整屏，不等 /api/auth。
    // 封禁页起来之后【不能再往 go() 走】：那边的 BanScreen.check(Account.me) 用的可能是
    // 刷新前的旧摘要（not banned），会把刚铺上的封禁页 hide 掉。这里只再补一次后台刷新
    // （把 Account.me 同步过来，也广播给同浏览器的其它窗口）。
    if (reason === 'banned' && typeof BanScreen !== 'undefined') {
      BanScreen.show({ banPerm: !!(msg && msg.banPerm), banUntil: Number(msg && msg.banUntil) || 0 });
      if (typeof Account !== 'undefined' && Account.refresh) Account.refresh().catch(() => null);
      return;
    }
    if (typeof Chat !== 'undefined' && Chat.push) {
      // 'elsewhere' = 同一个浏览器里的另一个窗口用同一枚 key 进了游戏。
      // 这不是异常，也不该报"会话失效"—— 明确告诉玩家是自己在别处接管了。
      // 'deleted' = 管理员删号（账户行连同 key 一起没了）：说清楚，别让人以为是网络掉线。
      const key = reason === 'elsewhere' ? 'UI/Account/Elsewhere'
        : reason === 'deleted' ? 'UI/Account/Deleted' : 'UI/Account/Reconnect';
      Chat.push({ kind: 'sys', text: I18N.t(key) });
    }
    const go = () => {
      // 被封禁踢下线：直接铺封禁整屏，【不要】回准备页 ——
      // 准备页背后就是游戏世界，封禁期间不该露出来。
      if (typeof BanScreen !== 'undefined' && typeof Account !== 'undefined') {
        if (BanScreen.check(Account.me)) return;
        // IP 封禁：账户本身没被封，但所有请求都已 403 —— 回准备页只会无限重连
        if (Account._lastError === 'ip_banned') { BanScreen.showIp(); return; }
      }
      this.returnToStartScreen();
    };
    if (typeof Account !== 'undefined' && Account.refresh) {
      Account.refresh().catch(() => null).then(go);
    } else go();
  }

  // 重连后的对齐：位置权威点作废（服务端把玩家放回出生点）、别人的视图全部重来、
  // 背包重新拉一次。少了这一步，重连后客户端还挂着旧会话的远端玩家与旧位置。
  // info.gone = 服务端没能接回原会话（保留期已过 / 玩家已离开）-> 回开始界面。
  _afterReconnect(info) {
    if (info && info.gone) { this.returnToStartScreen(); return; }
    this._clearNetLost();
    this._netPos = null; this._predHist = [];
    // 接回原会话时服务端会重发槽位权威版本号（掉线期间被管理端改过就会比手上这份新）
    if (info && Number.isFinite(info.slotEpoch)) this._slotEpoch = info.slotEpoch;
    if (this.remotePlayers) {
      for (const v of this.remotePlayers.values()) v.gone = true;
      this.remotePlayers.clear();
    }
    if (typeof UI !== 'undefined' && UI.syncInventoryFromServer) {
      UI.syncInventoryFromServer().catch(() => null);
    }
  }



  _resetPlayer(full) {
    const p = this.player;
    // 出生点 = 地图里【等级最低的那个复活区域】（不是世界原点 0,0）。
    // 地图没有复活区（简易圆形地图）时才退回原点。
    const sp = (this.map && this.map.spawnCheckpointPoint)
      ? this.map.spawnCheckpointPoint(p.r || 22) : { x: 0, y: 0 };
    p.maxHp = FLOWER_BASE_HP;
    p.baseMaxHp = FLOWER_BASE_HP;   // Soil 加成以它为基准（重置时清掉旧加成）
    // 预测轨迹清空：重生/换图/重连后旧轨迹作废，对账不能拿它当基准
    this._predHist = [];
    this._predT = 0;
    p.talentHpMul = 1;              // 天赋 Health 倍率由紧接着的 p.recompute() 重新乘上
    this._viewT = 0; this._viewVel = 0; this._viewSightMax = 0; this._sightShown = 0;
    // 移速 / 转速倍率是【服务端权威的玩家属性】：新会话的服务端玩家是默认值 1，
    // 客户端必须一起归位，否则刚进服就会被拽回（两端速度不一致）。
    p.speedMult = 1;
    p.rotScale = 1;
    p.xp = 0; p.level = 1; p.xpNext = (typeof xpForLevel === 'function') ? xpForLevel(1) : 15;
    p.slots = emptySlots();
    p.subSlots = emptySlots();
    p.invBar = full ? [] : p.invBar;
    p.backpack = full ? [] : p.backpack;
    // 初始花瓣（非调试模式）：槽里 4 张 common Basic + 1 张 common Rose（装满 5 格），
    // 第 5 张 Basic 在背包里（服务端库存 STARTER_INV_KEY 那张）。
    // 调试模式仍给同样的起手（想看全量卡牌请用 /give 或背包调试开关）。
    const wantBasic = (typeof STARTER_BASIC_N === 'number') ? STARTER_BASIC_N : 4;
    const nBasic = Math.min(wantBasic, p.slots.length);
    for (let i = 0; i < nBasic; i++) p.slots[i] = makePetal(STARTER_BASIC_KEY, 'common');
    if (STARTER_ROSE_KEY && nBasic < p.slots.length) {
      p.slots[nBasic] = makePetal(STARTER_ROSE_KEY, 'common');
    }
    p.recompute();
    // 状态重置统一走 Player.resetForSpawn（出生无敌 / 花瓣实体 / 世代号 / 装填）
    p.resetForSpawn(sp);
  }

  // 重生：死亡界面 Continue 按钮触发。与 _resetPlayer 的关键区别：
  // 【死亡不会导致花瓣消失】—— slots/subSlots/invBar/backpack/xp/level 全保留，
  // 只重置生命状态并让所有花瓣重新装填（reload 从头结算，出场自带渐显+Q 弹）。
  respawn() {
    const p = this.player;
    // 复活位置只有服务端算得出来（跨地图最高价重生区：会话里的 respawns 登记表），
    // 客户端不预测坐标：先在原地把"这条命"重置掉（血量/花瓣/状态），
    // 位置由服务端的 {kind:'respawned'} 事件搬过去（见 _onEvent）。
    // 单机与联机走同一条路径，不再有"同步取复活点"的特例。
    p.resetForSpawn(null);
    if (this.net) this.net.request('respawn').catch(() => {});
    this._netPos = null; this._predHist = [];                           // 作废权威坐标缓存，避免复活当帧被拉回死亡点
    this._deathShown = false;
    this._aggroCleared = false;      // 复位一次性标志：下次死亡要再清一次仇恨
    this.camera.x = p.x; this.camera.y = p.y;
    // 仇恨豁免：复活后再清一次，避免生物继续追击已死亡的玩家
    this._clearAggro();

  }

  // 清空全场生物的仇恨表（threat）。用 length = 0 原地复用数组，避免每帧 GC。
  _clearAggro() {
    for (const m of this.mobs) if (m.threat && m.threat.length) m.threat.length = 0;
  }







  // 相机最小缩放倍率（= 视野上限）：视口刚好不超出当前地图边界所需的最小 camZoom。
  // 可见世界宽 = W / camZoom ≤ 2*mw、高 = H / camZoom ≤ 2*mh ⇒ camZoom ≥ max(W/(2mw), H/(2mh))。
  // 地图很大时这个值远小于 1（不生效）；小地图拉远时用它兜底，保证屏幕里永远不出现地图外。
  // 再扣掉抖屏余量（render 的 shx = ±shake*z 屏幕像素 ⇒ 世界位移 = ±shake，最大 DEATH_SHAKE）：
  // 贴边时抖屏也不能把地图外露出来。
  _mapMinZoom() {
    const m = this.map;
    if (!m || !(this.W > 0) || !(this.H > 0)) return 0;
    const mw = (m.width && m.tile) ? (m.width * m.tile) / 2 : (m.R || 0);
    const mh = (m.height && m.tile) ? (m.height * m.tile) / 2 : (m.R || 0);
    if (!(mw > 0) || !(mh > 0)) return 0;
    const sm = DEATH_SHAKE;
    const dw = 2 * (mw - sm), dh = 2 * (mh - sm);   // 留出左右/上下各 sm 的抖屏余量
    const zw = dw > 1 ? this.W / dw : this.W / (2 * mw);
    const zh = dh > 1 ? this.H / dh : this.H / (2 * mh);
    return Math.max(zw, zh);
  }

  // 客户端【实际可见范围】的世界半径（px）：视口半对角线 + 相机相对玩家的偏移。
  // 这是服务端醒/睡半径的唯一来源（随 input.viewR 上行）：
  // 镜头拉远（Antennae 视野加成）之后，屏幕里的生物必须继续跑 AI，
  // 而不是"看得见、却只有玩家周围固定半径内的在动"。
  viewRadius() {
    const p = this.player || { x: 0, y: 0 };
    const cam = this.camera || p;
    const zoom = Math.max(0.01, this.camZoom || 1);
    return Math.hypot(
      Math.abs(cam.x - p.x) + this.W / (2 * zoom),
      Math.abs(cam.y - p.y) + this.H / (2 * zoom)
    );
  }

  _resize() {
    this.W = window.innerWidth; this.H = window.innerHeight;
    // 【dpr 每次重算】：浏览器缩放（Ctrl +/-）或窗口拖到缩放比不同的显示器时
    // devicePixelRatio 会变，而 innerWidth/innerHeight 不一定同时变。只在 init 里读一次，
    // 后备缓冲就永远停在旧倍率 —— DOM 文字由浏览器自己缩放（清晰），
    // 而 Canvas 画的一切（场景 / 花瓣 / 实体）全被拉伸，表现就是"整个游戏糊了"。
    const nd = Math.min(window.devicePixelRatio || 1, 3);
    if (nd !== this.dpr) {
      this.dpr = nd;
      if (typeof CardRenderer !== 'undefined' && CardRenderer.repaintAll) CardRenderer.repaintAll();
      if (typeof UI !== 'undefined' && UI.sizePlayerHudForDpr) UI.sizePlayerHudForDpr();
    }
    this.canvas.width = this.W * this.dpr;
    this.canvas.height = this.H * this.dpr;
    this.canvas.style.width = this.W + 'px';
    this.canvas.style.height = this.H + 'px';
    // 近处半径跟着窗口变：视口外接圆 + 余量（够画 + 够做花瓣碰撞/推挤）。
    this._nearR = Math.hypot(this.W * 0.5, this.H * 0.5) + 300;
    // 【屏幕补偿系数】：以 1920×1200 为基准，屏幕越大系数越大（相机放大），
    // 于是"可见世界范围"不随屏幕尺寸变化 —— 见 camZoomTarget 处的注释。
    // 取 min(宽比, 高比)：超宽屏 / 带鱼屏不会因为宽度多出一截就多看一块。
    // 【只放大、不缩小】：基准 1920x1080。
    //   · 1920x1080 及更小的屏 -> 1.0（世界和以前一模一样，不会"变宽阔"）
    //   · 2560x1440 -> 1.33，3840x2160 -> 1.60（夹住）
    // 下限必须是 1：上一版下限写成 0.6，1080p 屏算出 0.9，相机缩了 10%，
    // 于是瓦片/花瓣全变小、视野比准备页宽 —— 用户报的"变宽阔"就是它。
    this.screenK = Math.max(1, Math.min(2.2, Math.min(this.W / 1920, this.H / 1080)));
    // 贴图烘焙倍率里也要算上相机放大（大屏幕上 camZoom ≈ screenK > 1，位图会被放大画），
    // 否则躲过 dpr 的糊又会在放大后的相机里冒出来。见 SpriteStore._pix。
    if (typeof SpriteStore !== 'undefined') {
      // 贴图烘焙倍率跟着相机走（VIEW_BASE 让世界放大 2 倍，位图也得按 2 倍烘，否则糊）
      const zk = Math.max(1, Math.min(3, VIEW_BASE * Math.max(1, this.screenK || 1)));
      if (SpriteStore.zoomK !== zk) {
        SpriteStore.zoomK = zk;
        SpriteStore.artCache = {};       // 倍率变了 -> 旧位图作废（key 不同，顺手清掉省内存）
        SpriteStore.artRedCache = {};
      }
    }
    // 【UI 等比缩放】恢复原始口径：以 1920×1080 为 1.0，取 min(宽比, 高比)，只放大不缩小：
    //   · 1920×1080 及以下 -> 1.0（卡槽 54px、左上 HUD 184×55 等全部回到原始大小）
    //   · 2560×1440 -> 1.33，3840×2160 -> 1.60（夹住）
    // 之前按 1280×720 做基准的几何平均会把 1080p 放大到 1.5 倍（卡牌 UI / 左上 HUD 过大），已回退。
    const uiK = Math.max(1, Math.min(UI_ZOOM_MAX, Math.min(this.W / 1920, this.H / 1080)));
    this._uiK = uiK;
    try {
      const root = document.documentElement;
      root.style.setProperty('--ui-k', String(uiK));
      root.style.setProperty('--ui-kb', String(uiK));
    } catch (e) { /* 无 document */ }
    // 缩放或窗口尺寸变了：卡面 canvas 的 clientWidth 不会变（布局尺寸没变），ResizeObserver 不会触发；
    // 必须主动重绘卡面、重建 HUD/合成粒子/悬浮层画布后备尺寸，并让卡槽矩形缓存失效。
    // 注意即使 uiK 被夹在上下限（窗口仍在变、缩放值没变），悬浮层/小地图画布也要按新 innerWidth 重建，
    // 所以这里每次 _resize 都通知 UI（_resize 只会在窗口尺寸真的变化时被调用）。
    if (typeof UI !== 'undefined' && UI.onViewportResize) {
      try { UI.onViewportResize(); } catch (e) { /* UI 尚未初始化 */ }
    }
  }

  // 滚轮给视野调节速度加一个冲量（归一化档位/秒）。返回 true 表示事件已被消费。
  // 方向：滚轮向下（deltaY > 0）= 拉远视野（档位增大）；向上 = 拉近回默认视野。
  _wheelViewImpulse(deltaY, deltaMode) {
    const p = this.player;
    const sightMax = Math.max(0, (p && p.sightBonus) || 0);
    if (!(sightMax > 0)) return false;
    let d = Number(deltaY) || 0;
    if (deltaMode === 1) d *= 16;          // 行模式
    else if (deltaMode === 2) d *= 100;    // 页模式
    if (!d) return false;
    const dir = d > 0 ? 1 : -1;
    const mag = Math.min(2.5, Math.max(0.2, Math.abs(d) / 100));
    let t = (this._viewT == null) ? 1 : this._viewT;
    let v = this._viewVel || 0;
    // 已经顶在边界还继续往外滚：速度直接归零（不积攒冲量，不产生额外吸附）。
    if ((dir > 0 && t >= 1 && v >= 0) || (dir < 0 && t <= 0 && v <= 0)) {
      this._viewVel = 0;
      return true;
    }
    v += dir * VIEW_WHEEL_IMPULSE * mag;
    this._viewVel = clamp(v, -VIEW_WHEEL_MAX_VEL, VIEW_WHEEL_MAX_VEL);
    return true;
  }

  // 每帧推进视野档位：带指数摩擦的惯性；积分结果超出 0/1 时直接 clamp 到边界并截停速度。
  // 不做任何提前减速或边界吸附；camZoom 由调用方按 _viewT 直接映射。
  _tickViewAdjust(dt) {
    const p = this.player;
    const sightMax = Math.max(0, (p && p.sightBonus) || 0);
    if (!(sightMax > 0)) {
      // 卸下视野加成：保留 _viewT，由 _sightShown 阻尼回 0，camZoom 平滑回到默认视野。
      this._viewVel = 0;
      this._viewSightMax = 0;
      if (this._viewT == null) this._viewT = 0;
      return 0;
    }
    // 刚获得视野加成：默认直接显示增加后的最大视野（保持旧行为），之后可用滚轮往回收。
    if (!(this._viewSightMax > 0)) {
      this._viewT = 1;
      this._viewVel = 0;
    }
    this._viewSightMax = sightMax;
    let t = (this._viewT == null) ? 1 : this._viewT;
    let v = this._viewVel || 0;
    if (v !== 0) {
      const next = t + v * dt;
      if (next < 0) {
        t = 0; v = 0;                 // 超出下界：截停在 0
      } else if (next > 1) {
        t = 1; v = 0;                 // 超出上界：截停在 1
      } else {
        t = next;
        v *= Math.exp(-VIEW_WHEEL_FRICTION * dt);
        if (Math.abs(v) < 0.005) v = 0;
      }
    }
    this._viewT = t;
    this._viewVel = v;
    return sightMax * t;
  }

  toggleBag() {
    const open = !UI.isBagVisible();
    UI.setWindow('bag', open);          // 打开时自动关掉其它窗口
    if (open) this.renderInventory();
  }

  toggleTalents() {
    const open = !UI.isWindowOpen('talents');
    UI.setWindow('talents', open);      // 与背包共用窗口引擎及生命周期回调
  }

  // ---------- 合成 ----------
  // 与背包/图鉴互斥；窗口内的状态机在 UI 侧（库存 _gc 与背包共用一份）
  toggleCraft() {
    const open = !UI.isCraftVisible();
    UI.setWindow('craft', open);        // 打开时自动关掉其它窗口
    if (open) UI.renderCraft();
  }

  // ---------- 主循环 ----------
  // 后台兜底：标签页不是焦点时 requestAnimationFrame 会被完全停掉，
  // 本地模拟（LocalNet）随之冻结 —— 切回来就是"人物动不了 / 和世界脱节"。
  // 这里用一个独立计时器在 rAF 停摆时接管推进（只算不画）：
  //   · rAF 正常（距上一帧 < 250ms）时什么都不做，绝不双重推进；
  //   · 后台时一次把"欠下的时间"补齐（上限 1.5s/次），保持大致实时；
  //   · 浏览器对后台定时器的节流（约 1 次/秒）因此只表现为"每次补一大步"。
  _startBgPump() {
    if (this._bgTimer) return;
    this._bgTimer = setInterval(() => {
      if (!this._running) return;
      const now = performance.now();
      if (now - (this._lastRaf || 0) < 250) return;      // rAF 还在跑，不插手
      this._pump(now, true);
    }, 100);
    // 切回前台：立刻补一次，并把 rAF 的时间基准对齐（避免回来第一帧被 0.25s 封顶）
    if (typeof document !== 'undefined' && !this._visBound) {
      this._visBound = true;
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) return;
        this._pump(performance.now(), true);
        if (this.net && this.net.resync) { try { this.net.resync(); } catch (e) { /* ignore */ } }
      });
    }
  }

  // 视口变化统一入口：只有 innerWidth/innerHeight 或 devicePixelRatio 真的变了才重跑 _resize。
  // （resize / visualViewport / orientationchange / fullscreenchange / 每帧兜底都走这里。）
  _syncViewport() {
    if (typeof window === 'undefined') return;
    const w = window.innerWidth, h = window.innerHeight;
    const d = Math.min(window.devicePixelRatio || 1, 3);
    if (this.W === w && this.H === h && this.dpr === d) return;
    this._resize();
  }

  // 单次推进：rAF 与后台兜底共用同一条路径（固定步长累加器，实现见 sim/scheduler.js）。
  // bg=true 时放宽单次补步上限（后台一次只被叫醒一次，必须把欠的时间补回来）。
  _pump(nowMs, bg) {
    // 【尺寸自愈】：窗口尺寸变了但 resize 事件丢了（浏览器缩放、全屏切换、某些窗口管理器的
    // 最大化）时，画布会停在旧尺寸 —— 表现就是"画面只占屏幕左上角一块、其余是底色"。
    // 这里每帧比一次 innerWidth/Height/dpr，变了就重跑 _resize（它内部只做必要的事）。
    this._syncViewport();
    return this.sched.advance(nowMs / 1000, bg ? { maxSteps: 90, maxDt: 1.5 } : null);
  }

  start() {
    // 固定步长累加器：真实经过多少时间就模拟多少（规则见 sim/scheduler.js）。
    this._running = true;
    const loop = (ts) => {
      if (!this._running) return;               // stop() 之后不再自调度（回放/外部驱动会接管推进）
      this._lastRaf = performance.now();        // 后台兜底据此判断"rAF 还活着"
      const t0 = performance.now();
      // 【循环绝不能因为一次异常而死掉】
      // 以前这里是裸调用：render() 里任何一处抛错（掉落卡 / 死亡粒子 / 某个特效画到
      // 一半拿到非法值）都会把异常抛到 rAF 回调外，于是下面那句 requestAnimationFrame
      // 永远不执行 —— 游戏循环永久停摆，画面冻结在"画了一半"的那一帧上。
      // 表现就是用户报的："击杀生物后地图瓦片 / 小地图突然全都不显示"，而且是概率性的
      // （取决于哪一只、哪一帧的新对象触发了异常）。
      // 现在：推进与绘制各自兜住异常，下面这句 requestAnimationFrame 无论怎样都会执行到。
      let n = 0;
      try { n = this._pump(ts, false); } catch (e) { this._loopError('step', e); }
      const t1 = performance.now();
      try { this.render(); } catch (e) { this._loopError('render', e); }
      const t2 = performance.now();
      const pf = this.perf;
      pf.updateMs = (t1 - t0) / Math.max(1, n);
      pf.renderMs = t2 - t1;
      pf.frameMs = this.sched.lastDt * 1000;
      pf.steps = n;
      // 真实帧率按 rAF 间隔统计；另记实际模拟步/秒（sps），
      // 它低于 60 说明补步被 MAX_STEPS 截断、游戏在慢放。
      const frameDt = this.sched.lastDt || this.sched.step;
      this._fpsT = (this._fpsT || 0) + frameDt;
      this._fpsF = (this._fpsF || 0) + 1;
      this._stepN = (this._stepN || 0) + n;
      if (this._fpsT >= 0.5) {
        pf.fps = this._fpsF / this._fpsT;
        pf.sps = this._stepN / this._fpsT;
        this._fpsT = 0; this._fpsF = 0; this._stepN = 0;
      }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    this._startBgPump();
  }

  // 主循环里的异常处理：不重抛、不重试风暴，只把【第一次】的完整堆栈打出来。
  // 同一个位置反复出错时静默计数（避免每帧 console.error 把控制台打爆、本身又拖慢帧率），
  // 累计次数记在 game._loopErrors 上，排查时在控制台看一眼就知道有没有在持续出错。
  _loopError(where, e) {
    this._loopErrors = (this._loopErrors || 0) + 1;
    this._loopErrorOnce = this._loopErrorOnce || {};
    if (this._loopErrorOnce[where]) return;
    this._loopErrorOnce[where] = 1;
    console.error('[loop/' + where + '] 已兜住异常（循环继续）：', e);
  }

  // 停止 rAF 主循环。世界状态不变，可随时用 stepFrames 继续推进（回放/性能采样用）。
  stop() {
    this._running = false;
    if (this._bgTimer) { clearInterval(this._bgTimer); this._bgTimer = 0; }
  }

  // 固定步长（唯一来源是 sim/scheduler.js 的 1/60）
  _stepDt() { return this.sched.step; }

  // 以固定步长推进 n 帧，不自调度。render=true 时最后渲染一次。
  stepFrames(n, dt, render = false) {
    if (dt == null) dt = this._stepDt();
    for (let i = 0; i < n; i++) this.update(dt);
    if (render) this.render();
  }

  // ---------------- 断线检测 / 悬浮框 / 重连 ----------------
  // 判据只有一条：多久没收到快照。25Hz 下 1.2s 没快照 = 脱节 30 份，绝不误报。
  _tickNetHealth(dt) {
    const now = performance.now();
    if (!this._lastSnapAt) { this._lastSnapAt = now; return; }
    if (!this._netLost) {
      if (now - this._lastSnapAt > NET_LOST_MS) {
        this._netLost = true;
        this._netLostT = 0;
        this._netRetryT = 0;
        if (typeof UI !== 'undefined' && UI.setNetLost) UI.setNetLost(true);
      }
      return;
    }
    this._netLostT += dt;
    this._netRetryT += dt;
    // 每 1.5s 试一次：先普通 resync（socket 已死才重连）；脱节超过 FORCE 就强制换一条连接。
    if (this._netRetryT >= 1.5) {
      this._netRetryT = 0;
      if (this.net && this.net.resync) {
        try { this.net.resync(this._netLostT >= NET_FORCE_MS); } catch (e) { /* ignore */ }
      }
    }
    // 太久联系不上：回开始界面重新 Connecting -> Ready
    if (this._netLostT >= NET_GIVEUP_MS) this.returnToStartScreen();
  }

  // 收起悬浮框（收到快照 / 重连成功 / 回开始界面都走这里）
  _clearNetLost() {
    if (!this._netLost) return;
    this._netLost = false;
    this._netLostT = 0;
    this._netRetryT = 0;
    if (typeof UI !== 'undefined' && UI.setNetLost) UI.setNetLost(false);
  }

  // 玩家在屏幕上的像素坐标（与 render 的相机变换同一公式：
  // sx = (wx - camX) * z + W/2）。准备页反向转场要绕着主人物收束时用。
  _playerScreenPoint() {
    const p = this.player;
    const z = this.camZoom || 1;
    if (!p) return { x: this.W / 2, y: this.H / 2 };
    return {
      x: (p.x - this.camera.x) * z + this.W / 2,
      y: (p.y - this.camera.y) * z + this.H / 2,
    };
  }

  // 回退到开始界面：丢掉旧连接与旧世界的视图，重新走 Connecting -> Ready。
  // 用于"太长时间联系不上"、"服务端说这个玩家已经没了"、以及换账户后重新入服。
  // 视觉上是一场"准备页从圆孔外收束进来"的转场（圆心 = 主人物），
  // 所以世界视图与玩家的清理要等转场结束再做 —— 否则圆孔里会先变成一片空地。
  returnToStartScreen() {
    if (this._returning) return;
    this._returning = true;
    const center = this._playerScreenPoint();
    this._clearNetLost();
    this.joined = false;
    // 回到准备页 = 已经不在游戏里：退出按钮（左上角红叉）跟着隐藏
    if (typeof UI !== 'undefined' && UI.setQuitVisible) UI.setQuitVisible(false);
    // 死亡界面也【立刻】收掉，不等转场：退出按钮就在死亡面板底下，按了它就会
    // 同时出现"准备页 + 你被谁干掉"两层，而且那 1s 里 Continue 还是可点的
    //（点了会去 respawn 一个已经关掉的会话）。
    this._deathShown = false;
    this._aggroCleared = false;
    if (typeof UI !== 'undefined' && UI.hideDeathScreen) UI.hideDeathScreen();
    this._upSig = null;          // 会话结束：下次入服要重发 loadout
    this._upInSig = null;        // 输入同理
    this._upInAcc = 0;
    this._holdWorld = true;      // 转场期间把世界画面冻在最后一帧（render 用）
    this._kicked = false;
    this._netPos = null; this._predHist = [];
    this._lastSnapAt = 0;
    try { if (this.net && this.net.close) this.net.close(); } catch (e) { /* ignore */ }
    this.net = null;
    this.netLocal = false;
    this.closeAllWindows();

    if (typeof UI !== 'undefined' && UI.showConnect) {
      // 准备页已经在显示（在准备页上换了身份）：不要再播一次收束动画，
      // 那会让已经铺满屏幕的准备页先消失再长回来。
      // 【正在入服的那一段不算"已经在显示"】：那时准备页正被展开转场吃掉，
      // 复用它会得到一个正在消失的页面 —— 必须等它收完再挂新的。
      const joining = !!UI._connectJoining;
      const already = !!UI._connectShown && !joining;
      const start = () => {
        UI.showConnect(() => this.connectServer(), () => this.joinServer());
        if (!already && typeof Transition !== 'undefined' && Transition.irisClose && UI._connectEl) {
          Transition.irisClose(UI._connectEl, center.x, center.y).then(() => this._finishReturn());
          return;
        }
        this._finishReturn();
      };
      if (joining) {
        // 两边会抢同一层遮罩（irisOpen 结束时 _hideVeil 会把 irisClose 的底板也藏掉），
        // 所以等展开转场走完再开始收场。
        const wait = ((typeof Transition !== 'undefined' && Transition.DUR_OPEN) || 720) + 100;
        setTimeout(start, wait);
      } else {
        start();
      }
      return;
    }
    this._finishReturn();
  }

  // 转场结束（或没有转场）之后才做的清理：清掉上一个世界的视图并重置玩家。
  _finishReturn() {
    this._holdWorld = false;
    // 清掉上一个世界的视图：新会话的快照会重建（不清会残留别人的花/弹体）
    if (this.remotePlayers) this.remotePlayers.clear();
    if (this.hornetProjectiles) this.hornetProjectiles.clear();
    if (this.mobViews) this.mobViews.clear();
    this.mobs.length = 0;
    this.drops.length = 0;
    this.particles.length = 0;
    this.dmgTexts.length = 0;
    this.bubbles.length = 0;
    // 死亡界面已经在 returnToStartScreen 开头收掉了（那里还留着这句是兜底：
    // 死亡面板是 DOM 元素，这里再调一次是幂等的空操作）。
    this._deathShown = false;
    if (typeof UI !== 'undefined' && UI.hideDeathScreen) UI.hideDeathScreen();
    this._resetPlayer(true);
    this._returning = false;
  }

  update(dt) {
    const p = this.player;
    // 准备页（Connecting / Ready）阶段不跑任何模拟：点击 Ready 才算真正入服。
    if (!this.joined || !this.net) return;
    this._tickNetHealth(dt);
    // 传送门本地读条（只驱动门上那个黄色进度环；真正的开门判定在服务端）
    this._tickPortalLocal(dt);
    const dir = this._readDir();
    // 模式控制：空格 = mode1 -> reach（花瓣距离×2 + 生气眼），Shift = mode2 -> detect（距离×0.3 + 伤心眼）
    p.mode = (this.keys['mode1'] || this.keys['mouse1']) ? 'reach'
           : (this.keys['sLeft'] || this.keys['sRight'] || this.keys['mouse2']) ? 'detect' : 'normal';

    // 鼠标移动模式：平滑地把朝向转向指针。停住/开窗口时 Player.update 不再更新朝向，
    // 这里补上——做到"眼睛跟随鼠标但不走动"（玩家 facing 不在快照里，纯客户端表现）。
    if (this.moveMode === 'mouse' && this.mouse && !this.touchDir) {
      const _mz2 = this.camZoom || 1;
      const mx = (this.mouse.x - this.W / 2) / _mz2 + this.camera.x;
      const my = (this.mouse.y - this.H / 2) / _mz2 + this.camera.y;
      p.facing = wrapAngle(lerpAngle(p.facing, Math.atan2(my - p.y, mx - p.x), clamp(dt * 12, 0, 1)));
    }

    // —— 近处生物视图清单（一次扫描，三处复用）——
    // 花瓣分离与玩家推挤都只需要"够近"的个体：按玩家周围的固定半径扫一次，后面复用。
    const near = this._nearViews || (this._nearViews = []);
    near.length = 0;
    {
      // 半径要盖住"最远可能接触"的那只：击退预筛用 (collSize×0.78 + 玩家半径 + 24)，
      // 最大的生物（永恒蜘蛛 collSize≈617）约 530px；花瓣吸附范围约 150px。
      // 取 1100px 留足余量，同时把名单控制在几百只的量级。
      const R2 = 1100 * 1100;
      for (const m of this.mobs) {
        if (m.dead) continue;
        const dx = m.x - p.x, dy = m.y - p.y;
        if (dx * dx + dy * dy > R2) continue;
        near.push(m);
      }
    }

    // 场地型实体（网）：站在网里的本地玩家也要挂蛛网减速。
    // 状态效果不进快照，服务端负责权威结算；本地这份负责预测移动速度与状态图标。
    // 蜘蛛免疫网（immuneStatus），玩家不免疫。数据源只有 p.netWebs。
    if (p && !p.dead && p.netWebs && p.netWebs.length && typeof StatusFX !== 'undefined') {
      for (const w of p.netWebs) {
        if (w.exiting) continue;
        const dx = p.x - w.x, dy = p.y - w.y;
        if (dx * dx + dy * dy <= w.r * w.r) {
          StatusFX.add(p, 'web', { durTicks: STATUS_FIELD_REFRESH_TICKS });
          break;
        }
      }
    }

    // —— 本地玩家：客户端预测（沿用原有 damp + moveEntity，手感与视觉零变化）——
    const hpBefore = p.hp;
    p.update(dt, dir, this.map, near);   // 传入近处生物视图：花瓣会与生物碰撞
    // 遁地刚开始：起土粒子要等地面画出来才能取色（见 render），先立个一次性 flag。
    if (p.burrowT > 0 && !(this._burrowPrev > 0)) this._burrowFxPending = true;
    this._burrowPrev = p.burrowT;
    // 掉血就抖屏：与掉血量挂钩（比例越大抖得越狠，上限 = 一次普通受击）。
    // 口径 = Player 里记的【真实伤害】（hurt / 中毒两处写入 dmgTaken），
    // 不再用"hp 比上一帧少"来判断 —— 卸下 Soil（花朵生命上限加成）会让 maxHp 变小、
    // hp 被钳到新上限；靠 hp 差值判断就会"卸泥土抖一下屏"，而快照回填 hp 的那一帧
    // 还可能和钳制叠在一起算出假的损失（所以只能认真实伤害这个数）。
    const dmgTaken = p.dmgTaken || 0;
    if (dmgTaken > 0) {
      p.dmgTaken = 0;
      const k = clamp(dmgTaken / Math.max(1, p.maxHp * 0.05), 0.25, 1);
      this.shake = Math.max(this.shake, HURT_SHAKE * k);
    }

    // —— 上行：把输入意图与最新装备交给服务端；随后推进服务端并收取快照/事件 ——
    // 【节流】以前这里每帧都发 loadout + input：60fps 下就是 120 条/秒上行，
    // 网络面板看着像 DDoS（服务端令牌桶上限只有 120/s，正好顶到天花板）。
    //   · input：固定 25Hz（= SNAP_DT，和快照同频）就够；服务端本来就按 tick 消化。
    //   · loadout：只有装备**真的变了**才发（签名比对，10 格字符串拼接，可忽略成本）。
    // 【变了立刻发，不等 25Hz 节流】：以前 input/loadout 都被 `_upAcc >= SNAP_DT` 挡着，
    // 转向 / 换姿态最多要等 40ms 才发出去；高移速（Bubble 弹射 / /speed）时这 40ms 就是
    // 客户端已经转向、服务端还在按旧方向走 —— 两端位置差几十上百 px，对账时被硬拽回来
    // （"位置突然卡一下 / 瞬移一下"）。服务端 applyInput 本来就会存住最新输入，按变化发
    // 不会多发包：键盘只有按键切换才发；鼠标模式每帧最多一条（60/s，在服务端限流内）。
    //   · loadout：装备签名变了立刻发；
    //   · input：方向 / 模式 / viewR 变了立刻发；没变时每 INPUT_KEEPALIVE_S 补一条保活。
    {
      const sig = this._loadoutSig(p);
      if (sig !== this._upSig) {
        this._upSig = sig;
        // subSlots 是"临时存储"，但同样是持久状态（重进游戏要原样在），必须一起上行。
        // 【只上行当前模式实际可用的槽位】：p.slots 可能带着调试模式留下的后 5 格数据
        //（为了切回调试模式时还在），但普通模式只能有 slotCount() 个 —— 全发过去
        // 服务端会照着建 10 个花瓣实体（玩家凭空多出 5 片花瓣）。
        const _sn = (typeof slotCount === 'function') ? slotCount() : p.slots.length;
        // slotEpoch = 服务端给的槽位权威版本号：低于服务端那份的上行会被丢弃。
        this.net.send({
          t: 'loadout', slots: p.slots.slice(0, _sn),
          subSlots: p.subSlots.slice(0, _sn), hold: p.reloadHold.slice(0, _sn),
          slotEpoch: this._slotEpoch,
        });
      }
      // viewR = 当前可视半径：服务端拿它决定哪些生物醒着跑 AI（见 LocalServer.activeR）。
      const inp = { dx: dir.x, dy: dir.y, mode: p.mode, viewR: this.viewRadius() };
      const iSig = (Math.round(inp.dx * 20) + ', ' + Math.round(inp.dy * 20) + ', '
        + inp.mode + ', ' + Math.round(inp.viewR / 32));
      if (iSig !== this._upInSig) {
        this._upInSig = iSig;
        this._upInAcc = 0;
        this.net.sendInput(inp);
      } else {
        this._upInAcc = (this._upInAcc || 0) + dt;
        if (this._upInAcc >= INPUT_KEEPALIVE_S) { this._upInAcc = 0; this.net.sendInput(inp); }
      }
    }
    this.net.step(dt);
    // 换图兜底校验（见 game-snap.js 的 _pendingMapSync）：net.step 里已经把同帧的 evt 派发完，
    // 此时若 warp 事件已到，_warping=true，这里不会抢跑；只有真正"事件丢了"才直接对齐。
    if (this._pendingMapSync) {
      const ms = this._pendingMapSync;
      this._pendingMapSync = null;
      if (ms.name && ms.name !== this.mapName && !this._warping) {
        this.syncMapFromServer(ms.name, ms.x, ms.y);
      }
    }
    // 快照延迟：_applySnap 里清零，这里累加（本地实现每帧都有快照 -> 恒 ≈ 0）
    this.perf.snapAge += dt;

    // —— 视图层生物：插值坐标推进 + 自身动画计时（AI/移动已归服务端）——
    this._tickMobViews(dt);
    // 其它玩家的花瓣：每帧推进入场/红闪/退场计时，退场播完则回收
    this._tickRemotePlayers(dt);

    // 玩家 vs 昆虫：同一套 physicsPush（反质量 + 动能）。生物速度来自快照（vx/vy），
    // 视图实体不积分位置，速度字段每份快照都会被权威值覆盖。
    // 遁地期间玩家没有碰撞箱：本地预测也必须跳过，否则会看到"地下还在被顶开"。
    if (!p.dead && p.burrowT <= 0) {
      // 只对"可能接触"的生物做推挤：全图 4600+ 只逐个做轮廓判定是纯浪费，
      // 预筛半径必须按【外接尺寸】算（collSize×0.75 ≈ 轮廓最远点），
      // 用等面积圆 r 会漏掉"外形比 r 大得多"的大型生物 —— 那正是玩家钻进怪身体里的原因。
      // （名单来自上面那一次"近处扫描"，这里不再全量遍历。）
      for (const m of near) {
        if (m.dead) continue;
        const dx = m.x - p.x, dy = m.y - p.y;
        const rr = (m.collSize || (m.r || 0) * 2) * 0.78 + p.r + 24;
        if (dx * dx + dy * dy > rr * rr) continue;
        // 与伤害/F3 同一套轮廓。多节生物的节【只推玩家】：
        // 视图节的位置来自快照插值，推它会在链上留下 1 帧的缺口（错位/抖动），
        // 服务端那边同样只把玩家推出链体（见 _pushPlayerOutOfChains）。
        if (m.segIdx != null) physicsPushPlayerOnly(p, m);
        else physicsPushMob(p, m);
      }
    }
    // 残余偏差（快照滞后 / 插值位置不同）按速率收敛，避免攒到阈值再瞬移
    this._predT = (this._predT || 0) + dt;      // 预测轨迹的时间基准（与模拟同一步长）
    this._reconcile(dt);
    if (this._netPos) {
      const ex = this._netPos.x - p.x, ey = this._netPos.y - p.y;
      this.perf.predErr = Math.sqrt(ex * ex + ey * ey);
    }

    // 死亡检测：弹出死亡界面（只弹一次，重生时复位）
    if (p.dead && !this._deathShown) {
      this._deathShown = true;
      UI.showDeathScreen(p.killedBy);
    }
    // 复活复位：角色复活后清掉死亡界面与残留标志（/resphere 走另一条复活路径，
    // 不会触发按钮复活的复位分支，这里做镜像处理保证一致）
    if (!p.dead && this._deathShown) {
      this._deathShown = false;
      this._aggroCleared = false;
      UI.hideDeathScreen();
    }

    // 仇恨豁免：死亡当帧立即把玩家从所有生物的仇恨表里移除。
    // 用独立的一次性标志 _aggroCleared 而不是复用 _deathShown：后者属于死亡界面，
    // 可能因"这一局已经弹过一次"等原因早已是 true，那样仇恨就漏清了。
    if (p.dead && !this._aggroCleared) {
      this._aggroCleared = true;
      this._clearAggro();
    }

    // 掉落物：拾取范围 = 2 × 玩家直径；进入范围后缩小并飞向玩家中心，飞完才真正入包。
    // 停留期间持续冒正方形粒子的时长由掉落概率决定（≤5% 3s / <1% 6s / <0.3% 15s /
    // <0.1% 与 Ultra+ 永久），普通掉落只在落地时炸一次。
    // 掉落物拾取半径 = 基础 DROP_PICK_RANGE + Magnetism 天赋 / Magnet 花瓣的拾取加成（px）
    // 与服务器 combat.js pickup 的 pickRange 同一口径（以前用 p.r×2×DROP_PICK_R = 56，比服务端 140 小）
    const pickR = DROP_PICK_RANGE + ((p.pickupBonus > 0) ? p.pickupBonus : 0);
    for (const d of this.drops) {
      d.update(dt, p);
      const dropDist2 = dist2(d.x, d.y, p.x, p.y);
      if (d.needsRearm && dropDist2 >= pickR * pickR) d.needsRearm = false;
      // 进入范围立刻发起认领：与客户端触发拾取同一刻，服务端校验的是"此刻"的位置，
      // 不再受飞行动画那 0.26s 里玩家继续走动的影响（那是拾取无法确认的主因之一）。
      if (!d.fly && !d.exiting && !d.claimPending && !d.needsRearm && d.pickCooldown <= 0
        && d.popT >= 1 && !p.dead && dropDist2 < pickR * pickR) {
        d.pick();
        if (this.net && d.ids && d.ids.length) this._requestDropClaim(d, 0);
      }
      // 服务端已确认认领：等飞行动画播完再退场（回执先到也不会让卡面凭空消失）。
      if (d.claimDone && d.fly >= 1 && !d.exiting) {
        d.ids = [];
        d.claimPending = false;
        EntityFX.despawn(d, { dur: 0.001 });
      }
      if (EntityFX.done(d)) continue;
      // 持续粒子：时长由掉落概率分级（DropCard.fxDur），不再是"Ultra+ 才有"。
      // 0 = 只有落地那一次 burst；Infinity = 永久迸溅（Ultra+ 或 <0.1%）。
      if (!d.fly && d.fxDur > 0 && d.age < d.fxDur) {
        d.sparkT -= dt;
        if (d.sparkT <= 0) { d.sparkT = 0.07; this.dropSpark(d.x, d.y, d.rarity, 'rise', d.size * 0.5); }
      }
    }
    this.drops = this.drops.filter((d) => !EntityFX.done(d));

    // 高稀有度装备花瓣：持续迸发同稀有度颜色的圆形粒子
    this._tickPetalAura(dt);
    this._tickBubbles(dt);

    // 掉落物粒子 / 光环粒子 / 普通粒子 / 伤害数字
    for (const s of this.dropFx) s.update(dt);
    this.dropFx = this.dropFx.filter((s) => s.life > 0);
    this._tickAuraFx(dt);
    for (const pt of this.particles) pt.update(dt);
    this.particles = this.particles.filter(pt => pt.life > 0);
    for (const d of this.dmgTexts) d.update(dt);
    this.dmgTexts = this.dmgTexts.filter(d => d.life > 0);

    // 【玩家坐标 NaN 兜底】：一次异常位移（0/0、未初始化的击退向量、某个特效把
    // 坐标写成 NaN）就足以让 p.x 变成 NaN，而 NaN 会顺着速度/位置/相机一路传染下去，
    // 永远算不回来 —— 相机每帧都从 p 重算，于是画面永久消失。
    // 这里在算相机【之前】就把它按回上一个已知合法位置，等于"这一帧被弹回原处"，
    // 比整屏黑掉好得多。上一个位置只在这个检查通过后才更新，所以不会被 NaN 污染。
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) {
      const g = this._lastGoodPos || { x: 0, y: 0 };
      p.x = g.x; p.y = g.y;
      p.vx = 0; p.vy = 0;
      if (!this._nanWarned) {
        this._nanWarned = 1;
        console.warn('[update] 玩家坐标不是有限值，已复位到上一个合法位置', g);
      }
    } else {
      this._lastGoodPos = { x: p.x, y: p.y };
    }

    // 相机：默认锁定玩家（主角固定在屏幕中心）。
    // 但走到地图边缘时【不再让视角越界】，而是把相机夹住 —— 环境停住、人物继续走动，
    // 这样屏幕上永远不会出现地图之外的部分（与一档小地图贴边时的行为一致）。
    // 边界按地图真实宽高取（非正方形地图 x/y 各自夹紧）；圆形兜底地图没有 width/tile 时退回 R。
    const mw = (this.map.width && this.map.tile) ? (this.map.width * this.map.tile) / 2 : (this.map.R || 0);
    const mh = (this.map.height && this.map.tile) ? (this.map.height * this.map.tile) / 2 : (this.map.R || 0);
    // 相机缩放：可见的世界范围随 z 变大（z < 1 = 看得更远），夹紧范围跟着放大，
    // 否则拉远后相机会被死死夹在地图中间、边缘反而看不到。
    const _cz = this.camZoom || 1;
    // 夹紧余量同样留出最大抖屏位移 DEATH_SHAKE（世界单位），贴边抖动也不会露出地图外
    const hw = Math.min(this.W / (2 * _cz) + DEATH_SHAKE, mw);
    const hh = Math.min(this.H / (2 * _cz) + DEATH_SHAKE, mh);
    this.camera.x = clamp(p.x, -mw + hw, mw - hw);
    this.camera.y = clamp(p.y, -mh + hh, mh - hh);
    // 【相机缩放】目标 = 1/(1+视野加成)；装备/卸下触角改变视野上限时平滑过渡。
    // 滚轮调节的 _viewT 直接映射到 camZoom（不再额外阻尼）：惯性来自 _viewT 自身，
    // 接近边界不会提前减速/被吸附，积分超出 0/1 时直接截停在边界。
    this._tickViewAdjust(dt);
    const sightMax = Math.max(0, (this.player && this.player.sightBonus) || 0);
    if (this._sightShown == null) this._sightShown = sightMax;
    this._sightShown = damp(this._sightShown, sightMax, 4.5, dt);
    if (Math.abs(this._sightShown - sightMax) < 0.001) this._sightShown = sightMax;
    // 【乘 screenK，但它 >= 1】：大屏把相机等比放大，保证"看到的范围"和 1080p 一致
    // （否则 4K 屏能看见别人看不见的生物）。1080p 及以下 screenK = 1，
    // 相机就是纯 1/(1+sight)，与准备页一致 —— 不会再有"变宽阔、元素变小"。
    const baseZoom = Math.max(1, this.screenK || 1) * VIEW_BASE;
    const viewT = (this._viewT == null) ? 0 : this._viewT;
    // 【视野上限随地图尺寸收缩】：小地图（如 a / b / ant_hole / crystal_room）拉远后
    // 视口会比整张地图还大 → 露出地图外的空白。把 camZoom 下限夹到"视口刚好装下整张地图"
    // 的倍率（可见宽 ≤ 地图宽、可见高 ≤ 地图高），无论怎么拉远都不会露出地图外。
    const zMin = this._mapMinZoom();
    this.camZoomTarget = Math.max(zMin, baseZoom / (1 + sightMax * viewT));
    this.camZoom = Math.max(zMin, baseZoom / (1 + this._sightShown * viewT));
    this._nearR = this.viewRadius() + 300;
    this.shake = Math.max(0, this.shake - dt * 30);
    // 短命特效衰减（闪电折线 / 爆炸环）
    for (let i = this.bolts.length - 1; i >= 0; i--) {
      this.bolts[i].t += dt;
      if (this.bolts[i].t > 0.16) this.bolts.splice(i, 1);
    }
    for (let i = this.bursts.length - 1; i >= 0; i--) {
      this.bursts[i].t += dt;
      if (this.bursts[i].t > 0.35) this.bursts.splice(i, 1);
    }
    // F3 调试屏幕：只在打开时更新（内部再限频 5Hz）
    if (typeof DebugScreen !== 'undefined' && DebugScreen.on) DebugScreen.update(dt);
    // Boss 血条：选目标 + 渐大渐小动画（目标消失后继续收缩到 0）
    if (typeof BossBar !== 'undefined') BossBar.update(dt);


  }

  // ---------------- 战斗结算（25 tick/s 固定步长） ----------------
  // 阵营：花朵本体 + 花瓣 vs 全部昆虫/生物。
  // 每 tick：两个敌对实体接触时，双方【同时】各扣 max(对方攻击 - 己方护甲, 0) 点血。
  // 接触判定一律用生物 SVG 轮廓多边形（圆 vs 多边形）；多边形未就绪时退回圆形。

  // 对生物造成一次伤害：只累计【真实造成的伤害】，被这一击秒杀时立刻把累计值弹出
  // （不等 0.12s 聚合窗口）——否则秒杀只剩一口气的怪时会感觉"没有伤害反馈"。
  // 数值规则：applied = min(伤害, 剩余血量)，所以打 80000 秒 300 血的怪只弹 300。

  // 花瓣被打碎：卡片保持装备，该槽【重新结算装填冷却】——装填完成后花瓣带着
  // 满血重新生成（渐显）。本体不在这里移除：只打 dead 标记，下一帧 _syncPetals
  // 的差分会把它转成退场幽灵（原地放大渐隐），保证消失渐隐与全体实体统一。

  // 昆虫死亡落地：记入图鉴（退场放大渐隐动画由 Mob.draw 负责）
  _onMobKilled(m) {
    this.recordDefeat(m.type.id != null ? m.type.id : m.name, m.rarity);

  }

  _readDir() {
    // 【拖卡时人物不许移动】只要拖拽幽灵还在（含松手后飞回卡槽那一段），
    // 方向输入一律作废：人物按自然减速率停住（不是瞬停，所以不会顿一下）。
    // 键盘移动模式也必须挡 —— 之前只有鼠标模式问了"窗口是否打开"，键盘照样走。
    if (typeof UI !== 'undefined' && UI.isDraggingCard && UI.isDraggingCard()) return { x: 0, y: 0 };
    // 【两种输入模式互斥】：触控模式下只认摇杆，键盘/鼠标一律不参与；
    // 键盘模式下只认键鼠，摇杆的残留值也不参与（防止触屏设备的幽灵触点把人拖走）。
    if (this.inputMode === 'touch') {
      const t = this.touchDir;
      return (t && (t.x || t.y)) ? t : { x: 0, y: 0 };
    }
    // 触控摇杆优先：手机上没有键盘，且摇杆是"当前手指位置"的绝对意图
    if (this.touchDir && (this.touchDir.x || this.touchDir.y)) return this.touchDir;
    if (this.moveMode === 'mouse') return this._readMouseDir();
    // 方向 = 当前按住的所有方向键的组合（WASD 与方向键等价、可混按）。
    // 逐个物理键独立判断：多个键同时按住就是对角移动，绝不互相覆盖。
    const s = this._down || (this._down = new Set());
    let dx = 0, dy = 0;
    if (s.has('ArrowUp') || s.has('KeyW')) dy -= 1;
    if (s.has('ArrowDown') || s.has('KeyS')) dy += 1;
    if (s.has('ArrowLeft') || s.has('KeyA')) dx -= 1;
    if (s.has('ArrowRight') || s.has('KeyD')) dx += 1;
    return { x: dx, y: dy };
  }

  // 鼠标移动模式（默认；设置窗口里勾选"键盘移动"可切换）：花朵朝指针方向移动，实现精确角度；
  // 指针与人物的距离 -> 目标速度占比(0..1)，距离达 3×主角直径(=6r)即达到键盘最大速度，再远封顶。
  // 返回 dir 的模长 = 速度占比，由 Player.update 的 min(len,1) 缩放目标速度，
  // 并复用键盘同款 rate 9/4 平滑加减速；指针距人物极近时归零（平滑停下）。
  // 有窗口打开（背包/图鉴）时【不传递移动欲望】(返回 0)，让人物按自然减速率渐停（不卡顿）；
  // 朝向由 update() 单独平滑跟踪鼠标（眼睛跟随但不走动）。
  _readMouseDir() {
    const p = this.player;
    if (!this.mouse || !p) return { x: 0, y: 0 };
    // 屏幕 -> 世界（渲染 translate(W/2-camX*z, H/2-camY*z) + scale(z) 的逆变换）
    const _mz = this.camZoom || 1;
    const mx = (this.mouse.x - this.W / 2) / _mz + this.camera.x;
    const my = (this.mouse.y - this.H / 2) / _mz + this.camera.y;
    const dx = mx - p.x, dy = my - p.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 1e-3) return { x: 0, y: 0 };
    // 只要【任意窗口】开着就停止鼠标驱动的移动（统一走 UI.isAnyWindowOpen，
    // 以后新增窗口不必再逐个补判断 —— 之前漏了设置窗口就是这个问题）。
    // 管理端大弹窗不登记进窗口表（它要盖住一切），所以在这里单独问一句，
    // 否则编辑别人背包时自己的花会一直朝鼠标方向跑。
    if (typeof UI !== 'undefined' && UI.isAnyWindowOpen && UI.isAnyWindowOpen()) {
      return { x: 0, y: 0 };
    }
    if (typeof AdminModal !== 'undefined' && AdminModal.isOpen()) return { x: 0, y: 0 };
    const frac = Math.min(dist / (3 * (2 * p.r)), 1);   // 3 倍主角直径封顶
    return { x: dx / dist * frac, y: dy / dist * frac };
  }



  // 伤害 / 回血反馈数值的唯一出口；图像设置关掉时直接不生成。
  spawnText(x, y, text, color) {
    if (typeof Settings !== 'undefined' && Settings.get('showFeedback') === false) return;
    this.dmgTexts.push(new DamageText(x, y, text, color));
  }
  spawnParticles(x, y, color, n) {
    for (let i = 0; i < n; i++) this.particles.push(new Particle(x, y, color));
  }

  // 取世界坐标处【画布上已画出的地面颜色】（遁地起土粒子用）。
  // 必须只在"背景 + 瓦片"画完、实体尚未绘制的时刻调用（见 render 的调色点）。
  // getImageData 不吃 canvas 变换，所以坐标要自己换算到设备像素。
  _groundColorAt(wx, wy, camX, camY, z, shx, shy) {
    try {
      const dpr = this.dpr || 1;
      const sx = Math.round(((wx - camX) * (z || 1) + this.W / 2 + (shx || 0)) * dpr);
      const sy = Math.round(((wy - camY) * (z || 1) + this.H / 2 + (shy || 0)) * dpr);
      if (sx < 0 || sy < 0 || sx >= this.canvas.width || sy >= this.canvas.height) return '#1ea761';
      const d = this.ctx.getImageData(sx, sy, 1, 1).data;
      if (d && d[3] > 8) return 'rgba(' + d[0] + ',' + d[1] + ',' + d[2] + ',' + (d[3] / 255) + ')';
    } catch (e) { /* 画布被污染（file://）：退回草地绿 */ }
    return '#1ea761';
  }

  // 掉落物的落点必须"站得住"。
  // 生物经常死在贴着墙的地方（击退、挤位、或者半截身子本来就压在墙边上），
  // 落点 = 死亡点 + 排布偏移，算出来就可能正好落在墙里 —— 那张卡从此永远捡不到。
  // 这里把偏移校回可站立位置：先试原位，不行就沿着"朝死亡点收缩"的比例试，
  // 死亡点自己也在墙里（嵌墙击杀）时，再绕它扫两圈找最近的空地。
  // 半径取卡片的一半：卡是平铺在地上的，只要卡心周围半张卡是空地就不会被墙吃掉。
  _dropSpot(x, y, off) {
    const m = this.map;
    const r = DROP_SIZE * 0.5;
    const free = (px, py) => (!m || typeof m.canStandAt !== 'function') ? true : m.canStandAt(px, py, r);
    const ox = off ? off.x : 0, oy = off ? off.y : 0;
    if (free(x + ox, y + oy)) return off;          // 常规情况：一次就中
    for (let k = 0.75; k > 0; k -= 0.25) {         // ① 朝死亡点收缩
      if (free(x + ox * k, y + oy * k)) return { x: ox * k, y: oy * k };
    }
    for (const rad of [DROP_SIZE * 1.2, DROP_SIZE * 2.4, DROP_SIZE * 4]) {   // ② 绕死亡点扫
      for (let i = 0; i < 16; i++) {
        const a = (i / 16) * Math.PI * 2;
        const px = x + Math.cos(a) * rad, py = y + Math.sin(a) * rad;
        if (free(px, py)) return { x: px - x, y: py - y };
      }
    }
    return off;   // 整片都是墙（理论上不会）：保持原样，宁可视觉上贴墙也不静默丢卡
  }

  // ---------- 地面掉落物 ----------
  // 生物死亡：掉落【已由服务端掷好】（ev.drops，每件带 id），这里只建视图。
  //   · 1 件：正中央；2 件：水平并排；3~6 件：环形
  //   · 与附近已有的【完全相同卡牌】堆叠到同一张卡上（数量角标 +1，id 全部记下）
  //   · 每张新卡落地时炸一次正方形粒子；持续冒粒子的时长按【掉落概率】分级
  spawnServerDrops(items, x, y) {
    if (!items || !items.length || x == null || y == null) return;
    const fresh = [];
    for (const it of items) {
      const defaultLifeTicks = (DROP_LIFETIME_TICKS[it.rarity] != null)
        ? DROP_LIFETIME_TICKS[it.rarity] : DROP_LIFETIME_TICKS.common;
      const lifeTicks = Number.isInteger(it.lifeTicks) && it.lifeTicks >= 0
        ? it.lifeTicks : (it.lifeTicks === null && defaultLifeTicks === Infinity ? null : defaultLifeTicks);
      const normalized = Object.assign({}, it, { lifeTicks });
      let merged = false;
      for (const d of this.drops) {
        if (d.fly || d.claimPending || d.exiting || !d.ids) continue;
        if (d.slug === it.slug && d.rarity === it.rarity && d.lifeTicks === lifeTicks
          && dist(d.x, d.y, x, y) < 120) {
          d.count++;
          d.ids.push(it.id);
          const fx = dropFxDuration(it.rarity, it.chance);
          if (fx > d.fxDur) d.fxDur = fx;
          merged = true;
          break;
        }
      }
      if (!merged) fresh.push(normalized);
    }
    const n = fresh.length;
    const gap = DROP_SIZE * 2.0;              // 卡与卡之间的间距（多张时进一步拉开，避免视觉粘连）
    for (let i = 0; i < n; i++) {
      const it = fresh[i];
      const type = (typeof getPetal === 'function') ? getPetal(it.svg) : null;
      const off = this._dropSpot(x, y, dropLayoutOffset(i, n, gap));
      // 出生在死亡点，由 DropCard 自己"弹"到目标位置（见 DROP_POP_T）
      const d = new DropCard(it.slug, it.svg, it.rarity, type ? type.name : (it.slug || ''),
        x, y, off, it.chance, it.lifeTicks);
      d.ids = [it.id];                        // 拾取时按这些 id 向服务端认领
      d.petalType = type || null;             // 拾取后优先填槽时直接复用同一份花瓣类型
      this.drops.push(d);
      this.dropSpark(x, y, d.rarity, 'burst', d.size * 0.5);   // 落地烟花在死亡点炸开
    }
  }

  _dropClaimNotice(key, fallback) {
    if (typeof Chat !== 'undefined' && Chat.push) {
      Chat.push({ kind: 'sys', text: (typeof I18N !== 'undefined') ? I18N.t(key, fallback) : fallback });
    }
  }

  _finishDropClaim(d) {
    if (!d) return;
    d.ids = [];
    d.count = 0;
    d.picked = false;
    d.claimPending = false;
    d.claimDone = true;
    // 回执到达时飞行可能还没播完：交给主循环在 fly>=1 后退场；已经飞完/没在飞的直接退场。
    if (!d.fly || d.fly >= 1 || d.exiting) EntityFX.despawn(d, { dur: 0.001 });
  }

  _restoreDropClaim(d, ids) {
    if (!d || !ids || !ids.length) { this._finishDropClaim(d); return; }
    d.ids = ids.slice();
    d.count = d.ids.length;
    d.picked = false;
    d.claimPending = false;
    d.claimDone = false;
    d.fly = 0;
    d.x = d.sx; d.y = d.sy;
    d.fxAlpha = null;
    d.needsRearm = true;
    d.pickCooldown = 0.75;
  }

  _requestDropClaim(d, attempt) {
    if (!d || !this.net || !d.ids || !d.ids.length) return;
    const net = this.net;
    const ids = d.ids.slice();
    d.claimPending = true;
    Promise.resolve().then(() => net.request('pickup', { ids })).then((r) => {
      if (this.net !== net) return;
      if (!r || !r.inventory || typeof r.inventory !== 'object'
        || !Number.isInteger(r.picked) || r.picked < 0
        || !Array.isArray(r.pickedIds) || !Array.isArray(r.alreadyPickedIds)
        || !Array.isArray(r.retryableIds) || r.picked !== r.pickedIds.length) {
        throw new Error('invalid pickup reply');
      }
      if (typeof UI !== 'undefined' && UI._applyInventory) UI._applyInventory(r.inventory);
      const requested = new Set(ids);
      const confirmedList = [];
      const confirmed = new Set();
      for (const id of r.pickedIds.concat(r.alreadyPickedIds)) {
        if (!requested.has(id) || confirmed.has(id)) continue;
        confirmed.add(id);
        confirmedList.push(id);
      }
      // 服务端已把卡记进库存；这里立刻走「取卡 → 优先填空槽」的统一链路恢复旧拾取体验。
      // 卡面类型/稀有度来自本地掉落视图（同一份服务端掉落数据），实际装备仍由服务端 take/loadout 校验。
      if (confirmedList.length) {
        this._autoFillPicked(d, confirmedList);
        if (typeof Tutorial !== 'undefined' && Tutorial.notify) {
          const ty = this._dropPetalType(d);
          Tutorial.notify('pickup', { key: ty ? ty.key : d.slug, rarity: d.rarity });
        }
      }
      const retryable = new Set(r.retryableIds.filter((id) => requested.has(id)));
      const retryIds = ids.filter((id) => !confirmed.has(id) && retryable.has(id));
      const unavailable = ids.filter((id) => !confirmed.has(id) && !retryable.has(id));
      if (retryIds.length) {
        this._restoreDropClaim(d, retryIds);
        this._dropClaimNotice(retryIds.length < ids.length
          ? 'UI/Drop/PickupPartial' : 'UI/Drop/PickupRetry',
        retryIds.length < ids.length
          ? 'Some drops could not be claimed. Move away and back to retry.'
          : 'Pickup could not be confirmed. Move away and back to retry.');
      } else {
        this._finishDropClaim(d);
        if (unavailable.length) this._dropClaimNotice('UI/Drop/PickupUnavailable',
          'A drop expired or is no longer available. Inventory was synchronized.');
      }
    }).catch(() => {
      if (this.net !== net) return;
      if (attempt < 1) { this._requestDropClaim(d, attempt + 1); return; }
      this._restoreDropClaim(d, ids);
      this._dropClaimNotice('UI/Drop/PickupNetwork',
        'Pickup could not be confirmed. The drop is visible again; move away and back to retry.');
      Promise.resolve().then(() => net.request('inv', { op: 'get' })).then((r) => {
        if (this.net === net && r && r.inventory && typeof UI !== 'undefined' && UI._applyInventory) {
          UI._applyInventory(r.inventory);
        }
      }).catch(() => {});
    });
  }

  // 高稀有度装备花瓣的光环：在花瓣实体位置持续冒【同稀有度颜色】的圆形粒子（Particle）。
  //   规则：任意花瓣只要稀有度是 super / eternal；外加 ultra 的 Basic（目前 ultra 只有它）。
  //   节流到 AURA_INTERVAL（基准 0.09s，密度倍率 1.6 => 0.05625s）一颗，
  //   避免 8 个 eternal 花瓣一起把粒子数量拉满。
  //   粒子进的是 auraFx（画在花瓣【之下】），不是普通 particles。
  // 光环粒子对所有玩家生效（本地 + 其它玩家）：别人的 eternal 花瓣也要冒粒子。
  _tickPetalAura(dt) {
    this._auraAcc = (this._auraAcc || 0) + dt;
    if (this._auraAcc < AURA_INTERVAL) return;
    this._auraAcc = 0;
    if (this.player && !this.player.dead) this._emitPetalAura(this.player);
    if (this.remotePlayers) {
      for (const v of this.remotePlayers.values()) if (!v.gone && !v.dead) this._emitPetalAura(v);
    }
  }
  // 光环粒子按【拥有者】存放（p.auraFx）：绘制时紧贴在该玩家花瓣之前，
  // 于是"别人的粒子"不会盖到"别人的花瓣"上面 —— 与本地玩家完全是同一个图层关系。
  _tickAuraFx(dt) {
    const one = (p) => {
      if (!p || !p.auraFx || !p.auraFx.length) return;
      for (const pt of p.auraFx) pt.update(dt);
      p.auraFx = p.auraFx.filter((pt) => pt.life > 0);
    };
    one(this.player);
    if (this.remotePlayers) for (const v of this.remotePlayers.values()) one(v);
  }
  // ---------------- 头顶说话气泡 ----------------
  // 与卡牌悬浮框同源：半透明灰底 + 圆角、无描边（不描边 = 不抢画面）。
  // 位置每帧从拥有者的【当前】坐标取，因此跟随且零延迟；只有"聊天框能收到这条消息的人"
  // 才会生成气泡（服务端只把 chat 事件发给能听到的人）。
  _pushBubble(ev) {
    const text = String(ev.text == null ? '' : ev.text).trim();
    if (!text) return;
    const sid = (ev.sid == null) ? null : ev.sid;
    const from = ev.from || null;
    // 同一个人连说两句：新气泡顶掉旧的（头顶只留最新一句，不叠一摞）
    const i = this.bubbles.findIndex((b) => (sid != null) ? b.sid === sid : b.from === from);
    if (i >= 0) this.bubbles.splice(i, 1);
    this.bubbles.push({ sid, from, text, t: 0 });
    while (this.bubbles.length > 6) this.bubbles.shift();
  }

  _tickBubbles(dt) {
    if (!this.bubbles.length) return;
    for (const b of this.bubbles) b.t += dt;
    this.bubbles = this.bubbles.filter((b) => b.t < BUBBLE_LIFE);
  }

  // ---------------- 公会 / 小队（快照镜像） ----------------
  // 数据全部来自服务端 attachSocial（不做任何本地推算）：
  //   snap.sq 自己的小队（≤4 人，含 hp/坐标/死亡）   -> 小队面板、小地图粉点、队员死亡标记
  //   snap.gd 同一张图里的会友位置                   -> 小地图蓝点
  //   snap.players[i].gt 其他玩家的公会标签          -> 名牌右侧 [TAG]
  // 快照里没有 = 不在队 / 不在会：一律清空（面板与点随之消失）。
  _applySocial(snap) {
    this.sq = (snap && snap.sq && snap.sq.members && snap.sq.members.length) ? snap.sq : null;
    this.gd = (snap && snap.gd && snap.gd.length) ? snap.gd : null;
    const sids = this._squadSids || (this._squadSids = new Set());
    sids.clear();
    if (this.sq) for (const m of this.sq.members) if (!m.me) sids.add(m.sid);
    // 名牌标签：按 players[] 的记录逐条回填（视图对象可能是上一帧建的）
    if (this.remotePlayers && snap && snap.players) {
      for (const sp of snap.players) {
        if (!sp) continue;
        const v = this.remotePlayers.get(sp.id);
        if (v) v.gt = sp.gt || '';
      }
    }
  }

  // 别人名牌的补充绘制：公会标签 [TAG]（名字右侧、更暗的小字）+ 同队成员名字粉色。
  // 名字/血条本身由 Player.drawRemotePlate 画（共享引擎，不改）；这里只补它没有的两样，
  // 坐标与字号必须与 drawRemotePlate 用同一套公式，否则会画歪。
  _drawSocialPlate(ctx, rp) {
    if (!rp || rp.dead || rp.burrowT > 0) return;
    if ((typeof Settings !== 'undefined') && Settings.get('showMobHpBar') === false) return;
    const pink = this._squadSids && this._squadSids.has(rp.id);
    if (!pink && !rp.gt) return;
    const fs = 12.6 * 0.6 * 1.2;                       // 与 Player.drawRemotePlate 同一字号
    const nameY = rp.y + rp.r * 1.2 + fs * 1.05;       // 与那两行的 bodyBottom / nameY 一致
    const bw = rp._plateW || HPBAR_W;
    const bx = rp.x - bw / 2;
    ctx.save();
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.lineJoin = 'round';
    ctx.miterLimit = 2;
    let tx = bx;
    if (rp.name) {
      ctx.font = `800 ${fs.toFixed(1)}px ${CardRenderer.FONT}`;
      ctx.lineWidth = fs * 0.16;
      ctx.strokeStyle = '#000';
      const w = ctx.measureText(rp.name).width;
      // 同队成员：名字改画粉色（官方口径）。白色那层已经由 drawRemotePlate 画好，
      // 这里在原位置用同一段文字盖一层 —— 完全不碰共享引擎的绘制代码。
      if (pink) {
        ctx.strokeText(rp.name, bx, nameY);
        ctx.fillStyle = '#ff8fd8';
        ctx.fillText(rp.name, bx, nameY);
      }
      tx = bx + w + fs * 0.35;
    }
    if (rp.gt) {
      // 公会标签：小一号，同色系更暗（白字系 -> 灰白），黑描边与名字同一口径
      const tf2 = fs * 0.8;
      ctx.font = `800 ${tf2.toFixed(1)}px ${CardRenderer.FONT}`;
      ctx.lineWidth = tf2 * 0.18;
      ctx.strokeStyle = '#000';
      const tag = '[' + rp.gt + ']';
      ctx.strokeText(tag, tx, nameY);
      ctx.fillStyle = '#c3c3c3';
      ctx.fillText(tag, tx, nameY);
    }
    ctx.restore();
  }

  // 队员死亡标记：在其身体位置画一个圆圈 + 一个左右摆动的箭头指向它。
  // 摆动的时间基准用玩家身上的模拟时钟 simT（每步 +dt 累加），不用墙钟、也不用 setTimeout。
  _drawSquadMarks(ctx) {
    const sq = this.sq;
    if (!sq || !sq.members || !sq.members.length) return;
    const t = (this.player && this.player.simT) || 0;
    const sway = Math.sin(t * 3) * 0.5;                 // 左右摆动（弧度）
    for (const m of sq.members) {
      if (!m || !m.dead || m.me) continue;              // 自己的尸体由死亡界面表示
      const R = 30;
      ctx.save();
      ctx.beginPath();
      ctx.arc(m.x, m.y, R, 0, TAU);
      ctx.strokeStyle = '#ff7ad1';
      ctx.lineWidth = 2.5;
      ctx.stroke();
      // 箭头挂在圆圈外侧，从正上方左右摆动，始终指向圆心
      const a = -Math.PI / 2 + sway;
      ctx.translate(m.x + Math.cos(a) * (R + 13), m.y + Math.sin(a) * (R + 13));
      ctx.rotate(a - Math.PI / 2);
      ctx.beginPath();
      ctx.moveTo(0, -10); ctx.lineTo(7, 5); ctx.lineTo(-7, 5);
      ctx.closePath();
      ctx.fillStyle = '#ff7ad1';
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#000';
      ctx.stroke();
      ctx.restore();
    }
  }

  // 气泡的归属：自己 = this.player；别人 = remotePlayers.get(sid)。
  // sid 缺失（本地单人）时退化成按名字匹配。
  _bubbleOwner(b) {
    const myId = this.net ? this.net.playerId : null;
    if (b.sid != null) {
      if (myId != null && b.sid === myId) return this.player;
      if (this.remotePlayers) {
        const v = this.remotePlayers.get(b.sid);
        if (v) return v;
      }
      return null;
    }
    const me = this.player;
    if (me && b.from && me.name === b.from) return me;
    if (this.remotePlayers) {
      for (const v of this.remotePlayers.values()) if (v.name === b.from) return v;
    }
    return null;
  }

  _drawBubbles(ctx) {
    if (!this.bubbles.length) return;
    ctx.save();
    ctx.font = '700 14px Ubuntu, "Noto Sans SC", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const padX = 9, padY = 6, lh = 18;
    for (const bb of this.bubbles) {
      const o = this._bubbleOwner(bb);
      // 死亡不影响说话：尸体头顶照样冒泡（只是尸体本身躺着不动）
      if (!o || o.gone || o.x + o.y === 0) continue;
      // 折行：中文没有空格，按字符累加量宽
      const lines = [];
      let cur = '';
      for (const ch of bb.text) {
        if (ch === '\n') { lines.push(cur); cur = ''; continue; }
        const test = cur + ch;
        if (cur && ctx.measureText(test).width > BUBBLE_MAX_W) { lines.push(cur); cur = ch; }
        else cur = test;
      }
      if (cur) lines.push(cur);
      if (lines.length > BUBBLE_MAX_LINES) {
        lines.length = BUBBLE_MAX_LINES;
        lines[BUBBLE_MAX_LINES - 1] = lines[BUBBLE_MAX_LINES - 1].slice(0, -1) + '…';
      }
      let w = 0;
      for (const l of lines) w = Math.max(w, ctx.measureText(l).width);
      const bw = w + padX * 2, bh = lines.length * lh + padY * 2;
      // 入场：easeOutBack（快速渐大 + 一点回弹）；退场：最后 BUBBLE_OUT 秒渐隐并微缩
      const pin = Math.min(1, bb.t / BUBBLE_IN);
      const q = pin - 1, e = 1.70158;
      const back = 1 + (e + 1) * q * q * q + e * q * q;
      const pout = Math.max(0, (bb.t - (BUBBLE_LIFE - BUBBLE_OUT)) / BUBBLE_OUT);
      const alpha = 1 - Math.min(1, pout);
      const scl = (0.4 + 0.6 * back) * (1 - 0.08 * pout);
      // 底部中心锚在头顶（名字上方），缩放从底部中心冒出来
      const bx = o.x;
      const by = o.y - o.r * 1.75 - 10;
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(bx, by);
      ctx.scale(scl, scl);
      // 圆角矩形（无描边，与悬浮框同色同透明度）
      const r = 9, x0 = -bw / 2, y0 = -bh;
      ctx.beginPath();
      ctx.moveTo(x0 + r, y0);
      ctx.arcTo(x0 + bw, y0, x0 + bw, y0 + bh, r);
      ctx.arcTo(x0 + bw, y0 + bh, x0, y0 + bh, r);
      ctx.arcTo(x0, y0 + bh, x0, y0, r);
      ctx.arcTo(x0, y0, x0 + bw, y0, r);
      ctx.closePath();
      ctx.fillStyle = 'rgba(0,0,0,0.5)';   // 与卡牌悬浮框同一口径：半透明纯正黑
      ctx.fill();
      ctx.fillStyle = '#fff';
      for (let i = 0; i < lines.length; i++) {
        ctx.fillText(lines[i], 0, y0 + padY + lh * (i + 0.5));
      }
      ctx.restore();
    }
    ctx.restore();
  }

  _emitPetalAura(p) {
    if (!p) return;
    const petals = p.petals || [];
    const accessories = p.accessories || [];
    if (!petals.length && !accessories.length) return;
    for (const b of petals) {
      if (b.dead || !b.card) continue;
      const t = b.card.type, r = b.card.rarity;
      if (!t) continue;
      // 高稀有度光环：判定在 data.js（petalHasAura），不在这里按 slug 分支
      const hot = petalHasAura(t, r);
      if (!hot) continue;
      const col = (typeof RARITIES !== 'undefined' && RARITIES[r]) ? RARITIES[r].color : '#fff';
      (p.auraFx || (p.auraFx = [])).push(new Particle(b.x, b.y, col));
    }
    for (const a of accessories) {
      const r = a.card && a.card.rarity;
      if (r !== 'super' && r !== 'eternal') continue;
      const col = (typeof RARITIES !== 'undefined' && RARITIES[r]) ? RARITIES[r].color : '#fff';
      (p.auraFx || (p.auraFx = [])).push(new Particle(p.x, p.y, col));
    }
  }

  // 生成掉落物粒子：burst = 一次炸开若干颗；rise = 单颗上冒（持续档每次调用一颗）
  // half = 卡片半边长：粒子从卡面【四周边缘】冒出（不是从中心点冒出）
  dropSpark(x, y, rarity, mode, half) {
    const col = (typeof RARITIES !== 'undefined' && RARITIES[rarity]) ? RARITIES[rarity].color : '#fff';
    const n = mode === 'burst' ? 14 : 1;
    for (let i = 0; i < n; i++) this.dropFx.push(new DropSpark(x, y, col, mode, half));
  }

  // 召唤物底部的金色光环：金色半透明圆环，粗细缓慢起伏，半径随等级略增。
  // 图层由调用点保证（画在所有生物之前），所以它永远在生物脚下。
  // 圆心 = 召唤物本体中心；相位按实体种子错开，避免整屏召唤物同步呼吸。
  _drawSummonHalos(ctx, list) {
    if (!list || !list.length) return;
    const now = (typeof performance !== 'undefined' ? performance.now() : Date.now()) / 1000;
    let started = false;
    for (const m of list) {
      if (!m || !m.isSummon || m.dead) continue;
      if (!started) {
        ctx.save();
        ctx.strokeStyle = SUMMON_HALO_COLOR;
        ctx.globalAlpha = SUMMON_HALO_ALPHA;
        started = true;
      }
      const lv = Math.max(1, m.level || 1);
      const lvK = 1 + Math.min(SUMMON_HALO_LEVEL_MAX, (lv - 1) * SUMMON_HALO_LEVEL_K);
      // 下限 9px：0.25 倍的召唤物本体半径只有 ~3px，光环不能跟着缩到看不见
      const r = Math.max(9, (m.r || 6) * SUMMON_HALO_R_K * lvK);
      // 粗细：±0.06r 的缓慢正弦（周期 ≈ 3.3s），基线 0.16r
      const ph = ((m.seed || 0) % 1000) / 159.15;      // 0..2π
      ctx.lineWidth = r * (0.16 + 0.06 * Math.sin(now * 1.9 + ph));
      ctx.beginPath();
      ctx.arc(m.x, m.y, r, 0, TAU);
      ctx.stroke();
    }
    if (started) ctx.restore();
  }

  // /tp 目标标记：实心红点 + 一圈脉冲 + 四向短线（长距离也一眼能定位）
  _drawTpMarker(ctx) {
    const t = this.tpTarget;
    if (!t) return;
    const now = (typeof performance !== 'undefined' ? performance.now() : Date.now()) / 1000;
    const pulse = (now * 1.4) % 1;
    ctx.save();
    ctx.translate(t.x, t.y);
    ctx.globalAlpha = 0.55 * (1 - pulse);
    ctx.strokeStyle = '#ff2b2b';
    ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(0, 0, 10 + pulse * 26, 0, TAU); ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#ff2b2b';
    ctx.beginPath(); ctx.arc(0, 0, 7, 0, TAU); ctx.fill();
    ctx.lineWidth = 2; ctx.strokeStyle = '#000'; ctx.stroke();
    ctx.strokeStyle = 'rgba(255,43,43,.85)';
    ctx.beginPath();
    ctx.moveTo(-16, 0); ctx.lineTo(-9, 0);
    ctx.moveTo(9, 0); ctx.lineTo(16, 0);
    ctx.moveTo(0, -16); ctx.lineTo(0, -9);
    ctx.moveTo(0, 9); ctx.lineTo(0, 16);
    ctx.stroke();
    ctx.restore();
  }

  // ---------- 渲染 ----------
  render() {
    const ctx = this.ctx;
    // 传送门黑屏加载期间整屏被纯黑遮罩盖住：跳过世界渲染，把主线程让给黑屏里的
    // 地图加载/瓦片预热（瓦片预热按 rAF 分片 yield，渲染一停每帧就快得多）。
    if (typeof Transition !== 'undefined' && Transition._blackout) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    // 左上角玩家状态框（头像/血条/等级条）：每帧刷新，只在数值变化时写 DOM
    if (typeof UI !== 'undefined' && UI.updatePlayerHud) UI.updatePlayerHud(this.player);
    // 准备页（Connecting / Ready）阶段不渲染任何世界内容：
    // Loading 蒙版是渐隐撤掉的，画布在那 450ms 里已经可见；若照常渲染，
    // 会先闪一下玩家/瓦片才进入准备页。这里只铺一层与 #connect 相同的底色。
    // 入服（点 Ready）之后才真正开始画世界。
    // _holdWorld = 回退转场期间：连接已经断了但画面要冻在最后一帧，
    // 否则"准备页从圆孔外收束"时孔里会是一片底色。
    if (!this.joined && !this._holdWorld) {
      ctx.fillStyle = '#1ea761';
      ctx.fillRect(0, 0, this.W, this.H);
      return;
    }
    ctx.clearRect(0, 0, this.W, this.H);

    // 相机 / 缩放一旦变成 NaN（某个特效算出 0/0、某个实体的坐标被写成 NaN），
    // ctx.translate(NaN) 会让【整个画面】永久消失 —— 看起来就是"地图瓦片和小地图
    // 突然全都不显示了"。而且 NaN 会传染：相机每帧都从玩家位置重算，玩家是 NaN
    // 就永远是 NaN。这里就地复位，宁可这一帧视角跳一下，也不能整屏黑掉。
    if (!Number.isFinite(this.camera.x) || !Number.isFinite(this.camera.y)) {
      const _p = this.player;
      this.camera.x = (_p && Number.isFinite(_p.x)) ? _p.x : 0;
      this.camera.y = (_p && Number.isFinite(_p.y)) ? _p.y : 0;
      if (!this._nanWarned) {
        this._nanWarned = 1;
        console.warn('[render] 相机坐标不是有限值，已复位（player=', _p && _p.x, _p && _p.y, '）');
      }
    }
    if (!Number.isFinite(this.camZoom) || this.camZoom <= 0) this.camZoom = 1;
    const camX = this.camera.x, camY = this.camera.y;
    // 【相机缩放】z = 1 正常；z < 1 = 镜头拉远 = 能看到的世界范围变大（Antennae 的视野扩大）。
    // 世界 -> 屏幕：sx = (wx - camX) * z + W/2  ⇒  translate 要乘 z，再整体 scale(z)。
    // z 是【平滑过渡】的（见 update 里的阻尼），装备/卸下触角时不会瞬变。
    const z = this.camZoom || 1;
    // 可见范围（世界单位）：屏幕 W/H 对应 W/z、H/z 的世界长度。
    const vw = this.W / z, vh = this.H / z;
    // 抖动幅度随视野缩放等比例缩小：视野拉远（z 变小）时屏幕位移 × z，
    // 世界内看到的相对抖动幅度不变，不会因为生物变小而晃得看不清。
    const shakeAmp = this.shake * z;
    let shx = 0, shy = 0;
    if (shakeAmp > 0) { shx = rand(-shakeAmp, shakeAmp); shy = rand(-shakeAmp, shakeAmp); }

    // 背景：先铺一层草地绿（屏幕空间），瓦片就绪后会在世界空间叠加其上。
    ctx.fillStyle = '#1ea761';
    ctx.fillRect(0, 0, this.W, this.H);

    ctx.save();
    ctx.translate(this.W / 2 - camX * z + shx, this.H / 2 - camY * z + shy);
    ctx.scale(z, z);

    // 真实花园瓦片（实时、仅可见区域）
    if (this.gardenData && this.gardenData.layers.length) {
      try { drawGardenTiles(ctx, this.gardenData, camX, camY, vw, vh); }
      catch (e) { console.error('[drawGardenTiles]', e); }
    }

    // 传送门：画在【瓦片之上、实体之下】—— 它是地面上的东西，人和怪都从上面走过去
    // 时间基准用墙钟：外环呼吸是纯装饰，不该跟着模拟步长跳。
    try { this.drawPortals(ctx, (performance.now ? performance.now() : Date.now()) / 1000); }
    catch (e) { console.error('[drawPortals]', e); }

    // 遁地（Shovel）：阴影铺在【所有实体之下】（地面上方、网与掉落物之下）；
    // 起土粒子在这里生成 —— 此刻画布上只有背景与瓦片，取到的就是脚下瓦片的实际颜色。
    const bp = this.player;
    if (bp && bp.burrowT > 0) {
      try { bp.drawBurrowShadow(ctx); } catch (e) { console.error('[draw burrow]', e); }
      if (this._burrowFxPending) {
        this._burrowFxPending = false;
        const col = this._groundColorAt(bp.x, bp.y, camX, camY, z, shx, shy);
        this.spawnParticles(bp.x, bp.y, col, 16);
      }
    }
    // 其它玩家遁地：同样只留一片地面阴影（否则别人看起来只是"站着不动、花瓣没了"）
    if (this.remotePlayers && this.remotePlayers.size) {
      for (const rp of this.remotePlayers.values()) {
        if (rp.gone || rp.dead || !(rp.burrowT > 0)) continue;
        try { rp.drawBurrowShadow(ctx); } catch (e) { console.error('[draw burrow]', e); }
      }
    }

    // 场地型实体（网）：铺在最底层 —— 掉落物、生物、玩家全在它上面。
    // 【唯一数据源】player.netWebs（玩家网 + 蜘蛛网合并），不再有第二份客户端镜像。
    try {
      if (this.player) this.player.drawWebs(ctx);
    } catch (e) { console.error('[draw webs]', e); }
    // 地面层：掉落物粒子 -> 生物掉落物
    // （粒子在掉落卡【之下】，掉落卡整体又在实体与玩家尸体之下）
    // 逐个兜异常：这些对象是【击杀瞬间才新建】的，也是最容易带着非法数值的一批。
    // 一个坏粒子不该把这一帧剩下的东西（含下一帧的循环）一起带走。
    for (const s of this.dropFx) { try { s.draw(ctx); } catch (e) { console.error('[draw dropFx]', e); } }
    for (const d of this.drops) { try { d.draw(ctx); } catch (e) { console.error('[draw drop]', e); } }
    for (const projectile of this.hornetProjectiles.values()) {
      // 挂载态的绒球（还长在蒲公英上）由本体自己画（见 MobFX 的 dandelion.drawBody），
      // 这里只画飞出去的，避免同一颗画两遍。
      if (projectile.flight === false) continue;
      // 种类分派：Dandelion 绒球是圆形（程序化），Hornet 尾针走贴图
      try {
        if (projectile.kind === 'puff') MobFX.drawPuff(ctx, projectile, projectile.drawSize || 12, 1);
        else if (projectile.kind === 'pea') {
          // Mantis 豌豆：绿色小球（纯色填充 + 深色描边）
          const r = (projectile.drawSize || 14) * 0.42;
          ctx.beginPath(); ctx.arc(projectile.x, projectile.y, r, 0, TAU);
          ctx.fillStyle = '#7fbf3f'; ctx.fill();
          ctx.lineWidth = Math.max(1.5, r * 0.22); ctx.strokeStyle = '#3c6e1e'; ctx.stroke();
        }
        else if (projectile.art === 'pearl') {
          // Shell 珍珠：用 pearl 花瓣素材（32.svg）画实体（纯色贴图，无渐变）
          const cv = (typeof CardRenderer !== 'undefined' && CardRenderer.artCanvas)
            ? CardRenderer.artCanvas('32', 128) : null;
          if (cv && typeof drawPetalArt === 'function') drawPetalArt(ctx, cv, projectile.drawSize || 16, projectile.x, projectile.y, 0, 1, 1);
          else MobFX.drawMissile(ctx, projectile, projectile.drawSize || 20, 1);
        } else MobFX.drawMissile(ctx, projectile, projectile.drawSize || 20, 1);
      } catch (e) { console.error('[draw projectile]', e); }
    }
    // 闪电链折线（纯色；0.16s 淡出）
    for (const b of this.bolts) {
      const a = Math.max(0, 1 - b.t / 0.16);
      ctx.save();
      ctx.globalAlpha = a;
      ctx.strokeStyle = '#36ffe7';
      ctx.lineWidth = 3;
      ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      const mx = (b.x1 + b.x2) / 2 + (((b.x1 * 7 + b.y1 * 13) % 21) - 10);
      const my = (b.y1 + b.y2) / 2 + (((b.x2 * 11 + b.y2 * 5) % 21) - 10);
      ctx.beginPath();
      ctx.moveTo(b.x1, b.y1); ctx.lineTo(mx, my); ctx.lineTo(b.x2, b.y2);
      ctx.stroke();
      ctx.restore();
    }
    // 爆炸冲击环（纯色白圈扩散；0.35s 淡出）
    for (const b of this.bursts) {
      const k = b.t / 0.35;
      ctx.save();
      ctx.globalAlpha = Math.max(0, 1 - k);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.r * (0.2 + 0.8 * k), 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // /tp 的目标标记（地面红点 + 脉冲圈，在实体之下，不影响读图）
    if (this.tpTarget) this._drawTpMarker(ctx);
    // 层级定数：尸体固定在最底层，生物彼此按 y 排序，活玩家固定在最上层（不再忽上忽下）
    const me = this.player;
    if (me && me.dead) { try { me.draw(ctx); } catch (e) { console.error('[draw corpse]', e); } }
    // 视口裁剪：先筛出可见集合，再只对可见集合按 y 排序。
    // 余量取半屏：覆盖一帧最大位移与最大生物半径，同时不把排序成本花在屏幕外。
    // 判定用「圆心 ± 半径」而不是只测圆心：大生物贴边时必须照常绘制。
    const padX = this.W * 0.5 / z, padY = this.H * 0.5 / z;
    const mx0 = camX - vw / 2 - padX, mx1 = camX + vw / 2 + padX;
    const my0 = camY - vh / 2 - padY, my1 = camY + vh / 2 + padY;
    const visible = this._visibleMobs || (this._visibleMobs = []);
    visible.length = 0;
    for (const m of this.mobs) {
      // 裁剪半径取「碰撞半径」与「贴图半边长」的较大者：
      // 带触角/翅膀的生物，贴图会比等面积圆大一圈，只按 r 裁会在贴边时整只消失。
      const mr = Math.max(m.r || 0, (m.drawSize || 0) * 0.5) + 4;
      if (m.x + mr < mx0 || m.x - mr > mx1 || m.y + mr < my0 || m.y - mr > my1) continue;
      visible.push(m);
    }
    visible.sort((a, b) => a.y - b.y);
    // 生物 netId -> 视图：Leech 链头据此按相邻体节的插值坐标一次画出整条平滑身体
    const mobMap = this._mobMap || (this._mobMap = new Map());
    mobMap.clear();
    for (const m of this.mobs) if (m && m.netId != null) mobMap.set(m.netId, m);
    // 召唤物底部金色光环：画在【所有生物之前】= 永远压在生物脚下，不会盖住任何一只。
    try { this._drawSummonHalos(ctx, visible); } catch (e) { console.error('[draw summon halo]', e); }
    for (const m of visible) {
      try { m.draw(ctx); } catch (e) { console.error('[draw entity]', e); }
    }
    // 其它玩家（多人）：与生物同一套 y 排序，画在本机主角之前
    if (this.remotePlayers && this.remotePlayers.size) {
      const rps = this._remoteSorted || (this._remoteSorted = []);
      rps.length = 0;
      for (const rp of this.remotePlayers.values()) rps.push(rp);
      rps.sort((a, b) => a.y - b.y);
      for (const rp of rps) {
        if (rp.x + rp.y === 0) continue;
        if (rp.gone) {
          // 玩家已离开：只把退场花瓣播完（本体不再画）
          for (const b of rp.petalExit) rp._drawPetalEntity(ctx, b, true);
          continue;
        }
        // 该玩家的光环粒子先画（花瓣在 Player.draw 里画）：粒子恒在花瓣之下，
        // 本地玩家与别人完全同一个图层关系（不再统一塞进全局 auraFx 盖住别人的花瓣）。
        if (rp.auraFx && rp.auraFx.length) for (const pt of rp.auraFx) pt.draw(ctx);
        try { rp.draw(ctx); } catch (e) { console.error('[draw player]', e); }
        // 图层高于生物的花瓣（Glass）：与本地玩家同一套补画入口
        if (!rp.dead) { try { rp.drawOverMobs(ctx); } catch (e) { console.error('[draw player over-mob petals]', e); } }
        // 头顶名牌：与生物同款恒显示（名称 + 血条 + "Lv. n"），见 Player.drawRemotePlate。
        // 不再单独画一行大名字 —— 名字已经是名牌的第一行。
        try { rp.drawRemotePlate(ctx); } catch (e) { console.error('[draw player plate]', e); }
        // 名牌补充：公会标签 [TAG] + 同队成员名字粉色（见 Game._drawSocialPlate）
        try { this._drawSocialPlate(ctx, rp); } catch (e) { console.error('[draw social plate]', e); }
      }
    }
    // 队员死亡标记：圆圈 + 左右摆动的箭头（世界坐标系，画在实体之上、气泡之下）
    try { this._drawSquadMarks(ctx); } catch (e) { console.error('[draw squad marks]', e); }
    // 花瓣光环粒子：必须在玩家（花瓣就在它里面画）【之前】绘制，
    // 这样高等级卡的粒子永远在花瓣图层之下，不会盖住花瓣本体。
    if (me && me.auraFx && me.auraFx.length) for (const pt of me.auraFx) pt.draw(ctx);
    if (me && !me.dead) { try { me.draw(ctx); } catch (e) { console.error('[draw entity]', e); } }
    // 图层高于生物的花瓣（Glass）：等生物与主角都画完再补一遍
    if (me && !me.dead) { try { me.drawOverMobs(ctx); } catch (e) { console.error('[draw over-mob petals]', e); } }
    // 头顶说话气泡：画在所有实体之上（它是 UI 性质的信息层）
    try { this._drawBubbles(ctx); } catch (e) { console.error('[draw bubbles]', e); }

    for (const pt of this.particles) { try { pt.draw(ctx); } catch (e) { console.error('[draw particle]', e); } }
    // 反馈数值关掉时连已生成的飘字也不画，切换开关立即清屏。
    if (typeof Settings === 'undefined' || Settings.get('showFeedback') !== false) {
      for (const d of this.dmgTexts) { try { d.draw(ctx); } catch (e) { console.error('[draw dmgText]', e); } }
    }

    // /pending crash 1：碰撞箱叠加层（世界坐标系，画在实体之上，不影响任何判定）
    // 【传全量 this.mobs，不是 _visibleMobs】：_visibleMobs 是给渲染用的视口裁剪集合
    //（半屏余量），拿它画碰撞箱就等于"只看得到视野内的生物"——调试时恰恰要看视野外的
    //（远处生物的轮廓/半径是否正确、有没有卡在墙里）。F3 是调试工具，全画。
    this._drawHitboxes(ctx, this.mobs);

    ctx.restore();

    // /tp 目标在屏幕外时，在屏幕边缘画一个红点指向它（保证"一定看得见"）
    this._drawTpEdge(ctx, camX, camY);
    // Boss 血条：屏幕顶部固定（不随相机滚动）
    if (typeof BossBar !== 'undefined') BossBar.draw(ctx, this);
    // 小地图不在这里画：它属于 UI 层（#uiOverlay），见 js/ui/minimap.js 的 _mmDraw。
  }

  // /pending crash <0|1>：碰撞箱叠加层。
  // 与判定完全同源：生物画的是 m.shape（SVG 轮廓多边形，随 facing + artRot 旋转），
  // 没有轮廓时才退化成外接圆（画成橙红色以示"当前不是精确形状"）。
  // 花朵本体 / 花瓣是圆形碰撞体，按实际半径画。纯调试绘制，不参与任何逻辑。
  _drawHitboxes(ctx, mobs) {
    if (!this.showHitbox) return;
    const p = this.player;
    ctx.save();
    ctx.lineWidth = 1.5;
    ctx.lineJoin = 'round';

    // ① 生物轮廓
    ctx.strokeStyle = '#39ff14';
    ctx.beginPath();
    let fallback = false;
    const camX = this.camera.x, camY = this.camera.y;
    // 【不做视口剔除】：F3 要看的是"全部生物"（用户口径），视野外的也要画。
    // 之前这里按屏幕 ±2 屏剔除，加上外面传的是 _visibleMobs，等于视野外一律不显示。
    for (const m of mobs || []) {
      // 退场播完后不再画碰撞箱（口径与实体渲染一致：EntityFX）
      if (m.dead && EntityFX.done(m)) continue;
      const sh = m.shape;
      if (!sh || !sh.pts || sh.pts.length < 3) {
        ctx.moveTo(m.x + (m.r || 0), m.y);
        ctx.arc(m.x, m.y, m.r || 0, 0, TAU);
        fallback = true;
        continue;
      }
      const rot = m.facing + (m.artRot || 0);
      const c = Math.cos(rot), s = Math.sin(rot);
      const D = m.drawSize;
      for (let i = 0; i < sh.pts.length; i++) {
        const q = sh.pts[i];
        const lx = q[0] * D, ly = q[1] * D;
        const wx = m.x + lx * c - ly * s;
        const wy = m.y + lx * s + ly * c;
        if (i === 0) ctx.moveTo(wx, wy); else ctx.lineTo(wx, wy);
      }
      ctx.closePath();
    }
    ctx.stroke();
    if (fallback) ctx.strokeStyle = '#ff7a1a';   // 需要提示"这是圆的兜底"时再补一层

    // ② 花朵本体 + 花瓣
    if (p && !p.dead) {
      ctx.strokeStyle = '#33e0ff';
      ctx.beginPath();
      ctx.moveTo(p.x + p.r, p.y);
      ctx.arc(p.x, p.y, p.r, 0, TAU);
      ctx.stroke();

      // 花瓣：颜色直接对应 data.js 里的 sticky —— 黄 = 普通花瓣（只走轨道 + 实体碰撞），
      // 橙 = 会被生物吸住揉搓（蜜）。碰撞对所有花瓣一视同仁，这里只区分吸附行为。
      // 每个花瓣按其实际碰撞半径（b.cr/b.r）画圆；Wax 多边形另画。
      for (let pass = 0; pass < 2; pass++) {
        ctx.strokeStyle = pass ? '#ff9a1a' : '#ffe14d';
        ctx.beginPath();
        for (const b of p.petals || []) {
          if (b.dead) continue;
          if (b.shapePoly || b.anchor) continue;   // 多边形碰撞体另画
          // 【没有碰撞箱的花瓣不画圈】：Glass / Basil / Shovel 声明了 noPush，
          // 它们穿过生物、不参与任何分离 —— 画个圈会让人以为它们有实体碰撞箱。
          // 伤害照算（_combatTick 只看 canBeHit），与这个圈无关。
          // 判据走 PetalFX.trait，兼容"实体 card 只有 key/rarity"的情况。
          {
            const _pt = (b.card && b.card.type) || b.type || null;
            if (_pt && typeof PetalFX !== 'undefined' && PetalFX.trait
              ? PetalFX.trait(_pt, 'noPush')
              : (b.card && b.card.type && b.card.type.noPush)) continue;
          }
          const isSticky = !!(b.card && b.card.type && PetalFX.trait(b.card.type, 'sticky'));
          if (isSticky !== !!pass) continue;
          const r = b.cr || b.r || PETAL_R;
          ctx.moveTo(b.x + r, b.y);
          ctx.arc(b.x, b.y, r, 0, TAU);
        }
        ctx.stroke();
      }

      // 场地型实体（网）：不是硬碰撞箱，只是一个"状态施加范围"——
      // 所以画成虚线圆，和实线碰撞箱区分开。数据源与绘制同源：p.netWebs。
      const webs = p.netWebs || [];
      if (webs.length) {
        ctx.save();
        ctx.setLineDash([6, 5]);
        ctx.strokeStyle = '#cfe0f0';
        ctx.beginPath();
        for (const f of webs) {
          ctx.moveTo(f.x + f.r, f.y);
          ctx.arc(f.x, f.y, f.r, 0, TAU);
        }
        ctx.stroke();
        ctx.setLineDash([]);
        // 圆心小点：方便确认网生成在哪
        ctx.fillStyle = 'rgba(207,224,240,.8)';
        for (const f of webs) ctx.fillRect(f.x - 1.5, f.y - 1.5, 3, 3);
        ctx.restore();
      }

      // 落位实体（Wax）：画它真实的【多边形】碰撞箱，不是外接圆。
      // Moon Rock 等圆形碰撞体已由上方通用圆按 b.cr/b.r 正确画出，不在此重复。
      for (const w of p.petals || []) {
        if (w.dead) continue;
        if (!w.shapePoly || !w.anchor) continue;
        ctx.save();
        ctx.strokeStyle = '#ffd24a';
        ctx.beginPath();
        w.shapePoly.forEach(([vx, vy], i) => {
          const X = w.x + vx * w.r, Y = w.y + vy * w.r;
          if (i === 0) ctx.moveTo(X, Y); else ctx.lineTo(X, Y);
        });
        ctx.closePath();
        ctx.stroke();
        ctx.restore();
      }

      // Hornet / Wasp 尾针：发射前（挂载）和发射后（飞行）是【同一个实体】，
      // F3 都要画出它真正的碰撞箱（Hornet=11_missile / Wasp=56_missile 独有三角形，不是外接圆）。
      const drawStinger = (s, facing) => {
        if (!s || s.dead) return;
        const sz = s.drawSize || 16;
        const kind = s.kind || 'hornet';
        const tip = (typeof MobFX !== 'undefined' && MobFX.missileTipAngle)
          ? MobFX.missileTipAngle(kind) : MISSILE_TIP_ANGLE;
        const crb = (typeof CRB !== 'undefined')
          ? CRB.get(kind === 'wasp' ? '56_missile' : '11_missile') : null;
        const rot = (facing || 0) - tip;
        const c = Math.cos(rot), sn = Math.sin(rot);
        ctx.beginPath();
        if (crb) {
          crb.pts.forEach(([px, py], i) => {
            const X = s.x + (px * c - py * sn) * sz;
            const Y = s.y + (px * sn + py * c) * sz;
            if (i === 0) ctx.moveTo(X, Y); else ctx.lineTo(X, Y);
          });
          ctx.closePath();
        } else {
          ctx.arc(s.x, s.y, s.radius || 8, 0, TAU);
        }
        ctx.stroke();
      };
      ctx.save();
      ctx.strokeStyle = '#ff9a5b';
      for (const m of mobs) {                       // 挂载态（每只 Hornet 的尾针）
        const s = m && m.hornetMissile;
        if (!m || m.dead || !s || s.dead || s.exiting || s.flight) continue;
        // 与绘制【同一个挂点函数】：位置与朝向都由本体姿态推出。
        // 旧代码用 `m.facing + π` 猜朝向，画出来就是那个"倒置的尾针碰撞箱"。
        const ht = (typeof MobFX !== 'undefined' && MobFX.tailOf) ? (MobFX.tailOf(m) || MobFX.hornetTail) : null;
        const sz = s.drawSize || (m.drawSize * ((ht && ht.size) || 0.3));
        const pt = (typeof MobFX !== 'undefined' && MobFX.hornetTailPoint)
          ? MobFX.hornetTailPoint(m, sz)
          : { x: s.x, y: s.y, a: s.facing };
        drawStinger({ x: pt.x, y: pt.y, drawSize: sz, radius: s.radius, kind: s.kind }, pt.a);
      }
      const shots = this.hornetProjectiles;        // 飞行态
      if (shots && shots.size) {
        for (const s of shots.values()) {
          if (!s || s.exiting || s.dead) continue;
          // 只有 Hornet / Wasp 的尾针走 CRB 多边形碰撞箱；其余弹射物（Dandelion 绒球 /
          // Mantis 豌豆 / Shell 珍珠…）实际判定是圆形，F3 也画对应的圆，不能都套成 Hornet 尾针。
          if (s.kind === 'hornet' || s.kind === 'wasp') {
            drawStinger(s, s.facing);
            continue;
          }
          ctx.beginPath();
          ctx.arc(s.x, s.y, s.radius || (s.kind === 'puff' ? 4 : 8), 0, TAU);
          ctx.stroke();
        }
      }
      ctx.restore();
    }
    ctx.restore();
  }

  // 屏幕边缘的传送指示点（只在目标离开视野时绘制）
  _drawTpEdge(ctx, camX, camY) {
    const t = this.tpTarget;
    if (!t) return;
    const dx = t.x - camX, dy = t.y - camY;
    // 【相机缩放】本函数画在【屏幕空间】（世界层之外），而世界->屏幕要乘 z：
    // "在屏幕内"的判据是世界偏移 × z，所以边界先换算成世界单位（除 z），画的时候再乘回来。
    const z = this.camZoom || 1;
    const hw = (this.W / 2 - 20) / z, hh = (this.H / 2 - 20) / z;
    if (Math.abs(dx) <= hw && Math.abs(dy) <= hh) return;   // 屏幕内：世界里的红点已经画了
    const k = Math.min(hw / Math.max(1, Math.abs(dx)), hh / Math.max(1, Math.abs(dy)));
    const px = this.W / 2 + dx * k * z, py = this.H / 2 + dy * k * z;
    ctx.save();
    ctx.beginPath();
    ctx.arc(px, py, 7, 0, TAU);
    ctx.fillStyle = '#ff2b2b';
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#000';
    ctx.stroke();
    ctx.restore();
  }

  // 小地图不再由游戏主画布绘制：它属于 UI，画在 #uiOverlay 上（z-index 500），
  // 否则会被死亡/濒死的晕影（.death-vignette，z-index 10）压暗。
  // 绘制入口见 js/ui/minimap.js 的 _mmDraw（由 overlay 的 rAF 循环每帧调用）。

  // ---------- 图鉴 ----------
  // 记录"打过的生物"：dex[生物 id] = 已击败的【稀有度】集合。
  // 图鉴按"一行一种生物、9 格对应 9 个稀有度"展示，所以这里必须按稀有度记，
  // 而不是按等级（等级只影响强度，不决定格子位置）。
  recordDefeat(mobId, rarity) {
    if (!rarity) return;
    if (!this.dex[mobId]) this.dex[mobId] = new Set();
    this.dex[mobId].add(rarity);
    // 图鉴开着时即时刷新（关着则下次打开时自然重新构建）
    if (typeof UI !== 'undefined' && UI.isDexVisible && UI.isDexVisible()) UI.renderDex(this);
  }
  isDefeated(mobId, rarity) { return !!(this.dex[mobId] && this.dex[mobId].has(rarity)); }

  toggleDex() {
    const open = !UI.isDexVisible();
    UI.setWindow('dex', open);          // 打开时自动关掉其它窗口
    if (open) UI.renderDex(this);
  }

  // 设置窗口
  toggleSettings() {
    UI.setWindow('settings', !UI.isSettingsVisible());
  }

  // 拖拽开始时关闭所有小窗口（背包/合成/图鉴/设置/账户/天赋/公会）
  closeAllWindows() {
    if (typeof UI !== 'undefined' && UI.closeAllWindows) { UI.closeAllWindows(); return; }
    UI.setBagVisible(false);
    UI.setCraftVisible(false);
    UI.setDexVisible(false);
    UI.setSettingsVisible(false);
    if (UI.setAccountVisible) UI.setAccountVisible(false);
  }

  // ---------- 物品栏模型 ----------
  firstEmptySlot() { return this.player.slots.findIndex(s => !s); }
  // 空槽计算包含副槽：主槽满则落到副槽（临时存储）
  firstEmptyAny() {
    const p = this.player;
    const s = p.slots.findIndex(x => !x);
    if (s >= 0) return { row: 'slot', index: s };
    const t = p.subSlots.findIndex(x => !x);
    if (t >= 0) return { row: 'subslot', index: t };
    return null;
  }

  // ---- 换卡锁（官方口径）----
  // 换卡后一段时间内（基础 2.5s，Reload 天赋逐级缩短到 0）该卡槽不能再被切换；
  // R 整排互换：只要任意一列还在锁定期，整次操作被忽略（不换、不播动画）。
  _slotSwapLocked(p, i) {
    if (!p) return false;
    const l = p.swapLock;
    return !!(l && l[i] > 0);
  }
  _anySlotSwapLocked(p) {
    if (!p || !p.swapLock) return false;
    for (let i = 0; i < p.swapLock.length; i++) if (p.swapLock[i] > 0) return true;
    return false;
  }
  _lockSlotSwap(p, i) {
    if (!p || i == null || i < 0) return;
    if (!p.swapLock) p.swapLock = [];
    const dur = (p.swapLockDur != null) ? p.swapLockDur : 63;
    p.swapLock[i] = (dur > 0) ? dur : 0;
  }
  // R 键：整排互换主槽 / 副槽（显式垂直交换动画，只动被交换的卡）
  swapSlotRows() {
    const p = this.player;
    if (!p) return false;
    if (this._anySlotSwapLocked(p)) return false;   // 任一列锁定期内 → 整次 R 忽略
    const t = p.slots; p.slots = p.subSlots; p.subSlots = t;
    for (let i = 0; i < p.slots.length; i++) this._lockSlotSwap(p, i);
    p.recompute(); this.renderInventory();
    if (typeof UI !== 'undefined' && UI.animateRowSwap) UI.animateRowSwap(null);
    return true;
  }
  // 数字键 / 点击副槽：单列互换（主槽 i <-> 副槽 i）
  swapSlotColumn(i) {
    const p = this.player;
    if (!p) return false;
    if (i < 0 || i >= p.slots.length) return false;
    if (this._slotSwapLocked(p, i)) return false;   // 该列换卡锁定期内：忽略点按/数字键
    const t = p.slots[i]; p.slots[i] = p.subSlots[i]; p.subSlots[i] = t;
    this._lockSlotSwap(p, i);
    p.recompute(); this.renderInventory();
    if (typeof UI !== 'undefined' && UI.animateRowSwap) UI.animateRowSwap([i]);
    return true;
  }
  // 任意主槽/副槽位置互换（拖拽跨行）
  moveSlotCard(mainIndex, subIndex) {
    const p = this.player;
    if (!p) return false;
    if (mainIndex < 0 || mainIndex >= p.slots.length) return false;
    if (subIndex < 0 || subIndex >= p.subSlots.length) return false;
    if (this._slotSwapLocked(p, mainIndex) || this._slotSwapLocked(p, subIndex)) return false;
    const t = p.slots[mainIndex]; p.slots[mainIndex] = p.subSlots[subIndex]; p.subSlots[subIndex] = t;
    this._lockSlotSwap(p, mainIndex); this._lockSlotSwap(p, subIndex);
    p.recompute(); this.renderInventory(); return true;
  }
  moveInvToSub(invIndex, subIndex) {
    const p = this.player;
    if (invIndex < 0 || invIndex >= p.invBar.length) return false;
    if (subIndex < 0 || subIndex >= p.subSlots.length) return false;
    const card = p.invBar[invIndex];
    const old = p.subSlots[subIndex];
    p.subSlots[subIndex] = card;
    p.invBar.splice(invIndex, 1);
    this._lockSlotSwap(p, subIndex);
    if (old) this._slotCardToBag(subIndex, old, false, 'sub');
    this.renderInventory(); return true;
  }
  moveBagToSub(bagIndex, subIndex) {
    const p = this.player;
    if (subIndex < 0 || subIndex >= p.subSlots.length) return false;
    const stack = p.backpack[bagIndex];
    if (!stack) return false;
    const card = { type: stack.type, rarity: stack.rarity };
    takeOne(p.backpack, bagIndex);
    const old = p.subSlots[subIndex];
    p.subSlots[subIndex] = card;
    this._lockSlotSwap(p, subIndex);
    if (old) this._slotCardToBag(subIndex, old, false, 'sub');
    this.renderInventory(); return true;
  }
  moveSubToSub(from, to) {
    const p = this.player;
    if (from === to) { this.renderInventory(); return true; }
    if (from < 0 || from >= p.subSlots.length || to < 0 || to >= p.subSlots.length) return false;
    const a = p.subSlots[from], b = p.subSlots[to];
    p.subSlots[from] = b; p.subSlots[to] = a;
    this._lockSlotSwap(p, from); this._lockSlotSwap(p, to);
    this.renderInventory(); return true;
  }
  moveSubToBag(subIndex) {
    const p = this.player;
    if (subIndex < 0 || subIndex >= p.subSlots.length) return false;
    const card = p.subSlots[subIndex];
    if (!card) return false;
    p.subSlots[subIndex] = null;
    this._slotCardToBag(subIndex, card, false);
    this.renderInventory(); return true;
  }

  // 管理员画廊：把一张「新的」花瓣卡放入目标（物品栏 / 卡槽 / 背包 / 花朵）
  addGalleryCard(type, rarity, target) {
    const p = this.player;
    if (!target) return false;
    const card = { type, rarity, lunge: 0 };
    if (target.type === 'slot') {
      const old = p.slots[target.index];
      p.slots[target.index] = card;
      this._lockSlotSwap(p, target.index);
      // 旧卡不吞掉：回背包画廊（数量 +1）并从卡槽位置播放飞回背包动画
      if (old) this._slotCardToBag(target.index, old, true);
      p.recompute(); this.renderInventory(); return true;
    }
    if (target.type === 'subslot') {
      const old = p.subSlots[target.index];
      p.subSlots[target.index] = card;
      this._lockSlotSwap(p, target.index);
      // 旧卡不吞掉：回背包画廊（数量 +1）；副槽替换不播飞回动画（避免误导性的"飞回去"）
      if (old) this._slotCardToBag(target.index, old, false, 'sub');
      this.renderInventory(); return true;   // 副槽不参与装备，无需 recompute
    }
    if (target.type === 'inv') {
      if (p.invBar.length < p.maxInvBar) { p.invBar.push(card); this.renderInventory(); return true; }
      return false;
    }
    if (target.type === 'bag') {
      if (addStack(p.backpack, card, p.maxBackpack)) { this.renderInventory(); return true; }
      return false;
    }
    if (target.type === 'flower') {
      const s = this.firstEmptySlot();
      if (s < 0) return false;
      p.slots[s] = card; this._lockSlotSwap(p, s); p.recompute(); this.renderInventory(); return true;
    }
    return false;
  }
  // 卡槽里被替换下来的卡统一处理：回「背包画廊」(数量 +1)
  // animate=true 时额外从卡槽位置播放飞回背包动画（替换场景；点击卸下时幽灵已在飞，不重复播放）
  _slotCardToBag(slotIndex, card, animate, row) {
    // 卡回背包由【服务端】结算（loadout 差集 -> inventory +n -> 下发 invSync），
    // 客户端不再自己 add：那条上行等于允许客户端凭空造卡。
    if (animate && typeof UI !== 'undefined' && UI.flySlotCardToBag) UI.flySlotCardToBag(slotIndex, card, row);
    this.renderInventory();
  }

  // 掉落视图 → 花瓣类型：spawnServerDrops 已把 getPetal(svg) 存进 petalType；
  // 旧视图/测试对象没有该字段时再按 svg / slug 反查，保证同一条数据口径。
  _dropPetalType(d) {
    if (!d) return null;
    if (d.petalType && d.petalType.key) return d.petalType;
    if (typeof getPetal === 'function') {
      const t = getPetal(d.svg);
      if (t) return t;
    }
    if (typeof PETAL_TYPES !== 'undefined') {
      return PETAL_TYPES.find((t) => t && (t.key === d.slug || t.slug === d.slug)) || null;
    }
    return null;
  }

  // 认领成功后把本次新确认的掉落卡逐张送入 pickupCard（顺序执行，避免多张卡抢同一个空槽）。
  // 用 d._autoFillSeen 记录已处理过的掉落 id：重试回执里重复出现 alreadyPickedIds 时不会重复取卡。
  _autoFillPicked(d, ids) {
    if (!d || !ids || !ids.length) return;
    const type = this._dropPetalType(d);
    const rarity = d.rarity;
    if (!type || !rarity) return;
    const seen = d._autoFillSeen || (d._autoFillSeen = new Set());
    const queue = [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      queue.push(id);
    }
    if (!queue.length) return;
    const run = async () => {
      for (let i = 0; i < queue.length; i++) {
        if (!this.player || !this.firstEmptyAny()) break;   // 槽满：其余留在库存
        try { await this.pickupCard(type, rarity); } catch (e) { /* 失败即留在库存，不吞卡 */ }
      }
    };
    run();
  }

  // 拾取掉落：与"点击背包卡"完全同规则 —— 【优先填空槽】（主槽优先、从左到右，主槽满则副槽），
  // 槽全满则留在服务端库存（背包画廊）。落槽时播"快速渐大"（不是飞入），因为卡是凭空出现在槽里的。
  // 【必须走 take → loadout 台账】：掉落认领只负责把卡加进服务端库存；装备必须先经服务端 take
  // 扣库存并记入 sess.taken，再由下一帧 loadout 消耗台账落槽 —— 直接改本地槽位会被
  // syncLoadout 判成"凭空装备"并驳回（旧版 pickupCard 直接 addGalleryCard 的断点就在这）。
  async pickupCard(type, rarity) {
    const p = this.player;
    if (!p || !type || !rarity) return false;
    if (!this.firstEmptyAny()) return false;
    const offline = (typeof Account !== 'undefined' && Account.offline);
    const key = type.key + '|' + rarity;
    if (offline) {
      // 静态托管 / 单机沙盒：库存是 ∞，服务端 _invSet 不落数；沿用直接落槽的旧体验。
      const t = this.firstEmptyAny();
      if (!t) return false;
      const ok = this.addGalleryCard(type, rarity, { type: t.row, index: t.index });
      if (ok && typeof UI !== 'undefined' && UI.popSlot) UI.popSlot(t.row, t.index);
      return ok;
    }
    const net = this.net;
    if (!net || typeof net.request !== 'function') return false;
    let r;
    try {
      r = await net.request('inv', { op: 'take', key, n: 1 });
    } catch (e) { return false; }
    if (this.net !== net) return false;
    if (r && r.inventory && typeof UI !== 'undefined' && UI._applyInventory) UI._applyInventory(r.inventory);
    if (!r || r.error) return false;
    // take 期间槽位可能被玩家操作占满：此时把刚取出的卡原路退回库存，不吞卡。
    const t = this.firstEmptyAny();
    if (!t) {
      try {
        const back = await net.request('inv', { op: 'return', key, n: 1 });
        if (this.net === net && back && back.inventory && typeof UI !== 'undefined' && UI._applyInventory) {
          UI._applyInventory(back.inventory);
        }
      } catch (e) { /* 台账保留，下次入服/刷新仍可见 */ }
      return false;
    }
    const ok = this.addGalleryCard(type, rarity, { type: t.row, index: t.index });
    if (!ok) {
      try {
        const back = await net.request('inv', { op: 'return', key, n: 1 });
        if (this.net === net && back && back.inventory && typeof UI !== 'undefined' && UI._applyInventory) {
          UI._applyInventory(back.inventory);
        }
      } catch (e) { /* 同上 */ }
      return false;
    }
    if (typeof UI !== 'undefined' && UI.popSlot) UI.popSlot(t.row, t.index);
    return true;
  }

  moveInvToSlot(invIndex, slotIndex) {
    const p = this.player;
    if (invIndex < 0 || invIndex >= p.invBar.length) return false;
    const card = p.invBar[invIndex];
    const old = p.slots[slotIndex];
    p.slots[slotIndex] = card;
    p.invBar.splice(invIndex, 1);
    this._lockSlotSwap(p, slotIndex);
    // 旧卡飞回背包（数量 +1），不被吞掉
    if (old) this._slotCardToBag(slotIndex, old, true);
    p.recompute(); this.renderInventory(); return true;
  }
  moveBagToSlot(bagIndex, slotIndex) {
    const p = this.player;
    const stack = p.backpack[bagIndex];
    if (!stack) return false;
    const card = { type: stack.type, rarity: stack.rarity };
    takeOne(p.backpack, bagIndex);              // 消耗一张，归零移除并补位
    const old = p.slots[slotIndex];
    p.slots[slotIndex] = card;
    this._lockSlotSwap(p, slotIndex);
    // 旧卡飞回背包（数量 +1），不被吞掉
    if (old) this._slotCardToBag(slotIndex, old, true);
    p.recompute(); this.renderInventory(); return true;
  }
  moveBagToInv(bagIndex) {
    const p = this.player;
    if (p.invBar.length >= p.maxInvBar) return false;   // 物品栏无空槽 -> 无反应
    const stack = p.backpack[bagIndex];
    if (!stack) return false;
    p.invBar.push({ type: stack.type, rarity: stack.rarity });
    takeOne(p.backpack, bagIndex);
    this.renderInventory(); return true;
  }
  moveInvToInv(from, to) {
    const p = this.player;
    if (from === to) return false;
    if (from < 0 || from >= p.invBar.length) return false;
    const card = p.invBar.splice(from, 1)[0];
    let idx = (to < 0) ? p.invBar.length : Math.max(0, Math.min(to, p.invBar.length));
    p.invBar.splice(idx, 0, card);
    this.renderInventory(); return true;
  }
  moveInvToBag(invIndex) {
    const p = this.player;
    if (invIndex < 0 || invIndex >= p.invBar.length) return false;
    const card = p.invBar.splice(invIndex, 1)[0];
    if (!addStack(p.backpack, card, p.maxBackpack)) { p.invBar.push(card); return false; }
    this.renderInventory(); return true;
  }
  moveSlotToInv(slotIndex) {
    const p = this.player;
    const card = p.slots[slotIndex];
    if (!card) return false;
    p.slots[slotIndex] = null;
    p.recompute();
    // 卸下回"背包画廊"（_gc）：该卡会在背包窗口重新出现，而不是丢进未渲染的物品栏被吞掉
    // 点击卸下时拖拽幽灵已在飞回背包，故 animate=false 避免重复播放动画
    this._slotCardToBag(slotIndex, card, false);
    this.renderInventory(); return true;
  }
  moveSlotToSlot(from, to) {
    const p = this.player;
    // 拖回原卡槽：数据本来就没变，但卡面在按下时被 visibility:hidden 了，
    // 必须重渲染让卡面重新出现，否则看起来"卡消失了"（要等下一次刷新才显示）。
    if (from === to) { this.renderInventory(); return true; }
    if (this._slotSwapLocked(p, from) || this._slotSwapLocked(p, to)) return false;
    const a = p.slots[from], b = p.slots[to];
    p.slots[from] = b; p.slots[to] = a;
    this._lockSlotSwap(p, from); this._lockSlotSwap(p, to);
    p.recompute(); this.renderInventory(); return true;
  }
  equipFirstEmptyFromInv(invIndex) {
    const t = this.firstEmptyAny();
    if (!t) return false;
    return (t.row === 'slot') ? this.moveInvToSlot(invIndex, t.index)
                              : this.moveInvToSub(invIndex, t.index);
  }
  equipFirstEmptyFromBag(bagIndex) {
    const t = this.firstEmptyAny();
    if (!t) return false;
    return (t.row === 'slot') ? this.moveBagToSlot(bagIndex, t.index)
                              : this.moveBagToSub(bagIndex, t.index);
  }

  // 拖拽落点分发
  dispatchDrop(drag, target) {
    const from = drag.from;
    if (!from) return false;
    if (!target) {
      // 拖到空白处：卡槽卡 / 副槽卡都卸下回背包画廊；背包卡留在背包
      if (from.type === 'slot') return this.moveSlotToInv(from.index);
      if (from.type === 'subslot') return this.moveSubToBag(from.index);
      return false;
    }
    if (from.type === 'gallery') {
      // 与点击装备同一条口径：等 take 回执再落槽。拖拽路径的 take 是在 startDrag 里发的，
      // 松手常常只隔几十毫秒 —— 不等的话 loadout 会先到服务端而被丢弃
      // （表现同样是"拖上去有时候装不上 / 槽里有卡但没花瓣"）。
      const tgt = target;
      const wait = (UI._takeConfirmed && UI._takeConfirmed()) || null;
      const doEquip = (takeOk) => {
        if (takeOk === false) { UI.renderInventory(); return false; }
        const ok = this.addGalleryCard(drag.card.type, drag.card.rarity, tgt);
        if (!ok) UI._incGallery(drag.card);
        return ok;
      };
      if (wait && wait.then) {
        wait.then((r) => doEquip(!(r && r.error))).catch(() => doEquip(false));
        return true;
      }
      return doEquip(true);
    }
    if (target.type === 'slot') {
      if (from.type === 'inv') return this.moveInvToSlot(from.index, target.index);
      if (from.type === 'bag') return this.moveBagToSlot(from.index, target.index);
      if (from.type === 'slot') return this.moveSlotToSlot(from.index, target.index);
      if (from.type === 'subslot') return this.moveSlotCard(target.index, from.index);
    }
    if (target.type === 'subslot') {
      if (from.type === 'inv') return this.moveInvToSub(from.index, target.index);
      if (from.type === 'bag') return this.moveBagToSub(from.index, target.index);
      if (from.type === 'slot') return this.moveSlotCard(from.index, target.index);
      if (from.type === 'subslot') return this.moveSubToSub(from.index, target.index);
    }
    if (target.type === 'inv') {
      if (from.type === 'inv') return this.moveInvToInv(from.index, target.index);
      if (from.type === 'bag') return this.moveBagToInv(from.index);
      if (from.type === 'slot') return this.moveSlotToInv(from.index);
    }
    if (target.type === 'bag') {
      if (from.type === 'inv') return this.moveInvToBag(from.index);
      if (from.type === 'slot') return this.moveSlotToInv(from.index);
      if (from.type === 'subslot') return this.moveSubToBag(from.index);   // 副槽也能拖回背包
    }
    if (target.type === 'flower') {
      if (from.type === 'inv') return this.equipFirstEmptyFromInv(from.index);
      if (from.type === 'bag') return this.equipFirstEmptyFromBag(from.index);
      if (from.type === 'slot') return this.moveSlotToInv(from.index);
    }
    return false;
  }

  // ---------- HUD / 背包 ----------
  // 同类方法名只能出现一次：类内后定义的会覆盖前面的实现。

  syncInventory() {
    UI.renderInvBar(this.player);
    if (UI.isBagVisible()) this.renderInventory();
    if (UI.isDexVisible && UI.isDexVisible()) UI.renderDex(this);
  }

  renderInventory() {
    UI.renderInvBar(this.player);
    UI.renderInventory(this.player);
  }
}

function makePetal(typeKey, rarity) {
  const type = PETAL_TYPES.find(t => t.key === typeKey) || PETAL_TYPES[0];
  // 应用稀有度倍率（仅Basic有rarityMultipliers表）
  let dmg = type.dmg, hp = type.hp;
  if (type.rarityMultipliers && type.rarityMultipliers[rarity]) {
    const mult = type.rarityMultipliers[rarity];
    dmg = type.dmg * (mult.dmg || 1);
    hp = type.hp * (mult.hp || 1);
  }
  return { type, rarity, lunge: 0, dmg, hp };
}
