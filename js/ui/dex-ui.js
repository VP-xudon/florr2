// dex-ui.js — 图鉴窗口（LocalServer 的 mixin）
//
// 生物图鉴列表、条目卡面绘制与瓢虫斑点细节。
// 挂到 LocalServer.prototype 上，方法体里的 this 仍然是服务器实例（逐行等价搬迁）。

const DexUI = {
// ---------------- 图鉴：生物图鉴 ----------------
// 一行 = 一种生物，9 格 = 9 个稀有度（从左到右递增）。
// 只显示"打过"的生物（game.dex 有记录），行序 = 生物名（当前译文）字典序。
// 每格：灰色半透明槽；打过的那一格 = 该稀有度的空白卡面 + 生物贴图。
// 窗口高度随行数增长，上限约背包窗口的一半（见 css 里 #dex 的 max-height）。
renderDex(game) {
  const g = game || window.__game;
  const body = this.refs.dexBody;
  if (!body) return;
  body.innerHTML = '';
  const dex = (g && g.dex) ? g.dex : {};
  // 【只显示打过的生物那一行】：整行按物种隐藏（不是只藏单格）——
  // 该生物至少击败过 1 个稀有度才出现这一行；行内没打过的稀有度仍是灰色空格。
  // 池子只取真正会生成的物种（SPAWNABLE_MOBSLUGS），分母不会把花瓣/二创条目算进去。
  const pool = (typeof SPAWNABLE_MOB_SLUGS !== 'undefined')
    ? MOB_TYPES.filter((m) => m && SPAWNABLE_MOB_SLUGS.has(m.slug))
    : MOB_TYPES.slice();
  const rowMobs = pool.filter((m) => dex[m.id] && dex[m.id].size > 0);
  // 字典序：按当前语言显示名排序（同分按 id 稳定）
  rowMobs.sort((a, b) => String(a.name).localeCompare(String(b.name)) || (a.id - b.id));

  // 【虚拟化】每格两张 canvas（卡面 + 生物贴图）：打过的物种一多，全建就是几百张 canvas
  // 一次性塞进 DOM + 同步 drawImage，开图鉴直接卡死。现在只给滚动视口附近的可见行按需建，
  // 其余行留占位格子（_dexVirtualSync）。
  this._dexRows = [];
  this._dexScrollHost = body.closest ? body.closest('.win-body') : null;
  this._dexBindScroll();
  for (const m of rowMobs) {
    const row = document.createElement('div');
    row.className = 'dex-row';
    const cells = [];
    for (const rar of RARITY_ORDER) {
      const cell = document.createElement('div');
      cell.className = 'dex-cell';
      const on = !!(g && g.isDefeated && g.isDefeated(m.id, rar));
      if (on) {
        cell.classList.add('on');
        this._bindMobTip(cell, m, rar);      // 只有打过的格子才有悬浮框
      }
      row.appendChild(cell);
      cells.push({ cell, on, mob: m, rar, cv: null, art: null });
    }
    body.appendChild(row);
    this._dexRows.push({ row, cells });
  }
  if (this.refs.dexCount) {
    // 分子 = 已击败的物种数（= 当前显示的行数），分母 = 可打到的物种总数
    this.refs.dexCount.textContent = I18N.tf('UI/MobGallery/Count',
      { 0: fmtNum(rowMobs.length), 1: fmtNum(pool.length) });
  }
  this._dexBuilt = true;
  this._dexVirtualSync();
},

_dexBindScroll() {
  const host = this._dexScrollHost;
  if (!host || host._dexScrollBound) return;
  host._dexScrollBound = true;
  host.addEventListener('scroll', () => {
    if (this._dexScrollRaf) return;
    this._dexScrollRaf = requestAnimationFrame(() => {
      this._dexScrollRaf = 0;
      this._dexVirtualSync();
    });
  }, { passive: true });
},

_dexEnsureCell(rec) {
  if (!rec.on || rec.cv) return;
  const cv = CardRenderer.createCard({
    rarity: rec.rar, svg: null, pad: 0.0756, radius: 0.0588
  });
  const art = document.createElement('canvas');
  art.className = 'dex-mob';
  rec.cv = cv; rec.art = art;
  rec.cell.appendChild(cv);
  rec.cell.appendChild(art);
  this._paintMobArt(art, rec.mob, rec.rar);
},

_dexDropCell(rec) {
  if (rec.cv) { if (rec.cv._countEl) rec.cv._countEl.remove(); rec.cv.remove(); rec.cv = null; }
  if (rec.art) { rec.art.remove(); rec.art = null; }
},

// 只保留视口上下各一段内的行；先统一读矩形再统一建/拆（避免读写交错反复强制重排）
_dexVirtualSync() {
  if (!this._dexRows || !this._dexRows.length) return;
  const host = this._dexScrollHost || (this.refs.dex && this.refs.dex.querySelector ? this.refs.dex.querySelector('.win-body') : null);
  if (!host) return;
  const hr = host.getBoundingClientRect();
  if (!(hr.height > 0)) return;
  const margin = 48;
  const top = hr.top - margin, bottom = hr.bottom + margin;
  const plan = [];
  for (const rec of this._dexRows) {
    const r = rec.row.getBoundingClientRect();
    plan.push([rec, r.bottom >= top && r.top <= bottom]);
  }
  for (let i = 0; i < plan.length; i++) {
    const rec = plan[i][0];
    if (plan[i][1]) {
      for (const c of rec.cells) this._dexEnsureCell(c);
    } else {
      for (const c of rec.cells) this._dexDropCell(c);
    }
  }
},

// 图鉴格子里的生物贴图。
// 缩放口径（参照 83.svg 这类"图案自带圆角外框"的官方素材）：官方生物的图案本体在
// SVG 里本来就留了外圈空白，卡面上应保留同样的留白 —— 所以图案只占格子的 ART_FILL，
// 四角圆角与描边都在留白之内，绝不溢出；描边圈再按 RING_RECT 的外扩比例叠上去。
//   本体 0.78 × 圈外扩 1.1172 ≈ 0.87 → 连描边一起也落在格子里。
_paintMobArt(cv, mob, rarity, tries) {
  const S = 96;
  if (cv.width !== S) { cv.width = S; cv.height = S; }
  // SAME sprite key as the scene: prefer artSvg (ants use mob7_body), else svg.
  const key = 'mob' + (mob.artSvg || mob.svg);
  // 用裁剪到图案包围盒的版本：条纹/斑点/轮廓都按实际图案等比铺开（不做非等比拉伸）
  let body = (typeof SpriteStore !== 'undefined' && SpriteStore.artCanvas)
    ? SpriteStore.artCanvas(key, S) : null;
  if (!body && mob.artSvg && mob.svg != null) body = SpriteStore.artCanvas('mob' + mob.svg, S);
  if (!body) {
    // 素材还没解码好：稍后重试（最多 25 次 ≈ 3s，避免无谓的空转）
    const n = (tries || 0) + 1;
    if (n <= 25) setTimeout(() => { if (cv.isConnected) this._paintMobArt(cv, mob, rarity, n); }, 120);
    return;
  }
  const c = cv.getContext('2d');
  c.clearRect(0, 0, S, S);
  c.imageSmoothingQuality = 'high';
  const bd = S * 0.78;                 // 图案本体直径（其余留白）
  const bx0 = (S - bd) / 2, by0 = (S - bd) / 2;
  c.drawImage(body, bx0, by0, bd, bd);
  // 瓢虫：斑点 + 描边圈（与场景内 Mob.draw 完全同一顺序：本体 -> 斑点 -> 圈）
  if (mob.svg === 3) {
    this._paintLadybugDots(c, rarity, S, bd);
    const ring = (typeof LADYBUG_RING_KEY !== 'undefined' && SpriteStore.artCanvas)
      ? SpriteStore.artCanvas(LADYBUG_RING_KEY, S) : null;
    if (ring) {
      const k = (typeof LADYBUG_RING_RECT !== 'undefined' && LADYBUG_RING_RECT)
        ? Math.max(LADYBUG_RING_RECT[2], LADYBUG_RING_RECT[3]) : 1.1172;
      const rd = bd * k;
      c.drawImage(ring, (S - rd) / 2, (S - rd) / 2, rd, rd);
    }
  }
},

// 瓢虫斑点（图鉴用）：与场景内 Mob._makeDots 同一套分布 —— 数量随稀有度 2..9、
// 均匀圆盘撒点、半径 0.11×直径浮动，裁剪在鞘翅内圈（0.48×直径）里。
// 用固定种子，保证同一格每次绘制完全一致。
_paintLadybugDots(c, rarity, S, bd) {
  const idx = Math.max(0, RARITY_ORDER.indexOf(rarity));
  const n = 2 + idx;
  let s = 3 * 131 + idx * 17 || 1;
  const rng = () => { s = (s * 1664525 + 1013904223) | 0; return ((s >>> 8) & 0xffffff) / 0x1000000; };
  c.save();
  c.beginPath();
  c.arc(S / 2, S / 2, bd * 0.48, 0, Math.PI * 2);
  c.clip();
  c.fillStyle = '#111';
  for (let i = 0; i < n; i++) {
    const a = rng() * Math.PI * 2;
    const d = Math.sqrt(rng()) * 0.38;
    const r = 0.11 * (0.65 + 0.7 * rng());
    c.beginPath();
    c.arc(S / 2 + Math.cos(a) * d * bd, S / 2 + Math.sin(a) * d * bd, r * bd, 0, Math.PI * 2);
    c.fill();
  }
  c.restore();
}};

Object.assign(UI, DexUI);
