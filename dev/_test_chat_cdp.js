// 聊天/密语的浏览器端冒烟测试（无头 Chrome + CDP）：
//   1) 四个频道默认全部勾选   2) 勾选真正决定"接收哪些频道"
//   3) 密语两种方向的渲染      4) 收到密语会记下 /reply 目标
// 用法：node dev/_test_chat_cdp.js [http://localhost:8090/]
'use strict';
const { spawn } = require('child_process');
const URL_PAGE = process.argv[2] || 'http://localhost:8090/';
const PORT = 9333;
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';

const chrome = spawn(CHROME, [
  '--headless=new', '--remote-debugging-port=' + PORT,
  '--user-data-dir=' + require('os').tmpdir() + '/florr-chat-test',
  '--disable-gpu', '--no-first-run', '--window-size=1280,760', URL_PAGE,
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  let list = null;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + PORT + '/json/list');
      list = await r.json();
      if (list.some((t) => t.type === 'page' && t.webSocketDebuggerUrl)) break;
    } catch (e) { /* 还没起来 */ }
    await sleep(250);
  }
  const page = (list || []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) throw new Error('没有拿到页面 target');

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

  const evalJs = async (expr) => {
    const r = await call('Runtime.evaluate', {
      expression: expr, returnByValue: true, awaitPromise: true,
    });
    if (r.result && r.result.exceptionDetails) {
      throw new Error(JSON.stringify(r.result.exceptionDetails));
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  // 等 Chat 初始化完成
  for (let i = 0; i < 60; i++) {
    const ok = await evalJs("!!(window.Chat && Chat.refs && Chat.refs.tabs)").catch(() => false);
    if (ok) break;
    await sleep(250);
  }

  const out = await evalJs(`(() => {
    const out = {};
    out.openFlags = CHAT_CHANNELS.map(c => c.id + '=' + c.open).join(',');
    out.tabOn = Array.from(Chat.refs.tabs.children).map(t => t.dataset.ch + '=' + t.classList.contains('on')).join(',');

    Chat.history.length = 0; Chat.float.length = 0;
    Chat.lastWhisperFrom = null;
    Chat.push({ kind: 'whisper', channel: 'whisper', from: 'Beta', text: 'from beta' });
    Chat.push({ kind: 'whisper', channel: 'whisper', target: 'Beta', text: 'to beta' });
    Chat.push({ kind: 'chat', channel: 'local', from: 'Beta', text: 'hello local' });
    out.replyTarget = Chat.lastWhisperFrom;
    out.historyLen = Chat.history.length;

    // 取消勾选 whisper -> 再收到密语应被丢弃
    const wch = CHAT_CHANNELS.find(c => c.id === 'whisper');
    wch.open = false;
    Chat.push({ kind: 'whisper', channel: 'whisper', from: 'Beta', text: 'should drop' });
    out.filterDrops = (Chat.history.length === out.historyLen);
    // 系统消息不受勾选影响
    Chat.push({ kind: 'sys', channel: 'whisper', text: 'Chat/CommandError/WhisperSelf' });
    out.sysPassesFilter = (Chat.history.length === out.historyLen + 1);
    wch.open = true;

    Chat.enter();
    out.lines = Array.from(Chat.refs.log.children).map(el => el.className + ' | ' + el.textContent);
    Chat.exit();
    return out;
  })()`);

  console.log(JSON.stringify(out, null, 2));
  const checks = [
    ['四频道默认全开', out.openFlags === 'local=true,squad=true,guild=true,whisper=true'],
    ['选项卡全部勾选', out.tabOn === 'local=true,squad=true,guild=true,whisper=true'],
    ['收到密语记下 /reply 目标', out.replyTarget === 'Beta'],
    ['未勾选频道被过滤', out.filterDrops === true],
    ['系统消息不受过滤', out.sysPassesFilter === true],
    ['密语行渲染', out.lines.some((l) => l.indexOf('[@Beta -> @') >= 0) && out.lines.some((l) => l.indexOf('-> @Beta]') >= 0)],
  ];
  let bad = 0;
  for (const [n, v] of checks) { console.log((v ? 'PASS ' : 'FAIL ') + n); if (!v) bad++; }
  console.log(bad ? ('失败 ' + bad + ' 项') : '全部通过');
  ws.close();
  chrome.kill();
  process.exit(bad ? 1 : 0);
}

main().catch((e) => { console.error(e); chrome.kill(); process.exit(1); });
