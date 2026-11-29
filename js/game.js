// game.js — 核心循环与系统编排
'use strict';

const WORLD_R = 1500 * 0.75;  // 1125：地图/世界缩至原 0.75（主角不变）
// 真实受伤时的屏幕抖动峰值（像素）。按反馈放大到 2.3 倍（原 2.6 -> 5.98），更明显。
// 衰减沿用既有的 shake -= dt*30。
const HURT_SHAKE = 5.98;

// 客户端预测位置向服务端权威位置收敛的速率（每秒）与硬吸附阈值（像素）。
// 客户端只预测"自主移动 + 击退"，接触推挤由服务端计算，所以每帧会有几像素偏差：
// 用速率收敛代替"攒到 90px 再瞬移"，避免贴怪行走时的橡皮筋。
const RECONCILE_RATE = 14;    // ≈70ms 时间常数，几乎不可感知
const RECONCILE_SNAP = 120;   // 传送/长时间卡顿等极端偏差才直接吸附

// 高稀有度花瓣光环的冒粒子间隔。基准 0.09s，密度倍率 1.6 -> 0.05625s（每片热花瓣）。
const AURA_INTERVAL = 0.09 / 1.6;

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
  w: 'KeyW', a: 'KeyA', s: 'KeyS', d: 'KeyD',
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
    this.recordDefeat(ev.mobId, ev.rarity);
    // 掉落不在这里：每人的掉落由服务端【单独掷骰】后私发（见 'drops'）
  },
  drops(ev) {
    // 自己那一份掉落（服务端按伤害门槛 + 排名分发，别人看不到也捡不走）
    if (ev.drops && ev.drops.length) this.spawnServerDrops(ev.drops, ev.x, ev.y);
  },
  hurt(ev) {
    // 玩家份额的反弹：以【速度冲量】施加到预测实体上（随后指数衰减 -> 平滑滑出去），
    // 不再是直接改坐标（那样会看到人物瞬移一下）。无敌免伤时服务端不会发这个事件。
    const p = this.player;
    if (!p || p.dead) return;
    applyKnockback(p, ev.ux, ev.uy, ev.total);
    this.shake = Math.max(this.shake, HURT_SHAKE);   // 很轻微地抖一下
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
    // 升级：飘一条系统提示（等级本身以快照里的 level 为准，这里只做表现）
    if (typeof Chat !== 'undefined' && Chat.push) {
      Chat.push({ kind: 'sys', text: I18N.tf('UI/Level/Up', { 0: ev.level }) });
    }
    // 左上角状态框：从等级条位置迸发黄色方块粒子（粒子层在血条/等级条之下）
    if (typeof UI !== 'undefined' && UI.burstXpParticles) UI.burstXpParticles(46);
  },
  healDown(ev) {
    // 减疗（Dandelion 本体/绒球）：状态不进快照，靠这条事件在本地副本上挂同一份。
    const p = this.player;
    if (p && !p.dead && typeof StatusFX !== 'undefined') {
      StatusFX.add(p, 'heal_down', { durTicks: ev.durTicks || 750, value: ev.amount || 0.2 });
    }
  },
  chat(ev) {
    if (typeof Chat !== 'undefined') Chat.push(ev);
    // 头顶气泡：只对"普通聊天"生效（系统消息、指令回执一律没有气泡）
    if (ev.from) this._pushBubble(ev);
  },
  sys(ev) {
    if (typeof Chat !== 'undefined') Chat.push(ev);
  },
  respawned(ev) {
    // 服务端复活（含 /resphere 原地复活）：客户端走同一个 resetForSpawn，
    // 保证花瓣实体、世代号、装填状态与服务端一致。
    const p = this.player;
    if (!p) return;
    p.resetForSpawn(ev);
    this._netPos = null;
    this.camera.x = p.x; this.camera.y = p.y;
  },
  teleported(ev) {
    // 传送：位置直接搬过去，相机直接到位（避免长距离滑行）
    const p = this.player;
    if (!p) return;
    p.x = ev.x; p.y = ev.y; p.vx = 0; p.vy = 0;
    this._netPos = null;
    this.camera.x = ev.x; this.camera.y = ev.y;
    this.tpTarget = null;
  }
};

class Game {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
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
    this._netPos = null;     // 服务端下发的权威位置（预测软校正的目标）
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

    this.gardenData = window.GARDEN_DATA || null;
    this.map = (this.gardenData && this.gardenData.layers.length)
      ? createGardenMap(this.gardenData) : createMap(WORLD_R);
  }

  init() {
    this._resize();
    window.addEventListener('resize', () => this._resize());

    // 输入：把当前按住的物理键位记进 _down 集合，方向直接由集合推导（见 _readDir）。
    // 用集合而不是逻辑动作布尔值：多个方向键可同时按住且互不覆盖，
    // 与 Shift/空格组合时也不会互相干扰。
    this._down = new Set();
    const codeOf = (e) => e.code || KEY_CODE_FALLBACK[(e.key || '').toLowerCase()] || '';
    window.addEventListener('keydown', (e) => {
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
      // F3：调试屏幕（取代原 /pending crash 与 /show-coord 两个指令）
      if (e.code === 'F3' || k === 'f3') {
        e.preventDefault();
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
      // 背包热键：Z；生物图鉴没有热键，只能点左下角按钮。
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
    this.moveMode = (typeof Settings !== 'undefined' && Settings.get('keyboardMove')) ? 'keyboard' : 'mouse';
    this.mouse = null;                       // 画布坐标指针位置（鼠标移动模式用）
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());   // 右键不弹系统菜单
    this.canvas.addEventListener('mousemove', (e) => {
      const r = this.canvas.getBoundingClientRect();
      this.mouse = { x: e.clientX - r.left, y: e.clientY - r.top };
    });
    this.canvas.addEventListener('mousedown', (e) => {
      if (e.button === 0) this.keys['mouse1'] = true;        // 左键按住 -> reach
      else if (e.button === 2) this.keys['mouse2'] = true;   // 右键按住 -> detect
    });
    // mouseup 挂 window：拖到画布外松手也能正确取消模式
    window.addEventListener('mouseup', (e) => {
      if (e.button === 0) this.keys['mouse1'] = false;
      else if (e.button === 2) this.keys['mouse2'] = false;
    });

    // 游戏是一个统一的"窗口"：屏蔽 Ctrl+滚轮 触发的浏览器整页缩放（避免不同元素被单独放大）
    window.addEventListener('wheel', (e) => {
      if (e.ctrlKey) e.preventDefault();
    }, { passive: false });

    // UI 由 ui.js 动态生成；绑定回调
    UI.onBagToggle = () => this.toggleBag();
    UI.onCraftToggle = () => this.toggleCraft();
    UI.onDexToggle = () => this.toggleDex();
    UI.onSettingsToggle = () => this.toggleSettings();
    // 设置项即时生效（Cookie 的写入在 UI 侧完成，这里只负责应用到运行时）
    UI.onSettingChange = (key, value) => {
      if (key === 'keyboardMove') this.moveMode = value ? 'keyboard' : 'mouse';
      else if (key === 'debug') window.__debug = !!value;
    };
    UI.onSlotClick = (i) => this.swapSlotColumn(i);         // 点击主槽卡 -> 与副槽同列互换（不再飞回背包）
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
      return this.addGalleryCard(card.type, card.rarity, t.type ? t : { type: t.row, index: t.index });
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
    this.remotePlayers = new Map();
    this._onNetMessage = (msg) => {
      if (msg.t === 'snap') this._applySnap(msg.snap);
      else if (msg.t === 'evt') this._applyEvt(msg.ev);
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
    // 调试参数 ?hp=N（可与 mode/lang 逗号混搭）：直接设定人物血量上限与当前血量。
    // 【必须在 attach 之前应用】服务端副本要从这里继承 maxHp/hp，
    // 否则服务端停留在默认 100 血，而客户端每帧被快照的 hp 覆盖 -> "?hp 无效、一碰就死"。
    // 非法值（非有限数 / ≤0）忽略，并钳到 1e7 上限：
    // Infinity 进入 maxHp 会让血条比例、平滑血量与飘字全部变成 NaN。
    const hpParam = parseFloat(window.__queryParams && window.__queryParams.hp);
    if (Number.isFinite(hpParam) && hpParam > 0) {
      const hpVal = Math.min(hpParam, 1e7);
      this.player.maxHp = hpVal;
      // Soil 的加成是"在基础上限之上"叠加的：基础值必须同步，否则会被平滑逻辑拉回 100
      this.player.baseMaxHp = hpVal;
      this.player.hp = hpVal;
      this.player.dispHp = hpVal; this.player.ghostHp = hpVal; this.player.ghostV = 0;
    }
    // 游客名：本地实现没有账号系统，按官方游客样式给一个随机编号（聊天里显示）
    this.player.name = 'Guest #' + (1000 + Math.floor(Math.random() * 9000));
    // 连接与入服由准备页的 Ready 触发（connectServer / joinServer）。
    // 走 Net 接口而不是直连 net.server：客户端不该知道自己连的是进程内服务端还是真服务器。
    this.camera.x = this.player.x; this.camera.y = this.player.y;
    // 相机缩放（1 = 正常；<1 = 看得更远）。由 Antennae（触角）的视野加成驱动，平滑过渡。
    this.camZoom = 1; this.camZoomTarget = 1;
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
    const ready = this.net ? Promise.resolve() : this.connectServer();
    return ready.then(() => this.net.join({
      map: this.map,
      playerTemplate: this.player,
      name: this.player.name,
    })).then((res) => {
      if (res && res.name) this.player.name = res.name;
      this.joined = true;
      this._netPos = null;
      this.netLocal = !!(this.net && this.net.isLocal);
      // 背包是服务端权威：入服后拉一次镜像
      if (UI && typeof UI.syncInventoryFromServer === 'function') {
        return UI.syncInventoryFromServer().catch(() => null);
      }
      return null;
    }).then(() => { this.syncInventory(); });
  }

  // 重连后的对齐：位置权威点作废（服务端把玩家放回出生点）、别人的视图全部重来、
  // 背包重新拉一次。少了这一步，重连后客户端还挂着旧会话的远端玩家与旧位置。
  // info.gone = 服务端没能接回原会话（保留期已过 / 玩家已离开）-> 回开始界面。
  _afterReconnect(info) {
    if (info && info.gone) { this.returnToStartScreen(); return; }
    this._clearNetLost();
    this._netPos = null;
    if (this.remotePlayers) {
      for (const v of this.remotePlayers.values()) v.gone = true;
      this.remotePlayers.clear();
    }
    if (this.player) { this.player.pullMob = null; }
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
    // 移速 / 转速倍率是【服务端权威的玩家属性】：新会话的服务端玩家是默认值 1，
    // 客户端必须一起归位，否则刚进服就会被拽回（两端速度不一致）。
    p.speedMult = 1;
    p.rotScale = 1;
    p.xp = 0; p.level = 1; p.xpNext = (typeof xpForLevel === 'function') ? xpForLevel(1) : 15;
    p.slots = emptySlots();
    p.subSlots = emptySlots();
    p.invBar = full ? [] : p.invBar;
    p.backpack = full ? [] : p.backpack;
    // 初始花瓣（非调试模式）：4 张 common Basic + 1 张 common Rose，全部装在主槽。
    // 调试模式仍给同样的起手（想看全量卡牌请用 /give 或背包调试开关）。
    const nBasic = Math.min(4, p.slots.length);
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
    // 复活位置只有服务端算得出来（要用会话里的检查点进度 cpMax/cpIdx/cpStays），
    // 客户端不预测坐标：先在原地把"这条命"重置掉（血量/花瓣/状态），
    // 位置由服务端的 {kind:'respawned'} 事件搬过去（见 _onEvent）。
    // 单机与联机走同一条路径，不再有"同步取复活点"的特例。
    p.resetForSpawn(null);
    if (this.net) this.net.request('respawn').catch(() => {});
    this._netPos = null;                           // 作废权威坐标缓存，避免复活当帧被拉回死亡点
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

  // 预测位置 -> 权威位置的软校正。
  // 客户端预测"自主移动 + 击退"（零延迟手感），接触推挤由服务端权威结算，
  // 两者每帧相差几像素；按速率收敛把这个偏差吃掉，只有极端偏差才直接吸附。
  _reconcile(dt) {
    const p = this.player, t = this._netPos;
    if (!t || p.dead) return;
    const dx = t.x - p.x, dy = t.y - p.y;
    const d2 = dx * dx + dy * dy;
    if (d2 > RECONCILE_SNAP * RECONCILE_SNAP) { p.x = t.x; p.y = t.y; return; }
    if (d2 < 0.0025) return;                       // <0.05px：视为重合，省掉无意义的写入
    const k = 1 - Math.exp(-RECONCILE_RATE * dt);
    p.x += dx * k; p.y += dy * k;
  }

  // ---------------- 快照 / 事件：客户端与"服务端"的唯一下行入口 ----------------
  // 快照里是纯数据；这里负责：
  //   ① 生物按 netId 差分镜像（新增 -> 建视图 Mob；消失 -> 标记退场后回收）
  //   ② 回填战斗结果（hp / dead / 死因 / 无敌），本地玩家位置仍用预测值
  //   ③ 维护插值缓冲（prev/next + blend），低频服务器时自动抹平
  _applySnap(snap) {
    const p = this.player;
    if (!snap) return;
    // 记录本快照覆盖的模拟时长：插值步长按它算，而不是硬编码 1/25
    if (snap.dt > 0) this._snapDt = snap.dt;
    // 收到快照 = 与服务端连通：刷新健康度，脱节悬浮框立刻消失
    this._lastSnapAt = performance.now();
    this._clearNetLost();
    if (snap.projectiles) this._applyProjectiles(snap.projectiles, snap.dt || SNAP_DT);
    // F3 指标：快照间隔归零 + 计数（不参与任何逻辑）
    this.perf.snapAge = 0;
    this.perf.snapCount = (this.perf.snapCount || 0) + 1;

    // ---- 本地玩家对账：只取服务端权威的"结果类"字段，位置仍信自己的预测 ----
    if (snap.player) {
      const sp = snap.player;
      const wasDead = p.dead;
      // 防御非有限数：快照可能是远端 JSON（Infinity/NaN 会被序列化成 null），
      // 灌进 hp/maxHp 会让血条与平滑管线一路 NaN 到画面。
      const sHp = Number.isFinite(sp.hp) ? sp.hp : p.hp;
      const sMax = Number.isFinite(sp.maxHp) && sp.maxHp > 0 ? sp.maxHp : p.maxHp;
      p.hp = Math.min(sHp, sMax); p.maxHp = sMax; p.dead = sp.dead; p.killedBy = sp.killedBy;
      // 经验 / 等级：服务端权威，左上角状态框的等级条读这三个字段
      if (Number.isFinite(sp.level)) p.level = sp.level;
      if (Number.isFinite(sp.xp)) p.xp = sp.xp;
      if (Number.isFinite(sp.xpNext)) p.xpNext = sp.xpNext;
      // 客户端不跑 hurt()/die()，死亡这一刻要在这里补一次：花瓣转退场幽灵 + 尸体旋转。
      // 少了它花瓣会"啪一下消失"，且 _petalGen 只有在 die() 里才会与实体一起清空。
      if (p.dead && !wasDead) p.die();
      // 无敌状态以服务端为准（花瓣/技能给的无敌必须能立刻反映到光晕与白血条上）
      if (sp.invuln > p.invuln) InvulnFX.add(p, 'server', sp.invuln);
      else if (sp.invuln <= 0 && p.invulnSrc && p.invulnSrc.server != null) {
        InvulnFX.remove(p, 'server');
      }
      // 受伤红闪：服务端权威置位，客户端只负责按时间渐隐（见 Player.update）。
      // 取"更亮"的那个，避免本地已衰减到一半时被快照覆盖成更暗的值。
      if (sp.hurtT > (p.hurtT || 0)) p.hurtT = sp.hurtT;
      // 死亡旋转角：服务端 die() 里随机生成，必须回填，否则客户端尸体不旋转
      if (sp.dead) p.deathRot = sp.deathRot;
      // 只记录权威位置，由 _reconcile 每帧按速率收敛（不再在这里硬拉，避免攒到阈值瞬移）
      this._netPos = { x: sp.x, y: sp.y };
      // 花瓣插值的基准：同一份快照里玩家的权威位置。花瓣位置存成"相对它的偏移"，
      // 客户端预测怎么跑，花瓣环都跟着花心（见 Player._netLerp）。
      p.netSelf = { x: sp.x, y: sp.y };
    }

    // ---- 花瓣战斗状态：转成 slot -> 状态 的表，交给 _syncPetals 回填 ----
    // （客户端不跑战斗，必须靠这个才能看到花瓣掉血/红闪/碎掉重装）
    // 这里立即应用一次，不用等下一帧的 _syncPetals —— 否则掉血/碎裂会慢一帧才看到。
    if (snap.petals) {
      // netPetals 复用同一个 Map，键由 petalNetKey 生成（槽位 | 子序号 | 世代号）。
      const map = this._petalNetMap || (this._petalNetMap = new Map());
      map.clear();
      for (const q of snap.petals) map.set(petalNetKey(q.slot, q.sub, q.gen), q);
      p.netPetals = map;
      // 插值步长 = 本快照覆盖的真实间隔（见 Player._netLerp）：不夹停才能消除微顿。
      p._netSpan = this._snapDt;
      p._applyNetPetalStates();
    }

    // ---- 场级实体（网）：全部来自服务端，客户端只渲染 ----
    // 玩家的网与蜘蛛的网合并成同一张表（p.netWebs），共用同一套到期/退场流程。
    // 服务端不再下发的网 = 已经消失 -> 客户端走【同一个】EntityFX.despawn。
    if (snap.webs) {
      if (!p.netWebs) p.netWebs = createEntitySet('web');
      const seen = this._webSeen || (this._webSeen = new Set());
      seen.clear();
      for (const w of snap.webs) {
        if (!w) continue;
        seen.add(w.id);
        let f = p.netWebs.find((x) => x && x.netId === w.id);
        if (!f) {
          f = { netId: w.id, x: w.x, y: w.y, r: w.r, owner: w.owner };
          p.netWebs.add(f);
        }
        f.x = w.x; f.y = w.y; f.r = w.r; f.owner = w.owner;
        // 到期：客户端不自己算时间，完全跟随服务端的离场标记与进度
        if (w.exiting) {
          if (!f.exiting) EntityFX.despawn(f);
          if ((w.exitT || 0) > (f.exitT || 0)) f.exitT = w.exitT;
        }
      }
      // 服务端已经回收（连退场都播完了）：就地补离场，由 netWebs.sweep 回收
      p.netWebs.forEach((f) => {
        if (f && !seen.has(f.netId) && !f.exiting) EntityFX.despawn(f);
      });
    }

    // ---- 生物差分镜像 ----
    // 复用同一个 Set：每次快照 new 一个 4000+ 项的 Set 是纯 GC 压力。
    const seen = this._seen || (this._seen = new Set());
    seen.clear();
    // ---- 远端生物只留坐标，不建视图 ----
    // 全图 4000+ 只若每一只都在客户端建一个 Mob 视图（视图对象很重：几十个字段 + 轮廓），
    // 内存与 GC 压力会把帧率拖垮（"莫名其妙卡死"多半就是 GC 尖峰）。
    // 远处的个体屏幕上根本看不见，只有小地图/F3 需要知道它们在哪 —— 那就只记坐标。
    const px = p.x, py = p.y;
    // 近处半径覆盖实际相机视口（含相机与玩家的偏移）+ 交互余量。
    // 相机缩放会平滑变化，因此每份快照都重算；不能缓存未缩放时的半径。
    const nearR = this._nearR = this.viewRadius() + 300;
    const nearR2 = nearR * nearR;
    let farN = 0;
    let farX = this._farX, farY = this._farY;
    this._mobTotal = snap.ents.length + ((snap.far && snap.far.length) || 0);
    for (const e of snap.ents) {
      const dx = e.x - px, dy = e.y - py;
      // Super / Eternal 永远建视图：Boss 血条要按稀有度挑它们（哪怕在视野边缘外）。
      const boss = e.rarity === 'super' || e.rarity === 'eternal';
      if (!boss && dx * dx + dy * dy > nearR2) {
        if (farN >= farX.length) {           // 容量不够就翻倍（远端个体可能有几千只）
          const nx = new Float32Array(farX.length * 2);
          const ny = new Float32Array(farY.length * 2);
          nx.set(farX); ny.set(farY);
          farX = this._farX = nx; farY = this._farY = ny;
        }
        farX[farN] = e.x; farY[farN] = e.y; farN++;
        continue;
      }
      seen.add(e.id);
      let v = this.mobViews.get(e.id);
      if (!v) {
        // 新增：用快照里的 type/rarity/level 建一个"视图 Mob"（只负责外观与碰撞外形）
        const type = MOB_BY_ID[e.typeId];
        if (!type) continue;
        v = new Mob(type, e.x, e.y, e.level, e.rarity);
        v.netId = e.id;
        v.px = e.x; v.py = e.y; v.tx = e.x; v.ty = e.y; v.blend = 1;
        v.gone = false;
        this.mobViews.set(e.id, v);
        this.mobs.push(v);
      } else if (v.gone) {
        // 实体重新进入近视图：撤销回收标记；活体若正在退场则重新入场。
        v.gone = false;
        if (!e.dead && v.exiting) EntityFX.spawn(v, 'mob');
      }
      // 最新权威状态 -> 插值目标
      v.px = v.x; v.py = v.y;          // 从"当前显示位置"起步，避免跳变
      v.tx = e.x; v.ty = e.y;
      v.blend = 0;
      v.hp = e.hp; v.maxHp = e.maxHp; v.dead = e.dead;
      v.vx = e.vx || 0; v.vy = e.vy || 0;   // 只用于推挤的动能项（视图实体不积分位置）
      // 受伤齐射（Dandelion）：每颗绒球 2 bit 的状态位图（0 挂着 / 1 已发射 / 2 被打掉）
      v.puffMask = e.puff | 0;
      if (e.artSvg && v.artSvg !== e.artSvg) {
        v.artSvg = e.artSvg;
        v.artRot = mobArtRot(e.artSvg);
        v.shape = v.hull = null;             // 贴图变化后按新主体重新提取碰撞轮廓
      }
      if (e.pollenShot) v.pollenShot = true;
      // 尾针（Missile）按 id 复用同一个客户端对象：同一个实体从"挂载"过渡到"飞行"
      // 也还是这一份对象（见 _applyProjectiles 的收养），不重建、不复制状态。
      if (e.hornetMissile) {
        const src = e.hornetMissile;
        let ms = v.hornetMissile;
        if (!ms || ms.id !== src.id) {
          ms = (typeof structuredClone === 'function')
            ? structuredClone(src) : Object.assign({}, src);
          ms.id = src.id;
          ms.px = src.x; ms.py = src.y;
          ms.tx = src.x; ms.ty = src.y;
          ms.blend = 1;
          ms.bt = null;          // null = 已在目标点，不需要插值（见 _tickMobViews）
          // 新实体入场：走通用实体引擎（Q 弹 + 渐显），再沿用服务端已经走过的生命周期
          EntityFX.spawn(ms, 'projectile');
          ms.age = src.age || 0;
          ms.hurtT = src.hurtT || 0;
          if (src.exiting) {
            EntityFX.despawn(ms);
            ms.exitT = src.exitT || 0;
          }
          v.hornetMissile = ms;
        } else {
          const wasExiting = !!ms.exiting;
          const dispX = (ms.x != null) ? ms.x : src.x;
          const dispY = (ms.y != null) ? ms.y : src.y;
          Object.assign(ms, src);              // 权威字段（facing/hp/exiting/exitT…）
          ms._kind = 'projectile';
          // 插值起点 = 上一条快照的权威位置（首次出现才退回当前显示位置）
          ms.px = (ms.tx == null) ? dispX : ms.tx;
          ms.py = (ms.ty == null) ? dispY : ms.ty;
          ms.tx = src.x; ms.ty = src.y;        // 插值目标 = 服务端权威位置
          ms.blend = 0;
          ms.bt = 0;                           // 插值计时归零（按时间推进，不夹停）
          // 退场由快照的 exiting/exitT 驱动：本地也走同一条曲线（否则会永远挂在尾巴上）
          if (src.exiting && !wasExiting) {
            ms.exiting = false;
            EntityFX.despawn(ms);
            ms.exitT = src.exitT || 0;
          }
        }
        ms._kind = 'projectile';
      } else if (v.hornetMissile) {
        // 服务端已经没有挂载态尾针：已发射的那枚会被 _applyProjectiles 收养（引用被搬走），
        // 走到这里说明它被打碎了 —— 补一次通用退场，播完再摘掉引用。
        // 绝不能直接置 null：那等于"凭空消失"，也正是 F3 里那个幽灵碰撞箱的来源之一。
        const gone = v.hornetMissile;
        if (this.hornetProjectiles.get(gone.id) === gone) {
          // 同一个对象已经在飞行态表里（发射了）：只摘掉挂载引用，退场由飞行那条线负责
          v.hornetMissile = null;
        } else {
          if (!gone.exiting) EntityFX.despawn(gone);
          if (EntityFX.done(gone)) v.hornetMissile = null;
        }
      }
      if (e.segIdx != null) v.segIdx = e.segIdx;   // 节序号：多节链不做逐节插值
      if (e.plateStyle) v.plateStyle = e.plateStyle;   // 名牌显示模式（头节经典 / 其余主角血条式）
      v.hpBarTag = e.hpBarTag || null;                 // 血条下方额外标签（召唤物 = 'Summon'）
      v.faction = e.faction || 'enemy';                // 阵营（客户端只用于表现，不参与判定）
      v.isSummon = !!e.isSummon;
      // 表现层状态【表驱动】：字段清单只在 net/protocol.js 的 FX_FIELDS 里声明一次。
      // 服务端按 get() 写、客户端按 as/merge 回填 —— 不存在"服务端加了字段、客户端没回填"。
      if (e.dead && !v.exiting) EntityFX.despawn(v);   // 先离场，再对齐退场进度
      const fx = e.fx;
      if (fx) {
        for (const k in FX_FIELDS) {
          const d = FX_FIELDS[k];
          const val = fx[k];
          if (d.merge === 'max') { if (val > (v[d.as] || 0)) v[d.as] = val; }
          else v[d.as] = val ? 1 : 0;
        }
      }
      // 朝向平滑跟随（服务端每帧给值，这里做一次短插值，转向更顺）
      if (e.facing != null) v.facing = lerpAngle(v.facing, e.facing, 0.35);
    }
    // 其它玩家（多人）：轻量视图，位置/花瓣全部来自服务端
    this._applyRemotePlayers(snap.players);

    // 远处生物（服务端精简下发）：[id, typeId, rarity, level, x, y]
    if (snap.far && snap.far.length) {
      for (let i = 0; i < snap.far.length; i++) {
        const f = snap.far[i];
        if (farN >= farX.length) {
          const nx = new Float32Array(farX.length * 2);
          const ny = new Float32Array(farY.length * 2);
          nx.set(farX); ny.set(farY);
          farX = this._farX = nx; farY = this._farY = ny;
        }
        farX[farN] = f[4]; farY[farN] = f[5]; farN++;
      }
    }

    // 消失：服务端已回收的个体 -> 播放完退场渐隐再移除
    this._farN = farN;
    for (const v of this.mobs) {
      // 【退场强绑定】"从快照里消失"也必须走通用退场：不能凭空消失。
      // 服务端可能刚好在两次快照之间把生物打死并回收（那 0.1s 的死亡窗口很短），
      // 客户端压根没看见 dead —— 这时也要补一个退场动画。
      if (!v.gone && !seen.has(v.netId)) { v.gone = true; this._goneDirty = true; }
      if (v.gone && !v.exiting) EntityFX.despawn(v);
    }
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
    this.canvas.width = this.W * this.dpr;
    this.canvas.height = this.H * this.dpr;
    this.canvas.style.width = this.W + 'px';
    this.canvas.style.height = this.H + 'px';
    // 近处半径跟着窗口变：视口外接圆 + 余量（够画 + 够做花瓣碰撞/推挤）。
    this._nearR = Math.hypot(this.W * 0.5, this.H * 0.5) + 300;
  }

  toggleBag() {
    UI.setCraftVisible(false);          // 同一时刻只允许一个窗口
    UI.setDexVisible(false);
    UI.setSettingsVisible(false);
    UI.setBagVisible(!UI.isBagVisible());
    if (UI.isBagVisible()) this.renderInventory();
  }

  // ---------- 合成 ----------
  // 与背包/图鉴互斥；窗口内的状态机在 UI 侧（库存 _gc 与背包共用一份）
  toggleCraft() {
    UI.setBagVisible(false);
    UI.setDexVisible(false);
    UI.setSettingsVisible(false);
    UI.setCraftVisible(!UI.isCraftVisible());
    if (UI.isCraftVisible()) UI.renderCraft();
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

  // 单次推进：rAF 与后台兜底共用同一条路径（固定步长累加器，实现见 sim/scheduler.js）。
  // bg=true 时放宽单次补步上限（后台一次只被叫醒一次，必须把欠的时间补回来）。
  _pump(nowMs, bg) {
    return this.sched.advance(nowMs / 1000, bg ? { maxSteps: 90, maxDt: 1.5 } : null);
  }

  start() {
    // 固定步长累加器：真实经过多少时间就模拟多少（规则见 sim/scheduler.js）。
    this._running = true;
    const loop = (ts) => {
      if (!this._running) return;               // stop() 之后不再自调度（回放/外部驱动会接管推进）
      this._lastRaf = performance.now();        // 后台兜底据此判断"rAF 还活着"
      const t0 = performance.now();
      const n = this._pump(ts, false);
      const t1 = performance.now();
      this.render();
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

  // 回退到开始界面：丢掉旧连接与旧世界的视图，重新走 Connecting -> Ready。
  // 用于"太长时间联系不上"或"服务端说这个玩家已经没了"。
  returnToStartScreen() {
    if (this._returning) return;
    this._returning = true;
    try {
      this._clearNetLost();
      this.joined = false;
      this._netPos = null;
      this._lastSnapAt = 0;
      try { if (this.net && this.net.close) this.net.close(); } catch (e) { /* ignore */ }
      this.net = null;
      this.netLocal = false;
      // 清掉上一个世界的视图：新会话的快照会重建（不清会残留别人的花/弹体）
      if (this.remotePlayers) this.remotePlayers.clear();
      if (this.hornetProjectiles) this.hornetProjectiles.clear();
      if (this.mobViews) this.mobViews.clear();
      this.mobs.length = 0;
      this.drops.length = 0;
      this.particles.length = 0;
      this.dmgTexts.length = 0;
      this.bubbles.length = 0;
      this._resetPlayer(true);
    } finally {
      this._returning = false;
    }
    if (typeof UI !== 'undefined' && UI.showConnect) {
      UI.showConnect(() => this.connectServer(), () => this.joinServer());
    }
  }

  update(dt) {
    const p = this.player;
    // 准备页（Connecting / Ready）阶段不跑任何模拟：点击 Ready 才算真正入服。
    if (!this.joined || !this.net) return;
    this._tickNetHealth(dt);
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
    // 放在这里而不是只在 hurt 事件里，是为了覆盖【一切】掉血来源 ——
    // 中毒（每帧连续扣血）、未来任何 DoT、环境伤害都不需要各自记得发抖动。
    if (!p.dead && p.hp < hpBefore) {
      const lost = hpBefore - p.hp;
      const k = clamp(lost / Math.max(1, p.maxHp * 0.05), 0.25, 1);
      this.shake = Math.max(this.shake, HURT_SHAKE * k);
    }

    // —— 上行：把输入意图与最新装备交给服务端；随后推进服务端并收取快照/事件 ——
    this.net.send({ t: 'loadout', slots: p.slots, hold: p.reloadHold });
    // viewR = 当前可视半径：服务端拿它决定哪些生物醒着跑 AI（见 LocalServer.activeR）。
    this.net.sendInput({ dx: dir.x, dy: dir.y, mode: p.mode, viewR: this.viewRadius() });
    this.net.step(dt);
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
    const pickR = (p.r * 2) * DROP_PICK_R;
    for (const d of this.drops) {
      d.update(dt, p);
      if (!d.fly && !d.exiting && d.popT >= 1 && !p.dead && dist2(d.x, d.y, p.x, p.y) < pickR * pickR) d.pick();
      if (EntityFX.done(d)) {
        // 只有"被捡走"的才入包；到期渐隐消失的不给（d.picked 由 DropCard.pick 置位）。
        // 入包【由服务端结算】：认领这批 id，回执带整份新背包 —— 同一个 id 只能被认领一次。
        if (d.picked && d.ids && d.ids.length && this.net) {
          this.net.request('pickup', { ids: d.ids }).then((r) => {
            if (r && r.inventory && typeof UI !== 'undefined' && UI._applyInventory) {
              UI._applyInventory(r.inventory);
            }
          }).catch(() => {});
        }
        continue;
      }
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

    // 相机：默认锁定玩家（主角固定在屏幕中心）。
    // 但走到地图边缘时【不再让视角越界】，而是把相机夹住 —— 环境停住、人物继续走动，
    // 这样屏幕上永远不会出现地图之外的部分（与一档小地图贴边时的行为一致）。
    // 视图比整张地图还大时（窗口很大 / 地图很小）夹紧区间退化为一个点，相机停在地图中心。
    const half = this.map.R || (this.map.width * (this.map.tile || 1)) / 2;
    // 相机缩放：可见的世界范围随 z 变大（z < 1 = 看得更远），夹紧范围跟着放大，
    // 否则拉远后相机会被死死夹在地图中间、边缘反而看不到。
    const _cz = this.camZoom || 1;
    const hw = Math.min(this.W / (2 * _cz), half), hh = Math.min(this.H / (2 * _cz), half);
    this.camera.x = clamp(p.x, -half + hw, half - hw);
    this.camera.y = clamp(p.y, -half + hh, half - hh);
    // 【相机缩放平滑过渡】：目标 = 1/(1+视野加成)，当前值按指数阻尼逼近 ——
    // 装备/卸下触角时镜头是平滑拉远/拉近，瞬变会让人眩晕（也会让世界坐标换算突然错位）。
    // 视野加成【不设上限】：官方 Eternal 触角 = 900% 视野 = 相机缩放 0.1（能看到全图）。
    const sight = Math.max(0, (this.player && this.player.sightBonus) || 0);
    this.camZoomTarget = 1 / (1 + sight);
    this.camZoom = damp(this.camZoom || 1, this.camZoomTarget, 4.5, dt);
    this._nearR = this.viewRadius() + 300;
    this.shake = Math.max(0, this.shake - dt * 30);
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
    if (typeof UI !== 'undefined' && UI.isAnyWindowOpen && UI.isAnyWindowOpen()) {
      return { x: 0, y: 0 };
    }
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

  // ---------- 地面掉落物 ----------
  // 生物死亡：掉落【已由服务端掷好】（ev.drops，每件带 id），这里只建视图。
  //   · 1 件：正中央；2 件：水平并排；3~6 件：环形
  //   · 与附近已有的【完全相同卡牌】堆叠到同一张卡上（数量角标 +1，id 全部记下）
  //   · 每张新卡落地时炸一次正方形粒子；持续冒粒子的时长按【掉落概率】分级
  spawnServerDrops(items, x, y) {
    if (!items || !items.length || x == null || y == null) return;
    const fresh = [];
    for (const it of items) {
      let merged = false;
      for (const d of this.drops) {
        if (d.fly || d.exiting || !d.ids) continue;
        if (d.slug === it.slug && d.rarity === it.rarity && dist(d.x, d.y, x, y) < 120) {
          d.count++;
          d.ids.push(it.id);
          const fx = dropFxDuration(it.rarity, it.chance);
          if (fx > d.fxDur) d.fxDur = fx;
          merged = true;
          break;
        }
      }
      if (!merged) fresh.push(it);
    }
    const n = fresh.length;
    const gap = DROP_SIZE * 2.0;              // 卡与卡之间的间距（多张时进一步拉开，避免视觉粘连）
    for (let i = 0; i < n; i++) {
      const it = fresh[i];
      const type = (typeof getPetal === 'function') ? getPetal(it.svg) : null;
      const off = dropLayoutOffset(i, n, gap);
      // 出生在死亡点，由 DropCard 自己"弹"到目标位置（见 DROP_POP_T）
      const d = new DropCard(it.slug, it.svg, it.rarity, type ? type.name : (it.slug || ''),
        x, y, off, it.chance);
      d.ids = [it.id];                        // 拾取时按这些 id 向服务端认领
      this.drops.push(d);
      this.dropSpark(x, y, d.rarity, 'burst', d.size * 0.5);   // 落地烟花在死亡点炸开
    }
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
      if (!o || o.dead || o.gone || o.x + o.y === 0) continue;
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
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    // 左上角玩家状态框（头像/血条/等级条）：每帧刷新，只在数值变化时写 DOM
    if (typeof UI !== 'undefined' && UI.updatePlayerHud) UI.updatePlayerHud(this.player);
    // 准备页（Connecting / Ready）阶段不渲染任何世界内容：
    // Loading 蒙版是渐隐撤掉的，画布在那 450ms 里已经可见；若照常渲染，
    // 会先闪一下玩家/瓦片才进入准备页。这里只铺一层与 #connect 相同的底色。
    // 入服（点 Ready）之后才真正开始画世界。
    if (!this.joined) {
      ctx.fillStyle = '#24301f';
      ctx.fillRect(0, 0, this.W, this.H);
      return;
    }
    ctx.clearRect(0, 0, this.W, this.H);

    const camX = this.camera.x, camY = this.camera.y;
    // 【相机缩放】z = 1 正常；z < 1 = 镜头拉远 = 能看到的世界范围变大（Antennae 的视野扩大）。
    // 世界 -> 屏幕：sx = (wx - camX) * z + W/2  ⇒  translate 要乘 z，再整体 scale(z)。
    // z 是【平滑过渡】的（见 update 里的阻尼），装备/卸下触角时不会瞬变。
    const z = this.camZoom || 1;
    // 可见范围（世界单位）：屏幕 W/H 对应 W/z、H/z 的世界长度。
    const vw = this.W / z, vh = this.H / z;
    let shx = 0, shy = 0;
    if (this.shake > 0) { shx = rand(-this.shake, this.shake); shy = rand(-this.shake, this.shake); }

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
    for (const s of this.dropFx) s.draw(ctx);
    for (const d of this.drops) { try { d.draw(ctx); } catch (e) { console.error('[draw drop]', e); } }
    for (const projectile of this.hornetProjectiles.values()) {
      // 挂载态的绒球（还长在蒲公英上）由本体自己画（见 MobFX 的 dandelion.drawBody），
      // 这里只画飞出去的，避免同一颗画两遍。
      if (projectile.flight === false) continue;
      // 种类分派：Dandelion 绒球是圆形（程序化），Hornet 尾针走贴图
      if (projectile.kind === 'puff') MobFX.drawPuff(ctx, projectile, projectile.drawSize || 12, 1);
      else MobFX.drawMissile(ctx, projectile, projectile.drawSize || 20, 1);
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
        if (!rp.dead && rp.name) {
          ctx.save();
          ctx.font = '800 15px Ubuntu, sans-serif';
          ctx.textAlign = 'center';
          ctx.lineWidth = 3;
          ctx.strokeStyle = 'rgba(0,0,0,.75)';
          ctx.strokeText(rp.name, rp.x, rp.y - rp.r * 1.75);
          ctx.fillStyle = '#fff';
          ctx.fillText(rp.name, rp.x, rp.y - rp.r * 1.75);
          ctx.restore();
        }
      }
    }
    // 花瓣光环粒子：必须在玩家（花瓣就在它里面画）【之前】绘制，
    // 这样高等级卡的粒子永远在花瓣图层之下，不会盖住花瓣本体。
    if (me && me.auraFx && me.auraFx.length) for (const pt of me.auraFx) pt.draw(ctx);
    if (me && !me.dead) { try { me.draw(ctx); } catch (e) { console.error('[draw entity]', e); } }
    // 图层高于生物的花瓣（Glass）：等生物与主角都画完再补一遍
    if (me && !me.dead) { try { me.drawOverMobs(ctx); } catch (e) { console.error('[draw over-mob petals]', e); } }
    // 头顶说话气泡：画在所有实体之上（它是 UI 性质的信息层）
    try { this._drawBubbles(ctx); } catch (e) { console.error('[draw bubbles]', e); }

    for (const pt of this.particles) pt.draw(ctx);
    // 反馈数值关掉时连已生成的飘字也不画，切换开关立即清屏。
    if (typeof Settings === 'undefined' || Settings.get('showFeedback') !== false) {
      for (const d of this.dmgTexts) d.draw(ctx);
    }

    // /pending crash 1：碰撞箱叠加层（世界坐标系，画在实体之上，不影响任何判定）
    this._drawHitboxes(ctx, this._visibleMobs);

    ctx.restore();

    // /tp 目标在屏幕外时，在屏幕边缘画一个红点指向它（保证"一定看得见"）
    this._drawTpEdge(ctx, camX, camY);
    // Boss 血条：屏幕顶部固定（不随相机滚动），画在小地图之前
    if (typeof BossBar !== 'undefined') BossBar.draw(ctx, this);
    this._drawMinimap();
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
    const _px = this.W * 2, _py = this.H * 2;
    const _vw = this.W / (this.camZoom || 1), _vh = this.H / (this.camZoom || 1);
    const _x0 = camX - _vw / 2 - _px, _x1 = camX + _vw / 2 + _px;
    const _y0 = camY - _vh / 2 - _py, _y1 = camY + _vh / 2 + _py;
    for (const m of mobs || []) {
      // 退场播完后不再画碰撞箱（口径与实体渲染一致：EntityFX）
      if (m.dead && EntityFX.done(m)) continue;
      const mr = (m.r || 0) + 4;
      if (m.x + mr < _x0 || m.x - mr > _x1 || m.y + mr < _y0 || m.y - mr > _y1) continue;  // 视口剔除：与实体渲染同源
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
          const isSticky = !!(b.card && b.card.type && PetalFX.trait(b.card.type, 'sticky'));
          if (isSticky !== !!pass) continue;
          const r = b.cr || b.r || PETAL_R;
          ctx.moveTo(b.x + r, b.y);
          ctx.arc(b.x, b.y, r, 0, TAU);
        }
        ctx.stroke();
      }

      // 吸附连线：当前贴住哪只生物（便于确认吸附/松手是否符合预期）
      ctx.strokeStyle = 'rgba(255,225,77,.45)';
      ctx.beginPath();
      for (const b of p.petals || []) {
        const m = b.pullMob;
        if (!m || b.dead) continue;
        ctx.moveTo(b.x, b.y);
        ctx.lineTo(m.x, m.y);
      }
      ctx.stroke();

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

      // Hornet 尾针：发射前（挂载）和发射后（飞行）是【同一个实体】，
      // F3 都要画出它真正的碰撞箱（11_missile.crb 的三角形，不是外接圆）。
      const stingerCrb = (typeof CRB !== 'undefined') ? CRB.get('11_missile') : null;
      const drawStinger = (s, facing) => {
        if (!s || s.dead) return;
        const sz = s.drawSize || 16;
        const rot = (facing || 0) - MISSILE_TIP_ANGLE;
        const c = Math.cos(rot), sn = Math.sin(rot);
        ctx.beginPath();
        if (stingerCrb) {
          stingerCrb.pts.forEach(([px, py], i) => {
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
        const ht = (typeof MobFX !== 'undefined') ? MobFX.hornetTail : null;
        const sz = s.drawSize || (m.drawSize * ((ht && ht.size) || 0.3));
        const pt = (typeof MobFX !== 'undefined' && MobFX.hornetTailPoint)
          ? MobFX.hornetTailPoint(m, sz)
          : { x: s.x, y: s.y, a: s.facing };
        drawStinger({ x: pt.x, y: pt.y, drawSize: sz, radius: s.radius }, pt.a);
      }
      const shots = this.hornetProjectiles;        // 飞行态
      if (shots && shots.size) {
        for (const s of shots.values()) {
          if (!s || s.exiting || s.dead) continue;
          // Dandelion 绒球是圆：用圆形碰撞箱（与 Hornet 尾针的多边形分开画）
          if (s.kind === 'puff') {
            ctx.beginPath();
            ctx.arc(s.x, s.y, s.radius || 4, 0, TAU);
            ctx.stroke();
            continue;
          }
          drawStinger(s, s.facing);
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

  _drawMinimap() {
    // 生物点（粉色）只在 F3 调试屏幕打开时显示：常规游玩只看地形与玩家，信息更干净。
    // 把 /tp 标记一起传进去（小地图是独立绘制的，不能靠全局变量取）
    const dbg = (typeof DebugScreen !== 'undefined' && DebugScreen.on);
    const dots = dbg ? this.mobs : null;
    // 远端个体不在 this.mobs 里（只留了坐标），单独交给小地图补画。
    const far = dbg && this._farN ? { x: this._farX, y: this._farY, n: this._farN } : null;
    UI.drawMinimap(this.ctx, this.W, this.H, this.map, this.player, dots, this.tpTarget, far);
  }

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
    UI.setBagVisible(false);            // 同一时刻只允许一个窗口
    UI.setCraftVisible(false);
    UI.setSettingsVisible(false);
    UI.setDexVisible(!UI.isDexVisible());
    if (UI.isDexVisible()) UI.renderDex(this);
  }

  // 设置窗口：同样与背包/图鉴互斥
  toggleSettings() {
    UI.setBagVisible(false);
    UI.setCraftVisible(false);
    UI.setDexVisible(false);
    UI.setSettingsVisible(!UI.isSettingsVisible());
  }

  // 拖拽开始时关闭所有小窗口（背包/合成/图鉴/设置）
  closeAllWindows() {
    UI.setBagVisible(false);
    UI.setCraftVisible(false);
    UI.setDexVisible(false);
    UI.setSettingsVisible(false);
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

  // R 键：整排互换主槽 / 副槽（显式垂直交换动画，只动被交换的卡）
  swapSlotRows() {
    const p = this.player;
    const t = p.slots; p.slots = p.subSlots; p.subSlots = t;
    p.recompute(); this.renderInventory();
    if (typeof UI !== 'undefined' && UI.animateRowSwap) UI.animateRowSwap(null);
    return true;
  }
  // 数字键 / 点击副槽：单列互换（主槽 i <-> 副槽 i）
  swapSlotColumn(i) {
    const p = this.player;
    if (i < 0 || i >= p.slots.length) return false;
    const t = p.slots[i]; p.slots[i] = p.subSlots[i]; p.subSlots[i] = t;
    p.recompute(); this.renderInventory();
    if (typeof UI !== 'undefined' && UI.animateRowSwap) UI.animateRowSwap([i]);
    return true;
  }
  // 任意主槽/副槽位置互换（拖拽跨行）
  moveSlotCard(mainIndex, subIndex) {
    const p = this.player;
    if (mainIndex < 0 || mainIndex >= p.slots.length) return false;
    if (subIndex < 0 || subIndex >= p.subSlots.length) return false;
    const t = p.slots[mainIndex]; p.slots[mainIndex] = p.subSlots[subIndex]; p.subSlots[subIndex] = t;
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
    if (old) this._slotCardToBag(subIndex, old, false, 'sub');
    this.renderInventory(); return true;
  }
  moveSubToSub(from, to) {
    const p = this.player;
    if (from === to) { this.renderInventory(); return true; }
    if (from < 0 || from >= p.subSlots.length || to < 0 || to >= p.subSlots.length) return false;
    const a = p.subSlots[from], b = p.subSlots[to];
    p.subSlots[from] = b; p.subSlots[to] = a;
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
      // 旧卡不吞掉：回背包画廊（数量 +1）并从卡槽位置播放飞回背包动画
      if (old) this._slotCardToBag(target.index, old, true);
      p.recompute(); this.renderInventory(); return true;
    }
    if (target.type === 'subslot') {
      const old = p.subSlots[target.index];
      p.subSlots[target.index] = card;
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
      p.slots[s] = card; p.recompute(); this.renderInventory(); return true;
    }
    return false;
  }
  // 卡槽里被替换下来的卡统一处理：回「背包画廊」(数量 +1)
  // animate=true 时额外从卡槽位置播放飞回背包动画（替换场景；点击卸下时幽灵已在飞，不重复播放）
  _slotCardToBag(slotIndex, card, animate, row) {
    if (typeof UI !== 'undefined' && UI.addGalleryCount) UI.addGalleryCount(card.type, card.rarity);
    if (animate && typeof UI !== 'undefined' && UI.flySlotCardToBag) UI.flySlotCardToBag(slotIndex, card, row);
    this.renderInventory();
  }

  // 拾取掉落：与"点击背包卡"完全同规则 —— 【优先填空槽】（主槽优先、从左到右，主槽满则副槽），
  // 槽全满才进背包画廊计数。落槽时播"快速渐大"（不是飞入），因为卡是凭空出现在槽里的。
  pickupCard(type, rarity) {
    const t = this.firstEmptyAny();
    if (t && this.addGalleryCard(type, rarity, { type: t.row, index: t.index })) {
      if (typeof UI !== 'undefined' && UI.popSlot) UI.popSlot(t.row, t.index);
      return true;
    }
    if (typeof UI !== 'undefined' && UI.addGalleryCount) UI.addGalleryCount(type, rarity);
    return true;
  }

  moveInvToSlot(invIndex, slotIndex) {
    const p = this.player;
    if (invIndex < 0 || invIndex >= p.invBar.length) return false;
    const card = p.invBar[invIndex];
    const old = p.slots[slotIndex];
    p.slots[slotIndex] = card;
    p.invBar.splice(invIndex, 1);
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
    const a = p.slots[from], b = p.slots[to];
    p.slots[from] = b; p.slots[to] = a;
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
    if (from.type === 'gallery') return this.addGalleryCard(drag.card.type, drag.card.rarity, target);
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
