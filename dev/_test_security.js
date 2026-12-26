// 安全加固测试：静态路径封锁 / 安全头 / API 入口校验 / 会话凭证 / 装备归属 / rev 冲突 /
// 微软账号绑定（官方口径：游客 + 第三方账号绑定，没有密码）。
// 用法：node dev/_test_security.js
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { EventEmitter } = require('events');
const { AccountStore, sanitizeState } = require('../server/db');
const { AccountApi } = require('../server/api');
const { loadConfig } = require('../server/config');
const { loadWorld, binInputDecode, WSConn } = require('../server');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8095;
// 每次运行使用独立临时目录，避免覆盖 dev/_test 中其他测试或人工保留的数据。
const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'florr2-security-'));
function cleanupTestDir() {
  if (path.basename(TEST_DIR).startsWith('florr2-security-')) {
    try { fs.rmSync(TEST_DIR, { recursive: true, force: true }); } catch (e) { /* best-effort temp cleanup */ }
  }
}
const DB = path.join(TEST_DIR, 'sec.db');
const CFG = path.join(TEST_DIR, 'sec-config.json');
const LOGFILE = path.join(TEST_DIR, 'sec.log');
const BASE = 'http://127.0.0.1:' + PORT;
const WSURL = 'ws://127.0.0.1:' + PORT + '/ws';
// 管理员名单（config.json 的 adminIds，账户号）：测试自己写这份配置，
// 所以既不依赖本机的真实 config.json，也不会把真实凭据带进测试。
// rate：整套用例是同一 IP 连发上百个 /api 请求，默认令牌桶（5 分钟 90 次）会先把测试自己限住，
// 所以在测试配置里把预算放宽 —— 限流本身另有专门的用例（见 "伪造 XFF" 那段）。
function writeCfg(ids) {
  fs.writeFileSync(CFG, JSON.stringify({
    adminIds: ids,
    rate: { apiPerWindow: 4000, newGuestPerHour: 4000, maxConnPerIp: 64 },
  }), 'utf8');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newKey = () => crypto.randomBytes(32).toString('base64url');

let srv = null;
let log = '';
let failed = 0;
function check(name, cond, extra) {
  if (!cond) failed++;
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ('  -> ' + JSON.stringify(extra))));
}

function runRefactorModuleTests() {
  const { ctx } = loadWorld();
  const LocalServer = vm.runInContext('LocalServer', ctx);
  const Player = vm.runInContext('Player', ctx);
  const emptySlots = vm.runInContext('emptySlots', ctx);
  const world = new LocalServer();
  const player = new Player();
  const id = 77001;
  const sess = {
    id, player, name: 'RefactorTest', accountId: id, inventory: Object.create(null),
    taken: Object.create(null), talents: Object.create(null), events: [], slotEpoch: 0,
    slotSig: '', stateRev: 0, dirty: false,
  };
  player.sess = sess;
  player.slots = emptySlots(player);
  player.subSlots = emptySlots(player);
  player.recompute();
  world.sessions.set(id, sess);
  world.player = player;

  // I1：天赋先恢复后确定容量，第六格的主/副槽存档必须保留。
  const savedSlots = Array(6).fill(null);
  savedSlots[5] = { key: 'p1', rarity: 'common' };
  const account = {
    id, kind: 'guest', name: 'RefactorTest', rev: 0, level: 1, xp: 0,
    state: {
      inventory: {}, taken: {}, talents: { loadout: 1 }, slots: savedSlots,
      subSlots: Array(6).fill(null), dex: {},
    },
  };
  world.applyAccount(id, account);
  check('I1 扩槽档恢复保留第六格', player.slots.length === 6
    && player.slots[5] && player.slots[5].type.key === 'p1', player.slots.map((c) => c && c.type.key));

  // I2/I5：历史 slug 与规范 key 统一计数，待装备台账不在 64 张处截断且能过存档清洗。
  sess.inventory = Object.assign(Object.create(null), { 'basic|common': 4, 'p1|common': 1 });
  check('I5 旧 slug 与规范 key 合并计数', world._invCount(sess, 'p1|common') === 5, sess.inventory);
  world._invSet(sess, 'p1|common', 5);
  check('I5 写回时只保留规范键', sess.inventory['p1|common'] === 5 && !sess.inventory['basic|common'], sess.inventory);
  sess.taken = Object.create(null);
  world._takenAdd(sess, 'p1|common', 80);
  const clean = sanitizeState(world.serializeSession(id).state);
  check('I2 80 张待装备台账完整序列化', clean.taken['p1|common'] === 80, clean.taken);

  // I3：成功拾取只经权威库存入口并标记会话待落库。
  player.x = 0; player.y = 0;
  world._dropClaims = new Map([[9, { key: 'p1|common', x: 0, y: 0, owner: id, expTick: 10 }]]);
  world._dropClaimSweepIt = null;
  let dirties = 0;
  world.markDirty = (sid) => { if (sid === id) dirties++; };
  const pickup = world.pickup([9], id);
  const duplicatePickup = world.pickup([9], id);
  check('I3 成功拾取增加库存且标脏', pickup && pickup.picked === 1
    && pickup.pickedIds.includes(9) && dirties === 1, { pickup, dirties });
  check('D3 丢失回执重试只确认、不重复增加库存', duplicatePickup && duplicatePickup.picked === 0
    && duplicatePickup.alreadyPickedIds.includes(9) && world._invCount(sess, 'p1|common') === 6,
    { duplicatePickup, count: world._invCount(sess, 'p1|common') });

  // D3：过远的认领保留为可重试状态；移动到有效距离内再认领。
  world._dropClaims = new Map([[10, { key: 'p1|common', x: 200, y: 0, owner: id, expTick: 100 }]]);
  player.x = 0;
  const tooFar = world.pickup([10], id);
  player.x = 200;
  const afterMove = world.pickup([10], id);
  check('D3 距离拒绝回执标记可重试且不消费 claim', tooFar && tooFar.picked === 0
    && tooFar.retryableIds.includes(10) && world._dropClaims.has(10), { tooFar });
  check('D3 进入服务端距离后成功领取', afterMove && afterMove.picked === 1
    && afterMove.pickedIds.includes(10), { afterMove });

  // D3：tick 寿命表同时供前后端使用，有限 claim 自动清除，永久 claim 保留。
  const lifeTicks = vm.runInContext('DROP_LIFETIME_TICKS', ctx);
  world.t = 1;
  world._dropClaims = new Map([
    [11, { key: 'p1|common', owner: id, expTick: 24 }],
    [12, { key: 'p1|common', owner: id, expTick: 25 }],
    [13, { key: 'p1|common', owner: id, expTick: 26 }],
    [14, { key: 'p1|common', owner: id, expTick: null }],
  ]);
  world._dropClaimSweepIt = null;
  world.sysDropClaims();
  check('D3 各稀有度寿命以整数 tick 共用定义', lifeTicks.common === 750
    && lifeTicks.unusual === 1500 && lifeTicks.rare === 2250 && lifeTicks.epic === 3000
    && lifeTicks.legendary === 3750 && lifeTicks.mythic === 4500 && lifeTicks.ultra === 5250
    && lifeTicks.super === Infinity && lifeTicks.eternal === Infinity, lifeTicks);
  check('D3 到期边界含等号，清理有限 claim 且保留未到期/永久项',
    !world._dropClaims.has(11) && !world._dropClaims.has(12)
    && world._dropClaims.has(13) && world._dropClaims.has(14), Array.from(world._dropClaims.keys()));

  const originalRollDrops = ctx.rollMobDrops;
  ctx.rollMobDrops = () => [{ slug: 'basic', svg: null, rarity: 'rare', chance: 0.01 }];
  world._cloverExtraDropChance = () => 0;
  world.t = 40 * (1 / 25);
  const rolled = world._rollDrops({ type: { id: 'drop-test' }, rarity: 'common', x: 0, y: 0 }, player, id);
  const rolledRec = rolled && world._dropClaims.get(rolled[0].id);
  check('D3 服务端掷骰登记与发给客户端的稀有度寿命一致', !!rolledRec
    && rolled[0].lifeTicks === lifeTicks.rare && rolledRec.expTick === 40 + lifeTicks.rare,
    { rolled, rolledRec });
  ctx.rollMobDrops = originalRollDrops;

  // I4：容量错误与缺失 epoch 不采信；合法 epoch + take 台账可以正常装备。
  world.accountsEnabled = true;
  world.adminCheck = () => false;
  sess.slotEpoch = 0;
  sess.taken = Object.assign(Object.create(null), { 'p1|common': 1 });
  const wire = (arr) => arr.map((c) => c ? { key: c.type.key, rarity: c.rarity, lunge: c.lunge } : null);
  const main = wire(player.slots), sub = wire(player.subSlots), hold = Array(main.length).fill(false);
  world.syncLoadout(main, hold, id, sub, undefined);
  const missingRejected = player.slots[0] == null && sess.events.some((e) => e.kind === 'slotsAuth' && e.epoch === 0);
  world.syncLoadout(main.slice(0, 5), hold.slice(0, 5), id, sub, 0);
  const oversizedRejected = player.slots.length === 6 && sess.events.some((e) => e.kind === 'profileChanged');
  main[0] = { key: 'p1', rarity: 'common', lunge: 0 };
  world.syncLoadout(main, hold, id, sub, 0);
  check('I4 非法槽位/缺失 epoch 拒绝，合法台账装备可通过', missingRejected && oversizedRejected
    && player.slots[0] && player.slots[0].type.key === 'p1' && !(sess.taken['p1|common'] > 0),
    { missingRejected, oversizedRejected, slot0: player.slots[0] && player.slots[0].type.key, taken: sess.taken });

  // 管理员 /set-level <level>：仅管理员可用；精确设到指定等级、本级经验归零并标脏落库。
  const xpForLevelFn = vm.runInContext('xpForLevel', ctx);
  const beforeLevel = player.level;
  sess.events.length = 0;
  world.adminCheck = () => false;
  world._handleCommand('/set-level 50', 'local', sess);
  const setLevelDenied = player.level === beforeLevel
    && sess.events.some((e) => e.kind === 'sys' && e.text === 'Chat/CommandError/NoPermission');
  world.adminCheck = () => true;
  player.level = 1; player.xp = 5; player.xpNext = xpForLevelFn(1);
  const dirtyBeforeSetLevel = dirties;
  sess.events.length = 0;
  world._handleCommand('/set-level 50', 'local', sess);
  const setLevelOk = player.level === 50 && player.xp === 0 && player.xpNext === xpForLevelFn(50)
    && dirties === dirtyBeforeSetLevel + 1
    && sess.events.some((e) => e.kind === 'sys' && /50/.test(String(e.text)));
  sess.events.length = 0;
  world._handleCommand('/set-level 0', 'local', sess);
  const setLevelBad = player.level === 50
    && sess.events.some((e) => e.kind === 'sys' && /set-level/.test(String(e.text)));
  sess.events.length = 0;
  world._handleCommand('/set-level 300', 'local', sess);
  const setLevelMax = player.level === 300 && player.xp === 0 && player.xpNext === 0;
  world.adminCheck = () => false;
  check('ADM /set-level 仅管理员可用、精确设级且经验归零并标脏',
    setLevelDenied && setLevelOk && setLevelBad && setLevelMax,
    { setLevelDenied, setLevelOk, setLevelBad, setLevelMax, level: player.level, xp: player.xp, xpNext: player.xpNext });

  // T2：Health 立即生效、重复 recompute / 快照先到都不叠乘；视野天赋与装备触角取 Max。
  const pT = new Player();
  pT.baseMaxHp = 100; pT.maxHp = 100; pT.hp = 100;
  pT.talents = { health: 1 };
  pT.recompute();
  const hpOnce = pT.maxHp;
  pT.recompute();
  const hpTwice = pT.maxHp;
  const pRace = new Player();
  pRace.baseMaxHp = 100; pRace.maxHp = 125; pRace.hp = 125; pRace.talentHpMul = 1;
  pRace.talents = { health: 1 }; pRace.recompute();
  const petalTypesT = vm.runInContext('PETAL_TYPES', ctx);
  const antT = petalTypesT.find((t) => t.slug === 'antennae');
  const basicT = petalTypesT.find((t) => t.key === 'p1');
  pT.slots = [{ type: antT, rarity: 'eternal', lunge: 0 }];
  pT.talents = { antennae: 3 };
  pT.recompute();
  const sightMaxEquip = pT.sightBonus;
  pT.slots = [{ type: antT, rarity: 'common', lunge: 0 }];
  pT.recompute();
  const sightMaxTalent = pT.sightBonus;
  const reloadBase = vm.runInContext('petalReloadOf', ctx)({ type: basicT, rarity: 'common' });
  pT.slots = [];
  pT.talents = { reload: 1, luck: 1 };
  pT.recompute(); pT.recompute();
  const reloadT = pT.reloadTimeOf({ type: basicT, rarity: 'common' });
  const luckT = pT.luck;
  const luckAura = world._playerLuck({ luck: 0.1, petals: [] });
  check('T2 Health 立即生效且不叠乘，视野取 Max，Reload/Luck 生效',
    hpOnce === 125 && hpTwice === 125 && pRace.maxHp === 125 && pRace.hp === 125
    && sightMaxEquip === 9 && sightMaxTalent === 1
    && Math.abs(reloadT - reloadBase * 0.9) < 1e-9 && luckT === 0.1 && Math.abs(luckAura - 0.1) < 1e-9,
    { hpOnce, hpTwice, raceMax: pRace.maxHp, sightMaxEquip, sightMaxTalent, reloadBase, reloadT, luckT, luckAura });

  // N1：binary 输入拒绝非有限数与越界分量；会话入口将 JSON Infinity 安全归零。
  const badPacket = Buffer.alloc(14);
  badPacket[0] = 0x02;
  badPacket.writeFloatLE(Infinity, 1);
  badPacket.writeFloatLE(0, 5);
  badPacket[9] = 0;
  badPacket.writeFloatLE(100, 10);
  const validPacket = Buffer.from(badPacket);
  validPacket.writeFloatLE(0.5, 1);
  world.applyInput({ dx: Infinity, dy: 0, mode: 'reach' }, id);
  const invalidInputNeutral = sess.input.dx === 0 && sess.input.dy === 0 && sess.input.mode === 'normal';
  world.applyInput({ dx: 0.5, dy: -0.25, mode: 'reach' }, id);
  check('N1 非有限 binary/JSON 输入拒绝且合法向量保持', binInputDecode(badPacket) === null
    && binInputDecode(validPacket).dx === 0.5 && invalidInputNeutral
    && sess.input.dx === 0.5 && sess.input.dy === -0.25 && sess.input.mode === 'reach', sess.input);

  // C1：召唤物 followEnt 指向主人时图鉴按主人记录。
  const beforeDexDirty = dirties;
  world._dexRecord({ isSummon: true, followEnt: player }, { type: { id: 'unit_mob' }, rarity: 'common' });
  check('C1 followEnt 召唤物击杀归属主人', sess.dex && sess.dex.unit_mob && sess.dex.unit_mob.has('common')
    && dirties === beforeDexDirty + 1, sess.dex && Array.from(sess.dex.unit_mob || []));
}

async function runDropClientTests() {
  const { ctx } = loadWorld();
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/game.js'), 'utf8'), ctx, { filename: 'js/game.js' });
  const Game = vm.runInContext('Game', ctx);
  const applied = [];
  const notices = [];
  ctx.UI = { _applyInventory: (inv) => applied.push(inv) };
  ctx.Chat = { push: (ev) => notices.push(ev.text) };
  const game = Object.create(Game.prototype);
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  const drop = (ids) => ({
    ids: ids.slice(), count: ids.length, picked: true, claimPending: false, fly: 1,
    sx: 12, sy: 34, x: 90, y: 100, _kind: 'drop', exiting: false,
  });

  const partial = drop([31, 32]);
  game.drops = [partial];
  game.net = { request: () => Promise.resolve({
    picked: 1, pickedIds: [31], alreadyPickedIds: [], retryableIds: [32], inventory: { 'p1|common': 1 },
  }) };
  game._requestDropClaim(partial, 0);
  await turn();
  check('D3 客户端部分拾取按 ID 更新背包并恢复未认领部分', partial.ids.length === 1
    && partial.ids[0] === 32 && partial.count === 1 && !partial.picked && !partial.claimPending
    && partial.fly === 0 && partial.needsRearm && applied[0]['p1|common'] === 1 && notices.length === 1,
    { drop: { ids: partial.ids, count: partial.count, fly: partial.fly }, applied, notices });

  let requestCount = 0, inventoryReads = 0;
  const lostAck = drop([43]);
  game.drops = [lostAck];
  game.net = { request: (kind) => {
    if (kind === 'pickup') {
      requestCount++;
      return requestCount === 1 ? Promise.reject(new Error('timeout')) : Promise.resolve({
        picked: 0, pickedIds: [], alreadyPickedIds: [43], retryableIds: [], inventory: { 'p1|common': 2 },
      });
    }
    inventoryReads++;
    return Promise.resolve({ inventory: { 'p1|common': 2 } });
  } };
  game._requestDropClaim(lostAck, 0);
  await turn();
  check('D3 客户端超时后安全重试并识别已确认 tombstone', requestCount === 2
    && lostAck.ids.length === 0 && lostAck.exiting && applied[applied.length - 1]['p1|common'] === 2,
    { requestCount, drop: { ids: lostAck.ids, exiting: lostAck.exiting }, applied });

  requestCount = 0;
  const offline = drop([44]);
  game.drops = [offline];
  game.net = { request: (kind) => {
    if (kind === 'pickup') { requestCount++; return Promise.reject(new Error('offline')); }
    inventoryReads++;
    return Promise.resolve({ inventory: { 'p1|common': 2 } });
  } };
  game._requestDropClaim(offline, 0);
  await turn();
  check('D3 连续网络失败时恢复掉落实体并给出提示、尝试同步库存', requestCount === 2
    && offline.ids[0] === 44 && offline.count === 1 && !offline.claimPending
    && offline.fly === 0 && offline.needsRearm && inventoryReads === 1 && notices.length >= 2,
    { requestCount, inventoryReads, drop: { ids: offline.ids, fly: offline.fly, needsRearm: offline.needsRearm }, notices });

  // 拾取优先填槽：认领回执只把卡记入库存，客户端必须再走 take → 落槽 → loadout 台账。
  const oldUI = ctx.UI;
  const popCalls = [];
  const fillApplied = [];
  ctx.UI = {
    _applyInventory: (inv) => fillApplied.push(inv),
    popSlot: (row, index) => popCalls.push([row, index]),
  };
  const petalTypes = vm.runInContext('PETAL_TYPES', ctx);
  const petalType = petalTypes.find((t) => t.key === 'p1') || petalTypes[0];
  const p2 = { slots: [null, null], subSlots: [null, null], recompute() {} };
  const game2 = Object.create(Game.prototype);
  game2.player = p2;
  game2.renderInventory = () => {};
  const invCalls = [];
  game2.net = { request: (kind, payload) => {
    invCalls.push({ kind, payload });
    if (kind === 'inv' && payload && payload.op === 'take') return Promise.resolve({ inventory: { 'p1|common': 0 } });
    if (kind === 'inv' && payload && payload.op === 'return') return Promise.resolve({ inventory: { 'p1|common': 1 } });
    return Promise.resolve({});
  } };
  const fillOk = await game2.pickupCard(petalType, 'common');
  check('D3 拾取优先填主槽且先走服务端 take 台账',
    fillOk && invCalls[0] && invCalls[0].kind === 'inv' && invCalls[0].payload.op === 'take'
    && p2.slots[0] && p2.slots[0].type.key === petalType.key && p2.slots[0].rarity === 'common'
    && p2.subSlots[0] == null && popCalls.length === 1 && popCalls[0][0] === 'slot' && popCalls[0][1] === 0,
    { fillOk, invCalls, slot0: p2.slots[0], popCalls });

  // 整条掉落认领回执链路：新确认的掉落自动填槽；重复回执不会重复取卡。
  const p3 = { slots: [null, null], subSlots: [null, null], recompute() {} };
  const game3 = Object.create(Game.prototype);
  game3.player = p3;
  game3.renderInventory = () => {};
  const claimCalls = [];
  game3.net = { request: (kind, payload) => {
    claimCalls.push({ kind, payload });
    if (kind === 'pickup') return Promise.resolve({
      picked: 1, pickedIds: [101], alreadyPickedIds: [], retryableIds: [], inventory: { 'p1|common': 1 },
    });
    if (kind === 'inv' && payload && payload.op === 'take') return Promise.resolve({ inventory: { 'p1|common': 0 } });
    return Promise.resolve({});
  } };
  const autoDrop = Object.assign(drop([101]), {
    slug: petalType.slug || 'p1', svg: petalType.svg, rarity: 'common', petalType,
  });
  game3._requestDropClaim(autoDrop, 0);
  for (let i = 0; i < 4; i++) await turn();
  const takeCount1 = claimCalls.filter((c) => c.kind === 'inv' && c.payload.op === 'take').length;
  game3._autoFillPicked(autoDrop, [101]);
  await turn();
  const takeCount2 = claimCalls.filter((c) => c.kind === 'inv' && c.payload.op === 'take').length;
  check('D3 掉落认领后自动优先填槽且同一掉落不重复取卡',
    p3.slots[0] && p3.slots[0].type.key === petalType.key && takeCount1 === 1 && takeCount2 === 1
    && popCalls.some((c) => c[0] === 'slot' && c[1] === 0),
    { slot0: p3.slots[0], takeCount1, takeCount2, claimCalls, popCalls });

  // 视野滚轮：带惯性，积分超出 0/1 边界直接截停（不提前吸附/不反弹）。
  const gView = Object.create(Game.prototype);
  gView.player = { sightBonus: 1 };
  gView._viewT = 1; gView._viewVel = 0; gView._viewSightMax = 1;
  gView._wheelViewImpulse(-100, 0);
  const wheelV0 = gView._viewVel;
  let sawMid = false;
  for (let i = 0; i < 180 && gView._viewT > 0; i++) {
    if (i > 0 && i % 24 === 0) gView._wheelViewImpulse(-100, 0);
    gView._tickViewAdjust(1 / 60);
    if (gView._viewT > 0 && gView._viewT < 1 && gView._viewVel < 0) sawMid = true;
  }
  const hitMin = gView._viewT === 0 && gView._viewVel === 0;
  gView._wheelViewImpulse(-100, 0);
  const wallMin = gView._viewT === 0 && gView._viewVel === 0;
  gView._viewT = 0; gView._viewVel = 0;
  gView._wheelViewImpulse(100, 0);
  gView._tickViewAdjust(1 / 60);
  const movingBack = gView._viewT > 0 && gView._viewT < 1 && gView._viewVel > 0;
  check('视野滚轮带惯性且超出边界直接截停',
    wheelV0 < 0 && sawMid && hitMin && wallMin && movingBack,
    { wheelV0, sawMid, hitMin, wallMin, movingBack, t: gView._viewT, v: gView._viewVel });

  // 死亡时即使玩家已标记 dead，hurt 事件仍应触发抖屏。
  const handlers = vm.runInContext('EVT_HANDLERS', ctx);
  const deadShakeCtx = { player: { dead: true }, shake: 0 };
  handlers.hurt.call(deadShakeCtx, { ux: 0, uy: 0, total: 0, shake: true });
  check('死亡 hurt 事件仍触发抖屏', deadShakeCtx.shake > 0, deadShakeCtx.shake);
  ctx.UI = oldUI;
}

function runIdentityStoreTests() {
  const store = new AccountStore(':memory:').open({});
  const guest = () => store.createGuest();
  check('S1 新库不会创建隐藏的 id=1 管理员', !store.get(1), store.get(1));
  const first = guest(), second = guest();
  store.bindKey(newKey(), first.id, 'test');
  const oldId = first.id, oldUid = first.uid;
  store.remove(first.id);
  const third = guest();
  check('S1 删除账户后内部 id 与展示 uid 均不复用', third.id > second.id && third.uid !== oldUid,
    { oldId, oldUid, second: { id: second.id, uid: second.uid }, third: { id: third.id, uid: third.uid } });

  const linked = guest(), linkKey = newKey();
  store.bindKey(linkKey, linked.id, 'test');
  store.bindSubject('github', 'github:stable-test', linked.id, { name: 'test' });
  const linkedId = linked.id;
  store.remove(linked.id);
  check('S1 删除账户原子清除 key 与 OAuth 关联', !store.accountByKey(linkKey)
    && !store.accountBySubject('github', 'github:stable-test'), { linkedId });

  const rollbackAcc = guest(), rollbackKey = newKey(), rollbackOwner = guest();
  store.bindKey(rollbackKey, rollbackAcc.id, 'test');
  store.bindSubject('github', 'github:rollback-test', rollbackAcc.id, {});
  const rollbackGuild = store.createGuild('Rollback', 'RG', rollbackAcc.id).guild;
  const requestGuild = store.createGuild('Request Guild', 'RQ', rollbackOwner.id).guild;
  const requestApplicant = guest();
  store.guildRequest(requestGuild.id, requestApplicant.id);
  store.db.exec('CREATE TRIGGER reject_test_account_delete BEFORE DELETE ON accounts '
    + 'WHEN OLD.id = ' + Number(rollbackAcc.id) + " BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
  let removeFailed = false;
  try { store.remove(rollbackAcc.id); } catch (e) { removeFailed = true; }
  store.db.exec('DROP TRIGGER reject_test_account_delete');
  check('S1 删除中途失败时账户、key、OAuth 与会长关系均回滚', removeFailed
    && !!store.get(rollbackAcc.id) && store.accountByKey(rollbackKey).id === rollbackAcc.id
    && !!store.accountBySubject('github', 'github:rollback-test')
    && store.guildRow(rollbackGuild.id).leaderId === rollbackAcc.id,
    { removeFailed, rollbackAcc: store.get(rollbackAcc.id), rollbackGuild: store.guildRow(rollbackGuild.id) });

  store.db.exec('CREATE TRIGGER reject_test_applicant_delete BEFORE DELETE ON accounts '
    + 'WHEN OLD.id = ' + Number(requestApplicant.id) + " BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
  let applicantRemoveFailed = false;
  try { store.remove(requestApplicant.id); } catch (e) { applicantRemoveFailed = true; }
  store.db.exec('DROP TRIGGER reject_test_applicant_delete');
  const rollbackRequests = store.guildRequests(requestGuild.id);
  check('S1 删除申请人失败时申请记录随事务回滚', applicantRemoveFailed
    && !!store.get(requestApplicant.id) && rollbackRequests.some((r) => r.id === requestApplicant.id),
    { applicantRemoveFailed, rollbackRequests });
  check('S1 删除历史 id=1 不再被隐藏 root 保护', store.remove(1).error === 'not_found', store.get(1));

  const leader = guest(), member = guest(), applicant = guest();
  const guild = store.createGuild('Identity', 'IG', leader.id).guild;
  store.addGuildMember(guild.id, member.id);
  store.guildRequest(guild.id, applicant.id);
  store.remove(leader.id);
  const promoted = store.guildRow(guild.id);
  store.remove(applicant.id);
  check('S1 删除会长时交接并清理申请引用', promoted && promoted.leaderId === member.id
    && store.guildRequests(guild.id).length === 0, { promoted, requests: store.guildRequests(guild.id) });
  store.remove(member.id);
  check('S1 删除最后成员时解散公会', !store.guildRow(guild.id), guild.id);

  const logoutAcc = guest(), logoutKey = newKey();
  store.bindKey(logoutKey, logoutAcc.id, 'test');
  const logoutResult = store.logout(logoutKey);
  check('S1 游客最后一枚 key 退出后原子回收账户', logoutResult.deletedId === logoutAcc.id
    && !store.get(logoutAcc.id) && !store.accountByKey(logoutKey), logoutResult);

  const fromGuest = guest(), target = guest(), migrateKey = newKey();
  store.bindKey(migrateKey, fromGuest.id, 'test');
  const fromId = fromGuest.id;
  const attached = store.attachKeyToAccount(migrateKey, target.id, 'test');
  check('S1 attach 事务迁移 key 并清理空游客', attached.ok && attached.deletedId === fromId
    && store.accountByKey(migrateKey).id === target.id && !store.get(fromId), attached);

  const keep = guest(), drop = guest(), guildMate = guest();
  store.bindSubject('github', 'github:merge-keep', keep.id, {});
  store.bindSubject('cpoauth', 'cp:merge-drop', drop.id, {});
  const mergeGuild = store.createGuild('Merge Guild', 'MG', keep.id).guild;
  store.addGuildMember(mergeGuild.id, drop.id);
  store.addGuildMember(mergeGuild.id, guildMate.id);
  const merged = store.mergeAccounts(keep.id, drop.id);
  check('S1 合并保留不同平台绑定及相同公会成员关系', merged.ok
    && store.linksOf(keep.id).length === 2 && store.guildRow(mergeGuild.id).count === 2
    && store.guildOf(keep.id).id === mergeGuild.id && !store.get(drop.id), merged);

  const c1 = guest(), c2 = guest();
  store.bindSubject('github', 'github:conflict-a', c1.id, {});
  store.bindSubject('github', 'github:conflict-b', c2.id, {});
  const providerConflict = store.mergeAccounts(c1.id, c2.id);
  check('S1 同平台不同 OAuth 身份的合并 fail closed', !providerConflict.ok
    && providerConflict.error === 'provider_conflict' && !!store.get(c2.id), providerConflict);

  const guildA = guest(), guildB = guest();
  const guildArow = store.createGuild('Merge A', 'MA', guildA.id).guild;
  store.createGuild('Merge B', 'MB', guildB.id);
  const guildConflict = store.mergeAccounts(guildA.id, guildB.id);
  check('S1 不同公会账户合并 fail closed', !guildConflict.ok
    && guildConflict.error === 'guild_conflict' && !!store.get(guildA.id) && !!store.get(guildB.id)
    && store.guildOf(guildA.id).id === guildArow.id, guildConflict);

  const ids = [guest(), guest(), guest()];
  const internal = ids[0], numericUid = ids[1];
  store._q('UPDATE accounts SET uid = ? WHERE id = ?').run(String(internal.id), numericUid.id);
  const bare = new AccountApi({ store, adminIds: () => new Set([internal.id]), log: () => {} });
  const explicitId = new AccountApi({ store, adminIds: () => new Set(['id:' + internal.id]), log: () => {} });
  const explicitUid = new AccountApi({ store, adminIds: () => new Set(['uid:' + internal.id]), log: () => {} });
  check('S1 裸数字身份歧义 fail closed，id:/uid: 明确映射', !bare.isAdminId(internal.id)
    && !bare.isAdminId(numericUid.id) && explicitId.isAdminId(internal.id)
    && explicitUid.isAdminId(numericUid.id), { internal: internal.id, numericUid: numericUid.id });
  const duplicateUidA = guest(), duplicateUidB = guest();
  store._q('UPDATE accounts SET uid = ? WHERE id IN (?, ?)').run('dupe', duplicateUidA.id, duplicateUidB.id);
  const duplicateUidAdmin = new AccountApi({ store, adminIds: () => new Set(['uid:dupe']), log: () => {} });
  check('S1 重复展示 UID 不会任取一账户授权', !duplicateUidAdmin.isAdminId(duplicateUidA.id)
    && !duplicateUidAdmin.isAdminId(duplicateUidB.id), { duplicateUidA: duplicateUidA.id, duplicateUidB: duplicateUidB.id });
  const retiredId = guest().id;
  const retiredAdmin = new AccountApi({ store, adminIds: () => new Set([retiredId]), log: () => {} });
  store.remove(retiredId);
  check('S1 已删除的配置 ID 不再被判定为管理员', !retiredAdmin.isAdminId(retiredId), retiredId);
  bare.close(); explicitId.close(); explicitUid.close(); duplicateUidAdmin.close(); retiredAdmin.close();
  store.close();

  fs.writeFileSync(CFG, JSON.stringify({ adminIds: [42, 'id:42', 'uid:7', 'g3'] }), 'utf8');
  const parsed = loadConfig({ root: ROOT, file: CFG }).adminIds;
  check('S1 配置解析支持内部 id、数字 uid 与 gN 明确写法', parsed.includes(42)
    && parsed.includes('id:42') && parsed.includes('uid:7') && parsed.includes('g3'), parsed);
}

function makeMaskedFrame(opcode, payload, fin) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
  const n = data.length;
  let head;
  if (n < 126) {
    head = Buffer.alloc(2); head[1] = 0x80 | n;
  } else if (n < 65536) {
    head = Buffer.alloc(4); head[1] = 0x80 | 126; head.writeUInt16BE(n, 2);
  } else {
    head = Buffer.alloc(10); head[1] = 0x80 | 127; head.writeUInt32BE(0, 2); head.writeUInt32BE(n, 6);
  }
  head[0] = (fin === false ? 0 : 0x80) | opcode;
  const mask = Buffer.from([3, 7, 11, 19]);
  const out = Buffer.alloc(n);
  for (let i = 0; i < n; i++) out[i] = data[i] ^ mask[i & 3];
  return Buffer.concat([head, mask, out]);
}

function makeUnmaskedFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
  if (data.length >= 126) throw new Error('test frame too large');
  return Buffer.concat([Buffer.from([0x80 | opcode, data.length]), data]);
}

function runWebSocketParserTests() {
  class FakeSocket extends EventEmitter {
    constructor() { super(); this.destroyed = false; this.writableLength = 0; this.writes = []; }
    setNoDelay() {}
    write(frame) { this.writes.push(Buffer.from(frame)); return true; }
    end() { this.ended = true; }
    destroy() { this.destroyed = true; this.emit('close'); }
  }
  const connect = () => { const socket = new FakeSocket(); return { socket, conn: new WSConn(socket) }; };
  const valid = connect(), got = [];
  valid.conn.onmessage = (m) => got.push(m);
  valid.socket.emit('data', makeMaskedFrame(0x1, 'hello', false));
  valid.socket.emit('data', makeMaskedFrame(0x0, ' world', true));
  valid.socket.emit('data', makeMaskedFrame(0x9, 'ping', true));
  check('S2 合法分片消息组帧并响应 ping', got.length === 1 && got[0] === 'hello world'
    && valid.socket.writes.some((f) => (f[0] & 0x0f) === 0xA), { got, writes: valid.socket.writes.length });

  const unmasked = connect();
  unmasked.socket.emit('data', makeUnmaskedFrame(0x1, 'x'));
  const unmaskedCode = unmasked.socket.writes[0] && unmasked.socket.writes[0].readUInt16BE(2);
  check('S2 拒绝未掩码客户端帧', unmasked.conn.closed && unmaskedCode === 1002, unmaskedCode);

  const orphan = connect();
  orphan.socket.emit('data', makeMaskedFrame(0x0, 'x', true));
  check('S2 拒绝无前置数据帧的 continuation', orphan.conn.closed, orphan.socket.writes[0]);

  const many = connect();
  many.socket.emit('data', makeMaskedFrame(0x1, '', false));
  for (let i = 0; i < 64 && !many.conn.closed; i++) many.socket.emit('data', makeMaskedFrame(0x0, '', i === 63));
  const manyCode = many.socket.writes[0] && many.socket.writes[0].readUInt16BE(2);
  check('S2 限制分片数量', many.conn.closed && manyCode === 1009, manyCode);

  const oversize = connect();
  const block = Buffer.alloc(60000, 65);
  oversize.socket.emit('data', makeMaskedFrame(0x1, block, false));
  for (let i = 0; i < 4 && !oversize.conn.closed; i++) oversize.socket.emit('data', makeMaskedFrame(0x0, block, i === 3));
  const oversizeCode = oversize.socket.writes[0] && oversize.socket.writes[0].readUInt16BE(2);
  check('S2 限制分片累计消息字节', oversize.conn.closed && oversizeCode === 1009, oversizeCode);

  const badOpcode = connect();
  badOpcode.socket.emit('data', makeMaskedFrame(0x3, 'x', true));
  const opcodeCode = badOpcode.socket.writes[0] && badOpcode.socket.writes[0].readUInt16BE(2);
  check('S2 拒绝保留 opcode', badOpcode.conn.closed && opcodeCode === 1002, opcodeCode);

  const slow = connect();
  slow.socket.writableLength = 2 * 1024 * 1024;
  slow.conn.send({ t: 'snap', snap: {} });
  check('S2 慢消费者发送队列超预算时关闭连接', slow.conn.closed && slow.socket.destroyed,
    { closed: slow.conn.closed, destroyed: slow.socket.destroyed });

  const byteFlood = connect();
  byteFlood.socket.emit('data', Buffer.alloc(512 * 1024 + 1));
  const byteCode = byteFlood.socket.writes[0] && byteFlood.socket.writes[0].readUInt16BE(2);
  check('S2 原始入站字节超突发预算时关闭连接', byteFlood.conn.closed && byteCode === 1008, byteCode);

  const frameFlood = connect();
  const tinyPing = makeMaskedFrame(0x9, '');
  for (let i = 0; i < 300 && !frameFlood.conn.closed; i++) frameFlood.socket.emit('data', tinyPing);
  const frameCode = frameFlood.socket.writes[frameFlood.socket.writes.length - 1]
    && frameFlood.socket.writes[frameFlood.socket.writes.length - 1].readUInt16BE(2);
  check('S2 空控制帧洪泛受帧数预算限制', frameFlood.conn.closed && frameCode === 1008, frameCode);

  const closeReason = connect();
  closeReason.conn.close(1008, '😀'.repeat(40));
  const closeFrame = closeReason.socket.writes[0];
  let closeText = '', closeUtf8Ok = false;
  if (closeFrame) {
    try { closeText = new TextDecoder('utf-8', { fatal: true }).decode(closeFrame.subarray(4)); closeUtf8Ok = true; }
    catch (e) { closeUtf8Ok = false; }
  }
  check('S2 close reason 按 UTF-8 字符边界截断', closeUtf8Ok
    && closeFrame.readUInt16BE(2) === 1008 && closeText === '😀'.repeat(30)
    && closeFrame.length <= 127, { closeText, closeLength: closeFrame && closeFrame.length });
}

async function api(p, body, opts) {
  const o = opts || {};
  const headers = Object.assign({ 'Content-Type': 'application/json' }, o.headers || {});
  const r = await fetch(BASE + p, { method: 'POST', headers, body: JSON.stringify(body) });
  let j = null;
  try { j = await r.json(); } catch (e) { j = null; }
  return { status: r.status, body: j };
}

// 微软登录链路（整改后的形状）：
//   POST /api/ms/start {key}  -> 200 {url} + Set-Cookie: florr_oauth_tx=<独立随机秘密>
//   GET  /api/ms/callback?state=...&email=...  【必须带上面那枚 Cookie】
//   -> 302 回首页
// 注意两点（都是安全整改的产物，测试必须跟上，否则会误判成"登录坏了"）：
//   ① start 不再接受 GET：key 是长期凭证，不能出现在 URL 里；
//   ② 回调必须带浏览器绑定 Cookie —— 值不等于 state 里的 tx（那是公开的），
//      所以要原样转发 Set-Cookie，不能自己拼。
async function msBind(key, email) {
  const startRes = await fetch(BASE + '/api/ms/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key }),
    redirect: 'manual',
  });
  let body = {};
  try { body = await startRes.json(); } catch (e) { body = {}; }
  const loc = body.url || '';
  const sp = new URL(loc, BASE).searchParams;
  const state = sp.get('state') || '';
  // 取 Set-Cookie 里的 name=value（fetch 在 Node 里用 getSetCookie() 拿数组）
  const rawCookies = (typeof startRes.headers.getSetCookie === 'function')
    ? startRes.headers.getSetCookie()
    : [startRes.headers.get('set-cookie') || ''];
  const cookie = rawCookies.map((c) => String(c || '').split(';')[0]).filter(Boolean).join('; ');
  const cb = await fetch(BASE + '/api/ms/callback?state=' + encodeURIComponent(state)
    + '&email=' + encodeURIComponent(email), {
    redirect: 'manual',
    headers: cookie ? { Cookie: cookie } : {},
  });
  return { start: startRes.status, loc, callback: cb.status, to: cb.headers.get('location') || '' };
}

async function get(p) {
  const r = await fetch(BASE + p, { redirect: 'manual' });
  let text = '';
  try { text = await r.text(); } catch (e) { /* ignore */ }
  return { status: r.status, headers: r.headers, text };
}

async function waitUp(ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(BASE + '/api/auth', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"key":"x"}',
      });
      if (r.status) return true;
    } catch (e) { /* 还没起来 */ }
    await sleep(300);
  }
  return false;
}

// 极简 WS 客户端：可自定义 join 载荷，收集下行事件
function connect(joinPayload) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WSURL);
    const pending = new Map();
    const events = [];
    let nextId = 1;
    let joined = null;
    const recordEvent = (ev) => {
      if (!ev) return;
      if (ev.kind === 'slotsAuth' && joined && Number.isSafeInteger(ev.epoch)) joined.slotEpoch = ev.epoch;
      events.push(ev);
    };
    const c = {
      ws,
      events,
      req(kind, payload) {
        const id = nextId++;
        return new Promise((res, rej) => {
          pending.set(id, { res, rej });
          ws.send(JSON.stringify({ t: 'req', id, kind, payload }));
          setTimeout(() => { if (pending.delete(id)) rej(new Error('timeout ' + kind)); }, 6000);
        });
      },
      send(msg) { ws.send(JSON.stringify(msg)); },
      close() { try { ws.close(); } catch (e) { /* ignore */ } },
      joined: () => joined,
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return;      // 二进制快照（只在申请 bin:1 时发）
      const m = JSON.parse(e.data.replace(/^\uFEFF/, ''));
      if (m.t === 'joined') { joined = m; resolve(c); return; }
      // 事件随快照同帧下发（snap.evs），单独的 evt 帧只在少数路径出现
      if (m.t === 'snap' && m.snap && m.snap.evs) {
        m.snap.evs.forEach(recordEvent);
      }
      if (m.t === 'evt') { (m.evs || [m.ev]).forEach(recordEvent); return; }
      if (m.t === 'ack' && pending.has(m.id)) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (m.ok) p.res(m.value); else p.rej(new Error(m.error || 'req failed'));
      }
    };
    ws.onerror = () => reject(new Error('ws error'));
    ws.onopen = () => ws.send(JSON.stringify(joinPayload));
  });
}

async function main() {
  runRefactorModuleTests();
  await runDropClientTests();
  runIdentityStoreTests();
  runWebSocketParserTests();
  // 子进程日志写【文件】而不是管道：这个仓库的脚本常在受限沙箱里跑，
  // 而 Windows 沙箱下 Node 用 pipe stdio 起子进程会 EPERM（开不出命名管道）。
  const logFd = fs.openSync(LOGFILE, 'a');
  // 一开始【没有任何管理员】：第 7 段证明「不在名单里就不是管理员」，
  // 再把账户号写进配置证明热读生效（不用重启）。
  writeCfg([]);
  // --oauth-dev：不联外网，用本站的模拟授权页把「绑定微软账号」整条链路跑通
  srv = spawn(process.execPath, ['server.js', '--port', String(PORT), '--db', DB,
    '--config', CFG, '--oauth-dev', '--no-restart'],
  { cwd: ROOT, stdio: ['ignore', logFd, logFd] });
  const pumpLog = setInterval(() => {
    try { log = fs.readFileSync(LOGFILE, 'utf8'); } catch (e) { /* 还没写出来 */ }
  }, 200);
  srv.on('exit', () => clearInterval(pumpLog));
  if (!await waitUp(90000)) throw new Error('服务器没起来：\n' + log);

  // ---------- 1) 静态托管不得泄露数据库与源码 ----------
  const dbGet = await get('/data/online.db');
  check('GET /data/online.db 被拒', dbGet.status === 403, dbGet.status);
  const walGet = await get('/data/online.db-wal');
  check('GET /data/online.db-wal 被拒', walGet.status === 403, walGet.status);
  const devGet = await get('/dev/_test_security.js');
  check('GET /dev/ 下的脚本被拒', devGet.status === 403, devGet.status);
  const gitGet = await get('/.git/config');
  check('GET /.git/config 被拒', gitGet.status === 403, gitGet.status);
  const srvGet = await get('/server/db.js');
  check('GET /server/db.js 被拒', srvGet.status === 403, srvGet.status);
  const idx = await get('/');
  check('GET / 正常', idx.status === 200, idx.status);
  check('首页带 CSP', /default-src 'self'/.test(String(idx.headers.get('content-security-policy') || '')),
    idx.headers.get('content-security-policy'));
  check('首页带 X-Frame-Options: DENY', idx.headers.get('x-frame-options') === 'DENY',
    idx.headers.get('x-frame-options'));
  check('首页带 nosniff', idx.headers.get('x-content-type-options') === 'nosniff',
    idx.headers.get('x-content-type-options'));
  const asset = await get('/js/util.js');
  check('正常静态资源仍可访问', asset.status === 200, asset.status);

  // ---------- 2) API 入口校验 ----------
  const wrongType = await fetch(BASE + '/api/auth', {
    method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{"key":"aaaaaaaaaaaaaaaa"}',
  });
  check('非 JSON Content-Type 被拒', wrongType.status === 415, wrongType.status);
  const evilOrigin = await api('/api/auth', { key: newKey() }, { headers: { Origin: 'http://evil.example' } });
  check('跨站 Origin 被拒', evilOrigin.status === 403, evilOrigin.status);
  const sameOrigin = await api('/api/auth', { key: newKey() },
    { headers: { Origin: BASE } });
  check('同源 Origin 放行', sameOrigin.status === 200 && sameOrigin.body.ok, sameOrigin.status);
  const oldLogin = await api('/api/login', { key: newKey(), name: 'x', password: 'y' });
  check('密码登录接口已删除（官方口径没有密码）', oldLogin.status === 404, oldLogin.status);
  const oldReg = await api('/api/register', { key: newKey(), name: 'x', password: 'y' });
  check('注册接口已删除', oldReg.status === 404, oldReg.status);

  // ---------- 3) 会话凭证（重连不能只靠自增 id） ----------
  const keyA = newKey();
  const authA = await api('/api/auth', { key: keyA });
  const accA = authA.body.account;
  const a = await connect({ t: 'join', key: keyA, name: 'Tester' });
  const sid = a.joined().id;
  const rt = a.joined().rt;
  check('入服下发会话凭证', typeof rt === 'string' && rt.length >= 16, rt);
  a.close();
  await sleep(300);

  // 用【别人的 key】来猜：sid 与串错的凭证两条校验都必须挡住。
  const badResume = await connect({ t: 'join', key: newKey(), resume: sid, rt: 'x'.repeat(24) });
  check('他人拿着 id + 假凭证不能接回原会话', badResume.joined().resumed === false && badResume.joined().id !== sid,
    badResume.joined());
  badResume.close();
  await sleep(150);

  const goodResume = await connect({ t: 'join', key: keyA, resume: sid, rt });
  check('凭证正确的 resume 能接回原会话', goodResume.joined().resumed === true && goodResume.joined().id === sid,
    goodResume.joined());
  check('重连后凭证已轮换', goodResume.joined().rt && goodResume.joined().rt !== rt, goodResume.joined().rt);
  goodResume.close();
  await sleep(100);

  // ---------- 4) 聊天长度上限（超长消息不广播） ----------
  const b = await connect({ t: 'join', key: newKey(), name: 'Listener' });
  let a2 = await connect({ t: 'join', key: keyA, name: 'Tester' });
  a2.send({ t: 'chat', channel: 'local', text: 'x'.repeat(5000) });
  await sleep(400);
  const gotLong = b.events.some((e) => e.kind === 'chat' && typeof e.text === 'string' && e.text.length > 200);
  check('超长聊天不会广播出去', !gotLong, b.events.filter((e) => e.kind === 'chat').length);
  a2.send({ t: 'chat', channel: 'local', text: 'hello' });
  await sleep(400);
  check('正常聊天照常送达', b.events.some((e) => e.kind === 'chat' && e.text === 'hello'), b.events.length);

  // ---------- 5) 装备归属：凭空装备被拒，正常取卡后能装 ----------
  const before = await a2.req('profile');
  const beforeSlots = (before.state.slots || []).map((c) => (c ? c.key + '|' + c.rarity : null));
  const baseKey = (before.state.slots[0] && before.state.slots[0].key) || 'p1';
  const cheat = (before.state.slots || []).slice();
  cheat[0] = { key: baseKey, rarity: 'eternal' };
  a2.send({ t: 'loadout', slots: cheat, slotEpoch: a2.joined().slotEpoch });
  await sleep(400);
  const afterCheat = await a2.req('profile');
  const cheatSlots = (afterCheat.state.slots || []).map((c) => (c ? c.key + '|' + c.rarity : null));
  check('凭空装备 eternal 被拒（装备未变）',
    JSON.stringify(cheatSlots) === JSON.stringify(beforeSlots), { beforeSlots, cheatSlots });

  // ---------- 6) 微软账号：绑定 -> 换设备登录 -> 接回同一份存档 ----------
  const bind1 = await msBind(keyA, 'flower@example.com');
  // start 现在是 POST -> 200 {url}（不再是 302），URL 里指向 mock/授权页
  check('绑定：POST /api/ms/start 返回授权地址', bind1.start === 200 && /\/api\/ms\/(mock|callback)/.test(bind1.loc), bind1);
  check('绑定：回调 302 回首页并带 ms=bind', bind1.callback === 302 && /ms=bind/.test(bind1.to), bind1);
  const afterBind = await api('/api/auth', { key: keyA });
  check('绑定后同一枚 key 还是同一个账户', afterBind.body.account.id === accA.id, afterBind.body.account.id);
  check('绑定信息进了摘要（UI 靠它显示已绑定）',
    Array.isArray(afterBind.body.account.links) && afterBind.body.account.links.some((l) => l.provider === 'microsoft'),
    afterBind.body.account.links);

  // 换一台「设备」（新 key）用同一个微软账号登录 -> 应该接到 accA 那份存档
  const keyB = newKey();
  await api('/api/auth', { key: keyB });
  const bind2 = await msBind(keyB, 'flower@example.com');
  check('登录：同一个微软账号回调 ms=login', bind2.callback === 302 && /ms=login/.test(bind2.to), bind2);
  const devB = await api('/api/auth', { key: keyB });
  check('换设备登录后指向同一份存档', devB.body.account.id === accA.id, devB.body.account.id);

  // 绑定/登录都会 kickKey（身份变了，服务端会断开拿着这枚 key 的连接），
  // 真实客户端是整页跳转后重新入服 —— 测试这里同样重连一次。
  a2.close();
  await sleep(150);
  a2 = await connect({ t: 'join', key: keyA, name: 'Tester' });

  // ---------- 7) 管理员：只认 config.json 的 adminIds（账户号） ----------
  // 不看微软邮箱 / oid / 名字：绑定过微软账号也不会自动变成管理员，必须是账户号在名单里。
  const keyAdm = newKey();
  const admAuth0 = await api('/api/auth', { key: keyAdm });
  const admId = admAuth0.body.account.id;
  await msBind(keyAdm, 'owner@example.com');
  const admPlain = await api('/api/auth', { key: keyAdm });
  check('绑了微软账号但账户号不在 adminIds 里 -> 不是管理员',
    !(admPlain.body.account && admPlain.body.account.isAdmin), admPlain.body.account);
  const admDeny = await api('/api/admin/get', { key: keyAdm, id: accA.id });
  check('非管理员调管理接口被拒', admDeny.status === 403, admDeny.status);
  // 写进配置（热读，不重启）-> 立刻是管理员
  writeCfg([admId]);
  const adm = await api('/api/auth', { key: keyAdm });
  check('adminIds 里的账户号 = 管理员（配置热读，不用重启）',
    !!(adm.body.account && adm.body.account.isAdmin), adm.body.account);
  const keyCoAdmin = newKey(), coAdminAuth = await api('/api/auth', { key: keyCoAdmin });
  const coAdminId = coAdminAuth.body.account.id;
  const peerAdminKey = newKey(), peerAdminAuth = await api('/api/auth', { key: peerAdminKey });
  const peerAdminId = peerAdminAuth.body.account.id;
  writeCfg([admId, coAdminId, peerAdminId]);
  const coAdminRefresh = await api('/api/auth', { key: keyCoAdmin });
  check('配置中的第二位管理员同样获得管理权限',
    !!(coAdminRefresh.body.account && coAdminRefresh.body.account.isAdmin), coAdminRefresh.body.account);
  const coAdminBanPeer = await api('/api/admin/ban', { key: keyCoAdmin, id: admId, perm: true });
  check('配置管理员可封禁其他配置管理员', coAdminBanPeer.status === 200 && coAdminBanPeer.body.ok, coAdminBanPeer.body);
  const ownerUnbanPeer = await api('/api/admin/unban', { key: keyAdm, id: admId });
  check('其他配置管理员可解禁管理员账户', ownerUnbanPeer.status === 200 && ownerUnbanPeer.body.ok, ownerUnbanPeer.body);
  const removePeer = await api('/api/admin/remove', { key: keyCoAdmin, id: peerAdminId });
  const peerAfterRemoval = await api('/api/auth', { key: peerAdminKey });
  check('配置管理员可删除其他管理员账户且旧 key 不继承权限', removePeer.status === 200
    && removePeer.body.ok && peerAfterRemoval.body.account.id !== peerAdminId
    && !peerAfterRemoval.body.account.isAdmin,
    { status: removePeer.status, removedId: peerAdminId, replacement: peerAfterRemoval.body.account });
  // 从名单里删掉 -> 管理接口立刻拒绝（现判，不读库里的旧标记）
  writeCfg([]);
  const admDrop = await api('/api/admin/get', { key: keyAdm, id: accA.id });
  check('从 adminIds 移出后立刻失去管理员权限', admDrop.status === 403, admDrop.status);
  writeCfg([admId]);
  const adminKey = keyAdm;
  const invKey = baseKey + '|common';
  const g0 = await api('/api/admin/inventory', {
    key: adminKey, id: accA.id, op: 'add', petal: baseKey, rarity: 'common', n: 1,
  });
  check('管理员能发卡', g0.status === 200 && g0.body.ok, g0.body);
  await sleep(500);
  const inv0 = await a2.req('inv', { op: 'get' });
  check('管理端发卡进了在线会话的背包', (inv0.inventory[invKey] || 0) >= 1, inv0.inventory);
  if ((inv0.inventory[invKey] || 0) >= 1) {
    await a2.req('inv', { op: 'take', key: invKey, n: 1 });
    const bar = invKey.indexOf('|');
    const slotCard = { key: invKey.slice(0, bar), rarity: invKey.slice(bar + 1) };
    const slots = (afterCheat.state.slots || []).slice();
    slots[slots.length - 1] = slotCard;
    a2.send({ t: 'loadout', slots, slotEpoch: a2.joined().slotEpoch });
    await sleep(400);
    const afterOk = await a2.req('profile');
    const okSlots = (afterOk.state.slots || []).map((c) => (c ? c.key + '|' + c.rarity : null));
    check('取卡后装备同一张卡被接受', okSlots[okSlots.length - 1] === invKey, { okSlots, invKey });
  } else {
    check('取卡后装备同一张卡被接受（跳过：背包为空）', false, inv0.inventory);
  }

  const forge = await a2.req('inv', { op: 'add', key: baseKey + '|eternal', n: 99 }).catch((e) => ({ error: String(e.message) }));
  check('客户端 add 不能凭空造卡', !!(forge && forge.error), forge);
  const invAfterForge = await a2.req('inv', { op: 'get' });
  check('凭空造出来的卡没有进背包', !invAfterForge.inventory[baseKey + '|eternal'], invAfterForge.inventory);

  // ---------- P1) 批量写穿 COMMIT 失败：内存 rev/dirty 不得提前推进 ----------
  await api('/api/admin/inventory', {
    key: adminKey, id: accA.id, op: 'add', petal: baseKey, rarity: 'common', n: 1,
  });
  await sleep(700);
  let faultStore = new AccountStore(DB).open({});
  const beforeFault = faultStore.loadState(accA.id);
  const beforeFaultInv = (beforeFault.state.inventory[invKey] || 0);
  const beforeFaultTaken = (beforeFault.state.taken[invKey] || 0);
  faultStore.db.exec(`
    CREATE TABLE wb_commit_guard (parent_id INTEGER NOT NULL REFERENCES accounts(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TABLE wb_fail_control (enabled INTEGER NOT NULL);
    INSERT INTO wb_fail_control(enabled) VALUES(1);
    CREATE TRIGGER wb_fail_flush AFTER UPDATE OF data ON accounts
      WHEN NEW.id = ${Number(accA.id)} AND (SELECT enabled FROM wb_fail_control LIMIT 1) = 1
    BEGIN INSERT INTO wb_commit_guard(parent_id) VALUES(-999); END;
  `);
  faultStore.close();
  const faultTake = await a2.req('inv', { op: 'take', key: invKey, n: 1 });
  await sleep(500);
  faultStore = new AccountStore(DB).open({});
  const rolledBack = faultStore.loadState(accA.id);
  check('P1 故障注入使整批 COMMIT 回滚', (rolledBack.state.inventory[invKey] || 0) === beforeFaultInv
    && (rolledBack.state.taken[invKey] || 0) === beforeFaultTaken, { beforeFaultInv, beforeFaultTaken, after: rolledBack.state });
  // 不删触发器/表（跨连接删 schema 会让服务端缓存的语句在边界时刻仍踩到旧触发器）；
  // 只关闭故障开关，让下一次合法写入自然通过。
  faultStore.db.exec('UPDATE wb_fail_control SET enabled = 0;');
  faultStore.close();
  await sleep(1700);
  faultStore = new AccountStore(DB).open({});
  const retried = faultStore.loadState(accA.id);
  check('P1 COMMIT 失败后 dirty 保留并在下一轮重试成功', !!faultTake
    && (retried.state.inventory[invKey] || 0) === beforeFaultInv - 1
    && (retried.state.taken[invKey] || 0) === beforeFaultTaken + 1,
    { beforeFaultInv, beforeFaultTaken, after: retried.state, log: log.slice(-500) });
  faultStore.close();

  // ---------- 8) rev 冲突：库被外部改过 -> 以库为准 ----------
  const ext = new AccountStore(DB).open({});
  const st = ext.loadState(accA.id);
  ext.saveState(accA.id, st.state, 77, st.xp);
  ext.close();
  await a2.req('inv', { op: 'take', key: invKey, n: 1 }).catch(() => null);
  await sleep(600);
  const afterConflict = await a2.req('profile');
  check('库被外部改过后以库为准（等级变成 77）', afterConflict.level === 77, afterConflict.level);
  check('服务端记录了 rev 冲突', /rev 冲突/.test(log), log.slice(-400));

  // ---------- 9) x-forwarded-for 默认不可信 ----------
  const banFake = await api('/api/admin/banip', { key: adminKey, ip: '203.0.113.9' });
  check('管理员能封禁指定 IP', banFake.status === 200 && banFake.body.ok, banFake.body);
  const spoof = await api('/api/auth', { key: newKey() }, { headers: { 'x-forwarded-for': '203.0.113.9' } });
  check('伪造 XFF 不会让被封的 IP 通过（默认不信代理头）', spoof.status === 200 && spoof.body.ok, spoof.status);
  await api('/api/admin/unbanip', { key: adminKey, ip: '203.0.113.9' });

  // ---------- 10) 名字：游客不能改名（名字只在绑定之后取一次） ----------
  const gk1 = newKey();
  const gacc1 = (await api('/api/auth', { key: gk1 })).body.account;
  const rnGuest = await api('/api/rename', { key: gk1, name: 'PetalFan' });
  check('游客不能改名（403 name_guest_locked）',
    rnGuest.status === 403 && rnGuest.body.error === 'name_guest_locked', rnGuest);
  const rnStill = await api('/api/auth', { key: gk1 });
  check('被拒之后名字还是系统发的游客名', rnStill.body.account.name === gacc1.name, rnStill.body.account.name);

  // ---------- 11) 解绑：存档留在本机，但不再跟着微软账号 ----------
  const keyC = newKey();
  await api('/api/auth', { key: keyC });
  await msBind(keyC, 'other@example.com');
  const boundC = await api('/api/auth', { key: keyC });
  check('新账号绑定成功', (boundC.body.account.links || []).length === 1, boundC.body.account.links);
  // 玩家【不能自己解绑】：接口已删除（官方口径：绑定是长期关系，解绑只能管理端做）
  const un = await api('/api/unbind', { key: keyC });
  check('自助解绑接口已删除（404）', un.status === 404, un.status);
  const stillBound = await api('/api/auth', { key: keyC });
  check('调用之后仍然绑着', (stillBound.body.account.links || []).length === 1, stillBound.body.account.links);
  const keyD = newKey();
  await api('/api/auth', { key: keyD });
  const bind4 = await msBind(keyD, 'other@example.com');
  check('同一个微软账号在另一台设备登录 = 接回同一份存档（不是重新绑定）',
    /ms=login/.test(String(bind4.to)) || (await api('/api/auth', { key: keyD })).body.account.id === boundC.body.account.id,
    bind4);

  // ---------- 12) 绑定之后用官方取名画面取一次名字，之后永久 ----------
  const lockKey = newKey();
  const lockAcc = (await api('/api/auth', { key: lockKey })).body.account;
  check('游客阶段名字没锁', lockAcc.nameLocked === false, lockAcc.nameLocked);
  await msBind(lockKey, 'lock@example.com');
  const afterLock = await api('/api/auth', { key: lockKey });
  check('绑定后还能取名（nameLocked 仍是 false）',
    afterLock.body.account.nameLocked === false, afterLock.body.account);
  const rnShort = await api('/api/rename', { key: lockKey, name: 'ab' });
  check('取名太短被拒（3~13）', rnShort.status === 400 && rnShort.body.error === 'name_len', rnShort.body);
  const rnSpace = await api('/api/rename', { key: lockKey, name: 'a b' });
  check('取名不许有空格等字符', rnSpace.status === 400 && rnSpace.body.error === 'name_chars', rnSpace.body);
  const rnHash = await api('/api/rename', { key: lockKey, name: 'g#7' });
  check('取名不许出现 #（会撞合成键）', rnHash.status === 400 && rnHash.body.error === 'name_chars', rnHash.body);
  const rnAlnum = await api('/api/rename', { key: lockKey, name: '--__--' });
  check('至少要 3 个字母数字', rnAlnum.status === 400 && rnAlnum.body.error === 'name_chars', rnAlnum.body);
  const rnTwice = await api('/api/rename', { key: lockKey, name: 'a-b' });
  check('不能有连续 -_', rnTwice.status === 400 && rnTwice.body.error === 'name_chars', rnTwice.body);
  const rnAdmin = await api('/api/rename', { key: lockKey, name: 'Admin' });
  check('取名不能用保留名（Admin）', rnAdmin.status === 400 && rnAdmin.body.error === 'name_reserved', rnAdmin.body);
  const rnOk = await api('/api/rename', { key: lockKey, name: 'Petal_Fan-1' });
  check('绑定后可以取一次名字', rnOk.status === 200 && rnOk.body.account.name === 'Petal_Fan-1', rnOk.body);
  check('取名之后立刻标记已锁', rnOk.body.account.nameLocked === true, rnOk.body.account);
  const rnLocked = await api('/api/rename', { key: lockKey, name: 'AfterBind' });
  check('之后改不了（403 name_locked）',
    rnLocked.status === 403 && rnLocked.body.error === 'name_locked', rnLocked);
  const stillOld = await api('/api/auth', { key: lockKey });
  check('被拒之后名字没变', stillOld.body.account.name === 'Petal_Fan-1', stillOld.body.account.name);

  // ---------- 13) 管理员换绑 / 解绑 ----------
  const insite = await api('/api/admin/get', { key: adminKey, id: lockAcc.id });
  check('管理端能看到绑定信息', Array.isArray(insite.body.account.links)
    && insite.body.account.links.some((l) => l.email === 'lock@example.com'), insite.body.account.links);
  const reb = await api('/api/admin/rebind', { key: adminKey, id: lockAcc.id, subject: 'moved@example.com' });
  check('管理员换绑成功', reb.status === 200 && reb.body.ok, reb.body);
  check('换绑后指向新账号', (reb.body.account.links || []).some((l) => l.email === 'moved@example.com'), reb.body.account.links);
  const oldMs = newKey();
  await api('/api/auth', { key: oldMs });
  const oldBind = await msBind(oldMs, 'lock@example.com');
  check('旧微软账号已解开（再登录是重新绑定）', /ms=bind/.test(oldBind.to), oldBind);
  const moveKey = newKey();
  await api('/api/auth', { key: moveKey });
  const moveBind = await msBind(moveKey, 'moved@example.com');
  check('新微软账号能接回这份存档', /ms=login/.test(moveBind.to)
    && (await api('/api/auth', { key: moveKey })).body.account.id === lockAcc.id, moveBind);
  const unb = await api('/api/admin/unbind', { key: adminKey, id: lockAcc.id });
  check('管理员解绑成功', unb.status === 200 && unb.body.ok && unb.body.removed >= 1, unb.body);
  const afterUnb = await api('/api/admin/get', { key: adminKey, id: lockAcc.id });
  check('解绑后没有绑定', (afterUnb.body.account.links || []).length === 0, afterUnb.body.account.links);
  // other@example.com 在步骤 11 已经绑在 keyD 的账户上：拿它来换绑必须被拒（不做存档合并）
  const reb2 = await api('/api/admin/rebind', { key: adminKey, id: lockAcc.id, subject: 'other@example.com' });
  check('换绑到已被占用的微软账号被拒', reb2.status === 409 && reb2.body.error === 'link_taken', reb2.body);

  // ---------- 13b) 逐平台绑定管理（microsoft / github / cpoauth / luogu 各管各的） ----------
  // 一个账户能同时绑多个平台：换绑 / 解绑只许动指定的那一个，别的绑定必须原样留着。
  const pMs = await api('/api/admin/rebind', { key: adminKey, id: lockAcc.id, provider: 'microsoft', subject: 'again@example.com' });
  check('换绑微软（显式 provider）', pMs.status === 200 && pMs.body.ok, pMs.body);
  const pGh = await api('/api/admin/rebind', { key: adminKey, id: lockAcc.id, provider: 'github', subject: 'OctoCat' });
  check('GitHub 用户名归一成 github:dev:octocat',
    (pGh.body.account.links || []).some((l) => l.provider === 'github' && l.subject === 'github:dev:octocat'), pGh.body.account.links);
  const pLg = await api('/api/admin/rebind', { key: adminKey, id: lockAcc.id, provider: 'luogu', subject: '4242' });
  check('洛谷只填 UID 也归一成 luogu:4242',
    (pLg.body.account.links || []).some((l) => l.provider === 'luogu' && l.subject === 'luogu:4242'), pLg.body.account.links);
  check('三个平台同时绑定（换绑不互相清空）',
    ['microsoft', 'github', 'luogu'].every((p) => (pLg.body.account.links || []).some((l) => l.provider === p)),
    pLg.body.account.links);
  const pGh2 = await api('/api/admin/rebind', { key: adminKey, id: lockAcc.id, provider: 'github', subject: '777' });
  check('换绑 GitHub 后微软与洛谷还在',
    ['microsoft', 'luogu'].every((p) => (pGh2.body.account.links || []).some((l) => l.provider === p))
    && (pGh2.body.account.links || []).some((l) => l.provider === 'github' && l.subject === 'github:777'),
    pGh2.body.account.links);
  const unGh = await api('/api/admin/unbind', { key: adminKey, id: lockAcc.id, provider: 'github' });
  const afterUnGh = (await api('/api/admin/get', { key: adminKey, id: lockAcc.id })).body.account.links || [];
  check('单独解绑 GitHub 只删这一条',
    unGh.status === 200 && unGh.body.ok
    && !afterUnGh.some((l) => l.provider === 'github')
    && afterUnGh.some((l) => l.provider === 'microsoft')
    && afterUnGh.some((l) => l.provider === 'luogu'), afterUnGh);
  const badLg = await api('/api/admin/rebind', { key: adminKey, id: lockAcc.id, provider: 'luogu', subject: 'abc' });
  check('洛谷 subject 不是 UID 被拒（400 bad_subject）', badLg.status === 400 && badLg.body.error === 'bad_subject', badLg.body);

  // ---------- 13c) 退登粒度：本设备 / 全设备 ----------
  {   // 块作用域：下面这套 key 与前面的游客用例重名（gk1），单独包一层免得撞 const
  const gk1 = newKey(); await api('/api/auth', { key: gk1 });
  const gk1Bind = await msBind(gk1, 'granular@example.com');
  const gk1Acc = (await api('/api/auth', { key: gk1 })).body.account.id;
  const gk2 = newKey(); await api('/api/auth', { key: gk2 });
  const gk2Bind = await msBind(gk2, 'granular@example.com');
  check('两台设备登录同一个微软账号 = 同一个账户',
    /ms=login/.test(gk2Bind.to) && (await api('/api/auth', { key: gk2 })).body.account.id === gk1Acc, gk2Bind);
  check('第一台设备是首次绑定（ms=bind）', /ms=bind/.test(gk1Bind.to), gk1Bind);
  const outOne = await api('/api/logout', { key: gk2 });
  check('本设备退出成功', outOne.status === 200 && outOne.body.ok, outOne.body);
  check('本设备退出后这枚 key 不再代表这个账户',
    (await api('/api/auth', { key: gk2 })).body.account.id !== gk1Acc, 'gk2');
  check('本设备退出不影响另一台设备', (await api('/api/auth', { key: gk1 })).body.account.id === gk1Acc, 'gk1');
  const gk3 = newKey(); await api('/api/auth', { key: gk3 });
  await msBind(gk3, 'granular@example.com');
  const outAll = await api('/api/logout', { key: gk1, scope: 'all' });
  check('全设备退出成功', outAll.status === 200 && outAll.body.ok && outAll.body.removed >= 2, outAll.body);
  check('全设备退出后本机的 key 也失效', (await api('/api/auth', { key: gk1 })).body.account.id !== gk1Acc, 'gk1');
  check('全设备退出后其它设备的 key 也失效', (await api('/api/auth', { key: gk3 })).body.account.id !== gk1Acc, 'gk3');
  const gk4 = newKey(); await api('/api/auth', { key: gk4 });
  const gk4Bind = await msBind(gk4, 'granular@example.com');
  check('全设备退出保留绑定：还能用第三方登录回到同一个账户',
    /ms=login/.test(gk4Bind.to) && (await api('/api/auth', { key: gk4 })).body.account.id === gk1Acc, gk4Bind);
  }

  // 管理员改名是唯一出口（绑定后玩家自己改不了，管理员可以）
  const admRename = await api('/api/admin/update', { key: adminKey, id: lockAcc.id, patch: { name: 'FixedByAdmin' } });
  check('管理员可以改已被锁的名字', admRename.status === 200 && admRename.body.ok, admRename.body);

  // ---------- 14) 封禁：记录操作人 ----------
  const banAcc = await api('/api/admin/ban', { key: adminKey, id: accA.id, perm: true });
  check('封禁成功', banAcc.status === 200 && banAcc.body.ok, banAcc.body);
  check('封禁记录了操作人', String(banAcc.body && banAcc.body.account && banAcc.body.account.banBy || '') !== '', banAcc.body);
  const unbanAcc = await api('/api/admin/unban', { key: adminKey, id: accA.id });
  check('解禁成功', unbanAcc.status === 200 && unbanAcc.body.ok, unbanAcc.body);

  a2.close(); b.close();
}

main().then(() => {
  if (srv) srv.kill();
  cleanupTestDir();
  console.log(failed ? ('\n有 ' + failed + ' 项失败') : '\n全部通过');
  process.exit(failed ? 1 : 0);
}).catch((e) => {
  console.error(e && e.stack || e);
  if (srv) srv.kill();
  cleanupTestDir();
  process.exit(1);
});
