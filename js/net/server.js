// net/server.js — LocalServer：权威模拟世界（无 DOM / Canvas 依赖）
'use strict';

// 一步之内跑哪些系统、按什么顺序 —— 唯一的步进声明。
// 想加一步：在这里加名字 + 写一个同名的 sysXxx(dt) 方法。
const STEP_SYSTEMS = [
  'sysPlayer',      // 玩家权威副本 / 检查点 / 召唤物跟随 / 多体卡重装填
  'sysMobs',        // 醒睡分区 + AI + 移动 + 退场回收 + 弹体（建 this._awake）
  'sysSpawn',       // 按生成表维持人口
  'sysPush',        // 玩家↔生物 / 生物↔生物 / Wax / 召唤物 的推挤与硬碰撞
  'sysCombat',      // 固定 25 tick/s 的战斗结算
  'sysChains',      // 多节生物刚性粘合 + 把玩家顶出链体（必须在所有改坐标的步骤之后）
  'sysFields',      // 场地实体（网）状态与寿命
  'sysMobTraits',   // 生物特性（Bumble Bee 产 Pollen）
  'sysPortals',     // 传送门读条 -> 交给 WorldSet 换地图（【最后一步】：换图之后
                    // 本世界的任何系统都不该再碰这个玩家，所以放队尾）
];

class LocalServer {
  constructor() {
    this.t = 0;                 // 服务端累计时间（秒）
    this.name = null;           // 地图名（garden / ant_hill …）：WorldSet 按它索引
    this.bus = null;            // 所属 WorldSet（多地图）；单图环境下为 null
    this._idSeq = 1;            // 全局单调实体 id（生物 / 网 / 子实体全部从这里取）
    this.ents = [];             // 权威 Mob 实体（只增不减由 cull 负责）
    this.fields = createEntitySet('web', () => this.nextEntityId());   // 场地型实体单源：玩家网 + 敌方蛛网合并一张表
    this.hornetProjectiles = new Map(); // 已发射的独立 Hornet 导弹，不随母体回收（Map<id, projectile>）
    this.sessions = new Map();  // id -> 会话（玩家权威副本 + 输入 + 背包 + 复活点 + 待投递事件）
    this.players = [];          // 全部会话的玩家权威副本（世界系统统一遍历）
    this.player = null;         // 主会话玩家（单机 LocalNet 兼容别名）
    this.map = null;            // 碰撞地图（与客户端同一份）
    this._events = [];          // 广播事件（聊天 / 伤害飘字 / 系统公告）
    this._combatAcc = 0;
    this._started = false;
    this._inited = false;      // 是否已按生成表初始化过（每张地图只自动跑一次）
  }


  // 兼容旧接口：this.player / this.inventory 等一律指向【主会话】。
  // 单机 LocalNet 完全按旧代码运行；多会话的业务入口都显式传 sessId。
  get inventory() {
    const s = this._primary();
    return s ? s.inventory : (this._legacyInventory || (this._legacyInventory = Object.create(null)));
  }
  set inventory(v) {
    const s = this._primary();
    if (s) s.inventory = v; else this._legacyInventory = v;
  }
  get pendingCraft() { const s = this._primary(); return s ? s.pendingCraft : null; }
  set pendingCraft(v) { const s = this._primary(); if (s) s.pendingCraft = v; }
  get pendingResult() { const s = this._primary(); return s ? s.pendingResult : null; }
  set pendingResult(v) { const s = this._primary(); if (s) s.pendingResult = v; }
  get _input() { const s = this._primary(); return s ? s.input : { dx: 0, dy: 0, mode: 'normal' }; }
  set _input(v) { const s = this._primary(); if (s) s.input = v; }
  get viewR() { const s = this._primary(); return s ? s.viewR : MOB_ACTIVE_R; }
  set viewR(v) { const s = this._primary(); if (s) s.viewR = v; }
  get _slotSig() { const s = this._primary(); return s ? s.slotSig : ''; }
  set _slotSig(v) { const s = this._primary(); if (s) s.slotSig = v; }










  start() {
    if (this._started) return;
    this._started = true;
    // 用【地图自带生成表】初始化生物；connect() 先于 attach()，
    // 谁先就位由 _autoInit 自己判断，两处都调用也不会重复初始化。
    this.spawnT = 0;
    this._autoInit();
  }

  // 默认初始化：服务器（含本地模拟服务器）一就位就按生成表铺一遍，
  // 之后交给 spawnOne 维持。地图或玩家还没绑定就跳过，等另一侧就位时再触发。
  _autoInit() {
    if (this._inited || !this.map || !this.sessions.size) return false;
    this._inited = true;
    // 起始地图（garden）：启动阶段一次铺满 —— 那时还没人在玩，卡一下无所谓。
    // 其它地图（ant_hill …）：第一次有人进来才铺，而且【分帧铺】（见 sysSpawn 的 _bootFill）。
    // 一次性 initMap 会同步刷 1600 只生物，把整个进程卡住 1~2s —— 多地图之后
    // 那不是"开服慢一点"，而是"所有人一起掉帧"；分帧期间玩家正好在转场黑屏里。
    if (this.name === (this.bus ? this.bus.defaultWorld : null)) {
      const res = this.initMap();
      if (res && res.ok) {
        console.info('[spawn] init ' + (this.map.name || 'map') + ': ' + res.spawned +
          '/' + res.total + ' mobs, alive=' + this.aliveMobs());
      }
      return !!(res && res.ok);
    }
    this._bootFill = true;
    this._bootIdle = 0;
    return true;
  }













































  // 按 SPAWN_INTERVAL 从缺口最大的生成区补一个体；保留余量以维持真实生成频率。
  sysSpawn(dt) {
    // 新地图的"分帧铺满"：每 tick 补一小批，铺完再交回常规维持逻辑。
    // 详见 _autoInit 里为什么不能一次性 initMap。
    if (this._bootFill) {
      if (this.bootFill(24)) {
        this._bootFill = false;
        console.info('[spawn] boot ' + ((this.map && this.map.name) || 'map') +
          ': alive=' + this.aliveMobs());
      }
      return;
    }
    this.spawnT = (this.spawnT || 0) + dt;
    if (this.spawnT + 1e-9 < SPAWN_INTERVAL) return;
    this.spawnT = Math.max(0, this.spawnT - SPAWN_INTERVAL);
    this.spawnOne();
  }































  // 生成播报：与击杀播报同规格 —— 只播 super / eternal、颜色 = 稀有度色、多节生物只有头节播。
  // 文案一律走本项目自己的键（js/i18n-extra.js）：
  //   · 有专属台词的物种（MOB_SPAWN_LINES）整句替换，颜色仍按稀有度；
  //   · 其余走默认模板 "A <rarity> <mobname> has been spawned!"。
  // 刻意不读官方 Chat/MobSpawned* 模板，也不用 registry 里每只生物的 spawn 文本。
  _announceBossSpawn(m) {
    if (!m) return;
    // 分帧铺满（新地图第一次有人）期间【不播报】：那是"把这张图本来就该有的生物
    // 一次性补上"，不是"刚刚刷出来一只 boss"。播了就是几百条刷屏，
    // 而玩家正好站在图里看着（以前只有起始图，铺图时没人，所以没暴露）。
    if (this._bootFill) return;
    // 图里没人时不播报：开局 initMap 会把全图生物一次性补齐，那时刷出来的 super/eternal
    // 是"这张图本来就有"，不是"刚刚刷出来一只"。这些公告如果入队，会一直躺在 _events 里
    // 等第一个玩家进服时一次性砸给他（用户实测：刚进游戏聊天框蹦出一大坨 S 刷新播报）。
    if (!this.sessions || this.sessions.size === 0) return;
    const ri = RARITY_ORDER.indexOf(m.rarity);
    if (ri < RARITY_ORDER.indexOf('super')) return;      // 只播报 super / eternal
    if (m.segIdx != null && !m.isHeadSeg) return;        // 多节生物只有头节播报
    const rarName = I18N.t('Rarities/' + m.rarity + '/Name', m.rarity);
    const mobName = m.name || (m.type && m.type.name) || 'Mob';
    const slug = m.type && m.type.slug;
    const lineKey = slug ? MOB_SPAWN_LINES[slug] : null;
    const special = lineKey ? I18N.t(lineKey, '') : '';
    const art = /^[aeiou]/i.test(rarName) ? 'An' : 'A';
    const color = (typeof RARITIES !== 'undefined' && RARITIES[m.rarity])
      ? RARITIES[m.rarity].color : '#fff';
    this._events.push({
      kind: 'sys', channel: 'global', color,
      text: special || I18N.tf('Chat/Sys/Spawn/Default',
        { 0: art, 1: rarName, 2: mobName },
        art + ' ' + rarName + ' ' + mobName + ' has been spawned!')
    });
  }









  // 背包与合成已拆到 js/net/inventory.js（mixin 到 LocalServer.prototype）
  // 这里不再保留实现：改库存只改那一个文件。


  // 请求/应答入口：本地实现与远端传输层共用同一份分发，避免两处 if/else 分叉。
  // 返回值必须是纯数据（可 JSON 序列化）；字符串表示 i18n 错误键。
  handleRequest(kind, payload, sessId) {
    const a = payload || {};
    switch (kind) {
      case 'respawn':
        return this.requestRespawn(sessId);
      case 'teleport':
        // 传送是管理员能力：请求也要过权限闸门，不能只靠客户端不显示 /tp
        if (!this.isAdminSess(sessId)) return 'Chat/CommandError/NoPermission';
        return this.teleport(a.x, a.y, sessId) || null;    // null = 成功
      case 'init':
        if (!this.isAdminSess(sessId)) return 'Chat/CommandError/NoPermission';
        this.initMap(a.map);
        return true;
      case 'player': {
        const p = this._playerOf(sessId);
        if (!p) return null;
        return {
          name: p.name, x: p.x, y: p.y, hp: p.hp, maxHp: p.maxHp, level: p.level
        };
      }
      case 'players':
        return this.players.map((p) => ({ id: p.sess ? p.sess.id : null, name: p.name }));
      case 'inv':
        return this.invRequest(a, sessId);
      // 管理员发卡（/give）：客户端只能发 key + 数量，加多少由服务端算，权限也在这里判
      case 'give': {
        if (!this.isAdminSess(sessId)) return 'Chat/CommandError/NoPermission';
        const key = String(a.key || '');
        if (!/^[A-Za-z0-9_]+\|[a-z]+$/.test(key)) return { error: 'bad key' };
        const n = Math.max(1, Math.min(999, Math.floor(Number(a.n) || 1)));
        return this.invRequest({ op: 'grant', key, n }, sessId);
      }
      case 'pickup':
        return this.pickup(a.ids, sessId);
      // 新手教程进度上行（客户端每推进/完成一步就报一次）：只改会话里的 tutorial 并标脏落库。
      // 客户端不能靠这个绕过什么 —— 它只影响教程期间的掉落/合成口径与新账户开局判定。
      case 'tutorial': {
        const sess = this.session(sessId);
        if (!sess) return null;
        const tut = (typeof this._normTutorial === 'function') ? this._normTutorial(a) : null;
        if (!tut) return null;
        sess.tutorial = tut;
        if (typeof this.markDirty === 'function') this.markDirty(sessId);
        return { step: tut.step, done: tut.done };
      }
      // 天赋：读摘要 / 买（可一次多级）/ 退一级 / 全重置。
      // 全部走 TalentSystem（服务端权威），客户端只发"我想买到第几级"。
      case 'talents': {
        const op = String(a.op || 'info');
        if (op === 'info') return this.talentsInfo(sessId);
        if (op === 'buy') {
          const r = this.talentsBuy(sessId, String(a.key || ''), a.level);
          return Object.assign({}, r, this.talentsInfo(sessId));
        }
        if (op === 'refund') {
          const r = this.talentsRefund(sessId, String(a.key || ''));
          return Object.assign({}, r, this.talentsInfo(sessId));
        }
        if (op === 'reset') {
          const r = this.talentsReset(sessId);
          return Object.assign({}, r, this.talentsInfo(sessId));
        }
        if (op === 'loadout') {
          const r = this.talentsLoadout(sessId, a.index);
          return Object.assign({}, r, this.talentsInfo(sessId));
        }
        return { error: 'bad op' };
      }
      // 完整账户状态：客户端入服后拉一次，用来重建装备/物品栏/背包/合成槽。
      // 只读：写回永远走各自的权威入口（inv / loadout），客户端不能整份覆盖。
      case 'profile': {
        const sess = this.session(sessId);
        const accountId = sess ? (sess.accountId || 0) : 0;
        // 库是唯一权威：Node 服务端注入了 loadAccountState 时，先把库里那份读回来。
        // rev 与会话记的不一致 = 库被外部改过（管理端 / 手工 SQL / 另一个进程），
        // 此时以库为准重灌会话 —— 绝不能把内存里的旧值当成"最新"发出去。
        if (accountId && typeof this.loadAccountState === 'function' && sess) {
          const fresh = this.loadAccountState(accountId);
          if (fresh && fresh.state && fresh.rev !== sess.stateRev) {
            this.applyAccount(sessId, {
              id: accountId,
              name: sess.name,
              kind: sess.accountKind,
              isAdmin: sess.isAdmin,
              level: fresh.level,
              xp: fresh.xp,
              state: fresh.state,
              rev: fresh.rev,
            });
          }
        }
        const snap = this.serializeSession(sessId);
        if (!snap) return null;
        return Object.assign(snap, {
          accountId,
          kind: sess ? (sess.accountKind || 'anon') : 'anon',
        });
      }
      default:
        return { error: 'unknown request: ' + kind };
    }
  }






}
