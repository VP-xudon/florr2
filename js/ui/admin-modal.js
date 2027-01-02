// ui/admin-modal.js — 管理端「玩家详情」大弹窗
//
// 为什么单独一个弹窗（而不是账户窗口里的详情区）：
//   · 编辑要同时看"账户信息"和"整背包卡片"，窗口只有 430px 宽，塞不下；
//   · 弹窗必须独立于 UI 的窗口互斥体系（打开它不关背包/设置，关窗口也不影响它），
//     所以它不登记进 UI._windowTable()，而是自己挂在 body 上的一层 fixed 容器。
//
// 交互约定：
//   · 屏幕正中、淡灰色蒙版铺满其余区域；蒙版吃掉所有点击，只有右上角 ✕ 能关。
//   · 允许叠加：每次 open 压入栈顶（z-index 递增），✕ 只关最上面那层。
//   · 背包 = 可视化卡片编辑：左栏是该玩家已有的卡，右栏是全部卡。
//       点右栏 +1，Shift+点右栏 +10；点左栏 -1，Shift+点左栏 清空该卡；
//       两栏之间可拖动（拖动是本弹窗自己的指针实现，不走 ui/drag.js 的全局拖拽）。
//   · 每次增删都走 /api/admin/inventory（op=add，负数是减），回执带整份背包，
//     界面只按回执渲染 —— 不在本地自己加减数字。
//
// 弹窗开着时游戏热键全部失效（js/game.js 的 keydown 里有一道 AdminModal.isOpen() 闸）。

const AdminModal = {
  CARD: 58,               // 弹窗内卡面边长（px）
  _stack: [],
  _seq: 0,
  _petals: null,          // key -> PETAL_TYPES 条目（懒建）

  get count() { return this._stack.length; },
  isOpen() { return this._stack.length > 0; },

  _petalMap() {
    if (this._petals) return this._petals;
    const m = new Map();
    if (typeof PETAL_TYPES !== 'undefined') for (const p of PETAL_TYPES) m.set(p.key, p);
    this._petals = m;
    return m;
  },
  _rarities() {
    return (typeof RARITY_ORDER !== 'undefined' && RARITY_ORDER.length)
      ? RARITY_ORDER : ['common'];
  },

  // ---------------- 打开 / 关闭 ----------------
  async open(id, onClose) {
    if (typeof Account === 'undefined' || !Account.isAdmin()) return null;
    const inst = {
      id, acc: null, inv: {}, online: false,
      rarity: this._rarities()[0],
      filter: '',
      _queue: Promise.resolve(),
      _closed: false,
      _suppressClick: false,
      _onClose: onClose || null,
    };
    this._build(inst);
    this._stack.push(inst);
    this._layout();

    const res = await Account.adminGet(id);
    if (inst._closed) return inst;
    if (!res.ok) { this._msg(inst, Account.errorText(res.error), 'err'); return inst; }
    inst.acc = res.account;
    inst.online = !!res.online;
    inst.lastIp = res.lastIp || '';
    inst.inv = (res.state && res.state.inventory) || {};
    // 主槽（已装上的花瓣）：管理端可以直接改，见 _renderSlots
    inst.slots = (res.state && Array.isArray(res.state.slots)) ? res.state.slots : [];
    // IP 封禁表是全局的（不按账户），每次打开详情都拉一次最新
    try {
      const ips = await Account.adminIpList();
      if (ips && ips.ok) inst.ipList = ips.ips || [];
    } catch (e) { /* 拿不到就显示空表，不影响其它功能 */ }
    this._fill(inst);
    return inst;
  },

  // ✕ 只关最上面一层
  closeTop() {
    const inst = this._stack[this._stack.length - 1];
    if (inst) this._close(inst);
  },

  closeAll() {
    for (const inst of this._stack.slice().reverse()) this._close(inst);
  },

  _close(inst) {
    if (inst._closed) return;
    inst._closed = true;
    const i = this._stack.indexOf(inst);
    if (i >= 0) this._stack.splice(i, 1);
    if (inst.wrap) inst.wrap.remove();
    this._layout();
    if (inst._onClose) { try { inst._onClose(); } catch (e) { /* ignore */ } }
  },

  // 栈内每层的 z-index 递增（叠加时上层压住下层）
  _layout() {
    for (let i = 0; i < this._stack.length; i++) {
      const w = this._stack[i].wrap;
      if (w) w.style.zIndex = String(1300 + i);
    }
  },

  // ---------------- DOM ----------------
  _build(inst) {
    const wrap = document.createElement('div');
    wrap.className = 'amodal-wrap';
    wrap.innerHTML = `
      <div class="amodal-mask"></div>
      <div class="amodal" role="dialog" aria-modal="true">
        <div class="amodal-head">
          <b class="amodal-name"></b>
          <span class="acc-item-id amodal-id"></span>
          <span class="acc-item-tag amodal-kind"></span>
          <span class="amodal-online"></span>
          <button class="win-close amodal-x" type="button">
            <img src="assets/custom/ui/btn-close.svg?v=2" alt="">
          </button>
        </div>
        <div class="amodal-body">
          <!-- 左栏：按「要干什么」分区，一区一张卡片。
               以前是 4 个 .amodal-colhead 直接堆在同一个滚动条里，标题、字段、
               危险按钮糊成一片，所以看着凌乱。现在每区自带标题行与边框，
               删除账户这种不可逆操作单独收进最底下的红色危险区。 -->
          <div class="amodal-col amodal-info">
            <div class="amodal-sec">
              <div class="amodal-sechead">${I18N.t('UI/Account/Admin/InfoTitle')}</div>
              <div class="acc-grid amodal-form">
                <label>${I18N.t('UI/Account/Admin/Level')}<input class="amodal-lv" type="number" min="1" max="300" value="1"></label>
                <label>${I18N.t('UI/Account/Admin/Xp')}<input class="amodal-xp" type="number" min="0" value="0"></label>
                <button class="acc-btn sm amodal-save" type="button">${I18N.t('UI/Account/Admin/Save')}</button>
              </div>
            </div>

            <div class="amodal-sec">
              <div class="amodal-sechead">${I18N.t('UI/Account/Admin/LinkTitle')}</div>
              <!-- 每个平台一行（微软 / GitHub / CP / 洛谷）：状态 + 输入框 + 换绑 / 解绑。
                   四个平台各管各的：换绑只动这一行，服务端 store.reBind 也只删这一个 provider。 -->
              <div class="amodal-linkrows"></div>
            </div>

            <div class="amodal-sec">
              <div class="amodal-sechead">
                ${I18N.t('UI/Account/Admin/BanTitle')}
                <span class="amodal-banstatus"></span>
              </div>
              <div class="acc-grid amodal-banform">
                <label>${I18N.t('UI/Account/Admin/BanAmount')}<input class="amodal-banamount" type="number" min="1" step="1" value="1"></label>
                <label>${I18N.t('UI/Account/Admin/BanUnit')}
                  <select class="amodal-banunit">
                    <option value="minute">${I18N.t('UI/Account/Admin/BanUnitMinute')}</option>
                    <option value="hour">${I18N.t('UI/Account/Admin/BanUnitHour')}</option>
                    <option value="day" selected>${I18N.t('UI/Account/Admin/BanUnitDay')}</option>
                    <option value="month">${I18N.t('UI/Account/Admin/BanUnitMonth')}</option>
                    <option value="year">${I18N.t('UI/Account/Admin/BanUnitYear')}</option>
                  </select>
                </label>
              </div>
              <div class="acc-grid amodal-banacts">
                <label class="amodal-banpermlabel">
                  <input class="amodal-banperm" type="checkbox">
                  ${I18N.t('UI/Account/Admin/BanPermanent')}
                </label>
                <button class="acc-btn sm danger amodal-banapply" type="button">${I18N.t('UI/Account/Admin/BanApply')}</button>
                <button class="acc-btn sm amodal-unban" type="button">${I18N.t('UI/Account/Admin/Unban')}</button>
              </div>
            </div>

            <div class="amodal-sec">
              <div class="amodal-sechead">${I18N.t('UI/Account/Admin/IpTitle')}</div>
              <div class="amodal-iprow">
                <span class="amodal-lastip" title="${I18N.t('UI/Account/Admin/IpLastHint')}"></span>
                <button class="acc-btn sm danger amodal-banlastip" type="button">${I18N.t('UI/Account/Admin/IpBanLast')}</button>
              </div>
              <div class="acc-grid">
                <input class="amodal-ipinput" type="text" maxlength="64"
                       placeholder="${I18N.t('UI/Account/Admin/IpPlaceholder')}">
                <button class="acc-btn sm danger amodal-banip" type="button">${I18N.t('UI/Account/Admin/IpBan')}</button>
              </div>
              <div class="amodal-iplist"></div>
            </div>
          </div>

          <div class="amodal-col amodal-bagpane" data-pane="bag">
            <div class="amodal-colhead">
              <b>${I18N.t('UI/Account/Admin/SlotsTitle')}</b>
              <span class="amodal-slotnote">${I18N.t('UI/Account/Admin/SlotsHint')}</span>
            </div>
            <div class="amodal-slots"></div>
            <div class="amodal-colhead">
              <b>${I18N.t('UI/Account/Admin/BagTitle')}</b>
              <span class="amodal-bagcount"></span>
              <button class="acc-btn sm danger amodal-clearbag" type="button">${I18N.t('UI/Account/Admin/ClearBag')}</button>
            </div>
            <div class="amodal-grid amodal-bag"></div>
            <div class="set-note amodal-baghint">${I18N.t('UI/Account/Admin/BagHint')}</div>
          </div>

          <div class="amodal-col amodal-allpane" data-pane="all">
            <div class="amodal-colhead">
              <b>${I18N.t('UI/Account/Admin/AllTitle')}</b>
              <input class="amodal-search" placeholder="${I18N.t('UI/Account/Admin/SearchPetal')}">
            </div>
            <div class="amodal-rars"></div>
            <div class="amodal-grid amodal-all"></div>
          </div>
        </div>
        <!-- 状态栏钉在弹窗底部：以前它在左栏最下面，左栏一滚就看不见，
             点了"保存/封禁"却没有任何反馈，这也是"凌乱"的一部分。
             右端是危险区（删除账户）—— 与上面的日常操作彻底分开，
             而且不随左栏滚动，永远在同一处。 -->
        <div class="amodal-foot">
          <div class="amodal-msg"></div>
          <div class="amodal-danger">
            <span class="amodal-dangerlabel">${I18N.t('UI/Account/Admin/DangerTitle')}</span>
            <button class="acc-btn sm danger amodal-del" type="button">${I18N.t('UI/Account/Admin/Delete')}</button>
          </div>
        </div>
      </div>`;
    document.body.appendChild(wrap);
    inst.wrap = wrap;

    const q = (sel) => wrap.querySelector(sel);
    inst.el = {
      name: q('.amodal-name'), id: q('.amodal-id'), kind: q('.amodal-kind'), online: q('.amodal-online'),
      lv: q('.amodal-lv'), xp: q('.amodal-xp'),
      save: q('.amodal-save'),
      linkRows: q('.amodal-linkrows'), del: q('.amodal-del'),
      msg: q('.amodal-msg'),
      banStatus: q('.amodal-banstatus'),
      banAmount: q('.amodal-banamount'), banUnit: q('.amodal-banunit'),
      banPerm: q('.amodal-banperm'), banApply: q('.amodal-banapply'), unban: q('.amodal-unban'),
      lastIp: q('.amodal-lastip'), banLastIp: q('.amodal-banlastip'),
      ipInput: q('.amodal-ipinput'), banIp: q('.amodal-banip'), ipList: q('.amodal-iplist'),
      bag: q('.amodal-bag'), bagCount: q('.amodal-bagcount'), clearBag: q('.amodal-clearbag'),
      slots: q('.amodal-slots'),
      rars: q('.amodal-rars'), all: q('.amodal-all'), search: q('.amodal-search'),
      x: q('.amodal-x'),
    };

    inst.el.x.addEventListener('click', () => this._close(inst));
    // 蒙版：吃掉点击，不关闭（必须点 ✕）
    q('.amodal-mask').addEventListener('mousedown', (e) => { e.stopPropagation(); });
    inst.el.save.addEventListener('click', () => this._saveMeta(inst));
    // 输入时就地预览联动：改等级清零经验、改经验反推等级，保存前就能看到结果
    inst.el.lv.addEventListener('change', () => this._previewLevelXp(inst, 'lv'));
    inst.el.xp.addEventListener('change', () => this._previewLevelXp(inst, 'xp'));
    inst.el.del.addEventListener('click', () => this._remove(inst));
    inst.el.clearBag.addEventListener('click', () => this._clearBag(inst));
    inst.el.banApply.addEventListener('click', () => this._applyBan(inst));
    inst.el.unban.addEventListener('click', () => this._unban(inst));
    // 勾"永久"就禁掉时长输入：避免"填了 3 天又勾永久"这种自相矛盾的提交
    inst.el.banPerm.addEventListener('change', () => this._syncBanForm(inst));
    inst.el.banLastIp.addEventListener('click', () => {
      const ip = inst.el.lastIp.textContent.trim();
      if (ip && ip !== '-') this._banIp(inst, ip);
    });
    inst.el.banIp.addEventListener('click', () => {
      const ip = inst.el.ipInput.value.trim();
      if (ip) this._banIp(inst, ip);
    });
    inst.el.search.addEventListener('input', () => {
      inst.filter = inst.el.search.value.trim().toLowerCase();
      this._renderAll(inst);
    });
    for (const rar of this._rarities()) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'amodal-rar';
      b.dataset.rarity = rar;
      b.textContent = I18N.t('Rarities/' + rar + '/Name', rar);
      b.style.color = (typeof RARITIES !== 'undefined' && RARITIES[rar]) ? RARITIES[rar].color : '#fff';
      b.addEventListener('click', () => {
        inst.rarity = rar;
        for (const o of inst.el.rars.children) o.classList.toggle('on', o === b);
        this._renderAll(inst);
      });
      if (rar === inst.rarity) b.classList.add('on');
      inst.el.rars.appendChild(b);
    }
  },

  _fill(inst) {
    const a = inst.acc;
    const e = inst.el;
    e.name.textContent = a.name || '';
    e.id.textContent = '#' + (a.uid != null ? a.uid : a.id);
    e.kind.textContent = a.kind === 'guest'
      ? I18N.t('UI/Account/Kind/Guest') : I18N.t('UI/Account/Kind/User');
    e.online.textContent = inst.online ? I18N.t('UI/Account/Admin/Online') : '';
    e.online.className = 'amodal-online' + (inst.online ? ' on' : '');
    e.lv.value = a.level;
    e.xp.value = a.xp;
    this._renderSlots(inst);
    this._renderBag(inst);
    this._renderAll(inst);
    this._renderLink(inst);
    this._renderBan(inst);
    this._renderIp(inst);
  },

  // ---------------- 装备槽（已装上的花瓣）----------------
  // 玩家装上槽的花瓣以前管理端完全改不了（只能改背包库存），这里补上：
  // 每格点一下弹出该玩家【当前拥有的卡】列表，选中即换上；格子上还有 × 直接清空。
  // 【显示的是卡面本身】而不是 "key · rarity" 文字 —— 管理员对着游戏里的槽位看的是
  // 图，文字还得在脑子里翻译一次（而且 key 是英文标识，与界面上的中文名对不上）。
  _renderSlots(inst) {
    const box = inst.el.slots;
    if (!box) return;
    box.textContent = '';
    const slots = inst.slots || [];
    const n = Math.max(5, slots.length);
    const map = this._petalMap();
    const canCard = (typeof CardRenderer !== 'undefined');
    for (let i = 0; i < n; i++) {
      const c = slots[i] || null;
      const cell = document.createElement('div');
      cell.className = 'amodal-slot' + (c ? ' on' : '');
      // 槽位序号：空槽居中当占位符，有卡时缩到左下角当角标（不影响看卡面）
      const idx = document.createElement('span');
      idx.className = 'amodal-slotidx';
      idx.textContent = String(i + 1);
      cell.appendChild(idx);
      if (c) {
        const petal = map.get(c.key);
        const cv = (petal && canCard)
          ? CardRenderer.createCard({
            rarity: c.rarity, svg: petal.svg, count: null,
            pad: 0.0756, radius: 0.0588,
          })
          : null;
        if (cv) cell.appendChild(cv);
        else {
          // 拿不到卡面（花瓣表里没有这个 key）时退回文字，至少不让格子空着
          const t = document.createElement('span');
          t.className = 'amodal-slotname';
          t.textContent = c.key;
          cell.appendChild(t);
        }
        const rn = I18N.t('Rarities/' + c.rarity + '/Name', c.rarity);
        cell.title = (petal ? petal.name : c.key) + ' · ' + rn
          + ' — ' + I18N.t('UI/Account/Admin/SlotPick');
        const x = document.createElement('button');
        x.type = 'button';
        x.className = 'amodal-slotx';
        x.textContent = '×';
        x.title = I18N.t('UI/Account/Admin/SlotClear');
        x.addEventListener('click', (ev) => { ev.stopPropagation(); this._slotOp(inst, 'clear', i); });
        cell.appendChild(x);
      } else {
        cell.title = I18N.t('UI/Account/Admin/SlotEmpty') + ' — ' + I18N.t('UI/Account/Admin/SlotPick');
      }
      cell.addEventListener('click', () => {
        if (inst._suppressClick) return;                  // 刚拖完的那一下不算点击
        this._pickSlot(inst, i, cell);
      });
      // 拖动：槽位既是放置目标（把背包/全卡面上的卡拖进来 = 装上），
      // 也是拖动源（把槽位上的卡拖到背包区 = 卸下）。数据属性让 _paneAt 认得它。
      cell.dataset.pane = 'slot-' + i;
      cell.dataset.slot = String(i);
      this._bindDrag(inst, cell, 'slot-' + i);
      box.appendChild(cell);
    }
  },

  // 点槽位：就地插入一个 <select>，选项 = 该玩家背包里的卡（key|rarity）
  _pickSlot(inst, idx, cell) {
    if (cell.querySelector('select')) return;
    const keys = Object.keys(inst.inv || {}).filter((k) => (inst.inv[k] || 0) > 0);
    const sel = document.createElement('select');
    sel.className = 'amodal-slotsel';
    const ph = document.createElement('option');
    ph.value = ''; ph.textContent = I18N.t('UI/Account/Admin/SlotPick');
    sel.appendChild(ph);
    const map = this._petalMap();
    // 选项写【卡名 + 稀有度 + 数量】：和背包/右侧网格看到的是同一套说法
    const label = (k) => {
      const [p, r] = String(k).split('|');
      const pe = map.get(p);
      const rn = I18N.t('Rarities/' + r + '/Name', r);
      return (pe ? pe.name : p) + ' · ' + rn + ' ×' + (inst.inv[k] || 0);
    };
    for (const k of keys.sort((a, b) => label(a).localeCompare(label(b)))) {
      const o = document.createElement('option');
      o.value = k; o.textContent = label(k);
      sel.appendChild(o);
    }
    sel.addEventListener('change', () => {
      const v = sel.value;
      if (!v) { this._renderSlots(inst); return; }
      const parts = v.split('|');
      this._slotOp(inst, 'set', idx, parts[0], parts[1]);
    });
    // 没选就移开焦点：整格重建回卡面（以前只是把 select 摘掉，格子会变成空白方块）
    sel.addEventListener('blur', () => { if (!sel.value) this._renderSlots(inst); });
    cell.textContent = '';
    // 选卡时这一格横向撑开，下拉框才有地方显示完整的卡名
    cell.classList.add('picking');
    cell.appendChild(sel);
    sel.focus();
  },

  _slotOp(inst, op, slot, petal, rarity) {
    inst._queue = inst._queue.then(async () => {
      if (inst._closed) return;
      const r = await Account.adminSlots(inst.id, op, slot, petal, rarity);
      if (inst._closed) return;
      if (!r || !r.ok) { this._msg(inst, Account.errorText((r && r.error) || 'network'), 'err'); return; }
      inst.slots = r.slots || [];
      this._renderSlots(inst);
      this._msg(inst, I18N.t('UI/Account/Admin/Saved'), 'ok');
    });
    return inst._queue;
  },

  // ---------------- 第三方账号绑定（四个平台各管各的） ----------------
  // 官方口径没有密码，所以这个账户归谁全靠绑定。管理端要能按平台换绑/解绑：
  // 老库里只有密码没有绑定的孤儿账户、以及玩家换账号，都走这些按钮。
  // provider 与 server/api.js 的 _adminRebind 同一口径：
  //   微软 = 邮箱（或 oid）、GitHub = 用户名/数字 id、CP = sub、洛谷 = UID。
  _LINK_PROVIDERS: [
    { id: 'microsoft', label: 'Microsoft' },
    { id: 'github', label: 'GitHub' },
    { id: 'cpoauth', label: 'CP' },
    { id: 'luogu', label: '洛谷' },
  ],

  _renderLink(inst) {
    const e = inst.el;
    if (!e.linkRows) return;
    const links = (inst.acc && inst.acc.links) || [];
    e.linkRows.textContent = '';
    for (const p of this._LINK_PROVIDERS) {
      const ln = links.find((l) => l && l.provider === p.id) || null;
      const row = document.createElement('div');
      row.className = 'amodal-linkrow';
      row.dataset.provider = p.id;
      const head = document.createElement('div');
      head.className = 'amodal-linkhead';
      const nm = document.createElement('span');
      nm.className = 'amodal-linkname';
      nm.textContent = p.label;
      const st = document.createElement('span');
      st.className = 'amodal-linkstate' + (ln ? ' on' : '');
      st.textContent = ln
        ? I18N.tf('UI/Account/Admin/LinkBound', { 0: this._linkText(ln) })
        : I18N.t('UI/Account/Admin/LinkNone');
      head.appendChild(nm);
      head.appendChild(st);
      const input = document.createElement('input');
      input.className = 'amodal-linkinput';
      input.type = 'text';
      input.maxLength = 200;
      input.placeholder = I18N.t('UI/Account/Admin/LinkPlaceholder'
        + (p.id === 'microsoft' ? '' : '/' + p.id));
      if (ln) input.value = this._linkText(ln);
      const acts = document.createElement('div');
      acts.className = 'acc-grid';
      const bRe = document.createElement('button');
      bRe.className = 'acc-btn sm amodal-rebind';
      bRe.type = 'button';
      bRe.textContent = I18N.t('UI/Account/Admin/Rebind');
      bRe.addEventListener('click', () => this._rebind(inst, p.id, input.value));
      const bUn = document.createElement('button');
      bUn.className = 'acc-btn sm danger amodal-unbind';
      bUn.type = 'button';
      bUn.textContent = I18N.t('UI/Account/Admin/Unbind');
      bUn.disabled = !ln;
      bUn.addEventListener('click', () => this._unbind(inst, p.id, p.label));
      acts.appendChild(bRe);
      acts.appendChild(bUn);
      row.appendChild(head);
      row.appendChild(input);
      row.appendChild(acts);
      e.linkRows.appendChild(row);
    }
  },

  // 面板里显示的、也是换绑时该填的那段标识。
  // 微软 = 邮箱；洛谷 = UID（subject 是 luogu:<uid>）；GitHub / CP = subject 本身
  // （github:dev:octocat / cp:<sub>）—— name 只是账户昵称，换绑时填它会被当成另一个身份。
  _linkText(ln) {
    if (!ln) return '';
    if (ln.provider === 'luogu') return String(ln.subject || '').replace(/^luogu:/, '');
    if (ln.provider === 'microsoft') return ln.email || ln.subject || '';
    return String(ln.subject || ln.email || '');
  },

  async _rebind(inst, provider, value) {
    const v = String(value || '').trim();
    if (!v) return;
    const r = await Account.adminRebind(inst.id, v, provider);
    if (!r || !r.ok) { this._msg(inst, Account.errorText((r && r.error) || 'network'), 'err'); return; }
    inst.acc = r.account || inst.acc;
    this._fill(inst);
    this._msg(inst, I18N.t('UI/Account/Admin/Saved'), 'ok');
  },

  async _unbind(inst, provider, label) {
    // 解绑是客服级不可撤销操作：站内确认框（禁止原生 confirm）
    if (!(await UIConfirm.ask(I18N.tf('UI/Account/Admin/ConfirmUnbindOne', { 0: inst.acc.name, 1: label || provider })))) return;

    const r = await Account.adminUnbind(inst.id, provider);
    if (!r || !r.ok) { this._msg(inst, Account.errorText((r && r.error) || 'network'), 'err'); return; }
    inst.acc = r.account || inst.acc;
    this._fill(inst);
    this._msg(inst, I18N.t('UI/Account/Admin/Saved'), 'ok');
  },

  // ---------------- IP 封禁 ----------------
  // 与账户封禁完全独立：封的是来源，一律永久，没有时长也没有到期。
  _renderIp(inst) {
    const e = inst.el;
    const ip = inst.lastIp || '';
    e.lastIp.textContent = ip || '-';
    e.banLastIp.disabled = !ip;
    this._renderIpList(inst);
  },

  _renderIpList(inst) {
    const box = inst.el.ipList;
    box.textContent = '';
    const list = inst.ipList || [];
    if (!list.length) {
      const d = document.createElement('div');
      d.className = 'amodal-ipempty';
      d.textContent = I18N.t('UI/Account/Admin/IpEmpty');
      box.appendChild(d);
      return;
    }
    for (const it of list) {
      const row = document.createElement('div');
      row.className = 'amodal-ipitem';
      const span = document.createElement('span');
      span.textContent = it.ip;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'amodal-ipx';
      btn.textContent = '×';
      btn.title = I18N.t('UI/Account/Admin/IpUnban');
      btn.addEventListener('click', () => this._unbanIp(inst, it.ip));
      row.appendChild(span);
      row.appendChild(btn);
      box.appendChild(row);
    }
  },

  async _banIp(inst, ip) {
    const r = await Account.adminBanIp(ip);
    if (!r.ok) {
      const text = r.error === 'self_ip'
        ? I18N.t('UI/Account/Admin/IpSelf')
        : Account.errorText(r.error);
      this._msg(inst, text, 'err');
      return;
    }
    inst.ipList = r.ips || [];
    inst.el.ipInput.value = '';
    this._msg(inst, I18N.t('UI/Account/Admin/IpBanned').replace('{0}', r.ip), 'ok');
    this._renderIpList(inst);
  },

  async _unbanIp(inst, ip) {
    const r = await Account.adminUnbanIp(ip);
    if (!r.ok) { this._msg(inst, Account.errorText(r.error), 'err'); return; }
    inst.ipList = r.ips || [];
    this._msg(inst, I18N.t('UI/Account/Admin/IpUnbanned').replace('{0}', ip), 'ok');
    this._renderIpList(inst);
  },

  // ---------------- 封禁 ----------------
  // 状态行 + 表单可用性。规则：正在封禁中 -> 表单锁定、只留"解禁"；
  // 未封禁 -> 表单可用、"解禁"禁用（没什么可解的）。
  _renderBan(inst) {
    const a = inst.acc || {};
    const e = inst.el;
    const banned = !!a.banned;
    if (banned) {
      e.banStatus.textContent = a.banPerm
        ? I18N.t('UI/Account/Admin/BanStatusPerm')
        : I18N.t('UI/Account/Admin/BanStatusUntil').replace('{0}', this._fmtTime(a.banUntil));
      e.banStatus.className = 'amodal-banstatus on';
    } else {
      e.banStatus.textContent = '';
      e.banStatus.className = 'amodal-banstatus';
    }
    // 封禁中：时长与"执行封禁"一律禁用 —— 用户口径是"剩余时间不可修改，
    // 必须解禁后重新设定"，所以这里连输入框都不给改，避免误导。
    e.banAmount.disabled = banned;
    e.banUnit.disabled = banned;
    e.banPerm.disabled = banned;
    e.banApply.disabled = banned;
    e.unban.disabled = !banned;
    if (!banned) this._syncBanForm(inst);
  },

  // 勾了"永久"就禁用时长输入（两者互斥）
  _syncBanForm(inst) {
    const e = inst.el;
    if (!e || e.banPerm.disabled) return;
    const perm = !!e.banPerm.checked;
    e.banAmount.disabled = perm;
    e.banUnit.disabled = perm;
  },

  _fmtTime(sec) {
    const n = Number(sec) || 0;
    if (!n) return '-';
    try { return new Date(n * 1000).toLocaleString(); } catch (e) { return String(n); }
  },

  async _applyBan(inst) {
    const e = inst.el;
    const perm = !!e.banPerm.checked;
    const amount = parseInt(e.banAmount.value, 10);
    const unit = e.banUnit.value;
    if (!perm && (!Number.isFinite(amount) || amount <= 0)) {
      this._msg(inst, I18N.t('UI/Account/Error/bad_n'), 'err');
      return;
    }
    e.banApply.disabled = true;
    const r = await Account.adminBan(inst.id, amount, unit, perm);
    if (!r.ok) {
      // already_banned 是最常见的一种：直接给"请先解禁"的明确指引
      const text = r.error === 'already_banned'
        ? I18N.t('UI/Account/Admin/BanLocked')
        : Account.errorText(r.error);
      this._msg(inst, text, 'err');
      this._renderBan(inst);
      return;
    }
    inst.acc = Object.assign({}, inst.acc, r.account);
    this._msg(inst, I18N.t('UI/Account/Admin/Banned'), 'ok');
    this._renderBan(inst);
    // 弹窗背后那份账户列表要立刻跟上（行尾的红色 "B" 标记）：
    // 以前只有改等级/经验的 _save 会刷列表，封禁/解禁之后列表还是旧的。
    if (typeof AccountUI !== 'undefined' && AccountUI.refreshList) AccountUI.refreshList();
  },

  async _unban(inst) {
    const r = await Account.adminUnban(inst.id);
    if (!r.ok) { this._msg(inst, Account.errorText(r.error), 'err'); return; }
    inst.acc = Object.assign({}, inst.acc, r.account);
    this._msg(inst, I18N.t('UI/Account/Admin/Unbanned'), 'ok');
    this._renderBan(inst);
    if (typeof AccountUI !== 'undefined' && AccountUI.refreshList) AccountUI.refreshList();
  },

  _msg(inst, text, kind) {
    if (!inst || !inst.el) return;
    inst.el.msg.textContent = text || '';
    inst.el.msg.className = 'amodal-msg acc-msg' + (kind ? ' ' + kind : '');
  },

  // ---------------- 卡片网格 ----------------
  _card(inst, key, rarity, count) {
    const petal = this._petalMap().get(key.split('|')[0]);
    const cell = document.createElement('div');
    cell.className = 'amodal-cell';
    cell.dataset.key = key;
    const cv = (petal && typeof CardRenderer !== 'undefined')
      ? CardRenderer.createCard({
        rarity, svg: petal.svg, count: count || 0,
        size: this.CARD, pad: 0.0756, radius: 0.0588
      })
      : null;
    if (cv) cell.appendChild(cv);
    else cell.textContent = key;
    cell._cv = cv;
    const rn = I18N.t('Rarities/' + rarity + '/Name', rarity);
    cell.title = (petal ? petal.name : key) + ' · ' + rn + (count ? ' ×' + count : '');
    return cell;
  },

  // 左栏：只显示"有"的卡（数量 > 0），按稀有度从高到低、同稀有度按名字
  _renderBag(inst) {
    const grid = inst.el.bag;
    grid.textContent = '';
    const map = this._petalMap();
    const rarIdx = (r) => {
      const i = this._rarities().indexOf(r);
      return i < 0 ? -1 : i;
    };
    const keys = Object.keys(inst.inv || {}).filter((k) => (inst.inv[k] || 0) > 0);
    keys.sort((a, b) => {
      const [pa, ra] = a.split('|'), [pb, rb] = b.split('|');
      const d = rarIdx(rb) - rarIdx(ra);
      if (d) return d;
      const na = (map.get(pa) && map.get(pa).name) || pa;
      const nb = (map.get(pb) && map.get(pb).name) || pb;
      return na.localeCompare(nb);
    });
    for (const key of keys) {
      const rarity = key.split('|')[1];
      const cell = this._card(inst, key, rarity, inst.inv[key]);
      cell.classList.add('amodal-cell-bag');
      cell.addEventListener('click', (ev) => {
        if (inst._suppressClick) { inst._suppressClick = false; return; }
        const cur = inst.inv[key] || 0;
        if (cur <= 0) return;
        this._apply(inst, -1, key, ev.shiftKey ? cur : 1);
      });
      this._bindDrag(inst, cell, 'bag');
      grid.appendChild(cell);
    }
    inst.el.bagCount.textContent = keys.length
      ? I18N.tf('UI/Account/Admin/BagCount', { 0: keys.length }) : '';
    if (!keys.length) {
      const e = document.createElement('div');
      e.className = 'set-note';
      e.textContent = I18N.t('UI/Account/Admin/EmptyBag');
      grid.appendChild(e);
    }
  },

  // 右栏：当前稀有度的全部花瓣（可按名字过滤）
  _renderAll(inst) {
    const grid = inst.el.all;
    grid.textContent = '';
    const map = this._petalMap();
    const list = Array.from(map.values())
      .filter((p) => !inst.filter || String(p.name || '').toLowerCase().includes(inst.filter))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    for (const p of list) {
      const key = p.key + '|' + inst.rarity;
      const n = inst.inv[key] || 0;
      const cell = this._card(inst, key, inst.rarity, n);
      cell.addEventListener('click', (ev) => {
        if (inst._suppressClick) { inst._suppressClick = false; return; }
        this._apply(inst, +1, key, ev.shiftKey ? 10 : 1);
      });
      this._bindDrag(inst, cell, 'all');
      grid.appendChild(cell);
    }
    if (!list.length) {
      const e = document.createElement('div');
      e.className = 'set-note';
      e.textContent = I18N.t('UI/Account/Admin/NoPetal');
      grid.appendChild(e);
    }
  },

  // 右栏的数量角标 = 该玩家当前拥有多少（不重建 DOM，只改数字）
  _syncAllCounts(inst) {
    for (const cell of inst.el.all.querySelectorAll('.amodal-cell')) {
      const k = cell.dataset.key;
      const n = inst.inv[k] || 0;
      if (cell._cv) CardRenderer.setCount(cell._cv, n);
      if (cell.title) {
        const petal = this._petalMap().get(k.split('|')[0]);
        const rn = I18N.t('Rarities/' + inst.rarity + '/Name', inst.rarity);
        cell.title = (petal ? petal.name : k) + ' · ' + rn + (n ? ' ×' + n : '');
      }
    }
  },

  // ---------------- 增删 ----------------
  // dir > 0 加 n 张；dir < 0 减 n 张。全部走服务端，回执整份覆盖。
  _apply(inst, dir, key, n) {
    const parts = String(key).split('|');
    const petal = parts[0], rarity = parts[1];
    const delta = dir > 0 ? Math.max(1, n | 0) : -Math.max(1, n | 0);
    // 串行化：连点时按顺序发，避免两个请求各拿旧值做加法互相覆盖
    inst._queue = inst._queue.then(async () => {
      if (inst._closed) return;
      const r = await Account.adminInventory(inst.id, 'add', petal, rarity, delta);
      if (inst._closed) return;
      if (!r || !r.ok) { this._msg(inst, Account.errorText((r && r.error) || 'network'), 'err'); return; }
      inst.inv = r.inventory || {};
      this._renderBag(inst);
      this._syncAllCounts(inst);
      this._msg(inst, I18N.t('UI/Account/Admin/Saved'), 'ok');
    });
    return inst._queue;
  },

  // ---------------- 弹窗内的拖动（与 ui/drag.js 无关） ----------------
  // pane 取值：'bag'（背包）| 'all'（全卡面）| 'slot-<i>'（已装备的槽位）。
  //   · 背包 ↔ 全卡面：加减库存（原有行为）
  //   · 背包/全卡面 -> 槽位：装上（走 _slotOp set）
  //   · 槽位 -> 背包/全卡面：卸下（走 _slotOp clear）
  _bindDrag(inst, cell, pane) {
    cell.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const key = cell.dataset.key || '';
      const sx = e.clientX, sy = e.clientY;
      let ghost = null, dragging = false;

      const move = (ev) => {
        if (!dragging) {
          if (Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) < 8) return;
          // 槽位里的卡：key 从槽位数据里取（格子自己不带 dataset.key）
          const k = this._dragKey(inst, pane, key);
          if (!k) return;                              // 空槽拖不动
          dragging = true;
          ghost = this._ghost(k);
          inst.wrap.classList.add('amodal-dragging');
        }
        ghost.style.left = ev.clientX + 'px';
        ghost.style.top = ev.clientY + 'px';
        this._highlight(inst, this._paneAt(ev.clientX, ev.clientY));
      };
      const up = (ev) => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        this._highlight(inst, null);
        if (ghost) ghost.remove();
        inst.wrap.classList.remove('amodal-dragging');
        if (!dragging) return;                    // 没真的拖 = 普通点击，交给 click
        // 拖完会紧跟一次 click：吞掉它，否则松手处那张卡还会被点一次
        inst._suppressClick = true;
        setTimeout(() => { inst._suppressClick = false; }, 0);
        const target = this._paneAt(ev.clientX, ev.clientY);
        if (!target || target === pane) return;
        const k = this._dragKey(inst, pane, key);
        if (!k) return;
        const isSlot = (s) => /^slot-\d+$/.test(String(s || ''));
        // 拖到槽位 = 装上这一格（背包里有没有这张卡不限制：管理员就是来摆的）
        if (isSlot(target) && !isSlot(pane)) {
          const idx = parseInt(target.slice(5), 10);
          const parts = k.split('|');
          this._slotOp(inst, 'set', idx, parts[0], parts[1]);
          return;
        }
        if (isSlot(pane) && (target === 'bag' || target === 'all')) {
          this._slotOp(inst, 'clear', parseInt(pane.slice(5), 10));
          return;
        }
        if (isSlot(pane) || isSlot(target)) return;       // 槽位↔槽位：丢回原位，不做交换
        const cur = inst.inv[k] || 0;
        if (pane === 'all' && target === 'bag') this._apply(inst, +1, k, ev.shiftKey ? 10 : 1);
        else if (pane === 'bag' && target === 'all' && cur > 0) {
          this._apply(inst, -1, k, ev.shiftKey ? cur : 1);
        }
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    });
  },

  // 拖动的"这张卡是哪个 key|rarity"：背包/全卡面格子直接从 dataset.key 取，
  // 槽位格子取该格当前装着的那张（空槽 = 拖不动）。
  _dragKey(inst, pane, key) {
    if (!/^slot-\d+$/.test(String(pane || ''))) return key || '';
    const idx = parseInt(pane.slice(5), 10);
    const c = (inst.slots || [])[idx];
    return (c && c.key) ? (c.key + '|' + c.rarity) : '';
  },

  _ghost(key) {
    const g = document.createElement('div');
    g.className = 'amodal-ghost';
    const rarity = key.split('|')[1];
    const petal = this._petalMap().get(key.split('|')[0]);
    if (petal && typeof CardRenderer !== 'undefined') {
      g.appendChild(CardRenderer.createCard({
        rarity, svg: petal.svg, count: 0,
        size: this.CARD, pad: 0.0756, radius: 0.0588
      }));
    }
    document.body.appendChild(g);
    return g;
  },

  _paneAt(x, y) {
    const el = document.elementFromPoint(x, y);
    const pane = el && el.closest ? el.closest('[data-pane]') : null;
    return pane ? pane.dataset.pane : null;
  },

  _highlight(inst, pane) {
    for (const p of inst.wrap.querySelectorAll('[data-pane]')) {
      p.classList.toggle('amodal-drop', !!pane && p.dataset.pane === pane);
    }
  },

  // 等级和经验强关联：改等级 = 本级进度归 0；改经验 = 按经验表反推等级。
  // 这里做的只是【本地预览】，保存后以服务端返回值为准（见 _saveMeta）——
  // 两边用同一份 LevelMath，所以预览值与服务端结果一致。
  _previewLevelXp(inst, which) {
    if (typeof LevelMath === 'undefined') return;
    const lvEl = inst.el.lv, xpEl = inst.el.xp;
    let lv = parseInt(lvEl.value, 10);
    let xp = parseInt(xpEl.value, 10);
    if (!Number.isFinite(lv) || lv < 1) lv = 1;
    if (!Number.isFinite(xp) || xp < 0) xp = 0;
    // 改等级：本级进度清零（"设成 N 级" = 刚刚升到 N 级）
    const n = LevelMath.normalizeLevelXp(lv, which === 'lv' ? 0 : xp);
    lvEl.value = n.level;
    xpEl.value = n.xp;
  },

  // ---------------- 账户信息 ----------------
  async _saveMeta(inst) {
    // 两个字段一起发：服务端会把它们拉成一对自洽的值再写库（见 api.js 的 _coupledLevelXp）。
    // 只发其中一个会让服务端按"只改那一项"的语义重算，覆盖掉另一个框里没保存的输入。
    const level = parseInt(inst.el.lv.value, 10);
    const xp = parseInt(inst.el.xp.value, 10);
    const r = await Account.adminUpdate(inst.id, {
      level: Number.isFinite(level) ? level : 1,
      xp: Number.isFinite(xp) ? xp : 0,
    });
    if (!r.ok) { this._msg(inst, Account.errorText(r.error), 'err'); return; }
    inst.acc.level = r.account.level;
    inst.acc.xp = r.account.xp;
    inst.el.lv.value = r.account.level;
    inst.el.xp.value = r.account.xp;
    this._msg(inst, I18N.t('UI/Account/Admin/Saved'), 'ok');
    if (typeof AccountUI !== 'undefined') AccountUI.refreshList();
  },

  // 清空整个背包（不可撤销，所以先 confirm）
  async _clearBag(inst) {
    if (!(await UIConfirm.ask(I18N.tf('UI/Account/Admin/ConfirmClear', { 0: inst.acc.name })))) return;

    const r = await Account.adminInventory(inst.id, 'clear');
    if (!r || !r.ok) { this._msg(inst, Account.errorText((r && r.error) || 'network'), 'err'); return; }
    inst.inv = r.inventory || {};
    this._renderBag(inst);
    this._syncAllCounts(inst);
    this._msg(inst, I18N.t('UI/Account/Admin/Saved'), 'ok');
  },

  async _remove(inst) {
    if (!(await UIConfirm.ask(I18N.tf('UI/Account/Admin/ConfirmDelete', { 0: inst.acc.name })))) return;

    const r = await Account.adminRemove(inst.id);
    if (!r.ok) { this._msg(inst, Account.errorText(r.error), 'err'); return; }
    this._close(inst);
  },
};
