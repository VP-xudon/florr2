// starowo（第一张位图花瓣）验证：
//   ① 数据：type.raster / type.art / type.bodySkin
//   ② 卡面：asset() 指向 .png，artImage() 拿到图
//   ③ 本体：装备后 drawFace 画的是贴图 + 粉色描边（采样像素）
//   ④ HUD：头像同步（画布上出现粉色描边 + 非黄色填充）
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8170;
const CDP = 9451;
const OUT = path.join(ROOT, 'dev', '_shots');
const DB = path.join(ROOT, 'dev', '_test', 'starowo.db');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x ? ' -> ' + x : '')); } };

(async () => {
  fs.mkdirSync(path.dirname(DB), { recursive: true });
  for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) {} }
  const srv = spawn(process.execPath, ['server.js', '--port', String(PORT), '--db', DB], { cwd: ROOT, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try { await fetch('http://127.0.0.1:' + PORT + '/api/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"key":"x"}' }); break; } catch (e) { await sleep(300); }
  }
  const bins = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].filter((p) => fs.existsSync(p));
  const chrome = spawn(bins[0], ['--headless=new', '--disable-gpu', '--hide-scrollbars',
    '--remote-debugging-port=' + CDP, '--window-size=1250,700',
    '--user-data-dir=' + path.join(OUT, 's' + Date.now()), 'about:blank'], { stdio: 'ignore' });

  let page = null;
  for (let i = 0; i < 60; i++) {
    try { const l = await (await fetch('http://127.0.0.1:' + CDP + '/json/list')).json(); page = l.find((t) => t.type === 'page' && t.webSocketDebuggerUrl); if (page) break; } catch (e) {}
    await sleep(250);
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const w = new Map();
  const errs = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && w.has(m.id)) { w.get(m.id)(m); w.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') errs.push(m.params.exceptionDetails.text);
  };
  const call = (m, p) => new Promise((r) => { const n = ++id; w.set(n, r); ws.send(JSON.stringify({ id: n, method: m, params: p || {} })); });
  await new Promise((r) => { ws.onopen = r; });
  const ev = async (x) => {
    const r = await call('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true });
    if (r.result && r.result.exceptionDetails) return 'EXC: ' + JSON.stringify(r.result.exceptionDetails.exception || r.result.exceptionDetails.text);
    return r.result && r.result.result ? r.result.result.value : null;
  };
  const shot = async (n) => { const s = await call('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, n), Buffer.from(s.result.data, 'base64')); };

  await call('Page.enable'); await call('Runtime.enable');
  await call('Page.navigate', { url: 'http://127.0.0.1:' + PORT + '/' });
  await sleep(2000);
  for (let i = 0; i < 140; i++) { if (await ev('window.__uiBooted === true')) break; await sleep(500); }
  await sleep(1500);

  // ---- ① 数据 ----
  console.log('\n[① 数据]');
  const info = await ev(`(() => {
    const t = getPetal(200);
    if (!t) return 'no type';
    return JSON.stringify({
      slug: t.slug, name: t.name, svg: t.svg, art: t.art, raster: !!t.raster,
      bodySkin: !!t.bodySkin, accessory: !!t.accessory, stackable: t.stackable,
      dmg: t.dmg, hp: t.hp, reloadTicks: t.reloadTicks,
      inList: PETAL_TYPES.some(x => x.svg === 200),
    });
  })()`);
  console.log('  type:', info);
  const T = JSON.parse(info);
  ok(T.slug === 'starowo', 'slug = starowo', T.slug);
  ok(T.art === 'assets/petals/starowo.png', 'art 指向 .png', T.art);
  ok(T.raster === true, 'raster = true');
  ok(T.bodySkin === true, 'bodySkin = true');
  ok(T.accessory === true, 'accessory = true');
  ok(T.dmg === 0 && T.hp === 0, '无数值（无效果）', T.dmg + '/' + T.hp);
  ok(T.inList === true, '已进入 PETAL_TYPES');

  // 文案（中英都要有，缺了会回落成键名）
  const i18nInfo = await ev(`(() => {
    const cur = I18N.t('Petals/starowo/Description', '');
    const name = I18N.t('Petals/starowo/Name', '');
    const full = I18N.t('Petals/starowo/FullName', '');
    return JSON.stringify({ cur, name, full, lang: (I18N.lang ? I18N.lang() : '?') });
  })()`);
  console.log('  文案:', i18nInfo);
  const I = JSON.parse(i18nInfo);
  ok(I.name === 'Starowo' && I.full === 'Starowo', '名称键存在（无中文译名）', I.name + '/' + I.full);
  ok(/第三人格|third persona/i.test(I.cur || ''), '描述键存在且是给定文案', I.cur);

  // ---- ② 素材与卡面 ----
  console.log('\n[② 素材 / 卡面]');
  const assetInfo = await ev(`(async () => {
    const u = await CardRenderer.asset ? null : null;
    return 'skip';
  })()`);
  const imgOk = await ev(`(() => {
    const im = SpriteStore.getImage('petal200');
    return im ? (im.naturalWidth + 'x' + im.naturalHeight) : 'none';
  })()`);
  ok(imgOk === '128x128', 'ASSET_LIST 加载了 128×128 的位图', imgOk);
  const artOk = await ev(`(() => {
    const im = CardRenderer.artImage(200);
    return im ? (im.naturalWidth + 'x' + im.naturalHeight) : 'null';
  })()`);
  ok(artOk === '128x128', 'artImage(200) 返回位图', artOk);
  const cvOk = await ev(`(() => {
    const c = CardRenderer.artCanvas(200, 64);
    if (!c) return 'null';
    const d = c.getContext('2d').getImageData(32, 32, 1, 1).data;
    return c.width + 'x' + c.height + ' px=' + d[0] + ',' + d[1] + ',' + d[2] + ',' + d[3];
  })()`);
  ok(/^64x64 px=\d+,\d+,\d+,255$/.test(cvOk || ''), 'artCanvas(200,64) 画出不透明内容', cvOk);

  // 卡面截图
  await ev(`(() => {
    const wrap = document.createElement('div');
    wrap.id = 'testCards';
    wrap.style.cssText = 'position:fixed;left:40px;top:120px;z-index:9999;display:flex;gap:10px;background:#222;padding:10px';
    document.body.appendChild(wrap);
    for (const r of ['common','rare','epic']) {
      const cv = CardRenderer.createCard({ svg: 200, rarity: r, size: 110 });
      wrap.appendChild(cv);
    }
    return 'ok';
  })()`);
  await sleep(1200);
  await shot('starowo_cards.png');

  // ---- ③ 本体贴图 ----
  console.log('\n[③ 本体]');
  // 走真实路径：把星沃放进 0 号槽并 recompute
  const bodyInfo = await ev(`(() => {
    const p = window.__game && window.__game.player;
    if (!p) return 'no player';
    const t = getPetal(200);
    p.slots[0] = { type: t, rarity: 'common' };
    p.recompute();
    const img = p._bodySkinImage();
    return JSON.stringify({ acc: p.accessories.length, hasImg: !!img,
      w: img ? img.naturalWidth : 0 });
  })()`);
  console.log('  body:', bodyInfo);
  const B = JSON.parse(bodyInfo);
  ok(B.acc >= 1, '饰品进入 accessories', String(B.acc));
  ok(B.hasImg === true, '_bodySkinImage 拿到贴图');

  // 离屏画一次 drawFace，采样中心与描边
  const px = await ev(`(() => {
    const p = window.__game.player;
    const cv = document.createElement('canvas');
    cv.width = cv.height = 200;
    const ctx = cv.getContext('2d');
    const R = 90;
    p.drawFace(ctx, 100, 100, R);
    const at = (x, y) => { const d = ctx.getImageData(x, y, 1, 1).data; return [d[0], d[1], d[2], d[3]]; };
    // 描边在半径 R 处，取正上方 (100, 100-R) 附近 2px
    return JSON.stringify({
      center: at(100, 100),
      ringTop: at(100, 100 - R + 1),
      ringLeft: at(100 - R + 1, 100),
      corner: at(6, 6),          // 圆外应保持透明
    });
  })()`);
  console.log('  像素:', px);
  const P = JSON.parse(px);
  // 中心必须不是原来的黄色脸 #fae26a
  const isYellow = Math.abs(P.center[0] - 0xfa) < 6 && Math.abs(P.center[1] - 0xe2) < 6 && Math.abs(P.center[2] - 0x6a) < 6;
  ok(!isYellow, '中心不再是黄色笑脸（换成贴图）', P.center.join(','));
  ok(P.center[3] === 255, '中心不透明', String(P.center[3]));
  // 描边粉色 #ff7ab8
  const nearPink = (c) => c[0] > 200 && c[1] > 60 && c[1] < 180 && c[2] > 120 && c[2] < 230;
  ok(nearPink(P.ringTop) || nearPink(P.ringLeft), '描边是粉色', P.ringTop.join(',') + ' / ' + P.ringLeft.join(','));
  ok(P.corner[3] === 0, '圆外透明（被圆裁掉）', P.corner.join(','));

  // ---- ④ HUD ----
  console.log('\n[④ 左上角头像]');
  await sleep(600);
  const hud = await ev(`(() => {
    const cv = document.getElementById('phFace');
    if (!cv) return 'no canvas';
    const ctx = cv.getContext('2d');
    const dpr = (typeof UI !== 'undefined' && UI._phDpr) || 1;
    const W = cv.width / dpr, H = cv.height / dpr;
    const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
    let pink = 0, opaque = 0, yellow = 0;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], g = d[i+1], b = d[i+2], a = d[i+3];
      if (a < 20) continue;
      opaque++;
      if (r > 200 && g > 60 && g < 180 && b > 120 && b < 230) pink++;
      if (Math.abs(r-0xfa) < 8 && Math.abs(g-0xe2) < 8 && Math.abs(b-0x6a) < 8) yellow++;
    }
    return JSON.stringify({ w: Math.round(W), h: Math.round(H), opaque, pink, yellow,
      sig: (UI._phFaceSig || '').slice(0, 60) });
  })()`);
  console.log('  HUD:', hud);
  const H = JSON.parse(hud);
  ok(H.pink > 0, '头像出现粉色描边（饰品已同步）', 'pink=' + H.pink);
  ok(H.yellow < H.opaque * 0.2, '头像不再是纯黄脸', 'yellow=' + H.yellow + '/' + H.opaque);
  ok(/starowo/.test(H.sig || ''), '头像签名包含饰品（换装会重画）', H.sig);

  await shot('starowo_hud.png');

  // 卸下后恢复
  await ev(`(() => {
    const p = window.__game.player;
    p.slots[0] = null; p.recompute();
    return 'ok';
  })()`);
  await sleep(700);
  const back = await ev(`(() => {
    const cv = document.getElementById('phFace');
    const ctx = cv.getContext('2d');
    const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
    let yellow = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i+3] < 20) continue;
      if (Math.abs(d[i]-0xfa) < 8 && Math.abs(d[i+1]-0xe2) < 8 && Math.abs(d[i+2]-0x6a) < 8) yellow++;
    }
    return yellow;
  })()`);
  ok(back > 0, '卸下后头像恢复黄色笑脸', String(back));

  // ---- ⑤ 卡牌介绍（悬浮框）----
  console.log('\n[⑤ 卡牌介绍]');
  const tip = await ev(`(() => {
    const t = getPetal(200);
    UI._showTip(t, 'common', document.body);
    return JSON.stringify({ name: UI._tip && UI._tip.name, desc: UI._tip && UI._tip.desc });
  })()`);
  console.log('  tip:', tip);
  const TP = JSON.parse(tip);
  ok(TP.name === 'Starowo', '悬浮框标题 = Starowo', TP.name);
  ok(/第三人格|third persona/i.test(TP.desc || ''), '悬浮框显示介绍文案', TP.desc);
  await sleep(700);
  await shot('starowo_tip.png');

  console.log('\nJS 异常:', errs.length ? errs.slice(0, 3) : '无');

  ws.close(); chrome.kill(); srv.kill();
  await sleep(600);
  for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) {} }
  console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
