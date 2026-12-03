// 账户窗口端到端测试（无头 Chrome + CDP）
//   游客 -> 注册正式账户 -> 权限收紧（无调试/F3/管理员指令）-> 清空本地重开
//   -> 用内置管理员登录 -> 权限放开（调试默认开/F3 可用/管理面板能列出账户）
// 用法：node dev/_test_account_ui.js
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8092;
const CDP = 9338;
const DB = path.join(ROOT, 'dev', '_test', 'ui.db');
const ADMIN_PASS = 'ui-admin-7c21';
const PAGE = 'http://127.0.0.1:' + PORT + '/';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failed = 0;
function check(name, cond, extra) {
  if (!cond) failed++;
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ('  -> ' + JSON.stringify(extra))));
}

let srv = null, chrome = null, ws = null;

async function main() {
  // 每次用全新的 profile 目录：Chrome 的 profile 有上千个文件，删它既慢又会被
  // 批量删除保护拦下，不如直接换一个名字（用完由 dev 清理脚本统一删）。
  const PROFILE = path.join(ROOT, 'dev', '_test', 'ui-profile-' + Date.now());
  fs.mkdirSync(path.join(ROOT, 'dev', '_test'), { recursive: true });
  fs.rmSync(DB, { force: true });
  for (const f of fs.readdirSync(path.dirname(DB))) {
    if (f.startsWith('ui.db-')) fs.rmSync(path.join(path.dirname(DB), f), { force: true });
  }
  srv = spawn(process.execPath, ['server.js', '--port', String(PORT), '--db', DB, '--admin-pass', ADMIN_PASS, '--no-restart'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  srv.stdout.on('data', (d) => { log += d.toString(); });
  srv.stderr.on('data', (d) => { log += d.toString(); });
  for (let i = 0; i < 300; i++) {
    try { const r = await fetch(PAGE); if (r.ok) break; } catch (e) { /* 还没起来 */ }
    await sleep(300);
  }

  chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + CDP,
    '--user-data-dir=' + PROFILE,
    '--disable-gpu', '--no-first-run', '--window-size=1280,760', PAGE], { stdio: 'ignore' });

  let page = null;
  for (let i = 0; i < 80; i++) {
    try {
      const list = await (await fetch('http://127.0.0.1:' + CDP + '/json/list')).json();
      page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) break;
    } catch (e) { /* 还没起来 */ }
    await sleep(250);
  }
  if (!page) throw new Error('没有拿到页面 target');

  ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const waiters = new Map();
  const jsErrors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      jsErrors.push((d.exception && d.exception.description) || d.text);
    } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      jsErrors.push(m.params.args.map((a) => a.value !== undefined ? a.value : a.description).join(' '));
    }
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
    if (r.result && r.result.exceptionDetails) {
      throw new Error(r.result.exceptionDetails.text + ' ' +
        JSON.stringify(r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description));
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const waitFor = async (expr, ms, tag) => {
    const t0 = Date.now();
    let n = 0;
    while (Date.now() - t0 < ms) {
      try { if (await evalJs(expr)) return true; } catch (e) { /* 页面正在重载 */ }
      if (tag && (++n % 25) === 0) console.log('  …等待 ' + tag + ' ' + Math.round((Date.now() - t0) / 1000) + 's');
      await sleep(400);
    }
    return false;
  };

  // ---- 1) 游客 ----
  if (!await waitFor("!!(typeof Account !== 'undefined' && Account.ready && window.__uiBooted && window.__game)", 240000, 'boot')) {
    const st = await evalJs(`({
      rs: document.readyState,
      acc: typeof Account, accReady: (typeof Account !== 'undefined') && Account.ready,
      game: typeof window.__game, booted: !!window.__uiBooted,
      err: window.__bootError || null,
    })`).catch((e) => String(e));
    throw new Error('页面没准备好：' + JSON.stringify(st) + '\n' + log +
      '\n--- 页面报错 ---\n' + jsErrors.slice(0, 20).join('\n'));
  }
  const g = await evalJs("({kind: Account.me && Account.me.kind, name: Account.me && Account.me.name, btn: !!document.getElementById('accBtn')})");
  check('首访自动分配游客', g.kind === 'guest' && /^Guest #\d{4}$/.test(g.name || ''), g);
  check('账户按钮出现', g.btn === true, g);

  // ---- 2) 打开账户窗口 ----
  await evalJs("document.getElementById('accBtn').click()");
  await sleep(400);
  const w1 = await evalJs(`(() => {
    const w = document.getElementById('account');
    const warn = w.querySelector('[data-panel="register"] .acc-warn');
    return {
      open: !!w && !w.classList.contains('hidden'),
      tabs: Array.from(w.querySelectorAll('.set-tab')).map(t => t.dataset.tab + ':' + t.classList.contains('hidden')),
      guest: !!w.querySelector('.acc-guest'),
      regNameBig: !!w.querySelector('#accRegName.big'),
      warn: warn ? warn.textContent : '',
    };
  })()`);
  check('窗口能打开', w1.open === true, w1);
  check('游客看到登录/注册两个分栏', w1.tabs[0] === 'login:false' && w1.tabs[1] === 'register:false', w1.tabs);
  check('游客没有账户/数据库分栏', w1.tabs[2] === 'account:true' && w1.tabs[3] === 'admin:true', w1.tabs);
  check('标签页标题是 Flocn.cn', (await evalJs('document.title')) === 'Flocn.cn', await evalJs('document.title'));
  check('注册的玩家名输入框更大', w1.regNameBig === true, w1);
  check('注册页提示玩家名不可修改', w1.warn.length > 0, w1.warn);

  // ---- 3) 注册（不刷新页面：直接退回准备页，点 Ready 重新入服）----
  await evalJs('window.__noReload = 1; true');
  await evalJs(`(() => {
    const w = document.getElementById('account');
    w.querySelector('[data-tab="register"]').click();
    w.querySelector('#accRegName').value = 'Tester';
    w.querySelector('#accRegPass').value = 'pass1234';
    w.querySelector('#accRegPass2').value = 'pass1234';
    w.querySelector('#accRegBtn').click();
    return true;
  })()`);
  const registered = await waitFor(
    "typeof Account !== 'undefined' && !!Account.me && Account.me.kind === 'user'",
    30000, 'register');
  check('注册成功并切换身份', registered, null);
  const atConnect = await waitFor(
    "!!document.getElementById('connect') && !document.getElementById('connectBtn').classList.contains('hidden')",
    60000, 'connect');
  check('注册后回到准备页（没有刷新页面）',
    atConnect && (await evalJs("window.__noReload === 1")), atConnect);
  const u = await evalJs("({name: Account.me.name, id: Account.me.id, admin: Account.isAdmin()})");
  check('正式账户名与号段正确', u.name === 'Tester' && u.id >= 10000, u);
  check('新注册账户不是管理员', u.admin === false, u);

  // 准备页点 Ready -> 用新身份重新入服
  await evalJs("document.getElementById('connectBtn').click(); true");
  const rejoined = await waitFor("window.__game && window.__game.joined === true", 60000, 'rejoin');
  check('准备页点 Ready 重新入服', rejoined, null);
  const joinedName = await evalJs("window.__game.player.name");
  check('重新入服后玩家名是新账户', joinedName === 'Tester', joinedName);

  // ---- 4) 普通玩家的权限收紧 ----
  await evalJs("document.getElementById('accBtn').click()");
  await sleep(300);
  const p1 = await evalJs(`(() => {
    const w = document.getElementById('account');
    const row = document.getElementById('setDebug') ? document.getElementById('setDebug').closest('.set-row') : null;
    return {
      open: !!w && !w.classList.contains('hidden'),
      status: !!w.querySelector('.acc-card'),
      name: (w.querySelector('.acc-name') || {}).textContent || '',
      tabsHidden: w.querySelector('#accTabs').classList.contains('hidden'),
      debugRow: row ? row.classList.contains('hidden') : null,
      dbg: !!window.__debug,
      cmds: (typeof Chat !== 'undefined') ? Chat._allCommands() : [],
    };
  })()`);
  check('已登录显示身份卡', p1.open && p1.status && p1.name === 'Tester', p1);
  check('已登录后隐藏登录/注册分栏', p1.tabsHidden === true, p1);
  check('普通玩家看不到调试模式选项', p1.debugRow === true, p1);
  check('普通玩家 debug 关闭', p1.dbg === false, p1);
  check('普通玩家指令提示不含管理员指令', p1.cmds.indexOf('summon') < 0 && p1.cmds.indexOf('give') < 0, p1.cmds);

  // F3 对普通玩家无效
  const f3 = await evalJs(`(() => {
    document.getElementById('account').classList.add('hidden');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F3', code: 'F3', bubbles: true }));
    return typeof DebugScreen !== 'undefined' && !!DebugScreen.on;
  })()`);
  check('普通玩家按 F3 没反应', f3 === false, f3);

  // 管理员指令：本地就拦掉
  const denied = await evalJs(`(() => {
    Chat.history.length = 0;
    Chat._runCommand('/summon 1 common 1');
    return Chat.history.map(m => m.label || m.text).join('|');
  })()`);
  check('普通玩家用管理员指令被拒', /permission|权限/i.test(denied), denied);

  // ---- 5) 退登 -> 变回游客 -> 用管理员登录（全程不刷新页面）----
  // 退登会解绑服务端那枚 key，客户端立刻重新鉴权拿到一个新游客，再退回准备页。
  await evalJs(`(() => {
    document.getElementById('accBtn').click();
    const b = document.getElementById('accLogout');
    if (!b) return false;
    b.click();
    return true;
  })()`);
  const loggedOut = await waitFor(
    "typeof Account !== 'undefined' && !!Account.me && Account.me.kind === 'guest' && !!document.getElementById('connect')",
    60000, 'logout');
  check('退登后变回游客并回到准备页', loggedOut, null);
  check('退登也没有刷新页面', await evalJs("window.__noReload === 1"), null);

  // 准备页上不点 Ready 直接登录管理员：准备页复用，只更新玩家名
  await evalJs(`(() => {
    document.getElementById('accBtn').click();
    const w = document.getElementById('account');
    w.querySelector('[data-tab="login"]').click();
    w.querySelector('#accLoginName').value = 'Admin';
    w.querySelector('#accLoginPass').value = ${JSON.stringify(ADMIN_PASS)};
    w.querySelector('#accLoginBtn').click();
    return true;
  })()`);
  const adminIn = await waitFor(
    "typeof Account !== 'undefined' && !!Account.me && Account.me.isAdmin === true",
    60000, 'admin-login');
  check('内置管理员能登录', adminIn, null);
  const cname = await waitFor(
    "!!document.getElementById('connectName') && document.getElementById('connectName').textContent === 'Admin'",
    20000, 'connect-name');
  check('准备页玩家名跟着换成新账户', cname, await evalJs("(document.getElementById('connectName')||{}).textContent"));

  await evalJs("document.getElementById('connectBtn').click(); true");
  await waitFor("window.__game && window.__game.joined === true", 60000, 'admin-rejoin');

  // ---- 6) 管理员权限放开 ----
  const p2 = await evalJs(`(() => {
    const row = document.getElementById('setDebug') ? document.getElementById('setDebug').closest('.set-row') : null;
    return {
      name: Account.me.name,
      admin: Account.isAdmin(),
      debugRow: row ? !row.classList.contains('hidden') : null,
      dbg: !!window.__debug,
      cmds: Chat._allCommands(),
      accBtn: !!document.getElementById('accBtn'),
    };
  })()`);
  check('管理员身份正确', p2.admin === true && p2.name === 'Admin', p2);
  check('管理员看得到调试模式选项', p2.debugRow === true, p2);
  check('管理员调试模式默认开启', p2.dbg === true, p2);
  check('管理员指令提示完整', p2.cmds.indexOf('summon') >= 0 && p2.cmds.indexOf('give') >= 0, p2.cmds);

  const f3b = await evalJs(`(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F3', code: 'F3', bubbles: true }));
    const on = typeof DebugScreen !== 'undefined' && !!DebugScreen.on;
    if (on) DebugScreen.toggle();
    return on;
  })()`);
  check('管理员按 F3 打开调试屏幕', f3b === true, f3b);

  // 调试模式即时生效：关掉再打开，槽位必须立刻按 slotCount() 补齐（不需要重开页面）
  const dbgToggle = await evalJs(`(() => {
    const p = window.__game.player;
    const before = p.slots.length;
    // 模拟"会话是按 5 格建的"，再打开调试模式
    p.slots = p.slots.slice(0, 5); p.subSlots = p.subSlots.slice(0, 5);
    UI.onSettingChange('debug', false);
    const off = { dbg: !!window.__debug, n: p.slots.length };
    UI.onSettingChange('debug', true);
    const on = { dbg: !!window.__debug, n: p.slots.length };
    return { before, off, on };
  })()`);
  check('调试模式即时生效（槽位立即补齐）',
    dbgToggle.off.dbg === false && dbgToggle.on.dbg === true && dbgToggle.on.n === 10, dbgToggle);

  // 管理面板：列表 + 大弹窗
  await evalJs(`(() => {
    document.getElementById('accBtn').click();
    document.querySelector('#account [data-tab="admin"]').click();
    return true;
  })()`);
  const listed = await waitFor("document.querySelectorAll('#accList .acc-item').length >= 2", 15000);
  check('管理面板列出账户', listed, await evalJs("document.querySelectorAll('#accList .acc-item').length"));
  const total = await evalJs("(document.getElementById('accTotal') || {}).textContent || ''");
  check('管理面板显示统计', /账户|accounts/i.test(total), total);

  const tabsAdmin = await evalJs(`(() => {
    const w = document.getElementById('account');
    return {
      tabsHidden: w.querySelector('#accTabs').classList.contains('hidden'),
      list: Array.from(w.querySelectorAll('.set-tab')).map(t => t.dataset.tab + ':' + t.classList.contains('hidden')),
    };
  })()`);
  check('管理员看到账户/数据库两栏', tabsAdmin.tabsHidden === false
    && tabsAdmin.list[0] === 'login:true' && tabsAdmin.list[1] === 'register:true'
    && tabsAdmin.list[2] === 'account:false' && tabsAdmin.list[3] === 'admin:false', tabsAdmin);

  // 点一行 -> 屏幕正中的大弹窗
  const firstId = await evalJs("parseInt(document.querySelector('#accList .acc-item').dataset.id, 10)");
  await evalJs("document.querySelector('#accList .acc-item').click(); true");
  const modal = await waitFor(`(() => {
    const w = document.querySelector('.amodal-wrap');
    const id = w && w.querySelector('.amodal-id');
    return !!w && !!w.querySelector('.amodal-mask') && !!id
      && parseInt(id.textContent.replace('#', ''), 10) === ${firstId};
  })()`, 8000);
  check('点开账户出现大弹窗', modal, firstId);

  const panes = await evalJs(`(() => {
    const w = document.querySelector('.amodal-wrap');
    const r = w.querySelector('.amodal').getBoundingClientRect();
    return {
      bag: !!w.querySelector('[data-pane="bag"]'),
      all: !!w.querySelector('[data-pane="all"]'),
      rars: w.querySelectorAll('.amodal-rar').length,
      cards: w.querySelectorAll('.amodal-all .amodal-cell').length,
      maskPos: getComputedStyle(w.querySelector('.amodal-mask')).position,
      width: Math.round(r.width), cx: Math.round(r.left + r.width / 2), vw: innerWidth,
    };
  })()`);
  check('弹窗有左（背包）右（全部卡片）两栏', panes.bag && panes.all, panes);
  check('右栏按稀有度列出全部卡片', panes.rars >= 9 && panes.cards > 0, panes);
  check('弹窗居中且足够大', Math.abs(panes.cx - panes.vw / 2) < 3 && panes.width >= 900, panes);
  check('蒙版铺满屏幕', panes.maskPos === 'absolute', panes.maskPos);

  // 点蒙版不关闭；弹窗开着时游戏热键失效
  await evalJs("document.querySelector('.amodal-mask').click(); true");
  check('点蒙版不会关闭弹窗', await evalJs("!!document.querySelector('.amodal-wrap')"), null);
  const hot = await evalJs(`(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', bubbles: true }));
    return UI.isBagVisible();
  })()`);
  check('弹窗开着时按 Z 不会打开背包', hot === false, hot);

  await evalJs("document.querySelector('.amodal-x').click(); true");
  check('✕ 能关闭弹窗', await waitFor("!document.querySelector('.amodal-wrap')", 5000), null);

  // ---- 7) 弹窗里的实际写操作：改等级 / 加卡 / Shift / 拖动 / 删除 ----
  await evalJs(`(() => {
    const q = document.getElementById('accSearch');
    q.value = 'Tester';
    q.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  const found = await waitFor("document.querySelectorAll('#accList .acc-item').length === 1", 8000);
  check('搜索能定位到账户', found, await evalJs("document.querySelectorAll('#accList .acc-item').length"));
  const targetId = await evalJs("parseInt(document.querySelector('#accList .acc-item').dataset.id, 10)");
  await evalJs("document.querySelector('#accList .acc-item').click(); true");
  const targetReady = await waitFor(`(() => {
    const e = document.querySelector('.amodal-id');
    return !!document.querySelector('.amodal-lv') && !!e
      && parseInt(e.textContent.replace('#', ''), 10) === ${targetId};
  })()`, 8000);
  check('弹窗切到被搜索的账户', targetReady, targetId);

  // 背包数量轮询：直接读库，确保断言看的是"落库后的值"而不是界面
  const pollInv = async (key, want) => {
    const t0 = Date.now();
    while (Date.now() - t0 < 8000) {
      const n = await evalJs(`Account.adminGet(${targetId}).then(r => (r.ok && r.state && r.state.inventory) ? (r.state.inventory[${JSON.stringify(key)}] || 0) : -1)`);
      if (n === want) return true;
      await sleep(250);
    }
    return false;
  };

  await evalJs(`(() => {
    document.querySelector('.amodal-lv').value = '55';
    document.querySelector('.amodal-save').click();
    return true;
  })()`);
  const lvOk = await (async () => {
    const t = Date.now();
    while (Date.now() - t < 8000) {
      const r = await evalJs(`Account.adminGet(${targetId}).then(r => r.ok ? r.account.level : -1)`);
      if (r === 55) return true;
      await sleep(300);
    }
    return false;
  })();
  check('弹窗改等级已落库', lvOk, targetId);

  const firstKey = await evalJs(`(() => {
    const c = document.querySelector('.amodal-all .amodal-cell');
    c.click();
    return c.dataset.key;
  })()`);
  check('点右栏卡片背包 +1', await pollInv(firstKey, 1), firstKey);
  await evalJs(`(() => {
    const c = document.querySelector('.amodal-all .amodal-cell');
    c.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    return true;
  })()`);
  check('Shift 点右栏卡片 +10', await pollInv(firstKey, 11), firstKey);

  const bagHas = await waitFor(`!!document.querySelector('.amodal-bag .amodal-cell[data-key="${firstKey}"]')`, 5000);
  check('左栏出现刚加的卡', bagHas, firstKey);
  await evalJs(`(() => {
    const c = document.querySelector('.amodal-bag .amodal-cell[data-key="${firstKey}"]');
    c.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    return true;
  })()`);
  check('Shift 点左栏清空该卡', await pollInv(firstKey, 0), firstKey);

  // 拖动：右栏 -> 左栏 = +1（弹窗自己的指针实现，不走全局拖拽）
  await evalJs(`(() => {
    const cell = document.querySelector('.amodal-all .amodal-cell');
    const pane = document.querySelector('[data-pane="bag"]');
    const c = cell.getBoundingClientRect(), p = pane.getBoundingClientRect();
    const ev = (t, x, y) => new PointerEvent(t, { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: 'mouse', clientX: x, clientY: y });
    cell.dispatchEvent(ev('pointerdown', c.left + c.width / 2, c.top + c.height / 2));
    window.dispatchEvent(ev('pointermove', c.left + c.width / 2 + 24, c.top + c.height / 2 + 24));
    window.dispatchEvent(ev('pointermove', p.left + p.width / 2, p.top + p.height / 2));
    window.dispatchEvent(ev('pointerup', p.left + p.width / 2, p.top + p.height / 2));
    return true;
  })()`);
  check('从右栏拖到左栏 = +1', await pollInv(firstKey, 1), firstKey);
  check('拖动不会留下幽灵节点', await evalJs("!document.querySelector('.amodal-ghost')"), null);

  // 叠加：连续 open 两层，✕ 只关最上面那层
  const stackOk = await evalJs(`(async () => {
    AdminModal.closeAll();
    await AdminModal.open(${targetId});
    await AdminModal.open(1);
    const n1 = AdminModal.count;
    const z1 = Array.from(document.querySelectorAll('.amodal-wrap')).map(w => +w.style.zIndex);
    AdminModal.closeTop();
    const n2 = AdminModal.count;
    AdminModal.closeTop();
    return { n1, n2, n3: AdminModal.count, dom: document.querySelectorAll('.amodal-wrap').length, z1 };
  })()`);
  check('弹窗可叠加且 ✕ 只关最上层',
    stackOk.n1 === 2 && stackOk.n2 === 1 && stackOk.n3 === 0 && stackOk.dom === 0
    && stackOk.z1[1] > stackOk.z1[0], stackOk);

  // 删除账户（内置管理员受保护，这里删的是普通账户）
  await evalJs(`(async () => {
    await AdminModal.open(${targetId});
    window.confirm = () => true;
    document.querySelector('.amodal-del').click();
    return true;
  })()`);
  const delOk = await (async () => {
    const t = Date.now();
    while (Date.now() - t < 8000) {
      const gone = await evalJs(`Account.adminGet(${targetId}).then(r => r.ok === false)`);
      if (gone) return true;
      await sleep(300);
    }
    return false;
  })();
  check('弹窗删除账户生效', delOk, targetId);
  check('删完弹窗自动关闭', await waitFor("!document.querySelector('.amodal-wrap')", 5000), null);

  console.log(failed ? ('\n失败 ' + failed + ' 项') : '\n全部通过');
}

main().catch((e) => { console.error(e); failed++; }).finally(async () => {
  try { if (ws) ws.close(); } catch (e) { /* ignore */ }
  try { chrome.kill(); } catch (e) { /* ignore */ }
  try { srv.kill('SIGTERM'); } catch (e) { /* ignore */ }
  await sleep(800);
  process.exit(failed ? 1 : 0);
});
