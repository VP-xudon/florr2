// ui/merge-modal.js — 「账号合并」确认弹窗
//
// 什么时候出现：两个账户撞了同一个第三方身份。典型场景（用户口径）——
//   A 账户绑了 GitHub，B 账户绑了 CP；在 A 上点「Add CP」并登录那个【已经属于 B】的 CP 号。
// 这时候既不是"再登录一次"（会把 A 静默丢掉），也不是"绑定失败"，而是【两个账户撞号】，
// 必须由玩家自己决定留哪个。
//
// 外观沿用管理端大弹窗（.amodal 那一套）：屏幕正中、淡灰蒙版、右上角 ✕。
// 区别只有两点：宽度更窄（两列对比，不需要背包那种三栏），高度自适应。
//
// 交互约定：
//   · 左右两列各一个「保留这个账户」按钮；点了就以那一边为幸存者，另一边【永久移除】
//     （存档 + 它的全部第三方绑定一起消失）。
//   · 底部「取消」与右上角 ✕ 等价：这次操作取消，两边账户都原样保留，
//     只是那枚第三方身份仍然归原来那个账户（下次再绑会再问一次）。
//   · 提交期间按钮全部禁用，避免连点造成第二次合并请求。
//
// 它不登记进 UI._windowTable()：这是一次性的决策层，不该被"打开背包"之类关掉。
'use strict';

const MergeModal = {
  _inst: null,

  isOpen() { return !!this._inst; },

  // 有 pendingMerge 就弹（幂等：同一次合并不会重复弹）
  check() {
    const m = (typeof Account !== 'undefined') ? Account.pendingMerge : null;
    if (!m) { this.close(); return false; }
    if (this._inst && this._inst.sig === this._sig(m)) return true;
    this.open(m);
    return true;
  },

  _sig(m) {
    return String(m.at || '') + ':' + ((m.other && m.other.id) || '') + ':' + ((m.self && m.self.id) || '');
  },

  _t(k, fb) { return (typeof I18N !== 'undefined') ? I18N.t(k, fb) : fb; },

  _provLabel(p) {
    if (p === 'github') return 'GitHub';
    if (p === 'cpoauth') return 'CP';
    if (p === 'microsoft') return 'Microsoft';
    return String(p || '?');
  },

  _date(sec) {
    if (!sec) return '—';
    const d = new Date(sec * 1000);
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  },

  close() {
    if (!this._inst) return;
    const w = this._inst.wrap;
    if (w && w.parentNode) w.parentNode.removeChild(w);
    this._inst = null;
  },

  open(m) {
    this.close();
    const wrap = document.createElement('div');
    wrap.className = 'amodal-wrap';
    wrap.innerHTML = `
      <div class="amodal-mask"></div>
      <div class="amodal merge" role="dialog" aria-modal="true">
        <div class="amodal-head">
          <b class="amodal-name">${this._t('UI/Merge/Title', 'Merge accounts')}</b>
          <button class="win-close amodal-x" type="button" data-act="cancel">
            <img src="assets/custom/ui/btn-close.svg?v=2" alt="">
          </button>
        </div>
        <div class="merge-body"></div>
        <div class="merge-foot">
          <div class="merge-warn"></div>
          <button class="merge-btn cancel" type="button" data-act="cancel">${this._t('UI/Merge/Cancel', 'Cancel')}</button>
        </div>
      </div>`;
    document.body.appendChild(wrap);

    const inst = { wrap, sig: this._sig(m), busy: false, data: m };
    this._inst = inst;
    this._fill(inst);

    wrap.querySelector('.amodal-mask').addEventListener('click', () => this._act('cancel'));
    for (const b of wrap.querySelectorAll('[data-act="cancel"]')) {
      b.addEventListener('click', () => this._act('cancel'));
    }
    return inst;
  },

  _fill(inst) {
    const m = inst.data;
    const body = inst.wrap.querySelector('.merge-body');
    body.textContent = '';
    const grid = document.createElement('div');
    grid.className = 'merge-grid';
    grid.appendChild(this._col(m, 'self'));
    grid.appendChild(this._col(m, 'other'));
    body.appendChild(grid);
    inst.wrap.querySelector('.merge-warn').textContent =
      this._t('UI/Merge/Warn', 'The other account will be removed permanently — its save and its bindings go with it.');
  },

  // 一列 = 一个账户的基本信息 + 一个「保留这个账户」按钮
  _col(m, side) {
    const a = m[side] || {};
    const col = document.createElement('div');
    col.className = 'amodal-col merge-col';

    const head = document.createElement('div');
    head.className = 'amodal-colhead';
    head.textContent = this._t(side === 'self' ? 'UI/Merge/Self' : 'UI/Merge/Other',
      side === 'self' ? 'This account' : 'The other account');

    const name = document.createElement('div');
    name.className = 'merge-name';
    name.textContent = a.name || '—';

    const rows = document.createElement('div');
    rows.className = 'merge-rows';
    const row = (k, v) => {
      const r = document.createElement('div');
      r.className = 'merge-row';
      const kk = document.createElement('span');
      kk.className = 'merge-k';
      kk.textContent = k;
      const vv = document.createElement('span');
      vv.className = 'merge-v';
      vv.textContent = v;
      r.appendChild(kk); r.appendChild(vv);
      rows.appendChild(r);
    };
    row(this._t('UI/Merge/Id', 'Account'), '#' + (a.id != null ? a.id : '?'));
    row(this._t('UI/Merge/Level', 'Level'), String(a.level != null ? a.level : 1));
    row(this._t('UI/Merge/Created', 'Joined'), this._date(a.createdAt));
    row(this._t('UI/Merge/Seen', 'Last seen'), this._date(a.lastSeen));
    const links = (a.links || []).map((l) => this._provLabel(l.provider)
      + (l.email || l.name ? ': ' + (l.email || l.name) : ''));
    row(this._t('UI/Merge/Links', 'Linked'),
      links.length ? links.join(' · ') : this._t('UI/Merge/None', 'None'));

    const keep = document.createElement('button');
    keep.className = 'merge-btn keep';
    keep.type = 'button';
    keep.textContent = this._t('UI/Merge/Keep', 'Keep this one');
    keep.addEventListener('click', () => this._act(side));

    const tip = document.createElement('div');
    tip.className = 'merge-tip';
    tip.textContent = this._t('UI/Merge/Tip', 'The other one gets removed.');

    col.appendChild(head);
    col.appendChild(name);
    col.appendChild(rows);
    col.appendChild(keep);
    col.appendChild(tip);
    return col;
  },

  async _act(what) {
    const inst = this._inst;
    if (!inst || inst.busy) return;
    inst.busy = true;
    const btns = [...inst.wrap.querySelectorAll('.merge-btn')];
    for (const b of btns) b.disabled = true;
    inst.wrap.classList.add('busy');

    let r;
    try {
      r = (typeof Account !== 'undefined' && Account.merge)
        ? await Account.merge(what) : { ok: false, error: 'offline' };
    } catch (e) {
      r = { ok: false, error: 'network' };
    }

    if (!r || !r.ok) {
      inst.busy = false;
      inst.wrap.classList.remove('busy');
      for (const b of btns) b.disabled = false;
      inst.wrap.querySelector('.merge-warn').textContent =
        (typeof Account !== 'undefined' && Account.errorText)
          ? Account.errorText(r && r.error) : this._t('UI/Merge/Failed', 'Merge failed');
      return;
    }

    this.close();
    // 身份可能整个换了（保留了另一个账户）：让准备页/账户窗口按新身份重画。
    if (typeof UI !== 'undefined' && UI._refreshConnectName) UI._refreshConnectName();
    if (typeof AccountUI !== 'undefined' && AccountUI._render) AccountUI._render();
    if (typeof NameScreen !== 'undefined') NameScreen.check(Account.me);
    // 合并完可能又出现一次待合并（理论上不会，兜一层防止弹窗卡在"已提交"状态）
    if (Account.pendingMerge) this.check();
  },
};
