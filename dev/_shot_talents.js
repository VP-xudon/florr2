// 天赋窗口截图（Edge headless + CDP）。用法：node dev/_shot_talents.js [宽] [高]
// 产出：dev/_shots/talents-<宽>x<高>.png
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8210;
const CDP = 9471;
const OUT = path.join(ROOT, 'dev', '_shots');
const DB = path.join(ROOT, 'dev', '_test', 'shot.db');
const W = parseInt(process.argv[2], 10) || 1600;
const H = parseInt(process.argv[3], 10) || 900;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(path.dirname(DB), { recursive: true });
  for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) { /* ignore */ } }

  const srv = spawn(process.execPath, ['server.js', '--port', String(PORT), '--db', DB], { cwd: ROOT, stdio: 'ignore' });
  let up = false;
  for (let i = 0; i < 120; i++) {
    try {
      await fetch('http://127.0.0.1:' + PORT + '/api/auth', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"key":"x"}',
      });
      up = true; break;
    } catch (e) { await sleep(300); }
  }
  if (!up) { console.log('服务没起来'); srv.kill(); process.exit(1); }

  const bins = [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
  ].filter((p) => fs.existsSync(p));
  const chrome = spawn(bins[0], [
    '--headless=new', '--disable-gpu', '--hide-scrollbars',
    '--remote-debugging-port=' + CDP,
    '--window-size=' + W + ',' + H,
    '--user-data-dir=' + path.join(OUT, 'sh' + Date.now()),
    'about:blank',
  ], { stdio: 'ignore' });

  let page = null;
  for (let i = 0; i < 80; i++) {
    try {
      const l = await (await fetch('http://127.0.0.1:' + CDP + '/json/list')).json();
      page = l.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) break;
    } catch (e) { /* 还没起来 */ }
    await sleep(250);
  }
  if (!page) { console.log('CDP 没起来'); srv.kill(); chrome.kill(); process.exit(1); }

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const waiting = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
  };
  const call = (method, params) => new Promise((r) => {
    const n = ++id; waiting.set(n, r);
    ws.send(JSON.stringify({ id: n, method, params: params || {} }));
  });
  await new Promise((r) => { ws.onopen = r; });

  const ev = async (expr) => {
    const r = await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result && r.result.exceptionDetails) {
      return 'EXC: ' + JSON.stringify(r.result.exceptionDetails.exception || r.result.exceptionDetails.text);
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await call('Page.enable');
  await call('Runtime.enable');
  await call('Emulation.setDeviceMetricsOverride', {
    width: W, height: H, deviceScaleFactor: 1, mobile: false,
  });
  await call('Page.navigate', { url: 'http://127.0.0.1:' + PORT + '/' });

  // 收集控制台错误（页面加载失败时全靠它定位）
  const logs = [];
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.consoleAPICalled') {
      const t = (m.params.args || []).map((a) => a.value != null ? a.value : (a.description || '')).join(' ');
      if (t) logs.push('[' + m.params.type + '] ' + t);
    }
    if (m.method === 'Runtime.exceptionThrown') {
      logs.push('[exception] ' + (m.params.exceptionDetails.text || '') + ' '
        + (m.params.exceptionDetails.exception && m.params.exceptionDetails.exception.description || ''));
    }
  });

  // 等游戏与 UI 就绪：__game 存在才算真的进了主循环
  let ready = false;
  for (let i = 0; i < 120; i++) {
    const st = await ev('JSON.stringify({rs:document.readyState,g:!!window.__game,'
      + 't:(typeof TalentsUI!=="undefined"),r:(typeof TalentsUI!=="undefined"&&!!TalentsUI.refs)})');
    if (st && st.indexOf('"g":true') > 0 && st.indexOf('"r":true') > 0) { ready = true; break; }
    if (i === 40) console.log('  等待中:', st);
    await sleep(400);
  }
  console.log('就绪:', ready, '| 状态:', await ev('JSON.stringify({rs:document.readyState,g:!!window.__game,'
    + 't:(typeof TalentsUI!=="undefined")})'));
  if (logs.length) console.log('控制台:\n  ' + logs.slice(0, 8).join('\n  '));
  await sleep(800);

  // 注入一份假状态（不 join 也能看到颜色/花费/连线），然后打开窗口
  const setup = await ev(`(function(){
    if (typeof TalentsUI === 'undefined' || !TalentsUI.refs) return 'no-ui';
    var lv = { health: 3, loadout: 2, antennae: 1, sharpEdges: 2, poison: 1 };
    var spent = 0;
    try {
      for (var k in lv) spent += Talents.costBetween(k, 0, lv[k]);
    } catch(e) {}
    TalentsUI._apply({ levels: lv, tp: 400, spent: spent, available: 400 - spent, level: 60 });
    UI.setWindow('talents', true);
    TalentsUI._center();
    return 'ok';
  })()`);
  console.log('setup:', setup);
  await sleep(1200);

  // ---- hover 一个天赋节点，检查悬浮框是否真的出来 ----
  const box = await ev(`(function(){
    var n = document.querySelector('.tal-node[data-key="health"][data-level="1"]');
    if (!n) return null;
    var r = n.getBoundingClientRect();
    return JSON.stringify({x: r.left + r.width/2, y: r.top + r.height/2});
  })()`);
  let tipInfo = 'no-node';
  if (box && box !== 'null') {
    const b = JSON.parse(box);
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: b.x, y: b.y, button: 'none' });
    await sleep(700);
    tipInfo = await ev(`(function(){
      var n = document.querySelector('.tal-node[data-key="health"][data-level="1"]');
      var r = n ? n.getBoundingClientRect() : null;
      var w = document.getElementById('talents');
      var wr = w ? w.getBoundingClientRect() : null;
      // 先看事件有没有触发
      var before = { on: !!UI._tipOn, has: !!UI._tip };
      // 再直接调一次 _showTip，区分"事件没来"和"逻辑有 bug"
      var t = Talents.byKey('health');
      var err = null;
      try { TalentsUI._showTip(t, 1, n); } catch (e) { err = String(e && e.message || e); }
      return JSON.stringify({
        before: before,
        nodeRect: r ? {x:Math.round(r.left), y:Math.round(r.top), w:Math.round(r.width)} : null,
        winRect: wr ? {x:Math.round(wr.left), y:Math.round(wr.top), w:Math.round(wr.width), h:Math.round(wr.height)} : null,
        after: { on: !!UI._tipOn, has: !!UI._tip, name: UI._tip && UI._tip.name, err: err },
      });
    })()`);
    console.log('悬浮框状态:', tipInfo);
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: b.x, y: b.y + 2, button: 'none' });
    await sleep(400);
    const tip2 = await ev('JSON.stringify({on:!!UI._tipOn, alpha:UI._tipAlpha})');
    console.log('移动 2px 后:', tip2);
  }

  // 转 40° + 往上拉 260（验证"上下拖 = 看更外圈"）
  await ev('TalentsUI._rot = 0; TalentsUI._camDist = TalentsUI._homeCamDist(); TalentsUI._place();');
  await sleep(300);
  const rot = await ev(`(function(){
    var r = document.getElementById('talRoot').getBoundingClientRect();
    var v = document.getElementById('talViewport').getBoundingClientRect();
    return JSON.stringify({
      rootX: Math.round(r.left + r.width/2 - v.left),
      rootY: Math.round(r.top + r.height/2 - v.top),
      vw: Math.round(v.width), vh: Math.round(v.height),
    });
  })()`);
  console.log('根节点位置(应贴下底边中央):', rot);

  // 强制显示一个悬浮框并截图（验证 UI._drawTip 真的画出来了）
  await ev(`(function(){
    var n = document.querySelector('.tal-node[data-key="health"][data-level="1"]');
    var t = Talents.byKey('health');
    if (n && t) TalentsUI._showTip(t, 1, n);
    return 'ok';
  })()`);
  await sleep(600);
  const shot2 = await call('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT, 'talents-tip-' + W + 'x' + H + '.png'), Buffer.from(shot2.result.data, 'base64'));
  console.log('悬浮框截图：dev/_shots/talents-tip-' + W + 'x' + H + '.png');
  const tipState = await ev('JSON.stringify({on:!!UI._tipOn, alpha:UI._tipAlpha, name:UI._tip&&UI._tip.name})');
  console.log('悬浮框状态:', tipState);

  // 持续观察 2.5 秒，每 150ms 记一次 _tipOn，看它什么时候掉
  const trace = await ev(`(function(){
    return new Promise(function(resolve){
      var n = document.querySelector('.tal-node[data-key="health"][data-level="1"]');
      var t = Talents.byKey('health');
      if (n && t) TalentsUI._showTip(t, 1, n);
      var log = [];
      var i = 0;
      var iv = setInterval(function(){
        log.push((i*150) + 'ms on=' + (!!UI._tipOn) + ' alpha=' + (UI._tipAlpha||0).toFixed(2)
          + ' hideAt=' + (UI._tipHideAt ? Math.round(UI._tipHideAt - performance.now()) : '-'));
        i++;
        if (i > 16) { clearInterval(iv); resolve(JSON.stringify(log)); }
      }, 150);
    });
  })()`);
  console.log('悬浮框时间线:', trace);
  // 检查 img 是否真的加载了（naturalWidth=0 表示 SVG 没渲染出来）
  const imgInfo = await ev(`(function(){
    var imgs = [].slice.call(document.querySelectorAll('img.tal-glyph'));
    var out = imgs.slice(0, 4).map(function(im){
      return { src: im.getAttribute('src'), nw: im.naturalWidth, nh: im.naturalHeight,
               w: im.offsetWidth, h: im.offsetHeight, complete: im.complete };
    });
    return JSON.stringify({ count: imgs.length, sample: out });
  })()`);
  console.log('图标加载状态:', imgInfo);
  const shot = await call('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, 'talents-' + W + 'x' + H + '.png');
  fs.writeFileSync(file, Buffer.from(shot.result.data, 'base64'));
  console.log('截图：' + file);

  // 顺带把关键几何打出来，便于无图判断
  const geo = await ev(`(function(){
    var vp = document.getElementById('talViewport');
    var plane = document.getElementById('talPlane');
    var win = document.getElementById('talents');
    if (!vp || !plane || !win) return 'missing';
    var links = document.querySelectorAll('#talLinks [data-d]').length;
    var nodes = document.querySelectorAll('.tal-node').length;
    return JSON.stringify({
      win: { w: win.clientWidth, h: win.clientHeight },
      vp: { w: vp.clientWidth, h: vp.clientHeight },
      plane: { w: plane.offsetWidth, h: plane.offsetHeight },
      links: links, nodes: nodes,
      uiK: getComputedStyle(document.documentElement).getPropertyValue('--ui-k').trim(),
    });
  })()`);
  console.log('几何:', geo);

  // 抽查：最左 3 列的第 1 级分别是哪个天赋（验证"图标与位置对应"）
  const peek = await ev(`(function(){
    var out = [];
    var ns = [].slice.call(document.querySelectorAll('.tal-node')).filter(function(n){ return n.dataset.level === '1'; });
    ns.sort(function(a,b){ return parseFloat(a.style.left) - parseFloat(b.style.left); });
    ns.slice(0, 4).forEach(function(n){
      out.push({ key: n.dataset.key, x: Math.round(parseFloat(n.style.left)), glyph: n.querySelector('.tal-glyph').innerHTML.slice(0, 40) });
    });
    return JSON.stringify(out);
  })()`);
  console.log('最左几列:', peek);

  try { ws.close(); } catch (e) { /* ignore */ }
  try { chrome.kill(); } catch (e) { /* ignore */ }
  try { srv.kill(); } catch (e) { /* ignore */ }
  process.exit(0);
})();
