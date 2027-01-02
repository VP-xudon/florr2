// craft-ui.js — 合成窗口（LocalServer 的 mixin）
//
// 合成台的卡面/槽位/动画/结果结算，全部是 DOM + canvas 表现，状态读 UI 与背包镜像。
// 挂到 LocalServer.prototype 上，方法体里的 this 仍然是服务器实例（逐行等价搬迁）。

const CraftUI = {
// 合成平均时长 = 旧口径 1~13s 的【三分之一】：0.33~4.33s
_craftMeanOf(target) {
  const order = ['unusual', 'rare', 'epic', 'legendary', 'mythic', 'ultra', 'super', 'eternal'];
  const i = Math.max(0, order.indexOf(target));
  return (1 + 12 * (i / 7)) / 3;
},

// 最终迸发的方形粒子数：unusual 1~2 个 -> eternal 500 个（按稀有度线性过渡）
_craftCountOf(target) {
  const order = ['unusual', 'rare', 'epic', 'legendary', 'mythic', 'ultra', 'super', 'eternal'];
  const i = Math.max(0, order.indexOf(target));
  return 1.5 + (500 - 1.5) * (i / 7);
},

_craftColor(r) { return (RARITIES[r] && RARITIES[r].color) || '#fff'; },

_craftTargetOf(r) {
  const i = RARITY_ORDER.indexOf(r);
  return (i >= 0 && i + 1 < RARITY_ORDER.length) ? RARITY_ORDER[i + 1] : null;
},

renderCraft() {
  if (!this.isCraftVisible()) return;
  this._craftBuildTop();
  this._craftFxResize();
  this._craftSyncTop();
  this._craftSyncList();
},

// 打开窗口时 5 个空槽依次弹出来（stagger），比"啪一下全在"更有生气
_craftEnter() {
  const stage = this._craftStage;
  if (!stage) return;
  stage.classList.remove('enter');
  void stage.offsetWidth;
  stage.classList.add('enter');
  clearTimeout(this._craftEnterT);
  this._craftEnterT = setTimeout(() => stage.classList.remove('enter'), 760);
},

// 顶区只建一次：5 个槽 + 槽内卡 + UI 粒子画布 + 中心可点击结果卡
_craftBuildTop() {
  if (this._craftBuilt) return;
  this._craftBuilt = true;
  const stage = this.refs.craftStage;
  stage.innerHTML = '';
  this._craftStage = stage;
  this._craftSlots = [];
  this._craft.els = [];
  for (let i = 0; i < 5; i++) {
    const s = document.createElement('div');
    s.className = 'craft-slot';
    s.style.left = this._CRAFT_SLOTS[i][0] + '%';
    s.style.top = this._CRAFT_SLOTS[i][1] + '%';
    s.style.setProperty('--i', String(i));    // 依次弹出用的序号（CSS 算 animation-delay）
    s.addEventListener('click', () => this._craftUnload());
    stage.appendChild(s);
    this._craftSlots.push(s);

    const el = document.createElement('div');
    el.className = 'craft-card';
    el.addEventListener('click', () => this._craftUnload());
    // 待合成卡与背包卡同款悬浮框：类型从当前装载实时读，换卡后自动跟着变
    el.addEventListener('mouseenter', () => {
      const k = this._craft.kind;
      if (k) this._showTip(k.type, k.rarity, el);
    });
    el.addEventListener('mouseleave', () => this._hideTip());
    stage.appendChild(el);
    this._craft.els.push(el);
  }
  const cv = document.createElement('canvas');
  cv.className = 'craft-fx';
  stage.appendChild(cv);
  this._craft.fxCv = cv;
  this._craft.fxCtx = cv.getContext('2d');

  // 中心结果卡：成功后原地出现，点它 = 拿下来（收起 + 5 槽从中心张开）
  const big = document.createElement('div');
  big.className = 'craft-big hidden';
  big.addEventListener('click', () => this._craftTakeResult());
  // 成功的成品卡同样给卡牌悬浮框：类型/稀有度实时读 st.result（成功后才有）
  big.addEventListener('mouseenter', () => {
    const r = this._craft.result;
    if (r) this._showTip(r.type, r.rarity, big);
  });
  big.addEventListener('mouseleave', () => this._hideTip());
  stage.appendChild(big);
  this._craftBigEl = big;

  // 结果卡外面扩散的两道白方框（纯 DOM、纯色边框，见 .craft-ring），
  // 给"炸出来"一个冲击波；比塞进粒子画布更省，也不影响粒子的 z 序。
  this._craftRings = [];
  for (let i = 0; i < 2; i++) {
    const ring = document.createElement('div');
    ring.className = 'craft-ring' + (i ? ' late' : '');
    stage.appendChild(ring);
    this._craftRings.push(ring);
  }
  // 抖动作用在整行（stage + 合成按钮），只抖卡片会显得像掉帧
  this._craftTopEl = stage.parentNode;

  this._craftFxResize();
},

_craftFxResize() {
  const cv = this._craft.fxCv;
  if (!cv) return;
  // canvas 的后备缓冲按【布局尺寸 × canvasPix】算：canvasPix 已经包含 devicePixelRatio × uiZoom。
  // 不能再用 getBoundingClientRect().width（渲染空间，已乘过一次 zoom），否则 uiZoom ≠ 1 时
  // 会叠乘两次，画布被放大成 uiZoom² 倍（粒子坐标与显示尺寸一起偏）。
  const dpr = canvasPix(4);
  const w = cv.clientWidth || 292;
  const h = cv.clientHeight || 178;
  cv.width = Math.max(1, Math.round(w * dpr));
  cv.height = Math.max(1, Math.round(h * dpr));
  if (this._craft.fxCtx) this._craft.fxCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
},

// UI 层方形粒子：舞台内屏幕坐标，不受世界坐标/相机影响。
// follow = 绑定的卡片元素：粒子基准点每帧跟着卡走（炸卡飞回期间粒子随行）。
_craftFxTick(dt) {
  const st = this._craft, ctx = st.fxCtx, cv = st.fxCv;
  if (!ctx || !cv) return;
  ctx.clearRect(0, 0, cv.clientWidth || cv.width, cv.clientHeight || cv.height);
  // 【坐标空间】：canvas 的绘制坐标是"布局空间"（= clientWidth / dpr），
  // 而 getBoundingClientRect() 返回的是"渲染空间"（已经乘过 #ui 的 zoom）。
  // 直接相减会让粒子整体偏移、越靠窗口边缘偏得越多 —— 这就是"合成粒子移位"。
  // 所以先把 rect 换算回布局空间（除以 uiZoom()）再参与计算。
  const zk = (typeof uiZoom === 'function') ? uiZoom() : 1;
  const cvr = st.fx.some((p) => p.follow) ? cv.getBoundingClientRect() : null;
  const decay = Math.pow(0.06, dt);
  for (let i = st.fx.length - 1; i >= 0; i--) {
    const p = st.fx[i];
    p.life -= dt;
    if (p.life <= 0) { st.fx.splice(i, 1); continue; }
    p.ox += p.vx * dt; p.oy += p.vy * dt;
    p.vx *= decay; p.vy *= decay;
    let x, y;
    if (p.follow && cvr && p.follow.style.display !== 'none') {
      const er = p.follow.getBoundingClientRect();
      // 记住最后位置：卡片渐小隐藏后粒子留原地飞散，不跳回舞台中心。
      // 两边的 rect 都是渲染空间，差值再除以 zoom 才是 canvas 用的布局空间。
      p.lastX = (er.left + er.width / 2 - cvr.left) / zk;
      p.lastY = (er.top + er.height / 2 - cvr.top) / zk;
    }
    const bx = p.lastX != null ? p.lastX : p.bx;
    const by = p.lastY != null ? p.lastY : p.by;
    x = bx + p.ox;
    y = by + p.oy;
    ctx.globalAlpha = Math.min(1, p.life / p.max);
    ctx.fillStyle = p.color;
    ctx.fillRect(x - p.s / 2, y - p.s / 2, p.s, p.s);
  }
  ctx.globalAlpha = 1;
},

_craftFxStart() {
  const st = this._craft;
  if (st.fxRaf) return;
  st.fxLast = performance.now();
  const step = (now) => {
    const dt = Math.min(0.05, (now - st.fxLast) / 1000);
    st.fxLast = now;
    this._craftFxTick(dt);
    if (st.fx.length) st.fxRaf = requestAnimationFrame(step);
    else { st.fxRaf = 0; this._craftFxTick(0); }
  };
  st.fxRaf = requestAnimationFrame(step);
},

// quick=true：炸卡的短促粒子（寿命短）；follow=卡片元素时粒子随它移动。
// 【所有 burst 都立即渲染首帧】，不再等下一帧 rAF —— 成功/失败粒子都不再有延迟。
_craftFxBurst(color, n, x, y, quick, follow) {
  const st = this._craft, cv = st.fxCv;
  if (!(n > 0)) return;
  const bx = x != null ? x : ((cv ? cv.clientWidth : 292) || 292) / 2;
  const by = y != null ? y : ((cv ? cv.clientHeight : 178) || 178) / 2;
  for (let i = 0; i < n; i++) {
    const a = Math.random() * TAU, sp = 40 + Math.random() * 170;
    const life = quick ? (0.08 + Math.random() * 0.1) : (0.3 + Math.random() * 0.45);
    st.fx.push({
      bx, by, ox: 0, oy: 0, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
      life, max: life, s: 2 + Math.random() * 4, color, follow: follow || null
    });
  }
  this._craftFxStart();
  this._craftFxTick(0);
},

_craftSeat(el, i) {
  el.style.left = this._CRAFT_SLOTS[i][0] + '%';
  el.style.top = this._CRAFT_SLOTS[i][1] + '%';
  el.style.transform = '';   // 必须清掉上次合成的旋转/位移，否则"放上去会歪"
},

// 槽位回到"可见常态"：合成开始时会把槽缩到 scale(0) + 透明（给回位动画留空间），
// 中途 abort / 卸下若不还原，空凹槽就永久消失 —— 看起来像"合成把槽吃掉了"。
_craftResetSlots() {
  if (!this._craftSlots) return;
  this._craftSlots.forEach((s) => {
    clearTimeout(s._landT);
    s.classList.remove('land');
    s.style.transition = '';
    s.style.opacity = '';
    s.style.transform = '';
  });
},

// 卡落进第 i 个槽：槽本身也弹一下（与卡面的 craft-pop 同时起，收尾更"落地"）
_craftLandSlot(i) {
  const s = this._craftSlots && this._craftSlots[i];
  if (!s) return;
  clearTimeout(s._landT);
  s.classList.remove('land');
  void s.offsetWidth;
  s.classList.add('land');
  s._landT = setTimeout(() => s.classList.remove('land'), 320);
},

// 合成失败：整个上区（卡片 + 按钮）左右抖两下。官方式反馈 —— 不用弹窗、不打断操作
_craftShake() {
  const top = this._craftTopEl;
  if (!top) return;
  clearTimeout(top._shakeT);
  top.classList.remove('shake');
  void top.offsetWidth;
  top.classList.add('shake');
  top._shakeT = setTimeout(() => top.classList.remove('shake'), 360);
},

// 点下面的库存格装料：格子自己缩一下再弹回（"被拿走"的手感），不依赖 tooltip/文案
_craftTap(cell) {
  if (!cell) return;
  clearTimeout(cell._tapT);
  cell.classList.remove('tap');
  void cell.offsetWidth;
  cell.classList.add('tap');
  cell._tapT = setTimeout(() => cell.classList.remove('tap'), 320);
},

// 切换卡 / 加卡 / 卸下：渐大渐小特效。作用于卡片内【所有】子元素：
// <canvas.card> 与数量角标 <div.card-count> 是兄弟节点，必须同时动，否则角标会滞后突然消失。
// 绝不碰 .craft-card 本体的 transform/left/top（合成动画每帧写，被 CSS 覆盖会让卡消失）。
_craftPop(el, out) {
  if (!el) return;
  const kids = Array.prototype.slice.call(el.children);
  if (!kids.length) return;
  const c = out ? 'craft-pop-out' : 'craft-pop';
  clearTimeout(el._craftPopT);
  kids.forEach((k) => k.classList.remove('craft-pop', 'craft-pop-out'));
  void el.offsetWidth;
  kids.forEach((k) => k.classList.add(c));
  if (out) {
    el._craftPopT = setTimeout(() => {
      if (kids[0].parentNode !== el) return;   // 期间被重建过就不再动
      kids.forEach((k) => k.classList.remove(c));
      el.style.display = 'none';
    }, 220);
  }
},

// 卡与槽【同步、丝滑、快速】从中心张开回五边形；槽从 scale(0)/opacity(0) 渐大渐显。
// dyingSet：本轮炸掉的卡——从飞回【这一刻】就渐小，全程跟着卡移动；
// 粒子绑定卡片元素逐帧跟随，不持续崩、卡隐藏后留在最后位置飞散。
_craftSpread(dyingSet, burstRarity) {
  const st = this._craft, ms = 120;
  // 起步很快、尾部减速并轻微过冲 —— 弹簧感；卡与槽共用同一条曲线保证同步。
  const spring = 'cubic-bezier(.22, 1.45, .36, 1)';
  const trans = 'left ' + ms + 'ms ' + spring + ', top ' + ms + 'ms ' + spring
    + ', transform ' + ms + 'ms ' + spring;
  st.els.forEach((el, i) => {
    if (el.style.display === 'none') return;
    clearTimeout(el._craftPopT);
    el.style.transition = trans;
    this._craftSeat(el, i);
  });
  // 槽位：与卡片同一条弹簧曲线渐大 + 渐显
  this._craftSlots.forEach((s, i) => {
    s.style.transition = trans + ', opacity ' + ms + 'ms ease-out';
    s.style.left = this._CRAFT_SLOTS[i][0] + '%';
    s.style.top = this._CRAFT_SLOTS[i][1] + '%';
    s.style.transform = 'scale(1)';
    s.style.opacity = '1';
  });
  this.refs.craftStage.classList.remove('crafting', 'resulting');
  clearTimeout(st.spreadT);
  st.spreadT = setTimeout(() => {
    st.els.forEach((el) => { el.style.transition = ''; });
  }, ms + 10);

  // 炸卡：立刻开始渐小（220ms，长于 120ms 回位，所以移动期间一直在缩），
  // 粒子绑定同一张卡逐帧跟随；一次性崩出，不持续。
  if (dyingSet && dyingSet.size) {
    const per = Math.max(1, Math.round(st.n * 0.4 / dyingSet.size));
    const color = this._craftColor(burstRarity || (st.kind && st.kind.rarity));
    dyingSet.forEach((el) => {
      this._craftFxBurst(color, per, null, null, true, el);
      this._craftPop(el, true);
    });
  }
},

// 卡【均摊到 5 槽】并写 xN。mode:
//   'seat'  = 回五边形；'center' = 结果态停在中心；'keep' = 只换角标，位置交给 _craftSpread 动画。
// skipSet：本轮炸掉的卡——不重建/不回位，保住它的渐小动画。
// popSlots：只给这些槽播渐大（null = 所有有卡的槽）。用于"补齐时只有新卡闪"。
_craftSyncCards(pop, mode, skipSet, popSlots) {
  const st = this._craft;
  const n = Math.max(0, st.count);
  const base = Math.floor(n / 5), rem = n % 5;
  st.els.forEach((el, i) => {
    if (skipSet && skipSet.has(el)) return;
    const cnt = base + (i < rem ? 1 : 0);
    const cv = el.firstElementChild;
    // 正在渐小/已隐藏的旧卡不复用（否则它的 craft-pop-out 会让新卡保持透明）
    const sameKind = cv && cv._card && st.kind && el._craftKindKey === st.kind.key
      && el.style.display !== 'none' && !cv.classList.contains('craft-pop-out');
    if (sameKind && cnt > 0) {
      // 同种只改角标，绝不重建 canvas —— 重建会让卡面闪一下（素材重绘/角标重排）。
      CardRenderer.setCount(cv, cnt);
      el.style.display = '';
    } else {
      el.innerHTML = '';
      el._craftKindKey = null;
      if (st.kind && cnt > 0) {
        const card = CardRenderer.createCard({
          rarity: st.kind.rarity, svg: st.kind.type.svg, count: cnt,
          pad: 0.0756, radius: 0.0588
        });
        el.appendChild(card);
        el._craftKindKey = st.kind.key;
        el.style.display = '';
      } else {
        el.style.display = 'none';
      }
    }
    if (pop && cnt > 0 && (!popSlots || popSlots.indexOf(i) >= 0)) {
      this._craftPop(el);
      this._craftLandSlot(i);
    }
    if (mode === 'keep') return;   // 角标已换，位置/过渡由调用方统一处理
    el.style.transition = '';
    el.style.opacity = '1';
    if (mode === 'center') { el.style.left = '50%'; el.style.top = '50%'; el.style.transform = ''; }
    else this._craftSeat(el, i);
  });
  if (mode !== 'center') this.refs.craftStage.classList.remove('crafting');
},

// 成功后中心那张成品卡：原地渐大出现（无蒙版、无右上角多余卡）。
// count>1 = 批量合成的多张结果，直接带 xN 角标展示，不逐张播放。
_craftShowFinal(rarity, type, count) {
  const big = this._craftBigEl;
  if (!big) return;
  this._craft.result = { type, rarity };   // 供结果卡悬浮框读取
  big.innerHTML = '';
  big.appendChild(CardRenderer.createCard({
    rarity, svg: type.svg, count: count > 1 ? count : 0, pad: 0.0756, radius: 0.0588
  }));
  big.classList.remove('hidden', 'grow');
  void big.offsetWidth;
  big.classList.add('grow');
  // 冲击波：两道白方框错开扩散（CSS 纯色边框动画，不碰粒子画布）
  if (this._craftRings) {
    this._craftRings.forEach((ring) => {
      ring.classList.remove('go');
      void ring.offsetWidth;
      ring.classList.add('go');
    });
  }
},

// 点击中心结果卡 / 被下一拨替下 = 领取：此刻才让服务端把成品计入背包。
_craftTakeResult() {
  const st = this._craft;
  this._invRequest('takeResult');
  st.resultPending = false;
  const big = this._craftBigEl;
  if (big && !big.classList.contains('hidden')) this._craftFlyToBag(big);
  else if (big) big.classList.add('hidden');
  st.result = null;
  st.state = st.count > 0 ? 'loaded' : 'idle';
  if (!st.count) { st.kind = null; st.target = null; }
  this._craftSpread();
  this._craftSyncTop();
  this._craftSyncList();
},

// 结果卡飞向左下角背包按钮，给出"已返还背包"的可见反馈
_craftFlyToBag(big) {
  const bag = document.getElementById('bagBtn');
  const from = big.getBoundingClientRect();
  if (!bag || !from.width) { big.classList.add('hidden'); return; }
  const to = bag.getBoundingClientRect();
  const ghost = big.cloneNode(true);
  ghost.classList.remove('hidden', 'grow');
  // canvas 克隆不带像素：手动把结果卡面画进克隆体
  const src = big.querySelector('canvas'), dst = ghost.querySelector('canvas');
  if (src && dst && src.width) dst.getContext('2d').drawImage(src, 0, 0);
  ghost.style.cssText = 'position:fixed;margin:0;left:' + from.left + 'px;top:' + from.top
    + 'px;width:' + from.width + 'px;height:' + from.height
    + 'px;z-index:9999;pointer-events:none;transition:left .45s cubic-bezier(.25,.8,.3,1),'
    + 'top .45s cubic-bezier(.25,.8,.3,1),transform .45s ease-in,opacity .45s ease-in';
  document.body.appendChild(ghost);
  requestAnimationFrame(() => {
    ghost.style.left = (to.left + to.width / 2 - from.width / 2) + 'px';
    ghost.style.top = (to.top + to.height / 2 - from.height / 2) + 'px';
    ghost.style.transform = 'scale(.3)';
    ghost.style.opacity = '0';
  });
  setTimeout(() => { if (ghost.parentNode) ghost.parentNode.removeChild(ghost); }, 500);
  big.classList.add('hidden');
},

_craftSyncTop() {
  const st = this._craft, go = this.refs.craftGo;
  const ready = st.state === 'loaded' && st.count >= 5;
  const showT = ready ? st.target : null;
  go.textContent = I18N.t('UI/Craft/Button');
  go.disabled = !ready;
  go.classList.toggle('ready', ready);
  go.classList.toggle('crafting', st.state === 'anim');   // 合成中 = 全灰禁用
  // 可用时上目标稀有度色；不可用时清空 inline，交给 :disabled 的灰色+深描边样式
  go.style.background = (ready && showT) ? this._craftColor(showT) : '';
  const pct = showT ? (Math.round((CRAFT_CHANCE[showT] || 0) * 100000) / 1000) : '?';
  this.refs.craftChance.textContent = I18N.tf('UI/Craft/Chance', { 0: pct });
  // 主说明 = 官方那句；失败损失 / Shift 批量是本站自加的，压成小字附在下面，
  // 免得三行同样抢眼（官方窗口里只有第一行）。
  // 【失败那行必须常驻】：以前只在 loaded 时插入，于是"点一下花瓣装进槽"会让说明多出一行，
  // 下半个库存列表整体往下跳一行 —— 玩家看到的就是"点上去之后下面的 UI 位置不对"。
  // 现在这行永远占位，未装载时只是变暗。
  let note = I18N.t('UI/Craft/Consume');
  note += '<span class="craft-note-sub' + (st.state === 'loaded' ? '' : ' dim') + '">'
    + I18N.t('UI/Craft/FailNote') + '</span>';
  // 出错提示（装载/合成本身被服务端拒绝）只挂在下面，别顶掉主说明
  if (st.err) note += '<span class="craft-note-sub craft-note-err">' + st.err + '</span>';
  note += '<span class="craft-note-sub">' + I18N.t('UI/Craft/ShiftNote') + '</span>';
  this.refs.craftNote.innerHTML = note;
},

// 可点判据：本格库存 + 【同种同稀有度已装载的剩余张数】 ≥ 5。
// 失败后装载槽里会剩 1~4 张（服务端 pendingCraft），它们会被下一次 load 先返还，
// 所以库存 2 张 + 装载 3 张其实能补齐一炉 —— 只按库存判会把它误灰化成不可点，
// 但点击其实能装（看起来禁用却能点、还不扣料）。
_craftCellOn(key, n) {
  const st = this._craft;
  const loaded = (st.kind && st.kind.key === key && st.count > 0) ? st.count : 0;
  // 装载不足 5：库存 + 装载能补齐一炉就算可点；
  // 已满 5（继续叠加）：剩下多少都能往上加（点一次最多再补 5 张），所以只要还有 1 张就可点。
  // 以前这里要求 n >= 5，手上 7 张时剩下的 2 张会被置灰、永远点不上去。
  return loaded >= 5 ? n >= 1 : n + loaded >= 5;
},

// 下半部分 = 背包库存按【花瓣种类】分行（同种不同稀有度同一行，eternal 不计入）
// 【虚拟化】每行 8 格、全部花瓣 × 8 档在离线/大库存时是几百张卡：canvas 不再一次性全建，
// 只给滚动视口附近的可见行按需创建（_craftVirtualSync），其余格子留空占位。
_craftBindScroll() {
  if (this._craftScrollBound) return;
  const host = this.refs.craftList;
  if (!host) return;
  this._craftScrollBound = true;
  host.addEventListener('scroll', () => {
    if (this._craftScrollRaf) return;
    this._craftScrollRaf = requestAnimationFrame(() => {
      this._craftScrollRaf = 0;
      this._craftVirtualSync();
    });
  }, { passive: true });
},

_craftEnsureCell(rec) {
  if (rec.cv || !(rec.n > 0) || !rec.type) return rec.cv;
  const cv = CardRenderer.createCard({
    rarity: rec.rarity, svg: rec.type.svg, count: rec.n, pad: 0.0756, radius: 0.0588
  });
  rec.cv = cv;
  rec.cell.appendChild(cv);
  return cv;
},

_craftDropCell(rec) {
  if (!rec.cv) return;
  if (rec.cv._countEl) rec.cv._countEl.remove();
  rec.cv.remove();
  rec.cv = null;
},

// 只保留视口上下各一段内的行的卡面；先统一读矩形再统一建/拆（避免读写交错强制重排）
_craftVirtualSync() {
  if (!this.isCraftVisible() || !this._craftRows) return;
  const host = this.refs.craftList;
  if (!host) return;
  const hr = host.getBoundingClientRect();
  if (!(hr.height > 0)) return;
  const margin = 40;
  const top = hr.top - margin, bottom = hr.bottom + margin;
  const plan = [];
  for (const [, rec] of this._craftRows) {
    if (!rec.row) continue;
    const r = rec.row.getBoundingClientRect();
    plan.push([rec, r.bottom >= top && r.top <= bottom]);
  }
  for (let i = 0; i < plan.length; i++) {
    const rec = plan[i][0];
    if (plan[i][1]) {
      for (const c of rec.cells) this._craftEnsureCell(c);
    } else {
      for (const c of rec.cells) this._craftDropCell(c);
    }
  }
},

_craftSyncList(force) {
  const host = this.refs.craftList;
  if (!host || !(force || this.isCraftVisible())) return;
  this._craftBindScroll();
  const rars = RARITY_ORDER.slice(0, 8);
  const types = [];
  for (const p of PETAL_TYPES) {
    const counts = {};
    let any = 0;
    for (const r of rars) {
      const n = this._galleryCount(p.key + '|' + r);
      counts[r] = n;
      if (n > 0) any++;
    }
    if (any > 0) types.push({ type: p, counts });
  }
  types.sort((a, b) => a.type.name.localeCompare(b.type.name));
  const sig = types.map((t) => t.type.key).join(',');
  if (sig !== this._craftSig) {
    this._craftSig = sig;
    host.innerHTML = '';
    this._craftRows = new Map();
    for (const t of types) host.appendChild(this._craftBuildRow(t));
  }
  for (const t of types) {
    const rec = this._craftRows && this._craftRows.get(t.type.key);
    if (!rec) continue;
    for (let i = 0; i < rars.length; i++) {
      const r = rars[i], cell = rec.cells[i];
      const n = t.counts[r];
      if (cell.n !== n) {
        cell.n = n;
        if (cell.cv) {
          if (n > 0) CardRenderer.setCount(cell.cv, n);
          else this._craftDropCell(cell);     // 库存扣到 0：连 canvas 一起释放
        }
      }
      // 凑不齐 5 张（本格库存 + 同种已装载剩余都算上）不可合成：灰色 off
      const on = this._craftCellOn(t.type.key + '|' + r, n);
      if (cell.on !== on) {
        cell.on = on;
        cell.cell.classList.toggle('on', on);
        cell.cell.classList.toggle('off', !on);
      }
    }
  }
  this._craftVirtualSync();
},

_craftBuildRow(t) {
  const rars = RARITY_ORDER.slice(0, 8);
  const row = document.createElement('div');
  row.className = 'craft-row';
  const cells = [];
  for (let i = 0; i < rars.length; i++) {
    const r = rars[i], n = t.counts[r];
    const cell = document.createElement('div');
    cell.className = 'craft-cell';
    const on = this._craftCellOn(t.type.key + '|' + r, n);
    const rec = { cell, cv: null, n, on, rarity: r, type: t.type };
    cell.classList.add(on ? 'on' : 'off');
    // 点击 / 悬浮框绑定在格子上（与是否已建 canvas 无关）
    cell.addEventListener('click', (e) => {
      this._craftTap(cell);
      this._craftLoad({ key: t.type.key + '|' + r, type: t.type, rarity: r },
        { shift: !!(e && e.shiftKey) });
    });
    this._bindTip(cell, t.type, r);
    row.appendChild(cell);
    cells.push(rec);
  }
  if (!this._craftRows) this._craftRows = new Map();
  this._craftRows.set(t.type.key, { row, cells });
  return row;
},

// 装载失败：不动已装载状态（服务端没扣料），只把权威库存覆盖回来 + 给可见提示。
// 【提示走 st.err 而不是直接写 craftNote】：提示文本由 _craftSyncTop 统一重排，
// 以前先 textContent 再 syncTop，等于写完立刻被覆盖掉 —— 玩家看不到任何错误。
_craftFail(err) {
  this.syncInventoryFromServer();
  this._craft.err = I18N.t('UI/Craft/Error/' + err, 'Craft failed: ' + err);
  this._craftSyncTop();
  this._craftSyncList();
},

// 合成链路上的硬失败：撤销装载态（服务端没扣料，不需要 unload）并给出可见提示。
// 以前这里静默失败：玩家只看到"动画播了、卡散开、什么都没发生"，而且状态卡在
// count=5 再也退不出来 —— 之后每一炉都必然失败。
_craftAbort(err) {
  const st = this._craft;
  if (st.raf) { cancelAnimationFrame(st.raf); st.raf = 0; }
  st.state = 'idle';
  st.kind = null; st.target = null; st.count = 0;
  st.result = null; st.answer = null;
  st.final = false; st.nextFinal = false; st.resultPending = false;
  if (this.refs.craftStage) this.refs.craftStage.classList.remove('crafting');
  if (this.refs.craftGo) this.refs.craftGo.classList.remove('crafting');
  if (this._craftBigEl) this._craftBigEl.classList.add('hidden');
  if (st.els) st.els.forEach((el) => { el.style.display = 'none'; });
  this._craftResetSlots();              // 槽位从"聚拢隐藏态"回到可见
  this.syncInventoryFromServer();       // 用权威库存覆盖镜像
  st.err = I18N.t('UI/Craft/Error/' + err, 'Craft failed: ' + err);
  this._craftSyncTop();
  this._craftSyncList();
},

// 点击槽/卡：卸下全部材料（服务端把已扣的装载返还背包；动画中不可卸）
_craftUnload() {
  const st = this._craft;
  if (st.state === 'anim') return;
  st.err = null;
  // 成功结果还挂着时卸下：也算"被替下"，先领取入包再清装载
  if (st.resultPending || st.state === 'result') this._craftTakeResult();
  if (st.kind && st.count > 0) this._invRequest('unload');
  st.els.forEach((el) => { if (el.style.display !== 'none') this._craftPop(el, true); });
  st.state = 'idle'; st.kind = null; st.target = null;
  st.count = 0; st.result = null;
  st.answer = null; st.nextFinal = false; st.final = false;
  if (this._craftBigEl) this._craftBigEl.classList.add('hidden');
  this.refs.craftStage.classList.remove('crafting');
  this._craftResetSlots();      // 合成中槽位是缩到 0 的，卸下必须还原成可见空槽
  this._craftSyncTop();
  this._craftSyncList();
},

// 聚拢-张开循环：频率固定，次数随稀有度变化；【末次聚拢到位后停留更久】，不是速度变慢。
// 结果一定在某次聚拢停留结束后出现：成功原地炸粒子 + 展示成品卡；失败炸掉几张露空槽。
// 点 Craft 只做两件事：发合成请求 + 播【等回执】的动画。
// 没收到服务端返回就一直聚拢/张开；收到且动画时长够了，下一次聚拢停留更久再结算。
_craftStart() {
  const st = this._craft;
  if (st.state !== 'loaded' || !st.kind || !st.target || st.count < 5) return;
  st.state = 'anim';
  st.err = null;
  st.answer = null;
  st.final = false;
  st.nextFinal = false;
  st.holdT = 0;
  this.refs.craftGo.disabled = true;
  this.refs.craftGo.classList.add('crafting');
  this.refs.craftGo.style.background = '';   // 清除 inline 稀有度色，让 :disabled 全灰生效
  this.refs.craftStage.classList.add('crafting');
  // 聚拢阶段槽位不显示（缩到 0 + 透明），给回位时的"渐大渐显"留出空间
  this._craftSlots.forEach((s) => {
    s.style.transition = '';
    s.style.opacity = '0';
    s.style.transform = 'scale(0)';
  });
  if (this._craftBigEl) this._craftBigEl.classList.add('hidden');
  // 强制清掉上一次卸下 pop-out 的残留：确保参与合成的卡一定可见、transform 归 JS 管
  st.els.forEach((el) => {
    el.style.display = st.count > 0 ? '' : 'none';
    el.style.opacity = '1';
    Array.prototype.forEach.call(el.children,
      (k) => k.classList.remove('craft-pop', 'craft-pop-out'));
  });

  const period = this._CRAFT_CYCLE;
  st.cycle = 0;
  st.cycT = 0;
  st.cycDur = period;
  // 最小动画时长：回执再快也要播够这么多周期，且【下一次聚拢】才停留
  st.minCycles = Math.max(1, Math.round(this._craftMeanOf(st.target) / period));
  st.holdDur = period * this._CRAFT_LAST_K;
  st.acc = 0;
  st.close = 0;
  st.last = performance.now();
  st.n = Math.max(1, Math.round(this._craftCountOf(st.target) * (0.75 + Math.random() * 0.5)));
  const color = this._craftColor(st.target);

  // 唯一上行：合成请求。核实/概率/扣加/结果全在服务端，客户端不传 target 或概率。
  const reqSeq = ++st.reqSeq;
  this._invRequest('craft', st.kind.key, st.count).then((r) => {
    if (reqSeq !== st.reqSeq || st.state !== 'anim') return;
    if (!r) return;   // 网络层无回执：继续聚拢/张开，绝不自行结算
    // 服务端明确拒绝（如库存被别处消耗）也算回执：按无损原样返回，避免动画卡死。
    if (r.error) { this._craftAbort(r.error); return; }
    st.answer = (r.wins != null) ? r
      : { wins: 0, losses: 0, left: st.count, target: st.target, inventory: r.inventory };
  });

  const step = (now) => {
    if (st.state !== 'anim') return;
    const dt = Math.min(0.05, (now - st.last) / 1000);
    st.last = now;
    st.cycT += dt;
    let pr = 0, close = 0, holding = false;

    if (st.final) {
      // 末次停留：不再张开，holdDur 结束才结算
      close = 1;
      holding = true;
      st.holdT += dt;
      if (st.holdT >= st.holdDur) { this._craftResolve(); return; }
    } else if (st.nextFinal) {
      // 回执已到且动画时长够：这一轮只走聚拢半程，到最紧后转入停留
      pr = Math.min(1, st.cycT / st.cycDur);
      if (pr >= 0.5) {
        st.final = true; st.holdT = 0; close = 1; holding = true;
      } else {
        close = 0.5 - 0.5 * Math.cos((pr / 0.5) * Math.PI);
      }
    } else {
      // 没回执 / 时长不够：一直聚拢-张开，绝不自行结算
      pr = st.cycT / st.cycDur;
      if (pr >= 1) {
        st.cycle++; st.cycT = 0; pr = 0; close = 0;
        if (st.answer && st.cycle >= st.minCycles) st.nextFinal = true;
      } else {
        close = 0.5 - 0.5 * Math.cos(pr * TAU);
      }
    }
    st.close = close;
    const jAmp = 0.3 + 5.5 * close;
    const jRot = (Math.random() * 2 - 1) * (1 + 5 * close);
    const jx = (Math.random() * 2 - 1) * jAmp;
    const jy = (Math.random() * 2 - 1) * jAmp;
    st.els.forEach((el, i) => {
      const base = this._CRAFT_SLOTS[i];
      const x = base[0] + (50 - base[0]) * close;
      const y = base[1] + (50 - base[1]) * close;
      // 槽位与卡同步收紧（无过渡，逐帧写）
      const s = this._craftSlots[i];
      s.style.transition = '';
      s.style.left = x + '%';
      s.style.top = y + '%';
      if (el.style.display === 'none') return;
      el.style.left = x + '%';
      el.style.top = y + '%';
      const off = this._CRAFT_OFF[i];
      el.style.transform = 'translate(' + (off[0] * close + jx).toFixed(2) + 'px,'
        + (off[1] * close + jy).toFixed(2) + 'px) rotate(' + jRot.toFixed(2) + 'deg)';
    });
    this._craftFxTick(dt);
    // 聚拢段迸发粒子（停留段不再迸发；结算时另有最终大迸发）
    if (!holding && close > 0.55 && Math.sin(pr * TAU) > 0) {
      st.acc += (st.n * 0.5) * (close - 0.55) / 0.45 * dt / st.cycDur;
      const e = Math.floor(st.acc);
      if (e > 0) { st.acc -= e; this._craftFxBurst(color, e); }
    }
    st.raf = requestAnimationFrame(step);
  };
  st.raf = requestAnimationFrame(step);
},

// 末次停留结束：只【展示】服务端回执的结果。新背包已由 _invRequest 回执应用。
_craftResolve() {
  const st = this._craft;
  cancelAnimationFrame(st.raf);
  st.raf = 0;
  const ans = st.answer, k = st.kind;
  if (!ans || !k) return;
  const wins = ans.wins || 0, losses = ans.losses || 0;
  const target = ans.target || st.target;
  // 新手教程：成功合成（ach8 完成条件 = 第一次成功合成）
  if (wins > 0 && typeof Tutorial !== 'undefined' && Tutorial.notify) {
    Tutorial.notify('craft', { target, wins });
  }
  // 服务端说最后只剩几张就显示几张（1~4），均摊由 _craftSyncCards 负责。
  st.count = Math.max(0, ans.left);
  st.answer = null;
  st.final = false;
  st.nextFinal = false;

  // 剩余卡固定均摊到【前 left 槽】，所以被炸的必须是【尾部槽】。
  // 旧版随机选会选中保留槽：那张卡渐小消失后，本该有卡的槽反而空了 —— 看起来多损一张。
  // 必须先判 losses>0：全成功时 left=0，不看这一条会把所有卡误判成炸卡。
  let dying = null;
  if (losses > 0) {
    const tail = st.els.filter((el) => el.style.display !== 'none').reverse();
    const nDying = Math.max(0, tail.length - st.count);
    if (nDying > 0) dying = new Set(tail.slice(0, nDying));
  }

  if (wins > 0) {
    this._craftFxBurst(this._craftColor(target), st.n);
    // 混合批次：损失的那几张也要原地渐小 + 粒子跟随，不能只被跳过一直挂在中心
    if (dying && dying.size) {
      const per = Math.max(1, Math.round(st.n * 0.4 / dying.size));
      const loseColor = this._craftColor(k.rarity);
      dying.forEach((el) => {
        this._craftFxBurst(loseColor, per, null, null, true, el);
        this._craftPop(el, true);
      });
    }
    st.resultPending = false;
    st.state = 'result';
    this._craftSyncCards(false, 'center', dying);
    this._craftShowFinal(target, k.type, wins);
  } else {
    st.resultPending = true;
    st.state = st.count > 0 ? 'loaded' : 'idle';
    if (!st.count) { st.kind = null; st.target = null; }
    // 全灭：先抖一下（官方式"没成"反馈），再播剩余卡回位
    this._craftShake();
    // 先只换角标（不动位置），再让剩余卡 + 槽 + 炸卡一起飞回
    this._craftSyncCards(false, 'keep', dying);
    // 兜底：保留槽若还留着上一轮的渐小类/透明/display:none，会"剩余卡不显示"，这里强制恢复
    const base = Math.floor(st.count / 5), rem = st.count % 5;
    st.els.forEach((el, i) => {
      if (dying && dying.has(el)) return;
      if (base + (i < rem ? 1 : 0) <= 0) return;
      el.style.display = '';
      el.style.opacity = '1';
      clearTimeout(el._craftPopT);
      Array.prototype.forEach.call(el.children,
        (kid) => kid.classList.remove('craft-pop', 'craft-pop-out'));
    });
    this._craftSpread(dying, k.rarity);
  }
  this._craftSyncTop();
  this._craftSyncList();
}};

Object.assign(UI, CraftUI);
