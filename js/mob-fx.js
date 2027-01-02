// ============================================================================
// 生物通用特性引擎（MobFX）
//
// 与 PetalFX（花瓣能力引擎）完全对称：
//   PetalFX 决定"花瓣能做什么"，MobFX 决定"生物能做什么"。
//
// 【为什么必须有它】
// 新增一种生物特性（目前是大招）天然横跨 4 个层：
//   引擎调度 js/ai.js  /  实体状态 js/sim/mob.js  /
//   场地产出 js/net/server.js  /  客户端表现 js/game.js
// 之前每一层都写死了蜘蛛的参数（圈数 / 步态速率 / 网半径倍数），于是：
//   · 加第二个物种的大招要同时改 4 个文件；
//   · 漏掉一层就是"服务端招放出来了、客户端毫无反应"这类半截 bug。
// 现在：物种只在 MobFX.register('slug', {...}) 里【声明】一次，四层全部改成"向 MobFX 问"。
//       新增物种的大招 = 加一条 register，不动任何一层。
//
// 【声明格式】
//   MobFX.register('spider', {
//     ultimate: {
//       minRarity: 'super',            // 稀有度门槛（Super 及以上才有大招）
//       cooldownTicks: [1000, 1500],   // 冷却区间（1 秒 = 25 tick → 40~60 秒）
//       duration: 4.5,                 // 大招时长（秒）
//       hold: true,                    // 大招期间定在原地（且不参与推挤）
//       spin: { rate: 4.18879 },       // 自转角速度（rad/s，3 秒 2 圈 = TAU×2/3）
//       gaitRate: 8,                   // 大招期间补步态（它不走位，腿要摆动就得补）
//       field: { kind: 'web', mul: 2 }  // 结束产出：一张 2 倍半径的蛛网
//     }
//   });
//
// 引擎【不认识】具体物种，也不认识具体场地实体：
//   · 场地实体种类也走注册（MobFX.registerField('web', {...})），
//     服务器只提供"怎么造"的原语（ctx），知识留在引擎里。
//   · 想加新物种 / 新场地种类，都只是加一条 register。
// ============================================================================

// ---- Hornet 尾针挂点常量（素材 11.svg）----
// 飞针画的是花瓣 9 的素材："底边中点 -> 尖端"的长度归一化到它自己的素材窗口 = 0.8223。
// 尾针绘制尺寸按它换算：size = 尾针长度 / (MISSILE_DART_LEN × 素材窗口单位)，
// 于是画出来的飞针和贴图里那截尾针【一样长】。
const MISSILE_DART_LEN = 0.82230;
// Wasp 尾针（56.svg 独有的三角形）：单独拆成 mob56_sting 素材绘制；
// 窗口口径与花瓣实体一致（Basic 内容包围盒 32.858），尖端角相对窗口中心。
const STING_ART_REF = 32.858;
// Wasp 曲线导弹参数（用户口径：原摆动频率 3.0 → 0.2x = 0.6；原速度 2.0× → 0.7x = 1.4×）
const WASP_MISSILE_SPEED_K = 1.4;
const WASP_CURVE_AMP = 0.85;
const WASP_CURVE_FREQ = 0.6;
// SpriteStore 裁剪比例尚未标定时的兜底（与 _cropRatio 的标定值一致）
const HORNET_TAIL_CROP_FALLBACK = 0.99602;
// 素材解析失败时的兜底挂点 —— 与 11.svg 解析出来的【同一组数】：
//   dx=dy=(85.49−55)/(0.99602×110)=0.2783、axis=45°、size=23.833/(0.99602×110)/0.8223=0.2645。
// 这样无论素材何时就绪，第一枚与之后每一枚尾针的位置/大小都完全一致
//（旧兜底是 0.45/0/0.3，和解析值差了 60%，表现为"发射一次后新针变小又跑位"）。
const HORNET_TAIL_FALLBACK = { dx: 0.27829, dy: 0.27829, axis: Math.PI / 4, size: 0.26454 };
// Wasp 尾针（56.svg 前两条 path）的实测几何兜底 —— 与 prepareAssets 解析出来的一致：
// 并集包围盒 69.675..99.604 × 69.674..99.605、中心 (84.6395, 84.6395)、
// 边长 side = max(32.858, 29.929, 29.931) = 32.858、尖端 (96.896, 96.896) → tipAngle = π/4。
// 服务端（无 DOM，不跑 prepareAssets）与首帧都靠它拿到与客户端一致的挂点/碰撞尺寸。
const WASP_TAIL_FALLBACK = {
  dx: 0.32392, dy: 0.33583, axis: Math.PI / 4, tipAngle: Math.PI / 4,
  size: 0.35910, artKey: 'mob56_sting'
};

const MobFX = {
  defs: {},        // slug -> 物种特性声明
  fields: {},      // kind -> 场地实体种类（怎么造）
  hornetTail: HORNET_TAIL_FALLBACK,
  waspTail: WASP_TAIL_FALLBACK,
  _projectileSeq: 1,

  async prepareAssets() {
    // 已就绪且 hornetTail 已有值，无需重复
    if (this._assetsReady && this.hornetTail) return true;
    // 先设兜底：确保即使下面精确解析失败，尾针也能显示（不缺失、不全透明）
    this._assetsReady = true;
    this.hornetTail = this.hornetTail || HORNET_TAIL_FALLBACK;
    // fetch 必须自带超时：Loading 现在会等 prepareAssets 真正跑完，不能让一次卡住的请求挂死蒙版。
    const fetchText = async (url, ms = 10000) => {
      const ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      const timer = ctl ? setTimeout(() => ctl.abort(), ms) : 0;
      try {
        const r = await fetch(url, ctl ? { signal: ctl.signal } : undefined);
        return r.ok ? await r.text() : null;
      } catch (e) { return null; }
      finally { if (timer) clearTimeout(timer); }
    };
    // SVG path 的 M/L/H/V 顶点解析（11.svg 与 56.svg 的尾针三角形共用）：
    // 必须放在外层 try 之前 —— 之前它定义在 hornet 的内层 try 里，
    // 56.svg 的解析块引用不到（ReferenceError 被 catch 吞掉），导致
    // mob56_sting / mob56_empty 从未生成（Wasp 退回花瓣 9 飞针 + 整张 56 贴图）。
    const svgPathPoints = (d) => {
      const out = [];
      const re = /([MmLlHhVv])\s*([-\d.eE+\s]*)/g;
      let m, x = 0, y = 0;
      while ((m = re.exec(d || ''))) {
        const c = m[1];
        const a = (m[2].match(/-?\d*\.?\d+(?:[eE][-+]?\d+)?/g) || []).map(Number);
        if (c === 'M' || c === 'm') {
          for (let i = 0; i + 1 < a.length; i += 2) {
            if (c === 'M') { x = a[i]; y = a[i + 1]; } else { x += a[i]; y += a[i + 1]; }
            out.push([x, y]);                       // 每一对坐标都入队（三角形 3 个顶点都要）
          }
        } else if (c === 'L' || c === 'l') {
          for (let i = 0; i + 1 < a.length; i += 2) {
            if (c === 'L') { x = a[i]; y = a[i + 1]; } else { x += a[i]; y += a[i + 1]; }
            out.push([x, y]);
          }
        } else if (c === 'H' || c === 'h') {
          for (const v of a) { x = (c === 'H') ? v : x + v; out.push([x, y]); }
        } else {
          for (const v of a) { y = (c === 'V') ? v : y + v; out.push([x, y]); }
        }
      }
      return out;
    };
    try {
    const raw = await fetchText('assets/mobs/11.svg?v=' + ASSET_VER);
    if (!raw) throw new Error('Hornet SVG load failed');
    // 11.svg 顶部有一段注释，解析前先剥掉
    let source = raw;
    const cmt = source.indexOf('-->');
    if (source.trim().startsWith('<!--') && cmt >= 0) source = source.slice(cmt + 3).trim();
    const parser = new DOMParser();
    const doc = parser.parseFromString(source, 'image/svg+xml');
    const root = doc.documentElement;
    const group = root.querySelector('g');
    const paths = group ? Array.from(group.children).filter((node) => node.localName === 'path') : [];
    if (!group || paths.length < 2) throw new Error('Hornet tail paths not found');
    // 【关键】去掉尾针后必须保持【原裁剪窗口不变】，否则 11_empty 会按更小的内容框
    // 重新居中 —— 本体被放大、而尾针位置还按原图算，两者坐标系错位
    //（表现就是"尾针偏后 / 偏内"）。这里补一个不可见矩形占住原内容框。
    const measure = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    measure.setAttribute('viewBox', root.getAttribute('viewBox') || '0 0 110 110');
    measure.setAttribute('width', '200'); measure.setAttribute('height', '200');
    measure.style.cssText = 'position:absolute;left:-9999px;top:0';
    measure.appendChild(document.importNode(root, true));
    document.body.appendChild(measure);
    let bb = null;
    let tailBox = null;
    try {
      const b = measure.lastElementChild.getBBox();
      bb = { x: b.x, y: b.y, w: b.width, h: b.height };
      // 尾针 = 【第 1 个 path】那枚三角形（"M96.896 96.896 84.64 75.447l-9.193 9.193z"）：
      //   尖端 P0（离贴图中心最远的点）+ 底边两点 P1/P2。
      // 第 2 个 path 是同一位置的描边细节（形状更大），不能与三角形合并求包围盒，
      // 否则中心被带偏、挂点与尺寸都会错。直接解析三角形的三个顶点：
      //   · 挂点（针与身体相连处）= 底边中点
      //   · 轴向 = 挂点 -> 尖端
      //   · 长度 = |尖端 - 挂点|（导弹本体的可见长度）
      const ps = measure.lastElementChild.querySelectorAll('path');
      const tri = (ps[0] ? svgPathPoints(ps[0].getAttribute('d') || '') : []);
      if (tri.length >= 3) {
        const ccx0 = bb ? (bb.x + bb.w / 2) : 55, ccy0 = bb ? (bb.y + bb.h / 2) : 55;
        let tip = tri[0], bestD = -1;
        for (const q of tri) {
          const d = Math.hypot(q[0] - ccx0, q[1] - ccy0);
          if (d > bestD) { bestD = d; tip = q; }
        }
        const rest = tri.filter((q) => q !== tip);
        const m0 = rest[0], m1 = rest[1] || rest[0];
        const mx = (m0[0] + m1[0]) / 2, my = (m0[1] + m1[1]) / 2;   // 底边中点 = 与身体的连接面
        // 尾针的【可见分块】= 第 1 个 path（实心三角）+ 第 2 个 path（同一位置的描边细节）。
        // 挂点取并集包围盒的中心：只取三角形会让挂点偏向三角形的重心。
        let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
        for (const node of [ps[0], ps[1]]) {
          if (!node || !node.getBBox) continue;
          const q = node.getBBox();
          bx0 = Math.min(bx0, q.x); by0 = Math.min(by0, q.y);
          bx1 = Math.max(bx1, q.x + q.width); by1 = Math.max(by1, q.y + q.height);
        }
        if (!(bx1 > bx0)) { bx0 = Math.min(tip[0], m0[0], m1[0]); bx1 = Math.max(tip[0], m0[0], m1[0]); }
        if (!(by1 > by0)) { by0 = Math.min(tip[1], m0[1], m1[1]); by1 = Math.max(tip[1], m0[1], m1[1]); }
        tailBox = {
          cx: (bx0 + bx1) / 2, cy: (by0 + by1) / 2,
          tipX: tip[0], tipY: tip[1],
          baseX: mx, baseY: my,
          len: Math.hypot(tip[0] - mx, tip[1] - my)
        };
      }
    } catch (e) { bb = null; }
    measure.remove();
    if (bb && tailBox) {
      // 【坐标口径】必须是 drawMob 的【固定比例裁剪框】(cropRatio × viewBox)，不是内容包围盒：
      // drawSize 对应的就是那个裁剪框。用内容包围盒归一化会把挂点放大 20%+，
      // 尾针看起来就"飘在身体外面"（旧版就是这个 bug）。
      const vbArr = (root.getAttribute('viewBox') || '0 0 110 110')
        .trim().split(/[\s,]+/).map(Number);
      const vbW = vbArr[2] || 110, vbH = vbArr[3] || 110;
      const vbCx = (vbArr[0] || 0) + vbW / 2, vbCy = (vbArr[1] || 0) + vbH / 2;
      const ratio = (typeof SpriteStore !== 'undefined' && SpriteStore._cropRatio)
        ? (SpriteStore._cropRatio() || HORNET_TAIL_CROP_FALLBACK)
        : HORNET_TAIL_CROP_FALLBACK;
      const drawWin = ratio * vbW;               // 1 × drawSize 对应的素材单位
      // 挂点 = "贴图中心 -> 尾针中心"（按向量记录，绘制时随精灵旋转）
      const dx = (tailBox.cx - vbCx) / drawWin;
      const dy = (tailBox.cy - vbCy) / drawWin;
      // 尺寸：让画出来的飞针和贴图里的尾针【一样长】。
      // 飞针素材（花瓣 9）里"底边中点 -> 尖端"的长度 = MISSILE_DART_LEN（归一化到它自己的窗口），
      // 所以 size = 尾针长度 / (MISSILE_DART_LEN × 窗口单位)。
      const size = (tailBox.len / drawWin) / MISSILE_DART_LEN;
      this.hornetTail = {
        dx, dy,
        axis: Math.atan2(tailBox.tipY - tailBox.baseY, tailBox.tipX - tailBox.baseX),
        size
      };
    }
    // 素材解析失败时给一个兜底向量：与上面解析出来的【同一组数】，
    // 这样无论素材早晚就绪，第一枚与之后每一枚尾针的位置/大小都完全一致。
    if (!this.hornetTail) {
      this.hornetTail = {
        dx: HORNET_TAIL_FALLBACK.dx, dy: HORNET_TAIL_FALLBACK.dy,
        axis: HORNET_TAIL_FALLBACK.axis, size: HORNET_TAIL_FALLBACK.size
      };
    }

    const emptyRoot = root.cloneNode(true);
    const emptyGroup = emptyRoot.querySelector('g');
    Array.from(emptyGroup.children).filter((node) => node.localName === 'path').slice(0, 2)
      .forEach((node) => node.remove());
    if (bb) {
      const keep = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      keep.setAttribute('x', bb.x); keep.setAttribute('y', bb.y);
      keep.setAttribute('width', bb.w); keep.setAttribute('height', bb.h);
      keep.setAttribute('fill', 'none'); keep.setAttribute('stroke', 'none');
      emptyGroup.appendChild(keep);
    }
    const serialize = (node) => 'data:image/svg+xml,' + encodeURIComponent(new XMLSerializer().serializeToString(node));
    // 派生素材必须等真正解码好：否则 Hornet 首帧会退回整张贴图（尾针显示两遍）。
    await SpriteStore.load('mob11_empty', serialize(emptyRoot));
    // Wasp（56.svg）：同样拆出尾针（前两条 path）→ 56_empty + waspTail 几何
    try {
      const raw56 = await fetchText('assets/mobs/56.svg?v=' + ASSET_VER);
      if (raw56) {
        let src56 = raw56;
        const c56 = src56.indexOf('-->');
        if (src56.trim().startsWith('<!--') && c56 >= 0) src56 = src56.slice(c56 + 3).trim();
        const doc56 = parser.parseFromString(src56, 'image/svg+xml');
        const root56 = doc56.documentElement;
        const g56 = root56.querySelector('g');
        const ps56 = g56 ? Array.from(g56.children).filter((n) => n.localName === 'path') : [];
        if (g56 && ps56.length >= 2) {
          const m56 = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
          m56.setAttribute('viewBox', root56.getAttribute('viewBox') || '0 0 110 110');
          m56.setAttribute('width', '200'); m56.setAttribute('height', '200');
          m56.style.cssText = 'position:absolute;left:-9999px;top:0';
          m56.appendChild(document.importNode(root56, true));
          document.body.appendChild(m56);
          const ps56b = Array.from(m56.lastElementChild.querySelectorAll('path'));
          // 全图并集包围盒（含尾针）：只作为 56_empty 的不可见占位矩形，保持与原图相同的裁剪/居中口径
          let bb56 = null;
          {
            let ux0 = Infinity, uy0 = Infinity, ux1 = -Infinity, uy1 = -Infinity;
            for (const node of ps56b) {
              if (!node.getBBox) continue;
              const q = node.getBBox();
              ux0 = Math.min(ux0, q.x); uy0 = Math.min(uy0, q.y);
              ux1 = Math.max(ux1, q.x + q.width); uy1 = Math.max(uy1, q.y + q.height);
            }
            if (isFinite(ux0) && ux1 > ux0) bb56 = { x: ux0, y: uy0, w: ux1 - ux0, h: uy1 - uy0 };
          }
          // 尾针并集包围盒（前两条 path：实心三角 + 同位置圆角描边）
          let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
          for (const node of [ps56b[0], ps56b[1]]) {
            if (!node || !node.getBBox) continue;
            const q = node.getBBox();
            bx0 = Math.min(bx0, q.x); by0 = Math.min(by0, q.y);
            bx1 = Math.max(bx1, q.x + q.width); by1 = Math.max(by1, q.y + q.height);
          }
          const tri56 = ps56b[0] ? svgPathPoints(ps56b[0].getAttribute('d') || '') : [];
          let tip56 = null, base56 = null;
          if (tri56.length >= 3) {
            const ccx = bb56 ? bb56.x + bb56.w / 2 : 55, ccy = bb56 ? bb56.y + bb56.h / 2 : 55;
            let bestD = -1;
            for (const q of tri56) { const d = Math.hypot(q[0] - ccx, q[1] - ccy); if (d > bestD) { bestD = d; tip56 = q; } }
            const rest = tri56.filter((q) => q !== tip56);
            base56 = [(rest[0][0] + (rest[1] || rest[0])[0]) / 2, (rest[0][1] + (rest[1] || rest[0])[1]) / 2];
          }
          m56.remove();
          if (tip56 && base56 && isFinite(bx0)) {
            const vb56 = (root56.getAttribute('viewBox') || '0 0 110 110').trim().split(/[\s,]+/).map(Number);
            const vbW56 = vb56[2] || 110, vbH56 = vb56[3] || 110;
            const vbCx56 = (vb56[0] || 0) + vbW56 / 2, vbCy56 = (vb56[1] || 0) + vbH56 / 2;
            const ratio56 = (typeof SpriteStore !== 'undefined' && SpriteStore._cropRatio)
              ? (SpriteStore._cropRatio() || HORNET_TAIL_CROP_FALLBACK) : HORNET_TAIL_CROP_FALLBACK;
            const drawWin56 = ratio56 * vbW56;
            const cx56 = (bx0 + bx1) / 2, cy56 = (by0 + by1) / 2;
            const bw56 = bx1 - bx0, bh56 = by1 - by0;
            const side56 = Math.max(STING_ART_REF, bw56, bh56);
            const tailLen56 = Math.hypot(tip56[0] - base56[0], tip56[1] - base56[1]);
            // 尾针独立素材的尖端方向 = 并集包围盒中心 -> 三角尖端（与本体里那截尾针同姿态）
            const tipAng56 = Math.atan2(tip56[1] - cy56, tip56[0] - cx56);
            this.waspTail = {
              dx: (cx56 - vbCx56) / drawWin56,
              dy: (cy56 - vbCy56) / drawWin56,
              axis: tipAng56,
              tipAngle: tipAng56,
              // 独立素材按 side56 正方形窗口绘制；size = 窗口边长 / 本体窗口边长（同像素/素材单位比例）
              size: (tailLen56 / drawWin56) / (tailLen56 / side56),
              artKey: 'mob56_sting'
            };
            // 独立尾针素材：只保留前两条 path（#333 实心三角 + 同位置圆角描边），
            // viewBox 改成以并集包围盒中心、边长 side56 的正方形，绘制时中心/尺寸与本体尾针一致。
            const sting56 = root56.cloneNode(true);
            const sg56 = sting56.querySelector('g');
            if (sg56) {
              Array.from(sg56.children).filter((n) => n.localName === 'path').slice(2).forEach((n) => n.remove());
            }
            sting56.setAttribute('viewBox',
              (cx56 - side56 / 2) + ' ' + (cy56 - side56 / 2) + ' ' + side56 + ' ' + side56);
            await SpriteStore.load('mob56_sting', serialize(sting56));
          }
          const empty56 = root56.cloneNode(true);
          const eg56 = empty56.querySelector('g');
          Array.from(eg56.children).filter((n) => n.localName === 'path').slice(0, 2).forEach((n) => n.remove());
          if (bb56) {
            const keep = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
            keep.setAttribute('x', bb56.x); keep.setAttribute('y', bb56.y);
            keep.setAttribute('width', bb56.w); keep.setAttribute('height', bb56.h);
            keep.setAttribute('fill', 'none'); keep.setAttribute('stroke', 'none');
            eg56.appendChild(keep);
          }
          await SpriteStore.load('mob56_empty', serialize(empty56));
        }
      }
    } catch (e) { console.warn('[MobFX] wasp 56.svg split failed:', e); }
    if (!this.waspTail) {
      this.waspTail = WASP_TAIL_FALLBACK;
    }
    // Bumble Bee 尾部产出的 Pollen 走【生物实体】链路（有碰撞箱/红闪/退场/F3），
    // 所以要把 Pollen 花瓣的素材也注册进 SpriteStore 的 mob 键空间，否则它既画不出来、
    // 也提取不到轮廓（mobHitTest 直接返回 null -> 打不到玩家、花瓣也打不到它）。
    const pollen = (typeof PETAL_TYPES !== 'undefined')
      ? petalTypeOf('pollen') : null;
    if (pollen && pollen.svg != null) {
      await SpriteStore.load('mobpollen', 'assets/petals/' + pollen.svg + '.svg?v=' + ASSET_VER);
    }
    // Wax 等落位实体的素材需要预热：artCanvas 异步构建期间返回 null，
    // 预热可保证首次绘制即可显示。
    // 【碰撞箱只算身体】Hornet(11) / Bumble Bee(27)：把触角（stroke path）从素材里删掉，
    // 生成一份"只有中间椭圆身体"的素材，碰撞轮廓改用它 —— 触角不该撑大碰撞箱。
    for (const id of ['11', '27']) {
      try {
        const txt = await fetchText('assets/mobs/' + id + '.svg?v=' + ASSET_VER);
        if (!txt) continue;
        let src = txt;
        const close = src.indexOf('-->');
        if (src.trim().startsWith('<!--') && close >= 0) src = src.slice(close + 3).trim();
        const doc2 = parser.parseFromString(src, 'image/svg+xml');
        const root2 = doc2.documentElement;
        const g2 = root2.querySelector('g') || root2;
        // 身体的【填充路径】集合：用来区分"触角/腿"和"身体自己的描边"——
        // 两者都是 fill="none" + stroke，唯一的区别是后者的 d 与某条身体路径完全相同。
        // 旧规则把所有 fill="none" 的描边一律当触角删掉，于是蜜蜂身体那圈 4.167 宽的
        // 描边被一起删了 —— 碰撞箱比画面小一圈（用户口径："忽略了描边"）。
        // 尾针 = fill #333 且紧贴右下角（Hornet / Bee 的尾刺，x/y 都 > 70）。
        // 它和它的描边都不属于身体，也不能进 bodyDs（否则它的描边会被当成"身体描边"留下）。
        const isTail = (node) => node.getAttribute('fill') === '#333'
          && /^M9[0-9.]+\s+9[0-9.]+/.test((node.getAttribute('d') || '').trim());
        const bodyDs = new Set();
        for (const node of Array.from(g2.children)) {
          if (node.localName !== 'path' || isTail(node)) continue;
          const f = node.getAttribute('fill');
          if (f && f !== 'none') bodyDs.add((node.getAttribute('d') || '').trim());
        }
        let removed = 0;
        for (const node of Array.from(g2.children)) {
          if (node.localName !== 'path') continue;
          const d = node.getAttribute('d') || '';
          // 身体描边：d 与身体填充路径一致 -> 保留（它才是画面最外沿）
          const isBodyOutline = node.getAttribute('fill') === 'none'
            && bodyDs.has(d.trim());
          // 触角 = 没有 fill（fill="none"）+ 有 stroke 的细线（且不是身体描边）
          const isAntenna = node.getAttribute('stroke') && node.getAttribute('fill') === 'none'
            && !isBodyOutline;
          if (isAntenna || isTail(node)) { node.remove(); removed++; }
        }
        if (removed > 0) {
          // 与 11_empty 同理：补一个不可见矩形占住原内容框，
          // 保证"碰撞素材"和"本体素材"用【同一个裁剪窗口】——
          // 否则碰撞轮廓会按更小的框重新居中，半径偏大、与画面对不上。
          const wrap = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
          wrap.setAttribute('viewBox', root2.getAttribute('viewBox') || '0 0 110 110');
          wrap.setAttribute('width', '200'); wrap.setAttribute('height', '200');
          wrap.style.cssText = 'position:absolute;left:-9999px;top:0';
          const probe = document.importNode(root2, true);
          wrap.appendChild(probe);
          document.body.appendChild(wrap);
          let bb2 = null;
          try {
            const b2 = probe.getBBox();
            bb2 = { x: b2.x, y: b2.y, w: b2.width, h: b2.height };
          } catch (e) { bb2 = null; }
          wrap.remove();
          if (bb2) {
            const keep2 = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
            keep2.setAttribute('x', bb2.x); keep2.setAttribute('y', bb2.y);
            keep2.setAttribute('width', bb2.w); keep2.setAttribute('height', bb2.h);
            keep2.setAttribute('fill', 'none'); keep2.setAttribute('stroke', 'none');
            g2.appendChild(keep2);
          }
          await SpriteStore.load('mob' + id + '_body',
            'data:image/svg+xml,' + encodeURIComponent(new XMLSerializer().serializeToString(root2)));
        }
      } catch (e) { /* 失败就退回整张图，不影响游戏 */ }
    }
    // 尾针位置只用 11.svg 的向量（hornetTail.dx/dy/axis），
    // 不再需要 9.svg 的"尖端超出量"—— 那层补偿已被证明会把尾针推进身体。

    const wax = (typeof PETAL_TYPES !== 'undefined')
      ? petalTypeOf('wax') : null;
    if (wax && wax.svg != null && typeof CardRenderer !== 'undefined') {
      CardRenderer.artCanvas(wax.svg, 128);
    }
    this._assetsReady = true;
    return true;
    } catch (e) {
      console.warn('[MobFX] prepareAssets failed, using fallback hornetTail:', e);
      this.hornetTail = this.hornetTail || HORNET_TAIL_FALLBACK;
      this._assetsReady = true;
    }
    return true;
  },

  // ---------------- 注册 ----------------
  register(slug, def) {
    this.defs[slug] = def || {};
    return this.defs[slug];
  },

  // 取某个射击型生物（Hornet/Wasp）的尾针挂点几何
  tailOf(mob) {
    const def = this.defOf(mob);
    return (def && def.tailKey === 'wasp') ? this.waspTail : this.hornetTail;
  },
  // 尾针素材/尖端角/碰撞箱按投射物种类区分（Hornet=花瓣 9 飞针；Wasp=56.svg 独有的三角形）
  missileTipAngle(kind) {
    if (kind === 'wasp') return (this.waspTail && this.waspTail.tipAngle != null) ? this.waspTail.tipAngle : WASP_TAIL_FALLBACK.tipAngle;
    return MISSILE_TIP_ANGLE;
  },
  missileCrbId(kind) { return (kind === 'wasp') ? '56_missile' : '11_missile'; },

  createMissile(mob) {
    const stats = (mob.type.rarityStats && mob.type.rarityStats[mob.rarity]) || {};
    const mTypes = ((typeof combatTypeActive === 'function' && combatTypeActive(mob.rarity)) && stats.types) ? stats.types : {};
    const def = this.defOf(mob) || {};
    const kind = def.projKind || 'hornet';
    const tail = this.tailOf(mob) || this.hornetTail;
    // 尾针也是实体：碰撞箱来自硬编码 .crb（Hornet=11_missile / Wasp=56_missile 独有三角形），
    // 走与生物/花瓣完全相同的 shape/collSize 接口，F3 才能画出一致的轮廓。
    const crb = (typeof CRB !== 'undefined' && CRB.get) ? CRB.get(this.missileCrbId(kind)) : null;
    const missile = {
      shape: crb || null,
      collSize: crb ? (mob.drawSize * (tail ? tail.size : 0.3)) : 0,
      artRot: 0,
      kind,
      id: mob.netId + ':missile:' + (this._projectileSeq++),
      parentId: mob.netId, x: mob.x, y: mob.y, facing: mob.facing + Math.PI,
      vx: 0, vy: 0, hp: stats.missileHp || 1, maxHp: stats.missileHp || 1,
      dmg: stats.missileDmg || 0, armor: mob.armor, life: stats.missileDur || 2,
      dmgType: mTypes.missileDmg || mTypes.dmg || 'normal',
      hpType: mTypes.missileHp || 'normal',
      flight: false, dead: false,
      radius: mob.drawSize * 0.12,
      // 视觉尺寸随【母体稀有度】固定：发射前挂在尾巴上、发射后在飞，都是同一个实体。
      drawSize: tail ? mob.drawSize * tail.size : mob.drawSize * 0.3
    };
    // 尾针也是完整实体：出场/退场/红闪统一由引擎维护。
    EntityFX.spawn(missile, 'projectile');
    return missile;
  },

  initMob(mob) {
    const def = this.defOf(mob);
    if (def && def.init) def.init(mob);
  },

  // 尾针受击唯一入口：发射前后是同一个实体对象（只切 flight 标记），
  // 挂载态与飞行态都必须能被打到。
  hurtStinger(mob, missile, damage) {
    if (!missile || missile.dead || missile.exiting || !(damage > 0)) return 0;
    const applied = Math.min(damage, missile.hp);
    missile.hp -= applied;
    EntityFX.hurt(missile);                 // 统一红闪时长/强度
    if (missile.hp <= 0) {
      missile.hp = 0;
      missile.dead = true;
      EntityFX.despawn(missile);
      const st = mob && mob.hornet;
      if (st) {
        if (st.missile === missile) st.missile = null;
        st.reloadT = 0;
      }
      if (mob && mob.ai) mob.ai.hornetMode = 'reload';
    }
    return applied;
  },

  // 尾针在【世界坐标】里的位置与朝向（唯一来源：绘制 / 服务端 tick / F3 全用它）。
  // 做法：把素材里"贴图中心 -> 尾针中心"这个【向量】按精灵自身的旋转角旋转。
  //   · 精灵旋转角 = facing + artRot（与 drawMob 画本体时完全同一个角）
  //   · 于是尾针落在素材画的那个位置；头朝上时该向量恰好指向正下方，
  //     横向分量为 0 —— 不存在"横向偏移"这个参数，也就不会再偏。
  //   · 朝向 = 同一旋转角 + 素材里尾针的中轴角。
  hornetTailPoint(mob, size) {
    const ht = this.tailOf(mob) || this.hornetTail;
    const rot = mob.facing + (mob.artRot || 0);
    const c = Math.cos(rot), s = Math.sin(rot);
    const lx = (ht ? ht.dx : 0) * mob.drawSize;
    const ly = (ht ? ht.dy : 0) * mob.drawSize;
    return {
      x: mob.x + lx * c - ly * s,
      y: mob.y + lx * s + ly * c,
      a: rot + (ht ? ht.axis : 0),
      size
    };
  },

  registerField(kind, def) {
    this.fields[kind] = def || {};
    return this.fields[kind];
  },
  defOf(mob) {
    const slug = mob && mob.type && mob.type.slug;
    return (slug && this.defs[slug]) || null;
  },
  artSvgOf(mob) {
    const def = this.defOf(mob);
    if (!def) return null;
    if (def.artSvgOf) return def.artSvgOf(mob) || null;
    return def.artSvg || null;
  },
  facingLocked(mob) {
    const def = this.defOf(mob);
    return !!(def && def.facingLocked && def.facingLocked(mob));
  },

  stepMob(mob, dt, player) {
    const def = this.defOf(mob);
    return def && def.step ? def.step(mob, dt, player) : null;
  },

  tickMob(mob, dt, player) {
    const def = this.defOf(mob);
    if (def && def.tick) def.tick(mob, dt, player);
  },

  drawMob(ctx, mob) {
    const def = this.defOf(mob);
    if (def && def.draw) def.draw(ctx, mob, mob._drawScale || 1, mob._drawAlpha == null ? 1 : mob._drawAlpha);
  },

  // 物种自绘的【叠加层】：在实体本体画完之后调用（局部坐标，已含引擎的入场缩放/透明度）。
  // 与 draw 的区别：draw 在【身体之下】（Hornet 尾针挂在那儿），drawOver 在【身体之上】——
  // 兵蚁的翅膀/小牙要盖在身体上又要独立摆动，只能走这一层。引擎依旧不认识具体物种。
  drawOver(ctx, mob) {
    const def = this.defOf(mob);
    if (def && def.drawOver) def.drawOver.call(def, ctx, mob);
  },

  // 物种自绘【本体】（可选）：返回 true 表示已经画完，调用方不再画贴图。
  // 用于形状不能由素材决定的物种（Rock：圆周围随机波动的多边形）。
  drawBody(ctx, mob) {
    const def = this.defOf(mob);
    return !!(def && def.drawBody && def.drawBody(ctx, mob));
  },

  // 物种自绘本体对应的【碰撞外形】（可选）：返回归一化顶点（× collSize = 世界尺寸）。
  // 与 drawBody 同源：画出来是什么样，判定就是什么样（目前只有 Rock）。
  colliderPts(mob) {
    const def = this.defOf(mob);
    return (def && def.colliderPts) ? (def.colliderPts(mob) || null) : null;
  },

  drawMissile(ctx, missile, size, alpha) {
    if (!missile || (missile.dead && !missile.exiting)) return;
    MobFX.drawMissileAt(ctx, missile, missile.x, missile.y,
      missile.facing || 0, size, alpha);
  },

  // 在【指定位置/朝向】画一枚导弹（同一张素材、同一个尖端角）：
  //   · 挂载在尾巴上时用本体的姿态；
  //   · 飞出去后用实体自己的坐标与朝向。
  // 受伤红闪与其它实体同一套（红色蒙层），不再是"贴图不会闪"。
  drawMissileAt(ctx, missile, x, y, facing, size, parentAlpha) {
    if (!missile || (missile.dead && !missile.exiting)) return;
    // 【唯一实体引擎】入场 Q 弹、退场放大渐隐、红闪全部读导弹自己的状态：
    // 挂载态与飞行态是同一条曲线（装载好的新针会像其它实体一样弹出，不再"凭空出现"）。
    const fx = EntityFX.visual(missile);
    const a = (parentAlpha == null ? 1 : parentAlpha) * fx.alpha;
    const kind = missile.kind || 'hornet';
    const tip = this.missileTipAngle(kind);
    // 素材：Hornet = 花瓣 9 飞针；Wasp = 从 56.svg 拆出的独有三角形（mob56_sting）。
    // 两者绝不混用：Wasp 素材没就绪时画同形状的纯色三角兜底，不退回 Hornet 飞针。
    let art = null;
    if (kind === 'wasp') {
      const key = (this.waspTail && this.waspTail.artKey) || 'mob56_sting';
      art = (typeof SpriteStore !== 'undefined' && SpriteStore.artCanvas)
        ? SpriteStore.artCanvas(key, 128) : null;
      if (!art) {
        const crb = (typeof CRB !== 'undefined' && CRB.get) ? CRB.get('56_missile') : null;
        if (crb) {
          const sc = size * fx.scale;
          ctx.save();
          ctx.globalAlpha = a;
          ctx.translate(x, y);
          ctx.rotate(facing - tip);
          ctx.beginPath();
          crb.pts.forEach(([px, py], i) => { if (i === 0) ctx.moveTo(px * sc, py * sc); else ctx.lineTo(px * sc, py * sc); });
          ctx.closePath();
          ctx.fillStyle = '#333333';
          ctx.fill();
          ctx.restore();
        }
        return;
      }
    } else {
      art = CardRenderer.artImage('9') || CardRenderer.artCanvas('9', 128);
    }
    if (!art) return;
    // 尖端始终对准朝向（挂载/飞行同一条口径）；位置由素材实测的挂点决定。
    drawPetalArt(ctx, art, size * fx.scale, x, y, facing - tip, 1, a);
    // 红闪：【碰撞箱形状】—— 碰撞箱来自硬编码 CRB（Hornet=11_missile / Wasp=56_missile），
    // 归一化坐标以【素材窗口中心】为原点，所以必须套用与贴图完全相同的变换
    //（平移到 (x,y) → 旋转 facing - 尖端角 → 缩放 size）再填多边形。
    const hurtA = EntityFX.hurtAlpha(missile);
    if (hurtA > 0) {
      const crb = missile.shape
        || ((typeof CRB !== 'undefined' && CRB.get) ? CRB.get(this.missileCrbId(kind)) : null);
      const sc = (missile.collSize || size) * fx.scale;
      ctx.save();
      ctx.globalAlpha = a;
      ctx.translate(x, y);
      ctx.rotate(facing - tip);
      EntityFX.drawHurtShape(ctx, missile, 0, 0,
        (crb && crb.pts) || null, sc, size * 0.32 * fx.scale);
      ctx.restore();
    }
  },

  // ---------------- 大招：稀有度门槛 ----------------
  // 口径：只有 Super 及以上（Super / Eternal）稀有度才可能有大招。
  ultimateOf(mob) {
    const d = this.defOf(mob);
    const u = d && d.ultimate;
    if (!u) return null;
    const order = (typeof RARITY_ORDER !== 'undefined') ? RARITY_ORDER : null;
    if (!order) return null;
    const min = u.minRarity || 'super';
    const ri = order.indexOf(mob.rarity);
    const mi = order.indexOf(min);
    if (ri < 0 || mi < 0 || ri < mi) return null;
    return u;
  },

  // 冷却：按区间随机（单位 tick，1 tick = SNAP_DT 秒）
  _ultDelay(u) {
    const cd = (u && u.cooldownTicks) || MOB_ULT_COOLDOWN_TICKS;
    return rand(cd[0], cd[1]) * SNAP_DT;
  },

  // ---------------- 大招状态机（调度 + 通用表现）----------------
  // 返回 null = 本帧不接管（普通 AI 继续跑）；返回向量 = 大招接管中。
  stepUltimate(mob, dt) {
    const u = this.ultimateOf(mob);
    if (!u) return null;
    const ai = mob.ai;
    if (ai.ultActive) {
      ai.ultT += dt;
      let out = { x: 0, y: 0 };
      if (u.during) {
        out = u.during(ai, dt, mob) || out;        // 物种自定义行为（优先于通用表现）
      } else {
        // 通用表现 1：自转。朝向由大招驱动，此时不能被"朝向跟随移动方向"覆盖。
        if (u.spin) {
          const rate = u.spin.rate;
          mob.facing = wrapAngle(mob.facing + rate * dt);
          ai.ultSpin = (ai.ultSpin || 0) + rate * dt;
        }
        // 通用表现 2：补步态。它不走位，步态不会自然推进，腿要摆动只能按固定速率补。
        if (u.gaitRate) mob.gait += u.gaitRate * dt;
      }
      if (ai.ultT >= (ai.ultDur || 0)) {
        ai.ultActive = false;
        this._endUltimate(mob, u);
        ai.ultCd = this._ultDelay(u);               // 重新武装下一次大招
      }
      return out;
    }
    // 冷却中：首次延迟也按同样的区间随机（各生物不同步，不会齐刷刷一起放）
    ai.ultCd = (ai.ultCd == null) ? this._ultDelay(u) : ai.ultCd - dt;
    if (ai.ultCd > 0) return null;
    // 到点：起手
    ai.ultActive = true;
    ai.ultT = 0;
    ai.ultDur = (typeof u.duration === 'function') ? u.duration(ai, mob) : (u.duration || 1);
    this._startUltimate(mob, u);
    return { x: 0, y: 0 };
  },

  _startUltimate(mob, u) {
    mob.ultActive = true;
    if (u.hold) mob.ultHold = { x: mob.x, y: mob.y };   // 定在原地（引擎每帧把它按回锚点）
    mob.ai.ultSpin = 0;
    if (u.start) u.start(mob.ai, mob);
  },

  _endUltimate(mob, u) {
    mob.ultActive = false;
    if (u.hold) mob.ultHold = null;
    if (u.field) {
      // 产出【请求】交给服务端权威生成（客户端只做画面镜像）——
      // 谁被减速必须由服务端说了算，客户端不能自己造一张有减速效果的网。
      mob.ultFieldReq = { kind: u.field.kind, mul: u.field.mul, dur: u.field.dur };
    }
    if (u.end) u.end(mob.ai, mob);
  },

  // ---------------- 各层向引擎查询（不写死物种）----------------
  // 大招期间的定住锚点（没有大招 = null）
  holdOf(mob) { return (mob && mob.ultHold) || null; },
  // 大招期间要补的步态速率（腿继续摆动）
  gaitRateOf(mob) {
    const u = this.ultimateOf(mob);
    return (u && u.gaitRate) || 0;
  },

  // ---------------- 场地实体产出（服务端权威）----------------
  // ctx = { webType(), addWeb(ent), webDur() } —— 服务器提供的原语
  produceField(mob, req, ctx) {
    if (!req) return null;
    const f = this.fields[req.kind];
    if (!f || !f.create) return null;
    const ent = f.create(mob, req, ctx);
    if (!ent) return null;
    if (ctx && ctx.addWeb) ctx.addWeb(ent);
    return ent;
  },

  // ---------------- 客户端镜像（表现，不是逻辑）----------------
  // 大招进行中：腿继续摆（服务端权威的 ultActive，客户端只补表现）
  clientTick(view, dt) {
    if (!view || !view.ultActive) return;
    const rate = this.gaitRateOf(view);
    if (rate) view.gait += rate * dt;
  },
  // 大招结束时的客户端表现：不需要做任何事 —— 大招产出的场地实体（超大蛛网）
  // 由服务端生成并随快照下发，客户端只渲染（见 _applySnap 的 webs 差分）。
};

// ============================================================================
// 场地实体种类：蛛网（蜘蛛自铺的网 / 蜘蛛大招产出的超大网）
// 半径口径 = 【该稀有度对应的 Web 花瓣半径】× 倍率（倍率 1 = 普通网）
// ============================================================================
MobFX.registerField('web', {
  radius(mob, req, ctx) {
    const wt = ctx && ctx.webType ? ctx.webType() : null;
    const base = wt ? (petalStatsFor(wt, mob.rarity).radius || 120) : 120;
    return Math.round(base * (req.mul || 1));
  },
  create(mob, req, ctx) {
    return {
      x: mob.x, y: mob.y,
      r: this.radius(mob, req, ctx),
      t: 0,
      dur: (req.dur != null) ? req.dur : (ctx && ctx.webDur ? ctx.webDur() : 10),
    };
  },
});

// ============================================================================
// 物种声明：蜘蛛（Super / Eternal 大招）
//   · 定在原地不动，原地自转：3 秒 2 圈；
//   · 自转期间八条腿一起摆动（它不走位，步态不会自然推进，按固定速率补）；
//   · 自转满 3 圈（约 4.5 秒）后在原地生成一张【半径 = 同等级蛛网 × 2】的超大蛛网；
//   · 放完立刻恢复正常 AI（引擎在 end 之后重新武装下一次冷却）。
// ============================================================================
MobFX.register('spider', {
  ultimate: {
    minRarity: 'super',
    cooldownTicks: [1000, 1500],                        // 1000~1500 tick = 40~60 秒（1 秒 = 25 tick）
    // 3 圈 ÷ (2 圈 / 3 秒) = 4.5 秒
    duration: SPIDER_ULT_TURNS / SPIDER_ULT_TURNS_PER_SEC,
    hold: true,                                        // 定在原地（且不参与推挤）
    spin: { rate: TAU * SPIDER_ULT_TURNS_PER_SEC },     // 3 秒 2 圈
    gaitRate: MOB_ULT_GAIT_RATE,                       // 腿继续摆动
    field: { kind: 'web', mul: SPIDER_ULT_WEB_MUL },   // 2 倍半径的超大蛛网
  },
});

// ============================================================================
// Hornet 预判：把目标按【圆弧】外推到"尾针飞抵目标所需的时间"之后。
//
// 尾针发射后直线飞行、不再转向（见 step 的发射段），所以命中与否完全取决于
// 发射那一刻的瞄准角。要打中，就必须让瞄准点等于目标【未来】的位置：
//
//   ① 飞行时间 T 用真正的拦截方程求，不是 d / 尾针速度：
//      直线追击的近似解在远距离会系统性偏短（旧版还额外钳了 0.7s），
//      于是"一直朝一个方向跑"反而必然躲开 —— 这正是旧版预判很菜的主因。
//      这里改成不动点迭代：先取 T0 = d/speed，再用外推点重算距离，迭代 3 次。
//
//   ② 外推形状按目标当前的【转向角速度】走圆弧，不是直线：
//      保持方向跑 = ω≈0 -> 退化成直线外推（必中）；
//      规律绕圈 / 匀速转向 = ω 稳定 -> 圆弧外推正好贴合它（必中）；
//      只有【来回迂回】（方向反复突变）才让外推点落在它的实际路径之外。
//      ω 由相邻两帧速度方向的夹角平滑得到（st.track / st.omega），
//      不需要为每只 Hornet 存速度历史。
//
// 返回预判点（世界坐标）。
// ============================================================================
const HORNET_OMEGA_MAX = 3.5;      // 目标转向角速度上限（rad/s）：挡住抖动放大
const HORNET_LEAD_T_MAX = 2.0;     // 拦截时间上限（秒）：目标比尾针还快时防发散

// 目标当前角速度的平滑估计（每次调用推进一步，dt = 本次 AI 步长）
function hornetTrackOmega(st, tgt, dt) {
  const vx = tgt.vx || 0, vy = tgt.vy || 0;
  const tr = st.track;
  st.track = { x: vx, y: vy };
  const a2 = tr ? (tr.x * tr.x + tr.y * tr.y) : 0;
  const b2 = vx * vx + vy * vy;
  // 速度太小时方向没有意义（几乎静止的目标按 ω=0 处理）
  if (a2 < 400 || b2 < 400) { st.omega = 0; return; }
  const cross = tr.x * vy - tr.y * vx;
  const dot = tr.x * vx + tr.y * vy;
  const w = Math.atan2(cross, dot) / Math.max(dt, 1e-3);
  // 先钳制再平滑：目标突然掉头时相邻两帧的速度夹角是 180°，原始值几十 rad/s，
  // 直接进平滑会把估计污染十来帧（预判点乱跳）。钳在物理上说得通的上限内。
  const wc = w < -HORNET_OMEGA_MAX ? -HORNET_OMEGA_MAX : (w > HORNET_OMEGA_MAX ? HORNET_OMEGA_MAX : w);
  st.omega = (st.omega == null) ? wc : st.omega + (wc - st.omega) * Math.min(1, dt * 8);
}

// 目标在 T 秒后的位置：速度按当前角速度 ω 匀速旋转（ω≈0 时就是 p + v·T）
function hornetArcPoint(tgt, T, w) {
  const vx = tgt.vx || 0, vy = tgt.vy || 0;
  if (Math.abs(w) < 0.15 || T <= 0) return { x: tgt.x + vx * T, y: tgt.y + vy * T };
  const s = Math.sin(w * T), c = 1 - Math.cos(w * T);
  return {
    x: tgt.x + (vx * s - vy * c) / w,
    y: tgt.y + (vy * s + vx * c) / w,
  };
}

function hornetAimPoint(mob, st, tgt, dt) {
  const d0 = (typeof MobFX !== 'undefined' && MobFX.defOf) ? (MobFX.defOf(mob) || {}) : {};
  const speed = (d0.missileSpeedK || HORNET_MISSILE_SPEED_K) * PLAYER_BASE_SPEED;
  hornetTrackOmega(st, tgt, dt);
  const w = clamp(st.omega || 0, -HORNET_OMEGA_MAX, HORNET_OMEGA_MAX);
  let T = Math.hypot(tgt.x - mob.x, tgt.y - mob.y) / Math.max(1, speed);
  let p = hornetArcPoint(tgt, T, w);
  // 不动点迭代求拦截时间。收敛因子 ≈ (v/尾针速度)²（玩家 232 / 尾针 301.6 ≈ 0.59），
  // 迭代 10 次残差 < 1ms；只做 3 次会差 6%（远处侧向跑的目标会固定偏 2°）。
  for (let i = 0; i < 10; i++) {
    const d = Math.hypot(p.x - mob.x, p.y - mob.y);
    const nT = clamp(d / Math.max(1, speed), 0, HORNET_LEAD_T_MAX);
    if (Math.abs(nT - T) < 1e-4) break;
    T = nT;
    p = hornetArcPoint(tgt, T, w);
  }
  return p;
}

const HORNET_DEF = MobFX.register('hornet', {
  tailKey: 'hornet',
  projKind: 'hornet',
  missileSpeedK: HORNET_MISSILE_SPEED_K,
  // 【回退 a5deaba】本体永远用【去掉尾针】的贴图：尾针不是画死在图里的，而是一个跟随的子实体
  //（见 draw）。这样发射前后是同一个实体、同一张素材、同一尺寸，不会"一发射就变样"。
  artSvgOf(mob) {
    return '11_empty';
  },
  facingLocked(mob) {
    const phase = mob.hornet && mob.hornet.spinPhase;
    return phase === 'aim' || phase === 'return';
  },
  // 尾针（Missile 子实体）绘制：挂载时按本体姿态算位置，飞出去后按自身坐标画。
  // 两者用【同一张素材、同一个尺寸、同一个尖端角】，所以观感完全连续。
  draw(ctx, mob, scale, alpha) {
    // 只画【快照里的那一个实体】：客户端不持有自己的占位尾针（见 init），
    // 所以"挂载态"与"飞行态"永远是同一个 id 的同一份状态。
    const missile = mob.hornetMissile;
    if (!missile || (missile.dead && !missile.exiting)) return;
    // 已经发射：挂载态尾针不再画（飞出去的那枚由 hornetProjectiles 独立绘制）
    if (missile.flight) return;
    const ht = MobFX.tailOf(mob) || MobFX.hornetTail || { dx: 0.45, dy: 0, axis: 0, size: 0.3 };
    const size = missile.drawSize || (mob.drawSize * ht.size);
    // 挂在尾巴上：位置每帧由本体姿态推出（客户端视图不走 tick 也能跟随）。
    // p.a 已经是【最终旋转角】（含素材尖端方向补偿），drawMissileAt 内部再抵消
    // 素材默认朝向，所以直接传 p.a。
    const p = MobFX.hornetTailPoint(mob, size);
    // 入场/退场/红闪全部由导弹自己的 EntityFX 状态驱动（与飞行态同一套曲线），
    // 本体只提供一个透明度倍率（本体退场时尾针跟着淡出）。
    MobFX.drawMissileAt(ctx, missile, p.x, p.y, p.a, size, alpha);
  },
  init(mob) {
    // 【不在构造时预生成尾针】：客户端视图也会走这里，预生成就会凭空多出一个
    // "占位尾针"实体（与快照镜像并存 = 两个实体，正是用户看到的幽灵碰撞箱）。
    // 真正的尾针由服务端 tick 在第一次需要时创建，客户端只镜像 hornetMissile。
    mob.hornet = {
      mode: 'approach', missile: null, projectiles: [], spinT: 0,
      launchAngle: 0, reloadT: 0, cooldown: 0
    };
  },
  tick(mob, dt) {
    const st = mob.hornet || (mob.hornet = {
      mode: 'wander', missile: null, projectiles: [], spinT: 0,
      launchAngle: 0, reloadT: 0, cooldown: 0
    });
    // 射击冷却：只影响"能不能开下一枪"，不影响走位与瞄准回转
    if (st.cooldown > 0) st.cooldown = Math.max(0, st.cooldown - dt);
    // 【针生成：独立于 hornetMode】无论什么模式，只要没有挂载态针且冷却已结束，
    // 就立即在尾巴位置生成新针——避免 step 把 hornetMode 改成 'wander' 后
    // 针再也不生成、Hornet 原地游荡的情况。
    const hasLiveMissile = st.missile && !st.missile.dead && !st.missile.exiting;
    if (!hasLiveMissile && st.cooldown <= 0) {
      st.missile = MobFX.createMissile(mob);
      // 新针必须出现在【尾巴】位置，而不是本体中心，保证每根针发射前位置一致。
      const _tl = MobFX.tailOf(mob) || MobFX.hornetTail;
      const sz = st.missile.drawSize || mob.drawSize * ((_tl && _tl.size) || 0.3);
      const pt = MobFX.hornetTailPoint(mob, sz);
      st.missile.x = pt.x;
      st.missile.y = pt.y;
      st.missile.facing = pt.a;
    } else if (st.missile) {
      const missile = st.missile;
      // 统一实体引擎推进（age / hurtT / 退场计时），回收只看 EntityFX.done
      EntityFX.tickEntity(missile, dt);
      if (EntityFX.done(missile)) st.missile = null;
      if (!missile.flight && !missile.exiting) {
        // 与 def.draw 用同一个挂点函数：F3 / 受击判定 / 绘制位置三者永远一致
        const _tl2 = MobFX.tailOf(mob) || MobFX.hornetTail;
        const sz = missile.drawSize || mob.drawSize * ((_tl2 && _tl2.size) || 0.3);
        const pt = MobFX.hornetTailPoint(mob, sz);
        missile.x = pt.x;
        missile.y = pt.y;
        missile.facing = pt.a;
      }
    }
  },
  step(mob, dt, player) {
    const st = mob.hornet || (mob.hornet = {
      mode: 'wander', missile: null, projectiles: [], spinT: 0,
      launchAngle: 0, reloadT: 0, cooldown: 0
    });
    const spinRate = TAU * 3;
    const def = MobFX.defOf(mob) || {};
    // Super+ 特殊技（召唤 / 旋转弹幕）：进行中直接接管
    if (st.special) return MobFX._superSpecial(mob, st, dt, player) || { x: 0, y: 0 };
    if (typeof RARITY_ORDER !== 'undefined' && RARITY_ORDER.indexOf(mob.rarity) >= RARITY_ORDER.indexOf('super')) {
      if (st.specialCd == null) st.specialCd = rand(10, 15);
      st.specialCd -= dt;
      if (st.specialCd <= 0 && !st.spinPhase) {
        st.specialKind = (st.specialKind === 'summon') ? 'spin' : 'summon';
        st.special = { kind: st.specialKind, phase: 'windup', t: 0 };
        return { x: 0, y: 0 };
      }
    }
    if (st.spinPhase === 'return') {
      // 射击后转身面对玩家：目标角 = 发射角 + π（尾针指向玩家）
      const back = MobAI._util.angNorm(wrapAngle(st.launchAngle) - mob.facing);
      const step = Math.sign(back) * Math.min(Math.abs(back), spinRate * dt);
      mob.facing = wrapAngle(mob.facing + step);
      if (Math.abs(back) <= spinRate * dt) st.spinPhase = null;
      return { x: 0, y: 0 };
    }
    if (st.spinPhase === 'aim') {
      // ① 整个瞄准阶段【每一帧都重算预判点】并把本体转向"尾巴正对预判点"的角度。
      // 旧版只在进入瞄准的瞬间算一次，然后把 0.167s 转向 + 0.3s 蓄力都用在
      // 一个已经过时的瞄准角上（最多偏 0.47s 的位移），玩家只要在这期间
      // 稍微换个方向就能走掉 —— 那才是"预判太菜"的真正来源。
      const tgtA = mob.topThreat();
      if (tgtA && mob.canSee(tgtA)) {
        const p = hornetAimPoint(mob, st, tgtA, dt);
        st.launchAngle = Math.atan2(p.y - mob.y, p.x - mob.x);
        st.aimFacing = wrapAngle(st.launchAngle - Math.PI);
      }
      const turn = MobAI._util.angNorm(st.aimFacing - mob.facing);
      const step = Math.sign(turn) * Math.min(Math.abs(turn), spinRate * dt);
      mob.facing = wrapAngle(mob.facing + step);
      // ② 蓄力 0.3s（0.2~0.4s 口径）：期间持续跟踪，时间到就发射。
      // 转向速率 3 圈/秒，最坏情况（正后方起手）0.167s 内一定对准，
      // 所以发射那一刻尾巴朝向与 launchAngle 是同一份值。
      st.holdT = (st.holdT || 0) + dt;
      if (st.holdT < HORNET_AIM_HOLD) return { x: 0, y: 0 };
      // ③ 发射：用的就是原来挂在尾部的【同一个实体】，只切 flight 标记
      const missile = st.missile;
      if (missile && !missile.dead && !missile.exiting) {
        const speed = (def.missileSpeedK || HORNET_MISSILE_SPEED_K) * PLAYER_BASE_SPEED;
        missile.flight = true;
        missile.facing = st.launchAngle;
        missile.vx = Math.cos(st.launchAngle) * speed;
        missile.vy = Math.sin(st.launchAngle) * speed;
        // Wasp 曲线导弹：正弦偏航参数（周期/速度按用户口径）；Hornet 无曲线
        if (def.missileCurve) {
          missile.curve = {
            baseAng: st.launchAngle, speed,
            amp: def.missileCurve.amp, freq: def.missileCurve.freq,
            t: 0, x0: missile.x, y0: missile.y
          };
        } else missile.curve = null;
        missile.life = (mob.type.rarityStats[mob.rarity] || {}).missileDur || 2;
        (st.projectiles || (st.projectiles = [])).push(missile);
        st.missile = null;
        mob.ai.hornetMode = 'reload';
        st.reloadT = 0;
        const cds = mob.type.shootCd || null;
        st.cooldown = (cds && cds[mob.rarity] != null) ? cds[mob.rarity] : 3;
        st.retreat = false;
      }
      // ④ 完全转回原朝向
      st.spinPhase = 'return';
      return { x: 0, y: 0 };
    }
    if (st.missile && st.missile.exiting) return { x: 0, y: 0 };
    const tgt = mob.topThreat();
    if (!tgt || !mob.canSee(tgt)) {
      mob.ai.hornetMode = 'wander';
      return MobAI.defs.bee.step(mob.ai, dt, mob, player);
    }
    const dx = tgt.x - mob.x, dy = tgt.y - mob.y;
    const d = Math.hypot(dx, dy) || 1;
    const desiredRange = Math.max(220, mob.drawSize * 1.8) * HORNET_RANGE_K;
    // ---- 距离控制：不做近身后撤 ----
    // Hornet 只做两件事：超出射程直线追击，进入射程停下转向瞄准。
    // 追击速度 = 0.95 × 玩家最高速（MOB_TRAITS.hornet.chaseMult）。
    if (d > desiredRange + 12) {
      mob.ai.hornetMode = 'approach';
      return { x: dx / d * mob.chaseSpeed, y: dy / d * mob.chaseSpeed };
    }
    // 导弹还在装填 / 射击冷却没好：原地等，不瞄也不射
    if (!st.missile || st.missile.exiting || st.missile.dead) {
      mob.ai.hornetMode = 'reload';
      return { x: 0, y: 0 };
    }
    if (st.cooldown > 0) {
      mob.ai.hornetMode = 'cooldown';
      return { x: 0, y: 0 };
    }
    if (Math.hypot(mob.vx || 0, mob.vy || 0) > 8) {
      mob.ai.hornetMode = 'stop';
      return { x: 0, y: 0 };
    }
    if (!st.spinPhase) {
      const ri = RARITY_ORDER.indexOf(mob.rarity);
      // 转向角速度的采样从这一刻重新开始：装填/游荡期间没有跟踪目标，
      // 上一次射击留下的 ω 早就过期了，拿来外推会得到离谱的瞄准点。
      st.track = null; st.omega = 0;
      // Epic 及以上才预判；更低稀有度按"目标当前位置"直射（保持原有手感，不打提前量）。
      if (ri >= RARITY_ORDER.indexOf('epic')) {
        const p = hornetAimPoint(mob, st, tgt, dt);
        st.launchAngle = Math.atan2(p.y - mob.y, p.x - mob.x);
      } else {
        st.launchAngle = Math.atan2(dy, dx);
      }
      st.baseFacing = mob.facing;
      st.aimFacing = wrapAngle(st.launchAngle - Math.PI);
      st.spinPhase = 'aim';
      st.holdT = 0;
      mob.ai.hornetMode = 'aim';
    }
    return { x: 0, y: 0 };
  },
});

// ============================================================================
// 物种声明：蚂蚁家族（Soldier / Worker / Baby Ant）
//   三者共用 `AntArt` 的那一套【外观分层】：身体 = 两层静图，翅膀与小牙在中层单独摆动
//   （每秒 1.5 个来回、三物种同一挥幅）。只有素材与轮廓键不同，所以这里只是一个循环。
//   碰撞箱由 Mob._ensureShape 的 bodyKey（mob<id>_body = 只有身体）负责。
//   自然生成 / 召唤物是【同一个物种、同一套东西】：召唤物由 _spawnSummon 挂 followEnt，
//   野生的没有 followEnt → 跟随逻辑自动不生效；阵营交给 registry 的 type 决定
//   （Soldier = Hostile 追人，Worker = Neutral、Baby = Passive 不主动追）。
// ============================================================================
for (const antSlug of ['soldier_ant', 'worker_ant', 'baby_ant', 'queen_ant',
  'fire_ant_baby', 'fire_ant_worker', 'fire_ant_soldier', 'fire_ant_queen',
  'termite_baby', 'termite_worker', 'termite_soldier', 'termite_overmind']) {
  MobFX.register(antSlug, {
    // 底层身体（翅膀之下）；素材没就绪时返回 null -> 退回整张贴图（静止的小牙，先说能看）
    // 【顺带在这里启动解析】：artSvgOf 每只生物构造时调一次，是唯一不依赖 AI/绘制时机的入口，
    // 碰撞箱要等 mob<id>_body 这张图就绪后才会建立（见 Mob._ensureShape）。
    artSvgOf(mob) {
      const r = (typeof AntArt !== 'undefined') ? AntArt.of(mob) : null;
      if (r && !r.mid) AntArt.ensure(r.slug);
      return (r && r.mid) ? r.baseKey.replace(/^mob/, '') : null;
    },
    drawOver(ctx, mob) {
      if (typeof AntArt !== 'undefined') AntArt.drawOver(ctx, mob);
    },
    init(mob) {
      // 尽早开始解析素材：碰撞箱要等 mob<id>_body 这张图就绪后才建立（见 _ensureShape）
      if (typeof AntArt !== 'undefined') AntArt.ensure(mob && mob.type && mob.type.slug);
    },
  });
}

// ============================================================================
// 物种声明：Rock 石头
//   外形【不是素材里的固定多边形】：一圈半径随机小幅度波动的端点连线而成。
//   端点数随稀有度增长：common 5~6 个 -> eternal 40~50 个；
//   · 端点按【等分角 ± 小抖动】分布，于是相邻端点的最大相隔也不大，不会出现一条长直边；
//   · 半径波动 ±5%（"小幅度"），种子取自实体自己，每块石头形状/朝向都不同且稳定；
//   · 描边 = 同一路径描边（跟着形状走），内部填充满；
//   · 碰撞箱【就是这条外轮廓描边】：colliderPts 返回同一份顶点，并按描边外沿
//     向外扩半个 lineWidth —— 画多大就判多大，不再是包住形状的圆。
// ============================================================================
function rockVerts(mob, D) {
  const key = (mob.rarity || '') + '|' + (mob.seed | 0);
  if (mob._rockKey === key && mob._rockPts) return mob._rockPts;
  let s = ((mob.seed | 0) || 1);
  const rng = () => { s = (s * 1664525 + 1013904223) | 0; return ((s >>> 8) & 0xffffff) / 0x1000000; };
  const idx = Math.max(0, (typeof RARITY_ORDER !== 'undefined') ? RARITY_ORDER.indexOf(mob.rarity) : 0);
  const last = (typeof RARITY_ORDER !== 'undefined' && RARITY_ORDER.length > 1) ? RARITY_ORDER.length - 1 : 8;
  const t = idx / last;
  const lo = Math.round(5 + (40 - 5) * t);     // 端点下限：5 -> 40
  const hi = Math.round(6 + (50 - 6) * t);     // 端点上限：6 -> 50
  const n = Math.max(3, lo + Math.floor(rng() * (hi - lo + 1)));
  const R = D / 2;
  const step = TAU / n;
  const pts = [];
  for (let i = 0; i < n; i++) {
    // 角度抖动 ±0.3 步长 -> 相邻端点最大间隔 ≤ 1.6 步长（不会突然拉出长直边）
    const a = i * step + (rng() * 0.6 - 0.3) * step;
    // 半径波动 ±5%：视觉上"大致是圆"，但边缘自然磕磕碰碰
    const r = R * (1 + (rng() * 2 - 1) * 0.05);
    pts.push([Math.cos(a) * r, Math.sin(a) * r]);
  }
  mob._rockKey = key;
  mob._rockPts = pts;
  return pts;
}

// 归一化碰撞顶点（× 视觉直径 = 世界尺寸）：与 drawBody 同一份 rockVerts，
// 每个顶点沿半径向外扩【描边外沿】（lineWidth 的一半）—— 判定贴着外轮廓描边。
function rockColliderPts(mob) {
  const D = mob.drawSize || 40;
  const pts = rockVerts(mob, D);
  const half = Math.max(1.2, D * 0.09) / 2;
  return pts.map(([x, y]) => {
    const d = Math.hypot(x, y) || 1;
    const k = (d + half) / d / D;
    return [x * k, y * k];
  });
}

MobFX.register('rock', {
  colliderPts: rockColliderPts,
  drawBody(ctx, mob) {
    const D = mob.drawSize || 40;
    const pts = rockVerts(mob, D);
    ctx.save();
    // 朝向随机（生成时 facing 已随机）——石头本身不自转，每块石头只是朝向不同。
    // 旋转角 = facing + artRot：与 mobHitTest 读的轮廓旋转【完全一致】
    // （没有贴图时 artRot 仍是默认补偿角，绘制必须跟上，否则判定与画面差 45°~135°）。
    ctx.rotate((mob.facing || 0) + (mob.artRot || 0));
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.closePath();
    ctx.fillStyle = '#777';          // 同素材本体色
    ctx.fill();
    ctx.lineWidth = Math.max(1.2, D * 0.09);
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#606060';     // 同素材外圈色
    ctx.stroke();
    ctx.restore();
    return true;
  },
});

// ============================================================================
// 物种声明：Dandelion 蒲公英（生物）
//   本体 = 素材中心那个 #cfcfcf 圆（碰撞箱 36.crb 就是它，半径 24.1% drawSize）；
//   周围 10 个小绒球沿 36° 等分排开，靠 10 根 #333 辐条连到本体。
//   · 本体挨打 -> 【按顺序依次】发射一颗绒球（一击致死则一次性全发）；
//   · 绒球直直朝外飞，速度与同级 Hornet 导弹相同，5s 后消失；
//   · 本体与绒球碰到敌对阵营都给一层减疗（与花瓣版 Dandelion 同一套状态）。
//   几何全部来自 assets/mobs/36.svg 的矢量实测，数值写在 MOB_TRAITS.dandelion.puffSalvo。
// ============================================================================
// 素材实测（viewBox 73.462 为分母）：本体 R=17.7 / 内圈 R=15.7 / 绒球 R=7 / 内圈 R=5
const DANDELION_INNER = 15.7 / 17.7;     // 本体内圈（#fff）比例
const DANDELION_PUFF_INNER = 5 / 7;      // 绒球内圈（#fff）比例

// 绒球的圆形碰撞外形（归一化到 drawSize，半径 0.5 = 正好撑满 drawSize）
const PUFF_SHAPE = (() => {
  const pts = [];
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * TAU;
    pts.push([Math.cos(a) * 0.5, Math.sin(a) * 0.5]);
  }
  return { pts, r: 0.5 };
})();

// ---- 绒球状态机 ----
// 每颗绒球【从出生就是独立实体】（有血量、能被单独打掉、发射前发射后是同一个对象，
// 与 Hornet 尾针完全同一套）：0 = 还挂在母体上，1 = 已发射（飞行/已消失），2 = 被打掉。
// 用 2 bit/颗 的位图随快照下发（10 颗 = 20 bit），客户端据此画"挂着 / 残留黑柄 / 没有"。
const PUFF_ATTACHED = 0, PUFF_LAUNCHED = 1, PUFF_DESTROYED = 2;
const PUFF_BITS = 2;
const PUFF_MASK3 = 3;

function puffStateOf(mask, i) { return ((mask >>> (i * PUFF_BITS)) & PUFF_MASK3); }

function dandelionState(mob) {
  return mob.puffState || (mob.puffState = {
    armed: false, t: 0, next: 0, mask: 0, ents: null
  });
}

function setPuffState(mob, i, v) {
  const st = dandelionState(mob);
  const shift = i * PUFF_BITS;
  st.mask = (st.mask & ~(PUFF_MASK3 << shift)) | ((v & PUFF_MASK3) << shift);
}

// 把 puffSalvo 里的几何换算成世界像素（只依赖 drawSize，客户端/服务端同一份）
function dandelionGeom(mob) {
  const S = (mob && mob.type && mob.type.puffSalvo) || null;
  if (!S) return null;
  const D = mob.drawSize || 40;
  return {
    S, D,
    bodyR: S.bodyR * D,
    puffR: S.puffR * D,
    dist: S.puffDist * D,
    r0: S.spokeR0 * D,
    lw: Math.max(1, S.spokeW * D),
    stem: (S.stemLen || 0) * D,
    ang(i) { return ((S.phaseDeg || 0) + i * (S.stepDeg || 36)) * Math.PI / 180; },
    // 第 i 根残留柄占整根的比例：在 [stubKMin, stubK] 之间按序号哈希取值。
    // 两端算同一份哈希 -> 不需要随快照下发；上限就是 stubK，绝不会比原来长。
    stubKOf(i) {
      const lo = (S.stubKMin != null) ? S.stubKMin : 0.1;
      const hi = (S.stubK || 0.35);
      const h = Math.sin((i + 1) * 12.9898) * 43758.5453;
      const f = h - Math.floor(h);                  // 0..1 的确定性伪随机
      return lo + (hi - lo) * f;
    },
  };
}

// 建立 10 颗绒球实体（服务端；每只蒲公英一次）。
// 它们与 Hornet 尾针一样进 hornetProjectiles（同一套快照/命中/绘制），
// 区别只是 flight = false（挂在母体上，位置每步由母体重算、不消耗 life）。
MobFX.ensurePuffs = function (mob) {
  const g = dandelionGeom(mob);
  if (!g) return null;
  const st = dandelionState(mob);
  if (st.ents) return st.ents;
  const S = g.S;
  const rs = (mob.type.rarityStats && mob.type.rarityStats[mob.rarity]) || {};
  const rTypes = ((typeof combatTypeActive === 'function' && combatTypeActive(mob.rarity)) && rs.types) ? rs.types : {};
  const size = g.puffR * 2;
  const ents = [];
  const out = mob.pendingProjectiles || (mob.pendingProjectiles = []);
  for (let i = 0; i < (S.count | 0); i++) {
    const a = g.ang(i);
    const p = {
      // id = 母体 id + 绒球序号：两端可各自复现，不需要全局唯一（同 Hornet 尾针）
      id: mob.netId + ':puff:' + i,
      parentId: mob.netId,
      kind: 'puff',
      index: i,
      ownerMob: mob,
      flight: false,                 // 挂载态
      x: mob.x + Math.cos(a) * g.dist,
      y: mob.y + Math.sin(a) * g.dist,
      facing: a, artRot: 0,
      vx: 0, vy: 0,
      hp: (rs.dandelionHp != null ? rs.dandelionHp : (rs.missileHp || 1)),
      maxHp: (rs.dandelionHp != null ? rs.dandelionHp : (rs.missileHp || 1)),
      dmg: (rs.dandelionDmg != null ? rs.dandelionDmg : (rs.missileDmg || 0)), armor: mob.armor || 0,
      dmgType: (rTypes.dandelionDmg || rTypes.dmg) || 'normal',
      hpType: (rTypes.dandelionHp || rTypes.hp) || 'normal',
      life: (S.life || 5),
      radius: size * 0.5,
      drawSize: size,
      // 飞行时拖在身后的那截黑柄（发射时母体只留 stubK 那一小截，其余跟着绒球走）
      stem: g.stem * (1 - g.stubKOf(i)),
      stemW: g.lw,
      healDown: S.healDown || null,
      // 圆形碰撞外形：F3 / 红闪轮廓要用同一份（判定走 radius，与 Hornet 尾针同一口径）
      shape: PUFF_SHAPE,
      collSize: size,
      dead: false,
    };
    EntityFX.spawn(p, 'projectile');
    out.push(p);
    ents.push(p);
  }
  st.ents = ents;
  st.mask = 0;                       // 全部"挂载"
  return ents;
};

// 挂载态：位置跟着母体走（母体不动，但地图上被推挤/召唤时仍要贴住）
MobFX.syncAttachedPuffs = function (mob) {
  const st = mob.puffState;
  if (!st || !st.ents) return;
  const g = dandelionGeom(mob);
  if (!g) return;
  for (let i = 0; i < st.ents.length; i++) {
    const p = st.ents[i];
    if (!p || p.flight || p.dead || p.exiting) continue;
    const a = g.ang(i);
    p.x = mob.x + Math.cos(a) * g.dist;
    p.y = mob.y + Math.sin(a) * g.dist;
    p.facing = a;
  }
};

// 本体第一次受伤 -> 进入"每 fireInterval 秒依次发射一颗"的状态（不会停）。
MobFX.armPuffs = function (mob) {
  const st = dandelionState(mob);
  if (st.armed) return false;
  st.armed = true;
  st.t = 0;
  // 第一颗立刻发射（"只要第一次受伤就会依次发射"），之后每 0.5s 一颗
  MobFX.launchNextPuff(mob);
  return true;
};

// 发射【下一颗还挂着的】绒球；已经被打掉的直接跳过（不占 0.5s 的节拍）。
MobFX.launchNextPuff = function (mob) {
  const st = mob.puffState;
  if (!st || !st.ents) return false;
  const g = dandelionGeom(mob);
  if (!g) return false;
  const S = g.S;
  const speed = (S.speedK || 1.3) * ((typeof PLAYER_BASE_SPEED !== 'undefined') ? PLAYER_BASE_SPEED : 150);
  while (st.next < st.ents.length) {
    const i = st.next++;
    const p = st.ents[i];
    if (!p || p.dead || p.exiting) continue;      // 已被打掉：跳过
    if (p.flight) continue;                        // 理论上不会（next 单调递增）
    const a = g.ang(i);
    p.flight = true;
    p.facing = a;
    p.vx = Math.cos(a) * speed;
    p.vy = Math.sin(a) * speed;
    p.life = (S.life || 5);
    setPuffState(mob, i, PUFF_LAUNCHED);
    return true;
  }
  st.armed = false;                                // 全发完了：停表
  return false;
};

// 每步推进：挂载态位置同步 + 受伤后的发射节拍（由 sysMobs 调）
MobFX.tickPuffs = function (mob, dt) {
  const st = mob.puffState;
  if (!st) return;
  MobFX.syncAttachedPuffs(mob);
  if (!st.armed) return;
  const S = (mob.type && mob.type.puffSalvo) || {};
  // 发射间隔以 tick 声明，这里换成秒（唯一换算点）
  const iv = ((S.fireIntervalTicks > 0) ? S.fireIntervalTicks : 13) * TICK_DT;
  st.t += dt;
  let guard = 0;
  while (st.armed && st.t >= iv && guard++ < 16) {
    st.t -= iv;
    MobFX.launchNextPuff(mob);
  }
};

// 绒球被打掉（挂载态或飞行态）：更新位图，母体发射时会跳过它。
MobFX.onPuffDestroyed = function (puff) {
  if (!puff || puff.kind !== 'puff') return;
  const mob = puff.ownerMob;
  if (!mob || !mob.puffState) return;
  setPuffState(mob, puff.index | 0, PUFF_DESTROYED);
};

// 绒球绘制（世界坐标）。圆形 + 内圈高光；飞行态背后拖着那截【黑色柄】。
MobFX.drawPuff = function (ctx, p, size, alpha) {
  if (!p || (p.dead && !p.exiting)) return;
  const fx = EntityFX.visual(p);
  const a = (alpha == null ? 1 : alpha) * fx.alpha;
  const D = p.drawSize || 12;
  const r = (size || D) * 0.5 * fx.scale;
  if (r <= 0) return;
  // 飞行态：柄长/线宽随实体下发（客户端没有母体对象，不能现算几何）
  const stem = p.flight ? (p.stem || 0) * fx.scale : 0;
  ctx.save();
  ctx.globalAlpha = a;
  if (stem > 0) {
    const back = (p.facing || 0) + Math.PI;
    ctx.strokeStyle = '#333';
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(1, (p.stemW || 2) * fx.scale);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(p.x + Math.cos(back) * stem, p.y + Math.sin(back) * stem);
    ctx.stroke();
  }
  // 呼吸动画：整团按 age 轻微胀缩，内芯绕中心小幅度摆动（飞行/挂载都在动）。
  // 相位用实体自己的 index 错开，10 颗不会整齐划一地一起跳。
  const age = p.age || 0;
  const ph = (p.index || 0) * 0.7;
  const pulse = 1 + 0.07 * Math.sin(age * 4.2 + ph);
  const rr = r * pulse;
  const wob = r * 0.16;
  const wx = Math.cos(age * 2.4 + ph) * wob;
  const wy = Math.sin(age * 3.1 + ph) * wob;
  ctx.beginPath(); ctx.arc(p.x, p.y, rr, 0, TAU); ctx.fillStyle = '#cfcfcf'; ctx.fill();
  ctx.beginPath(); ctx.arc(p.x + wx, p.y + wy, rr * DANDELION_PUFF_INNER, 0, TAU);
  ctx.fillStyle = '#fff'; ctx.fill();
  // 红闪：与其它实体同一套（整团变红），用碰撞圆当形状。
  // 被打碎时 hp 归零 -> 立刻 despawn，红闪只存在退场动画那几帧，
  // 所以退场期间强制给一层红，保证"打中 -> 变红 -> 碎掉"看得见。
  const hurtA = EntityFX.hurtAlpha(p);
  const redA = Math.max(hurtA, p.exiting ? 0.75 : 0);
  if (redA > 0) {
    ctx.globalAlpha = a * redA;
    ctx.beginPath(); ctx.arc(p.x, p.y, rr, 0, TAU); ctx.fillStyle = '#ff4040'; ctx.fill();
  }
  ctx.restore();
};

MobFX.register('dandelion', {
  drawBody(ctx, mob) {
    const g = dandelionGeom(mob);
    if (!g) return false;                       // 数据缺失：退回贴图
    const S = g.S;
    const mask = (mob.puffMask | 0);
    ctx.save();
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#333';
    ctx.lineWidth = g.lw;
    // ① 柄：挂载态画整根（内端 -> 绒球），已发射的画【根部残留的一小截】，被打掉的什么都没有
    for (let i = 0; i < (S.count | 0); i++) {
      const st = puffStateOf(mask, i);
      const a = g.ang(i);
      // 挂着：画整根（内端 -> 绒球）；已发射 / 已被打掉：只留根部那一小截黑柄。
      // 被打掉也必须留柄 —— 柄是本体的一部分，绒球没了不等于柄没了。
      const r1 = (st === PUFF_ATTACHED) ? g.dist : (g.r0 + g.stem * g.stubKOf(i));
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * g.r0, Math.sin(a) * g.r0);
      ctx.lineTo(Math.cos(a) * r1, Math.sin(a) * r1);
      ctx.stroke();
    }
    // ② 本体（外圈 #cfcfcf + 内圈 #fff）
    ctx.beginPath(); ctx.arc(0, 0, g.bodyR, 0, TAU); ctx.fillStyle = '#cfcfcf'; ctx.fill();
    ctx.beginPath(); ctx.arc(0, 0, g.bodyR * DANDELION_INNER, 0, TAU); ctx.fillStyle = '#fff'; ctx.fill();
    // ③ 还挂着的绒球（画在本体之上：与素材路径顺序一致）
    for (let i = 0; i < (S.count | 0); i++) {
      if (puffStateOf(mask, i) !== PUFF_ATTACHED) continue;
      const a = g.ang(i);
      const px = Math.cos(a) * g.dist, py = Math.sin(a) * g.dist;
      ctx.beginPath(); ctx.arc(px, py, g.puffR, 0, TAU); ctx.fillStyle = '#cfcfcf'; ctx.fill();
      ctx.beginPath(); ctx.arc(px, py, g.puffR * DANDELION_PUFF_INNER, 0, TAU); ctx.fillStyle = '#fff'; ctx.fill();
    }
    ctx.restore();
    return true;
  },
});

// ============================================================================
// 物种声明：ocean 生物（程序化绘制，纯色无渐变）
//   · Jellyfish：伞盖 + 8 条触手，触手缓慢摆动
//   · Crab：椭圆身体 + 两侧 4 对摆动的腿 + 一对螯（朝向由 AI 控制：环绕时头朝玩家）
//   · Starfish：5 条腕，平时缓慢自转、追击时 1s 一圈；腕随血量依次变短（回血依次变长）
//   · Leech：整条由链头一次画成平滑弯曲的黑色条（相邻体节中心连成粗线），
//            头部两根突起与兵蚁小牙同频同幅开合；非链头体节不画（血条也只在链头显示）
// ============================================================================
function _mobAnimTime(mob) {
  const now = (typeof performance !== 'undefined' ? performance.now() : Date.now()) / 1000;
  const prev = (mob._fxT != null) ? mob._fxT : now;
  mob._fxT = now;
  return { now, dt: Math.min(0.1, Math.max(0, now - prev)) };
}

// ---- 生物素材【分件动画】通用工具 ----
// 只把原素材（assets/mobs/<id>.svg）按 <path> 拆成独立图层，让每个部件绕自己的铰链
// 旋转；画出来的仍是原素材，不重画外形。层图按 key 缓存进 SpriteStore，与蚂蚁分件同一管线。
const _MOB_PARTS = {};
function _partRec(svgId) {
  let r = _MOB_PARTS[svgId];
  if (r) return r;
  r = { svgId, vb: null, head: '', tail: '', tags: [], pivots: [], ready: false, loading: false, promise: null };
  _MOB_PARTS[svgId] = r;
  r.loading = true;
  r.promise = fetch('assets/mobs/' + svgId + '.svg?v=' + (typeof ASSET_VER !== 'undefined' ? ASSET_VER : 1))
    .then((res) => (res.ok ? res.text() : null))
    .then((t) => { if (t && _partParse(r, t)) return _partBuild(r); return null; })
    .catch(() => { /* 本地直接打开等场景：退回整张贴图 */ })
    .then(() => { r.loading = false; });
  return r;
}
function _partParse(r, txt) {
  const vb = /viewBox="([^"]*)"/.exec(txt);
  if (!vb) return false;
  r.vb = vb[1].split(/[\s,]+/).map(Number);
  if (r.vb.length < 4) return false;
  const tags = txt.match(/<path\b[^>]*?\/>/g) || [];
  if (!tags.length) return false;
  r.head = txt.slice(0, txt.indexOf(tags[0]));
  r.tail = txt.slice(txt.lastIndexOf(tags[tags.length - 1]) + tags[tags.length - 1].length);
  r.tags = tags;
  r.pivots = tags.map((el) => {
    const d = (/\sd="([^"]*)"/.exec(el) || [])[1] || '';
    const m = /^\s*[Mm]\s*(-?[\d.]+)[\s,]*(-?[\d.]+)/.exec(d);
    return m ? [parseFloat(m[1]), parseFloat(m[2])] : null;
  });
  return true;
}
function _partHtml(r, els) { return r.head + els.join('') + r.tail; }
function _partUrl(txt) { return 'data:image/svg+xml,' + encodeURIComponent(txt); }
function _partBuild(r) {
  if (typeof SpriteStore === 'undefined' || !SpriteStore.load) return Promise.resolve();
  const waits = [];
  for (let i = 0; i < r.tags.length; i++) {
    waits.push(SpriteStore.load('mobpart' + r.svgId + '_' + i, _partUrl(_partHtml(r, [r.tags[i]]))));
  }
  return Promise.all(waits).then(() => { r.ready = true; });
}
function _partCanvas(r, i, size) {
  if (!r || !r.ready) return null;
  return SpriteStore.artCanvas('mobpart' + r.svgId + '_' + i, size);
}
// SVG 坐标 -> 素材画布（0..size）坐标：与 AntArt._map / SpriteStore 裁剪口径一致
function _partPoint(r, vx, vy, size) {
  const ratio = (typeof SpriteStore !== 'undefined' && SpriteStore._cropRatio) ? SpriteStore._cropRatio() : null;
  if (!ratio || !r.vb) return [vx / 110 * size, vy / 110 * size];
  const u = (vx - r.vb[0]) / r.vb[2];
  const v = (vy - r.vb[1]) / r.vb[3];
  const half = (1 - ratio) / 2;
  return [(u - half) / ratio * size, (v - half) / ratio * size];
}
// 与 drawMob 同一套变换：先按朝向旋转，再按主体轴心平移到画布左上角
function _partFrame(ctx, mob, size, drawFn, rotOverride) {
  const key = 'mob' + (mob.artSvg || mob.svg);
  const pv = (typeof SpriteStore !== 'undefined' && SpriteStore.mobPivot) ? SpriteStore.mobPivot(key) : { x: 0, y: 0 };
  const rot = (rotOverride != null) ? rotOverride : ((mob.facing || 0) + (mob.artRot || 0));
  ctx.save();
  if (rot) ctx.rotate(rot);
  ctx.translate(-size / 2 - pv.x * size, -size / 2 - pv.y * size);
  drawFn(size);
  ctx.restore();
}

// Jellyfish（31.svg）：伞盖（path 8,9）+ 8 条触手（path 0..7）各自绕根部缓慢摆动
MobFX.register('jellyfish', {
  init(mob) { _partRec('31'); },
  drawBody(ctx, mob) {
    const size = mob.drawSize || 32;
    if (!(size > 1)) return false;
    const r = _partRec('31');
    if (!r.ready) return false;
    const cvs = [];
    for (let i = 0; i < r.tags.length; i++) { const cv = _partCanvas(r, i, size); if (!cv) return false; cvs.push(cv); }
    _partFrame(ctx, mob, size, (S) => {
      const t = _mobAnimTime(mob).now;
      const seed = ((mob.seed || 0) % 1000) / 1000 * TAU;
      // 8 条触手绕各自根部缓慢左右摆动（频率 1.35×1.8 = 2.43 rad/s，周期 ≈ 2.6s）
      for (let i = 0; i < 8; i++) {
        const p = r.pivots[i];
        if (!p) { ctx.drawImage(cvs[i], 0, 0, S, S); continue; }
        const q = _partPoint(r, p[0], p[1], S);
        const ang = Math.sin(t * 2.43 + i * 0.85 + seed) * 0.16;
        ctx.save();
        ctx.translate(q[0], q[1]);
        if (ang) ctx.rotate(ang);
        ctx.drawImage(cvs[i], -q[0], -q[1], S, S);
        ctx.restore();
      }
      // 伞盖画在触手之上（与原素材路径顺序一致）
      for (let i = 8; i < cvs.length; i++) ctx.drawImage(cvs[i], 0, 0, S, S);
    });
    return true;
  }
});

// Crab（30.svg）：8 条腿（path 0..7）交替摆动、一对螯（8,9 / 10,11）轻微开合、
// 身体与眼睛（12..15）保持原样；朝向由 AI 控制（环绕时头朝玩家）
MobFX.register('crab', {
  init(mob) { _partRec('30'); },
  facingLocked() { return true; },
  drawBody(ctx, mob) {
    const size = mob.drawSize || 32;
    if (!(size > 1)) return false;
    const r = _partRec('30');
    if (!r.ready) return false;
    const cvs = [];
    for (let i = 0; i < r.tags.length; i++) { const cv = _partCanvas(r, i, size); if (!cv) return false; cvs.push(cv); }
    const anim = _mobAnimTime(mob);
    // 腿摆动相位按速率累积（速率随状态变化时不会跳相位）：
    //   · 追击（chasing）= 常规摆速 5.2rad/s × 3；
    //   · 停止 / 游荡 = 与移动速度成正比（参考速度 = 环绕步速 0.85×玩家移速，停住则为 0）。
    if (mob._crabPhase == null) mob._crabPhase = Math.random() * TAU;
    const sp = Math.hypot(mob.vx || 0, mob.vy || 0);
    const refSp = 0.85 * ((typeof PLAYER_BASE_SPEED === 'number') ? PLAYER_BASE_SPEED : 240);
    const rate = mob.chasing ? 5.2 * 3 : 5.2 * Math.min(1.5, sp / Math.max(1, refSp));
    mob._crabPhase = (mob._crabPhase + rate * anim.dt) % 1000;
    const phase = mob._crabPhase;
    _partFrame(ctx, mob, size, (S) => {
      const seed = ((mob.seed || 0) % 1000) / 1000 * TAU;
      const drawRot = (idx, pivotIdx, ang) => {
        const p = r.pivots[pivotIdx] || [55, 55];
        const q = _partPoint(r, p[0], p[1], S);
        ctx.save();
        ctx.translate(q[0], q[1]);
        if (ang) ctx.rotate(ang);
        ctx.drawImage(cvs[idx], -q[0], -q[1], S, S);
        ctx.restore();
      };
      // 8 条腿：每侧 4 条，两侧相位相反、同侧依次错开，前后摆动
      for (let i = 0; i < 8; i++) {
        const side = i < 4 ? 0 : 1;
        const ang = Math.sin(phase + (i % 4) * 1.6 + side * Math.PI + seed) * 0.32;
        drawRot(i, i, ang);
      }
      // 一对螯绕根部轻微开合
      const aL = Math.sin(anim.now * 3.1 + seed) * 0.08;
      const aR = Math.sin(anim.now * 3.1 + seed + 1.4) * 0.08;
      drawRot(8, 8, aL); drawRot(9, 8, aL);
      drawRot(10, 10, aR); drawRot(11, 10, aR);
      // 身体 + 眼睛
      for (let i = 12; i < cvs.length; i++) ctx.drawImage(cvs[i], 0, 0, S, S);
    });
    return true;
  }
});

// Starfish（29.svg）：直接用官方素材 —— 原图（含固定不动的斑点花纹）按「收缩后的轮廓」
// 裁剪，轮廓本身由原 SVG 的 5 段二次曲线路径把各腕尖沿腕轴内移得到，再用同色同粗的描边
// 画出外沿。于是：花纹完全不动、被收缩的边缘覆盖；外沿/圆头/描边连续且与官方一致。
// 平时缓慢自转、追击（chasing）时 1s 一圈（本地自转，服务端不参与）。
const _STAR_PATH = { segs: null, tips: null, O: null, Rp: 0, rVp: 0, kMap: null };
function _starPathData(r) {
  if (_STAR_PATH.segs) return _STAR_PATH;
  if (!r || !r.tags || !r.tags[0]) return null;
  const d = (/\sd="([^"]*)"/.exec(r.tags[0]) || [])[1];
  if (!d) return null;
  const toks = d.match(/[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)/g) || [];
  let i = 0, cmd = '', cur = { x: 0, y: 0 }, start = null;
  const segs = [];
  while (i < toks.length) {
    if (/[a-zA-Z]/.test(toks[i])) cmd = toks[i++];
    if (cmd === 'M' || cmd === 'm') {
      let x = +toks[i++], y = +toks[i++];
      if (cmd === 'm') { x += cur.x; y += cur.y; }
      cur = { x, y }; start = { x, y };
      cmd = (cmd === 'M') ? 'L' : 'l';
    } else if (cmd === 'Q' || cmd === 'q') {
      let cx = +toks[i++], cy = +toks[i++], x = +toks[i++], y = +toks[i++];
      if (cmd === 'q') { cx += cur.x; cy += cur.y; x += cur.x; y += cur.y; }
      segs.push({ p0: { x: cur.x, y: cur.y }, c: { x: cx, y: cy }, p1: { x, y } });
      cur = { x, y };
    } else if (cmd === 'L' || cmd === 'l') {
      let x = +toks[i++], y = +toks[i++];
      if (cmd === 'l') { x += cur.x; y += cur.y; }
      segs.push({ p0: { x: cur.x, y: cur.y }, c: { x: (cur.x + x) / 2, y: (cur.y + y) / 2 }, p1: { x, y } });
      cur = { x, y };
    } else if (cmd === 'Z' || cmd === 'z') {
      if (start && (cur.x !== start.x || cur.y !== start.y)) {
        segs.push({ p0: { x: cur.x, y: cur.y }, c: { x: (cur.x + start.x) / 2, y: (cur.y + start.y) / 2 }, p1: { x: start.x, y: start.y } });
        cur = { x: start.x, y: start.y };
      }
      cmd = '';
    } else i++;
  }
  if (segs.length < 3) return null;
  // 星心 = 各腕尖的平均（五重对称）
  let ox = 0, oy = 0;
  for (const sg of segs) { ox += sg.p1.x; oy += sg.p1.y; }
  ox /= segs.length; oy /= segs.length;
  let Rp = 0, rVp = 0;
  const valleys = [];
  for (const sg of segs) {
    Rp += Math.hypot(sg.p1.x - ox, sg.p1.y - oy);
    // 谷底 = 曲线中点 B(0.5)（收缩腕时保持谷点不动 → 中心花纹不被切入）
    const vx = 0.25 * sg.p0.x + 0.5 * sg.c.x + 0.25 * sg.p1.x;
    const vy = 0.25 * sg.p0.y + 0.5 * sg.c.y + 0.25 * sg.p1.y;
    valleys.push({ x: vx, y: vy });
    rVp += Math.hypot(vx - ox, vy - oy);
  }
  Rp /= segs.length; rVp /= segs.length;
  _STAR_PATH.segs = segs; _STAR_PATH.O = { x: ox, y: oy };
  _STAR_PATH.Rp = Rp; _STAR_PATH.rVp = rVp;
  _STAR_PATH.valleys = valleys;
  _STAR_PATH.tips = segs.map((sg) => ({ x: sg.p0.x, y: sg.p0.y }));
  return _STAR_PATH;
}
MobFX.register('starfish', {
  init(mob) { _partRec('29'); },
  facingLocked() { return true; },
  drawBody(ctx, mob) {
    const size = mob.drawSize || 32;
    if (!(size > 1)) return false;
    const r = _partRec('29');
    if (!r.ready) return false;
    const img = (typeof SpriteStore !== 'undefined' && SpriteStore.artCanvas)
      ? SpriteStore.artCanvas('mob29', size) : null;
    if (!img) return false;
    const a = _mobAnimTime(mob);
    if (mob._spinA == null) mob._spinA = ((mob.seed || 0) % 1000) / 1000 * TAU;
    mob._spinA = (mob._spinA + (mob.chasing ? TAU : TAU / 16) * a.dt) % TAU;
    // 5 条腕的伸缩由服务端位图 starArms 驱动（随机选腕、每 17% 血一条）；
    // 客户端平滑过渡，且【一次只动一条腕】：当前这条走到目标长度后再换下一条。
    const mask = mob.starArms | 0;
    if (!mob._armF) mob._armF = [1, 1, 1, 1, 1];
    const SHORT_F = 0.4;
    const targetOf = (i) => ((mask >> i) & 1) ? SHORT_F : 1;
    const RATE = 3.2;                       // 每秒变化量（0.4↔1 约 0.19s）
    let animIdx = -1;
    if (mob._armAnimIdx != null && Math.abs(mob._armF[mob._armAnimIdx] - targetOf(mob._armAnimIdx)) > 0.002) {
      animIdx = mob._armAnimIdx;
    } else {
      for (let i = 0; i < 5; i++) {
        if (Math.abs(mob._armF[i] - targetOf(i)) > 0.002) { animIdx = i; break; }
      }
    }
    mob._armAnimIdx = animIdx;
    if (animIdx >= 0) {
      const tg = targetOf(animIdx);
      const cur = mob._armF[animIdx];
      const step = RATE * a.dt;
      mob._armF[animIdx] = Math.abs(tg - cur) <= step ? tg : cur + Math.sign(tg - cur) * step;
    }
    const fs = mob._armF;
    const allFull = fs.every((f) => f >= 0.995);
    const P = allFull ? null : _starPathData(r);
    _partFrame(ctx, mob, size, (S) => {
      if (!P) { ctx.drawImage(img, 0, 0, S, S); return; }
      const O = P.O;
      const mapPt = (x, y) => _partPoint(r, x, y, S);
      // 收缩后的轮廓路径：腕尖沿腕轴内移（谷底 → 原腕尖之间按 f 缩短）；
      // 每段曲线仍严格经过原来的谷点 V（控制点按 C' = 2V - (P0+P1)/2 反推）→
      // 谷口位置不动、中心花纹不被切入，只有腕的外缘向内收缩。
      const path = new Path2D();
      const segs = P.segs;
      const n = segs.length;
      const tipNew = [];
      for (let k = 0; k < n; k++) {
        const t = P.tips[k];
        const dx = t.x - O.x, dy = t.y - O.y;
        const len = Math.hypot(dx, dy) || 1;
        const L = P.rVp + fs[k] * (P.Rp - P.rVp);
        tipNew.push({ x: O.x + dx / len * L, y: O.y + dy / len * L });
      }
      const p0 = mapPt(tipNew[0].x, tipNew[0].y);
      path.moveTo(p0[0], p0[1]);
      for (let k = 0; k < n; k++) {
        const a = tipNew[k], b = tipNew[(k + 1) % n];
        const V = P.valleys[k];
        const cx = 2 * V.x - 0.5 * (a.x + b.x);
        const cy = 2 * V.y - 0.5 * (a.y + b.y);
        const c = mapPt(cx, cy);
        const e = mapPt(b.x, b.y);
        path.quadraticCurveTo(c[0], c[1], e[0], e[1]);
      }
      path.closePath();
      // 与原素材完全相同的叠层顺序：
      //   ① 深色外圈描边 width=10（同时给出外轮廓：路径外扩 5 素材单位）
      //   ② 原图裁剪进新轮廓（花纹不动，只被收缩的边缘裁掉；同时盖住深色描边的内半边）
      //   ③ 亮色内圈描边 width=5（露出深色外沿厚度 = (10-5)/2 = 2.5 素材单位）
      const c10 = mapPt(O.x + 10, O.y);
      const c00 = mapPt(O.x, O.y);
      const kMap = Math.hypot(c10[0] - c00[0], c10[1] - c00[1]) / 10;
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.lineWidth = 10 * kMap;
      ctx.strokeStyle = '#a9403e';
      ctx.stroke(path);
      ctx.lineWidth = 5 * kMap;
      ctx.strokeStyle = '#d14f4d';
      ctx.stroke(path);
      ctx.restore();
      // 花纹层最后画：原图按新轮廓裁剪后直接盖到轮廓内（贴到轮廓线为止，不再多裁一圈），
      // 被收缩边缘挡住的斑点切口正好藏在描边下，不会在体内出现悬空断口。
      ctx.save();
      ctx.clip(path);
      ctx.drawImage(img, 0, 0, S, S);
      ctx.restore();
    }, mob._spinA);
    return true;
  }
});

MobFX.register('leech', {
  drawBody(ctx, mob) {
    // 非链头体节：整条由链头一次画完（平滑一体），这里不画任何东西
    if (mob.leadId) return true;
    const game = (typeof window !== 'undefined') ? window.__game : null;
    const map = game && game._mobMap;
    const S = mob.drawSize || 24;
    const pts = [{ x: 0, y: 0 }];
    let cur = mob, guard = 0;
    while (cur && cur.chainNextId && guard++ < 200) {
      const nx = map && map.get(cur.chainNextId);
      if (!nx || nx.dead || nx.gone) break;
      pts.push({ x: nx.x - mob.x, y: nx.y - mob.y });
      cur = nx;
    }
    const wOut = Math.max(3, S * 0.66);
    const wIn = wOut * 0.62;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const stroke = (w, col) => {
      ctx.lineWidth = w; ctx.strokeStyle = col;
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      if (pts.length === 1) {
        const f = mob.facing || 0;
        ctx.lineTo(Math.cos(f) * S * 0.5, Math.sin(f) * S * 0.5);
      } else {
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      }
      ctx.stroke();
    };
    stroke(wOut, '#292929');
    stroke(wIn, '#333');
    // 头部两根突起：与兵蚁小牙同频（1.5Hz）同幅（0.05rad）开合
    const nowS = (typeof performance !== 'undefined' ? performance.now() : Date.now()) / 1000;
    if (mob._leechPhase == null) { mob._leechPhase = Math.random(); mob._leechT = nowS; }
    const dtA = Math.min(0.1, Math.max(0, nowS - (mob._leechT || nowS)));
    mob._leechT = nowS;
    const HZ = (typeof AntArt !== 'undefined' && AntArt.HZ) || 1.5;
    const amp = (typeof AntArt !== 'undefined' && AntArt.MANDIBLE_AMP) || 0.05;
    mob._leechPhase += dtA * HZ * (mob.chasing ? 2 : 1);
    if (mob._leechPhase > 1e6) mob._leechPhase -= 1e6;
    const swing = Math.sin(mob._leechPhase * TAU);
    let ha = mob.facing || 0;
    if (pts.length > 1) ha = Math.atan2(-pts[1].y, -pts[1].x);
    const fx = Math.cos(ha), fy = Math.sin(ha);
    const px = -fy, py = fx;
    const baseX = fx * wOut * 0.30, baseY = fy * wOut * 0.30;
    const spread = wOut * 0.20;
    ctx.strokeStyle = '#292929';
    ctx.lineWidth = Math.max(1.4, wOut * 0.17);
    for (const side of [-1, 1]) {
      const bx = baseX + px * spread * side, by = baseY + py * spread * side;
      const ang = ha + side * (0.24 + swing * amp);
      const len = wOut * 0.72;
      ctx.beginPath();
      ctx.moveTo(bx, by);
      ctx.quadraticCurveTo(
        bx + Math.cos(ang) * len * 0.55 + px * side * wOut * 0.05,
        by + Math.sin(ang) * len * 0.55 + py * side * wOut * 0.05,
        bx + Math.cos(ang) * len, by + Math.sin(ang) * len);
      ctx.stroke();
    }
    ctx.restore();
    return true;
  }
});

// ============================================================================
// 射击型生物（Hornet / Wasp）的 Super+ 特殊技（共享状态机）
//   · 召唤：蓄力 0.8s → 在身后召出至多 2 只低一档的同种生物（跟随母体）
//   · 旋转弹幕：蓄力 2s → 顺时针 3rad/s 绕大圈 5s，期间持续发射低一档导弹
// ============================================================================
MobFX._superSpecial = function (mob, st, dt, player) {
  const sp = st.special;
  if (!sp) return null;
  sp.t += dt;
  const def = this.defOf(mob) || {};
  if (sp.phase === 'windup') {
    const wind = (sp.kind === 'summon') ? 0.8 : 2.0;
    if (sp.t < wind) return { x: 0, y: 0 };
    sp.phase = 'run'; sp.t = 0; sp.fireT = 0;
    if (sp.kind === 'summon') {
      const kids = (mob.children || []).filter((c) => c && !c.dead);
      const need = Math.max(0, 2 - kids.length);
      const ri = (typeof RARITY_ORDER !== 'undefined') ? RARITY_ORDER.indexOf(mob.rarity) : -1;
      const cr = (ri > 0) ? RARITY_ORDER[ri - 1] : mob.rarity;
      for (let i = 0; i < need; i++) {
        (mob.pendingSummons || (mob.pendingSummons = [])).push({ slug: mob.type.slug, rarity: cr });
      }
    }
    return { x: 0, y: 0 };
  }
  if (sp.kind === 'summon') {
    if (sp.t >= 0.4) { st.special = null; st.specialCd = rand(10, 15); }
    return { x: 0, y: 0 };
  }
  // 旋转弹幕
  mob.facing = wrapAngle((mob.facing || 0) + 3 * dt);
  const ri = (typeof RARITY_ORDER !== 'undefined') ? RARITY_ORDER.indexOf(mob.rarity) : -1;
  const cr = (ri > 0) ? RARITY_ORDER[ri - 1] : mob.rarity;
  sp.fireT = (sp.fireT || 0) + dt;
  if (sp.fireT >= 0.12) {
    sp.fireT -= 0.12;
    const ang = mob.facing + rand(-0.15, 0.15);
    this.spawnShooterProjectile(mob, {
      kind: def.projKind || 'hornet', rarity: cr, dir: ang,
      speed: 1.6 * PLAYER_BASE_SPEED, radius: 8, drawSize: mob.drawSize * 0.3, life: 3.2,
      x: mob.x + Math.cos(ang) * (mob.r || 16) * 0.6,
      y: mob.y + Math.sin(ang) * (mob.r || 16) * 0.6
    });
  }
  if (sp.t >= 5) { st.special = null; st.specialCd = rand(10, 15); return { x: 0, y: 0 }; }
  const spd = 2.2 * PLAYER_BASE_SPEED;
  return { x: Math.cos(mob.facing) * spd, y: Math.sin(mob.facing) * spd };
};

// 生成一枚射击型投射物（Hornet 尾针 / Wasp 曲线导弹 / 特殊技的低一档导弹）
MobFX.spawnShooterProjectile = function (mob, opts) {
  const o = opts || {};
  const rarity = o.rarity || mob.rarity;
  const stats = (mob.type.rarityStats && mob.type.rarityStats[rarity]) || {};
  const mTypes = ((typeof combatTypeActive === 'function' && combatTypeActive(rarity)) && stats.types) ? stats.types : {};
  const kind = o.kind || (this.defOf(mob) && this.defOf(mob).projKind) || 'hornet';
  const dir = (o.dir != null) ? o.dir : 0;
  const speed = o.speed || (1.3 * PLAYER_BASE_SPEED);
  const p = {
    id: mob.netId + ':' + kind + ':' + (this._projectileSeq++),
    parentId: mob.netId,
    kind,
    x: (o.x != null) ? o.x : mob.x, y: (o.y != null) ? o.y : mob.y,
    facing: dir,
    vx: Math.cos(dir) * speed, vy: Math.sin(dir) * speed,
    hp: stats.missileHp || 1, maxHp: stats.missileHp || 1,
    dmg: stats.missileDmg || 0, armor: mob.armor || 0,
    dmgType: mTypes.missileDmg || mTypes.dmg || 'normal',
    hpType: mTypes.missileHp || 'normal',
    flight: true, dead: false, age: 0,
    radius: o.radius || 8, drawSize: o.drawSize || (mob.drawSize * 0.3),
    life: o.life || 2,
    curve: o.curve || ((kind === 'wasp') ? {
      baseAng: dir, speed, amp: WASP_CURVE_AMP, freq: WASP_CURVE_FREQ, t: 0, x0: (o.x != null) ? o.x : mob.x, y0: (o.y != null) ? o.y : mob.y
    } : null)
  };
  if (typeof EntityFX !== 'undefined' && EntityFX.spawn) EntityFX.spawn(p, 'projectile');
  (mob.pendingProjectiles || (mob.pendingProjectiles = [])).push(p);
  return p;
};

// Wasp（56.svg）：与 Hornet 完全相同的【挂载尾针子实体 + 瞄准/转体/蓄力/发射/重装】逻辑；
// 差异只在：尾针用 56.svg 独有的三角形（mob56_sting / 56_missile），飞行走正弦曲线，
// 速度 0.7x、摆动频率 0.2x（见 WASP_MISSILE_SPEED_K / WASP_CURVE_FREQ）。
MobFX.register('wasp', {
  tailKey: 'wasp',
  projKind: 'wasp',
  missileSpeedK: WASP_MISSILE_SPEED_K,
  missileCurve: { amp: WASP_CURVE_AMP, freq: WASP_CURVE_FREQ },
  artSvgOf() { return '56_empty'; },
  facingLocked: HORNET_DEF.facingLocked,
  draw: HORNET_DEF.draw,
  init: HORNET_DEF.init,
  tick: HORNET_DEF.tick,
  step: HORNET_DEF.step
});

// Leafbug / Golden Leafbug（43 / 73）：8 条腿摆动，螯（牙）保持静止
function _leafbugDraw(svgId) {
  return function (ctx, mob) {
    const size = mob.drawSize || 32;
    if (!(size > 1)) return false;
    const r = _partRec(svgId);
    if (!r.ready) return false;
    const cvs = [];
    for (let i = 0; i < r.tags.length; i++) { const cv = _partCanvas(r, i, size); if (!cv) return false; cvs.push(cv); }
    const anim = _mobAnimTime(mob);
    if (mob._legPhase == null) mob._legPhase = ((mob.seed || 0) % 1000) / 1000 * TAU;
    const sp = Math.hypot(mob.vx || 0, mob.vy || 0);
    // 腿摆动与移动速度成正比（速度为 0 时腿停住）；系数 0.07 = 原 0.05 × 1.4
    const rate = sp * 0.07;
    mob._legPhase = (mob._legPhase + rate * anim.dt) % 1000;
    const ph = mob._legPhase;
    _partFrame(ctx, mob, size, (S) => {
      const drawRot = (idx, pivotIdx, ang) => {
        const p = r.pivots[pivotIdx] || [60.893, 60.893];
        const q = _partPoint(r, p[0], p[1], S);
        ctx.save();
        ctx.translate(q[0], q[1]);
        if (ang) ctx.rotate(ang);
        ctx.drawImage(cvs[idx], -q[0], -q[1], S, S);
        ctx.restore();
      };
      for (let i = 0; i < 8; i++) drawRot(i, i, Math.sin(ph + i * 0.55) * 0.2);
      for (let i = 8; i < cvs.length; i++) ctx.drawImage(cvs[i], 0, 0, S, S);
    });
    return true;
  };
}
MobFX.register('leafbug', { init(mob) { _partRec('43'); }, drawBody: _leafbugDraw('43') });
MobFX.register('leafbug_shiny', { init(mob) { _partRec('73'); }, drawBody: _leafbugDraw('73') });

// Mantis（44）：6 条腿摆动，螯/牙保持静止
MobFX.register('mantis', {
  init(mob) { _partRec('44'); },
  facingLocked() { return true; },
  drawBody(ctx, mob) {
    const size = mob.drawSize || 32;
    if (!(size > 1)) return false;
    const r = _partRec('44');
    if (!r.ready) return false;
    const cvs = [];
    for (let i = 0; i < r.tags.length; i++) { const cv = _partCanvas(r, i, size); if (!cv) return false; cvs.push(cv); }
    const anim = _mobAnimTime(mob);
    if (mob._legPhase == null) mob._legPhase = ((mob.seed || 0) % 1000) / 1000 * TAU;
    const sp = Math.hypot(mob.vx || 0, mob.vy || 0);
    // 腿摆动与移动速度成正比（速度为 0 时腿停住）；系数 0.07 = 原 0.05 × 1.4
    const rate = sp * 0.07;
    mob._legPhase = (mob._legPhase + rate * anim.dt) % 1000;
    const ph = mob._legPhase;
    _partFrame(ctx, mob, size, (S) => {
      const drawRot = (idx, pivotIdx, ang) => {
        const p = r.pivots[pivotIdx] || [59.714, 59.714];
        const q = _partPoint(r, p[0], p[1], S);
        ctx.save();
        ctx.translate(q[0], q[1]);
        if (ang) ctx.rotate(ang);
        ctx.drawImage(cvs[idx], -q[0], -q[1], S, S);
        ctx.restore();
      };
      for (let i = 0; i < 6; i++) drawRot(i, i, Math.sin(ph + i * 0.7) * 0.2);
      for (let i = 6; i < cvs.length; i++) ctx.drawImage(cvs[i], 0, 0, S, S);
    });
    return true;
  }
});

// Shell：吐珍珠的转头动作期间锁定朝向（不让引擎按移动方向覆盖 AI 设定的朝向）
MobFX.register('shell', {
  facingLocked(mob) { return !!(mob && mob.pearlWind); },
});

// ============================================================================
// Sewers 生物表现（Fly / Moth 翅膀快速扑扇；Silverfish 6 条腿摆动）
// ============================================================================
// Fly（42）/ Moth（53）：翅膀绕翅根铰链高频扑扇（左右翅对称于素材对角线，反相摆动）。
function _wingFlapDraw(svgId, wingIdx, cfg) {
  return function (ctx, mob) {
    const size = mob.drawSize || 32;
    if (!(size > 1)) return false;
    const r = _partRec(svgId);
    if (!r.ready) return false;
    const cvs = [];
    for (let i = 0; i < r.tags.length; i++) { const cv = _partCanvas(r, i, size); if (!cv) return false; cvs.push(cv); }
    const anim = _mobAnimTime(mob);
    const seed = ((mob.seed || 0) % 1000) / 1000 * TAU;
    const ph = anim.now * (cfg.rate || 36) + seed;
    const amp = cfg.amp || 0.35;
    _partFrame(ctx, mob, size, (S) => {
      const drawRot = (idx, ang) => {
        const p = r.pivots[idx] || [55, 55];
        const q = _partPoint(r, p[0], p[1], S);
        ctx.save();
        ctx.translate(q[0], q[1]);
        if (ang) ctx.rotate(ang);
        ctx.drawImage(cvs[idx], -q[0], -q[1], S, S);
        ctx.restore();
      };
      for (let i = 0; i < cvs.length; i++) {
        const wi = wingIdx.indexOf(i);
        if (wi < 0) { ctx.drawImage(cvs[i], 0, 0, S, S); continue; }
        drawRot(i, Math.sin(ph) * amp * (wi === 0 ? 1 : -1));
      }
    });
    return true;
  };
}
MobFX.register('fly', {
  init(mob) { _partRec('42'); },
  drawBody: _wingFlapDraw('42', [2, 3], { rate: 38, amp: 0.38 })
});
MobFX.register('moth', {
  init(mob) { _partRec('53'); },
  drawBody: _wingFlapDraw('53', [6, 7], { rate: 32, amp: 0.34 })
});

// Silverfish（80）：6 条腿（path 0..5）绕身体中心摆动 —— 与 Mantis 同一套相位/幅度，
// 频率与移动速度成正比（速度为 0 时腿停住）；其余部件（身体/触角/尾须）原样绘制。
MobFX.register('silverfish', {
  init(mob) { _partRec('80'); },
  drawBody(ctx, mob) {
    const size = mob.drawSize || 32;
    if (!(size > 1)) return false;
    const r = _partRec('80');
    if (!r.ready) return false;
    const cvs = [];
    for (let i = 0; i < r.tags.length; i++) { const cv = _partCanvas(r, i, size); if (!cv) return false; cvs.push(cv); }
    const anim = _mobAnimTime(mob);
    if (mob._legPhase == null) mob._legPhase = ((mob.seed || 0) % 1000) / 1000 * TAU;
    const sp = Math.hypot(mob.vx || 0, mob.vy || 0);
    // 与 Mantis 同一系数（0.07）：腿摆动速度与移动速度成正比（速度为 0 时腿停住）
    const rate = sp * 0.07;
    mob._legPhase = (mob._legPhase + rate * anim.dt) % 1000;
    const ph = mob._legPhase;
    _partFrame(ctx, mob, size, (S) => {
      const drawRot = (idx, ang) => {
        const p = r.pivots[idx] || [55, 55];
        const q = _partPoint(r, p[0], p[1], S);
        ctx.save();
        ctx.translate(q[0], q[1]);
        if (ang) ctx.rotate(ang);
        ctx.drawImage(cvs[idx], -q[0], -q[1], S, S);
        ctx.restore();
      };
      for (let i = 0; i < cvs.length; i++) {
        if (i < 6) drawRot(i, Math.sin(ph + i * 0.7) * 0.2);
        else ctx.drawImage(cvs[i], 0, 0, S, S);
      }
    });
    return true;
  }
});
