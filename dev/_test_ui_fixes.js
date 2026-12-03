// 界面回归测试：输入框可打字 / 窗口互斥 / 站点标题。
// 用法：node dev/_test_ui_fixes.js
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8095;
const CDP = 9341;
const DB = path.join(ROOT, 'dev', '_test', 'fix.db');
const ADMIN_PASS = 'fix-admin-9931';
const PAGE = 'http://127.0.0.1:' + PORT + '/';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failed = 0;
function check(name, cond, extra) {
  if (!cond) failed++;
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ('  -> ' + JSON.stringify(extra))));
}

async function main() {
  const PROFILE = path.join(ROOT, 'dev', '_test', 'fix-profile-' + Date.now());
  fs.mkdirSync(path.join(ROOT, 'dev', '_test'), { recursive: true });
  for (const f of fs.readdirSync(path.dirname(DB))) {
    if (f.startsWith('fix.db')) fs.rmSync(path.join(path.dirname(DB), f), { force: true });
  }
  const srv = spawn(process.execPath, ['server.js', '--port', String(PORT), '--db', DB,
    '--admin-pass', ADMIN_PASS, '--no-restart'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  srv.stdout.on('data', (d) => { log += d.toString(); });
  srv.stderr.on('data', (d) => { log += d.toString(); });
  for (let i = 0; i < 300; i++) {
    try { const r = await fetch(PAGE); if (r.ok) break; } catch (e) { /* wait */ }
    await sleep(300);
  }

  const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + CDP,
    '--user-data-dir=' + PROFILE, '--disable-gpu', '--no-first-run',
    '--window-size=1280,760', PAGE], { stdio: 'ignore' });

  let page = null;
  for (let i = 0; i < 80; i++) {
    try {
      const list = await (await fetch('http://127.0.0.1:' + CDP + '/json/list')).json();
      page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) break;
    } catch (e) { /* wait */ }
    await sleep(250);
  }
  if (!page) throw new Error('no page target');

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const waiters = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); }
  };
  const call = (method, params) => new Promise((res) => {
    const n = ++id;
    waiters.set(n, res);
    ws.send(JSON.stringify({ id: n, method, params: params || {} }));
  });
  await new Promise((r) => { ws.onopen = r; });
  await call('Runtime.enable');
  await call('Page.enable');

  const evalJs = async (expr) => {
    const r = await call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const waitFor = async (expr, ms) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (await evalJs(expr)) return true; } catch (e) { /* reload */ }
      await sleep(400);
    }
    return false;
  };

  if (!await waitFor("!!(typeof Account !== 'undefined' && Account.ready && window.__uiBooted && window.__game)", 240000)) {
    throw new Error('页面没准备好：\n' + log);
  }

  // ---- 标题 ----
  const title = await evalJs("(document.getElementById('connectTitle') || {}).textContent");
  check('准备页大标题是 Flocn.cn', title === 'Flocn.cn', title);

  // ---- 输入框能打字 ----
  await evalJs(`(() => {
    document.getElementById('accBtn').click();
    const w = document.getElementById('account');
    w.querySelector('[data-tab="register"]').click();
    return true;
  })()`);

  const KEYDEF = {};
  for (let i = 0; i < 26; i++) {
    const ch = String.fromCharCode(97 + i);
    KEYDEF[ch] = ['Key' + ch.toUpperCase(), 65 + i];
  }
  const key = async (ch, code, vk, text) => {
    await call('Input.dispatchKeyEvent', {
      type: 'keyDown', key: ch, code, text: text === undefined ? ch : text,
      windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
    });
    await call('Input.dispatchKeyEvent', {
      type: 'keyUp', key: ch, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
    });
    await sleep(45);
  };

  const bad = [];
  for (const ch of Object.keys(KEYDEF)) {
    const [code, vk] = KEYDEF[ch];
    await evalJs("(() => { const i = document.getElementById('accRegName'); i.value = ''; i.focus(); return true; })()");
    await key(ch, code, vk);
    const val = await evalJs("document.getElementById('accRegName').value");
    if (val !== ch) bad.push(ch);
  }
  check('26 个字母都能打进输入框', bad.length === 0, bad);

  // 数字与空格（游戏用 1~0 换列、空格是 reach，都必须让给输入框）
  await evalJs("(() => { const i = document.getElementById('accRegName'); i.value = ''; i.focus(); return true; })()");
  await key('1', 'Digit1', 49);
  await key(' ', 'Space', 32, ' ');
  await key('0', 'Digit0', 48);
  const numVal = await evalJs("document.getElementById('accRegName').value");
  check('数字与空格也能打进输入框', numVal === '1 0', numVal);

  // ---- 回车不被吞：空表单回车应触发校验提示（说明 Enter 到了账户逻辑） ----
  await evalJs("(() => { const w = document.getElementById('account'); w.querySelector('[data-tab=\"login\"]').click(); const i = w.querySelector('#accLoginName'); i.value = ''; i.focus(); return true; })()");
  await key('Enter', 'Enter', 13, '\r');
  const msg = await evalJs("(document.getElementById('accLoginMsg') || {}).textContent");
  check('输入框里回车交给账户逻辑处理', !!msg && msg.length > 0, msg);

  // ---- 窗口互斥 ----
  await evalJs("document.getElementById('accBtn').click()");   // 先关掉
  const closed = await evalJs("document.getElementById('account').classList.contains('hidden')");
  check('再点齿轮关闭账户窗口', closed === true, closed);

  await evalJs("document.getElementById('accBtn').click()");
  await evalJs("document.body.focus(); if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); true");
  await key('z', 'KeyZ', 90);                                   // 非输入态：Z 打开背包
  const w2 = await evalJs(`({
    bag: !document.getElementById('inventory').classList.contains('hidden'),
    acc: !document.getElementById('account').classList.contains('hidden'),
  })`);
  check('Z 打开背包', w2.bag === true, w2);
  check('打开背包时账户窗口自动关闭', w2.acc === false, w2);

  await evalJs("document.getElementById('accBtn').click()");
  const w3 = await evalJs(`({
    bag: !document.getElementById('inventory').classList.contains('hidden'),
    acc: !document.getElementById('account').classList.contains('hidden'),
  })`);
  check('打开账户窗口时背包自动关闭', w3.bag === false && w3.acc === true, w3);

  await evalJs("UI.setWindow('settings', true); true");
  await evalJs("document.getElementById('accBtn').click()");
  const w4 = await evalJs(`({
    set: !document.getElementById('settings').classList.contains('hidden'),
    acc: !document.getElementById('account').classList.contains('hidden'),
  })`);
  check('账户窗口与设置窗口互斥', w4.set === false && w4.acc === true, w4);

  // 拖拽开始时关掉全部窗口（含账户）
  await evalJs("UI.onCloseAll && UI.onCloseAll(); true");
  const w5 = await evalJs("document.getElementById('account').classList.contains('hidden')");
  check('关闭全部窗口包含账户窗口', w5 === true, w5);

  // ---- Ready 按钮：尺寸 / 箭头 / 与玩家名对齐 ----
  const readyShown = await waitFor("(() => { const b = document.getElementById('connectBtn'); return !!b && !b.classList.contains('hidden'); })()", 90000);
  check('准备页出现 Ready 按钮', readyShown, null);
  const box = await evalJs(`(() => {
    const n = document.getElementById('connectName').getBoundingClientRect();
    const b = document.getElementById('connectBtn').getBoundingClientRect();
    const i = document.querySelector('#connectBtn i');
    const cs = i ? getComputedStyle(i) : null;
    return { nc: n.top + n.height / 2, bc: b.top + b.height / 2, w: b.width, h: b.height, tri: cs ? cs.borderLeftWidth : '' };
  })()`);
  check('玩家名与 Ready 按钮中心线对齐', Math.abs(box.nc - box.bc) <= 1.5, box);
  check('Ready 按钮变小', box.w < 180 && box.h < 48, box);
  check('Ready 按钮右侧有箭头', box.tri === '13px', box);

  // ---- 转场：准备页 -> 游戏（黑幕 + 圆孔放大） ----
  await evalJs("document.getElementById('connectBtn').click(); true");
  const irisOn = await waitFor("(() => { const c = document.getElementById('iris'); return !!c && c.style.display === 'block'; })()", 8000);
  check('点 Ready 出现圆形转场黑幕', irisOn, null);
  const connectGone = await waitFor("!document.getElementById('connect')", 12000);
  check('转场结束后准备页被撤掉', connectGone, null);
  const joinedNow = await waitFor("window.__game && window.__game.joined === true", 12000);
  check('转场后已经入服', joinedNow, null);

  // ---- 转场：游戏 -> 准备页（准备页从圆孔外收束） ----
  await evalJs("window.__game.returnToStartScreen(); true");
  const clipOn = await waitFor("(() => { const c = document.getElementById('connect'); return !!c && (c.style.clipPath || '').indexOf('irisHole') >= 0; })()", 8000);
  check('回退时准备页按圆孔收束', clipOn, null);
  const clipOff = await waitFor("(() => { const c = document.getElementById('connect'); return !!c && !c.style.clipPath; })()", 12000);
  check('收束结束后准备页完整显示', clipOff, null);

  // ---- 死亡界面：死因下发的是【文案键】，必须由客户端按当前语言翻译 ----
  // 服务端只有一种语言（en_US），所以 killedBy 里存的永远是键而不是译文；
  // 少了这层翻译，中文玩家会看到 "<Status/Poison/Name>" 或英文。
  const deathCause = await evalJs(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const out = {};
    const prev = I18N.lang();
    // hideDeathScreen 只是让面板淡出，DOM 要 400ms 后才摘；
    // 而 showDeathScreen 见到 _deathEl 就会直接 return。所以每次读完都等它彻底消失，
    // 再用【最后一个】.death-cause 取值（旧的那几个可能还在淡出）。
    const read = async (cause) => {
      await sleep(450);
      UI.showDeathScreen(cause);
      const list = document.querySelectorAll('.death-cause');
      const txt = list.length ? list[list.length - 1].textContent : null;
      UI.hideDeathScreen();
      return txt;
    };
    I18N.setLang('zh_CN');
    out.poisonZh = await read('Status/Poison/Name');
    out.pollenZh = await read('Mobs/pollen_shot/Name');
    I18N.setLang('en_US');
    out.poisonEn = await read('Status/Poison/Name');
    // 不是键的普通字符串要原样显示（旧存档 / 自定义死因不能变成空）
    out.raw = await read('Some Custom Name');
    await sleep(450);
    I18N.setLang(prev);
    return out;
  })()`);
  check('中毒死因显示中文「中毒」', deathCause && deathCause.poisonZh === '中毒', deathCause);
  check('花粉死因显示中文「花粉」', deathCause && deathCause.pollenZh === '花粉', deathCause);
  check('英文下中毒死因是 Poison', deathCause && deathCause.poisonEn === 'Poison', deathCause);
  check('非键的死因原样显示', deathCause && deathCause.raw === 'Some Custom Name', deathCause);

  console.log(failed ? ('\n失败 ' + failed + ' 项') : '\n全部通过');

  try { ws.close(); } catch (e) { /* ignore */ }
  chrome.kill(); srv.kill();
  await sleep(300);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
