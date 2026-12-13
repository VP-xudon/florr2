// ui/guild-ui.js — 公会面板（青色浮层，贴右上角）+ 小队面板（左上角、状态框下方）
//
// 官方外观口径（见 dev/_spec_guild_squad_client.md）：
//   · 公会：青色纯色浮层贴屏幕右上角，✕ 关闭；无公会 / 有公会 / 有邀请 三种状态；
//     成员行 = 圆点（在线绿 / 离线红）+ 名字 + 所在地图 + (Leader) + Kick；
//     底部左「聊天开关」右「leave」。
//   · 小队：邀请制、最多 4 人；面板淡入，一行一名队员 = 名字 + 血条 + 方位箭头，自己那行高亮。
//
// 这个模块只做「界面 + 调接口」，权威状态全在服务端：
//   · 公会的成员关系落库（/api/guild/*），摘要随 /api/auth 下发（Account.me.guild / guildInvite）；
//   · 小队是会话级状态，只读快照 snap.sq，所有动作都走 Chat.send('/squad-…') 上行。
// 窗口互斥照项目硬规则：注册进 UI._windowTable()，开关只调 UI.setWindow('guild', v)。

const GuildUI = {
  refs: null,
  _info: null,        // /api/guild/info 回执缓存：{ guild, members:[{id,name,level,online,map,leader,…}] }
  _infoAt: 0,         // 上次拉取时刻（performance.now，仅用于"短时间内不重复拉"）
  _busy: false,       // 正在等接口回执：连点不会重复提交
  _err: '',           // 面板里的错误行（i18n 文本）
  _invSeen: false,    // 这条邀请是否已经在聊天里提示过（避免同一句刷两遍）
  _sqRows: null,      // sid -> { row, fill, arrow, sig }
  _sqSig: '',         // 成员名单签名：名单变了才重建 DOM

  // ---------------- 初始化 ----------------
  init() {
    if (this.refs) return;
    const root = document.getElementById('ui');
    if (!root) return;

    const win = document.createElement('div');
    win.id = 'guild';
    win.className = 'window hidden';
    win.innerHTML = `
      <!-- 窗口头与其它窗口同一套 chrome（.win-head / .win-title / .win-close） -->
      <div class="win-head">
        <span class="win-title"></span>
        <div class="win-subtitle" id="gdSubtitle"></div>
        <button class="win-close" id="gdClose" data-close="guild">
          <img src="assets/ui/btn-close.svg?v=2" alt="">
        </button>
      </div>
      <div class="gd-body">
        <!-- ① 无公会：一行说明 + 建会表单 -->
        <div class="gd-none" id="gdNone">${I18N.t('UI/Guild/None')}</div>
        <div class="gd-create" id="gdCreate">
          <div class="gd-create-row">
            <input class="gd-input gd-input-name" id="gdNameInput" type="text" maxlength="13"
                   autocomplete="off" spellcheck="false" placeholder="${I18N.t('UI/Guild/Name')}" />
            <input class="gd-input gd-input-tag" id="gdTagInput" type="text" maxlength="4"
                   autocomplete="off" spellcheck="false" placeholder="${I18N.t('UI/Guild/Tag')}" />
            <button class="gd-btn" id="gdCreateBtn" type="button">${I18N.t('UI/Guild/Create')}</button>
          </div>
          <div class="gd-hint" id="gdCreateHint">${I18N.t('UI/Guild/CreateHint')}</div>
        </div>

        <!-- ② 有邀请：You've been invited to: + 邀请人 + 公会名 + Accept / Decline -->
        <div class="gd-invite hidden" id="gdInvite">
          <div class="gd-inv-title">${I18N.t('UI/Guild/Invited')}</div>
          <div class="gd-inv-guild" id="gdInvGuild"></div>
          <div class="gd-inv-by" id="gdInvBy"></div>
          <div class="gd-inv-row">
            <button class="gd-btn" id="gdAcceptBtn" type="button">${I18N.t('UI/Guild/Accept')}</button>
            <button class="gd-btn gd-btn-ghost" id="gdDeclineBtn" type="button">${I18N.t('UI/Guild/Decline')}</button>
          </div>
          <div class="gd-inv-exp">${I18N.t('UI/Guild/ExpireHint')}</div>
        </div>

        <!-- ③ 有公会：大号公会名 + 标签 + 人数、MOTD 框、成员列表 -->
        <div class="gd-main hidden" id="gdMain">
          <div class="gd-name-row">
            <span class="gd-gname" id="gdGuildName"></span>
            <span class="gd-gtag" id="gdGuildTag"></span>
            <span class="gd-gcount" id="gdGuildCount"></span>
          </div>
          <div class="gd-motd hidden" id="gdMotd"></div>
          <div class="gd-motd-edit hidden" id="gdMotdEdit">
            <input class="gd-input gd-input-motd" id="gdMotdInput" type="text" maxlength="140"
                   autocomplete="off" spellcheck="false" placeholder="${I18N.t('UI/Guild/Motd')}" />
            <button class="gd-btn" id="gdMotdBtn" type="button">${I18N.t('UI/Guild/MotdSet')}</button>
          </div>
          <div class="gd-invite-row hidden" id="gdInviteRow">
            <input class="gd-input gd-input-name" id="gdInviteInput" type="text" maxlength="13"
                   autocomplete="off" spellcheck="false" placeholder="${I18N.t('UI/Guild/InviteHint')}" />
            <button class="gd-btn" id="gdInviteBtn" type="button">${I18N.t('UI/Guild/Invite')}</button>
          </div>
          <div class="gd-members" id="gdMembers"></div>
          <!-- 会长专属：入会申请（玩家从"搜索/推荐"发起的请求，在这里批准或忽略） -->
          <div class="gd-reqs hidden" id="gdReqs">
            <div class="gd-sec-title" id="gdReqsTitle"></div>
            <div class="gd-req-list" id="gdReqList"></div>
          </div>
        </div>

        <!-- ④ 无公会：公开招募 —— 搜索/推荐列表 + 请求加入 -->
        <div class="gd-find" id="gdFind">
          <div class="gd-sec-title" id="gdFindTitle"></div>
          <div class="gd-find-row">
            <input class="gd-input gd-input-name" id="gdFindInput" type="text" maxlength="13"
                   autocomplete="off" spellcheck="false" placeholder="${I18N.t('UI/Guild/SearchHint')}" />
            <button class="gd-btn" id="gdFindBtn" type="button">${I18N.t('UI/Guild/Search')}</button>
          </div>
          <div class="gd-find-list" id="gdFindList"></div>
        </div>

        <div class="gd-error hidden" id="gdError"></div>
      </div>
      <div class="gd-foot">
        <button class="gd-chat" id="gdChatBtn" type="button">
          <i class="gd-chat-box"><b class="gd-chat-fill"></b></i><span>${I18N.t('UI/Guild/ChatToggle')}</span>
        </button>
        <button class="gd-leave" id="gdLeaveBtn" type="button">${I18N.t('UI/Guild/Leave')}</button>
      </div>`;
    // 标题走 i18n（模板里那两行是空壳：直接在运行时填，避免模板串被转义）
    const tw = win.querySelector('.win-title');
    if (tw) tw.textContent = I18N.t('UI/Guild/Title');
    root.appendChild(win);

    // 小队面板：常驻 HUD（不是窗口，不参与互斥），贴左上角、淡入
    const sq = document.createElement('div');
    sq.id = 'squad';
    sq.className = 'squad-panel hidden';
    sq.innerHTML = `
      <div class="sq-head">
        <span class="sq-title">${I18N.t('UI/Squad/Title')}</span>
        <button class="sq-leave" id="sqLeaveBtn" type="button">${I18N.t('UI/Squad/Leave')}</button>
      </div>
      <div class="sq-rows" id="sqRows"></div>`;
    root.appendChild(sq);

    // 小队邀请提示：收到 Chat/Squad/Invited 时出现，带 Accept / Decline
    const invite = document.createElement('div');
    invite.id = 'sqInvite';
    invite.className = 'sq-invite hidden';
    invite.innerHTML = `
      <span class="sq-inv-text" id="sqInvText"></span>
      <button class="gd-btn" id="sqAcceptBtn" type="button">${I18N.t('UI/Squad/Accept')}</button>
      <button class="gd-btn gd-btn-ghost" id="sqDeclineBtn" type="button">${I18N.t('UI/Guild/Decline')}</button>`;
    root.appendChild(invite);

    const $ = (id) => win.querySelector('#' + id);
    const $r = (id) => root.querySelector('#' + id);
    this.refs = {
      win,
      close: $('gdClose'),
      none: $('gdNone'), create: $('gdCreate'),
      nameInput: $('gdNameInput'), tagInput: $('gdTagInput'), createBtn: $('gdCreateBtn'),
      createHint: $('gdCreateHint'),
      invite: $('gdInvite'), invGuild: $('gdInvGuild'), invBy: $('gdInvBy'),
      acceptBtn: $('gdAcceptBtn'), declineBtn: $('gdDeclineBtn'),
      main: $('gdMain'), gname: $('gdGuildName'), gtag: $('gdGuildTag'), gcount: $('gdGuildCount'),
      motd: $('gdMotd'), motdEdit: $('gdMotdEdit'), motdInput: $('gdMotdInput'), motdBtn: $('gdMotdBtn'),
      inviteRow: $('gdInviteRow'), inviteInput: $('gdInviteInput'), inviteBtn: $('gdInviteBtn'),
      members: $('gdMembers'), error: $('gdError'),
      // 公开招募（搜索/推荐 + 请求加入）与会长侧入会申请
      find: $('gdFind'), findTitle: $('gdFindTitle'), findInput: $('gdFindInput'),
      findBtn: $('gdFindBtn'), findList: $('gdFindList'),
      reqs: $('gdReqs'), reqsTitle: $('gdReqsTitle'), reqList: $('gdReqList'),
      chatBtn: $('gdChatBtn'), leaveBtn: $('gdLeaveBtn'),
      squad: $r('squad'), sqRows: $r('sqRows'), sqLeaveBtn: $r('sqLeaveBtn'),
      sqInvite: $r('sqInvite'), sqInvText: $r('sqInvText'),
      sqAcceptBtn: $r('sqAcceptBtn'), sqDeclineBtn: $r('sqDeclineBtn'),
    };
    const r = this.refs;

    // ---- 事件 ----
    r.close.addEventListener('click', () => this.toggle());
    r.createBtn.addEventListener('click', () => {
      this._act('guildCreate', r.nameInput.value.trim(), r.tagInput.value.trim());
    });
    // 输入框里回车 = 点同一个按钮（按钮本身不抢焦点，避免空格/回车穿透到游戏热键）
    r.nameInput.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') r.createBtn.click(); });
    r.tagInput.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') r.createBtn.click(); });
    r.motdInput.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') r.motdBtn.click(); });
    r.inviteInput.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') r.inviteBtn.click(); });
    r.acceptBtn.addEventListener('click', () => this._act('guildAccept'));
    r.declineBtn.addEventListener('click', () => this._act('guildDecline'));
    r.motdBtn.addEventListener('click', () => this._act('guildMotd', r.motdInput.value));
    r.inviteBtn.addEventListener('click', () => {
      const name = r.inviteInput.value.trim();
      if (!name) return;
      this._act('guildInvite', name).then((ok) => { if (ok) r.inviteInput.value = ''; });
    });
    r.leaveBtn.addEventListener('click', () => this._leave());
    // 搜索/推荐：回车 = 点搜索；输入清空后回车 = 回到推荐列表
    r.findBtn.addEventListener('click', () => {
      this._findQ = r.findInput.value.trim();
      this._find = null;
      this._pullFind(true).then(() => this._renderFind());
    });
    r.findInput.addEventListener('keydown', (e) => {
      e.stopPropagation();                       // 别让 WASD/空格热键吃进输入框
      if (e.key === 'Enter') r.findBtn.click();
    });
    r.chatBtn.addEventListener('click', () => {
      // 只在本地控制"是否接收公会频道"（与聊天窗口的四个勾选框同一份状态）
      if (typeof Chat === 'undefined' || !Chat.setChannelOpen) return;
      Chat.setChannelOpen('guild', !Chat.channelOpen('guild'));
      this._renderChatToggle();
    });
    r.sqLeaveBtn.addEventListener('click', () => { this._sendCmd('/squad-leave'); });
    r.sqAcceptBtn.addEventListener('click', () => { this._sendCmd('/squad-accept'); this._hideSquadInvite(); });
    r.sqDeclineBtn.addEventListener('click', () => { this._sendCmd('/squad-decline'); this._hideSquadInvite(); });

    // ---- 窗口表登记：Esc / 关闭全部窗口 / "有窗口打开时暂停" 全部自动生效 ----
    if (UI && UI._windowTable) {
      UI._windowTable().guild = {
        el: () => this.refs.win,
        // 打开时先按摘要画一次，再去拉成员列表（在线状态只有服务端知道）
        onOpen: () => { this._render(); this._pullInfo(); this._pullFind(); this._pullRequests(); },
      };
    }
    // 身份/公会摘要一变就重画（跨窗口同步、被踢、换会长都走这条）
    if (typeof Account !== 'undefined' && Account.onChange) {
      Account.onChange(() => {
        // 摘要变了（入会/退会/换会长/被踢/收到邀请）：面板开着就重画并重拉成员列表
        if (this._isOpen()) { this._render(); this._pullInfo(); this._pullFind(); }
        this._syncInviteFromAccount();
        this._refreshChatToggle();
      });
    }
    // 小队邀请只有一条下行线索：系统提示键 Chat/Squad/Invited（服务端不带结构化字段），
    // 所以在这里包一层 Chat.push —— 不改 chat.js 的消息处理，只是多看一眼系统消息。
    this._hookChat();
    this._render();
    this._syncInviteFromAccount();
    this._loop();
  },

  // 把系统提示键变成面板里的 Accept 入口：Chat.push 照旧执行，这里只旁听。
  _hookChat() {
    if (this._chatHooked) return;
    if (typeof Chat === 'undefined' || !Chat.push) return;
    this._chatHooked = true;
    const orig = Chat.push.bind(Chat);
    Chat.push = (ev) => {
      const out = orig(ev);
      try {
        if (ev && ev.kind === 'sys') {
          const k = String(ev.text || '');
          if (k === 'Chat/Squad/Invited') this._showSquadInvite();
          else if (k === 'Chat/Guild/Invited') this._invSeen = true;
          else if (k === 'Chat/Squad/Welcome' || k === 'Chat/Squad/Left') this._hideSquadInvite();
        }
      } catch (e) { /* 界面出错不能影响聊天 */ }
      return out;
    };
  },

  // 小队面板/邀请提示的每帧推进：面板内容是 DOM，用签名判重避免每帧重建。
  // 用 rAF 而不是游戏主循环：未入服（准备页）时也要能正确收起来。
  _loop() {
    const step = () => {
      requestAnimationFrame(step);
      try { this._tickSquad(); } catch (e) { /* 面板出错不打断主循环 */ }
    };
    requestAnimationFrame(step);
  },

  // ---------------- 开关 ----------------
  _isOpen() { return !!(this.refs && !this.refs.win.classList.contains('hidden')); },
  toggle() {
    if (!this.refs) return;
    // 互斥只走这一条路（Esc / 点空白处 / 开别的窗口都复用它）
    if (UI && UI.setWindow) UI.setWindow('guild', !this._isOpen());
  },

  // ---------------- 公会：渲染 ----------------
  _render() {
    const r = this.refs;
    if (!r) return;
    const me = (typeof Account !== 'undefined') ? Account.me : null;
    const g = (me && me.guild) || null;
    const inv = (me && me.guildInvite) || null;
    const leader = !!(g && g.leader);
    const offline = (typeof Account !== 'undefined' && Account.offline);

    // ① 无公会 / ② 有邀请 / ③ 有公会：三块互斥
    r.none.classList.toggle('hidden', !!g);
    r.create.classList.toggle('hidden', !!g);
    r.invite.classList.toggle('hidden', !inv);
    r.main.classList.toggle('hidden', !g);
    // ④ 公开招募（搜索/推荐）：只在【没有公会】时出现 —— 已经在会里的人不该还看到加入按钮
    if (r.find) r.find.classList.toggle('hidden', !!g);
    // 会长专属：入会申请区
    if (r.reqs) r.reqs.classList.toggle('hidden', !(g && leader));
    if (g && leader) this._pullRequests();

    if (inv) {
      r.invGuild.textContent = inv.name + (inv.tag ? ' [' + inv.tag + ']' : '');
      r.invBy.textContent = inv.from ? I18N.tf('UI/Guild/InvitedBy', { 0: inv.from }) : '';
    }

    if (g) {
      r.gname.textContent = g.name || '';
      r.gtag.textContent = g.tag ? '[' + g.tag + ']' : '';
      r.gcount.textContent = g.count ? '(' + g.count + ')' : '';
      // MOTD 框：只在设置了公告时出现（深蓝底）
      const motd = String(g.motd || '').trim();
      r.motd.classList.toggle('hidden', !motd);
      r.motd.textContent = motd;
      r.motdEdit.classList.toggle('hidden', !leader);
      r.inviteRow.classList.toggle('hidden', !leader);
      if (!leader) { r.motdInput.value = ''; r.inviteInput.value = ''; }
      this._renderMembers((this._info && this._info.guild && this._info.guild.id === g.id)
        ? this._info.members : null, leader);
      // 会长有人在会时不能退会（官方：先转让）—— 置灰并给提示
      const blockLeave = leader && g.count > 1;
      r.leaveBtn.disabled = blockLeave;
      r.leaveBtn.title = blockLeave ? I18N.t('Chat/CommandError/CannotLeaveGuildAsLeader') : '';
    } else {
      r.members.textContent = '';
      r.leaveBtn.disabled = true;      // 不在公会里：没什么可退
      r.leaveBtn.title = '';
    }
    // 没有公会也没邀请时，"leave" 与聊天开关都没有意义
    r.leaveBtn.classList.toggle('hidden', !g);
    r.createBtn.disabled = offline;
    this._renderChatToggle();
    this._errNow(this._err);
  },

  // 成员列表：圆点 + 名字 + 地图名 + (Leader) + Kick
  _renderMembers(list, leader) {
    const box = this.refs.members;
    box.textContent = '';
    if (!list) {
      // 还没拿到 /api/guild/info：先摆一行占位（拉回来会整块重画）
      const row = document.createElement('div');
      row.className = 'gd-row gd-row-wait';
      row.textContent = '…';
      box.appendChild(row);
      return;
    }
    for (const m of list) {
      const row = document.createElement('div');
      row.className = 'gd-row';
      const dot = document.createElement('i');
      dot.className = 'gd-dot ' + (m.online ? 'on' : 'off');
      dot.title = I18N.t(m.online ? 'UI/Guild/Online' : 'UI/Guild/Offline');
      const nm = document.createElement('span');
      nm.className = 'gd-mname';
      nm.textContent = m.name || '';
      row.appendChild(dot);
      row.appendChild(nm);
      if (m.map) {
        const mp = document.createElement('span');
        mp.className = 'gd-map';
        mp.textContent = I18N.t('Maps/' + m.map + '/Name', m.map);
        row.appendChild(mp);
      }
      if (m.leader) {
        const ld = document.createElement('span');
        ld.className = 'gd-leader';
        ld.textContent = I18N.t('UI/Guild/Leader');
        row.appendChild(ld);
      }
      const kick = document.createElement('button');
      kick.className = 'gd-kick';
      kick.type = 'button';
      kick.textContent = I18N.t('UI/Guild/Kick');
      // 不是会长 -> 置灰；会长不能踢自己（也踢不动会长那一行）
      kick.disabled = !leader || !!m.leader;
      if (kick.disabled) kick.title = I18N.t('Chat/CommandError/MustBeLeaderToDoThat');
      kick.addEventListener('click', () => this._act('guildKick', m.name));
      row.appendChild(kick);
      box.appendChild(row);
    }
  },

  _errNow(txt) {
    const el = this.refs.error;
    if (!el) return;
    el.textContent = txt || '';
    el.classList.toggle('hidden', !txt);
  },

  // ---------------- 公会：接口 ----------------
  // 搜索 / 推荐列表：空关键词 = 推荐（人多且没满员），有关键词 = 名字或标签包含。
  async _pullFind(force) {
    if (typeof Account === 'undefined' || Account.offline) return null;
    const me = Account.me;
    if (!me || me.guild) return null;                 // 已在会里就没什么可找的
    const q = (this._findQ || '');
    const now = performance.now();
    if (!force && this._find && this._findQ === q && now - this._findAt < 3000) return this._find;
    this._findAt = now;
    const r = await Account.guildSearch(q);
    if (r && r.ok) {
      this._find = r;
      this._findQ = q;
      if (this._isOpen()) this._renderFind();
    }
    return r;
  },

  // 会长：入会申请列表
  async _pullRequests(force) {
    if (typeof Account === 'undefined' || Account.offline) return null;
    const me = Account.me;
    if (!me || !me.guild || !me.guild.leader) return null;
    const now = performance.now();
    if (!force && this._reqs && now - this._reqsAt < 3000) return this._reqs;
    this._reqsAt = now;
    const r = await Account.guildRequests();
    if (r && r.ok) {
      this._reqs = r;
      if (this._isOpen()) this._renderReqs();
    }
    return r;
  },

  // 招募列表：一行一个公会（名字 [标签] 人数 会长），右侧是"请求加入 / 已申请"
  _renderFind() {
    const r = this.refs, box = r && r.findList;
    if (!box) return;
    box.textContent = '';
    const data = this._find;
    if (!data) { box.textContent = '…'; return; }
    const list = Array.isArray(data.list) ? data.list : [];
    if (!list.length) {
      const em = document.createElement('div');
      em.className = 'gd-row gd-row-wait';
      em.textContent = I18N.t('UI/Guild/NoMatch');
      box.appendChild(em);
      return;
    }
    for (const g of list) {
      const row = document.createElement('div');
      row.className = 'gd-row gd-find-row';
      const nm = document.createElement('span');
      nm.className = 'gd-mname';
      nm.textContent = g.name + (g.tag ? ' [' + g.tag + ']' : '');
      nm.title = g.motd || '';
      row.appendChild(nm);
      const cnt = document.createElement('span');
      cnt.className = 'gd-map';
      cnt.textContent = (g.count || 0) + '/' + (g.max || 100);
      row.appendChild(cnt);
      const by = document.createElement('span');
      by.className = 'gd-leader';
      by.textContent = g.leader || '';
      row.appendChild(by);
      const btn = document.createElement('button');
      btn.className = 'gd-kick gd-reqbtn';
      btn.type = 'button';
      const mine = (data.requested | 0) === g.id;
      btn.textContent = I18N.t(mine ? 'UI/Guild/Requested' : 'UI/Guild/RequestJoin');
      btn.disabled = mine || (g.count || 0) >= (g.max || 100);
      btn.addEventListener('click', () => this._reqJoin(g.id));
      row.appendChild(btn);
      box.appendChild(row);
    }
  },

  _renderReqs() {
    const r = this.refs, box = r && r.reqList;
    if (!box) return;
    box.textContent = '';
    if (r.reqsTitle) r.reqsTitle.textContent = I18N.t('UI/Guild/Requests');
    const list = (this._reqs && Array.isArray(this._reqs.list)) ? this._reqs.list : [];
    if (!list.length) {
      const em = document.createElement('div');
      em.className = 'gd-row gd-row-wait';
      em.textContent = I18N.t('UI/Guild/NoRequests');
      box.appendChild(em);
      return;
    }
    for (const q of list) {
      const row = document.createElement('div');
      row.className = 'gd-row';
      const nm = document.createElement('span');
      nm.className = 'gd-mname';
      nm.textContent = q.name || '';
      row.appendChild(nm);
      const lv = document.createElement('span');
      lv.className = 'gd-map';
      lv.textContent = 'Lv.' + (q.level || 1);
      row.appendChild(lv);
      const ok = document.createElement('button');
      ok.className = 'gd-kick gd-reqbtn';
      ok.type = 'button';
      ok.textContent = I18N.t('UI/Guild/Approve');
      ok.addEventListener('click', () => this._reqDecide(q.id, true));
      row.appendChild(ok);
      const no = document.createElement('button');
      no.className = 'gd-kick gd-reqbtn';
      no.type = 'button';
      no.textContent = I18N.t('UI/Guild/Reject');
      no.addEventListener('click', () => this._reqDecide(q.id, false));
      row.appendChild(no);
      box.appendChild(row);
    }
  },

  async _reqJoin(id) {
    if (this._busy || typeof Account === 'undefined') return;
    this._busy = true;
    this._err = '';
    try {
      const r = await Account.guildRequest(id);
      if (!r || !r.ok) this._err = this._errText(r && r.error);
      await this._pullFind(true);
    } catch (e) { this._err = this._errText('network'); }
    finally { this._busy = false; this._errNow(this._err); }
  },

  async _reqDecide(id, ok) {
    if (this._busy || typeof Account === 'undefined') return;
    this._busy = true;
    this._err = '';
    try {
      const r = ok ? await Account.guildReqAccept(id) : await Account.guildReqDecline(id);
      if (!r || !r.ok) this._err = this._errText(r && r.error);
      await Account.refresh();
      await this._pullInfo(true);
      await this._pullRequests(true);
    } catch (e) { this._err = this._errText('network'); }
    finally { this._busy = false; this._errNow(this._err); }
  },

  // 拉成员列表（在线状态 + 所在地图只有服务端知道）。3 秒内复用缓存，开面板不刷接口。
  async _pullInfo(force) {
    if (typeof Account === 'undefined' || Account.offline) return null;
    const me = Account.me;
    if (!me || !me.guild) { this._info = null; return null; }
    const now = performance.now();
    if (!force && this._info && now - this._infoAt < 3000) return this._info;
    this._infoAt = now;
    const r = await Account.guildInfo();
    if (r && r.ok) {
      this._info = r;
      if (this._isOpen()) this._render();
    }
    return r;
  },

  // 统一动作入口：调 Account.guildXxx，成功后重拉摘要 + 成员列表，再整块重画。
  async _act(fn, ...args) {
    if (this._busy) return false;
    if (typeof Account === 'undefined') return false;
    this._busy = true;
    this._err = '';
    try {
      const r = await Account[fn].apply(Account, args);
      if (!r || !r.ok) {
        this._err = this._errText(r && r.error);
        return false;
      }
      await Account.refresh();          // guild / guildInvite 都在摘要里
      await this._pullInfo(true);
      return true;
    } catch (e) {
      this._err = this._errText('network');
      return false;
    } finally {
      this._busy = false;
      this._render();
    }
  },

  // 退会：二次确认（会长还有别人时按钮已经置灰）
  _leave() {
    const g = Account && Account.me && Account.me.guild;
    if (!g) return;

    this._act('guildLeave');
  },

  // 接口错误码 -> 官方系统提示文案（与 /guild-* 指令的报错同一套键）
  _errText(code) {
    const map = {
      offline: 'Chat/CommandError/InternalError',
      network: 'Chat/CommandError/InternalError',
      already_in_guild: 'Chat/CommandError/AlreadyInGuild',
      must_have_name: 'Chat/CommandError/MustHaveNameToCreateGuild',
      must_level: 'Chat/CommandError/MustLevelToCreateGuild',
      name_len: 'Chat/CommandError/InvalidGuildName',
      name_chars: 'Chat/CommandError/InvalidGuildName',
      name_taken: 'Chat/CommandError/GuildCreateFailed',
      tag_len: 'Chat/CommandError/InvalidGuildTag',
      tag_chars: 'Chat/CommandError/InvalidGuildTag',
      tag_taken: 'Chat/CommandError/GuildTagAlreadyInUse',
      leader_cannot_leave: 'Chat/CommandError/CannotLeaveGuildAsLeader',
      must_be_leader: 'Chat/CommandError/MustBeLeaderToDoThat',
      player_not_found: 'Chat/CommandError/PlayerNotFound',
      player_already_in_guild: 'Chat/CommandError/PlayerAlreadyInGuild',
      player_has_pending_invite: 'Chat/CommandError/PlayerHasPendingGuildInvite',
      no_invite: 'Chat/CommandError/NoGuildInvite',
      invite_expired: 'Chat/CommandError/GuildInviteExpired',
      cannot_kick_self: 'Chat/CommandError/GuildCannotKickSelf',
      not_member: 'Chat/CommandError/PlayerNotFound',
      self: 'Chat/CommandError/TargetSelf',
      no_guild: 'Chat/Guild/None',
    };
    const key = map[code] || 'Chat/CommandError/InternalError';
    // 建会等级门槛：服务端文案带 {0}，客户端按规格里的 50 级填
    return I18N.tf(key, { 0: 50 });
  },

  // ---------------- 公会聊天开关 ----------------
  _refreshChatToggle() { if (this._isOpen()) this._renderChatToggle(); },
  _renderChatToggle() {
    const r = this.refs;
    if (!r || typeof Chat === 'undefined' || !Chat.channelOpen) return;
    r.chatBtn.classList.toggle('on', Chat.channelOpen('guild'));
  },

  // ---------------- 小队邀请 ----------------
  _showSquadInvite() {
    const r = this.refs;
    if (!r) return;
    r.sqInvText.textContent = I18N.t('Chat/Squad/Invited');
    r.sqInvite.classList.remove('hidden');
  },
  _hideSquadInvite() {
    if (this.refs) this.refs.sqInvite.classList.add('hidden');
  },
  // 公会邀请：摘要里出现 guildInvite 就补一条系统提示（走 /guild-invite 指令时服务端已经发过一条，
  // 这里用 _invSeen 去重），并让面板里的 Accept 入口亮起来。
  _syncInviteFromAccount() {
    if (typeof Account === 'undefined') return;
    const inv = Account.me && Account.me.guildInvite;
    if (!inv) { this._invSeen = false; return; }
    if (!this._invSeen) {
      this._invSeen = true;
      if (typeof Chat !== 'undefined' && Chat.push) {
        Chat.push({ kind: 'sys', text: I18N.tf('Chat/Guild/Invited', { 0: inv.name || '' }) });
      }
    }
  },

  // ---------------- 小队面板 ----------------
  _sendCmd(raw) {
    if (typeof Chat === 'undefined' || !Chat.send) return;
    Chat.send(raw);      // 原样上行：/squad-* 由服务端权威处理（见 server.js 的 cmdGuildSquad）
  },

  _tickSquad() {
    const r = this.refs;
    if (!r) return;
    const g = (typeof window !== 'undefined') ? window.__game : null;
    const sq = (g && g.joined && g.sq && g.sq.members && g.sq.members.length) ? g.sq : null;
    if (!sq) {
      if (!r.squad.classList.contains('hidden')) r.squad.classList.add('hidden');
      this._sqSig = '';
      return;
    }
    if (r.squad.classList.contains('hidden')) r.squad.classList.remove('hidden');
    const me = g.player;
    const myX = me ? me.x : 0, myY = me ? me.y : 0;

    // 名单签名：成员/顺序变了才重建行；血量与朝向每帧只改样式与文字
    let sig = String(sq.id) + '|';
    for (const m of sq.members) sig += m.sid + ',';
    if (sig !== this._sqSig) {
      this._sqSig = sig;
      this._buildSquadRows(sq);
    }
    const rows = this._sqRows;
    if (!rows) return;
    for (const m of sq.members) {
      const e = rows.get(m.sid);
      if (!e) continue;
      const ratio = (m.maxHp > 0) ? Math.max(0, Math.min(1, m.hp / m.maxHp)) : 0;
      const pct = (ratio * 100).toFixed(1) + '%';
      if (e.pct !== pct) { e.pct = pct; e.fill.style.width = pct; }
      // 血量颜色走项目唯一的合成器（纯色连续过渡，与游戏内血条同一口径）
      const col = (typeof hpBarColor === 'function') ? hpBarColor(ratio) : '#4fc23a';
      if (e.col !== col) { e.col = col; e.fill.style.background = col; }
      // 方位箭头：指向他相对我的方向（屏幕坐标系，箭头默认朝上 = 顺时针 0°）。
      // 只有"同一张图"才画：判据 = 他在本帧的远端玩家视图里（或就是我）。
      let rot = null;
      if (!m.me) {
        const v = g.remotePlayers ? g.remotePlayers.get(m.sid) : null;
        if (v && !v.gone) rot = Math.atan2(v.y - myY, v.x - myX) * 180 / Math.PI + 90;
      }
      if (rot == null) {
        if (!e.arrow.classList.contains('hidden')) e.arrow.classList.add('hidden');
      } else {
        if (e.arrow.classList.contains('hidden')) e.arrow.classList.remove('hidden');
        e.arrow.style.transform = 'rotate(' + rot.toFixed(1) + 'deg)';
      }
      if (e.dead !== !!m.dead) {
        e.dead = !!m.dead;
        e.row.classList.toggle('dead', e.dead);
      }
    }
  },

  _buildSquadRows(sq) {
    const r = this.refs;
    const box = r.sqRows;
    box.textContent = '';
    this._sqRows = new Map();
    for (const m of sq.members) {
      const row = document.createElement('div');
      row.className = 'sq-row' + (m.me ? ' me' : '');
      const nm = document.createElement('span');
      nm.className = 'sq-name';
      nm.textContent = m.name || '';
      const bar = document.createElement('span');
      bar.className = 'sq-bar';
      const fill = document.createElement('i');
      fill.className = 'sq-fill';
      bar.appendChild(fill);
      const arrow = document.createElement('i');
      arrow.className = 'sq-arrow';
      row.appendChild(nm); row.appendChild(bar); row.appendChild(arrow);
      box.appendChild(row);
      this._sqRows.set(m.sid, { row, fill, arrow, dead: null });
    }
  },
};
