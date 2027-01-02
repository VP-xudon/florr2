// chat-server.js — 聊天与指令（LocalServer 的 mixin）
//
// 聊天上行广播、收件人过滤、玩家名匹配、斜杠指令（/tp /give /summon /speed …）、原地复活、合成播报。
// 挂到 LocalServer.prototype 上，方法体里的 this 仍然是服务器实例（逐行等价搬迁）。

// 只有管理员能用的指令。客户端也会拦（提示里根本不列出来），但真正的闸门在这里：
// 改过的客户端照样能发这条上行消息，服务端必须自己判权限。
// /tp 的三种写法都在这里一道闸：/tp <玩家>（对方传到我脚下）、/tp <玩家> me（同上，显式）、
// /tp me <玩家>（我传到对方脚下）、/tp <x> <y>（我传到坐标）；参数语义见 _tpCommand。
const ADMIN_COMMANDS = new Set(['/init', '/speed', '/rot-speed', '/summon', '/kill', '/kill-mob',
  '/reload', '/resphere', '/tp', '/goto-map', '/give', '/set-level', '/petal-hp']);

// /kill-mob 的"这一击伤害"。不能用 Infinity：_hitMob 只给【有限数】记伤害榜
// （Number.isFinite(toMob)），Infinity 会被跳过 -> dmgByPlayer 空 -> _distributeDrops 一份都发不出来
//（表现是"杀了但什么也不掉"）。1e15 远高于任何物种的 eternal 血量（最高约 1e9 量级），
// 而 hurt() 的 Math.min(dmg, hp) 会把它截成"本击实际伤害"，飘字与掉落门槛都按真实血量算。
const KILL_MOB_HIT_DMG = 1e15;

// ---------------- /summon 的摆位参数（黄金角螺旋） ----------------
// 以前是"随机角度 + 固定 20~45px 半径"，与生物体型无关：召唤 Rock / 蚁穴这种大家伙时，
// 几十只全挤在同一个圆心附近 —— 表现就是"召唤出来叠成一坨"。
// 现在按【生物自己的碰撞半径】拉开，且完全确定性（同一个 /summon 每次落到同一组相对位置）：
//   ri = mobR × 2.05 × √(i + 0.5)，ai = i × 黄金角
// 黄金角螺旋的相邻间距 ≈ 3 × mobR（远大于直径 2×mobR），所以既不重叠也不会散得到处都是。
const SUMMON_GOLDEN_ANGLE = 2.399963229728653;   // 2π/φ² ≈ 137.5°
const SUMMON_GAP_K = 2.05;        // 螺旋半径系数（× 生物碰撞半径）
const SUMMON_PLACE_TRIES = 24;    // 一个落点压墙时，顺螺旋继续找的最大次数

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
    // 只下发【键 + 参数】：客户端按自己当前语言格式化（中文客户端不该看到英文公告）
    text: 'Chat/Sys/Crafted',
    args: { 0: article, 1: rar, 2: petal, 3: name },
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
  // 按频道决定接收者（见 _recipients 的注释）：
  //   global = 全服广播；map / local = 只发给筛出来的会话；发送者自己也要看到这句话。
  const heard = this._recipients(channel, p);
  // sid = 说话者的会话 id：客户端据此把"头顶气泡"挂到对应玩家身上（别人的气泡也要跟人走）。
  // 只发普通聊天；系统消息 / 指令没有 from，自然不会有气泡。
  const ev = { kind: 'chat', channel, from: name, text, sid: sess ? sess.id : null };
  if (channel === 'global') {
    this._broadcast(ev);                       // 全服（含自己）
  } else {
    for (let i = 0; i < heard.length; i++) this._event(heard[i], ev);
    if (sess) this._event(sess, ev);           // 自己那一份
  }
  if (heard.length === 0) {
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

// 该频道里除发送者以外的接收【会话】。
// 【C3 修复】以前这里完全忽略 channel，一律返回"所有世界里的所有玩家"，
// 而 sendChat 拿到它之后直接 _broadcast —— 于是 local（附近）频道实际上全服可见，
// 隔着半张地图、甚至在别的图上的玩家都能读到你说的话（隐私泄露）。
// 现在按频道分流：
//   · global ：全服（管理员频道，权限在 sendChat 里判）；
//   · map    ：同地图（管理员频道）；
//   · local  ：同地图 + 距离 ≤ CHAT_LOCAL_R；
//   · 其它（guild / squad / whisper）：不在这里广播，由各自的定向发送逻辑处理。
_recipients(channel, from) {
  const out = [];
  const list = this.bus ? this.bus.sessions.values() : this.sessions.values();
  const ch = String(channel || 'local');
  // 发送者所在世界：多世界（有 bus）时按 s.world 比较；单世界时恒为同图。
  const myWorld = (from && from.sess && from.sess.world) || null;
  for (const s of list) {
    const p = s.player;
    if (!p || p === from) continue;
    if (ch === 'global') { out.push(s); continue; }
    if (this.bus && myWorld && s.world && s.world !== myWorld) continue;   // 别的图：听不到
    if (ch === 'map') { out.push(s); continue; }
    if (ch === 'local') {
      const dx = p.x - (from ? from.x : 0), dy = p.y - (from ? from.y : 0);
      const lim = (typeof CHAT_LOCAL_R === 'number') ? CHAT_LOCAL_R : 1600;
      if (dx * dx + dy * dy <= lim * lim) out.push(s);
      continue;
    }
    // guild / squad / whisper 等：不参与这里的广播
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

// ---- 指令参数里的玩家名 ----
// 【游客名带空格（"Guest #0123"）】：按空白拆词会把一个名字拆成两个参数，
// 于是 /tp me Guest #0123、/kill Guest #0123、/give Guest #0123 … 全部对不上人
// （以前只能写成 "#0123" 这种内部写法）。这里统一改成【最长已知玩家名优先】：
// 从左往右扫，能整体吃掉一个在线玩家名就吃掉，剩下的才按空白拆。
// 只有"参数是玩家名"的指令用这一份，普通聊天不走它。
_splitArgs(text) {
  let rest = String(text || '').trim();
  const out = [];
  const names = [];
  const push = (pl) => { if (pl && pl.name) names.push(String(pl.name)); };
  push(this.player);
  for (const pl of this._allPlayers()) push(pl);
  while (rest) {
    const low = rest.toLowerCase();
    let hit = '';
    for (const n of names) {
      if (n.length <= hit.length) continue;
      const nl = n.toLowerCase();
      if (low === nl || (low.startsWith(nl) && /\s/.test(low.charAt(nl.length)))) hit = n;
    }
    if (hit) {
      out.push(rest.slice(0, hit.length));
      rest = rest.slice(hit.length).trim();
      continue;
    }
    const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest);
    out.push(m[1]);
    rest = (m[2] || '').trim();
  }
  return out;
},

// 服务端处理的指令：/init、/summon、/kill、/kill-mob、/resphere。
// 其余指令均已在客户端 chat.js 本地实现；走到这里的一律按未知指令处理。
_handleCommand(raw, channel, sess) {
  const p = sess && sess.player;
  if (!p) return;
  const parts = String(raw).trim().split(/\s+/).filter(Boolean);
  // 玩家名参数的【空格友好】版本：/kill Guest #0123、/tp me Guest #0123 …
  // 见 _splitArgs（游客名带空格，按空白拆词就会对不上人）。
  const word = parts[0] || '';
  const argText = String(raw).trim().slice(word.length).trim();
  const nargs = this._splitArgs(argText);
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
  } else if (cmd === '/set-level') {
    // /set-level <level>：仅限静态模式（LocalNet，无账户库）的调试指令 —— 联机服拒绝。
    // 把当前等级直接设为指定级、本级经验归零，并立刻重算主人物属性（等级基础生命/体伤）
    // 与天赋点（TP 由等级派生），最后推一份 talentsSync 让客户端 UI 立刻同步。
    if (this.accountsEnabled) {
      this._event(sess, { kind: 'sys', channel, text: 'Chat/Command/set-level/StaticOnly' });
      return;
    }
    const maxLv = (typeof XP_MAX_LEVEL === 'number') ? XP_MAX_LEVEL : 300;
    const raw = parts[1];
    const lv = Number(raw);
    if (raw == null || !Number.isInteger(lv) || lv < 1 || lv > maxLv) {
      this._event(sess, {
        kind: 'sys', channel,
        text: I18N.tf('Chat/Command/set-level/Usage', { 0: maxLv }, 'Usage: /set-level <level> (1-{0})'),
      });
      return;
    }
    const n = (typeof LevelMath !== 'undefined' && LevelMath && LevelMath.normalizeLevelXp)
      ? LevelMath.normalizeLevelXp(lv, 0)
      : { level: lv, xp: 0, xpNext: (typeof xpForLevel === 'function') ? xpForLevel(lv) : 0 };
    p.level = n.level;
    p.xp = n.xp;
    p.xpNext = (n.level >= maxLv) ? 0 : n.xpNext;
    // 立刻重算主人物属性：基础生命/体伤按新等级成长（wiki 口径，54 级封顶），
    // 并保持当前血量百分比；天赋点由等级实时派生（talentPointsForLevel）。
    if (typeof p.recompute === 'function') p.recompute();
    // 等级/经验属于持久状态：标脏后走既有写穿路径落库（静态模式无库，markDirty 为 no-op 或写本地）。
    if (typeof this.markDirty === 'function') this.markDirty(sess.id);
    // 立刻同步天赋点与属性面板：带一份最新 talentsInfo，客户端收到即刷新（不等 1.5s 轮询）。
    if (typeof this.talentsInfo === 'function') {
      this._event(sess, { kind: 'talentsSync', info: this.talentsInfo(sess.id) });
    }
    this._event(sess, {
      kind: 'sys', channel,
      text: I18N.tf('Chat/Command/set-level/Done', { 0: p.level }, 'Level set to {0}.'),
    });
  } else if (cmd === '/petal-hp') {
    // /petal-hp <slot 1..N> <hp>：把【自己主槽 N】里那一片花瓣的耐久改成 hp（测试用）。
    //   · 多体卡（Light / Pea 等）一格有多片实体：这一格所有活着的一起改，回报实际改了计数；
    //   · hp > 该片 maxHp 时把 maxHp 一起抬上去（不然会被血条钳成满血，测不到"高于原上限"）；
    //   · 只动权威副本的 hp：存活花瓣的 hp 随快照下发（FX_FIELDS），客户端下一份快照就同步。
    const slotArg = parseInt(parts[1], 10);
    const hpArg = parseFloat(parts[2]);
    const nSlot = (p.slots && p.slots.length) || 0;
    if (!Number.isInteger(slotArg) || slotArg < 1 || slotArg > nSlot) {
      this._event(sess, {
        kind: 'sys', channel,
        text: I18N.tf('Chat/Command/petal-hp/Usage', { 0: nSlot }, 'Usage: /petal-hp <slot 1-{0}> <hp>'),
      });
      return;
    }
    if (!Number.isFinite(hpArg) || hpArg <= 0) {
      this._event(sess, {
        kind: 'sys', channel,
        text: I18N.tf('Chat/Command/petal-hp/BadHp', {}, 'HP must be a positive number.'),
      });
      return;
    }
    const slotIndex = slotArg - 1;
    const list = (p.petals || []).filter((b) => b && !b.dead && b.slotIndex === slotIndex);
    if (!list.length) {
      this._event(sess, {
        kind: 'sys', channel,
        text: I18N.tf('Chat/Command/petal-hp/NoPetal', { 0: slotArg }, 'Slot {0} has no live petal.'),
      });
      return;
    }
    let hit = 0, maxSeen = 0;
    for (const b of list) {
      if (hpArg > (b.maxHp || 0)) b.maxHp = hpArg;   // 想测高于原上限的耐久：连上限一起抬
      b.hp = hpArg;
      if (b.maxHp > maxSeen) maxSeen = b.maxHp;
      hit++;
    }
    this._event(sess, {
      kind: 'sys', channel,
      text: I18N.tf('Chat/Command/petal-hp/Done',
        { 0: slotArg, 1: hpArg, 2: maxSeen, 3: hit },
        'Slot {0}: HP set to {1} (max {2}) on {3} petal(s).'),
    });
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
    // 参数校验：type 只认多节生物；hp 对【所有】物种都接受（测试耐久/击退用）。
    // 其余组合一律报错，避免"写了参数却没生效"。
    let hpOpt = 0;
    for (const k of Object.keys(opts)) {
      if (k === 'hp') continue;
      if (k !== 'type' || !chain || (opts[k] !== 'normal' && opts[k] !== 'long')) {
        this._event(sess, { kind: 'sys', channel, text: 'Chat/Command/summon/BadParam' }); return;
      }
    }
    if (opts.hp != null) {
      hpOpt = parseFloat(opts.hp);
      if (!Number.isFinite(hpOpt) || hpOpt <= 0) {
        this._event(sess, {
          kind: 'sys', channel,
          text: I18N.tf('Chat/Command/summon/BadHp', {}, 'HP must be a positive number.'),
        }); return;
      }
    }
    const n = Math.max(1, Math.min(count, 50));   // 上限保护，避免一次刷太多
    const px = p.x, py = p.y;
    // 摆位用的半径：n 只同物种同稀有度的个体半径完全一样，探一只就够（见 _summonMobR）。
    const mobR = this._summonMobR(type, rarity);
    // 整批先算好落点：序号逐个吃掉，保证任何两只都不会拿到同一个点
    const pts = this._summonPoints(n, mobR, px, py);
    const entBefore = this.ents.length;          // 记下起点：下面把这一批新实体的耐久改成 hp
    for (let i = 0; i < n; i++) {
      const pt = pts[i];
      if (chain) {
        // 多节生物：一次生成整条（链头用同一套摆位，其余节由 _spawnChain 沿弧摆）。
        // type=long 强制超长、type=normal 强制短版，不写参数则走自然规则
        //（只有 common 有 0.3% 概率长成超长个体）。
        this._spawnChain(type, pt.x, pt.y, rarity, null, opts.type);
      } else {
        this.addEnt('mob', mobId, rarity, 1, pt.x, pt.y);
      }
    }
    if (hpOpt > 0) {
      // 这一批（含多节生物的每一节）的耐久一起设成 hp：maxHp 与 hp 同值，避免被血条钳成满血。
      for (let i = entBefore; i < this.ents.length; i++) {
        const m = this.ents[i];
        if (!m) continue;
        m.maxHp = hpOpt;
        m.hp = hpOpt;
      }
    }
    InvulnFX.add(p, 'summon', 4);
    this._event(sess, { kind: 'sys', channel, text: 'Chat/Command/summon/Done' });
  } else if (cmd === '/kill') {
    // /kill <player>：杀死对应玩家（nargs 已按【最长玩家名】合并，"Guest #0333" 能整段命中）
    const target = this._matchPlayer(nargs[0]);
    if (!target) { this._event(sess, { kind: 'sys', channel, text: 'Chat/CommandError/TargetNotFound' }); return; }
    target.hp = 0;
    if (typeof target.die === 'function') target.die();
    this._event(sess, { kind: 'sys', channel, text: 'Chat/Command/kill/Done', args: { 0: target.name } });
  } else if (cmd === '/kill-mob') {
    // /kill-mob <mob_id> <rarity|all> <near|all> [count]：count 仅 near 时必填
    // count = 击杀的【实体数】（多节生物的每一节都算一只，与快照里的粒数一致）。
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
    // 遍历副本：死亡钩子（蚁卵 onDeath 召幼蚁等）会往 this.ents 里加新实体，
    // 直接迭代 live 数组会把这一批也扫进去（"杀了 3 只却连带清了刚刷出来的"）。
    const list = this.ents.slice();
    for (const m of list) {
      if (!m || m.dead || !m.type) continue;
      if (m.type.id !== mobId) continue;
      if (rarity !== 'all' && m.rarity !== rarity) continue;
      if (scope === 'near' && (m.x - px) * (m.x - px) + (m.y - py) * (m.y - py) > NEAR_R * NEAR_R) continue;
      // 伤害来源必须是【发指令的那个人】：
      //   · 不传 src 时 _hitMob 默认为 this.player —— 那是本世界的【第一个会话】，
      //     多会话下等于把经验发给了别人（实测：A 先入服、B 发指令，经验全进 A 的账）。
      //   · 传 p 之后 _hitMob 的同一套阵营闸门依然生效：玩家阵营的召唤物（蚁卵幼蚁）
      //     与 p 同阵营 -> 直接跳过，不会被指令误杀；不同阵营（含 team=2 的机械区）照杀。
      // 伤害要给【有限大数】：Infinity 会让 _hitMob 跳过伤害榜记账 -> 掉落一份都发不出来。
      if (this._hitMob(m, KILL_MOB_HIT_DMG, p)) killed++;   // 只在真正死亡时计入，避免假报成功
      if (killed >= count) break;
    }
    this._event(sess, { kind: 'sys', channel, text: 'Chat/Command/kill-mob/Done', args: { 0: killed } });
  } else if (cmd === '/tp') {
    // /tp <玩家> | /tp <玩家> me | /tp me <玩家> | /tp <x> <y> | /tp <地图> <x> <y>（管理员）
    this._tpCommand(nargs, channel, sess);
  } else if (cmd === '/goto-map') {
    // /goto-map <地图>：立刻换到指定地图（无转场黑幕；走与传送门同一条 transfer，
    // 只是带 instant=true —— 客户端 warpTo 跳过黑幕动画/预加载，直接加载目标图落地）。
    const mapName = String(parts[1] || '').trim().toLowerCase();
    if (!mapName) {
      this._event(sess, { kind: 'sys', channel, text: 'Chat/Command/goto-map/Usage' });
      return;
    }
    const cur = String(sess.world || '');
    if (cur && cur.toLowerCase() === mapName) {
      this._event(sess, { kind: 'sys', channel,
        text: I18N.tf('Chat/Command/goto-map/SameMap', { 0: mapName }, 'You are already on {0}.') });
      return;
    }
    const ok = !!(this.bus && this.bus.transferTo && this.bus.transferTo(sess, mapName, undefined, undefined, true));
    if (!ok) {
      this._event(sess, { kind: 'sys', channel,
        text: I18N.tf('Chat/Command/goto-map/BadMap', { 0: mapName }, 'Cannot go to {0}.') });
      return;
    }
    this._event(sess, { kind: 'sys', channel,
      text: I18N.tf('Chat/Command/goto-map/Done', { 0: mapName }, 'Went to {0}.') });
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

// /summon 摆位用到的两个函数（半径 + 落点）。都只读既有引擎口径，不新增尺寸表。
//
// 权威半径 = Mob 构造里算出来的 r（= collSize / 2，见 js/sim/mob.js —— 绘制、伤害、
// 推挤全部用这一个数）。这里探一只出来读它，绝不在本文件里另写一套 "视觉直径 × 稀有度"
// 的公式 —— 那样迟早和引擎的体型口径漂移。
_summonMobR(type, rarity) {
  const probe = new Mob(type, 0, 0, 1, rarity);
  const r = (probe && Number.isFinite(probe.r) && probe.r > 0) ? probe.r : 24;
  return r;
},

// 第 i 只的落点。i = 0 就是圆心（= 玩家脚下，单只召唤与旧行为一致）；
// 其余按黄金角螺旋铺开，间距随生物半径放大。
// 【禁止生成在墙体内】：每个候选点都过 _canSpawnAt（与自然生成同一个入口）；
// 压墙就顺着螺旋继续往后找，整整一圈都站不住才退回圆心 —— 宁可挤一点，也绝不生成在墙里。
// 一次召唤 n 只的【整批摆位】：从螺旋序号 0 起顺序取点，每只都吃掉一个序号 k，
// 所以【不同的个体不可能拿到同一个点】（以前每只各自从 k=i 往上扫，i=1 与 i=2 会同时
// 落到 k=5 这种同一个候选上 → 又叠成一坨）。压墙的点直接跳过、继续往后取，
// 死路（整片都站不住）时退回"只判禁行瓦片"的宽松检查，也不回圆心。
_summonPoints(n, mobR, cx, cy) {
  const spiral = (k) => {
    const rad = mobR * SUMMON_GAP_K * Math.sqrt(k + 0.5);
    const ang = k * SUMMON_GOLDEN_ANGLE;
    return { x: cx + Math.cos(ang) * rad, y: cy + Math.sin(ang) * rad };
  };
  const out = [];
  const wallR = Math.max(2, mobR * 0.5);
  let k = 0;
  const maxK = Math.max(64, n * SUMMON_PLACE_TRIES);
  for (let i = 0; i < n; i++) {
    let pt = null;
    while (k < maxK) {
      const cand = spiral(k);
      k++;
      if (this._canSpawnAt(cand.x, cand.y, mobR)) { pt = cand; break; }
    }
    if (!pt) {
      // 严格判定已经找完：宽松一遍（只看禁行瓦片），仍然不共用同一个 k
      while (k < maxK * 2) {
        const cand = spiral(k);
        k++;
        const blocked = this.map && this.map.mobBlockedAt ? this.map.mobBlockedAt(cand.x, cand.y, wallR) : false;
        if (!blocked) { pt = cand; break; }
      }
    }
    out.push(pt || spiral(i + n));       // 极端情况：至少每只一个独立序号
  }
  return out;
},
// ---------------- 传送玩家（管理员，/tp） ----------------
// 五种写法：
//   /tp <玩家>        把那【名玩家】传送到我脚下
//   /tp <玩家> me     同上（显式写法，语义完全一致）
//   /tp me <玩家>     把【我】传送到那名玩家脚下
//   /tp <x> <y>       把【我】传送到坐标（本图）
//   /tp <地图> [<x> <y>]  把【我】传送到另一张图（跨图）：给了坐标就落到坐标、否则落在出生点
// 【跨图】走 WorldSet.transferTo —— 和传送门【同一条路】（同一个 transfer、同一个 warp 事件），
// 玩家实体/背包/状态都跟着走，只是落点由这里给。以前这里一律"跨图拒绝"，
// 结果管理员想把人挪到另一张图只能用传送门走过去（用户报"没写跨服传送"）。
// 同图传送仍然只有一条实现：session.js 的 teleport()。
_tpCommand(args, channel, sess) {
  const p = sess && sess.player;
  if (!p) return;
  // 回执统一走 i18n：只下发【键 + 参数】，由客户端按自己当前的语言格式化
  //（服务端预翻译会把语言写死成服务端那一份，中文客户端会看到英文）。
  // fallback 只在键缺失时兜底（客户端格式化不了时用）。
  const say = (key, params, fallback) => {
    if (params) this._event(sess, { kind: 'sys', channel, text: key, args: params });
    else this._event(sess, { kind: 'sys', channel, text: key });
  };
  const sayTo = (s, key, params, fallback) => {
    if (!s) return;
    if (params) this._event(s, { kind: 'sys', channel, text: key, args: params });
    else this._event(s, { kind: 'sys', channel, text: key });
  };
  const usage = () => say('Chat/Command/tp/Usage', null,
    'Usage: /tp <player> | /tp <player> me | /tp me <player> | /tp <x> <y> | /tp <map> [<x> <y>]');
  const a0 = String(args[0] || '').trim();
  const a1 = String(args[1] || '').trim();
  const a2 = String(args[2] || '').trim();
  const isMe = (s) => s.toLowerCase() === 'me';
  if (!a0) return usage();

  // ---- 跨图坐标形式：/tp <地图> [<x> <y>] ----
  const mapArg = this._mapNamed(a0);
  if (mapArg) {
    if (!isMe(a0)) {
      const useXY = a1 && a2 && Number.isFinite(Number(a1)) && Number.isFinite(Number(a2));
      return this._tpCrossMap(sess, mapArg, useXY ? Number(a1) : null, useXY ? Number(a2) : null, say);
    }
  }

  // 坐标形式：两个参数都是有限数（玩家名不允许纯数字，不会和坐标冲突）
  const nx = Number(a0), ny = Number(a1);
  if (a1 && Number.isFinite(nx) && Number.isFinite(ny)) {
    const err = this.teleport(nx, ny, sess.id);
    if (err) return say(err, null, 'Walk there if you can.');
    return say('Chat/Command/tp/Done', { 0: Math.round(nx), 1: Math.round(ny) },
      'Teleported to ({0}, {1}).');
  }

  // 玩家形式：解析成"谁 移动到 谁 脚下"。anchor = 目的地那个人，moved = 被搬走的那个人。
  let moved = null, anchor = null;
  if (isMe(a0)) {
    if (!a1) return usage();
    moved = p;
    anchor = this._matchPlayer(a1);
  } else {
    if (a1 && !isMe(a1)) return usage();          // /tp A B 没有意义（A、B 谁是目的地？）
    anchor = p;
    moved = this._matchPlayer(a0);
  }
  if (!anchor || !moved) {
    return say('Chat/CommandError/TargetNotFound', null, 'Target not found.');
  }
  if (moved === anchor) return say('Chat/Command/tp/Self', null, 'That would be you.');
  // 目标必须在线：掉线保留期里的会话（detachedAt）人不在，搬了也没人看得到
  const msess = this._sessionOfPlayer(moved);
  if (!msess || msess.detachedAt) {
    return say('Chat/Command/tp/NotOnline', { 0: moved.name }, '{0} is not online.');
  }
  // 【跨图】：被搬的人与目的地不在同一张地图 -> 换图（走传送门同一条 transfer），
  // 落点就是 anchor 的坐标。换图成功后再报一句"在 <地图> 传送"。
  if (sess.world && msess.world && msess.world !== sess.world) {
    const toMap = (moved === p) ? String(msess.world) : String(sess.world);
    const dest = (moved === p) ? { x: anchor.x, y: anchor.y } : { x: p.x, y: p.y };
    const ok = !!(this.bus && this.bus.transferTo
      && this.bus.transferTo(moved === p ? sess : msess, toMap, dest.x, dest.y));
    if (!ok) {
      return say('Chat/Command/tp/DifferentMap', { 0: moved.name, 1: String(msess.world) },
        '{0} is on another map ({1}).');
    }
    if (moved === p) {
      say('Chat/Command/tp/ToTarget', { 0: anchor.name }, 'Teleported to {0}.');
    } else {
      say('Chat/Command/tp/ToMe', { 0: moved.name }, 'Teleported {0} to you.');
      sayTo(msess, 'Chat/Command/tp/Received', { 0: p.name }, '{0} teleported you.');
    }
    return;
  }
  // 落点 = anchor 当前脚下。toPlayer：那个点本来就站着人，不再拿整圆 canStandAt 判地形
  //（玩家贴着墙时会被无理由拒绝）；重叠由两端已有的玩家推挤解决。
  const err = this.teleport(anchor.x, anchor.y, msess.id, { toPlayer: true });
  if (err) return say(err, null, 'Walk there if you can.');
  if (moved === p) {
    say('Chat/Command/tp/ToTarget', { 0: anchor.name }, 'Teleported to {0}.');
  } else {
    say('Chat/Command/tp/ToMe', { 0: moved.name }, 'Teleported {0} to you.');
    // 被搬走的人也要知道是谁干的（否则就是"毫无征兆地瞬移"）
    sayTo(msess, 'Chat/Command/tp/Received', { 0: p.name }, '{0} teleported you.');
  }
},

// 地图名解析（跨图 /tp）：只有多图环境（有 WorldSet）才认得出地图名。
// 大小写不敏感；认不出返回 null（调用方当"不是地图名"继续按玩家/坐标解析）。
_mapNamed(name) {
  const n = String(name || '').trim().toLowerCase();
  if (!n || !this.bus || !this.bus.worlds) return null;
  for (const k of this.bus.worlds.keys()) if (String(k).toLowerCase() === n) return String(k);
  return null;
},

// 跨图传送（/tp <地图> [<x> <y>]）：把【发指令的人】搬到目标地图。
// 落点 = 给定坐标（目标图站不住就退回它的出生点）；没给坐标 = 目标图出生点。
// 走 WorldSet.transferTo —— 与传送门同一条路，客户端收到同一个 warp 事件后自己转场。
_tpCrossMap(sess, mapName, x, y, say) {
  const cur = String(sess && sess.world || '');
  if (cur && cur.toLowerCase() === mapName.toLowerCase()) {
    // 已经在这张图：给了坐标就退化成同图传送
    if (Number.isFinite(x) && Number.isFinite(y)) {
      const err = this.teleport(x, y, sess.id);
      if (err) return say(err, null, 'Walk there if you can.');
      return say('Chat/Command/tp/Done', { 0: Math.round(x), 1: Math.round(y) },
        'Teleported to ({0}, {1}).');
    }
    return say('Chat/Command/tp/SameMap', { 0: mapName }, 'You are already on {0}.');
  }
  const ok = !!(this.bus && this.bus.transferTo && this.bus.transferTo(sess, mapName, x, y));
  if (!ok) {
    return say('Chat/Command/tp/BadMap', { 0: mapName }, 'Cannot teleport to {0}.');
  }
  return say('Chat/Command/tp/ToMap', { 0: mapName },
    'Teleported to {0}.');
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
