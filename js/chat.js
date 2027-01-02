// chat.js — 全局聊天（服务器设定）
// 'use strict';
//
// 设计要点
//   · 聊天是【服务器全局设定】：客户端从不自己往历史里插消息，一律经 Net 上行、
//     由服务端路由后作为事件下行（见 net/server.js 的 LocalServer.sendChat）。
//     本模块只负责"收到事件 -> 记录/显示"，以及"用户输入 -> 上行"。
//   · 单一容器：收起态与展开态共用【同一个输入框】—— 左右边界、圆角、白底黑边
//     完全一致；打开时只是在它上方追加频道标签与历史，轮廓形状不变。
//   · 漂浮态：非输入态时，近期消息无边框直接叠在画面上，一段时间后渐隐。
//   · 约定：**红色字体一律为系统消息**（系统私信玩家）；普通消息为白字 +
//     金黄色频道标签/玩家名。文字统一 Ubuntu + 黑色描边（与画面内 canvas 同款）。

// 频道定义。标签颜色对齐稀有度/专用色：local=common(草绿)、squad=heal(粉)、guild=mythic(天蓝)、whisper=rare(紫蓝)。
// open = 默认是否勾选（= 默认接收该频道的消息）。四个频道默认全开。
const CHAT_CHANNELS = [
  { id: 'local',   open: true, color: RARITIES.common.color, nameKey: 'Chat/Channel/Local' },
  { id: 'squad',   open: true, color: HEAL_TEXT_COLOR,       nameKey: 'Chat/Channel/Squad' },
  { id: 'guild',   open: true, color: RARITIES.mythic.color, nameKey: 'Chat/Channel/Guild' },
  { id: 'whisper', open: true, color: RARITIES.rare.color,   nameKey: 'Chat/Channel/Whisper' }
];
// 发送范围/频道的标签配色（map=橙、global=紫；这两个只在指令/输入框出现，上方四选项卡不加）
const SCOPE_COLORS = {
  local: RARITIES.common.color, squad: HEAL_TEXT_COLOR, guild: RARITIES.mythic.color,
  whisper: RARITIES.rare.color, map: '#ff9f2e', global: '#b57cf0'
};
// 密语模式前缀 / 文字颜色（取自 Whisper 频道色）
const CHAT_WHISPER_COLOR = '#c9a6ff';
// 消息在漂浮态的最长存活时间（秒）：超时后渐隐消失
const CHAT_FADE_T = 6;
// 输入态历史区的最大高度（px）：超出即出现滚动条
const CHAT_MAX_H = 168;
// 系统消息专用色（约定：红 = 系统）
const CHAT_SYS_COLOR = '#ff0000';
// 频道标签 + 玩家名颜色（取自 notice2.PNG 实测）
const CHAT_NAME_COLOR = '#ffe763';

// 管理员指令：普通玩家的指令提示里【根本不列出】，真发出去也只会收到"没有权限"。
// 客户端这一层只负责体验，真正的闸门在服务端（js/net/chat-server.js 的 ADMIN_COMMANDS）。
const ADMIN_CMDS = new Set(['init', 'resphere', 'rot-speed', 'speed', 'reload', 'give',
  'tp', 'goto-map', 'summon', 'kill', 'kill-mob', 'map', 'global', 'print-players', 'set-level', 'petal-hp']);

const Chat = {
  channel: 'local',       // 当前发送范围：local / global / map / whisper
  whisperTarget: null,    // 密语对象（whisper 范围时生效）
  lastWhisperFrom: null,  // 最近一次密语对象（/reply 用）
  blocked: null,          // 本地屏蔽名单（Set，/unblock 用）
  pending: null,          // 待确认的多步骤指令（/tp 等；由 /sure 执行）
  history: [],            // 登入以来收到的全部可见消息（输入态显示，不删除）
  float: [],              // 漂浮态队列（带过期时间）
  inputMode: false,
  refs: null,
  _net: null,

  // DOM 与样式见 css/style.css 的 #chat 段；这里只负责行为。
  // net 可后补（Game.init 会调 bindNet），因为 UI.init 早于 Game 创建。
  init(net) {
    if (net) this._net = net;
    const root = document.getElementById('ui');
    if (!root) return;
    if (this.refs) return;          // 已初始化

    // 单一容器：收起/展开共用同一个输入框。左右边界由 #chat 固定，
    // 展开时只在输入框【上方】追加标签与历史（#chat 用 bottom 定位，自动向上生长）。
    const box = document.createElement('div');
    box.id = 'chat';
    box.className = 'collapsed';    // collapsed = 收起态（隐藏标签与历史）
    box.innerHTML = `
      <div class="chat-tabs" id="chatTabs"></div>
      <div class="chat-log" id="chatLog"></div>
      <div class="chat-inputrow">
        <span class="chat-chan" id="chatChanTag"></span>
        <input class="chat-input" id="chatInput" type="text" maxlength="200" autocomplete="off" />
      </div>`;
    root.appendChild(box);

    // 漂浮态图层：与输入框独立，保证"无边框直接显示"
    const floatLayer = document.createElement('div');
    floatLayer.id = 'chatFloat';
    floatLayer.className = 'chat-float';
    root.appendChild(floatLayer);

    const $ = (id) => box.querySelector('#' + id);
    this.refs = {
      box, tabs: $('chatTabs'), log: $('chatLog'),
      chanTag: $('chatChanTag'), input: $('chatInput'),
      inputRow: box.querySelector('.chat-inputrow'),
      floatLayer
    };

    // 频道标签
    for (const c of CHAT_CHANNELS) {
      const t = document.createElement('button');
      t.type = 'button';
      t.className = 'chat-tab' + (c.open ? ' on' : '');
      t.dataset.ch = c.id;
      t.innerHTML = `<i class="chat-box"><b class="chat-fill"></b></i><span></span>`;
      const sp = t.querySelector('span');
      sp.textContent = this.chanName(c);
      sp.style.color = c.color;   // 参考 notice2.PNG：频道文字按频道着色
      const fill = t.querySelector('.chat-fill');
      // 勾选/取消动画结束后清掉动画类，避免残留影响下次切换
      fill.addEventListener('animationend', () => fill.classList.remove('cbx-checking', 'cbx-unchecking'));
      // 点标签不抢焦点：否则输入框失焦会触发 exit() 收起聊天，勾选后就看不见标签了
      t.addEventListener('mousedown', (e) => e.preventDefault());
      t.addEventListener('click', () => this._toggleChannel(c));
      this.refs.tabs.appendChild(t);
    }
    this._syncChanTag();

    // 收起态显示在输入框里的提示文案（= 点击之前看到的那行字）
    this.refs.input.placeholder =
      I18N.t('UI/Chat/PromptKeyboardOrClick');

    // 输入框：Enter 发送/执行指令 / 空格触发范围切换 / Esc 退出；聚焦即视为进入输入态
    this.refs.input.addEventListener('keydown', (e) => {
      e.stopPropagation();                       // 别让游戏的全局快捷键收到
      if (e.key === 'Enter') {
        const text = this.refs.input.value.trim();
        if (!text) { this.exit(); }
        else if (text[0] === '/') {
          this._runCommand(text);            // 指令：本地处理（/summon /resphere 交服务端）
          this.refs.input.value = '';
          this._refreshCmdMode();            // 指令后保持展开，便于查看输出/新前缀
        } else {
          this._sendCurrent(text);           // 普通消息：按当前范围发送/密语
          this.refs.input.value = '';
          this._refreshCmdMode();
          this.exit();
        }
      } else if (e.key === 'Escape') {
        this.exit();
      } else if (e.key === ' ') {
        // 输入范围切换指令后按空格：立即切换（/local /global /map /whisper <名> /reply）或对 squad/guild 报错，并去掉指令
        const val = this.refs.input.value.trim();
        let m = /^\/(local|global|map)$/i.exec(val);
        if (m) {
          e.preventDefault();
          const sc = m[1].toLowerCase();
          if (sc !== 'local' && !this._isAdmin()) { this._sys('Chat/CommandError/NoPermission'); this.refs.input.value = ''; return; }
          this._setScope(sc); this.refs.input.value = ''; this._refreshCmdMode(); return;
        }
        m = /^\/(whisper|w)\s+(\S+)$/i.exec(val);
        if (m) { e.preventDefault(); this._setScope('whisper', m[2]); this.refs.input.value = ''; this._refreshCmdMode(); return; }
        m = /^\/(reply|r)$/i.exec(val);
        if (m && this.lastWhisperFrom) { e.preventDefault(); this._setScope('whisper', this.lastWhisperFrom); this.refs.input.value = ''; this._refreshCmdMode(); return; }
        m = /^\/(squad|guild)$/i.exec(val);
        if (m) { e.preventDefault(); this._setScope(m[1].toLowerCase()); this.refs.input.value = ''; this._refreshCmdMode(); return; }
        // /guild-* 与 /squad-* 是【服务端权威】的子指令：空格不要在这里拦，
        // 交给 _runCommand -> send() 原样上行（见 case 里的 default 分支）。
      }
    });
    // 输入变化：以 / 开头进入"指令提示"态（隐藏 [Local] 前缀，历史区改显匹配指令）
    this.refs.input.addEventListener('input', () => this._refreshCmdMode());
    this.refs.input.addEventListener('focus', () => this.enter());
    this.refs.input.addEventListener('blur', () => { if (this.inputMode) this.exit(); });
    // 整行（含前缀标签）可点，等价于点输入框
    this.refs.inputRow.addEventListener('mousedown', (e) => {
      if (e.target !== this.refs.input) { e.preventDefault(); this.refs.input.focus(); }
    });

    this._syncChrome();
  },

  chanName(c) { return I18N.t(c.nameKey, c.id); },

  // 该频道当前是否接收（= 选项卡勾选状态）。global / map 不在选项卡里，恒接收。
  _accepts(ch) {
    const c = CHAT_CHANNELS.find((x) => x.id === ch);
    return c ? c.open : true;
  },

  // 频道开关的外部读写（公会面板底部的「聊天开关」用，与上方四个勾选框是同一份状态）。
  // 只改状态与选项卡外观，不动"当前发送范围"——两者是独立概念。
  channelOpen(ch) { return this._accepts(ch); },
  setChannelOpen(ch, on) {
    const c = CHAT_CHANNELS.find((x) => x.id === ch);
    if (!c || this._accepts(ch) === !!on) return;
    c.open = !!on;
    if (!CHAT_CHANNELS.some((x) => x.open)) CHAT_CHANNELS[0].open = true;   // 至少订阅一个频道
    if (this.refs && this.refs.tabs) {
      for (const t of this.refs.tabs.children) {
        const d = CHAT_CHANNELS.find((x) => x.id === t.dataset.ch);
        if (!d) continue;
        const was = t.classList.contains('on');
        t.classList.toggle('on', !!d.open);
        if (was !== !!d.open) this._animBox(t, !!d.open);
      }
    }
  },

  // 当前账户是否有管理员权限（静态托管 = 开发沙盒，视为管理员）
  _isAdmin() {
    if (typeof Account === 'undefined') return true;
    return Account.isAdmin();
  },
  // 是否静态模式（连不上联机服、回退 LocalNet / 纯静态托管）：/set-level 仅在此模式可用。
  _isStaticMode() {
    const g = (typeof window !== 'undefined') ? window.__game : null;
    if (g && (g.netLocal || (g.net && g.net.isLocal))) return true;
    if (typeof Account !== 'undefined' && Account.offline) return true;
    return false;
  },

  // 网络层后补绑定：聊天必须走 Net 上行（服务器全局设定），不允许本地直插
  bindNet(net) { if (net) this._net = net; },

  // ---- 输入态开关 ----
  // 注意：切换的只是 #chat 上的 .collapsed 类 —— 输入框本身的位置/尺寸/边框不变。
  enter() {
    if (this.inputMode) { this.refs.input.focus(); return; }
    this.inputMode = true;
    this.refs.box.classList.remove('collapsed');
    this._refreshCmdMode();
    this._syncChrome();
    this.refs.input.focus();
  },
  // 【TAB = 打小队频道】（官方变更日志：前缀 /squad 或按 TAB 都能发给同队的人）
  // 不在小队里就只按普通 Enter 打开聊天，并给一句官方提示「你还不在一个小队里。」
  enterSquad() {
    this.enter();
    if (this.channel === 'squad') { this._syncChanTag(); return; }
    const g = (typeof window !== 'undefined') ? window.__game : null;
    if (g && g.sq && g.sq.members && g.sq.members.length) {
      // 走 _setScope：频道的唯一写入口（会同步输入框前缀 [Squad]），
      // 直接写 this.channel 会出现"实际发小队、前缀还写着 [Local]"。
      this._setScope('squad');
    } else {
      this._sys('Chat/SquadChannelNotInSquad');
    }
  },
  exit() {
    if (!this.inputMode) return;
    this.inputMode = false;
    this.refs.box.classList.add('collapsed');
    this.refs.input.blur();
    this._syncChrome();
  },
  toggle() { this.inputMode ? this.exit() : this.enter(); },

  // 频道标签 = 勾选框：点击切换该频道开/关（带勾选动画）。
  //   · 勾选 -> 同时设为当前发送频道；
  //   · 取消当前发送频道 -> 切到仍勾选的第一个；
  //   · 至少保留一个勾选频道（全取消时强制勾回 Local），保证始终有可发送频道。
  _toggleChannel(c) {
    c.open = !c.open;
    if (!CHAT_CHANNELS.some((x) => x.open)) CHAT_CHANNELS[0].open = true;   // 至少订阅一个频道
    for (const t of this.refs.tabs.children) {
      const ch = CHAT_CHANNELS.find((x) => x.id === t.dataset.ch);
      const on = !!(ch && ch.open);
      const was = t.classList.contains('on');
      t.classList.toggle('on', on);
      if (was !== on) this._animBox(t, on);
    }
    // 勾选框只控制"订阅哪些频道"；发送范围由 /local /global /map /whisper 指令切换，此处不改发送范围
  },

  // 播放勾选框动画：on = 绿块放大后变深灰；off = 先变红再缩到中心消失
  _animBox(tabEl, on) {
    const fill = tabEl.querySelector('.chat-fill');
    if (!fill) return;
    fill.classList.remove('cbx-checking', 'cbx-unchecking');
    void fill.offsetWidth;                 // 强制重排，确保重复切换时动画能重新触发
    fill.classList.add(on ? 'cbx-checking' : 'cbx-unchecking');
  },

  // 输入框内的发送范围前缀：[Local] / [Global] / [Map] / [→ 密语对象]
  _scopeName(ch) {
    if (ch === 'global') return I18N.t('Chat/Channel/Global');
    if (ch === 'map') return I18N.t('Chat/Channel/Map');
    const c = CHAT_CHANNELS.find((x) => x.id === ch);
    return c ? this.chanName(c) : (ch || 'Local');
  },
  _syncChanTag() {
    const tag = this.refs.chanTag;
    if (this.channel === 'whisper') {
      tag.textContent = '[@' + (this.whisperTarget || '') + ']';
      tag.style.color = SCOPE_COLORS.whisper;
    } else {
      tag.textContent = '[' + this._scopeName(this.channel) + ']';
      tag.style.color = SCOPE_COLORS[this.channel] || CHAT_NAME_COLOR;
    }
  },

  // ---- 指令提示态 / 频道切换指令 ----
  // 输入以 / 开头即进入指令态：隐藏 [Local] 前缀，历史区改显匹配的指令列表
  _refreshCmdMode() {
    const val = this.refs.input.value;
    const cmd = val[0] === '/';
    this.refs.chanTag.style.display = cmd ? 'none' : '';
    if (cmd) this._renderHints(val.slice(1).split(/\s+/)[0].toLowerCase());
    else this._renderLog();
  },
  // 枚举 i18n 里的全部指令名（来源：Chat/Command/<name>/Args）
  _allCommands() {
    // 不缓存：i18n 是边加载边补的（commands.txt 可能晚于第一次调用），
    // 而换账户不刷新页面会让"是否管理员"在同一个页面里变 —— 缓存任何一种都会读到过期的列表。
    // 只在输入 / 开指令提示时调用，遍历几百个键的代价可以忽略。
    const admin = this._isAdmin();
    const pack = (window.I18N && I18N.packs && I18N.packs.en_US) || {};
    const names = new Set();
    for (const k in pack) {
      const m = /^Chat\/Command\/([^/]+)\/Args$/.exec(k);
      if (m) names.add(m[1]);
    }
    return Array.from(names)
      .filter((n) => admin || !ADMIN_CMDS.has(n))
      .filter((n) => n !== 'set-level' || this._isStaticMode())
      .sort();
  },
  // 在历史区位置渲染匹配的指令：一条指令一个小半透明栏 = "/名 参数 - 介绍"
  _renderHints(token) {
    const log = this.refs.log;
    log.style.display = '';
    log.textContent = '';
    const list = this._allCommands().filter((n) => n.indexOf(token) === 0);
    for (const name of list) {
      const args = I18N.t('Chat/Command/' + name + '/Args', '');
      const desc = I18N.t('Chat/Command/' + name + '/Description', '');
      const bar = document.createElement('div');
      bar.className = 'chat-hint';
      const c1 = document.createElement('span');
      c1.className = 'chat-hint-cmd';
      c1.textContent = '/' + name + (args ? ' ' + args : '');
      const c2 = document.createElement('span');
      c2.className = 'chat-hint-desc';
      c2.textContent = desc ? '  ' + desc : '';
      bar.appendChild(c1); bar.appendChild(c2);
      log.appendChild(bar);
    }
    log.scrollTop = 0;
    log.style.maxHeight = CHAT_MAX_H + 'px';
  },
  // 执行一条指令（/xxx ...）。/guild-* 与 /squad-* /resphere 交服务端；其余本地实现。
  _runCommand(text) {
    const parts = text.split(/\s+/);
    const cmd = parts[0].replace(/^\//, '').toLowerCase();
    const args = parts.slice(1);
    if (ADMIN_CMDS.has(cmd) && !this._isAdmin()) { this._sys('Chat/CommandError/NoPermission'); return; }
    // /set-level 仅限静态模式（联机服由服务端同样拒绝）
    if (cmd === 'set-level' && !this._isStaticMode()) { this._sys('Chat/Command/set-level/StaticOnly'); return; }
    // 公会 / 小队的子指令（/guild-create、/squad-invite、/guild-accept …）：
    // 状态机全在服务端（server.js 的 cmdGuildSquad），客户端【原样上行】由它权威处理。
    if (/^(squad|guild)-/.test(cmd)) { this.send(text); return; }
    switch (cmd) {
      // 频道指令：不带参数 = 只切换发送范围；带参数 = 切过去并把这条直接发出去
      // （否则 `/global 你好` 会把"你好"吞掉，与提示里的 `/global <消息>` 不符）。
      case 'local': this._setScope('local'); if (args.length) this._sendCurrent(args.join(' ')); break;
      case 'global': this._setScope('global'); if (args.length) this._sendCurrent(args.join(' ')); break;
      case 'map': this._setScope('map'); if (args.length) this._sendCurrent(args.join(' ')); break;
      // 公会 / 小队频道：切发送范围；带参数时切过去直接发（服务端只投给同会 / 同队的人）
      case 'guild': this._setScope('guild'); if (args.length) this._sendCurrent(args.join(' ')); break;
      case 'squad': this._setScope('squad'); if (args.length) this._sendCurrent(args.join(' ')); break;
      case 'whisper':
      case 'w':
        // 目标玩家名可能带空格（"Guest #0123"）：按"最长玩家名优先"重新拆一次
        {
          const wa = this._splitArgs(text.replace(/^\S+\s*/, ''));
          const who = wa[0], msg = wa.slice(1).join(' ');
          if (!who) { this._sys('Chat/Command/WhisperUsage'); break; }
          if (msg) this._tryWhisper(who, msg);        // 带消息：校验在线后发
          else this._setScope('whisper', who);        // 仅目标：进入密语模式
        }
        break;
      case 'reply':
      case 'r':
        if (!this.lastWhisperFrom) { this._sys('Chat/Command/NoReply'); break; }
        if (args.length) this._tryWhisper(this.lastWhisperFrom, args.join(' '));
        else this._setScope('whisper', this.lastWhisperFrom);
        break;
      case 'help': this._help(args[0]); break;
      case 'rot-speed': this._rotSpeed(args[0]); break;
      case 'speed': this._speed(args[0]); break;              // /speed <倍数>：主人物最高移速倍率
      case 'reload': this._reloadCmd(args[0]); break;         // /reload <done/redo/pause>：自己的装填计时
      // 调试信息（碰撞箱 / 坐标 / 移速 / 花瓣转速 / 引擎计数）统一走 F3 调试屏幕，
      // 见 ui/debug-screen.js。
      case 'print-players': this._printPlayers(); break;
      case 'unblock': this._unblock(args[0]); break;
      case 'unblock-all': this._unblockAll(); break;
      // /give <player> <petal_id> <rarity> [count]：玩家名可能带空格（"Guest #0123"），
      // 所以参数从【去掉指令名后的原文】重新按"最长玩家名优先"拆，不能用上面的空白拆分。
      case 'give': this._give(this._splitArgs(text.replace(/^\S+\s*/, ''))); break;
      // /tp：<x> <y> 仍在本地标点、等 /sure 确认；玩家名 / me 这类语义交给服务端权威处理
      case 'tp':
        if (args.length >= 2 && isFinite(Number(args[0])) && isFinite(Number(args[1]))) this._tp(args);
        else this.send(text);
        break;
      case 'sure': this._sure(); break;            // /sure：确认当前【多步骤指令】
      case 'goto-map': this._gotoMap(args); break; // /goto-map <map>：立即换图（无黑幕）
      case 'init': this.send(text); break;        // /init <map>：交服务端按生成表初始化地图
      case 'resphere': this.send(text); break;   // 交服务端
      case 'set-level': this.send(text); break;  // 管理员指令：交服务端权威设置等级与经验
      case 'summon': this.send(text); break;      // 管理员指令，交服务端
      case 'petal-hp': this.send(text); break;    // 管理员指令：改自己某主槽花瓣的耐久
      case 'kill': this.send(text); break;        // 交服务端（匹配玩家并杀死）
      case 'kill-mob': this.send(text); break;    // 交服务端
      default: this._sys('Chat/Command/Unknown');
    }
  },
  // /goto-map <map>：立即换到指定地图。真正换图仍由服务端权威执行（transfer instant=true），
  // 这里只负责静态托管（LocalNet）下的地图懒加载：进程内服务端的世界靠客户端加载后
  // provideMap 登记，目标图还没加载过就先加载并登记，再把指令原样上行。
  _gotoMap(args) {
    const name = String(args[0] || '').trim().toLowerCase();
    if (!name) { this._sys('Chat/Command/goto-map/Usage'); return; }
    const g = (typeof window !== 'undefined') ? window.__game : null;
    if (!g || !g.net) { this._sys('Chat/CommandError/InternalError'); return; }
    if (g.net.isLocal && typeof g.loadMapAssets === 'function'
      && !(g.mapCache && g.mapCache.has(name))) {
      g.loadMapAssets(name).then((rec) => {
        if (rec && rec.map && typeof g.net.provideMap === 'function') g.net.provideMap(name, rec.map);
        this.send('/goto-map ' + name);
      }).catch(() => {
        this._sys(I18N.tf('Chat/Command/goto-map/BadMap', { 0: name }, 'Cannot go to {0}.'));
      });
      return;
    }
    this.send('/goto-map ' + name);
  },
  // /tp <x> <y>：先"标点"不传送 —— 地图上出现红点 + 红字提示，由 /sure 真正执行。
  _tp(args) {
    const x = Number(args[0]), y = Number(args[1]);
    if (args.length < 2 || !isFinite(x) || !isFinite(y)) { this._sys('Chat/Command/tp/Usage'); return; }
    this.pending = { kind: 'tp', x, y };
    if (this.onTpTarget) this.onTpTarget(x, y);     // Game 负责在世界/小地图上画红点
    this._sys(I18N.tf('Chat/Command/tp/Pending',
      { 0: Math.round(x), 1: Math.round(y) }));
  },

  // /sure：确认【当前待确认的多步骤指令】—— 不专属于 /tp，任何多步指令都走这里。
  _sure() {
    const pend = this.pending;
    if (!pend) { this._sys('Chat/Command/sure/Nothing'); return; }
    this.pending = null;
    if (pend.kind === 'tp') {
      const err = this.onTpConfirm ? this.onTpConfirm(pend.x, pend.y) : 'Chat/CommandError/InternalError';
      if (err) {
        if (this.onTpCancel) this.onTpCancel();
        this._sys(err);                             // 含 "Walk there if you can."
        return;
      }
      this._sys(I18N.tf('Chat/Command/tp/Done',
        { 0: Math.round(pend.x), 1: Math.round(pend.y) }));
    }
  },

  // 切换发送范围（local / global / map / whisper）
  _setScope(scope, target) {
    this.channel = scope;
    this.whisperTarget = (scope === 'whisper') ? (target || this.whisperTarget || '') : null;
    this._syncChanTag();
  },
  // 按当前范围发送：whisper -> 校验在线后密语；guild/squad -> 走对应频道上行；其余 -> 上行服务端
  _sendCurrent(text) {
    // global / map 是管理员频道：普通玩家在本地就拦掉，不用等服务端回一条红字
    if ((this.channel === 'global' || this.channel === 'map') && !this._isAdmin()) {
      this._sys('Chat/CommandError/NoPermission');
      return;
    }
    if (this.channel === 'whisper' && this.whisperTarget) {
      this._tryWhisper(this.whisperTarget, text);
    } else {
      // guild / squad：send() 会带上 this.channel，服务端只投给同公会 / 同小队的人；
      // 不在会 / 不在队时由服务端回一条 Chat/Guild/None（红字系统消息）。
      this.send(text);
    }
  },
  // 发一条密语：与普通聊天同一条路 —— 上行服务端，由服务端只投给目标玩家并回显给自己。
  // 不能在本地直接 push：那样对方永远收不到，且刷新后就没了。
  _whisper(target, text) {
    this.lastWhisperFrom = target;
    this.send(text, target);
  },
  // 本地已知的玩家名单：自己 + 快照里的远端玩家。  // 【不问服务端】—— 以前用 requestSync，联机下恒返回 undefined，导致 /give /w 全部失效。
  _playerList() {
    const g = (typeof window !== 'undefined') ? window.__game : null;
    const out = [];
    if (g && g.player && g.player.name) out.push({ name: g.player.name, self: true });
    if (g && g.remotePlayers) {
      for (const v of g.remotePlayers.values()) if (v && v.name) out.push({ name: v.name });
    }
    return out;
  },
  // 自己的名字（密语 [@self -> @its] 用）
  _selfName() {
    const g = (typeof window !== 'undefined') ? window.__game : null;
    return (g && g.player && g.player.name) ? g.player.name : 'You';
  },
  // 匹配玩家：全名 / 忽略大小写，以及 "#0333" -> "Guest #0333"（客人玩家）
  _matchPlayer(input) {
    if (!input) return null;
    const cands = this._playerList();
    const q = String(input).trim(), ql = q.toLowerCase();
    for (const pl of cands) {
      const pn = pl && pl.name;
      if (!pn) continue;
      if (pn === q || pn.toLowerCase() === ql) return pl;
      if (q[0] === '#' && pn.toLowerCase() === 'guest ' + ql) return pl;
    }
    return null;
  },
  // ---- 参数里有【带空格的玩家名】怎么办 ----
  // 游客名是 "Guest #0123"（中间有空格）：按空白拆词会把它拆成两个参数，
  // 于是 /give Guest #0123 basic rare 这种写法永远对不上人（以前只能写 "#0123"）。
  // 统一规则：从左往右扫，能整体吃掉一个【已知玩家名】就先吃（取最长匹配），剩下的才按空白拆。
  // 服务端 js/net/chat-server.js 的 _splitArgs 是同一套规则（两边的名单来源不同而已）。
  _splitArgs(text) {
    let rest = String(text || '').trim();
    const out = [];
    const names = this._playerList().map((x) => String(x.name || '')).filter(Boolean);
    while (rest) {
      const low = rest.toLowerCase();
      let hit = '';
      for (const n of names) {
        if (n.length <= hit.length) continue;
        const nl = n.toLowerCase();
        if (low === nl || (low.startsWith(nl) && /\s/.test(low.charAt(nl.length)))) hit = n;
      }
      if (hit) { out.push(rest.slice(0, hit.length)); rest = rest.slice(hit.length).trim(); continue; }
      const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest);
      out.push(m[1]);
      rest = (m[2] || '').trim();
    }
    return out;
  },
  // 发密语前的本地预检：只拦"密语自己"（本地能确定），目标是否存在交给服务端判定
  // —— 本地名单只有视野内的玩家，远处在线的人匹配不到并不等于不存在。
  _tryWhisper(input, text) {
    const pl = this._matchPlayer(input);
    const target = pl ? pl.name : String(input || '').trim();
    if (!target) { this._sys('Chat/Command/WhisperUsage'); return false; }
    if (pl && pl.name === this._selfName()) { this._sys('Chat/CommandError/WhisperSelf'); return false; }
    this._whisper(target, text);
    return true;
  },
  // 系统消息（红字）。str 既可是 i18n key，也可是已格式化的文本
  _sys(str) { this.push({ kind: 'sys', channel: this.channel, text: str }); },
  // 帮助输出：与指令匹配提示同格式（一个半透明栏：黄色指令 + 白色介绍）
  _pushHintLine(cmd, desc) {
    const m = { hint: true, cmd: cmd, desc: desc || '', born: performance.now() };
    this.history.push(m);
    this.float.push(m);   // 也进漂浮层：非焦点态也能看到 /help 等输出
    while (this.float.length > 30) this.float.shift();
  },
  _help(cmd) {
    if (cmd) {
      const c = cmd.replace(/^\//, '').toLowerCase();
      const a = I18N.t('Chat/Command/' + c + '/Args', '');
      const d = I18N.t('Chat/Command/' + c + '/Description', '');
      if (d) this._pushHintLine('/' + c + (a ? ' ' + a : ''), d);
      else this._sys('Chat/Command/Unknown');
    } else {
      for (const n of this._allCommands()) {
        const a = I18N.t('Chat/Command/' + n + '/Args', '');
        const d = I18N.t('Chat/Command/' + n + '/Description', '');
        this._pushHintLine('/' + n + (a ? ' ' + a : ''), d);
      }
    }
  },
  _rotSpeed(v) {
    const n = parseFloat(v);
    // 倍率只能在 0.1~1.0 之间：1.0 = 当前【最大转速】（会随 Faster 装备变化，不是固定值）
    if (!isFinite(n) || n < 0.1 || n > 1) { this._sys('Chat/Command/RotSpeed/Usage'); return; }
    ROT_SCALE = n;
    // 转速是【玩家属性】：本地立刻生效给反馈，同时上行服务端改权威副本。
    // 只改本地的话服务端仍按旧转速算花瓣位置，快照一到就被拉回去（一卡一卡）。
    const p = window.__game && window.__game.player;
    if (p) p.rotScale = n;
    this.send('/rot-speed ' + n);
    this._sys(I18N.tf('Chat/Command/RotSpeed/Set', { 0: n }));
  },
  // /speed <num>：主人物最高移动速度 = 默认速度 × num（玩家属性 speedMult，服务端权威）
  _speed(v) {
    const n = parseFloat(v);
    if (!isFinite(n) || n <= 0 || n > 10) { this._sys('Chat/Command/speed/Usage'); return; }
    MOVE_MULT = n;
    // 同上：移速必须两端一致，否则客户端预测跑得快、服务端按旧速度算 -> 反复拽回。
    const p = window.__game && window.__game.player;
    if (p) p.speedMult = n;
    this.send('/speed ' + n);
    this._sys(I18N.tf('Chat/Command/speed/Set', { 0: n }));
  },
  // /reload <done|redo|pause>：直接操作【自己】带装填属性花瓣的剩余装填时间。
  //   done  = 剩余时间归零（立刻加载好）
  //   redo  = 重新计算装填时间（重取 dur 并从 0 重新计时）
  //   pause = 暂停 / 继续
  // 装填计时同时存在于客户端预测副本与服务端权威副本：这里先本地生效（立即看到反馈），
  // 再把同一条指令上行服务端，两端严格一致；回执只由客户端打一条，服务端静默。
  _reloadCmd(arg) {
    const mode = String(arg || '').toLowerCase();
    if (mode !== 'done' && mode !== 'redo' && mode !== 'pause') {
      this._sys('Chat/Command/reload/Usage');
      return;
    }
    const g = window.__game;
    const p = g && g.player;
    const res = (p && typeof p.cmdReload === 'function') ? p.cmdReload(mode) : null;
    if (!res || !res.n) { this._sys('Chat/Command/reload/None'); return; }
    this.send('/reload ' + mode);
    const key = (mode === 'done') ? 'Chat/Command/reload/Done'
      : (mode === 'redo') ? 'Chat/Command/reload/Redo'
        : (res.paused ? 'Chat/Command/reload/Paused' : 'Chat/Command/reload/Resumed');
    this._sys(I18N.tf(key, { 0: res.n }, 'Reload updated for {0} petal slot(s).'));
  },

  _printPlayers() {
    const list = this._playerList();
    const names = list.map((p) => p.self ? (p.name + ' (you)') : p.name).join(', ');
    this._sys(I18N.tf('Chat/Command/PrintPlayers', { 0: names || 'Guest (you)' }));
  },
  // /give <player> <petal_id> <rarity> [count] —— 把花瓣卡发进目标玩家的"背包"
  // （= 背包画廊数量，与拾取掉落同一落点：UI.addGalleryCount）。
  // petal_id 支持数字 id 或 slug；rarity 为官方稀有度（common..eternal）；count 缺省 1。
  _give(args) {
    if (!args[0] || !args[1] || !args[2]) { this._sys('Chat/Command/Give/Usage'); return; }
    const pl = this._matchPlayer(args[0]);
    const me = this._selfName();
    if (!pl || pl.name !== me) {
      this._sys(I18N.tf('Chat/CommandError/GivePlayerNotFound', { 0: args[0] }));
      return;
    }
    // petal：数字 id / slug / key 均可
    const q = String(args[1]).trim().toLowerCase();
    const type = (typeof PETAL_TYPES !== 'undefined')
      ? PETAL_TYPES.find((t) => String(t.id) === q || t.slug === q || t.key === q)
      : null;
    if (!type) {
      this._sys(I18N.tf('Chat/CommandError/GiveInvalidPetal', { 0: args[1] }));
      return;
    }
    const rarity = String(args[2]).trim().toLowerCase();
    const valid = (typeof RARITY_ORDER !== 'undefined') ? RARITY_ORDER.join(', ')
      : Object.keys(RARITIES || {}).join(', ');
    if (typeof RARITIES === 'undefined' || !RARITIES[rarity]) {
      this._sys(I18N.tf('Chat/CommandError/GiveInvalidRarity', { 0: args[2], 1: valid }));
      return;
    }
    let count = 1;
    if (args[3] != null) {
      count = parseInt(args[3], 10);
      if (!isFinite(count) || count < 1 || count > 999) { this._sys('Chat/CommandError/GiveInvalidCount'); return; }
    }
    // 发卡必须由服务端记账（客户端不能凭空给背包加数）：走 'give' 请求，
    // 服务端再判一次管理员权限。回执带整份新背包，镜像跟着覆盖。
    const req = (this._net && this._net.request)
      ? this._net.request('give', { key: type.key + '|' + rarity, n: count })
      : null;
    if (!req) { this._sys('Chat/CommandError/InternalError'); return; }
    req.then((r) => {
      if (r && r.error) { this._sys(r.error); return; }
      if (r && r.inventory && typeof UI !== 'undefined' && UI._applyInventory) UI._applyInventory(r.inventory);
      const g = window.__game;
      if (g && UI.isBagVisible && UI.isBagVisible()) g.renderInventory();
      const rarName = (typeof I18N !== 'undefined') ? I18N.t('Rarities/' + rarity + '/Name', rarity) : rarity;
      this._sys(I18N.tf('Chat/Command/Give/Success',
        { 0: count, 1: type.name, 2: rarName, 3: pl.name }));
    }).catch(() => this._sys('Chat/CommandError/InternalError'));
  },
  _unblock(name) {
    if (!name) { this._sys('Chat/Command/Unknown'); return; }
    this.blocked = this.blocked || new Set();
    if (this.blocked.delete(name)) this._sys(I18N.tf('Chat/Command/Unblocked', { 0: name }));
    else this._sys(I18N.tf('Chat/Command/NotBlocked', { 0: name }));
  },
  _unblockAll() {
    this.blocked = this.blocked || new Set();
    this.blocked.clear();
    this._sys('Chat/Command/UnblockedAll');
  },
  _block(name) {
    if (!name) return;
    if (name === this._selfName()) return;
    this.blocked = this.blocked || new Set();
    this.blocked.add(name);
    this._sys(I18N.tf('Chat/Command/Blocked', { 0: name }));
  },

  // ---- 点聊天里的玩家名：小菜单（官方 UI/Chat/Player/*）----
  //   InviteToSquad 邀请至小队 / Whisper 发送密语 / Block 屏蔽
  // 邀请走 /squad-invite（服务端权威判权限、同图、等级、满员…），这里只负责发出去。
  _playerMenu(name, ev) {
    if (!name) return;
    this._closePlayerMenu();
    const box = document.createElement('div');
    box.id = 'chatPlayerMenu';
    box.className = 'chat-pmenu';
    const add = (key, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chat-pmenu-btn';
      b.textContent = I18N.t(key);
      b.addEventListener('click', (e2) => { e2.stopPropagation(); this._closePlayerMenu(); fn(); });
      box.appendChild(b);
    };
    add('UI/Chat/Player/InviteToSquad', () => this.send('/squad-invite ' + name));
    add('UI/Chat/Player/Whisper', () => { this.enter(); this._setScope('whisper', name); });
    add('UI/Chat/Player/Block', () => this._block(name));
    document.body.appendChild(box);
    const x = Math.min(Math.max(4, (ev && ev.clientX) || 4), Math.max(4, innerWidth - 190));
    const y = Math.min(Math.max(4, ((ev && ev.clientY) || 4) + 8), Math.max(4, innerHeight - 120));
    box.style.left = x + 'px';
    box.style.top = y + 'px';
    // 点别处关掉（capture 阶段 + 下一拍才挂，避免被本次点击立刻关掉）
    setTimeout(() => {
      this._pmenuClose = (e3) => { if (!box.contains(e3.target)) this._closePlayerMenu(); };
      document.addEventListener('mousedown', this._pmenuClose, true);
    }, 0);
  },
  _closePlayerMenu() {
    const b = document.getElementById('chatPlayerMenu');
    if (b && b.parentNode) b.parentNode.removeChild(b);
    if (this._pmenuClose) {
      document.removeEventListener('mousedown', this._pmenuClose, true);
      this._pmenuClose = null;
    }
  },

  // ---- 上行：用户发送 ----
  // target 非空 = 密语（服务端只投递给该玩家并回显给自己）；否则按当前发送范围上行。
  send(text, target) {
    if (!this._net) return false;
    // 只经网络层上行；服务端路由后再作为事件回来，客户端不自己插历史
    this._net.send({
      t: 'chat',
      channel: target ? 'whisper' : this.channel,
      text,
      target: target || null
    });
    return true;
  },

  // ---- 下行：收到一条消息/事件 ----
  // ev: { kind:'chat', channel, from, text } 普通消息
  //     { kind:'whisper', channel:'whisper', from|target, text } 密语（from=收到，target=自己发出）
  //     { kind:'sys',  channel, text }        系统私信（红字）
  push(ev) {
    // 勾选框决定"接收哪些频道"：取消勾选的频道收到的普通消息直接丢弃。
    // 系统消息不受勾选影响（指令回执、错误提示必须能看到）。
    if (ev.kind !== 'sys' && !this._accepts(ev.channel)) return;
    // 收到别人的密语 -> 记下来源，/reply 用它
    if (ev.kind === 'whisper' && ev.from) this.lastWhisperFrom = ev.from;
    const msg = {
      sys: ev.kind === 'sys',
      whisper: ev.kind === 'whisper',
      channel: ev.channel || this.channel,
      target: ev.target || null,
      from: ev.from || null,
      text: ev.text,
      // 系统消息的 text 是 i18n key（如 'Chat/Alone'），普通消息的 text 就是原文。
      // args：官方文案大量带 {0}（Chat/Squad/MemberJoined "{0}加入了小队。"），
      // 服务端只下发参数、由客户端按当前语言格式化 —— 服务端预翻译会把语言写死。
      label: ev.kind === 'sys'
        ? (ev.args ? I18N.tf(ev.text, ev.args) : I18N.t(ev.text, ev.text))
        : ev.text,
      // 可选文字颜色：Boss 击杀公告等"用稀有度配色"的系统消息会带 color；
      // 不带的系统消息继续用 CSS 默认红字。
      color: ev.color || null,
      born: performance.now()
    };
    this.history.push(msg);
    this.float.push(msg);
    // 漂浮态只保留最近若干条，避免堆满屏幕（/help 会一次性产生较多行，故上限放宽）
    while (this.float.length > 30) this.float.shift();
    if (this.inputMode) this._renderLog();
  },

  // ---- 渲染 ----
  // 输入态：完整历史（登入以来全部可见消息），超出高度出滚动条
  _renderLog() {
    const log = this.refs.log;
    log.textContent = '';
    if (!this.history.length) { log.style.display = 'none'; return; }   // 无历史：不显示空白信息栏
    log.style.display = '';
    for (const m of this.history) log.appendChild(this._line(m));
    log.scrollTop = log.scrollHeight;      // 始终滚到最新
    log.style.maxHeight = CHAT_MAX_H + 'px';
  },
  _line(m) {
    // 帮助/指令行：与指令提示同格式（一个半透明栏：黄色指令 + 白色介绍）
    if (m.hint) {
      const h = document.createElement('div');
      h.className = 'chat-hint';
      const c1 = document.createElement('span'); c1.className = 'chat-hint-cmd'; c1.textContent = m.cmd;
      const c2 = document.createElement('span'); c2.className = 'chat-hint-desc'; c2.textContent = m.desc ? '  ' + m.desc : '';
      h.appendChild(c1); h.appendChild(c2);
      return h;
    }
    const d = document.createElement('div');
    d.className = 'chat-line' + (m.sys ? ' sys' : (m.whisper ? ' whisper' : ''));
    if (m.sys) {
      // 系统消息：整行红字，无频道标签；带 color 的（Boss 击杀公告）用稀有度配色
      const s = document.createElement('span');
      s.className = 'chat-sys';
      s.textContent = m.label;
      if (m.color) s.style.color = m.color;
      d.appendChild(s);
      return d;
    }
    const tag = document.createElement('span');
    tag.className = 'chat-tag';
    if (m.whisper) {
      // 密语行：带 from = 收到（[@对方 -> @自己]），带 target = 自己发出（[@自己 -> @对方]）
      const me = this._selfName();
      tag.textContent = m.from ? ('[@' + m.from + ' -> @' + me + ']') : ('[@' + me + ' -> @' + (m.target || '') + ']');
      tag.style.color = SCOPE_COLORS.whisper;
      d.appendChild(tag);
      const tx = document.createElement('span');
      tx.className = 'chat-text';
      tx.textContent = m.text;
      d.appendChild(tx);
      return d;
    }
    tag.textContent = '[' + this._scopeName(m.channel) + ']';
    tag.style.color = SCOPE_COLORS[m.channel] || CHAT_NAME_COLOR;
    const nm = document.createElement('span');
    nm.className = 'chat-name';
    nm.textContent = (m.from || 'Guest') + ':';
    // 只有自己的名字用黄色（CHAT_NAME_COLOR），别人的一律白字（.chat-name 的默认色）
    if (m.from && m.from === this._selfName()) nm.style.color = CHAT_NAME_COLOR;
    // 别人的名字可点 -> 打开玩家菜单（邀请至小队 / 密语 / 屏蔽）
    if (m.from && m.from !== this._selfName()) {
      nm.classList.add('chat-name-click');
      nm.addEventListener('click', (e2) => { e2.stopPropagation(); this._playerMenu(m.from, e2); });
    }
    const tx = document.createElement('span');
    tx.className = 'chat-text';
    tx.textContent = m.text;
    d.appendChild(tag); d.appendChild(nm); d.appendChild(tx);
    return d;
  },
  // 漂浮态：无边框、无底色，直接叠在画面上；超时渐隐。
  // 由 UI 的覆盖层循环每帧调用（见 ui.js 的 Chat.tick）。
  tick(dt) {
    const layer = this.refs && this.refs.floatLayer;
    if (!layer || this.inputMode) return;
    const now = performance.now();
    // 过期移除
    for (let i = this.float.length - 1; i >= 0; i--) {
      if (now - this.float[i].born > CHAT_FADE_T * 1000) this.float.splice(i, 1);
    }
    // DOM 与队列按索引对齐：多了就删；某条消息变了就【整行替换】。
    // 外层类名（.chat-line / .sys / .whisper / .chat-hint）由 _line() 按消息类型生成，
    // 因此消息变化时必须整行替换：复用元素会让系统消息丢失 .sys 与红字样式。
    while (layer.children.length > this.float.length) {
      layer.removeChild(layer.lastChild);
    }
    for (let i = 0; i < this.float.length; i++) {
      const m = this.float[i];
      let el = layer.children[i];
      if (!el || el._msg !== m) {
        const fresh = this._line(m);
        fresh._msg = m;
        if (el) layer.replaceChild(fresh, el);
        else layer.appendChild(fresh);
        el = fresh;
      }
      const age = (now - m.born) / 1000;
      // 最后 1s 渐隐
      const a = age < CHAT_FADE_T - 1 ? 1 : Math.max(0, 1 - (age - (CHAT_FADE_T - 1)));
      el.style.opacity = a.toFixed(3);
    }
  },
  // 输入态与漂浮态互斥显示
  _syncChrome() {
    if (this.refs.floatLayer) {
      this.refs.floatLayer.classList.toggle('hidden', this.inputMode);
    }
  }
};
