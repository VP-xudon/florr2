// 拉取 official-florrio.fandom.com 全部页面内容到 dev/_test/wiki/
// 用法：node dev/_fetch_wiki.js [--limit N]
'use strict';
const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, '_test', 'wiki');
const API = 'https://official-florrio.fandom.com/api.php';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(params, tries) {
  const qs = Object.entries(params).map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
  for (let i = 0; i < (tries || 4); i++) {
    try {
      const r = await fetch(API + '?' + qs, {
        headers: { 'user-agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(25000),
      });
      if (r.ok) return await r.json();
    } catch (e) { /* retry */ }
    await sleep(1500);
  }
  return null;
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });

  // 1) 全部标题
  const titles = [];
  let cont = null;
  for (let page = 0; page < 40; page++) {
    const p = {
      action: 'query', format: 'json', list: 'allpages',
      aplimit: '500', apnamespace: '0', apfilterredir: 'nonredirects',
    };
    if (cont) p.apcontinue = cont;
    const j = await api(p);
    if (!j || !j.query) { console.log('allpages 失败，已拿到', titles.length); break; }
    for (const x of j.query.allpages || []) titles.push(x.title);
    if (j.continue && j.continue.apcontinue) cont = j.continue.apcontinue;
    else break;
    await sleep(300);
  }
  console.log('标题数:', titles.length);
  fs.writeFileSync(path.join(OUT, '_titles.json'), JSON.stringify(titles, null, 1), 'utf8');

  // 2) 分批拿内容
  let got = 0, fail = 0;
  for (let i = 0; i < titles.length; i += 20) {
    const chunk = titles.slice(i, i + 20);
    const j = await api({
      action: 'query', format: 'json', prop: 'revisions', rvprop: 'content', rvslots: 'main',
      titles: chunk.join('|'),
    });
    if (!j || !j.query) { fail += chunk.length; continue; }
    for (const pg of Object.values(j.query.pages || {})) {
      const title = pg.title;
      const rev = pg.revisions && pg.revisions[0];
      const content = rev && rev.slots && rev.slots.main ? (rev.slots.main['*'] || rev.slots.main.content || '') : '';
      if (!content) { fail++; continue; }
      const safe = title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 120);
      fs.writeFileSync(path.join(OUT, safe + '.txt'), content, 'utf8');
      got++;
    }
    if ((i / 20) % 5 === 0) console.log('进度', got, '/', titles.length);
    await sleep(250);
  }
  console.log('完成：写入', got, '失败', fail);
})();
