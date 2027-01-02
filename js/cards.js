// cards.js — 卡牌渲染接口：稀有度「双色圆角底板」+ 素材（纯图形）+ i18n 名称文字
// 参照成品卡（Antennae_29 / Dark_Mark_29）：
//   - 外框 = 同等级颜色偏深（圆角方），内板 = 同色纯色（更亮）；
//   - 图形与名称由素材/文字层共同构成：图形取 petal/ 里【已去除名称字母、已居中】的纯素材，
//     名称文字按原字母的位置与大小实时绘制（白字 + 黑描边 + Ubuntu 800）；
//   - 全程纯色，无任何渐变。
//
// 名称文本一律来自 i18N（Petals/<slug>/Name），因此切换译文包时卡面文字随之改变，
// 而图形的位置/大小与原版像素级一致（布局参数见 assets/data/petal-metrics.js）。
//
// 素材里烘焙了一层底板色（如 common 的 #cfcfcf）。做法：取素材原文，把非白(#fff)/非黑(#000)
// 的颜色统一换成稀有度色，白与黑原样保留 —— 于是素材的底板与内板同色融为一体，只剩图形与名称。
'use strict';

const CardRenderer = (function () {
  const _tinted = {};   // svgId -> dataURL（已收紧画布的卡面素材）
  const _raw = {};      // svgId -> Promise<string|null>（petal/ 素材原文）
  const _winW = {};     // svgId -> number（卡面统一窗口宽：多体花瓣直径换算用）
  const _entWinW = {};  // svgId -> number（实体统一窗口宽：多体花瓣直径换算用）
  // 完整窗口 [x, y, w, h]（素材自身的 viewBox 坐标）：把"素材坐标 -> 屏幕像素"的换算
  // 交给需要精确对位的绘制方（例如按眼眶定位的眼珠）。两条管线窗口比例不同，必须各存一份。
  const _artWin = {};   // svgId -> [x,y,w,h]（卡面管线）
  const _entWin = {};   // svgId -> [x,y,w,h]（实体管线）

  // 统一缩放参数见下方 PETAL_ART_REF（Basic vb = 所有花瓣共用的窗口尺寸）。
  // 装填阴影角位移的「缓入」参数（drawReload 用）：
  //   POW   > 1 表示越转越快；越大末段越快（要求"最后快一点"）
  //   FLOOR 线性分量下限：保证起步瞬间角速度不为 0（否则看起来像卡住不动）
  // POW=2.5、FLOOR=0.12 -> 角速度从 0.12 升到 2.32（约 19 倍）；
  // 时间过半时只转过 21.6%，最后 20% 的时间转过 40% —— 末段明显更快。
  const RELOAD_EASE_POW = 2.5;
  const RELOAD_EASE_FLOOR = 0.12;
  // 花瓣本体在卡面里的额外上移量（占内板高度的比例）。
  // 图形已按实测中心居中，此上移给底部名称文字让位。
  const ART_LIFT = 0.11;

  function hexToRgb(hex) {
    hex = (hex || '#888888').replace('#', '');
    if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
    const n = parseInt(hex, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  // 同色偏深（用于卡牌外框）
  function darken(color, amt) {
    const [r, g, b] = hexToRgb(color);
    const f = (v) => Math.max(0, Math.round(v * (1 - amt)));
    return `rgb(${f(r)},${f(g)},${f(b)})`;
  }
  function rarityColor(rarity) {
    return (RARITIES[rarity] && RARITIES[rarity].color) || '#9aa3a0';
  }

  // 唯一素材来源：assets/petals/（无名称字母、图形居中、viewBox 不变）。
  // 带 ASSET_VER：素材内容变化但文件名不变时靠它强制刷新浏览器缓存。
  // 卡面名称由 i18n 实时绘制，不依赖素材中的文字。
  //
  // 【位图花瓣】：素材不是 SVG（项目第一张 .png）时，路径取 type.art、跳过取文本那一步。
  // 返回 null 让调用方走位图分支 —— 不要在这里回退到 <id>.svg，那个文件根本不存在。
  function rasterOf(svgId) {
    const t = (typeof getPetal === 'function') ? getPetal(svgId) : null;
    return (t && t.raster && t.art) ? t.art : null;
  }
  function loadRaw(svgId) {
    if (_raw[svgId]) return _raw[svgId];
    if (rasterOf(svgId)) { _raw[svgId] = Promise.resolve(null); return _raw[svgId]; }
    _raw[svgId] = fetch('assets/petals/' + svgId + '.svg?v=' + ASSET_VER)
      .then((r) => (r.ok ? r.text() : null))
      .catch(() => null);
    return _raw[svgId];
  }

  // 素材原样渲染，不改色：花瓣图形自带灰描边与高光，背景透明。

  // —— 统一缩放比例 ——
  // 所有花瓣共用同一个窗口尺寸（= Basic 的对应基准），窗口中心取各自锚点：
  //   · 卡面基准 = Basic 的 vb 尺寸（68.2557×79.3829），锚点取图形实测中心；
  //   · 实体基准 = Basic 实体的实测内容包围盒尺寸；
  //   · 素材里小就是小、大就是大；内容超出窗口时只放大窗口到刚好包住，不缩小画面。
  const PETAL_CARD_REF = [68.2557, 79.3829];   // Basic vb 宽高 = 卡面统一基准
  // 实体统一基准 = Basic(1.svg) 的离线实测内容包围盒。
  // tools/analyze_petals.py 量得：外层圆 32.858、内层高光 24.286，两者同心。
  // 使用常量而非运行时异步测量：避免首帧未就绪时尺寸与之后不一致。
  // 注意：卡面基准(68.2557) 与实体基准(32.858) 本来就不同 —— 卡面要把下半部分
  //   留给名称文字，所以图形只占框 48%；实体则占满框。这个差异对【所有花瓣一致】，
  //   花瓣之间的相对大小（bb/基准）两边完全相同，因此不需要也不应该把两个数强行相等。
  const PETAL_ENT_REF = [32.858, 32.858];      // Basic 内容包围盒（离线实测常量）

  const _bb = {};    // svgId -> [x, y, w, h] | null（离屏 getBBox 实测内容包围盒）
  // svgId -> [{ fill, x, y, w, h }]：每条 path 的实测包围盒（同一次离屏测量顺手记下）。
  // 用途：需要"素材里某一块图形朝哪边"的时候（蒲公英的白色绒球方位）。
  const _bbParts = {};
  // 实体绘制直径：素材窗口相对 Basic 参考窗口的比例 × 基准直径。
  // 世界与卡面用的是【同一套以 Basic 为基准的比例】（卡面窗口 79.38 / 实体窗口 32.86），
  // 所以卡面上占多大比例，世界里就占多大；不再一律塞进同一个方框（否则素材大的一律缩水）。
  function entityArtSize(svgId, base) {
    const w = _entWin[svgId];
    if (!w) return base;
    const ref = Math.max(PETAL_ENT_REF[0], PETAL_ENT_REF[1]) || 1;
    const k = Math.max(w[2], w[3]) / ref;
    return base * (k > 0 ? k : 1);
  }
  // 实测 SVG 内容包围盒（含 <g transform> 的整体范围）。
  function measureBox(svgId, svgText) {
    if (_bb[svgId] !== undefined) return _bb[svgId];
    let bb = null;
    try {
      const box = document.createElement('div');
      box.style.cssText =
        'position:absolute;left:-9999px;top:0;width:120px;height:120px;' +
        'overflow:hidden;opacity:0;pointer-events:none;';
      document.body.appendChild(box);
      const variant = (typeof PetalFX !== 'undefined' && PetalFX.artVariant)
        ? PetalFX.artVariant(svgId, svgText) : null;
      box.innerHTML = variant || svgText;
      const svg = box.querySelector('svg');
      if (svg && svg.getBBox) {
        const b = svg.getBBox();
        if (b.width > 0 && b.height > 0) bb = [b.x, b.y, b.width, b.height];
        // 分块包围盒（只对少量 path 的素材做，开销可忽略）：
        // 按 fill 取重心即可回答"白球在哪一边"，不需要引入任何素材专用常量。
        const nodes = svg.querySelectorAll ? svg.querySelectorAll('path') : null;
        if (nodes && nodes.length && nodes.length <= 12) {
          const parts = [];
          for (const n of nodes) {
            try {
              const pb = n.getBBox();
              if (!(pb.width > 0 && pb.height > 0)) continue;
              parts.push({
                fill: (n.getAttribute('fill') || '').toLowerCase(),
                x: pb.x, y: pb.y, w: pb.width, h: pb.height
              });
            } catch (e) { /* 单条失败不影响整体测量 */ }
          }
          if (parts.length) _bbParts[svgId] = parts;
        }
      }
      box.remove();
    } catch (e) { bb = null; }
    _bb[svgId] = bb;
    return bb;
  }

  // 统一窗口 viewBox：[cx, cy] 处放【正方形】窗口，边长取 ref 与内容的较大者。
  // 【必须是正方形】：这个窗口会改写成 viewBox，随后 <img> 被 drawImage(img,0,0,S,S)
  // 画进正方形画布 —— 而 drawImage 带显式目标尺寸时会【拉伸】，
  // 所以非正方形窗口会把瘦长的素材横向压扁（Missile 看起来"扁"就是这么来的）。
  // 正方形窗口 = 内在宽高比 1:1，drawImage 不再变形；素材自身的宽高比由 SVG 内部
  // 的 xMidYMid meet 保住。
  function uniformWindow(cx, cy, bw, bh, refW, refH) {
    const s = Math.max(refW || 0, refH || 0, bw || 0, bh || 0);
    return [cx - s / 2, cy - s / 2, s, s];
  }

  // ---- 多体花瓣（Light）----
  // 数量（N）由数据层给出，唯一来源是 data.js 的 PETAL_SUB_COUNT（见 lightSubCount）。
  // 官方维基 + 本作实装口径：common 1 / unusual,rare 2 / epic,legendary 3 /
  //   mythic,ultra 5 / super,eternal 6（顶层 6 个对应 Duplicator 天赋效果）。
  //   另外 Ant Egg 是 light 型、每档都是 4 个实体 -> 也需要 4 这一档。
  // 【卡面数量必须与实体数量一致】：两者都由 lightSubCount() 决定，
  // 卡面取不到对应档位就会退回"1 个"，看起来像"卡面和实际数量对不上"。
  // 所有排布都以「单个 Light 的直径 D」为单位，卡面与实体共用同一套布局：
  //   1 -> 单个居中
  //   2 -> 平行并排，中间留缝，不越出卡面
  //   3 -> 三角形
  //   4 -> 正方形（4 点环，Ant Egg）—— 与 5/6 同一个 lightRing 生成器，只是环上 4 个方向
  //   5 -> 五边形紧贴，中心留空
  //   6 -> 更紧贴、轻微交叠，逐个叠压（风车感）
  function lightRing(n, r, k, start) {
    const out = [];
    for (let i = 0; i < n; i++) {
      const a = start + i * Math.PI * 2 / n;
      out.push({ x: Math.cos(a) * r, y: Math.sin(a) * r, k });
    }
    return out;
  }
  // x/y 以 D 为单位，k = 该实例相对单体的缩放
  const LIGHT_LAYOUTS = {
    1: [{ x: 0, y: 0, k: 1 }],
    2: [{ x: -0.62, y: 0, k: 0.9 }, { x: 0.62, y: 0, k: 0.9 }],
    3: [
      { x: 0, y: -0.62, k: 0.85 },
      { x: -0.537, y: 0.31, k: 0.85 },
      { x: 0.537, y: 0.31, k: 0.85 }
    ],
    // 4（Ant Egg）：【官方卡面实测】（官方 88×97 截图，卡面内板 66×66）：
    //   · 单蛋 ⌀ 26px = 内板宽 39.4%；相邻圆心距 = 0.50 蛋径（重叠半个半径 → 4 个蛋叠成"一坨"）；
    //   · 簇宽 = 2r + d = 52px = 内板宽 78.8%、簇高 49px = 74.2%；簇心在内板 37.9% 高处；
    //   · 画序：右 / 左 / 下 → 【上蛋最后画】= 压在最上层（官方截图里上蛋轮廓是一整圈）。
    // 布局单位：x/y 以 D 计（D = 单蛋像素直径），k = 素材缩放（单蛋 d = k·D）；
    // 实机截图校准（dev/_egg_live.js 逐次量）：k=0.73 → 单蛋 37.8% / 簇 73.3%（都偏小约 5%），
    //   再 ×1.07 ⇒ k = 0.78、r = 0.5·k = 0.39（圆心距 = 0.5 蛋径 → 簇宽 = 2d = 78.8% 对上官方）。
    // （更早：r=0.60/k=0.72 → 蛋 34.7%、簇 94.7%（蛋小、摊太开）；k=0.82/r=0.41 → 蛋 44.4% 偏大 13%。）
    4: [
      { x: 0.39, y: 0, k: 0.78 },         // 右
      { x: -0.39, y: 0, k: 0.78 },        // 左
      { x: 0, y: 0.39, k: 0.78 },         // 下
      { x: 0, y: -0.39, k: 0.78 }         // 上（最后画 = 最上层）
    ],
    // Mythic 及以上的多光点卡面【更紧凑】：半径从 0.68D 收到 0.60D / 0.58D，
    // 光点之间靠得更近（Mythic 5 个 ≈0.71D 间距、更高稀有度 6 个 ≈0.58D 间距），
    // 单体大小不变，所以只是"挤得更紧"，不会显得变小。
    5: lightRing(5, 0.60, 0.88, -Math.PI / 2),
    6: lightRing(6, 0.58, 0.88, -Math.PI / 2),
    // 7 / 8：Duplicator 把 Light 等顶档多体（5 个）继续加到 6~8 个时的卡面排布
    7: lightRing(7, 0.58, 0.82, -Math.PI / 2),
    8: lightRing(8, 0.58, 0.78, -Math.PI / 2)
  };
  // 单体花瓣被 Duplicator（Super 级最左侧 +1）变出第二份时的卡面：
  // 两张略微错位、叠在一起（不是 Light 那种并排留缝）。
  const DUP_PAIR_LAYOUT = [
    { x: -0.16, y: -0.10, k: 0.92, rot: -0.10 },
    { x: 0.16, y: 0.10, k: 0.92, rot: 0.10 }
  ];

  // ---- 阵型型多体（Stinger 起；以后同类花瓣在此登记）----
  // 与 LIGHT_LAYOUTS 的关键区别：每个实例可带【自己的朝向】rot（相对单体朝向的额外旋转），
  // 因为阵型型要求"实体排布与卡面完全相同"，而卡面各朝向并不一致。
  // 单位与 LIGHT_LAYOUTS 相同（x/y 以单体直径 D 计，k = 相对单体缩放）；
  // 单体 Stinger 造型 ≙ 尖端向右 —— 故 rot=0 表示"与单体朝向一致"。
  function formRing(n, r, k, start, inward) {
    const out = [];
    for (let i = 0; i < n; i++) {
      const a = start + i * Math.PI * 2 / n;
      // inward：额外旋转 (a + π)，把"尖端朝右"改成【尖端朝向中心】
      out.push({ x: Math.cos(a) * r, y: Math.sin(a) * r, k, rot: inward ? a + Math.PI : 0 });
    }
    return out;
  }
  function evenlyRotated(layout) {
    const step = layout.length ? TAU / layout.length : 0;
    return layout.map((part, i) => ({ ...part, rot: i * step }));
  }
  // Stinger：
  //   3 个（Mythic） -> 三个交错围成【空心】的大三角，顶点朝右；每个朝向都与单体一致
  //   5 个（Ultra+） -> 围成一圈，【尖端朝向中心】
  // 半径 r（单位 D = 单体直径）。相邻实例的中心距 = 2·r·sin(π/n)：
  //   n=3 -> 1.732r      n=5 -> 1.176r
  // 【卡面】用 r；【实装（世界里的站位）】用 entity 里那一份 —— 用户口径：
  // 图标保持原样，只有玩家身上那一簇要缩到原半径的一半。
  //   卡面 3 个 0.88 / 5 个 0.95  ->  实装 0.44 / 0.475。
  const STINGER_LAYOUTS = {
    3: formRing(3, 0.88, 1, 0, false),
    5: formRing(5, 0.95, 1, -Math.PI / 2, true),
    // entity 可以按【实例数】索引（也兼容老写法：直接给一个数组 = 3 个时的站位）
    entity: {
      3: formRing(3, 0.44, 1, 0, false),
      5: formRing(5, 0.475, 1, -Math.PI / 2, true)
    }
  };
  // Duplicator 可把 Stinger 变成 2/4/6/7/8 个：卡面与实装按同一规则补齐（实装半径 = 卡面一半）
  for (const n of [2, 4, 6, 7, 8]) {
    const r = (n <= 4) ? 0.86 : (0.92 + (n - 5) * 0.04);
    STINGER_LAYOUTS[n] = formRing(n, r, 1, -Math.PI / 2, true);
    STINGER_LAYOUTS.entity[n] = formRing(n, r * 0.5, 1, -Math.PI / 2, true);
  }
  // Peas：4 个绿色小球（单个小球才是实体），排布是【菱形】（上/右/下/左），并非 2×2 网格。
  // 形状完全由原 44.svg 实测复现（tools/analyze_petals.py 量的原始四球素材）：
  //   4 个球心 (67.143,55) (55,67.143) (42.857,55) (55,42.857)，即菱形半径 12.143；
  //   每颗球本体直径 24.286（高光 15.715）。
  //   -> 菱形半径 / 球径 = 12.143 / 24.286 = 0.5（相邻球心距 17.18 = 0.707 球径，部分重合）。
  // 现在 44.svg 是【单颗球、直径 23.001 = 0.7 × rose】，
  // 所以半径按同一比例换算：r = 12.143 / 23.001 = 0.5279（单位 = 单球直径 D）。
  // 于是卡面 4 球的相对间距与原始素材完全一致，只是整体缩到 0.7×rose。
  function formDiamond(r, k) {
    return [
      { x: 0, y: -r, k, rot: 0, part: 0 },   // 上
      { x: r, y: 0, k, rot: 0, part: 1 },    // 右
      { x: 0, y: r, k, rot: 0, part: 2 },    // 下
      { x: -r, y: 0, k, rot: 0, part: 3 }    // 左
    ];
  }
  // 与 Stinger【完全相同的约定】，没有任何 Peas 专属系数：
  //   · k = 1 —— 子体就是素材本身，不做额外缩放；x/y 的单位是 D（管线实测的单体直径）。
  //   · 卡面与实体用同一套 k / r，所以两边比例天然一致（不存在 1/k 补偿之类的特例）。
  // r = 0.5279 是【原素材实测比例】的等比换算：
  //   原始四球：菱形半径 12.143、球径 24.286 -> r/球径 = 0.5
  //   现在单球径缩到 23.001（0.7×rose），但菱形间距沿用原始绝对值 12.143
  //   -> r = 12.143 / 23.001 = 0.5279（相邻球心距 = 0.747 球径，仍部分重合，与原图观感一致）
  const PEAS_LAYOUTS = { 4: formDiamond(0.5279, 1) };
  // Duplicator 加到 5/6/7 颗：环上均匀排布，整体外接半径与 4 颗菱形保持同一量级
  for (const n of [5, 6, 7]) {
    const k = (n === 5) ? 0.85 : (n === 6 ? 0.78 : 0.72);
    const r = k * 0.425 / Math.sin(Math.PI / n);
    PEAS_LAYOUTS[n] = formRing(n, r, k, -Math.PI / 2, false);
  }
  // Sand：N 个粒子紧贴排成正 N 边形（相邻中心距 = 1D），4→方形 / 5→五边形 / 6→六边形 / 7→七边形。
  // Duplicator 每级 +1 粒子（4+级数，封顶 7）→ 实体与卡面都按实际粒子数取布局。
  const SAND_LAYOUTS = {};
  for (const n of [4, 5, 6, 7]) {
    const r = 0.5 / Math.sin(Math.PI / n);
    SAND_LAYOUTS[n] = formRing(n, r, 1, -Math.PI / 2, false);
  }
  const ORANGE_LAYOUTS = {
    3: evenlyRotated(formRing(3, 0.58 / Math.sqrt(3), 0.72 * 1.3, -Math.PI / 2, false))
  };
  // Duplicator 加到 4/5/6 瓣（官方上限 6）
  for (const n of [4, 5, 6]) {
    const k = (n === 4) ? 0.86 : (n === 5 ? 0.80 : 0.74);
    const r = k * 0.425 / Math.sin(Math.PI / n);
    ORANGE_LAYOUTS[n] = evenlyRotated(formRing(n, r, k, -Math.PI / 2, false));
  }
  // Dandelion：实体是【Light 型】（每体各占一个轨道位，不锁阵型），卡面走【官方口径】。
  // 下面每个数都是从官方卡面逐像素量出来的（wiki 的神话/究极/超级/永恒四张 180px 卡）：
  //   · 每颗绒球按【原大】画（k = 1）：神话卡单颗绒球直径 51px，与普通卡 53px 基本同大，
  //     之前那种把每颗缩到 0.62 的写法是错的（用户口径：蒲公英图标不对）。
  //   · n 颗排在同一个环上，环半径 = 0.5 × 绒球直径：2 颗时两圈正好相切，
  //     3 颗时相邻两圈交叠 0.13D（实测圆心距 45px / 圈径 51px）。
  //   · 方位角从【正右】起算：a = i·2π/n（不是正上）。
  //   · 朝向 = a + π/2 - π/n —— 官方值：2 颗时等于 a（右 0°／左 180°，两条茎一上一下穿过簇心），
  //     3 颗时等于 a + 30°（实测 -87.5°／+31.7°／+146.4°，误差 3° 以内）。
  // 环半径的单位是「单体直径 D」，而 cards.js 里的 D = 【素材内容宽】（含茎那一段），
  // 所以先把绒球自己的直径（#cfcfcf 包围盒）换算到同一个 D，再乘 0.5。
  // 整簇还要对准【绒球中心】而不是素材内容中心 —— 内容中心被茎拽偏了 0.05D／0.21D。
  const DANDELION_SVG_ID = 15;
  // 【只用 _bbParts】每条 path 的包围盒都是【素材局部坐标】（不含外层 g 的 translate），
  // 而 _bb 是根 svg 坐标（已含 translate）—— 两者混用会整体偏 1.175／11.76。
  // 内容包围盒因此也由 parts 的并集现算，保证和绒球中心同一个坐标系。
  function dandelionRing() {
    const parts = _bbParts[DANDELION_SVG_ID];
    let d = 0, rcx = 0, rcy = 0;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    if (parts) {
      for (const p of parts) {
        if (p.x < x0) x0 = p.x;
        if (p.y < y0) y0 = p.y;
        if (p.x + p.w > x1) x1 = p.x + p.w;
        if (p.y + p.h > y1) y1 = p.y + p.h;
        if ((p.fill || '') === '#cfcfcf') {
          d = Math.max(d, p.w, p.h);
          rcx = p.x + p.w / 2; rcy = p.y + p.h / 2;
        }
      }
    }
    const w = x1 - x0, h = y1 - y0;
    // 素材还没量完（首帧）：先用实测兜底值，量完自动换成精确值
    if (!(d > 0) || !(w > 0) || !isFinite(w)) return { r: 0.464, ox: 0.036, oy: 0.143 };
    return {
      r: 0.5 * d / w,
      ox: (rcx - (x0 + w / 2)) / w,
      oy: (rcy - (y0 + h / 2)) / w
    };
  }
  function dandelionCardLayout(n) {
    return () => {
      const g = dandelionRing();
      const step = TAU / n;
      const out = [];
      for (let i = 0; i < n; i++) {
        const a = i * step;
        const rot = a + Math.PI / 2 - Math.PI / n;
        // 朝向 rot 是绕【素材框中心】转的，而绒球本身在框内偏了 (ox, oy)，
        // 所以让「转过之后的绒球」落在环上：画点 = 目标点 - R(rot)·(ox, oy)。
        const cs = Math.cos(rot), sn = Math.sin(rot);
        out.push({
          x: Math.cos(a) * g.r - (g.ox * cs - g.oy * sn),
          y: Math.sin(a) * g.r - (g.ox * sn + g.oy * cs),
          k: 1,
          rot
        });
      }
      return out;
    };
  }
  const DANDELION_LAYOUTS = {};
  // 2/3 为官方卡面；4/5/6 = Duplicator 叠加后的档位（同一套实测环公式）
  for (const n of [2, 3, 4, 5, 6]) DANDELION_LAYOUTS[n] = dandelionCardLayout(n);
  // 阵型型花瓣的布局总表：slug -> { 实体数: 布局 }。新增此类花瓣只需在这里加一项。
  // 值可以是布局数组，也可以是 () => 布局 的函数（绘制时现算，可读素材实测尺寸）。
  // Grapes：官方 10.svg 是 4 颗葡萄按菱形排列（单颗直径 D=24.286，中心距 12.143 = 0.5D）。
  // 单颗素材由 artVariant 从 10.svg 拆出，这里按官方实测排布还原菱形（上/右/下/左）。
  const GRAPES_LAYOUTS = { 4: formDiamond(0.5, 1) };
  for (const n of [5, 6, 7, 8]) {
    const k = (n === 5) ? 0.85 : (n === 6 ? 0.78 : (n === 7 ? 0.72 : 0.66));
    const r = k * 0.5 / Math.sin(Math.PI / n);
    GRAPES_LAYOUTS[n] = formRing(n, r, k, -Math.PI / 2, false);
  }
  // Dahlia：官方 38.svg 是 3 朵迷你玫瑰（单朵直径 D=24.286）按等边三角排列：
  // 实测圆心相对素材内容框中心（单位 D）：右(0.4414,0)、左下(-0.4410,0.5095)、左上(-0.4410,-0.5092)。
  const DAHLIA_LAYOUTS = {
    3: [
      { x: 0.4414, y: 0.0001, k: 1, rot: 0 },
      { x: -0.4410, y: 0.5095, k: 1, rot: 0 },
      { x: -0.4410, y: -0.5092, k: 1, rot: 0 }
    ],
    4: formDiamond(0.5, 1)
  };
  for (const n of [5, 6]) {
    const k = (n === 5) ? 1 : 0.86;
    const r = k * 0.5 / Math.sin(Math.PI / n);
    DAHLIA_LAYOUTS[n] = formRing(n, r, k, -Math.PI / 2, false);
  }
  // Dust：官方 111.svg 是 3 颗正六边形粒子（单颗宽 D=20.1）按三角排列：
  // 实测中心相对内容框中心（单位 D）：右(0.5330,-0.0030)、左下(-0.5312,0.6179)、左上(-0.5372,-0.6140)。
  // Duplicator 加到 4~7 颗时排成紧凑正 N 边形（相邻中心距 = 1D）。
  const DUST_LAYOUTS = {
    3: [
      { x: 0.5330, y: -0.0030, k: 1, rot: 0 },
      { x: -0.5312, y: 0.6179, k: 1, rot: 0 },
      { x: -0.5372, y: -0.6140, k: 1, rot: 0 }
    ]
  };
  for (const n of [4, 5, 6, 7]) {
    const r = 0.5 / Math.sin(Math.PI / n);
    DUST_LAYOUTS[n] = formRing(n, r, 1, 0, false);
  }
  const FORMATION_LAYOUTS = {
    stinger: STINGER_LAYOUTS, blood_stinger: STINGER_LAYOUTS,
    peas: PEAS_LAYOUTS, orange: ORANGE_LAYOUTS,
    dandelion: DANDELION_LAYOUTS, sand: SAND_LAYOUTS,
    grapes: GRAPES_LAYOUTS, dahlia: DAHLIA_LAYOUTS, dust: DUST_LAYOUTS
  };
  // 素材"头部"方位（有方向的花瓣才有，如蒲公英的绒球）：只问 PetalFX，不在这里写数值。
  function cardArtTip(t) {
    if (typeof PetalFX === 'undefined' || !PetalFX.artTip) return 0;
    return PetalFX.artTip(t) || 0;
  }

  // 该花瓣在【实体】里由几个独立光点组成（Light 多体；其他花瓣 = 1）。
  // 实体的每个光点各占一个轨道位，等同"装了 N 个单体 Light"，不套用卡面的紧凑排布。
  // 数量唯一来源是数据层 type.subCount（PETAL_SUB_COUNT），这里不再按 slug 特判。
  function lightSubCount(type, rarity) {
    if (!type || !type.subCount) return 1;
    return type.subCount[rarity] || 1;
  }

  // Duplicator 天赋：某张卡的有效子体数（实体 / 卡面 / 快照 / 重装 共用唯一口径）。
  //   dupLv: 天赋等级 0..4；isLeftmost: 是否主槽最左侧已装备花瓣
  //   · 不可堆叠 / Coral / Broccoli(dupAffected=false) 不受影响；
  //   · Lv1/Lv2：基础 >=2 的多体花瓣每级 +1（Sand 等 dupPerLevel 同样每级 +1，封顶 dupMaxCount）；
  //   · Lv3：最左侧花瓣再 +1（多体再 +1；单体 -> 2 体，卡面画成两张错位叠放）；
  //   · Lv4：Lv3 的最左加成对 eternal / unique 也生效（Lv3 时它们除外）；
  //   · 封顶：dupMaxCount（Orange 6 / Sand 7 / Dust 7）或默认 8。
  function dupCount(type, rarity, dupLv, isLeftmost) {
    const base = lightSubCount(type, rarity);
    const lv = dupLv | 0;
    if (!type || lv <= 0) return base;
    if (type.stackable === false) return base;
    if (type.coralSplit || type.dupAffected === false) return base;
    if (type.dupPerLevel) return Math.min(type.dupMaxCount || 7, base + lv);
    let n = base;
    if (base >= 2) n += Math.min(lv, 2);
    if (lv >= 3 && isLeftmost) {
      const gated = (rarity === 'eternal' || rarity === 'unique');
      if (!gated || lv >= 4) n += 1;
    }
    return Math.min(type.dupMaxCount || 8, Math.max(base, n));
  }

  // 主槽里最左侧已装备的花瓣槽位（跳过空槽与饰品；与服务端 _syncPetals 的 equipped[0] 同口径）
  function leftmostSlot(player) {
    const slots = (player && player.slots) || [];
    for (let i = 0; i < slots.length; i++) {
      const c = slots[i];
      if (!c || !c.type) continue;
      if (c.type.accessory) continue;
      return i;
    }
    return -1;
  }

  // 玩家某槽位这张卡的实际子体数（含 Duplicator）；slotIndex 为空按非最左处理
  function petalCountOf(player, card, slotIndex) {
    if (!card || !card.type) return 1;
    const lv = (player && player.talentDuplicator) | 0;
    const left = (lv >= 3 && slotIndex != null && slotIndex === leftmostSlot(player));
    return dupCount(card.type, card.rarity, lv, left);
  }

  // 该花瓣的多体布局（卡面用）；非多体花瓣返回 null。
  // 不再写死 light：任何 lightSubCount > 1 的花瓣（Light、Pollen……）卡面都按
  // 同样的 N 体布局绘制，卡面与实体数量严格一致。
  function multiLayout(svgId, rarity, nOverride) {
    const t = (typeof getPetal === 'function') ? getPetal(svgId) : null;
    if (!t) return null;
    const baseN = lightSubCount(t, rarity);
    const n = (nOverride > 0) ? (nOverride | 0) : baseN;
    if (n <= 1) return null;
    // 单体花瓣被 Duplicator 加出第二份：两张略微错位挤在一起（实体仍各占一个轨道位）
    if (baseN <= 1 && n === 2) return DUP_PAIR_LAYOUT;
    // 阵型型（Stinger…）：用它【自己的】布局（含每实例朝向），使卡面与实体排布严格一致
    const tab = FORMATION_LAYOUTS[t.slug];
    if (t.formation) {
      const formation = (tab && tab[n]) || LIGHT_LAYOUTS[n] || null;
      if (formation) return t.formationAutoRotate ? evenlyRotated(formation) : formation;
    }
    // 非阵型多体也可以有自己的【卡面】排布（蒲公英）：实体仍各占一个轨道位。
    const own = tab && tab[n];
    if (own) return (typeof own === 'function') ? own(cardArtTip(t)) : own;
    return LIGHT_LAYOUTS[n] || null;
  }

  // 阵型表里的【实装站位】。两种写法都支持：
  //   · 老写法（Orange）：entity 直接是数组，只在实例数 3 时生效；
  //   · 新写法（Stinger）：entity 是按实例数索引的表 { 3: [...], 5: [...] }。
  // 没登记 entity 的阵型 = 实装与卡面共用同一份站位（默认行为不变）。
  function entityLayoutOf(tab, n) {
    if (!tab) return null;
    const e = tab.entity;
    if (!e) return null;
    if (Array.isArray(e)) return (n === 3) ? e : null;
    return e[n] || null;
  }

  function entityFormationLayout(svgId, rarity, nOverride) {
    const type = (typeof getPetal === 'function') ? getPetal(svgId) : null;
    const n = (nOverride > 0) ? nOverride : lightSubCount(type, rarity);
    const tab = type && type.formation ? FORMATION_LAYOUTS[type.slug] : null;
    const entLay = entityLayoutOf(tab, n);
    if (type && type.formationAutoRotate) {
      const layout = entLay || multiLayout(svgId, rarity, n);
      return layout ? evenlyRotated(layout.map((part) => ({ ...part, k: 1 }))) : null;
    }
    if (entLay) return entLay;
    // 按【实际实例数】取阵型（Sand 5/6/7 粒子：Duplicator 后数量 > subCount）
    if (tab && tab[n]) return tab[n];
    return multiLayout(svgId, rarity, n);
  }

  // 单个 Light 的直径占素材绘制矩形【宽】的比例：用实测 bbox / 统一窗口宽反推，
  // 不写死数值。forEntity 区分卡面窗口（Basic vb 宽）与实体窗口（Basic 实测 bbox 宽）。
  function lightDRatio(svgId, forEntity) {
    const bb = _bb[svgId];
    const winW = forEntity ? _entWinW[svgId] : _winW[svgId];
    if (bb && winW) return bb[2] / winW;
    if (String(svgId) === '50') return forEntity ? 32.8545 / PETAL_ENT_REF[0] : 32.8545 / PETAL_CARD_REF[0];
    // 兜底（测量/窗口尚未就绪）：Light 实测 ≈24.28，卡面窗口 68.26、实体窗口 32.86
    return forEntity ? 0.7389 : 0.3558;
  }

  // 绘制多体花瓣：cv = 单体素材（canvas/Image），boxW×boxH = 单体素材该画多大，
  // D = 单个 Light 的像素直径，layout = multiLayout() 的结果。
  function drawMulti(ctx, cv, boxW, boxH, D, cx, cy, rot, scale, alpha, layout, svgId) {
    ctx.save();
    ctx.translate(cx, cy);
    if (rot) ctx.rotate(rot);
    if (scale && scale !== 1) ctx.scale(scale, scale);
    if (alpha != null) ctx.globalAlpha = alpha;
    for (const s of layout) {
      // 子体尺寸 = 整张素材框 × k（所有阵型花瓣统一口径，不能改这里）。
      const w = boxW * s.k, h = boxH * s.k;
      const dx = s.x * D, dy = s.y * D;
      // 阵型型子体（如 Peas）：每个实例画单球素材，由布局摆回原图排列。
      // 素材未就绪时直接跳过：回退到整张素材会让每个实例各画一张完整图形。
      const im = cv;
      if (!im) continue;
      if (!s.rot) { ctx.drawImage(im, dx - w / 2, dy - h / 2, w, h); continue; }
      // 每个实例自己的朝向（如 Ultra Stinger 的"尖端朝向中心"）
      ctx.save();
      ctx.translate(dx, dy);
      ctx.rotate(s.rot);
      ctx.drawImage(im, -w / 2, -h / 2, w, h);
      ctx.restore();
    }
    ctx.restore();
  }

  // 卡面布局参数（由 assets/data/petal-metrics.js 离线提供，运行时零测量）：
  //   vb = 卡面素材的 viewBox（原"图形+名称"整体包围盒按 1/ART_SCALE 放大）——
  //        仅 t（字母位置）用于名称字高换算；【窗口锚点不用它】（其中心被字母区拉低，
  //        会让图形偏下），改用实测图形包围盒中心，全花瓣通用、无需逐张调
  //   t  = 原素材中名称字母的位置 [cx, top, bottom]（同一 viewBox 坐标系）
  function metrics(svgId) {
    const M = (typeof window !== 'undefined' && window.PETAL_METRICS) ? window.PETAL_METRICS : null;
    return (M && svgId != null && M[svgId]) ? M[svgId] : null;
  }

  // 取卡面素材（纯图形 + 统一缩放窗口）。只依赖素材本身，与稀有度无关。
  function asset(svgId) {
    // 位图：直接用图片 URL。drawCard 按 naturalWidth/Height 做 contain 适配，
    // 所以位图不需要"统一缩放窗口"这套矢量对齐，画出来就是原图比例。
    const rs = rasterOf(svgId);
    if (rs) return Promise.resolve(rs + '?v=' + ASSET_VER);
    if (_tinted[svgId] !== undefined) return Promise.resolve(_tinted[svgId]);
    return loadRaw(svgId).then((txt) => {
      if (!txt) { _tinted[svgId] = null; return null; }
      let out = txt;
      // 锚点 = 图形【实测包围盒中心】。petal/ 素材的图形一律预居中在画布 (55,55)，
      // 而 metrics.vb 的中心是"图形+名称字母"的整体中心（被字母区拉低）—— 用它锚定
      // 会让图形和文字整体偏下（Stinger 低约 12%、Basic 低约 5%）。
      // 改用实测图形中心后：所有花瓣图形一律居中，无需逐张单独调。
      let vb = null;
      const bb = measureBox(svgId, txt);
      if (bb) {
        vb = uniformWindow(bb[0] + bb[2] / 2, bb[1] + bb[3] / 2, bb[2], bb[3],
          PETAL_CARD_REF[0], PETAL_CARD_REF[1]);
      } else {
        const m = metrics(svgId);                  // 测量失败才退回旧锚点
        if (m && m.vb) {
          vb = uniformWindow(m.vb[0] + m.vb[2] / 2, m.vb[1] + m.vb[3] / 2,
            m.vb[2], m.vb[3], PETAL_CARD_REF[0], PETAL_CARD_REF[1]);
        }
      }
      if (vb) {
        // 记下统一窗口宽：多体花瓣（Light）的直径换算基准
        _winW[svgId] = vb[2];
        _artWin[svgId] = vb;
        out = /viewBox="[^"]*"/.test(out)
          ? out.replace(/viewBox="[^"]*"/, 'viewBox="' + vb.join(' ') + '"')
          : out.replace(/<svg\b/, '<svg viewBox="' + vb.join(' ') + '"');
      }
      // 引擎接管：花瓣注册项可以改写素材（比如去掉贴图里画死的可动部件）。
      // 卡面与世界实体共用同一条改写，所以两边永远不会出现"一个有、一个没有"。
      const variant = (typeof PetalFX !== 'undefined' && PetalFX.artVariant)
        ? PetalFX.artVariant(svgId, out) : null;
      const url = 'data:image/svg+xml,' + encodeURIComponent(variant || out);
      _tinted[svgId] = url;
      return url;
    });
  }

  // ---- 世界里的"花瓣实体"：直接用 petal/ 里【已拆分好】的素材 ----
  // 统一缩放窗口：窗口尺寸 = Basic 的实测内容包围盒（PETAL_ENT_REF，懒加载测一次），
  // 窗口中心 = 该花瓣自身内容包围盒中心，按 SVG 真实大小呈现（防裁切只放大）。
  const _artSvg = {};   // svgId -> Promise<string|null>（统一窗口化后的素材文本）
  function artSvg(svgId) {
    if (_artSvg[svgId]) return _artSvg[svgId];
    _artSvg[svgId] = loadRaw(svgId).then((txt) => {
      if (!txt) return null;
      let out = txt;
      let bb = measureBox(svgId, txt);
      // 【描边外扩】getBBox() 只算几何、不算 stroke —— 像 Missile(9.svg) 那种
      // stroke-width=7.143 的素材，按裸 bbox 裁窗口会把描边切掉一半，
      // 渲染出来就是"尖端参差不齐 / 底边被啃掉"。这里按 stroke-width/2 把窗口撑开。
      if (bb) {
        const m = /stroke-width="([\d.]+)"/.exec(txt);
        const pad = m ? parseFloat(m[1]) / 2 : 0;
        if (pad > 0) bb = [bb[0] - pad, bb[1] - pad, bb[2] + pad * 2, bb[3] + pad * 2];
      }
      if (bb) {
        // 统一基准：PETAL_ENT_REF（Basic 内容包围盒，离线实测常量 —— 与 svgId 无关、无竞态）
        const rw = PETAL_ENT_REF[0], rh = PETAL_ENT_REF[1];
        // 窗口一律以【内容框中心】为准、边长取内容尺寸 —— 这样实体在画面上的大小
        // 与卡面一致。"自转轴心不在中心"的素材（Wing）改用绘制偏移处理
        //（见 drawArt 的 ox/oy），不要再动窗口，否则素材会被缩得很小。
        const v = uniformWindow(bb[0] + bb[2] / 2, bb[1] + bb[3] / 2, bb[2], bb[3], rw, rh);
        _entWinW[svgId] = v[2];    // 实体窗口宽：多体花瓣直径换算基准
        _entWin[svgId] = v;        // 完整窗口（供按素材坐标对位的绘制方使用）
        out = /viewBox="[^"]*"/.test(txt)
          ? txt.replace(/viewBox="[^"]*"/, 'viewBox="' + v.join(' ') + '"')
          : txt.replace(/<svg\b/, '<svg viewBox="' + v.join(' ') + '"');
      }
      // 引擎接管（与卡面同一条改写）：去掉贴图里画死的可动部件。
      // 测不出包围盒时也要执行 —— 否则"测量失败"这一支会漏掉改写，又冒出两个眼珠。
      return ((typeof PetalFX !== 'undefined' && PetalFX.artVariant)
        ? (PetalFX.artVariant(svgId, out) || out) : out);
    });
    return _artSvg[svgId];
  }

  const _artCv = {};    // `${svgId}|${px}|${pix}` -> canvas|null（异步构建，未就绪返回 null；调用方不画也不回退）
  // 位图按【设备像素 × 相机放大】烘焙（与 SpriteStore._pix 同一口径）：主画布是
  // ctx.scale(dpr) 的，只按 CSS 分辨率烘出来的位图会被放大 dpr 倍画上去，看着就糊。
  function artPix() {
    if (typeof SpriteStore !== 'undefined' && SpriteStore._pix) return SpriteStore._pix();
    const d = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    return Math.max(1, Math.min(4, d));
  }
  function artCanvas(svgId, px) {
    const pix = artPix();
    const bake = Math.max(1, Math.round(px * pix));      // 位图边长（设备像素）
    const key = svgId + '|' + px + '|' + pix;
    if (_artCv[key] !== undefined) return _artCv[key];
    _artCv[key] = null;                          // 占位：避免重复触发构建
    // 位图：直接把图缩进 bake×bake（等比 contain，不拉伸变形）
    const rs = rasterOf(svgId);
    if (rs) {
      const build = (im) => {
        try {
          const c = document.createElement('canvas');
          c.width = c.height = bake;
          const x = c.getContext('2d');
          x.imageSmoothingQuality = 'high';
          const iw = im.naturalWidth || im.width, ih = im.naturalHeight || im.height;
          const k = Math.min(bake / iw, bake / ih);
          const dw = iw * k, dh = ih * k;
          x.drawImage(im, (bake - dw) / 2, (bake - dh) / 2, dw, dh);
          _artCv[key] = c;
        } catch (e) { /* 忽略 */ }
      };
      const ready = artImage(svgId);
      if (ready) build(ready);
      else {
        const im = new Image();
        im.onload = () => build(im);
        im.src = rs + '?v=' + ASSET_VER;
      }
      return _artCv[key];
    }
    artSvg(svgId).then((out) => {
      if (!out) return;
      const img = new Image();
      img.onload = () => {
        try {
          const c = document.createElement('canvas');
          c.width = c.height = bake;
          const x = c.getContext('2d');
          x.imageSmoothingQuality = 'high';
          x.drawImage(img, 0, 0, bake, bake);
          _artCv[key] = c;
        } catch (e) { /* 忽略 */ }
      };
      img.src = 'data:image/svg+xml,' + encodeURIComponent(out);
    });
    return null;
  }

  // 红闪剪影：把实体素材【整张染红】（只保留不透明区域），用于"红闪跟随贴图形状"。
  // 与 artCanvas 同一份素材、同一个窗口、同一个 128px 位图，所以叠在贴图上严丝合缝；
  // 素材未就绪时返回 null（调用方退回圆），绝不做"永久缓存失败"。
  const _redCv = {};    // svgId -> canvas（成功才缓存）
  function redArtCanvas(svgId) {
    const hit = _redCv[svgId];
    if (hit) return hit;
    const src = artCanvas(svgId, 128);
    if (!src) return null;
    try {
      const c = document.createElement('canvas');
      c.width = src.width; c.height = src.height;
      const x = c.getContext('2d');
      x.drawImage(src, 0, 0);
      x.globalCompositeOperation = 'source-in';   // 只保留素材不透明处
      x.fillStyle = '#ff4040';
      x.fillRect(0, 0, c.width, c.height);
      _redCv[svgId] = c;
      return c;
    } catch (e) { return null; }
  }

  // 实体素材的【矢量】版本：直接返回 SVG 的 <img>（浏览器按目标尺寸实时栅格化，
  // 任意缩放都清晰）。artCanvas 是固定 128px 的位图 —— 显示尺寸接近或超过 128px 时
  // 会糊；需要锐利边缘的地方（如装备型饰品）应当用这个。
  const _artImg = {};   // svgId -> HTMLImageElement|null（未就绪为 null）
  function artImage(svgId) {
    if (_artImg[svgId] !== undefined) return _artImg[svgId];
    // 位图：优先复用 SpriteStore 里预热好的那张（ASSET_LIST 已加载，key = 'petal'+id），
    // 没有再自己拉一份。两种情况都返回 Image，调用方不需要区分矢量/位图。
    const rs = rasterOf(svgId);
    if (rs) {
      const pre = (typeof SpriteStore !== 'undefined') ? SpriteStore.getImage('petal' + svgId) : null;
      if (pre && pre.complete && pre.naturalWidth > 0) { _artImg[svgId] = pre; return pre; }
      _artImg[svgId] = null;
      const im = new Image();
      im.onload = () => { _artImg[svgId] = im; };
      im.src = rs + '?v=' + ASSET_VER;
      return null;
    }
    _artImg[svgId] = null;
    artSvg(svgId).then((out) => {
      if (!out) return;
      const img = new Image();
      img.onload = () => { _artImg[svgId] = img; };
      img.src = 'data:image/svg+xml,' + encodeURIComponent(out);
    });
    return null;
  }
  // 阵型型【单球】：某些素材是"多个实体画在一张图里"（如 Peas 的 4 个球），
  // 这类素材要按 SINGLE_BALL_SVG 指定的【单个体】文件来画每个实体，
  // 再由布局把它们摆回原图的排列 —— 绝不对原图做像素裁剪（那样必然错位）。
  // ---- 卡牌 = 一张 <canvas>：外框/内板/素材/数量角标全部由 JS 绘制 ----
  // 不再产生任何 DOM 文字或 <img>/<svg> 节点：卡面即像素，天然不可被选中。
  // opts: { rarity, svg, count, pad, radius }
  //   pad    = 描边厚度占卡面比例（卡槽/幽灵 0.09，背包卡 0.0756）
  //   radius = 外框圆角比例（卡槽/幽灵 0.07，背包卡 0.0588）
  const FONT = '"Ubuntu", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';

  const _imgCache = {};   // url -> HTMLImageElement
  const _imgWait = {};    // url -> [等待该素材的 canvas]
  function imgFor(cv, url) {
    if (!_imgCache[url]) {
      const im = new Image();
      im.onload = () => { for (const c of (_imgWait[url] || [])) paint(c); };
      im.src = url;
      _imgCache[url] = im;
    }
    (_imgWait[url] = _imgWait[url] || []).push(cv);
    return _imgCache[url];
  }
  // 预热用：把 data URL 真正解码进共享缓存。失败也 resolve，不让单张素材卡住 Loading。
  function decode(url) {
    const hit = _imgCache[url];
    if (hit && hit.complete && hit.naturalWidth > 0) return Promise.resolve(hit);
    return new Promise((resolve) => {
      const im = new Image();
      im.onload = im.onerror = () => { _imgCache[url] = im; resolve(im); };
      im.src = url;
    });
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, Math.min(w, h) / 2));
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  // 数量角标：右上角，白字黑描边，倾斜 30°（与原 .card-count 观感一致）
  function drawCount(ctx, W, H, count) {
    const txt = (count === Infinity) ? '∞' : (count > 0 ? ('x' + fmtNum(count)) : '');
    if (!txt) return;
    const s = Math.min(W, H);
    const fs = 10.4 * (s / 44);            // 原 10.4px 是 44px 卡面的字号，按尺寸等比缩放
    ctx.save();
    ctx.translate(W - 0.15 * s, 0.11 * s);
    ctx.rotate(30 * Math.PI / 180);
    ctx.font = `800 ${fs}px ${FONT}`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineWidth = fs * 0.115;
    ctx.strokeStyle = '#000';
    ctx.strokeText(txt, 0, 0);
    ctx.fillStyle = '#fff';
    ctx.fillText(txt, 0, 0);
    ctx.restore();
  }

  // 数量角标：改为 DOM 文本（.card-count），不再画在 canvas 上。
  // 原因：canvas 会被自身边界裁掉，数量文字（尤其 x10 / ∞ 这种）显示不全；
  // DOM 元素可以自由溢出卡牌框框边界。字号/描边在 paint() 里按卡面尺寸同步。
  //
  // 元素是 canvas 的【兄弟节点】（canvas 不能有子元素），所以必须等 canvas 入 DOM 后才能建。
  // 建的时候紧跟在 canvas 后面插入，父级（.qslot / .cardcell / .qinner）都是定位上下文，
  // 用百分比定位即可随卡牌尺寸等比缩放。
  function ensureCountEl(cv) {
    if (cv._countEl) return cv._countEl;
    const p = cv.parentElement;
    if (!p) return null;
    const el = document.createElement('div');
    el.className = 'card-count';
    el.style.display = 'none';
    cv._countEl = el;
    if (cv.nextSibling) p.insertBefore(el, cv.nextSibling);
    else p.appendChild(el);
    return el;
  }

  function syncCount(cv, st) {
    const el = ensureCountEl(cv);
    if (!el) return;
    // 只有【2 张及以上】才显示数量：一张卡本来就没有"数量"这个概念，x1 纯属噪音
    // （官方同样不显示）。用户反馈"背包里总是显示 1x"，指的就是这个。
    // count<=0 一律清空：卡面被隐藏时角标是兄弟节点，不会跟着消失，
    // 结果就是"空位子上挂着一个 x4"（合成列表扣到 0 时踩过）。
    const txt = (st.count === Infinity) ? '∞'
      : (st.count > 1 ? ('x' + fmtNum(st.count)) : '');
    if (!txt) { el.textContent = ''; el.style.display = 'none'; return; }
    const fs = Math.max(7, cv.clientWidth * 0.236);     // 10.4px @ 44px 卡面，等比缩放
    el.textContent = txt;
    el.style.display = '';
    el.style.fontSize = fs.toFixed(2) + 'px';
    el.style.webkitTextStrokeWidth = (fs * 0.115).toFixed(2) + 'px';
  }

  // 装填（reload）阴影：画在【内板之上、花瓣图形与名称之下】。
  // 因此阴影只压暗卡牌中部那一块底板，花瓣本体和名字完全不被遮盖（用户要求）。
  // 形状 = 一块"无阴影扇形"在长大，扇形之外是阴影；扇形两条边界（慢/快）同步加速，
  // 快边界角速度恒为慢边界的 2 倍（相对速度不变），装填完成时正好覆盖整圈 -> 阴影消失。
  // (p, iw, ih) = 内板矩形；扇形圆心即内板中心，半径取内板半对角线保证盖住四角。
  function drawReload(ctx, st, p, iw, ih) {
    const rl = st.reload;
    if (!rl || !(rl.dur > 0) || rl.age >= rl.dur) return;
    const t = Math.max(0, Math.min(1, rl.age / rl.dur));
    const e = RELOAD_EASE_FLOOR * t
            + (1 - RELOAD_EASE_FLOOR) * Math.pow(t, RELOAD_EASE_POW);
    const slow = e * TAU;                    // 慢边界：装填完成时正好转满一圈
    const fast = e * TAU * 2;                // 快边界：转速恒为慢的 2 倍
    if (fast - slow >= TAU - 1e-3) return;   // 已铺满：不留阴影
    const cx = p + iw / 2, cy = p + ih / 2;
    const rad = Math.hypot(iw, ih) / 2 + 1;
    // canvas 的 0° 在正右方，而描述中的"起点"习惯用正上方 -> 统一减 π/2
    const a0 = -Math.PI / 2 + fast;          // 阴影从快边界开始
    const a1 = -Math.PI / 2 + slow + TAU;    // 绕一大圈到慢边界
    ctx.save();
    ctx.beginPath();
    ctx.rect(p, p, iw, ih);
    ctx.clip();                              // 绝不溢出内板（卡牌描边不被遮住）
    ctx.fillStyle = 'rgba(18, 24, 20, 0.5)';
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, rad, a0, a1);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  // 花瓣血量阴影（"水缸"）：与 reload 阴影【同一套视觉语言】——
  //   · 同样画在内板之上、花瓣图形与名称之下，clip 到内板，绝不遮稀有度描边/花瓣/名字；
  //   · 同样的颜色与不透明度（rgba(18,24,20,0.5)）；
  //   · 形状不同：从内板【顶边水平下垂】的矩形，高度 = 内板高 × hpShadow
  //     （hpShadow = 1 - hp/maxHp，由 ui.js 每帧平滑写入 st.hpShadow）。
  // 与 reload 阴影天然兼容：血量归零 = 整块内板全阴影 = reload 起始状态，
  // 亮扇形从全阴影中长大退散阴影，两个阶段无缝衔接；reload 期间 st.hpShadow=0 不叠加。
  function drawHpShadow(ctx, st, p, iw, ih) {
    const f = st.hpShadow;
    if (!(f > 0)) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(p, p, iw, ih);
    ctx.clip();
    ctx.fillStyle = 'rgba(18, 24, 20, 0.5)';
    ctx.fillRect(p, p, iw, Math.max(1, ih * Math.min(1, f)));
    ctx.restore();
  }

  // 卡牌名称：白字 + 黑描边（先描边后填充，等价于 SVG 的 paint-order:stroke fill），
  // Ubuntu 800。文本取自 i18N（Petals/<slug>/Name），切换译文包时卡面文字随之改变。
  // 布局（用户要求）：文字【强制在底部】，且图层在图形之上（drawCard 里先画图形、
  // 再调本函数 -> 天然上层）；x 居中，【基线】贴 13% 底边距（基线对齐而非底部对齐）。
  // 字号：【基准值全花瓣统一】—— 不读 metrics、不按字母高度自适应
  // （曾按各花瓣的字母高度换算，导致 Light 比 Basic 大半圈）。
  // 唯一允许的变化是【长名字自动缩小】：超过 NAME_MAX_UNITS 个半角宽就按比例缩，
  // 基线位置完全不动（见 drawName），所以所有卡的文字仍落在同一条底线上。
  const NAME_FS_RATIO = 0.27;        // 基准字号 = 内板高 × 0.27（Basic 的原生观感）
  const NAME_BASE_RATIO = 0.13;      // 基线 = 内板底往上 13%
  const NAME_MAX_UNITS = 7;          // 超过这么多【半角宽】就开始缩字
  const NAME_MIN_SCALE = 0.55;       // 缩放下限：再长的名字也不至于缩成一团
  const NAME_FIT_W = 0.94;           // 可用宽度 = 内板宽 × 0.94（两侧各留 3% 余量）
  // 视觉宽度（半角字符数）：CJK / 全角字符算 2，其余算 1。
  function nameUnits(str) {
    let n = 0;
    for (let i = 0; i < str.length; i++) n += (str.charCodeAt(i) > 0x2e7f) ? 2 : 1;
    return n;
  }
  // (p, iw, ih) = 内板矩形。
  function drawName(ctx, st, p, iw, ih) {
    const name = st.name;
    if (!name) return;
    let fs = ih * NAME_FS_RATIO;
    if (!(fs > 2)) return;
    // ① 名字太长（半角宽 > 7）按比例缩；② 再兜一道底：实测宽度超出内板也缩。
    //    文字宽度与字号成正比，所以这两步合起来一次算完，不需要迭代。
    const units = nameUnits(name);
    if (units > NAME_MAX_UNITS) fs *= Math.max(NAME_MIN_SCALE, NAME_MAX_UNITS / units);
    ctx.save();
    ctx.font = `800 ${fs}px ${FONT}`;
    const availW = iw * NAME_FIT_W;
    const tw = ctx.measureText(name).width;
    if (tw > availW && tw > 0) fs = Math.max(2, fs * (availW / tw));
    ctx.font = `800 ${fs}px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    // 基线固定在底部边距处（【不】按字形 descender 补偿）：带下伸部的名字（如
    // Stinger 的 g）若按"底部对齐"会把基线抬高，与其他卡的文字不平行。
    // 统一基线对齐后所有卡面文字同线，下伸部自然伸进底边距内。
    // 【缩字不改基线】—— 缩放只作用于字号，文字的底边位置因此保持不变。
    const baseY = p + ih - ih * NAME_BASE_RATIO;
    ctx.lineWidth = fs * 0.115;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#000';
    ctx.strokeText(name, p + iw / 2, baseY);
    ctx.fillStyle = '#fff';
    ctx.fillText(name, p + iw / 2, baseY);
    ctx.restore();
  }

  function drawCard(cv, st) {
    const ctx = cv.getContext('2d');
    const W = cv.width, H = cv.height;
    if (!W || !H) return;
    const s = Math.min(W, H);
    const base = rarityColor(st.rarity);
    ctx.clearRect(0, 0, W, H);
    // 外框：同色偏深，圆角
    roundRectPath(ctx, 0, 0, W, H, (st.radius != null ? st.radius : 0.07) * s);
    ctx.fillStyle = darken(base, 0.18);
    ctx.fill();
    // 内板：纯色，直角（描边外圆角、内板直角，与原样式一致）
    const p = (st.pad != null ? st.pad : 0.09) * s;
    const iw = W - p * 2, ih = H - p * 2;
    if (iw > 0 && ih > 0) {
      ctx.fillStyle = base;
      ctx.fillRect(p, p, iw, ih);
      // 装填阴影：先画（在内板之上）-> 后面的花瓣图形与名称会盖在它上面，
      // 所以阴影只压暗底板，花瓣本体和名字完全不被遮盖
      drawReload(ctx, st, p, iw, ih);
      // 花瓣血量阴影：与 reload 阴影同层级，紧随其后（都是压底板不压图形/名称）
      drawHpShadow(ctx, st, p, iw, ih);
      // 素材：contain 塞进内板（统一缩放窗口 -> 等比例，非自适应）
      const im = st.img;
      let ox = p, oy = p, dw = iw, dh = ih;
      if (im && im.complete && im.naturalWidth > 0 && im.naturalHeight > 0) {
        // 【位图卡面】：铺满内板、居中、不上移 —— 用户口径是"整张图中心 = 卡面中心、
        // 大小和卡面一致、压在卡牌边缘之下"。矢量花瓣那套"上移给名字让位"对它不适用：
        // 方图本来就没有留白，上移只会把图顶出卡面。超出内板的部分裁掉（永远不越出卡边）。
        if (rasterOf(st.svg)) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(p, p, iw, ih);
          ctx.clip();
          const kr = Math.max(iw / im.naturalWidth, ih / im.naturalHeight);   // cover：铺满、不留空
          const rw2 = im.naturalWidth * kr, rh2 = im.naturalHeight * kr;
          ctx.drawImage(im, p + (iw - rw2) / 2, p + (ih - rh2) / 2, rw2, rh2);
          ctx.restore();
        } else {
          const k = Math.min(iw / im.naturalWidth, ih / im.naturalHeight);
          dw = im.naturalWidth * k; dh = im.naturalHeight * k;
          ox = p + (iw - dw) / 2; oy = p + (ih - dh) / 2;
          // 花瓣本体略微上移（按内板高度取比例），给底部名称文字让位
          oy -= ih * ART_LIFT;
          // 多体花瓣（Light）：按稀有度画 1~5 个相同小圆，布局见 LIGHT_LAYOUTS
          const lay = multiLayout(st.svg, st.rarity, st.bodies);
          if (lay) {
            // 单体像素直径 = 素材里单体的实际尺寸；布局系数（x/y/k）按同一单位声明，
            // 所以「画多大」完全由素材 + 布局表决定，引擎不再额外缩放。
            const D = lightDRatio(st.svg, false) * dw;    // 单个 Light 的像素直径
            drawMulti(ctx, im, dw, dh, D, ox + dw / 2, oy + dh / 2, 0, 1, null, lay, st.svg);
          } else {
            // 注册项整张接管卡面时（幸运草：叶子数随稀有度变）不画底层素材，
            // 只走下面的 artOverlay —— 否则底图那固定三片叶子会从新画的叶子缝里露出来。
            const skipArt = (typeof PetalFX !== 'undefined' && PetalFX.skipsSprite)
              ? PetalFX.skipsSprite(st.svg) : false;
            if (!skipArt) ctx.drawImage(im, ox, oy, dw, dh);
            // 可动部件（如 Third Eye 的眼珠）：与世界里同一套引擎钩子。
            // box = 画出的矩形 + 它覆盖的素材窗口 —— 注册项据此把"素材坐标"精确换算成像素，
            // 所以卡面和世界（窗口比例完全不同）能画出同一个大小/位置的眼珠。
            // look 取【本地客户端】的当前朝向：卡面因此和实装那颗完全同步
            // （由 markDynamic/dynTick 在朝向变化时驱动重画）。
            const aw = _artWin[st.svg];
            if (aw && typeof PetalFX !== 'undefined' && PetalFX.artOverlay) {
              // 装备中（主卡槽）才取实时朝向；其余场合传 null -> 画正中、不动
              const look = (st.live && PetalFX.lookAngle) ? PetalFX.lookAngle() : null;
              // 第 5 个参数 = 卡面状态（rarity 等）：程序化卡面（月石）要按稀有度画
              PetalFX.artOverlay(ctx, st.svg, look,
                { x: ox, y: oy, w: dw, h: dh, ux: aw[0], uy: aw[1], uw: aw[2], uh: aw[3] }, st);
            }
          }
        }
      }
      // 名称：强制底部、固定字号，画在图形【上层】（本调用在 drawImage 之后）
      drawName(ctx, st, p, iw, ih);
    }
    // 数量角标由 DOM（.card-count）负责，这里只同步文本与字号
    syncCount(cv, st);
  }

  // ---- 批量绘制调度（性能关键）----
  // 每张卡单独 requestAnimationFrame + 自己一个 ResizeObserver 时，一次重建背包 = 
  // 几十上百个 rAF 回调、每个都读 clientWidth（强制重排）-> 一次操作就能卡住一整帧。
  // 这里改成：【一个】共享 ResizeObserver + 【一个】rAF，并且先统一读尺寸、再统一下笔，
  // 把 N 次强制重排压成 1 次。
  // 【每帧限量】一次把几十张卡全画完（开背包 / 滚动 / 重建）会把主线程整帧占死（几百 ms 卡顿）；
  // 现在每帧最多画 PAINT_BATCH 张，剩下的下一帧继续，卡片在几帧内陆续出现，界面保持可交互。
  const _paintQueue = new Set();
  let _paintRaf = 0;
  const PAINT_BATCH = 6;
  function _flushPaint() {
    _paintRaf = 0;
    if (!_paintQueue.size) return;
    const list = [];
    let n = 0;
    for (const c of _paintQueue) {
      _paintQueue.delete(c);
      list.push(c);
      if (++n >= PAINT_BATCH) break;
    }
    // ① 统一读（只触发一次布局）
    const dpr = canvasPix(4);
    const size = new Array(list.length);
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if (!c.isConnected) { size[i] = null; continue; }
      const w = c.clientWidth, h = c.clientHeight;
      size[i] = (w && h) ? [Math.max(1, Math.round(w * dpr)), Math.max(1, Math.round(h * dpr))] : null;
    }
    // ② 再统一写 + 绘制（写 canvas.width 不影响布局：CSS 已定死显示尺寸）
    for (let i = 0; i < list.length; i++) {
      const c = list[i], sz = size[i];
      if (!sz) continue;
      if (c.width !== sz[0] || c.height !== sz[1]) { c.width = sz[0]; c.height = sz[1]; }
      drawCard(c, c._card);
    }
    if (_paintQueue.size) _paintRaf = requestAnimationFrame(_flushPaint);
  }
  function schedulePaint(cv) {
    if (!cv) return;
    _paintQueue.add(cv);
    if (_paintRaf) return;
    _paintRaf = requestAnimationFrame(_flushPaint);
  }
  let _cardRO = null;
  function observeCard(cv) {
    if (typeof ResizeObserver === 'undefined') return;
    if (!_cardRO) {
      _cardRO = new ResizeObserver((entries) => {
        for (const e of entries) schedulePaint(e.target);
      });
    }
    _cardRO.observe(cv);
  }

  // 画布尺寸跟随元素布局（CSS 决定显示尺寸，这里只同步后备缓冲区）。
  // 单独调用时立刻画（同步路径，供 paintCard 这类"我已经知道要重画"的地方用）。
  function paint(cv) {
    const st = cv._card;
    if (!st || !cv.isConnected) return;
    const w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return;                       // 尚未布局完成，等下一帧
    const dpr = canvasPix(4);
    const W = Math.max(1, Math.round(w * dpr)), H = Math.max(1, Math.round(h * dpr));
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    drawCard(cv, st);
  }

  function createCard(opts) {
    const o = opts || {};
    const cv = document.createElement('canvas');
    cv.className = 'card';
    if (o.size) { cv.style.width = o.size + 'px'; cv.style.height = o.size + 'px'; }
    cv._card = {
      rarity: o.rarity || 'common',
      svg: o.svg || null,                 // 用于反查名称与布局参数
      name: o.name ? String(o.name) : null,   // 外部指定名称（碎裂态素材不在花瓣表里时保留文字）
      slot: (o.slot != null) ? o.slot : null, // 装备槽序号（live 卡面据此读取实时状态，如 Tomato 成长）
      count: (o.count != null) ? o.count : null,
      bodies: (o.bodies != null) ? o.bodies : null,   // 有效子体数覆盖（Duplicator 后的卡面）
      pad: o.pad, radius: o.radius,
      // live = 这张卡"正在装备中"（主卡槽）：可动部件才跟随玩家状态；
      // 背包/副槽/掉落物里的同一张卡必须静止。
      live: !!o.live,
      img: null
    };
    // 名称与布局参数在「绘制时」解析：语言包若后加载/切换，卡面文字会随之更新
    if (o.svg) {
      const t = (typeof getPetal === 'function') ? getPetal(o.svg) : null;
      if (!cv._card.name && t && t.name) cv._card.name = t.name;
      const mt = metrics(o.svg);
      if (mt) cv._card.metrics = mt;
    }
    if (o.svg) {
      // 先画纯色卡面，素材就绪后自动重绘（与原来 img 异步替换同一观感）
      asset(o.svg).then((u) => { if (u) { cv._card.img = imgFor(cv, u); schedulePaint(cv); } });
    }
    // 入 DOM 后才有 clientWidth：交给批量调度统一画一帧
    schedulePaint(cv);
    observeCard(cv);       // 共享的 ResizeObserver（不是每卡一个）
    markDynamic(cv, o.svg);
    return cv;
  }

  // ---- 动态卡面：声明了"可动部件"的花瓣（如 Third Eye 的眼珠）要跟着状态重画 ----
  // 设计要点：
  //   · 只有 hasOverlay 的花瓣才进队列 —— 其余卡面依旧"画一次就不动"，零成本；
  //   · 只在朝向真的变了（> 3°）且该卡可见时才重画，并按 20Hz 限流（卡面是 UI，不必 60Hz）；
  //   · 不可见（背包关着 / 卡被移除）自动跳过并清理，不积累。
  const _dynCards = new Set();
  let _dynRaf = 0;
  const DYN_MIN_ANGLE = 0.05;   // 约 3°
  const DYN_MIN_MS = 50;        // 单卡重画间隔（20Hz）
  function markDynamic(cv, svgId) {
    if (!cv || svgId == null) return;
    // 只有【装备中】的卡（主卡槽）才进动态队列；背包/副槽/掉落物里的卡永远静止
    if (!cv._card || !cv._card.live) return;
    if (typeof PetalFX === 'undefined' || !PetalFX.hasOverlay || !PetalFX.hasOverlay(svgId)) return;
    _dynCards.add(cv);
    if (!_dynRaf) _dynRaf = requestAnimationFrame(dynTick);
  }
  function dynTick() {
    _dynRaf = 0;
    const look = (typeof PetalFX !== 'undefined' && PetalFX.lookAngle) ? PetalFX.lookAngle() : null;
    const now = (typeof performance !== 'undefined') ? performance.now() : Date.now();
    for (const cv of _dynCards) {
      if (!cv.isConnected) { _dynCards.delete(cv); continue; }   // 卡牌已销毁
      if (!cv.clientWidth) continue;                             // 不可见：不画
      if (now - (cv._dynT || 0) < DYN_MIN_MS) continue;
      // 程序化动态卡面（月石）：斑点/描边随时间实时变化，不靠朝向变化触发
      const animated = (typeof PetalFX !== 'undefined' && PetalFX.overlayAnimated)
        ? PetalFX.overlayAnimated(cv._card && cv._card.svg) : false;
      if (!animated) {
        if (look == null) {
          if (cv._dynLook == null) continue;          // 一直是"居中"：没有变化，不必重画
        } else if (cv._dynLook != null) {
          const dc = Math.abs(Math.cos(cv._dynLook) - Math.cos(look))
            + Math.abs(Math.sin(cv._dynLook) - Math.sin(look));
          if (dc < DYN_MIN_ANGLE) continue;
        }
      }
      cv._dynT = now;
      cv._dynLook = look;
      drawCard(cv, cv._card);
    }
    if (_dynCards.size) _dynRaf = requestAnimationFrame(dynTick);
  }

  // 更新数量角标：只改 DOM 文本，不重画卡面（背包刷新走这条，避免整表重建）
  function setCount(cv, n) {
    if (!cv || !cv._card) return;
    cv._card.count = n;
    syncCount(cv, cv._card);
  }

  // 离屏渲染一张卡面到给定 canvas（不插入 DOM、不依赖布局）。
  // 悬浮框里的"掉落物卡面"用它 —— 与背包/卡槽里的卡【完全同一套绘制逻辑】：
  // 同样的外框/内板比例、同样的名称文字（Ubuntu 800 + 黑描边）、同样的留白，
  // 只是整张卡等比缩放到目标像素尺寸。
  //   opts = { rarity, svg, px(像素边长), pad, radius }
  function renderCardTo(cv, opts) {
    const o = opts || {};
    const dpr = canvasPix(4);
    const px = Math.max(8, Math.round(o.px || 128));
    const W = Math.max(1, Math.round(px * dpr));   // 后备缓冲按 DPR 放大：HiDPI 下卡面/名称不糊
    if (cv.width !== W || cv.height !== W) { cv.width = W; cv.height = W; }
    if (cv.style.width !== px + 'px') { cv.style.width = px + 'px'; cv.style.height = px + 'px'; }
    const st = cv._card || (cv._card = {});
    st.rarity = o.rarity || 'common';
    st.svg = (o.svg != null) ? o.svg : null;
    st.count = null;                       // 掉落物卡不显示数量角标
    st.pad = o.pad; st.radius = o.radius;
    st.name = null; st.metrics = null; st.img = null;
    if (o.name) st.name = String(o.name);       // 外部指定名称（未实装花瓣也能显示文字）
    if (st.svg != null) {
      const t = (typeof getPetal === 'function') ? getPetal(st.svg) : null;
      if (!st.name && t && t.name) st.name = t.name;
      const mt = metrics(st.svg);
      if (mt) st.metrics = mt;
      const u = _tinted[st.svg];
      if (u != null) {
        const im = imgFor(cv, u);
        if (im.complete && im.naturalWidth > 0) st.img = im;
        else im.addEventListener('load', () => { st.img = im; drawCard(cv, st); });
      } else {
        asset(st.svg).then((url) => {
          if (!url) return;
          const im = imgFor(cv, url);
          if (im.complete && im.naturalWidth > 0) { st.img = im; drawCard(cv, st); }
          else im.addEventListener('load', () => { st.img = im; drawCard(cv, st); });
        });
      }
    }
    drawCard(cv, st);                      // 先画纯色卡面（素材就绪后自动补画）
    markDynamic(cv, st.svg);               // 有可动部件的卡同样要跟着朝向重画
    return cv;
  }

  // 重绘所有已生成的卡（窗口尺寸/dpr 变化后调用）
  function repaintAll(root) {
    const list = (root || document).querySelectorAll('canvas.card');
    for (const cv of list) paint(cv);
  }

  // Ubuntu 走 Google Fonts 异步加载（display=swap）：卡牌可能在字体到位前就画好了，
  // 那时名称会用了回退字体且不会自动更新。这里主动触发一次加载，就绪后统一重绘。
  if (typeof document !== 'undefined' && document.fonts && document.fonts.load) {
    // Loading 期间由 boot 统一重绘；字体若迟到才在撤蒙版后补一次，避免开局全量重绘卡顿。
    document.fonts.load('800 16px Ubuntu').then(() => {
      if (window.__uiBooted) repaintAll();
    }).catch(() => {});
  }

  // Loading 阶段一次做完：卡面素材的 fetch + getBBox + dataURL + Image 解码，
  // 以及世界实体素材的 128/256px 位图。第一次开背包/合成时这些链已全部命中缓存。
  async function prewarm(ids, yieldFn) {
    const list = Array.isArray(ids) ? ids : [];
    // 每 8 张让出一帧：measureBox 会强制重排，整批同步做完会冻住加载动画。
    for (let start = 0; start < list.length; start += 8) {
      await Promise.all(list.slice(start, start + 8).map(async (id) => {
        try {
          const cardUrl = await asset(id);
          if (cardUrl) await decode(cardUrl);
          const artTxt = await artSvg(id);
          if (!artTxt) return;
          const url = 'data:image/svg+xml,' + encodeURIComponent(artTxt);
          const im = await decode(url);
          if (!im || !(im.naturalWidth > 0)) return;
          for (const px of [128, 256]) {
            // 与 artCanvas 同一条口径：按【设备像素】烘焙（key 里带 pix）
            const pix = artPix();
            const bake = Math.max(1, Math.round(px * pix));
            const key = id + '|' + px + '|' + pix;
            if (_artCv[key] !== undefined) continue;
            const c = document.createElement('canvas');
            c.width = c.height = bake;
            try {
              const cx2 = c.getContext('2d');
              cx2.imageSmoothingQuality = 'high';
              cx2.drawImage(im, 0, 0, bake, bake);
              _artCv[key] = c;
            } catch (e) { /* 忽略 */ }
          }
        } catch (e) { /* 单张失败不影响其它素材 */ }
      }));
      if (yieldFn) await yieldFn();
    }
  }

  // Canvas 上下文丢失恢复：离屏素材位图缓存清空（下次按需重建），DOM 里的卡面全部重画。
  if (typeof CanvasGuard !== 'undefined') {
    CanvasGuard.onRecover(() => {
      for (const k of Object.keys(_artCv)) delete _artCv[k];
      for (const k of Object.keys(_redCv)) delete _redCv[k];
      try { repaintAll(); } catch (e) { /* ignore */ }
    });
  }

  return {
    prewarm,
    createCard, darken, rarityColor, artCanvas, redArtCanvas, artImage, renderCardTo, repaintAll, paintCard: paint,
    schedulePaint, setCount, FONT,
    // 素材窗口（[x,y,w,h]，素材自身 viewBox 坐标）：给"按素材坐标对位"的绘制方用
    artWindow: (id) => _artWin[id] || null,
    entityWindow: (id) => _entWin[id] || null,
    entityArtSize,
    // 内容包围盒（[x,y,w,h]，素材自身 viewBox 坐标，离屏 getBBox 实测）：
    // 需要"图形真正的中心/尺寸"时用它 —— 窗口是统一化的，跟图形本身不一样大。
    contentBox: (id) => _bb[id] || null,
    // 某填充色所有 path 的加权中心（素材坐标）。有方向的素材（蒲公英绒球）用它定朝向。
    partCenter: (id, fill) => {
      const list = _bbParts[id];
      if (!list || !list.length) return null;
      const f = String(fill || '').toLowerCase();
      let sx = 0, sy = 0, sn = 0;
      for (const p of list) {
        if (p.fill !== f) continue;
        const w = Math.max(1e-6, p.w * p.h);      // 面积加权：大块为主，小块不拽偏中心
        sx += (p.x + p.w / 2) * w; sy += (p.y + p.h / 2) * w; sn += w;
      }
      return sn > 0 ? [sx / sn, sy / sn] : null;
    },
    // 多体花瓣（Light）：卡面布局 / 直径换算 / 通用绘制 / 实体光点数
    multiLayout, entityFormationLayout, lightDRatio, drawMulti, lightSubCount,
    dupCount, leftmostSlot, petalCountOf
  };
})();
