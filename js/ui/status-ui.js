// status-ui.js — 状态条 / 卡槽 / 装填（LocalServer 的 mixin）
//
// 左上角状态条带的增删与 FLIP 位移、快捷卡槽弹跳、长按装填。
// 挂到 LocalServer.prototype 上，方法体里的 this 仍然是服务器实例（逐行等价搬迁）。

const StatusUI = {
// ---------------- 主槽装填（reload）阴影 ----------------
// 阴影画在卡牌 canvas 内部（内板之上、花瓣图形与名称之下），所以：
//   · 只覆盖卡牌中部（内板），卡牌外周那圈稀有度描边不被遮住；
//   · 花瓣本体与名称文字完全不被遮盖。
// 视觉 = 一块"无阴影扇形"从 0 长满一整圈，扇形之外是阴影；扇形没有描边，就是两块区域的分界。
//   · 扇形两条边界同点出发：慢边界与快边界，两者转速比率恒定（快 = 慢的 2 倍）；
// 状态效果条（卡槽正上方）：每条 = 圆角条带（比图标略浅的底色）+ 圆形图标 + 数字。
// 每帧都会调用，因此先用"签名"判重：效果集合与显示文本都没变就直接返回，不碰 DOM。
// 兼容任意多个状态：按【获得顺序】横排，每条独立自适应宽度；
// 文本变化时只改自己的内容与宽度，宽度由 CSS transition 平滑过渡。
renderStatus(ent) {
  const row = this.refs.statusRow;
  if (!row || typeof StatusFX === 'undefined') return;
  const list = StatusFX.list(ent);
  if (!this._statusEls) this._statusEls = new Map();
  if (!this._statusExits) this._statusExits = new Map();
  const items = [];
  let sig = '';
  for (const e of list) {
    const def = StatusFX.defOf(e.id) || {};
    const text = StatusFX.textOf ? StatusFX.textOf(e) : '';
    const name = I18N.t(def.nameKey || ('Status/' + e.id + '/Name'), e.id);
    sig += e.id + ':' + text + '|';
    items.push({ e, def, text, name });
  }
  if (sig === this._statusSig) return;
  this._statusSig = sig;
  if (items.length) row.classList.remove('hidden');

  // ① 记录旧位置：新条带出现/旧条带消失后，其它条带据此做 FLIP 位移。
  const prev = new Map();
  for (const [id, el] of this._statusEls) {
    if (el.parentNode === row) prev.set(id, { left: el.offsetLeft, top: el.offsetTop });
  }

  // ② 更新 / 新建 / 按获得顺序排序（appendChild 会把已有元素移到末尾）
  const seen = new Set();
  const added = [];
  for (const it of items) {
    const e = it.e, def = it.def;
    // 正在退场的同名条带：立刻取消并回收，避免同 id 出现两条
    const ex = this._statusExits.get(e.id);
    if (ex) {
      clearTimeout(ex.timer);
      if (ex.el) ex.el.remove();
      this._statusExits.delete(e.id);
    }
    seen.add(e.id);
    let el = this._statusEls.get(e.id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'status-band';
      const ico = document.createElement('i');
      ico.className = 'status-ico';
      const txt = document.createElement('b');
      txt.className = 'status-txt';
      el.appendChild(ico);
      el.appendChild(txt);
      this._statusEls.set(e.id, el);
      added.push(el);
    }
    const ico = el.firstChild, txt = el.lastChild;
    el.style.background = def.bandColor || def.color || 'rgba(0,0,0,0.45)';
    ico.style.background = def.color || '#fff';
    ico.style.color = def.iconText || '#000';
    ico.textContent = def.glyph || '';
    txt.textContent = it.text;
    // 自适应宽度：左右内边距(14) + 图标位(16) + 间距(4) + 文本实际宽度
    el.style.width = (34 + this._statusTextWidth(it.text)) + 'px';
    this._bindSimpleTip(el, () => it.name);
    row.appendChild(el);
  }

  // ③ 退场：脱离文档流留在原位渐小渐隐；其它条带立刻开始平滑让位。
  for (const [id, el] of this._statusEls) {
    if (seen.has(id)) continue;
    this._statusEls.delete(id);
    this._statusExit(row, id, el, prev.get(id));
  }

  // ④ 入场：0.55 倍 + 透明 -> 原尺寸（与实体入场同一观感）
  if (added.length) {
    for (const el of added) {
      el.style.transition = 'none';
      el.style.transform = 'scale(0.55)';
      el.style.opacity = '0';
    }
    void row.offsetWidth;               // 强制一次布局，让起点生效
    for (const el of added) {
      el.style.transition = '';
      el.style.transform = '';
      el.style.opacity = '';
    }
  }

  // ⑤ FLIP：被新条带挤开的旧条带，从旧位置平滑滑到新位置（整体始终居中）。
  for (const [id, el] of this._statusEls) {
    const p = prev.get(id);
    if (!p || el.parentNode !== row) continue;
    const dx = p.left - el.offsetLeft;
    if (Math.abs(dx) < 0.5) continue;
    el.style.transition = 'none';
    el.style.transform = 'translateX(' + dx.toFixed(1) + 'px)';
    void el.offsetWidth;
    el.style.transition = '';
    el.style.transform = '';
  }
},

// 单条状态退场：保持原位脱离文档流，渐小渐隐后移除。
_statusExit(row, id, el, pos) {
  if (!el) return;
  el.style.transition = 'none';
  el.style.position = 'absolute';
  el.style.left = ((pos ? pos.left : el.offsetLeft) | 0) + 'px';
  el.style.top = ((pos ? pos.top : el.offsetTop) | 0) + 'px';
  el.style.margin = '0';
  el.style.pointerEvents = 'none';
  void el.offsetWidth;
  el.style.transition = '';
  el.style.transform = 'scale(0.55)';
  el.style.opacity = '0';
  const timer = setTimeout(() => {
    el.remove();
    this._statusExits.delete(id);
    if (!this._statusEls.size && !this._statusExits.size) row.classList.add('hidden');
  }, 220);
  this._statusExits.set(id, { el, timer });
},

// 量一段状态文本的像素宽（与 .status-band 同一字体/字重）。
// 用 canvas 量而不是读 DOM：不触发重排，也不会被父元素的固定宽度截断。
_statusTextWidth(text) {
  if (!text) return 0;
  if (!this._statusMctx) {
    const c = document.createElement('canvas');
    this._statusMctx = c.getContext('2d');
  }
  const ctx = this._statusMctx;
  ctx.font = '800 12px ' + ((typeof CardRenderer !== 'undefined' && CardRenderer.FONT) ? CardRenderer.FONT : 'Ubuntu, sans-serif');
  return Math.ceil(ctx.measureText(String(text)).width) + 2;   // +2 给描边留边
},

//   · 慢边界在装填期间正好转一圈，快边界转两圈，因此在"装填完成"那一刻快边界恰好追上慢边界，
//     扇形宽度 = 2π -> 覆盖整圈 -> 阴影消失；
//   · 整个过程时长 = 该花瓣的 reload 秒数（type.spd），装填完成后才会生成花瓣实体。
// 实现：每帧把装填进度写进 canvas 状态并重绘那一张卡（按进度取 key 去重，没变就不重绘）。
_reloadTick(dt) {
  const g = window.__game;
  const p = g && g.player;
  const row = this.refs.slotRow;
  if (!p || !row || !p.reload) return;
  const n = Math.min(row.children.length, p.slots.length);
  for (let i = 0; i < n; i++) {
    const cv = row.children[i].querySelector('.card');
    if (!cv || !cv._card) continue;
    // —— reload 扇形阴影进度 ——
    // 玩家死亡后 reload 计时冻结（update 早退不再推进），若仍按 active 绘制，
    // 扇形会停在死前那半截进度 —— 表现为"卡面上停着的加载特效"。
    // 死亡期间一律按未激活处理：扇形阴影消失，统一由 hpShadow 爬到全阴影接管。
    const r = p.reload[i];
    // hold（Honey 等"放置后等实体死亡才重装填"）：卡面不显示装填扇形，只显示实体血量水缸阴影，
    // 因此不算"进行中"——否则 honey 卡面会被当成在装填、hpShadow 被强行归零（水桶特效不显示）。
    const active = !p.dead && !!(r && !r.hold && r.dur > 0 && r.age < r.dur);
    // —— 花瓣血量阴影（"水缸"）——目标值即时生效，不做过渡：
    // 阴影与 reload 阴影同色同级，状态切换无需动画；
    // 指数平滑会让花瓣死亡瞬间的 hp 阴影与 reload 扇形短暂叠加（两层叠加变深）。
    //   · 玩家死亡          -> 全 1：所有卡【快速平滑】过渡到 reload 前的全阴影
    //                          状态（reload 待命），重生后统一重新装填
    //   · reload 阴影进行中 -> 0（视觉全部交给扇形阴影，绝不叠加）
    //   · 有花瓣实体        -> 1 - hp/maxHp（归零即整块全阴影，无缝接 reload 起始）
    //   · 无实体（装填中）  -> 0
    const card = p.slots[i];
    const isAcc = !!(card && card.type && card.type.accessory);
    // 装备型饰品（Third Eye 等）：没有经典 reload 扇形，取而代之的是
    // "整块暗灰 -> 快速渐淡变亮"—— 直接把水缸阴影从 1 平滑放掉，复用同一套渲染。
    // 只在同一格换了新卡时重置一次，之后的每一帧由下面的平滑衰减自然淡出。
    if (isAcc && cv._accCard !== card) { cv._accCard = card; cv._hpShadowSm = 1; }
    // 不可堆叠花瓣的重复件：恒定暗灰"未装填"态（不参与轨道、不产生实体）
    const inactive = !!(p.slotActive && p.slotActive[i] === false);
    let hpTarget = 0;
    if (p.dead) {
      hpTarget = 1;
    } else if (inactive) {
      hpTarget = 1;
    } else if (!active) {
      // 水位 = 1 - 存活实体血量总和 / 【卡面总 hp】。
      // 一张卡可能对应多个独立实体（Light 的每个光点，各自占卡面 hp 的 1/N）：
      // 死掉的光点不计血量，装填好一个就回涨 1/N。
      const arr = p.petals ? p.petals.filter((x) => x.slotIndex === i) : null;
      if (arr && arr.length) {
        const card = p.slots[i];
        // 卡面总 hp：走显示口径（合并显示的花瓣按合计算分母，见 petalDisplayStats）
        const st = (typeof petalDisplayStats === 'function' && card)
          ? petalDisplayStats(card.type, card.rarity)
          : ((typeof petalStatsFor === 'function' && card) ? petalStatsFor(card.type, card.rarity) : null);
        const total = (st && st.hp > 0) ? st.hp : arr.reduce((s, b) => s + b.maxHp, 0);
        let hpSum = 0;
        for (const b of arr) if (!b.dead) hpSum += Math.max(0, b.hp);
        if (total > 0) hpTarget = 1 - Math.max(0, Math.min(1, hpSum / total));
      }
    }
    // —— 平滑过渡（上升/下降都要能感知）——
    // 统一用指数逼近：cur += (target - cur) * (1 - e^(-dt/τ))，帧率无关；
    // τ ≈ 0.25s 让"掉血变深 / 回血变浅"都看得见，而不是瞬间跳变。
    // reload 扇形激活期间血量阴影直接归零：扇形本身代表进度，
    // 两层 0.5 alpha 叠加会变深。
    let cur;
    const prev = (cv._hpShadowSm != null) ? cv._hpShadowSm : hpTarget;
    if (active) {
      cur = 0;
    } else {
      const d = Math.max(0, Math.min(0.1, dt || 0.016));
      const k = 1 - Math.exp(-d / 0.25);      // τ = 0.25s
      cur = prev + (hpTarget - prev) * k;
      if (Math.abs(hpTarget - cur) < 0.002) cur = hpTarget;   // 收敛后吸附，避免长期重绘
    }
    cv._hpShadowSm = cur;
    // 合并去重 key：reload 进度或阴影值任一变化才重绘那一张卡
    const key = (active ? (r.age / r.dur).toFixed(4) : '') + '|' + cur.toFixed(3);
    if (cv._rlKey === key) continue;        // 都没变：不重绘
    cv._rlKey = key;
    cv._card.reload = active ? r : null;
    cv._card.hpShadow = cur;
    CardRenderer.paintCard(cv);
  }
},

// 拾取落槽动画：卡牌凭空出现在槽里 -> "快速渐大"（0.22s，0.55 -> 1.06 -> 1）。
// 与飞入动画区分开：这里没有位移，只有缩放 + 淡入。
popSlot(row, index) {
  const host = (row === 'subslot') ? this.refs.subRow : this.refs.slotRow;
  const cell = host && host.children ? host.children[index] : null;
  const el = cell && (cell.querySelector('.qinner') || cell.querySelector('.card'));
  if (!el) return;
  el.classList.remove('slot-pop');
  void el.offsetWidth;          // 强制重排，保证连续拾取也能重播
  el.classList.add('slot-pop');
  setTimeout(() => el.classList.remove('slot-pop'), 280);
},

// 装填计时的暂停/恢复：卡牌"换上来"的动画（互换翻转 / 飞入卡槽）播放期间必须暂停，
// 等动画完全结束、卡牌已经落在卡槽里，才开始结算冷却并播放阴影动画（用户要求）。
_holdReload(i) {
  const p = window.__game && window.__game.player;
  if (p && p.reload) p.reloadHold[i] = true;
},

_releaseReload(i) {
  const p = window.__game && window.__game.player;
  if (p && p.reload) p.reloadHold[i] = false;
}};

Object.assign(UI, StatusUI);
