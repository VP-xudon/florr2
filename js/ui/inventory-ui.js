// inventory-ui.js — 背包窗口（LocalServer 的 mixin）
//
// 快捷栏与背包格子的构建/刷新/交换动画、图鉴计数镜像、背包请求入口。
// 挂到 LocalServer.prototype 上，方法体里的 this 仍然是服务器实例（逐行等价搬迁）。

const InventoryUI = {
// ---------------- 底部常驻快捷栏：上行主槽（装备）+ 下行副槽（临时存储） ----------------
// 行尺寸用 CSS zoom 整体缩放（0.9 / 0.75），描边、圆角、字体等所有子元素同步缩放。
// 卡槽格子完全静态，不参与任何动画/变换，只作为对齐辅助。
//
// 采用增量更新而不是 innerHTML 清空重建：
//   .qslot 元素复用，只有卡牌内容变化时才替换内部的 .card，
//   这样连续切换多个栏位时，各栏位的入换动画互不打断。
renderInvBar(p) {
  this._rowsVer++;                       // 行结构可能变化：失效卡槽矩形缓存
  const n = (typeof slotCount === 'function') ? slotCount() : p.slots.length;
  this._renderRow(this.refs.slotRow, p.slots.slice(0, n), 'slot', false);
  this._renderRow(this.refs.subRow, p.subSlots.slice(0, n), 'subslot', true);
},

// 卡槽"水缸"阴影已改由 _reloadTick 在卡牌 canvas 内板内驱动（cards.js drawHpShadow）。
// 增量渲染一行：格子数量不够就补、多出来就删；内容没变的格子原样保留（动画不被打断）。
_renderRow(rowEl, cards, drop, isSub) {
  while (rowEl.children.length < cards.length) {
    rowEl.appendChild(this._makeCell(drop, rowEl.children.length, isSub));
  }
  while (rowEl.children.length > cards.length) rowEl.lastElementChild.remove();
  for (let i = 0; i < cards.length; i++) {
    this._updateCell(rowEl.children[i], cards[i], drop, i, isSub);
  }
},

_makeCell(drop, i, isSub) {
  const box = document.createElement('div');
  box.className = 'qslot';
  box.dataset.drop = drop; box.dataset.idx = i;
  const inner = document.createElement('div');
  inner.className = 'qinner';
  if (isSub) {
    // 副槽格子正下方的数字快捷键提示（放在 .qinner 内，随副槽缩放同步缩放）
    const num = document.createElement('div');
    num.className = 'qnum';
    num.textContent = '[' + ((i + 1) % 10) + ']';   // 第 10 个显示 [0] 而非 [10]
    inner.appendChild(num);
  }
  if (drop === 'slot') {
    // 花瓣血量"水缸"阴影改画在卡牌 canvas 内板上（与 reload 阴影同层同色，见
    // cards.js drawHpShadow / ui.js _reloadTick），不再用 DOM 层。
  }
  box.appendChild(inner);
  box._cardKey = '\u0000none';           // 强制首次一定建卡面
  return box;
},

// 只在该格卡牌确实变化时才换 .card；否则整个格子（含进行中的动画）原封不动
_updateCell(box, card, drop, i, isSub) {
  const inner = box.firstElementChild;
  if (!inner) return;
  const num = inner.querySelector('.qnum');
  if (num) num.textContent = '[' + ((i + 1) % 10) + ']';
  // Coral 碎裂态：装备槽里处于分裂阶段时，卡面显示碎裂素材（不论变成几块）
  const pl = (typeof window !== 'undefined' && window.__game) ? window.__game.player : null;
  const coralBroken = !!(drop === 'slot' && card && card.type && card.type.coralSplit
    && pl && pl._coralStage && (pl._coralStage[i] || 0) > 0);
  // Duplicator：主槽卡面按【实际子体数】画（副槽/背包不参与）；数量进 key，买完天赋立刻重建卡面
  const bodies = (drop === 'slot' && card && card.type && pl && typeof CardRenderer.petalCountOf === 'function')
    ? CardRenderer.petalCountOf(pl, card, i) : 0;
  const key = card ? (card.type.key + '|' + card.rarity + (coralBroken ? '|B' : '')
    + (bodies > 1 ? '|D' + bodies : '')) : '';
  if (box._cardKey === key) {
    // key 没变 -> 保留现有 DOM（关键：进行中的动画不被打断）。
    // 但必须把可见性复位：拖拽/点击时 _beginPointer 会把源卡临时设成 visibility:hidden，
    // 若在这里直接返回，那张卡就再也显示不出来了 —— 表现为
    //   ① 把卡拖出再放回原槽，该槽变空槽；
    //   ② 主/副槽互换「同属性」花瓣时吞掉一张（两边 key 相同，双双被跳过）。
    // 例外：_dropHidden 表示"卡正在飞入该槽、还没落到位"，此刻不能提前显示。
    const keep = inner.querySelector('.card');
    if (keep && !keep._dropHidden) keep.style.visibility = '';
    return;
  }
  box._cardKey = key;
  const old = inner.querySelector('.card');
  // 旧卡面连同其事件监听、以及它的数量角标兄弟节点一起移除（否则会残留一排孤立的 xN）
  if (old) { if (old._countEl) old._countEl.remove(); old.remove(); }
  if (!card) return;
  // live：只有【主卡槽】里的卡才跟随玩家状态（如 Third Eye 的眼珠）；
  // 背包 / 副槽 / 掉落物里的同一张卡必须静止（用户要求"没装上就不动"）。
  const cardEl = CardRenderer.createCard({
    rarity: card.rarity,
    svg: coralBroken ? (card.type.brokenSvg || card.type.svg) : card.type.svg,
    // 碎裂态素材（90_broken）不在花瓣表里，名称必须显式传入，否则卡面文字消失
    name: card.type.name,
    live: drop === 'slot',
    slot: (drop === 'slot') ? i : null,
    bodies: (bodies > 1) ? bodies : null
  });
  cardEl.style.visibility = '';
  inner.appendChild(cardEl);
  this._bindCard(cardEl, card, { type: drop, index: i },
    (c, t, mods) => {
      // 【Shift + 左键点装备槽上的卡 = 直接卸装】（官方口径）：主槽 / 副槽都算装备槽，
      // 卡直接回背包画廊（与"拖到背包"同一条路：moveSlotToInv / moveSubToBag）。
      // mods 由 _beginPointer 按下那一刻取（拖拽/点击两条路径共用同一套修饰键判定）。
      if (mods && mods.shift && (drop === 'slot' || drop === 'subslot')) {
        if (this.onSlotUnequip) this.onSlotUnequip(i, drop === 'subslot');
        return;
      }
      if (isSub) { if (this.onSubClick) this.onSubClick(i); }
      else if (this.onSlotClick) this.onSlotClick(i);
    });
  this._bindTip(cardEl, card.type, card.rarity);
},

// 显式垂直交换动画：cols=null 整排互换；否则只动指定列。
// 不记录卡的初始行数——交换后主槽卡一定来自同列副槽、反之亦然，矩形由固定卡槽直接给出。
animateRowSwap(cols) {
  const main = this.refs.slotRow, sub = this.refs.subRow;
  if (!main || !sub) return;
  const n = main.children.length;
  const list = (cols == null) ? Array.from({ length: n }, (_, i) => i) : cols;
  const zm = parseFloat(getComputedStyle(main).zoom) || 1;
  const zs = parseFloat(getComputedStyle(sub).zoom) || 1;
  for (const i of list) {
    const mb = main.children[i], sb = sub.children[i];
    if (!mb || !sb) continue;
    // 用 .qinner 的视觉矩形（副槽被 scale 缩小，布局矩形与视觉矩形不一致）
    const mr = (mb.querySelector('.qinner') || mb).getBoundingClientRect();
    const sr = (sb.querySelector('.qinner') || sb).getBoundingClientRect();
    const mc = mb.querySelector('.card'), sc = sb.querySelector('.card');
    // 冷却结算与阴影动画都要等翻转动画完全播完才开始
    this._holdReload(i);
    // zoom 传卡片所在行（即目标行）的缩放，两行缩放不同，传错会让位移量偏差约 20%
    const a1 = mc ? this._flipVertical(mc, sr, mr, zm,
      () => this._releaseReload(i)) : false;   // 主槽卡：从副槽出发落回主槽
    const a2 = sc ? this._flipVertical(sc, mr, sr, zs,
      () => this._releaseReload(i)) : false;   // 副槽卡：从主槽出发落回副槽
    if (!a1) this._releaseReload(i);      // 没动画可播（位移可忽略）-> 立即放行，否则冷却永远不开始
    if (!a2) this._releaseReload(i);
  }
},

// 卡面从 fromRect 平滑回到其原位（toRect）：按两行「实测矩形」算出斜向位移 + 等比缩放。
// 上下两行 zoom 不同（0.9 / 0.75），卡槽并不对齐，必须同时补 X 与 Y。
// 终点严格回到 transform:''（本槽原位），到位后不会有残留偏移；多列可同时播放。
// 返回 true 表示确实播了动画（调用方据此决定是否放行装填计时）。
//
// 【关键】起始状态必须【同步】写好：Anim.play 只在下一帧才第一次 apply，若不先摆好起始
// 变换，卡片会在自己的槽位（= 终点）上先显示一帧，看起来就是"飞入之前卡牌就已经在那儿了"。
_flipVertical(cardEl, fromRect, toRect, zoom, onSettled) {
  // 坐标换算必须用【整条缩放链】：卡片在 #ui（--ui-k）里，又位于带自身 zoom 的卡槽行中。
  // getBoundingClientRect() 返回的是两者相乘后的渲染空间，而 style.transform 的 px 只按
  // 卡片所在目标行的「--ui-k × 行 zoom」换算 —— 只除以行 zoom 会少除一次 --ui-k，
  // 窗口缩放后起始位置就偏出去（卡片物理对齐/翻转动画不对的根因）。
  const uiK = (typeof uiZoom === 'function') ? uiZoom() : 1;
  const k = (uiK > 0 ? uiK : 1) * (zoom > 0 ? zoom : 1);
  const dx = ((fromRect.left + fromRect.width / 2) - (toRect.left + toRect.width / 2)) / k;
  const dy = ((fromRect.top + fromRect.height / 2) - (toRect.top + toRect.height / 2)) / k;
  const s = (toRect.width > 0) ? fromRect.width / toRect.width : 1;
  if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(s - 1) < 0.01) {
    if (onSettled) onSettled();
    return false;
  }
  const setT = (x, y, k) => {
    cardEl.style.transition = 'none';
    cardEl.style.transform = `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px) scale(${k.toFixed(4)})`;
  };
  setT(dx, dy, s);                     // ← 同步摆好起始位，消除那一帧的"提前显示"
  Anim.play(cardEl, {
    from: { dx, dy, s },
    to: { dx: 0, dy: 0, s: 1 },
    dur: 0.5,                       // 0.5s
    ease: Anim.ease.out,            // 起步快、收尾缓：同样 0.5s 但观感更利落，不拖沓
    apply: (el, st) => setT(st.dx, st.dy, st.s),
    onDone: (el) => { el.style.transform = ''; if (onSettled) onSettled(); }
  });
  return true;
},

// ---------------- 背包窗口 = 全部花瓣画廊（每张卡带数量角标） ----------------
// 调试模式 ?mode=debug：全部显示 ∞，怎么拿都拿不空；否则每种默认 2 张。
// 结构只建一次，之后只更新数量与显隐。整表重建一次会创建几十上百个 canvas、
// 各自的 ResizeObserver 与强制重排，因此重建成本只付一次。
renderInventory() {
  if (!this.isBagVisible()) { this._invDirty = true; return; }   // 关着：只标脏
  this._invDirty = false;
  if (!this._invBuilt) this._buildInventory();
  if (!this._invScrollBound) this._invBindScroll();
  this._syncInventoryCounts();
  this._invVirtualSync();
},

// 背包卡面 canvas【按需创建】：只给滚动视口附近的格子建 canvas。
// 以前 486 张卡（全部花瓣 × 全部稀有度）一上来就各建一个 canvas 塞进 DOM，
// 一开窗口几百个 canvas 同时布局/合成 + 入场动画给几百个格子加 transform（各自成层），
// 卡到一百多毫秒一帧。现在 DOM 里最多只有视口上下各一小段里的几十个 canvas。
_invBindScroll() {
  this._invScrollBound = true;
  const host = this.refs && this.refs.inv && this.refs.inv.querySelector('.win-body');
  if (!host) return;
  host.addEventListener('scroll', () => {
    if (this._invScrollRaf) return;
    this._invScrollRaf = requestAnimationFrame(() => {
      this._invScrollRaf = 0;
      this._invVirtualSync();
    });
  }, { passive: true });
},

_invEnsureCard(rec) {
  if (rec.cv || !rec.type) return rec.cv;
  const cv = CardRenderer.createCard({
    rarity: rec.rar, svg: rec.type.svg, count: rec.n,
    pad: 0.0756, radius: 0.0588   // 背包卡牌：描边/圆角按卡面比例同步缩小
  });
  rec.cv = cv;
  rec.cell.appendChild(cv);
  return cv;
},

_invDropCard(rec) {
  if (!rec.cv) return;
  if (rec.cv._countEl) rec.cv._countEl.remove();
  rec.cv.remove();
  rec.cv = null;
},

// 视口虚拟化：先统一读矩形（不写 DOM，避免读写交错反复触发布局），再统一建/拆 canvas。
_invVirtualSync() {
  if (!this.isBagVisible() || !this._invCells) return;
  const host = this.refs && this.refs.inv && this.refs.inv.querySelector('.win-body');
  if (!host) return;
  const hr = host.getBoundingClientRect();
  if (!(hr.height > 0)) return;
  const margin = 64;            // 视口上下各多留约两行，滚动时提前建好
  const top = hr.top - margin, bottom = hr.bottom + margin;
  const plan = [];
  for (const [, rec] of this._invCells) {
    if (!rec.shown) { plan.push([rec, false]); continue; }
    const r = rec.cell.getBoundingClientRect();
    plan.push([rec, r.bottom >= top && r.top <= bottom]);
  }
  for (let i = 0; i < plan.length; i++) {
    const rec = plan[i][0];
    if (plan[i][1]) this._invEnsureCard(rec);
    else this._invDropCard(rec);
  }
},

// 每次打开背包时重播一次错峰弹出；库存更新与普通重绘不会触发此动画。
_playInventoryEnter() {
  if (!this._invCells) return;
  const cells = [];
  for (const [, rec] of this._invCells) {
    // 只给当前真正建了卡面的格子（= 视口附近那几十个）播动画：
    // 给全部几百个格子加 transform 动画会让每个格子各自成层，开窗即卡死。
    if (!rec.shown || !rec.cell || !rec.cv || rec.cell.style.display === 'none') continue;
    rec.cell.classList.remove('bag-enter');
    cells.push(rec.cell);
  }
  if (!cells.length) return;
  clearTimeout(this._bagEnterT);
  void cells[0].offsetWidth;  // 先提交移除状态，确保连续开关时 CSS 动画重新起播
  cells.forEach((cell, i) => {
    cell.style.setProperty('--bag-enter-delay', Math.min(i, 12) * 10 + 'ms');
    cell.classList.add('bag-enter');
  });
  this._bagEnterT = setTimeout(() => {
    for (const cell of cells) {
      cell.classList.remove('bag-enter');
      cell.style.removeProperty('--bag-enter-delay');
    }
  }, 600);
},

// 只刷新"数量角标 + 是否显示"，不动 DOM 结构、不重画卡面
_syncInventoryCounts() {
  if (!this._invCells) return;
  const visible = new Map();     // rarity -> 是否还有可见卡
  for (const [key, rec] of this._invCells) {
    const n = this._galleryCount(key);
    if (rec.n !== n) { rec.n = n; if (rec.cv) CardRenderer.setCount(rec.cv, n); }
    const show = n > 0;
    if (rec.shown !== show) {
      rec.shown = show;
      rec.cell.style.display = show ? '' : 'none';
      if (!show) this._invDropCard(rec);     // 拿空后立即释放 canvas
    }
    if (show) visible.set(rec.rar, true);
  }
  for (const [rar, grp] of this._invGroups) {
    const show = !!visible.get(rar);
    const cur = grp.style.display !== 'none';
    if (cur !== show) grp.style.display = show ? '' : 'none';
  }
  // 显隐变了 -> 每行的张数也变了，末行居中要重算
  if (this._invGroups) for (const [, grp] of this._invGroups) {
    const grid = grp.querySelector('.rar-grid');
    if (grid && grp.style.display !== 'none') this._centerLastRow(grid);
  }
},

// 末行不足 5 张时的居中：现在由 CSS 的 flex-wrap + justify-content:center 完成
//（容器宽度正好 5 张，末行自然整体居中，卡间距恒定）。
// 这里只负责把旧实现留下的 gridColumnStart 清掉 —— 布局从 grid 换成 flex 之后，
// 残留的行内 grid 属性会让卡片错位（在 flex 里它是无效属性，但切换期间可能留下脏值）。
_centerLastRow(grid) {
  for (const c of grid.children) {
    if (c.style.gridColumnStart) c.style.gridColumnStart = '';
  }
},

// 客户端背包 = 服务端库存的【只读镜像】。这里只渲染，不作为权威。
// 数量只有一个来源：服务端回执（整份覆盖）。客户端【不给任何卡造默认值】——
// 以前这里给 STARTER_INV_KEY 兜了个 1，结果"本地有、服务端没有"的差异会让
// 数量与服务端对不上（装备时被判 not enough）。
_applyInventory(inv) {
  if (!inv || typeof inv !== 'object') return;
  this._gc = Object.create(null);
  for (const k in inv) this._gc[k] = inv[k];
  if (this.refs.inv && !this.refs.inv.classList.contains('hidden')) this.renderInventory();
  if (this.isCraftVisible()) this._craftSyncList();
},

// 统一背包请求：所有增减都经服务端，回执携带【整份】新背包覆盖镜像。
// 返回 Promise（null = 无网络层），调用方只在需要结果时 await。
_invRequest(op, key, n) {
  const net = window.__game && window.__game.net;
  if (!net || typeof net.request !== 'function') return Promise.resolve(null);
  return net.request('inv', { op, key, n }).then((r) => {
    if (r && r.inventory) this._applyInventory(r.inventory);
    return r;
  }).catch(() => null);
},

// 启动时从服务端拉取一次权威库存（Game 构造后 window.__game 才可用）
syncInventoryFromServer() { return this._invRequest('get'); },

// 画廊卡数量（调试=∞）；拿空(<=0)后该卡不再渲染。只读镜像，不在此扣减。
_galleryCount(key) {
  // 调试模式统一走 ∞：服务端回执里的真实数字会覆盖镜像，
  // 不能再让它把"调试库存"压成有限值 —— 否则合成列表会显示 x1、连 5 张都装不进去。
  if (typeof Account !== 'undefined' && Account.offline) return Infinity;
  if (!this._gc) this._gc = {};
  return this._gc[key] || 0;
},

// 装备取卡：预判只看镜像；实际扣除由服务端核实，回执纠正镜像。
// 【把回执 Promise 记下来】：点击装备的动画只有 0.22s，很可能在 take 回执之前就结束了，
// 于是 loadout 先到服务端、被"这张卡不在 taken 台账里"拒掉 —— 客户端槽位上有卡、
// 服务端没有，表现就是"幽灵花瓣"（有时候有、有时候没有，取决于这一拍谁先到）。
// 装备路径用 this._lastTakeP 等这一步，保证 take 先落库。
_decGallery(card) {
  const key = card.type.key + '|' + card.rarity;
  if (typeof Account !== 'undefined' && Account.offline) { this._lastTakeP = null; return true; }
  if (this._galleryCount(key) <= 0) return false;
  this._lastTakeP = this._invRequest('take', key, 1);
  return true;
},

// 取卡回执（可能为 null / 已 resolve）：装备前等它一下。
_takeConfirmed() {
  const p = this._lastTakeP;
  this._lastTakeP = null;
  return (p && typeof p.then === 'function') ? p : Promise.resolve(null);
},

// 取消拖拽 / 装备失败回滚：由服务端加回，客户端不改镜像。
_incGallery(card) {
  if (typeof Account !== 'undefined' && Account.offline) return;
  this._invRequest('return', card.type.key + '|' + card.rarity, 1);
},

// 拾取掉落 / 指令赠卡：服务端 +n，客户端只渲染它的回执。
addGalleryCount(type, rarity, n) {
  if (typeof Account !== 'undefined' && Account.offline) return;
  this._invRequest('add', type.key + '|' + rarity, n > 0 ? n : 1);
},

// 生成一个「稀有度分组」：分割条 + 等级名字 + 卡片网格。
// 【每张卡都建好】但数量为 0 的先隐藏 —— 这样后续刷新只需要改 display 与角标文字，
// 不再重建 DOM（重建 = 每个 canvas 一次强制重排，见 renderInventory 的注释）。
_rarGroup(name, color, petals, rarity) {
  const group = document.createElement('div');
  group.className = 'rar-group';
  group.style.color = color;
  const div = document.createElement('div');
  div.className = 'rar-divider';
  const lineCol = '#4981B1';   // 分割线 = 与窗口边框同色（只有中心字母是稀有度色）
  div.innerHTML =
    `<span class="rar-line" style="background:${lineCol}"></span>` +
    `<span class="rar-name" style="color:${color}">${name}</span>` +
    `<span class="rar-line" style="background:${lineCol}"></span>`;
  group.appendChild(div);
  const grid = document.createElement('div');
  grid.className = 'rar-grid';
  for (const p of petals) {
    const key = p.key + '|' + rarity;
    const n = this._galleryCount(key);
    const cell = document.createElement('div');
    cell.className = 'cardcell';
    // 卡面 canvas 不在这里建：由 _invVirtualSync 按滚动视口按需创建（见 _invEnsureCard）。
    const card = { type: p, rarity };
    this._bindCard(cell, card, { type: 'gallery', index: -1 },
      () => {
        // 数量已在「按下」时原子扣过，这里只负责装备，绝不再动数量
        if (!this.onGalleryCardClick) return;
        const ok = this.onGalleryCardClick(card);
        if (!ok) this._incGallery(card);   // 装备失败（无空槽等）：回滚按下的那张，避免丢卡
      });  // gallery 支持拖拽和点击
    this._bindTip(cell, p, rarity);
    grid.appendChild(cell);
    const show = n > 0;
    if (!show) cell.style.display = 'none';
    this._invCells.set(key, { cell, cv: null, n, rar: rarity, shown: show, type: p });
  }
  group.appendChild(grid);
  return group;
}};

Object.assign(UI, InventoryUI);
