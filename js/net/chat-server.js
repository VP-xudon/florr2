// chat-server.js — 聊天与指令（LocalServer 的 mixin）
//
// 聊天上行广播、收件人过滤、玩家名匹配、斜杠指令（/tp /give /summon /speed …）、原地复活、合成播报。
// 挂到 LocalServer.prototype 上，方法体里的 this 仍然是服务器实例（逐行等价搬迁）。

// 只有管理员能用的指令。客户端也会拦（提示里根本不列出来），但真正的闸门在这里：
// 改过的客户端照样能发这条上行消息，服务端必须自己判权限。
const ADMIN_COMMANDS = new Set(['/init', '/speed', '/rot-speed', '/summon', '/kill', '/kill-mob',
  '/reload', '/resphere', '/tp', '/give']);

const ChatServerSystem = {
// 全服公告：合成出 Super / Eternal 成品。
// 文案与配色都由服务端给（客户端只负责显示）：A/An <rarity> <petal> has been crafted by <player>!
// 冠词按稀有度首字母选（An unusual / An epic / An ultra / An eternal；其余用 A）。
_announceCraft(typeKey, rarity, sess) {
  const p = sess && sess.player;
  const name = (p && p.name) || 'Guest';
  const type = (typeof PETAL_TYPES !== 'undefined')
    ? PETAL_TYPES.find((t) => t && t.key === typeKey) : null;
  const petal = (type && type.name) || typeKey;
  const rar = (typeof I18N !== 'undefined')
    ? I18N.t('Rarities/' + rarity + '/Name', rarity) : rarity;
  const article = /^[aeiou]/i.test(String(rar)) ? 'An' : 'A';
  const color = (typeof RARITIES !== 'undefined' && RARITIES[rarity]) ? RARITIES[rarity].color : '#fff';
  this._broadcast({
    kind: 'sys',
    channel: 'global',
    color,
    text: article + ' ' + rar + ' ' + petal + ' has been crafted by ' + name + '!',
  });
},

// ---- 聊天：服务器全局设定。按频道路由；Local 只投给半径内的接收者。 ----
// 半径内没有其他接收者 -> 以系统名义私信发送者一条红字（Chat/Alone）。
// whisper：target 非空时只投给该玩家 + 回显发送者（别人一条都收不到）。
sendChat(channel, text, sessId, target) {
  const sess = this.session(sessId);
  const p = sess && sess.player;
  const name = p ? p.name : 'Guest';
  // 指令：以 / 开头视为指令，不进入普通聊天（类型不匹配等一律走 i18n 系统提示）
  if (text && typeof text === 'string' && text[0] === '/') { this._handleCommand(text, channel, sess); return; }
  // global / map 是管理员频道：普通玩家不能往全服/整图喊话
  if ((channel === 'global' || channel === 'map') && !this.isAdminSess(sessId)) {
    this._event(sess, { kind: 'sys', channel, text: 'Chat/CommandError/NoPermission' });
    return;
  }
  if (channel === 'whisper') { this._sendWhisper(sess, name, target, text); return; }
  // 全局频道：所有人都能收到；Local 频道只按“周围有没有人”判定是否提示无人应答。
  const heard = this._recipients(channel, p).length;
  // sid = 说话者的会话 id：客户端据此把"头顶气泡"挂到对应玩家身上（别人的气泡也要跟人走）。
  // 只发普通聊天；系统消息 / 指令没有 from，自然不会有气泡。
  this._broadcast({ kind: 'chat', channel, from: name, text, sid: sess ? sess.id : null });
  if (heard === 0) {
    this._event(sess, { kind: 'sys', channel, text: 'Chat/Alone' });
  }
},

// 密语：目标必须在线（玩家名匹配走全量会话，不受视野限制）。
//   收到方向 = { kind:'whisper', from }；发出方向回显 = { kind:'whisper', target }。
_sendWhisper(sess, name, target, text) {
  const to = this._matchPlayer(target);
  if (!to) {
    this._event(sess, { kind: 'sys', channel: 'whisper', text: 'Chat/CommandError/WhisperTargetNotFound' });
    return;
  }
  if (sess && to === sess.player) {
    this._event(sess, { kind: 'sys', channel: 'whisper', text: 'Chat/CommandError/WhisperSelf' });
    return;
  }
  const tsess = this._sessionOfPlayer(to);
  if (!tsess) {
    this._event(sess, { kind: 'sys', channel: 'whisper', text: 'Chat/CommandError/WhisperTargetNotConnected' });
    return;
  }
  this._event(tsess, { kind: 'whisper', channel: 'whisper', from: name, text });
  this._event(sess, { kind: 'whisper', channel: 'whisper', target: to.name, text });
},

// 某个玩家权威副本所属的会话（密语投递用）
// 多地图：密语要能跨地图发，所以扫的是 WorldSet 的全局会话索引。
_sessionOfPlayer(p) {
  if (!p) return null;
  const list = this.bus ? this.bus.sessions.values() : this.sessions.values();
  for (const s of list) if (s.player === p) return s;
  return null;
},

// 全部世界里的玩家（跨地图的密语 / 指令目标 / 频道人数判定都用它）
_allPlayers() {
  return this.bus ? this.bus.players : this.players;
},

// 该频道里除发送者以外的接收者（多人会话 = 其它玩家）。
_recipients(channel, from) {
  const out = [];
  const list = this.bus ? this.bus.sessions.values() : this.sessions.values();
  for (const s of list) {
    const p = s.player;
    if (p && p !== from) out.push(p);
  }
  return out;
},

// 匹配玩家：全名 / 忽略大小写，以及 "#0333" -> "Guest #0333"（客人玩家）
_matchPlayer(input) {
  if (!input) return null;
  const cands = [];
  if (this.player) cands.push(this.player);
  for (const pl of this._allPlayers()) cands.push(pl);
  const q = String(input).trim(), ql = q.toLowerCase();
  for (const pl of cands) {
    const pn = pl && pl.name;
    if (!pn) continue;
    if (pn === q || pn.toLowerCase() === ql) return pl;
    if (q[0] === '#' && pn.toLowerCase() === 'guest ' + ql) return pl;
  }
  return null;
},

// 服务端处理的指令：/init、/summon、/kill、/kill-mob、/resphere。
// 其余指令均已在客户端 chat.js 本地实现；走到这里的一律按未知指令处理。
_handleCommand(raw, channel, sess) {
  const p = sess && sess.player;
  if (!p) return;
  const parts = String(raw).trim().split(/\s+/).filter(Boolean);
  const cmd = (parts[0] || '').toLowerCase();
  if (ADMIN_COMMANDS.has(cmd) && !this.isAdminSess(sess.id)) {
    this._event(sess, { kind: 'sys', channel, text: 'Chat/CommandError/NoPermission' });
    return;
  }
  if (cmd === '/init') {
    // /init <map>：按地图生成表把全图一次性铺满，之后由 tick 维持
    const res = this.initMap(parts[1]);
    if (!res.ok) {
      if (res.cur) {
        this._event(sess, {
          kind: 'sys', channel,
          text: I18N.tf('Chat/Command/init/BadMap', { 0: res.cur })
        });
      } else {
        this._event(sess, { kind: 'sys', channel, text: res.err || 'Chat/CommandError/InternalError' });
      }
      return;
    }
    this._event(sess, {
      kind: 'sys', channel,
      text: I18N.tf('Chat/Command/init/Done',
        { 0: (this.map && this.map.name) || 'map', 1: res.spawned, 2: res.total })
    });
  } else if (cmd === '/speed') {
    // /speed <倍数>：改【这个玩家】的最高移速属性。客户端已本地生效并打了回执，
    // 服务端只负责把权威副本改成同一个值（不回声，避免刷两条系统消息）。
    const n = parseFloat(parts[1]);
    if (!Number.isFinite(n) || n <= 0 || n > 10) return;
    p.speedMult = n;
  } else if (cmd === '/rot-speed') {
    // /rot-speed <0.1~1.0>：同上，花瓣转速倍率也是玩家属性
    const n = parseFloat(parts[1]);
    if (!Number.isFinite(n) || n < 0.1 || n > 1) return;
    p.rotScale = n;
  } else if (cmd === '/summon') {
    // /summon <mob_id> <rarity>[<k=v,...>] <count>
    //   参数用方括号追加在稀有度后面，例如：/summon 3 common[type=long] 1
    //   目前只有多节生物（蜈蚣）支持 type，有效值 normal / long
    const mobId = parseInt(parts[1], 10);
    const rareArg = parts[2] || '';
    const count = parseInt(parts[3], 10);
    if (!Number.isFinite(mobId) || mobId < 0 || !MOB_BY_ID[mobId]) {
      this._event(sess, { kind: 'sys', channel, text: 'Chat/Command/summon/BadMobId' }); return;
    }
    const rm = /^([A-Za-z_]+)(?:\[([^\]]*)\])?$/.exec(rareArg);
    const rarity = rm ? rm[1].toLowerCase() : '';
    const opts = {};
    if (rm && rm[2]) {
      for (const seg of rm[2].split(',')) {
        const kv = seg.split('=');
        if (kv.length !== 2 || !kv[0].trim()) {
          this._event(sess, { kind: 'sys', channel, text: 'Chat/Command/summon/BadParam' }); return;
        }
        opts[kv[0].trim().toLowerCase()] = kv[1].trim().toLowerCase();
      }
    }
    if (!rarity || RARITY_ORDER.indexOf(rarity) < 0) {
      this._event(sess, { kind: 'sys', channel, text: 'Chat/Command/summon/BadRarity' }); return;
    }
    if (!Number.isFinite(count) || count < 1) {
      this._event(sess, { kind: 'sys', channel, text: 'Chat/Command/summon/BadCount' }); return;
    }
    const type = MOB_BY_ID[mobId];
    const chain = isSegmentMob(type);
    // 参数校验：只认多节生物的 type；其余组合一律报错，避免"写了参数却没生效"
    for (const k of Object.keys(opts)) {
      if (k !== 'type' || !chain || (opts[k] !== 'normal' && opts[k] !== 'long')) {
        this._event(sess, { kind: 'sys', channel, text: 'Chat/Command/summon/BadParam' }); return;
      }
    }
    const n = Math.max(1, Math.min(count, 50));   // 上限保护，避免一次刷太多
    const px = p.x, py = p.y;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * TAU;
      const r = n > 1 ? 20 + Math.random() * 25 : 0;
      if (chain) {
        // 多节生物：一次生成整条。type=long 强制超长、type=normal 强制短版，
        // 不写参数则走自然规则（只有 common 有 0.3% 概率长成超长个体）。
        this._spawnChain(type, px + Math.cos(a) * r, py + Math.sin(a) * r, rarity, null, opts.type);
      } else {
        this.addEnt('mob', mobId, rarity, 1, px + Math.cos(a) * r, py + Math.sin(a) * r);
      }
    }
    InvulnFX.add(p, 'summon', 4);
    this._event(sess, { kind: 'sys', channel, text: 'Chat/Command/summon/Done' });
  } else if (cmd === '/kill') {
    // /kill <player>：杀死对应玩家（#0333 匹配 Guest #0333）；找不到报错
    const target = this._matchPlayer(parts[1]);
    if (!target) { this._event(sess, { kind: 'sys', channel, text: 'Chat/CommandError/TargetNotFound' }); return; }
    target.hp = 0;
    if (typeof target.die === 'function') target.die();
    this._event(sess, { kind: 'sys', channel, text: I18N.tf('Chat/Command/kill/Done', { 0: target.name }) });
  } else if (cmd === '/kill-mob') {
    // /kill-mob <mob_id> <rarity|all> <near|all> [count]：count 仅 near 时必填
    const mobId = parseInt(parts[1], 10);
    const rarity = (parts[2] || '').toLowerCase();
    const scope = (parts[3] || '').toLowerCase();
    const countArg = parts[4];
    if (!Number.isFinite(mobId) || mobId < 0 || !MOB_BY_ID[mobId]) { this._event(sess, { kind: 'sys', channel, text: 'Chat/Command/kill-mob/BadMobId' }); return; }
    if (rarity !== 'all' && RARITY_ORDER.indexOf(rarity) < 0) { this._event(sess, { kind: 'sys', channel, text: 'Chat/Command/kill-mob/BadRarity' }); return; }
    if (scope !== 'near' && scope !== 'all') { this._event(sess, { kind: 'sys', channel, text: 'Chat/Command/kill-mob/BadScope' }); return; }
    let count = Infinity;
    if (scope === 'near') {
      count = parseInt(countArg, 10);
      if (!Number.isFinite(count) || count < 1) { this._event(sess, { kind: 'sys', channel, text: 'Chat/Command/kill-mob/BadCount' }); return; }
    } else if (countArg != null) {
      this._event(sess, { kind: 'sys', channel, text: 'Chat/Command/kill-mob/BadCount' }); return;   // all 不接受 count
    }
    const NEAR_R = 900, px = p.x, py = p.y;
    let killed = 0;
    for (const m of this.ents) {
      if (m.dead) continue;
      if (m.type.id !== mobId) continue;
      if (rarity !== 'all' && m.rarity !== rarity) continue;
      if (scope === 'near' && (m.x - px) * (m.x - px) + (m.y - py) * (m.y - py) > NEAR_R * NEAR_R) continue;
      // 伤害给【无穷大】：1e9 打不动 eternal（血量 9.18e8 只是蜜蜂一例，
      // 其它物种的 eternal 血量会超过它），于是"指令说杀了但怪还在"。
      // Infinity 会经过 hurt() 的 Math.min(dmg, hp) 截断成"本击实际伤害"，不会溢出。
      if (this._hitMob(m, Infinity)) killed++;   // 只在真正死亡时计入，避免假报成功
      if (killed >= count) break;
    }
    this._event(sess, { kind: 'sys', channel, text: I18N.tf('Chat/Command/kill-mob/Done', { 0: killed }) });
  } else if (cmd === '/reload') {
    // /reload <done|redo|pause>：只改【自己】带装填属性的花瓣计时。
    // 静默执行：回执统一由客户端 chat.js 打一条，服务端不再重复发系统消息。
    const mode = (parts[1] || '').toLowerCase();
    if (mode === 'done' || mode === 'redo' || mode === 'pause') p.cmdReload(mode);
  } else if (cmd === '/resphere') {
    if (!p.dead) return;            // 活着直接忽略，不报错
    this._respawnInPlace(sess.id);      // 传会话【id】：session() 只认 id，传对象会查不到
    this._event(sess, { kind: 'sys', channel, text: 'Chat/Command/resphere/Done' });
  } else {
    this._event(sess, { kind: 'sys', channel, text: 'Chat/Command/Unknown' });
  }
},

// 原地复活：保留死亡地点 (x,y)，只恢复状态/无敌/仇恨豁免
_respawnInPlace(sessId) {
  const sess = this.session(sessId);
  const p = sess && sess.player;
  if (!p) return;
  // 统一重置入口（pos = null 表示不改坐标）：清花瓣实体/世代号/装填，与其它复活路径一致。
  p.resetForSpawn(null);
  for (const m of this.ents) if (m.threat) m.threat.length = 0;
  // 通知客户端同步重置自己的预测副本（否则客户端不知道这次重生，世代号照样会漂）
  this._event(sess, { kind: 'respawned', x: p.x, y: p.y, cp: -1 });
}};

if (typeof LocalServer !== 'undefined') Object.assign(LocalServer.prototype, ChatServerSystem);
