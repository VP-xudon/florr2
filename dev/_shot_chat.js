// 截图：进游戏后打开聊天框，确认 4 个频道默认全部勾选、密语行渲染正常。
// 用法：node dev/_shot_chat.js [out.png]
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const PAGE = 'http://localhost:8090/';
const OUT = process.argv[2] || 'dev/_chat_shot.png';
const PORT = 9337;
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + PORT,
  '--user-data-dir=' + require('os').tmpdir() + '/florr-shot-chat',
  '--disable-gpu', '--no-first-run', '--window-size=1280,760', PAGE], { stdio: 'ignore' });

async function main() {
  await sleep(1000);
  let page = null;
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json();
      page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) break;
    } catch (e) {}
    await sleep(250);
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const waiters = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); } };
  const call = (method, params) => new Promise((res) => { const n = ++id; waiters.set(n, res); ws.send(JSON.stringify({ id: n, method, params: params || {} })); });
  await new Promise((r) => { ws.onopen = r; });
  const evalJs = async (expr) => {
    const r = await call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails.text));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  for (let i = 0; i < 480; i++) {
    const ready = await evalJs("(()=>{const b=document.getElementById('connectBtn');return !!(b && !b.classList.contains('hidden'));})()").catch(() => false);
    if (ready) break;
    await sleep(250);
  }
  await evalJs("document.getElementById('connectBtn').click()");
  for (let i = 0; i < 200; i++) {
    if (await evalJs("!!(window.__game && __game.joined)")) break;
    await sleep(250);
  }
  await sleep(800);
  await evalJs(`(() => {
    Chat.history.length = 0; Chat.float.length = 0;
    Chat.push({ kind: 'chat', channel: 'local', from: window.__game.player.name, text: 'hello everyone' });
    Chat.push({ kind: 'chat', channel: 'local', from: 'Bot', text: 'hi there' });
    Chat.push({ kind: 'whisper', channel: 'whisper', from: 'Bot', text: 'secret from bot' });
    Chat.push({ kind: 'whisper', channel: 'whisper', target: 'Bot', text: 'secret to bot' });
    Chat.push({ kind: 'sys', channel: 'local', text: 'Chat/CommandError/WhisperSelf' });
    Chat.enter();
    return true;
  })()`);
  await sleep(500);
  const shot = await call('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
  console.log('saved', OUT);
  // 局部放大：只看频道勾选框与历史行
  const rect = await evalJs("(()=>{const r=Chat.refs.box.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height};})()");
  const zoom = await call('Page.captureScreenshot', {
    format: 'png',
    clip: { x: rect.x - 4, y: rect.y - 4, width: rect.w + 8, height: rect.h + 8, scale: 4 },
  });
  fs.writeFileSync(OUT.replace(/\.png$/, '_zoom.png'), Buffer.from(zoom.result.data, 'base64'));
  console.log('saved zoom', rect);
  try { ws.close(); } catch (e) {}
  chrome.kill();
  process.exit(0);
}
main().catch((e) => { console.error(e); chrome.kill(); process.exit(1); });
