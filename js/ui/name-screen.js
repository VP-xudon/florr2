// ui/name-screen.js — 官方口径的「取名字」整屏（绑定微软账号之后弹一次）
//
// 参照官方 florr.io 的原画面（用户给的就是那一屏）：
//
//      Florr.io
//      This pretty little flower is called...
//      [__________________________]  [ OK  ▶ ]
//      Your name must be alphanumeric or -_, and contain 3~13 chars.
//      Must have at least 3 alphanumeric chars.
//      Cannot contain consecutive _- chars.
//      This name is permanent and cannot be changed later.
//
// 时机（用户口径）：
//   · 游客阶段【不能改名】：名字是系统发的 Guest #1234；
//   · 绑定微软账号之后弹这一屏，取一次正式名字，取完永久锁死；
//   · 之后玩家自己改不了，只有管理端能纠正（见 api.js 的 admin/update）。
//
// 校验：【服务端才是权威】（server/db.js 的 validateName 是同一套规则）；
// 这里那份同义校验只为"敲下去立刻告诉玩家哪条不满足"，绝不放宽。
'use strict';

const NameScreen = {
  // 【层级】必须低于所有 .window(100)：取名这一屏虽然盖满全屏，但不能把账户窗口压死 ——
  // 玩家在取名时点左上角齿轮仍然要能打开账户窗口看状态（那里会显示"正在完成"）。
  // 同时要高于准备页(#connect 48) 与左上角按钮(49)，否则会被准备页盖住。
  Z: 99,
  MAX: 13,
  MIN: 3,
  _el: null,
  _busy: false,
  // 输入合法时 OK 按钮的底色（纯色，项目禁止渐变）；不合法 / 提交中回到灰色
  OK_ON: '#3fbf5a',
  OK_OFF: '#8d8d8d',

  _t(key, fallback) {
    return (typeof I18N !== 'undefined') ? I18N.t(key, fallback) : fallback;
  },

  // 白色字 + 黑色描边：多重 text-shadow 拼一圈（项目禁用渐变）
  _strokeCss(px) {
    const s = px || 2;
    return 'text-shadow:' +
      '-' + s + 'px -' + s + 'px 0 #000,' + s + 'px -' + s + 'px 0 #000,' +
      '-' + s + 'px ' + s + 'px 0 #000,' + s + 'px ' + s + 'px 0 #000,' +
      '-' + s + 'px 0 0 #000,' + s + 'px 0 0 #000,' +
      '0 -' + s + 'px 0 #000,0 ' + s + 'px 0 #000';
  },

  // 与服务端 validateName 同义：返回 { ok, error }，error 用 i18n 键后缀
  validate(name) {
    const s = String(name == null ? '' : name);
    if (s.length < this.MIN || s.length > this.MAX) return { ok: false, error: 'name_len' };
    if (!/^[A-Za-z0-9_-]+$/.test(s)) return { ok: false, error: 'name_chars' };
    if ((s.match(/[A-Za-z0-9]/g) || []).length < 3) return { ok: false, error: 'name_alnum3' };
    if (/[-_]{2}/.test(s)) return { ok: false, error: 'name_twice' };
    return { ok: true, name: s };
  },

  _build() {
    const d = document.createElement('div');
    d.id = 'nameScreen';
    // 【pointer-events:none】：这一层只是"视觉上的整屏"，不该把整个界面锁死。
    // 以前它是 auto，于是取名期间连左上角的设置 / 账户齿轮都点不动，玩家只能干等。
    // 现在只有输入框和 OK 按钮自己收事件（见下面 inp/ok 的 pointerEvents），
    // 其余区域把点击放行给底下的 UI 按钮。
    d.style.cssText = 'position:fixed;left:0;top:0;width:100%;height:100%;' +
      'display:flex;flex-direction:column;align-items:center;justify-content:center;' +
      'gap:10px;padding:4vw;box-sizing:border-box;' +
      'background:transparent;pointer-events:none;user-select:none;' +
      "font-family:Ubuntu,'Ubuntu',system-ui,-apple-system,sans-serif;" +
      'z-index:' + this.Z;

    // 官方这一屏最上面是游戏 logo：这里直接复用准备页上的标题文字，
    // 不另写一份品牌名（改名时只需要改 #connectTitle 一处）。
    const brand = document.createElement('div');
    brand.className = 'ns-brand';
    brand.style.cssText = 'color:#fff;font-weight:700;text-align:center;' +
      'font-size:clamp(22px,3vw,44px);line-height:1.1;' + this._strokeCss(2);

    const title = document.createElement('div');
    title.className = 'ns-title';
    title.style.cssText = 'color:#fff;font-weight:700;text-align:center;' +
      'font-size:clamp(13px,1.7vw,24px);line-height:1.3;' + this._strokeCss(1.5);
    title.textContent = this._t('UI/Name/Title', 'This pretty little flower is called...');

    // 输入行：白底黑框的宽输入 + 灰色 OK 按钮（与官方同构）
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:stretch;gap:8px;' +
      'width:min(430px,78vw);justify-content:center;';

    const inp = document.createElement('input');
    inp.className = 'ns-input';
    inp.type = 'text';
    inp.maxLength = this.MAX;
    inp.autocomplete = 'off';
    inp.spellcheck = false;
    inp.style.cssText = 'flex:1 1 auto;min-width:0;height:clamp(26px,3.2vw,42px);' +
      'border:3px solid #000;border-radius:2px;background:#f2f2f2;color:#1b1b1b;' +
      "font-family:inherit;font-weight:700;font-size:clamp(13px,1.7vw,22px);" +
      'padding:0 9px;box-sizing:border-box;outline:none;pointer-events:auto;';

    const ok = document.createElement('button');
    ok.className = 'ns-ok';
    ok.type = 'button';
    ok.textContent = this._t('UI/Name/Ok', 'OK');
    // 默认灰（还没输入 / 不合法），输入合法之后由 _syncOk() 变绿
    ok.style.cssText = 'flex:0 0 auto;cursor:pointer;border:0;border-radius:6px;' +
      'background:' + this.OK_OFF + ';color:#fff;font-weight:700;' +
      "font-family:inherit;font-size:clamp(13px,1.7vw,22px);" +
      'padding:0 clamp(10px,1.5vw,20px);height:clamp(26px,3.2vw,42px);' +
      'display:flex;align-items:center;gap:6px;box-shadow:0 2px 0 #000;' +
      'pointer-events:auto;transition:background .12s linear;';
    const arrow = document.createElement('span');
    arrow.textContent = '\u25B6';
    arrow.style.cssText = 'font-size:0.8em;color:#2b2b2b;';
    ok.appendChild(arrow);

    row.appendChild(inp);
    row.appendChild(ok);

    // 四行规则（官方原文；文案走 i18n，缺省就是官方英文）
    const rules = document.createElement('div');
    rules.className = 'ns-rules';
    rules.style.cssText = 'color:#fff;font-weight:700;text-align:center;' +
      'font-size:clamp(8px,1vw,13px);line-height:1.5;max-width:min(520px,88vw);' +
      this._strokeCss(1.5);
    rules.textContent = [
      this._t('UI/Name/Rule1', 'Your name must be alphanumeric or -_, and contain 3~13 chars.'),
      this._t('UI/Name/Rule2', 'Must have at least 3 alphanumeric chars.'),
      this._t('UI/Name/Rule3', 'Cannot contain consecutive _- chars.'),
      this._t('UI/Name/Rule4', 'This name is permanent and cannot be changed later.'),
    ].join('\n');
    rules.style.whiteSpace = 'pre-line';

    const msg = document.createElement('div');
    msg.className = 'ns-msg';
    msg.style.cssText = 'color:#fff;font-weight:700;text-align:center;min-height:1.4em;' +
      'font-size:clamp(8px,1vw,13px);' + this._strokeCss(1.5);

    d.appendChild(brand);
    d.appendChild(title);
    d.appendChild(row);
    d.appendChild(rules);
    d.appendChild(msg);
    document.body.appendChild(d);

    this._el = d;
    this._brand = brand;
    this._inp = inp;
    this._ok = ok;
    this._msg = msg;

    const submit = () => this._submit();
    ok.addEventListener('click', submit);
    // 边打边判：满足四条规则就立刻变绿（不满足保持灰）。纯视觉反馈，
    // 真正能不能提交仍以 _submit() 的 validate 为准 —— 服务端才是最终权威。
    inp.addEventListener('input', () => this._syncOk());
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); submit(); }
      // 这层是模态：别让 WASD / Z / C 之类的热键穿到游戏里去
      e.stopPropagation();
    });
    // 吞掉这层上的所有键盘事件（否则准备页的手册热键会被触发）
    d.addEventListener('keydown', (e) => e.stopPropagation());
    d.addEventListener('keyup', (e) => e.stopPropagation());
    return d;
  },

  _setMsg(text) {
    if (this._msg) this._msg.textContent = text || '';
  },

  // OK 按钮的颜色：满足规则 = 绿，不满足 / 提交中 = 灰。
  // 用户口径："满足之后就该变绿"，所以这里只判 validate()，不判输入框是否为空之类的额外条件。
  _syncOk() {
    if (!this._ok) return;
    const good = !this._busy && this.validate((this._inp && this._inp.value) || '').ok;
    this._ok.style.background = good ? this.OK_ON : this.OK_OFF;
  },

  _setBusy(v) {
    this._busy = v;
    if (this._ok) this._ok.disabled = v;
    if (this._inp) this._inp.disabled = v;
    this._syncOk();          // 提交中一律变灰，别让人以为还能再点
  },

  async _submit() {
    if (this._busy) return;
    const name = String((this._inp && this._inp.value) || '').trim();
    const v = this.validate(name);
    if (!v.ok) {
      this._setMsg(this._t('UI/Account/Error/' + v.error,
        this._t('UI/Name/Bad', 'Try another name.')));
      return;
    }
    this._setBusy(true);
    this._setMsg(this._t('UI/Account/Busy', '...'));
    const r = (typeof Account !== 'undefined') ? await Account.rename(name) : { ok: false };
    this._setBusy(false);
    if (!r.ok) {
      this._setMsg(this._t('UI/Account/Error/' + (r.error || 'network'),
        this._t('UI/Name/Bad', 'Try another name.')));
      if (r.error === 'name_locked') this.hide();   // 别处已经取好了
      return;
    }
    // 名字定死之后：准备页上的名字、游戏内本地副本都跟着换
    if (typeof UI !== 'undefined' && UI._refreshConnectName) UI._refreshConnectName();
    const g = (typeof window !== 'undefined') ? window.__game : null;
    if (g && g.player) g.player.name = (Account.me && Account.me.name) || name;
    this.hide();
  },

  // 该不该弹：绑定过微软账号、且名字还没取（nameLocked=false）。
  // 游客不弹（游客名是系统发的，用户口径：游客不能改名）。
  needsName(me) {
    if (!me || typeof Account === 'undefined' || Account.offline) return false;
    if (me.nameLocked) return false;
    return !!(me.links && me.links.length);
  },

  // 准备页那一层（标题 / 按钮 / 说明）在取名期间整体藏起来：官方这一屏上面只有 logo，
  // 没有「Play as guest」和那几行说明。只藏内容、不藏 #connect，绿色地面与飘着的花瓣留着。
  _hideReady(on) {
    const inner = document.getElementById('connectInner');
    if (inner) inner.style.visibility = on ? 'hidden' : '';
  },

  show() {
    if (this._retry) { clearTimeout(this._retry); this._retry = 0; }
    if (!this._el) this._build();
    this._el.style.display = 'flex';
    this._hideReady(true);
    const t = document.querySelector('#connectTitle');
    if (this._brand) this._brand.textContent = (t && t.textContent.trim()) || 'Flocn.cn';
    if (this._inp) { this._inp.value = ''; this._inp.focus(); }
    this._setMsg('');
    this._setBusy(false);          // 重新弹出来时保证是可输入状态，并把 OK 复位成灰色
    this._syncOk();
  },

  hide() {
    if (this._el) this._el.style.display = 'none';
    this._hideReady(false);
  },

  // 统一入口：该弹就弹，返回 true 表示"还要取名，先别往下走"
  // Loading 蒙版 / 工作室动画还没退场时绝不许弹：那时连准备页都还没出现，
  // 弹出来就是盖在退场动画上（用户口径：工作室动画还在放就看到了）。
  _loadingUp() {
    const lm = document.getElementById('loading');
    return !!(lm && !lm.classList.contains('gone'));
  },

  // Loading 还没退完就先不弹，但要【自己重试】：启动流程里 showConnect/mountConnect
  // 可能在蒙版收尾之前就跑过一次，错过那一次就再也没人叫我们了。
  _scheduleRetry() {
    if (this._retry) return;
    this._retry = setTimeout(() => {
      this._retry = 0;
      this.check((typeof Account !== 'undefined') ? Account.me : null);
    }, 400);
  },

  check(me) {
    if (this._loadingUp()) { this.hide(); this._scheduleRetry(); return false; }
    if (!this.needsName(me)) { this.hide(); return false; }
    if (!this._el || this._el.style.display === 'none') this.show();
    // 准备页可能是在本屏弹出来【之后】才挂上的（绑定回来时 AccountUI.init 早于 mountConnect），
    // 那时 _hideReady 找不到 #connectInner；这里每次确认都再藏一次。
    else this._hideReady(true);
    return true;
  },
};
