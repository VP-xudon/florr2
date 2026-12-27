// ui/account-ui.js — 账户窗口（左上角红色齿轮按钮）
//
// 分栏规则（登录后不再出现"登录/注册"两栏）：
//   · 未登录（游客）：登录 / 注册
//   · 已登录普通账户：没有分栏，直接一张身份卡
//   · 已登录管理员：账户 / 数据库
//
// 数据库分栏只放"搜索 + 统计 + 列表"，选中某个玩家后由 AdminModal（屏幕正中的大弹窗）
// 负责编辑 —— 详情不再堆在窗口里，否则窗口一窄就没法做可视化背包。
//
// 样式全部复用设置窗口那一套（.window / .set-tabs / .set-panel），
// 主色取按钮图标 btn-cog-red.svg 的红 #B24949。

const AccountUI = {
  refs: null,
  _sel: null,        // 管理列表里当前高亮的账户 id（= 弹窗正在编辑的那个）
  _rows: [],
  _busy: false,

  init() {
    if (this.refs) return;
    // 账户体系不可用（python -m http.server 静态托管）：连按钮都不出现，
    // 那边直接按"有管理员权限的测试游客"跑。
    if (typeof Account === 'undefined' || Account.offline) return;

    const top = document.getElementById('topBtns');
    if (top) {
      const btn = document.createElement('button');
      btn.id = 'accBtn';
      btn.className = 'dockbtn';
      btn.tabIndex = -1;
      btn.innerHTML = '<img src="assets/custom/ui/btn-cog-red.svg?v=2" alt="">';
      btn.addEventListener('click', () => this.toggle());
      top.appendChild(btn);
      if (UI && UI._bindSimpleTip) UI._bindSimpleTip(btn, () => I18N.t('UI/Account/Title'));
    }

    const root = document.getElementById('ui');
    const win = document.createElement('div');
    win.id = 'account';
    win.className = 'window hidden';
    win.innerHTML = `
      <div class="win-head">
        <span class="win-title">${I18N.t('UI/Account/Title')}</span>
        <button class="win-close" id="accClose">
          <img src="assets/custom/ui/btn-close.svg?v=2" alt="">
        </button>
      </div>
      <div class="set-tabs" id="accTabs">
        <button class="set-tab on" data-tab="account" id="accTabAccount">${I18N.t('UI/Account/Tab/Account')}</button>
        <button class="set-tab hidden" data-tab="admin" id="accTabAdmin">${I18N.t('UI/Account/Tab/Admin')}</button>
      </div>
      <div class="win-body">
        <div class="set-panel" data-panel="account" id="accPanelAccount"></div>
        <div class="set-panel hidden" data-panel="admin" id="accPanelAdmin"></div>
      </div>`;
    root.appendChild(win);

    const $ = (id) => win.querySelector('#' + id);
    this.refs = {
      win, tabs: $('accTabs'),
      tabAccount: $('accTabAccount'), tabAdmin: $('accTabAdmin'),
      account: $('accPanelAccount'), admin: $('accPanelAdmin'),
      close: $('accClose'),
    };

    this.refs.close.addEventListener('click', () => this.toggle());
    this.refs.tabs.addEventListener('click', (e) => {
      const t = e.target.closest ? e.target.closest('.set-tab') : null;
      if (!t || t.classList.contains('hidden')) return;
      this._showTab(t.dataset.tab);
    });

    // 窗口表登记：Esc / 关闭全部窗口 / "有窗口打开时暂停" 全部自动生效
    if (UI && UI._windowTable) {
      UI._windowTable().account = { el: () => this.refs.win, onOpen: () => this._render() };
    }
    Account.onChange(() => {
      // 身份一变就重新问一次"该不该取名"：绑定是整页跳转回来的，
      // 回来后第一次 /api/auth 就带着 links，这一行就是把官方取名画面弹出来的地方。
      if (typeof NameScreen !== 'undefined') NameScreen.check(Account.me);
      // 两个账户撞了同一个第三方身份：弹合并窗口让玩家选留哪个（见 ui/merge-modal.js）
      if (typeof MergeModal !== 'undefined') MergeModal.check();
      if (!this.refs.win.classList.contains('hidden')) this._render();
    });
    this._render();
    if (typeof NameScreen !== 'undefined') NameScreen.check(Account.me);
    if (typeof MergeModal !== 'undefined') MergeModal.check();
  },

  toggle() {
    if (!this.refs) return;
    const open = !this.refs.win.classList.contains('hidden');
    if (UI && UI.setWindow) UI.setWindow('account', !open);
    else this.refs.win.classList.toggle('hidden', open);
  },

  _showTab(name) {
    for (const t of this.refs.tabs.children) t.classList.toggle('on', t.dataset.tab === name);
    for (const p of this.refs.win.querySelectorAll('.set-panel')) {
      p.classList.toggle('hidden', p.dataset.panel !== name);
    }
    if (name === 'admin') this._refreshList();
  },

  _currentTab() {
    for (const t of this.refs.tabs.children) if (t.classList.contains('on')) return t.dataset.tab;
    return null;
  },

  // ---------------- 渲染 ----------------
  _render() {
    if (!this.refs) return;
    const admin = Account.isAdmin();
    const r = this.refs;

    // 【取名进行中】整窗只报状态：身份卡、改名框、绑定按钮、登出、分栏全部不摆。
    // 这一屏唯一还剩的事就是在上面的取名框里取个名字，多摆任何一个可点的东西
    // 都会让玩家在两条流程之间乱点（改到一半的名字、绑定到一半的账号）。
    // 取名完成后 Account.onChange 会再触发一次 _render，内容自然恢复。
    if (this._pendingName()) {
      r.tabAdmin.classList.add('hidden');
      r.tabs.classList.add('hidden');
      r.admin.innerHTML = '';
      this._renderPending();
      return;
    }

    // 官方口径：只有一栏「账户」（游客 / 已绑定都在这），管理员多出「数据库」。
    r.tabAdmin.classList.toggle('hidden', !admin);
    const shown = [r.tabAccount, r.tabAdmin].filter((t) => !t.classList.contains('hidden'));
    r.tabs.classList.toggle('hidden', shown.length <= 1);

    this._renderAccount();
    if (admin) this._renderAdmin();
    else r.admin.innerHTML = '';

    // 当前分栏被隐藏了（登录/退登/换权限）-> 切到第一个可见分栏
    const cur = this._currentTab();
    if (shown.length && (!cur || !shown.some((t) => t.dataset.tab === cur))) {
      this._showTab(shown[0].dataset.tab);
    }
  },

  // 绑定完成了但名字还没取（NameScreen 那一屏还挂着）：账户处于 Pending。
  _pendingName() {
    return (typeof NameScreen !== 'undefined' && NameScreen.needsName)
      ? NameScreen.needsName(Account.me) : false;
  },

  // Pending 的整窗内容：只有一行标题 + 一句说明，没有任何按钮。
  _renderPending() {
    const box = this.refs.account;
    box.textContent = '';
    const wrap = document.createElement('div');
    wrap.className = 'acc-pending-full';
    const spin = document.createElement('div');
    spin.className = 'acc-pending-spin';
    const t = document.createElement('div');
    t.className = 'acc-pending-full-t';
    t.textContent = I18N.t('UI/Account/Pending/Title');
    const d = document.createElement('div');
    d.className = 'acc-pending-full-d';
    d.textContent = I18N.t('UI/Account/Pending/Note');
    wrap.appendChild(spin);
    wrap.appendChild(t);
    wrap.appendChild(d);
    box.appendChild(wrap);
  },

  // 账户面板（游客与已绑定共用）：身份卡 + 改名 + 第三方账号绑定。
  // 官方口径：不登录也能玩，存档跟着这台浏览器；想要跨设备才去绑一个第三方账号。
  _renderAccount() {
    const box = this.refs.account;
    const me = Account.me;
    box.textContent = '';
    if (!me) return;
    const links = Array.isArray(me.links) ? me.links : [];
    const ms = links.find((l) => l && l.provider === 'microsoft') || null;
    const gh = links.find((l) => l && l.provider === 'github') || null;
    const cp = links.find((l) => l && l.provider === 'cpoauth') || null;
    // 洛谷（云剪贴板取证）：subject 是 luogu:<uid>
    const lg = links.find((l) => l && l.provider === 'luogu') || null;
    // 任意一个 provider 绑上就算"正式账户"（名字才会定死、才有跨设备存档）
    const bound = !!(ms || gh || cp || lg);
    // Pending（绑定完成、名字还没取）在 _render() 里就被拦下来了，根本不会走到这里。

    // ---- 身份卡：绑定了就是绑定信息，没绑定就是游客 ----
    const card = document.createElement('div');
    card.className = 'acc-card' + (bound ? '' : ' guest');
    const check = document.createElement('div');
    check.className = 'acc-check';
    check.textContent = bound ? '✓' : '?';
    const main = document.createElement('div');
    main.className = 'acc-main';
    const nm = document.createElement('div');
    nm.className = 'acc-name';
    nm.textContent = me.name || '';
    const meta = document.createElement('div');
    meta.className = 'acc-meta';
    meta.textContent = I18N.t('UI/Account/Id') + ' ' + (me.uid != null ? me.uid : me.id)
      + ' · ' + I18N.t('UI/Account/Level') + ' ' + (me.level || 1);
    main.appendChild(nm);
    main.appendChild(meta);
    if (me.isAdmin) {
      const badge = document.createElement('span');
      badge.className = 'acc-badge';
      badge.textContent = I18N.t('UI/Account/Admin');
      main.appendChild(badge);
    }
    card.appendChild(check);
    card.appendChild(main);
    box.appendChild(card);

    const note = document.createElement('div');
    note.className = 'set-note';
    // 绑了多个 provider 时都列出来（一行一个，用 · 分隔），不静默丢掉其中一个
    const ids = [];
    if (gh) ids.push('GitHub: ' + (gh.name || gh.email || gh.subject));
    if (ms) ids.push('Microsoft: ' + (ms.email || ms.name || ms.subject));
    if (cp) ids.push('CP: ' + (cp.name || cp.email || cp.subject));
    if (lg) ids.push('Luogu: ' + (lg.name || lg.subject));
    note.textContent = bound
      ? I18N.tf('UI/Account/Bound/Note', { 0: ids.join(' · ') })
      : I18N.t('UI/Account/Guest/Note');
    box.appendChild(note);

    // ---- 改名（官方口径：随时能改，不唯一） ----
    box.appendChild(this._renameBlock());

    // ---- 第三方账号 ----
    // 【一个账户可以绑多个平台】：这里只给"还没绑的那几个"出按钮，已绑的列在上面那行
    // 身份说明里（Microsoft: x@y · GitHub: octocat · CP: cpuser），不会再出现"登录"按钮。
    // 已经绑过任意一个平台时，剩下按钮的文案从"用 X 登录"改成"绑定 X"——
    // 玩家这时候点它是【再加一个平台】，不是再登录一次，文案必须说清楚，
    // 否则看起来就像"我明明登录了，怎么还有登录按钮"。
    // 解绑只有管理端能做（/api/admin/unbind）：绑定是长期关系，自己解绑等于随手丢存档入口。
    // 三个平台【格式完全一致】（深底 + 白图标 + 白字，见 css 的 .acc-btn.oauth），
    // 与开始界面的 .connect-btn 同一套外观。
    const msBox = document.createElement('div');
    msBox.className = 'acc-ms';
    // ---- 身份断链提示 ----
    // 服务端刚为这枚 key 现开了一个游客号（Account.isNew），说明本机没找到旧的身份 key。
    // 老账号并没有消失：它身上还挂着第三方绑定，下面那些按钮就是找回入口
    // （/api/ms/start -> accountBySubject 命中老账户 -> 把这枚新 key 接过去，mode='login'）。
    // 没有这行提示时，用户只会看到"突然变成游客号"，根本不知道该点哪里。
    if (Account.isNew && !bound) {
      const rec = document.createElement('div');
      rec.className = 'acc-recover';
      const rt = document.createElement('div');
      rt.className = 'acc-recover-t';
      rt.textContent = I18N.t('UI/Account/Recover/Title');
      const rd = document.createElement('div');
      rd.className = 'acc-recover-d';
      rd.textContent = I18N.t('UI/Account/Recover/Note');
      rec.appendChild(rt);
      rec.appendChild(rd);
      msBox.appendChild(rec);
    }
    const bindBtn = (provider, label, enabled, logo) => {
      const b = document.createElement('button');
      b.className = 'acc-btn oauth ' + (provider === 'github' ? 'gh'
        : (provider === 'cpoauth' ? 'cp' : (provider === 'luogu' ? 'lg' : 'ms')));
      b.id = provider === 'github' ? 'accBindGh'
        : (provider === 'cpoauth' ? 'accBindCp' : (provider === 'luogu' ? 'accBindLg' : 'accBindMs'));
      const img = document.createElement('img');
      img.src = 'assets/custom/ui/' + logo + '?v=' + ASSET_VER;
      img.alt = '';
      const span = document.createElement('span');
      span.textContent = label;
      b.appendChild(img);
      b.appendChild(span);
      b.disabled = !(enabled !== false);
      // 洛谷不跳转：弹自己的窗口（两步 XHR，见 js/ui/luogu-ui.js）
      b.addEventListener('click', () => {
        if (provider === 'luogu') {
          if (typeof LuoguUI !== 'undefined') LuoguUI.open();
          return;
        }
        this._bindOauth(provider);
      });
      return b;
    };
    // 已经绑过任意平台 -> 文案走 "Add"（绑定）；一个都没绑 -> 走 "Bind"（登录）
    const pickLabel = (suffix, addSuffix) => I18N.t(bound ? addSuffix : suffix);
    if (!gh) msBox.appendChild(bindBtn('github',
      pickLabel('UI/Account/Gh/Bind', 'UI/Account/Gh/Add'), me.ghEnabled, 'gh-logo.svg'));
    if (!ms) msBox.appendChild(bindBtn('microsoft',
      pickLabel('UI/Account/Ms/Bind', 'UI/Account/Ms/Add'), me.msEnabled, 'ms-logo.svg'));
    if (!cp) msBox.appendChild(bindBtn('cpoauth',
      pickLabel('UI/Account/Cp/Bind', 'UI/Account/Cp/Add'), me.cpEnabled, 'cp-logo.svg'));
    // 洛谷：enabled 由服务端 luogu 配置决定（默认开，luogu.enabled=false 才关）
    if (!lg) msBox.appendChild(bindBtn('luogu',
      pickLabel('UI/Account/Lg/Bind', 'UI/Account/Lg/Add'), me.lgEnabled, 'lg-logo.png'));
    // 一个都没配置：只留一行说明，不摆点不动的假按钮
    if (!gh && !ms && !cp && !lg && me.ghEnabled === false && me.msEnabled === false
      && me.cpEnabled === false && me.lgEnabled === false) {
      const n = document.createElement('div');
      n.className = 'set-note';
      n.textContent = I18N.t('UI/Account/Oauth/Disabled');
      msBox.appendChild(n);
    }
    const msMsg = document.createElement('div');
    msMsg.className = 'acc-msg';
    msMsg.id = 'accMsMsg';
    msBox.appendChild(msMsg);
    box.appendChild(msBox);

    // ---- 退登：三个粒度（本设备 / 其它设备 / 全设备） ----
    // 本设备 = 这枚 key 作废（换新 key = 新游客）；其它设备 = 留本机；全设备 = 全作废（第三方绑定保留）。
    const outRow = document.createElement('div');
    outRow.className = 'acc-logout';
    const mkWay = (btnId, labelKey, fn) => {
      const b = document.createElement('button');
      b.className = 'acc-btn';
      b.id = btnId;
      b.textContent = I18N.t(labelKey);
      b.addEventListener('click', fn);
      outRow.appendChild(b);
    };
    mkWay('accLogoutDevice', 'UI/Account/LogoutDevice', () => this._logoutDevice());
    // 游客没有任何绑定：全设备退出就等于把这台机器永久锁在号外，所以这两个只在已绑定时出现
    if (bound) {
      mkWay('accLogoutOthers', 'UI/Account/LogoutOthers', () => this._logoutOthers());
      mkWay('accLogoutAll', 'UI/Account/LogoutAll', () => this._logoutAll());
    }
    box.appendChild(outRow);

    const msg = document.createElement('div');
    msg.className = 'acc-msg';
    msg.id = 'accLoginMsg';
    box.appendChild(msg);
  },

  // 绑定 = 整页跳到第三方授权页（回来后页面自己 /api/auth 就能看到新身份）
  _bindOauth(provider) {
    const p = (provider === 'github') ? 'github' : ((provider === 'cpoauth' || provider === 'cp') ? 'cpoauth' : 'microsoft');
    try { localStorage.setItem('florr_oauth_pending', p); } catch (e) { /* 隐私模式：忽略 */ }
    try {
      // startBind 是异步的（先 POST 换授权地址再跳转）；失败时把错误显示在窗口里，
      // 不能像以前那样同步 catch —— 那时异常根本来不及抛出来。
      Promise.resolve()
        .then(() => Account.startBind(p))
        .catch((e) => this._msg('accMsMsg', String(e && e.message || e), 'err'));
    } catch (e) { this._msg('accMsMsg', String(e && e.message || e), 'err'); }
  },

  async _logoutOthers() {
    if (this._busy) return;
    this._busySet(true);
    this._msg('accLoginMsg', I18N.t('UI/Account/Busy'));
    const r = await Account.logoutOthers();
    this._busySet(false);
    if (!r.ok) { this._msg('accLoginMsg', Account.errorText(r.error), 'err'); return; }
    this._msg('accLoginMsg', I18N.tf('UI/Account/LogoutOthers/Done', { 0: r.removed || 0 }), 'ok');
  },

  // 名字区块（官方口径）：
  //   · 游客【不能改名】—— 名字是系统发的 Guest #1234，这里只放一行说明；
  //   · 绑定之后弹官方取名画面（js/ui/name-screen.js）取一次，取完永久锁死；
  //   · 已锁 -> 只显示一行"名字永久"。
  _renameBlock() {
    const me = Account.me;
    const rn = document.createElement('div');
    rn.className = 'acc-rename';
    // 名字已定死：什么都不写（玩家不需要被解释，界面越干净越好）
    if (me && me.nameLocked) return rn;
    const bound = !!(me && me.links && me.links.length);
    // 游客：什么都不写（连输入框都不给；服务端也会回 403 name_guest_locked）
    if (!bound) return rn;
    // 已绑定但还没取名：官方画面没弹出来/被关掉过，这里留一个入口
    const btn = document.createElement('button');
    btn.className = 'acc-btn';
    btn.id = 'accRenameBtn';
    btn.textContent = I18N.t('UI/Account/Rename/Btn');
    btn.addEventListener('click', () => {
      if (typeof NameScreen !== 'undefined') { UI.setWindow('account', false); NameScreen.show(); }
    });
    rn.appendChild(btn);
    return rn;
  },

  _field(label, id, type, maxLen, big) {
    const row = document.createElement('label');
    row.className = 'acc-field';
    const sp = document.createElement('span');
    sp.textContent = label;
    const inp = document.createElement('input');
    inp.id = id;
    inp.type = type;
    inp.maxLength = maxLen;
    inp.autocomplete = 'off';
    inp.spellcheck = false;
    if (big) inp.className = 'big';
    row.appendChild(sp);
    row.appendChild(inp);
    return row;
  },

  _msg(id, text, kind) {
    const el = this.refs.win.querySelector('#' + id);
    if (!el) return;
    el.textContent = text || '';
    el.className = 'acc-msg' + (kind ? ' ' + kind : '');
  },

  _busySet(v) {
    this._busy = v;
    for (const b of this.refs.win.querySelectorAll('.acc-btn')) b.disabled = v;
  },

  // ---------------- 动作 ----------------
  async _logoutOthers() {
    if (this._busy) return;
    this._busySet(true);
    this._msg('accLoginMsg', I18N.t('UI/Account/Busy'));
    const r = await Account.logoutOthers();
    this._busySet(false);
    if (!r.ok) { this._msg('accLoginMsg', Account.errorText(r.error), 'err'); return; }
    this._msg('accLoginMsg', I18N.tf('UI/Account/LogoutOthers/Done', { 0: r.removed || 0 }), 'ok');
  },

  // 本设备退出：服务端解绑这枚 key，客户端换新 key 并退回准备页（新身份 = 新游客）。
  async _logoutDevice() {
    if (this._busy) return;
    this._busySet(true);
    this._msg('accLoginMsg', I18N.t('UI/Account/Busy'));
    const r = await Account.logoutDevice();
    this._busySet(false);
    if (!r.ok) { this._msg('accLoginMsg', Account.errorText(r.error), 'err'); return; }
    this._backToStart();
  },

  // 全设备退出：所有 key 作废（含本机），第三方绑定保留 —— 之后可用第三方登录回到这个号。
  async _logoutAll() {
    if (this._busy) return;

    // 全设备退出不可撤销（所有设备都要用第三方重新登录）：站内确认框，不用原生 confirm
    if (!(await UIConfirm.ask(I18N.tf('UI/Account/LogoutAll/Confirm', { 0: (Account.me && Account.me.name) || '' })))) return;
    this._busySet(true);
    this._msg('accLoginMsg', I18N.t('UI/Account/Busy'));
    const r = await Account.logoutAll();
    this._busySet(false);
    if (!r.ok) { this._msg('accLoginMsg', Account.errorText(r.error), 'err'); return; }
    this._backToStart();
  },
  // 退登后这枚 key 在服务端已经没有任何账户，先让 /api/auth 给它分配一个新游客，
  // 否则重连会变成"匿名会话"（能玩，但拿不到任何账户数据）。
  async _backToStart() {
    if (!Account.me && Account.refresh) { try { await Account.refresh(); } catch (e) { /* ignore */ } }
    if (UI && UI.setWindow) UI.setWindow('account', false);
    const g = (typeof window !== 'undefined') ? window.__game : null;
    if (g && g.returnToStartScreen) {
      if (g.applyAccountRuntime) g.applyAccountRuntime();     // 权限/调试模式按新身份重算
      g.returnToStartScreen();
    } else {
      try { location.reload(); } catch (e) { /* ignore */ }
    }
  },

  // ---------------- 管理面板：搜索 + 统计 + 列表 ----------------
  // 详情不在这里展开：点一行 -> AdminModal 在屏幕正中打开大弹窗。
  _renderAdmin() {
    const box = this.refs.admin;
    if (!box.dataset.built) this._buildAdmin(box);
  },

  _buildAdmin(box) {
    box.dataset.built = '1';
    box.innerHTML = `
      <div class="acc-toolbar">
        <input id="accSearch" placeholder="${I18N.t('UI/Account/Admin/Search')}">
        <button class="acc-btn sm" id="accRefresh">${I18N.t('UI/Account/Admin/Refresh')}</button>
      </div>
      <div class="acc-total" id="accTotal"></div>
      <div class="acc-list" id="accList"></div>
      <div class="acc-msg" id="accAdminMsg"></div>
      <div class="set-note">${I18N.t('UI/Account/Admin/OpenHint')}</div>`;
    box.querySelector('#accRefresh').addEventListener('click', () => this._refreshList());
    let t = null;
    box.querySelector('#accSearch').addEventListener('input', () => {
      clearTimeout(t);
      t = setTimeout(() => this._refreshList(), 250);
    });
  },

  // 外部（AdminModal 改完数据）刷新列表用
  refreshList() { if (Account.isAdmin() && this.refs) this._refreshList(); },

  async _refreshList() {
    if (!Account.isAdmin()) return;
    const box = this.refs.admin;
    if (!box.dataset.built) this._buildAdmin(box);
    const q = box.querySelector('#accSearch').value.trim();
    // 一次拿满（后端上限 200）：正式用户组 + 游客组都要能一屏看到，别被 100 条截断
    const res = await Account.adminList(q, 0, 200);
    if (!res.ok) { this._msg('accAdminMsg', Account.errorText(res.error), 'err'); return; }
    this._rows = res.rows || [];
    const total = box.querySelector('#accTotal');
    total.textContent = I18N.tf('UI/Account/Admin/Total',
      { 0: res.total, 1: res.stats.guests, 2: res.stats.users });
    this._renderList();
  },

  _renderList() {
    const list = this.refs.admin.querySelector('#accList');
    list.textContent = '';
    if (!this._rows.length) {
      const e = document.createElement('div');
      e.className = 'set-note';
      e.textContent = I18N.t('UI/Account/Admin/Empty');
      list.appendChild(e);
      return;
    }
    // 【分组】正式账户一组在前，游客一组在后（后端也是这个顺序）。
    // 两组各有一个小标题 + 数量，不会再混在一起。
    const secs = [
      { key: 'users', title: I18N.t('UI/Account/Admin/SecUsers'), rows: this._rows.filter((a) => a.kind !== 'guest') },
      { key: 'guests', title: I18N.t('UI/Account/Admin/SecGuests'), rows: this._rows.filter((a) => a.kind === 'guest') },
    ];
    for (const sec of secs) {
      if (!sec.rows.length) continue;
      const h = document.createElement('div');
      h.className = 'acc-sec';
      h.textContent = sec.title + ' · ' + sec.rows.length;
      list.appendChild(h);
      for (const a of sec.rows) this._appendRow(list, a);
    }
  },

  _appendRow(list, a) {
    const row = document.createElement('button');
    row.className = 'acc-item' + (a.id === this._sel ? ' on' : '');
    row.dataset.id = a.id;
    const kind = a.kind === 'guest' ? 'G' : 'U';
    // 封禁标记：列表里一眼能看出来（红色 "B"），不必逐个点开详情
    row.innerHTML = '<span class="acc-item-id">#' + (a.uid != null ? a.uid : a.id) + '</span>'
      + '<span class="acc-item-name">' + (a.name || '') + '</span>'
      + '<span class="acc-item-tag">' + kind + (a.isAdmin ? '·A' : '') + '</span>'
      + (a.banned ? '<span class="acc-item-ban" title="' + I18N.t('UI/Account/Admin/BanStatus') + '">B</span>' : '')
      + '<span class="acc-item-dot' + (a.online ? ' on' : '') + '"></span>';
    row.addEventListener('click', () => {
      this._sel = a.id;
      this._renderList();
      if (typeof AdminModal !== 'undefined') AdminModal.open(a.id, () => this._onModalClosed());
    });
    list.appendChild(row);
  },

  _onModalClosed() {
    this._sel = null;
    this._renderList();
    this._refreshList();
  },
};
