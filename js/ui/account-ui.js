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
      btn.innerHTML = '<img src="assets/ui/btn-cog-red.svg?v=2" alt="">';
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
          <img src="assets/ui/btn-close.svg?v=2" alt="">
        </button>
      </div>
      <div class="set-tabs" id="accTabs">
        <button class="set-tab on" data-tab="login" id="accTabLogin">${I18N.t('UI/Account/Tab/Login')}</button>
        <button class="set-tab" data-tab="register" id="accTabRegister">${I18N.t('UI/Account/Tab/Register')}</button>
        <button class="set-tab hidden" data-tab="account" id="accTabAccount">${I18N.t('UI/Account/Tab/Account')}</button>
        <button class="set-tab hidden" data-tab="admin" id="accTabAdmin">${I18N.t('UI/Account/Tab/Admin')}</button>
      </div>
      <div class="win-body">
        <div class="set-panel" data-panel="login" id="accPanelLogin"></div>
        <div class="set-panel hidden" data-panel="register" id="accPanelRegister"></div>
        <div class="set-panel hidden" data-panel="account" id="accPanelAccount"></div>
        <div class="set-panel hidden" data-panel="admin" id="accPanelAdmin"></div>
      </div>`;
    root.appendChild(win);

    const $ = (id) => win.querySelector('#' + id);
    this.refs = {
      win, tabs: $('accTabs'),
      tabLogin: $('accTabLogin'), tabRegister: $('accTabRegister'),
      tabAccount: $('accTabAccount'), tabAdmin: $('accTabAdmin'),
      login: $('accPanelLogin'), register: $('accPanelRegister'),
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
    Account.onChange(() => { if (!this.refs.win.classList.contains('hidden')) this._render(); });
    this._render();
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
    const me = Account.me;
    const logged = !!(me && me.kind === 'user');
    const admin = Account.isAdmin();
    const r = this.refs;

    // 登录后"登录/注册"两栏直接消失；管理员多出"数据库"。
    r.tabLogin.classList.toggle('hidden', logged);
    r.tabRegister.classList.toggle('hidden', logged);
    r.tabAccount.classList.toggle('hidden', !logged);
    r.tabAdmin.classList.toggle('hidden', !admin);
    const shown = [r.tabLogin, r.tabRegister, r.tabAccount, r.tabAdmin]
      .filter((t) => !t.classList.contains('hidden'));
    // 只剩一栏时不画标签栏（一个孤零零的按钮没有意义）
    r.tabs.classList.toggle('hidden', shown.length <= 1);

    if (logged) this._renderAccount();
    else { this._renderLogin(); this._renderRegister(); }
    if (logged) r.register.innerHTML = '';
    if (admin) this._renderAdmin();
    else r.admin.innerHTML = '';

    // 当前分栏被隐藏了（登录/退登/换权限）-> 切到第一个可见分栏
    const cur = this._currentTab();
    if (shown.length && (!cur || !shown.some((t) => t.dataset.tab === cur))) {
      this._showTab(shown[0].dataset.tab);
    }
  },

  // 已登录：身份卡 + 退登。这是登录后唯一的内容，不再与登录表单并列。
  _renderAccount() {
    const box = this.refs.account;
    const me = Account.me;
    box.textContent = '';
    if (!me) return;

    const card = document.createElement('div');
    card.className = 'acc-card';
    const check = document.createElement('div');
    check.className = 'acc-check';
    check.textContent = '✓';
    const main = document.createElement('div');
    main.className = 'acc-main';
    const nm = document.createElement('div');
    nm.className = 'acc-name';
    nm.textContent = me.name;
    const meta = document.createElement('div');
    meta.className = 'acc-meta';
    meta.textContent = I18N.t('UI/Account/Id') + ' ' + me.id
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
    note.textContent = I18N.t('UI/Account/Logged/Note');
    box.appendChild(note);

    const out = document.createElement('button');
    out.className = 'acc-btn danger';
    out.id = 'accLogout';
    out.textContent = I18N.t('UI/Account/Logout');
    out.addEventListener('click', () => this._logout());
    box.appendChild(out);

    const note2 = document.createElement('div');
    note2.className = 'set-note';
    note2.textContent = I18N.t('UI/Account/LogoutNote');
    box.appendChild(note2);

    const msg = document.createElement('div');
    msg.className = 'acc-msg';
    msg.id = 'accLoginMsg';
    box.appendChild(msg);
  },

  // 游客：提示 + 登录表单
  _renderLogin() {
    const box = this.refs.login;
    box.textContent = '';

    const g = document.createElement('div');
    g.className = 'acc-guest';
    g.innerHTML = '<b>' + I18N.t('UI/Account/Guest/Title') + '</b><br>'
      + '<span>' + I18N.t('UI/Account/Guest/Note') + '</span>';
    box.appendChild(g);

    box.appendChild(this._field(I18N.t('UI/Account/Name'), 'accLoginName', 'text', 16));
    box.appendChild(this._field(I18N.t('UI/Account/Password'), 'accLoginPass', 'password', 128));

    const btn = document.createElement('button');
    btn.className = 'acc-btn';
    btn.id = 'accLoginBtn';
    btn.textContent = I18N.t('UI/Account/Login/Btn');
    btn.addEventListener('click', () => this._login());
    box.appendChild(btn);

    const msg = document.createElement('div');
    msg.className = 'acc-msg';
    msg.id = 'accLoginMsg';
    box.appendChild(msg);

    // 回车直接提交
    const onKey = (e) => { if (e.key === 'Enter') { e.preventDefault(); this._login(); } };
    box.querySelector('#accLoginName').addEventListener('keydown', onKey);
    box.querySelector('#accLoginPass').addEventListener('keydown', onKey);
  },

  _renderRegister() {
    const box = this.refs.register;
    box.textContent = '';
    // 玩家名输入框做大一号：这是"取名"这件事本身的分量
    box.appendChild(this._field(I18N.t('UI/Account/Name'), 'accRegName', 'text', 16, true));
    const warn = document.createElement('div');
    warn.className = 'acc-warn';
    warn.textContent = I18N.t('UI/Account/NameLock');
    box.appendChild(warn);
    box.appendChild(this._field(I18N.t('UI/Account/Password'), 'accRegPass', 'password', 128));
    box.appendChild(this._field(I18N.t('UI/Account/Password2'), 'accRegPass2', 'password', 128));

    const btn = document.createElement('button');
    btn.className = 'acc-btn';
    btn.id = 'accRegBtn';
    btn.textContent = I18N.t('UI/Account/Register/Btn');
    btn.addEventListener('click', () => this._register());
    box.appendChild(btn);

    const msg = document.createElement('div');
    msg.className = 'acc-msg';
    msg.id = 'accRegMsg';
    box.appendChild(msg);

    const onKey = (e) => { if (e.key === 'Enter') { e.preventDefault(); this._register(); } };
    for (const id of ['accRegName', 'accRegPass', 'accRegPass2']) {
      box.querySelector('#' + id).addEventListener('keydown', onKey);
    }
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
  async _login() {
    if (this._busy) return;
    const name = (this.refs.win.querySelector('#accLoginName').value || '').trim();
    const pass = this.refs.win.querySelector('#accLoginPass').value || '';
    if (!name || !pass) { this._msg('accLoginMsg', Account.errorText('bad_login'), 'err'); return; }
    this._busySet(true);
    this._msg('accLoginMsg', I18N.t('UI/Account/Busy'));
    const r = await Account.login(name, pass);
    this._busySet(false);
    if (!r.ok) { this._msg('accLoginMsg', Account.errorText(r.error), 'err'); return; }
    this._msg('accLoginMsg', I18N.t('UI/Account/Reconnect'), 'ok');
    setTimeout(() => this._backToStart(), 400);
  },

  async _register() {
    if (this._busy) return;
    const name = (this.refs.win.querySelector('#accRegName').value || '').trim();
    const p1 = this.refs.win.querySelector('#accRegPass').value || '';
    const p2 = this.refs.win.querySelector('#accRegPass2').value || '';
    if (name.length < 2 || name.length > 16) { this._msg('accRegMsg', Account.errorText('name_len'), 'err'); return; }
    if (p1.length < 8) { this._msg('accRegMsg', Account.errorText('pass_len'), 'err'); return; }
    if (p1 !== p2) { this._msg('accRegMsg', Account.errorText('pass_mismatch'), 'err'); return; }
    this._busySet(true);
    this._msg('accRegMsg', I18N.t('UI/Account/Busy'));
    const r = await Account.register(name, p1, p2);
    this._busySet(false);
    if (!r.ok) { this._msg('accRegMsg', Account.errorText(r.error), 'err'); return; }
    this._msg('accRegMsg', I18N.t('UI/Account/Reconnect'), 'ok');
    setTimeout(() => this._backToStart(), 400);
  },

  async _logout() {
    if (this._busy) return;
    this._busySet(true);
    this._msg('accLoginMsg', I18N.t('UI/Account/Busy'));
    const r = await Account.logout();
    this._busySet(false);
    if (!r.ok) { this._msg('accLoginMsg', Account.errorText(r.error), 'err'); return; }
    this._msg('accLoginMsg', I18N.t('UI/Account/Reconnect'), 'ok');
    setTimeout(() => this._backToStart(), 400);
  },

  // 身份变了 -> 不刷新页面：退回准备页重新 Connecting / Ready，服务端会按新账户重建会话与背包。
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
    const res = await Account.adminList(q, 0, 100);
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
    for (const a of this._rows) {
      const row = document.createElement('button');
      row.className = 'acc-item' + (a.id === this._sel ? ' on' : '');
      row.dataset.id = a.id;
      const kind = a.kind === 'guest' ? 'G' : 'U';
      // 封禁标记：列表里一眼能看出来（红色 "B"），不必逐个点开详情
      row.innerHTML = '<span class="acc-item-id">#' + a.id + '</span>'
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
    }
  },

  _onModalClosed() {
    this._sel = null;
    this._renderList();
    this._refreshList();
  },
};
