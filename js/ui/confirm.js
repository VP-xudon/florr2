// ui/confirm.js — 站内确认框（唯一实现）
//
// 为什么不用 window.confirm：
//   浏览器原生对话框的字体、配色、层级都不属于游戏画面，而且会阻塞整个主线程（连渲染都停），
//   用户口径：**禁止任何原生提示框**。所以危险操作（解绑 / 清空背包 / 删除账户 / 全设备退出…）
//   统一走这里：一块半透明暗底 + 一张面板 + 两粒按钮，纯色、与其它窗口同一套字体与描边。
//
// 用法：
//   const ok = await UIConfirm.ask(I18N.tf('UI/Account/Admin/ConfirmDelete', { 0: name }));
//   if (!ok) return;
//
// 约定：
//   · 只用于【后果严重 / 不可撤销】的动作；普通操作不要弹（例如"退出公会"是直接执行）。
//   · 一次只有一个：新的 ask 会顶掉旧的（旧 Promise 返回 false），避免叠窗。
'use strict';

const UIConfirm = {
  _cur: null,

  ask(text, opts) {
    const o = opts || {};
    // 顶掉上一个：旧的那次按"取消"收尾
    if (this._cur) { try { this._cur(false); } catch (e) { /* ignore */ } }
    return new Promise((resolve) => {
      const mask = document.createElement('div');
      mask.id = 'uiConfirm';
      mask.className = 'uicf-mask';
      mask.innerHTML = `
        <div class="uicf-panel" role="dialog" aria-modal="true">
          <div class="uicf-text"></div>
          <div class="uicf-row">
            <button class="uicf-btn uicf-ok" type="button"></button>
            <button class="uicf-btn uicf-cancel" type="button"></button>
          </div>
        </div>`;
      const textEl = mask.querySelector('.uicf-text');
      // 正文可能是 i18n 里带参数的字符串（已翻译好），一律 textContent：不解析 HTML
      textEl.textContent = String(text == null ? '' : text);
      const okBtn = mask.querySelector('.uicf-ok');
      const noBtn = mask.querySelector('.uicf-cancel');
      okBtn.textContent = o.okText || I18N.t('UI/Confirm/Ok', 'OK');
      noBtn.textContent = o.cancelText || I18N.t('UI/Confirm/Cancel', 'Cancel');

      const done = (v) => {
        if (this._cur !== done) return;
        this._cur = null;
        mask.remove();
        document.removeEventListener('keydown', onKey, true);
        resolve(!!v);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
        else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); done(true); }
      };
      // 键盘：Enter = 确定、Esc = 取消（capture 阶段，先于游戏热键）
      document.addEventListener('keydown', onKey, true);
      okBtn.addEventListener('click', () => done(true));
      noBtn.addEventListener('click', () => done(false));
      // 点暗底 = 取消（点面板本身不关）
      mask.addEventListener('mousedown', (e) => { if (e.target === mask) done(false); });

      this._cur = done;
      document.body.appendChild(mask);
      okBtn.focus();
    });
  },
};
