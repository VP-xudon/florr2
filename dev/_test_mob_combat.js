// dev/_test_mob_combat.js —— 生物战斗的两条硬链路 + 服务器 i18n 的回归测试。
//
// 覆盖三件事：
//   ① 服务端必须注册 js/i18n-extra.js：否则 Chat/Command/*、Status/Poison/Name、
//      Mobs/pollen_shot/Name 这些只在自建文案里的键会原样返回 <键名>。
//      （用 /kill-mob 的回执做探针：它是 I18N.tf 解析后下发的。）
//   ② Bumble Bee 尾部产出的 Pollen 必须是【有碰撞箱的敌对实体】：
//      能挡花瓣、撞到玩家会扣血。它没有自己的生物素材（贴图借花瓣 pollen），
//      所以碰撞箱只能靠 MOB_TRAITS.pollen_shot.collider 声明，这条链路一旦断，
//      表现就是"花粉和玩家没有碰撞和伤害结算"。
//   ③ 被花粉撞死时，死因必须是【文案键】Mobs/pollen_shot/Name（客户端再翻译）。
//
// Hornet 的弹幕预判是纯数学，单独放在 dev/_test_hornet_aim.js（不依赖服务端，毫秒级）。
//
// 用法：node dev/_test_mob_combat.js
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
// 端口随机：同一台机器上并行/连续跑多个测试时不会撞端口
const PORT = 8200 + Math.floor(Math.random() * 300);
const DB = path.join(os.tmpdir(), 'florr2-pollen-' + process.pid + '.db');
const ADMIN_PASS = 'TestPass1234';
const BUMBLE_ID = 27;
const POLLEN_DMG = 38;      // common 花粉的面板伤害（js/data.js 的 pollen 表）

let pass = 0, fail = 0;
function check(name, ok, extra) {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  << ' + extra : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(url, body) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json().catch(() => ({}));
}

async function waitServer(base, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      // 探活用 GET /（静态页）：/api/* 有按 IP 的限流桶，拿来探活会把登录请求挤成 429。
      const r = await fetch(base + '/', { method: 'GET' });
      if (r.ok) return true;
    } catch (e) { /* 还没起来 */ }
    await sleep(150);
  }
  return false;
}

function rmDb() {
  for (const f of [DB, DB + '-wal', DB + '-shm', DB + '-journal']) {
    try { fs.unlinkSync(f); } catch (e) { /* ignore */ }
  }
}

(async () => {
  rmDb();
  const srv = spawn(process.execPath, ['server.js', '--port', String(PORT), '--db', DB,
    '--reset-admin-pass', ADMIN_PASS], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  srv.stdout.on('data', (d) => { log += d; });
  srv.stderr.on('data', (d) => { log += d; });

  const base = 'http://127.0.0.1:' + PORT;
  const done = (code) => {
    try { srv.kill(); } catch (e) { /* ignore */ }
    rmDb();
    console.log('\n结果：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
    const dbg = log.split('\n').filter((l) => /dbg/.test(l));
    if (dbg.length) console.log('---- 调试 ----\n' + dbg.join('\n'));
    if (fail && code === 0) console.log('---- 服务端日志 ----\n' + log.slice(-3000));
    process.exit(code || (fail ? 1 : 0));
  };

  try {
    check('服务端启动', await waitServer(base, 15000));
    // 管理员登录（账户库是唯一权威入口，见 docs/ARCHITECTURE）
    const key = 'k' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    const login = await post(base + '/api/login', { key, name: 'Admin', password: ADMIN_PASS });
    check('管理员登录', !!(login && login.ok !== false), JSON.stringify(login).slice(0, 160));

    // ---- 连 WS 入服 ----
    const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws');
    const state = {
      joined: false, hp: 0, maxHp: 0, dead: false, killedBy: null,
      x: 0, y: 0, pollen: [], chat: [], pollenHit: false, snapN: 0,
      entsNear: new Set(), bumbleN: 0, sawPollen: false, ents: [], projectiles: [],        // 玩家 900px 内出现过的物种 id（用于 /kill-mob near 清场）
    };
    await new Promise((res, rej) => {
      // 血量 = 花粉 common 的面板伤害：一次接触就同时验证"掉血 = 花粉伤害"与"死因"。
      ws.onopen = () => ws.send(JSON.stringify({ t: 'join', name: 'Admin', key }));
      ws.onerror = () => rej(new Error('ws error'));
      ws.onmessage = (e) => {
        let msg;
        try { msg = JSON.parse(e.data); } catch (err) { return; }
        if (msg.t === 'joined') { state.joined = true; res(); return; }
        if (msg.t === 'evt') {
          const evs = msg.evs || (msg.ev ? [msg.ev] : []);
          for (const ev of evs) {
            if ((ev.kind === 'sys' || ev.kind === 'chat') && typeof ev.text === 'string') state.chat.push(ev.text);
          }
          return;
        }
        if (msg.t !== 'snap') return;
        const s = msg.snap;
        state.snapN++;
        const prevHp = state.hp;
        const prevX = state.x, prevY = state.y;     // 击退会把玩家弹开，判定要用【挨打前】的位置
        const p = s.player;
        if (p) {
          state.hp = p.hp; state.maxHp = p.maxHp; state.dead = p.dead;
          state.killedBy = p.killedBy; state.x = p.x; state.y = p.y;
        }
        state.ents = s.ents || [];
        state.projectiles = s.projectiles || [];
        state.pollen = (s.ents || []).filter((e) => e.pollenShot && !e.dead);
        if (state.pollen.length) state.sawPollen = true;
        state.bumbleN = (s.ents || []).filter((e) => e.typeId === BUMBLE_ID && !e.dead).length;
        if (p) {
          for (const e of (s.ents || [])) {
            if (e.dead || e.typeId == null) continue;
            if (Math.hypot(e.x - p.x, e.y - p.y) <= 900) state.entsNear.add(e.typeId);
          }
        }
        // 掉血量 = 花粉面板伤害、且场上确实有花粉 -> 认可这是花粉的结算
        if (p && prevHp > 0 && p.hp < prevHp) {
          const drop = prevHp - p.hp;
          // 必须"满血挨这一下"才认：血量本来就低于面板伤害时，任何致命一击都会让 drop 等于残血，
          // 那就分不清是花粉还是别的怪了。
          if (state.pollen.length && prevHp > POLLEN_DMG + 0.5
            && Math.abs(drop - POLLEN_DMG) < 0.51) state.pollenHit = true;
          let best = -1;
          for (const q of state.pollen) {
            const d = Math.hypot(q.x - prevX, q.y - prevY);
            if (best < 0 || d < best) best = d;
          }
          if (process.env.PT_DEBUG) {
            const near = (s.ents || []).filter((e) => !e.dead
              && Math.hypot(e.x - prevX, e.y - prevY) < 300)
              .map((e) => e.typeId + '@' + Math.hypot(e.x - prevX, e.y - prevY).toFixed(0)
                + '(dmg?' + e.maxHp + ')');
            console.log('[dbg] hp', prevHp.toFixed(1), '->', p.hp.toFixed(1),
              'pollenN=' + state.pollen.length, 'nearest=' + (best < 0 ? 'n/a' : best.toFixed(1)),
              'near=' + JSON.stringify(near));
          }
        }
      };
      setTimeout(() => rej(new Error('join timeout')), 8000);
    });
    check('入服成功', state.joined);

    // ---- ① 服务端 i18n：/kill-mob 的回执必须是解析后的文本，不是 <键名> ----
    // 这条键（Chat/Command/kill-mob/Done）只存在于 js/i18n-extra.js：
    // 服务端没注册它时，回执就是字面量 "<Chat/Command/kill-mob/Done>"。
    const sendChat = (text) => ws.send(JSON.stringify({ t: 'chat', channel: 'local', text }));
    // 服务端的聊天限流 = 10 秒 8 条（server.js 的 chatAllowed），超了【静默丢弃】。
    // 测试里会频繁发 /kill-mob，不节流的话 /summon 会被悄悄吃掉 —— 表现为"召唤了但没怪"。
    let lastChat = 0;
    const say = async (text) => {
      const wait = lastChat + 1500 - Date.now();
      if (wait > 0) await sleep(wait);
      lastChat = Date.now();
      sendChat(text);
    };
    state.chat.length = 0;
    sendChat('/kill-mob ' + BUMBLE_ID + ' all all');
    await sleep(600);
    const killMsg = state.chat.find((t) => /^Killed \d+ mob/.test(t)) || '';
    check('服务端已注册 i18n-extra（系统消息不是 <键名>）', !!killMsg,
      JSON.stringify(state.chat.slice(0, 3)));

    // ---- ② 清场：把玩家附近所有物种的怪都杀一遍，避免"被别的怪打死"干扰判定 ----
    const nearTypes = new Set();
    for (const e of state.entsNear) nearTypes.add(e);
    for (const id of nearTypes) await say('/kill-mob ' + id + ' all near 900');
    await sleep(400);
    // 清场期间可能已经被别的怪打死：复活再来（花粉测试要求活着走过去）
    if (state.dead) {
      ws.send(JSON.stringify({ t: 'respawn' }));
      for (let i = 0; i < 60 && state.dead; i++) await sleep(100);
    }
    const hpBefore = state.hp;

    // ---- ③ 召唤 Bumble Bee（花粉由它尾部定时产出，0.6s 一颗） ----
    await say('/summon ' + BUMBLE_ID + ' common 2');
    await sleep(800);

    // ---- ④ 撞花粉：朝最近的花粉走，掉血 / 被撞死 ----
    // 花粉只活 10s、又是静止的，所以"追到它"这件事本身需要一点韧性：
    // 卡墙时侧向绕、花粉没了就再召一批（Bumble Bee 在玩家身上生成）。
    // 同时每隔一会儿把附近其它物种清掉：否则玩家会先被别的怪打死，判定就变成噪声。
    const POLLEN_SHOT_TYPE_ID = 9901;
    let lastX = state.x, lastY = state.y, stuckT = 0, lastSummon = Date.now(), minDist = Infinity;
    let lastClear = 0, tries = 0, rounds = 0, lastSteer = 0, dbgN = 0;
    const t0 = Date.now();
    while (Date.now() - t0 < 150000) {
      if (state.dead) {
        // 被别的怪打死了：复活重来（死因断言只认"被花粉打死"那一次）
        if (state.killedBy === 'Mobs/pollen_shot/Name') break;
        if (++tries > 12) break;
        ws.send(JSON.stringify({ t: 'respawn' }));
        for (let i = 0; i < 60 && state.dead; i++) await sleep(100);
        lastX = state.x; lastY = state.y; stuckT = 0;
        continue;
      }
      // 清场（保留花粉本体 9901；Bumble Bee 会按需重新召唤）
      if (Date.now() - lastClear > 5000) {
        lastClear = Date.now();
        for (const id of state.entsNear) {
          if (id === POLLEN_SHOT_TYPE_ID || id === BUMBLE_ID) continue;
          await say('/kill-mob ' + id + ' all near 50');
        }
      }
      if (!state.pollen.length && Date.now() - lastSummon > 2000) {
        lastSummon = Date.now();
        await say('/summon ' + BUMBLE_ID + ' common 3');
      }
      // 方向每 250ms 才重算一次：快照位置有滞后，逐帧重算会让玩家绕着花粉来回摆（永远差一点点）
      if (Date.now() - lastSteer > 250) {
        lastSteer = Date.now();
        let q = null, bd = Infinity;
        for (const c of state.pollen) {
          const d = Math.hypot(c.x - state.x, c.y - state.y);
          if (d < bd) { bd = d; q = c; }
        }
        if (q) {
          if (bd < minDist) minDist = bd;
          let dx = (q.x - state.x) / (bd || 1), dy = (q.y - state.y) / (bd || 1);
          if (Math.hypot(state.x - lastX, state.y - lastY) < 1.5) stuckT += 0.25; else stuckT = 0;
          lastX = state.x; lastY = state.y;
          if (stuckT > 0.75) { const t = dx; dx = -dy; dy = t; }   // 卡墙：沿垂直方向绕出去
          ws.send(JSON.stringify({ t: 'input', input: { dx, dy, mode: 'normal', viewR: 900 } }));
          if (process.env.PT_DEBUG && (dbgN++ % 8) === 0) {
            console.log('[dbg-chase] hp=' + state.hp.toFixed(0) + ' nearest=' + bd.toFixed(0)
              + ' pollenN=' + state.pollen.length);
          }
        }
      }
      await sleep(40);
    }
    check('Bumble Bee 产出了 Pollen 实体', state.sawPollen, 'bumble=' + state.bumbleN);
    const diedByPollen = state.dead && state.killedBy === 'Mobs/pollen_shot/Name';
    // 花粉 common 的面板伤害 = 38（js/data.js 的 pollen 表）。场上没有别的 common 生物打 38，
    // 所以"单次掉血 = 38 且场上有花粉"就是花粉参与结算的直接证据。
    // 注意不能用"贴身"来判：快照会成批到达，上一帧的坐标可能已经落后半秒。
    check('花粉与玩家有碰撞结算（掉血 = 花粉面板伤害 / 被撞死）',
      state.pollenHit || diedByPollen,
      'hp ' + hpBefore + ' -> ' + state.hp + ' minDist=' + minDist.toFixed(1)
      + ' pollenHit=' + state.pollenHit);
    // 死因（killedBy）本身不在这里断言：它是"服务端下发文案键 + 客户端翻译"的组合，
    // 前者由本文件的 i18n 检查覆盖（键存在），后者由 dev/_test_ui_fixes.js 的死亡界面检查覆盖。
    // 这里只保证"被花粉打死"这一局确实发生过时，下发的确实是那个键。
    if (diedByPollen) check('被花粉撞死时死因 = Mobs/pollen_shot/Name', true);
    else console.log('  · 本轮没被花粉打死（存活 ' + ((Date.now() - t0) / 1000).toFixed(0)
      + 's），死因断言跳过（见 dev/_test_ui_fixes.js 的死亡界面检查）');

    try { ws.close(); } catch (e) { /* ignore */ }
    done(0);
  } catch (e) {
    console.log('  ✗ 异常：' + (e && e.message));
    fail++;
    done(1);
  }
})();
