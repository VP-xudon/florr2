// 密语链路测试：两个 WS 客户端，验证服务端只投递给目标 + 回显发送者，以及三种错误分支。
// 用法：node dev/_wstest_whisper.js [ws://localhost:8090/ws]
'use strict';
const URL = process.argv[2] || 'ws://localhost:8090/ws';

function mk(name, ready) {
  const ws = new WebSocket(URL);
  const got = [];
  ws.onopen = () => ws.send(JSON.stringify({ t: 'join', name, maxHp: 1000, hp: 1000 }));
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.t === 'joined') { ready(ws, m); return; }
    if (m.t === 'evt') for (const ev of (m.evs || [m.ev])) if (ev) got.push(ev);
    else if (m.t === 'evt' && m.ev) got.push(m.ev);
  };
  return { ws, got };
}

const A = mk('Alpha', () => {});
const B = mk('Beta', () => {});
setTimeout(() => {
  // 1) Alpha -> Beta
  A.ws.send(JSON.stringify({ t: 'chat', channel: 'whisper', text: 'hi beta', target: 'Beta' }));
  // 2) Alpha -> 不存在的人
  A.ws.send(JSON.stringify({ t: 'chat', channel: 'whisper', text: 'x', target: 'Nobody' }));
  // 3) Alpha -> 自己
  A.ws.send(JSON.stringify({ t: 'chat', channel: 'whisper', text: 'x', target: 'Alpha' }));
  // 4) 普通 local 聊天仍应广播给所有人
  A.ws.send(JSON.stringify({ t: 'chat', channel: 'local', text: 'hello all' }));
}, 1500);

setTimeout(() => {
  const pick = (arr, k) => arr.filter((e) => e.kind === k);
  console.log('--- Alpha 收到 ---');
  for (const e of A.got) console.log(JSON.stringify(e));
  console.log('--- Beta 收到 ---');
  for (const e of B.got) console.log(JSON.stringify(e));
  const aEcho = pick(A.got, 'whisper').find((e) => e.target === 'Beta');
  const bIn = pick(B.got, 'whisper').find((e) => e.from === 'Alpha');
  const errs = pick(A.got, 'sys').map((e) => e.text);
  const ok = [
    ['回显发送者', !!aEcho],
    ['目标收到', !!bIn],
    ['别人不收密语', pick(B.got, 'whisper').length === 1],
    ['目标不存在报错', errs.includes('Chat/CommandError/WhisperTargetNotFound')],
    ['密语自己报错', errs.includes('Chat/CommandError/WhisperSelf')],
    ['local 仍广播', pick(B.got, 'chat').some((e) => e.text === 'hello all')],
  ];
  let bad = 0;
  for (const [n, v] of ok) { console.log((v ? 'PASS ' : 'FAIL ') + n); if (!v) bad++; }
  console.log(bad ? ('失败 ' + bad + ' 项') : '全部通过');
  try { A.ws.close(); B.ws.close(); } catch (e) {}
  process.exit(bad ? 1 : 0);
}, 3500);
