// 从 fandom 下载天赋图标 PNG -> tools/vectorize.py 转 SVG -> assets/custom/ui/talents/
// 用法：node dev/_fetch_talent_icons.js
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP = path.join(__dirname, '_test', 'icons');
const OUT = path.join(ROOT, 'assets', 'ui', 'talents');
const PICK = path.join(__dirname, '_test', 'icon-pick.txt');
const API = 'https://official-florrio.fandom.com/api.php';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function apiGet(url, tries) {
  for (let i = 0; i < (tries || 2); i++) {
    try {
      const r = await fetch(url, {
        headers: { 'user-agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(12000),
      });
      if (r.ok) return await r.json();
    } catch (e) { /* 重试 */ }
    await sleep(1200);
  }
  return null;
}

(async () => {
  fs.mkdirSync(TMP, { recursive: true });
  fs.mkdirSync(OUT, { recursive: true });

  const picks = fs.readFileSync(PICK, 'utf8').split('\n').filter(Boolean)
    .map((l) => l.split('\t'));
  // 天赋名 -> 项目 key
  const KEYMAP = {
    'Petal Health': 'petalHealth', 'Loadout': 'loadout', 'Antennae Talent': 'antennae',
    'Reach': 'reach', 'Duplicator': 'duplicator', 'Magnetism': 'magnetism',
    'Reload': 'reload', 'Petal Rotation': 'petalRotation', 'Health': 'health',
    'Second Chance': 'secondChance', 'Medic': 'medic', 'Summoner': 'summoner',
    'Sharp Edges': 'sharpEdges', 'Body Toxicity': 'bodyToxicity', 'Luck': 'luck',
    'Poison': 'poison', 'Concentrated Poison': 'concentratedPoison',
    'Salvaging': 'salvaging', 'Crafting': 'crafting',
    'Talented Crafting': 'talentedCrafting', 'Rigid Body': 'rigidBody',
    'Quick Hands': 'quickHands',
  };

  // 批量查 URL（一次 10 个 titles，避免 URL 过长）
  const urls = {};
  for (let i = 0; i < picks.length; i += 8) {
    const chunk = picks.slice(i, i + 8);
    const titles = chunk.map(([, f]) => 'File:' + f).join('|');
    const j = await apiGet(API + '?action=query&format=json&prop=imageinfo&iiprop=url&titles='
      + encodeURIComponent(titles));
    if (!j) { console.log('查询失败:', chunk.map(([k]) => k).join(',')); continue; }
    for (const p of Object.values(j.query.pages)) {
      if (p.imageinfo && p.imageinfo[0]) urls[p.title.replace(/^File:/, '')] = p.imageinfo[0].url;
    }
  }
  console.log('拿到 URL', Object.keys(urls).length, '/', picks.length);

  let ok = 0, fail = 0;
  for (const [name, file] of picks) {
    const key = KEYMAP[name];
    if (!key) { console.log('  跳过（无 key 映射）:', name); continue; }
    // 已经有 SVG 的直接跳过（分批跑，中断了可以续）
    if (fs.existsSync(path.join(OUT, key + '.svg')) && fs.statSync(path.join(OUT, key + '.svg')).size > 500) {
      console.log('  已有', key); ok++; continue;
    }
    // CDN 对 latest 强制内容协商成 WebP（连 Accept: image/png 也不听），
    // 但加 &format=original 就返回【上传时的原始 PNG】。这条是试出来的。
    const url = urls[file] ? urls[file] + (urls[file].indexOf('?') >= 0 ? '&' : '?') + 'format=original' : '';
    if (!url) { console.log('  无 URL:', name); fail++; continue; }
    const png = path.join(TMP, key + '.png');
    if (!fs.existsSync(png) || fs.statSync(png).size < 200) {
      let got = false;
      for (let t = 0; t < 2 && !got; t++) {
        try {
          // 【必须显式要 PNG】：fandom 的 CDN（static.wikia.nocookie.net）会按 Accept
          // 做内容协商，默认返回 WebP —— 存成 .png 其实是个 RIFF/WEBP 文件，
          // vectorize.py 直接报"不是 PNG 文件"。
          const r = await fetch(url, {
            headers: { 'user-agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(30000),
          });
          if (r.ok) {
            const buf = Buffer.from(await r.arrayBuffer());
            const isPng = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50;
            if (isPng) { fs.writeFileSync(png, buf); got = true; }
          }
        } catch (e) { /* 重试 */ }
        if (!got) await sleep(1000);
      }
      if (!got) { console.log('  下载失败:', name); fail++; continue; }
    }
    const svg = path.join(OUT, key + '.svg');
    try {
      // --mode auto：按"边框/主体/白图标/深色块"分层，最适合游戏图标
      execFileSync('python', [path.join(ROOT, 'tools', 'vectorize.py'), png,
        '-o', svg, '--mode', 'auto', '--eps', '0.6', '--upscale', '1'], { cwd: ROOT, stdio: 'ignore' });
      const sz = fs.statSync(svg).size;
      console.log('  ok', key.padEnd(20), (sz / 1024).toFixed(1) + 'KB');
      ok++;
    } catch (e) {
      console.log('  转换失败:', key, String(e.message).slice(0, 80));
      fail++;
    }
  }
  console.log('完成：成功', ok, '失败', fail, '->', OUT);
})();
