// 密语端到端测试：真实进入游戏（点 Ready）后，用 /w 指令给一个 WS 机器人发密语，
// 验证 ① 机器人真的收到 ② 自己这边收到服务端回显并渲染成 [@我 -> @Bot]。
// 用法：node dev/_test_whisper_e2e.js [ws://localhost:8090/ws] [http://localhost:8090/]
'use strict';
const { spawn } = require('child_process');
const WS_URL = process.argv[2] || 'ws://localhost:8090/ws';
const PAGE = process.argv[3] || 'http://localhost:8090/';
const PORT = 9334;
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 机器人 ----
const botGot = [];
let botJoined = false;
const bot = new WebSocket(WS_URL);
bot.onopen = () => bot.send(JSON.stringify({ t: 'join', name: 'Bot', maxHp: 1000, hp: 1000 }));
bot.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.t === 'joined') botJoined = true;
  if (m.t === 'evt') for (const ev of (m.evs || [m.ev])) if (ev) botGot.push(ev);
};
const botMove = setInterval(() => {
  if (bot.readyState === 1) {
    bot.send(JSON.stringify({ t: 'input', input: { dx: 0, dy: 0, mode: 'normal', viewR: 900 } }));
  }
}, 100);

const chrome = spawn(CHROME, [
  '--headless=new', '--remote-debugging-port=' + PORT,
  '--user-data-dir=' + require('os').tmpdir() + '/florr-whisper-e2e',
  '--disable-gpu', '--no-first-run', '--window-size=1280,760', PAGE,
], { stdio: 'ignore' });

async function main() {
  await sleep(800);
  if (!botJoined) throw new Error('机器人没能 join');

  let page = null;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + PORT + '/json/list');
      const list = await r.json();
      page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) break;
    } catch (e) { /* 还没起来 */ }
    await sleep(250);
  }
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
    const r = await call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  // 等 Ready 按钮出现并点掉（无头 Chrome 冷启动 + 预热要 30s+，给足 120s）
  for (let i = 0; i < 480; i++) {
    const ready = await evalJs("(()=>{const b=document.getElementById('connectBtn');return !!(b && !b.classList.contains('hidden'));})()").catch(() => false);
    if (ready) break;
    await sleep(250);
  }
  await evalJs("document.getElementById('connectBtn').click()");
  // 等真正进游戏（joined = 服务端已生成玩家实体，而不是 Loading 期就存在的本地副本）
  let name = null;
  for (let i = 0; i < 200; i++) {
    name = await evalJs("(window.__game && __game.joined && __game.player && __game.player.name) || null").catch(() => null);
    if (name) break;
    await sleep(250);
  }
  if (!name) throw new Error('没能进入游戏');
  await sleep(600);

  // 走真实 UI 路径：输入框里打 /w Bot <msg> 然后回车
  await evalJs(`(() => {
    Chat.enter();
    Chat.refs.input.value = '/w Bot ping from ui';
    Chat.refs.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    return true;
  })()`);
  await sleep(1200);

  // 反向：机器人密语给玩家，然后 /r 回一条
  bot.send(JSON.stringify({ t: 'chat', channel: 'whisper', text: 'hi from bot', target: name }));
  await sleep(1000);
  const replyTo = await evalJs("Chat.lastWhisperFrom");
  await evalJs(`(() => {
    Chat.enter();
    Chat.refs.input.value = '/r pong';
    Chat.refs.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    return true;
  })()`);
  await sleep(1200);

  const lines = await evalJs("Chat.history.map(m => (m.whisper ? 'W:' : (m.sys ? 'S:' : 'C:')) + (m.from || '') + '>' + (m.target || '') + '|' + (m.label || m.text))");
  const botWhispers = botGot.filter((e) => e.kind === 'whisper');

  console.log('玩家名:', name);
  console.log('聊天历史:');
  for (const l of (lines || [])) console.log('  ' + l);
  console.log('机器人收到:', JSON.stringify(botWhispers));

  const mine = (lines || []).find((l) => l.startsWith('W:>Bot|ping from ui'));
  const inLine = (lines || []).find((l) => l.startsWith('W:Bot>|hi from bot'));
  const checks = [
    ['机器人收到密语', !!botWhispers.find((w) => w.from === name && w.text === 'ping from ui')],
    ['自己看到回显 [@我 -> @Bot]', !!mine],
    ['没有本地重复插入', (lines || []).filter((l) => l.indexOf('ping from ui') >= 0).length === 1],
    ['收到密语记下 /reply 目标', replyTo === 'Bot'],
    ['收到密语渲染为 [@Bot -> @我]', !!inLine],
    ['/r 回复送达机器人', !!botWhispers.find((w) => w.from === name && w.text === 'pong')],
  ];
  let bad = 0;
  for (const [n, v] of checks) { console.log((v ? 'PASS ' : 'FAIL ') + n); if (!v) bad++; }
  console.log(bad ? ('失败 ' + bad + ' 项') : '全部通过');
  clearInterval(botMove);
  try { bot.close(); ws.close(); } catch (e) {}
  chrome.kill();
  process.exit(bad ? 1 : 0);
}

main().catch((e) => { console.error(e); clearInterval(botMove); chrome.kill(); process.exit(1); });
