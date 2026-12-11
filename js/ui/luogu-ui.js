// js/ui/luogu-ui.js — 洛谷登录弹窗（没有官方 OAuth：走云剪贴板取证）
//
// 为什么是弹窗而不是跳转：洛谷没有给第三方应用的授权页，只能让玩家
//   ① 把本站生成的 10 位代码粘进自己洛谷账号的云剪贴板并保存；
//   ② 把那份剪贴板的 8 位链接贴回来；
// 服务端去抓那份剪贴板（内容里有代码 -> 证明是你改的；剪贴板作者 uid -> 证明是哪个洛谷号）。
// 所以这个弹窗只负责"显示代码 / 收链接 / 报结果"，所有判定都在服务端。
'use strict';

const LuoguUI = {
  _built: false,
  _code: '',
  _busy: false,

  // 打开弹窗：每次打开都要一段新代码（旧代码在同一台浏览器上会被服务端作废）
  async open() {
    if (typeof Account === 'undefined') return;
    this._build();
    this._show(true);
    this._msg('');
    this._code = '';
    this._setCode(I18N.t('UI/Luogu/CodeLoading'));
    this._setBusy(true);
    const r = await Account.lgStart();
    this._setBusy(false);
    if (!r.ok) {
      this._setCode('—');
      this._msg(Account.errorText(r.error), 'err');
      return;
    }
    this._code = r.code;
    this._setCode(r.code);
    const mins = Math.max(1, Math.round((r.ttlMs || 600000) / 60000));
    this._msg(I18N.tf('UI/Luogu/Valid', { 0: mins }), '');
    const input = document.getElementById('lgPaste');
    if (input) { input.value = ''; try { input.focus(); } catch (e) { /* ignore */ } }
  },

  close() { this._show(false); },

  _show(v) {
    const el = document.getElementById('lgModal');
    if (el) el.classList.toggle('hidden', !v);
  },

  _setCode(txt) {
    const el = document.getElementById('lgCode');
    if (el) el.textContent = txt;
  },

  _msg(txt, kind) {
    const el = document.getElementById('lgMsg');
    if (!el) return;
    el.textContent = txt || '';
    el.classList.toggle('err', kind === 'err');
    el.classList.toggle('ok', kind === 'ok');
  },

  _setBusy(v) {
    this._busy = !!v;
    const go = document.getElementById('lgGo');
    if (go) go.disabled = !!v;
  },

  // 复制代码：优先异步剪贴板；不行就退回选中文本（玩家自己 Ctrl+C）
  async _copy() {
    const code = this._code;
    if (!code) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(code);
      ok = true;
    } catch (e) {
      try {
        const el = document.getElementById('lgCode');
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel.removeAllRanges(); sel.addRange(range);
        ok = !!(document.execCommand && document.execCommand('copy'));
      } catch (e2) { ok = false; }
    }
    this._msg(I18N.t(ok ? 'UI/Luogu/Copied' : 'UI/Luogu/CopyManual'), ok ? 'ok' : '');
  },

  async _verify() {
    if (this._busy) return;
    const input = document.getElementById('lgPaste');
    const paste = String((input && input.value) || '').trim();
    if (!paste) { this._msg(I18N.t('UI/Luogu/NeedPaste'), 'err'); return; }
    if (!this._code || this._code === '—') { this.open(); return; }
    const bodyEl = document.getElementById('lgBody');
    const clientBody = String((bodyEl && bodyEl.value) || '').trim();
    this._setBusy(true);
    this._msg(I18N.t('UI/Luogu/Checking'), '');
    const r = await Account.lgVerify(this._code, paste, clientBody);
    // 服务器读不到洛谷：把这个兜底区展开，把"直接看原文"的链接填好
    if (!r.ok && (r.error === 'luogu_region' || r.error === 'luogu_blocked')) {
      const more = document.getElementById('lgMore');
      const raw = document.getElementById('lgRaw');
      if (more) more.open = true;
      if (raw) raw.href = 'https://www.luogu.com/paste/' + encodeURIComponent(paste) + '?_contentOnly=1';
    }
    this._setBusy(false);
    if (!r.ok) { this._msg(Account.errorText(r.error), 'err'); return; }
    // 身份变了：与 OAuth 回调一致，带 ?lg=... 整页重开，让页面用新身份重新 /api/auth
    this._msg(I18N.t('UI/Luogu/Ok'), 'ok');
    const q = r.merge ? 'merge' : (r.mode || 'bind');
    setTimeout(() => { location.href = '/?lg=' + encodeURIComponent(q); }, 350);
  },

  _build() {
    if (this._built) return;
    this._built = true;
    const el = document.createElement('div');
    el.id = 'lgModal';
    el.className = 'window hidden';
    el.innerHTML = `
      <div class="win-title">${I18N.t('UI/Luogu/Title')}</div>
      <button class="win-close" id="lgClose" aria-label="Close"><img src="assets/ui/btn-close.svg?v=${ASSET_VER}" alt=""></button>
      <div class="win-body lg-body">
        <div class="lg-step"><span class="lg-num">1</span>${I18N.t('UI/Luogu/Step1')}</div>
        <div class="lg-code-row">
          <div class="lg-code" id="lgCode">…</div>
          <button class="acc-btn lg-copy" id="lgCopy">${I18N.t('UI/Luogu/Copy')}</button>
        </div>
        <div class="lg-step"><span class="lg-num">2</span>${I18N.t('UI/Luogu/Step2')}</div>
        <a class="lg-link" id="lgNew" href="https://www.luogu.com/paste/new"
           target="_blank" rel="noopener noreferrer">${I18N.t('UI/Luogu/OpenNew')}</a>
        <div class="lg-step"><span class="lg-num">3</span>${I18N.t('UI/Luogu/Step3')}</div>
        <input class="lg-input" id="lgPaste" type="text" spellcheck="false" autocomplete="off"
               placeholder="${I18N.t('UI/Luogu/Placeholder')}" />
        <button class="acc-btn lg-go" id="lgGo">${I18N.t('UI/Luogu/Verify')}</button>
        <!-- 服务器被洛谷拒之门外时的兜底：让玩家把自己浏览器里看到的那页内容粘回来 -->
        <details class="lg-more" id="lgMore">
          <summary>${I18N.t('UI/Luogu/Manual/Title')}</summary>
          <div class="lg-step lg-hint">${I18N.t('UI/Luogu/Manual/Hint')}</div>
          <a class="lg-link" id="lgRaw" target="_blank" rel="noopener noreferrer">${I18N.t('UI/Luogu/Manual/Link')}</a>
          <textarea class="lg-input lg-textarea" id="lgBody" spellcheck="false"
                    placeholder="${I18N.t('UI/Luogu/Manual/Placeholder')}"></textarea>
        </details>
        <div class="acc-msg lg-msg" id="lgMsg"></div>
      </div>`;
    document.body.appendChild(el);
    el.querySelector('#lgClose').addEventListener('click', () => this.close());
    el.querySelector('#lgCopy').addEventListener('click', () => this._copy());
    el.querySelector('#lgGo').addEventListener('click', () => this._verify());
    const input = el.querySelector('#lgPaste');
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); this._verify(); } });
  },
};

if (typeof module !== 'undefined' && module.exports) module.exports = { LuoguUI };
