// ui/ban-screen.js — 封禁整屏提示（客户端）
//
// 口径（用户）：
//   · 整屏红色马卡龙色背景；
//   · 屏幕中央 Ubuntu 白色黑描边字；
//   · 提示"你已经被封禁"，并给出剩余 年/月/天/小时/分/秒；
//   · 到期自动解禁（不需要用户操作）；无期封禁只显示"永久"，不显示倒计时。
//
// 【为什么是独立整页覆盖而不是弹窗】
//   封禁期间不该让玩家看到任何游戏内容（准备页/背包/世界都不该露出），
//   所以这层盖在【一切之上】（z-index 高于 Loading 蒙版），并且吞掉所有指针事件。
//
// 【到期判定以服务端时间为准】
//   banUntil 是服务端算出来的 unix 秒。客户端只做倒计时展示，
//   到点后重新走一次 /api/auth —— 服务端说"不封了"才撤掉这层，
//   绝不单凭本地时钟自己解禁（本地改时间就能绕过）。
'use strict';

const BanScreen = {
  // 与 server/geo.js 的 MACARON 同一个值：两个提示页观感必须一致。
  MACARON: '#F49AA7',
  Z: 1000,               // 高于 Loading 蒙版(900)与转场(700)
  _el: null,
  _tick: null,
  _until: 0,
  _perm: false,

  _t(key, fallback) {
    return (typeof I18N !== 'undefined') ? I18N.t(key, fallback) : fallback;
  },

  // 白色字 + 黑色描边：用多重 text-shadow 拼一圈（项目禁用渐变）。
  _strokeCss() {
    return 'text-shadow:' +
      '-2px -2px 0 #000,0 -2px 0 #000,2px -2px 0 #000,' +
      '-2px 0 0 #000,2px 0 0 #000,' +
      '-2px 2px 0 #000,0 2px 0 #000,2px 2px 0 #000';
  },

  _build() {
    const d = document.createElement('div');
    d.id = 'banScreen';
    d.style.cssText = 'position:fixed;left:0;top:0;width:100%;height:100%;' +
      'background:' + this.MACARON + ';' +
      'display:flex;flex-direction:column;align-items:center;justify-content:center;' +
      'gap:1.2em;padding:6vw;box-sizing:border-box;' +
      // 吞掉所有交互：封禁期间不许点到底下的任何东西
      'pointer-events:auto;user-select:none;' +
      "font-family:Ubuntu,'Ubuntu',system-ui,-apple-system,sans-serif;" +
      'z-index:' + this.Z;
    const title = document.createElement('div');
    title.className = 'ban-title';
    title.style.cssText = 'color:#fff;font-weight:700;text-align:center;' +
      'font-size:clamp(24px,3.4vw,46px);line-height:1.35;letter-spacing:.01em;' + this._strokeCss();
    const info = document.createElement('div');
    info.className = 'ban-info';
    info.style.cssText = 'color:#fff;font-weight:700;text-align:center;' +
      'font-size:clamp(16px,2.1vw,28px);line-height:1.5;letter-spacing:.01em;' + this._strokeCss();
    d.appendChild(title);
    d.appendChild(info);
    document.body.appendChild(d);
    this._el = d;
    this._title = title;
    this._info = info;
    return d;
  },

  // 把剩余秒数拆成 年/月/天/时/分/秒。
  //
  // 【必须按"12 个月 = 1 年"折算，不能各算各的】：
  //   月固定 30 天、年固定 365 天，两者不成整数倍（12×30=360≠365）。
  //   先按 365 天取年、再用 30 天取月的话，2 年封禁会算成"1年12月4天"——
  //   数值没错，但"12 月"读起来就是 1 年，等于显示错了。
  //   这里改成先算【总月数】，再把 12 个月折成 1 年，于是月份恒为 0~11。
  //   代价是"1 年"显示成"1年5天"（365 = 12×30 + 5），这是月/年定义本身的差，
  //   封禁时长仍按 365 天计，不影响实际解禁时刻。
  formatRemaining(sec) {
    let s = Math.max(0, Math.floor(sec));
    const MO = 30 * 86400, D = 86400, H = 3600, MI = 60;
    const totalMonths = Math.floor(s / MO);
    const y = Math.floor(totalMonths / 12);
    const mo = totalMonths - y * 12;
    s -= totalMonths * MO;
    const d = Math.floor(s / D); s -= d * D;
    const h = Math.floor(s / H); s -= h * H;
    const mi = Math.floor(s / MI); s -= mi * MI;
    const parts = [];
    if (y) parts.push(this._t('UI/Ban/Year', '{0}y').replace('{0}', y));
    if (mo) parts.push(this._t('UI/Ban/Month', '{0}mo').replace('{0}', mo));
    if (d) parts.push(this._t('UI/Ban/Day', '{0}d').replace('{0}', d));
    if (h) parts.push(this._t('UI/Ban/Hour', '{0}h').replace('{0}', h));
    if (mi) parts.push(this._t('UI/Ban/Minute', '{0}m').replace('{0}', mi));
    // 秒永远显示：最后一分钟里数字要一直在动，否则看起来像卡死了
    parts.push(this._t('UI/Ban/Second', '{0}s').replace('{0}', s));
    return parts.join(' ');
  },

  // info = { banPerm, banUntil }
  show(info) {
    const perm = !!(info && info.banPerm);
    const until = Number(info && info.banUntil) || 0;
    this._perm = perm;
    this._until = until;
    if (!this._el) this._build();
    this._el.style.display = 'flex';
    this._title.textContent = this._t('UI/Ban/Title', 'You have been banned');
    if (perm) {
      this._info.textContent = this._t('UI/Ban/Permanent', 'This ban is permanent.');
    } else {
      this._render();
      this._startTimer();
    }
  },

  _render() {
    if (!this._info) return;
    const left = this._until - Math.floor(Date.now() / 1000);
    this._info.textContent = this._t('UI/Ban/Remaining', 'Time remaining: {0}')
      .replace('{0}', this.formatRemaining(left));
  },

  _startTimer() {
    this._stopTimer();
    this._tick = setInterval(() => {
      const left = this._until - Math.floor(Date.now() / 1000);
      if (left <= 0) {
        this._stopTimer();
        this._expire();
        return;
      }
      this._render();
    }, 1000);
  },

  _stopTimer() {
    if (this._tick) { clearInterval(this._tick); this._tick = null; }
  },

  // 到期：先问服务端（不信任本地时钟），确认真的不封了才重新载入。
  // 重新载入而不是"就地进游戏"：封禁期间准备页/会话都没建过，重载是最干净的路径。
  async _expire() {
    if (this._info) this._info.textContent = this._t('UI/Ban/Expired', 'Your ban has expired. Reloading…');
    try {
      if (typeof Account !== 'undefined' && Account.refresh) await Account.refresh();
    } catch (e) { /* ignore */ }
    const me = (typeof Account !== 'undefined') ? Account.me : null;
    if (me && me.banned) {
      // 服务端仍判封禁（本地时钟偏快 / 管理员刚改了时间）：按服务端的新值重来
      this.show(me);
      return;
    }
    try { location.reload(); } catch (e) { /* ignore */ }
  },

  hide() {
    this._stopTimer();
    if (this._el) this._el.style.display = 'none';
  },

  // IP 封禁（永久，无倒计时）。
  // 与账户封禁分开：账户封禁是服务端整页拦截（刷新后看到的是服务端页面），
  // 而这里处理"人已经在页面里、IP 才被封"的情况 —— 请求全部 403，
  // 不铺这一层就会卡在准备页上反复重连，看不出原因。
  showIp() {
    this._stopTimer();
    if (!this._el) this._build();
    this._el.style.display = 'flex';
    this._title.textContent = this._t('UI/Ban/IpTitle', 'Access denied');
    this._info.textContent = this._t('UI/Ban/IpText', 'Your IP address has been banned permanently.');
  },

  // 统一入口：账户摘要里带封禁就直接铺满屏幕，返回 true 表示"已封禁，别往下走"。
  check(me) {
    if (me && me.banned) { this.show(me); return true; }
    this.hide();
    return false;
  },
};
