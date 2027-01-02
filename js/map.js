// map.js — 不规则类圆形地图（径向噪声 blob）
'use strict';

// 真实花园地图渲染时的世界像素尺寸（每格瓦片 = GARDEN_TILE 世界单位）。
const GARDEN_TILE = 384 * 0.75;  // 288：瓦片/碰撞/地图整体缩至原 0.75

function createMap(R) {
  const harmonics = [];
  const nH = 6;
  for (let i = 0; i < nH; i++) {
    harmonics.push({
      amp: R * (0.05 + 0.05 * Math.random()) * (1 / (i + 1)),
      freq: 1 + i + ((Math.random() * 2) | 0),
      phase: rand(0, TAU)
    });
  }

  function radiusAt(theta) {
    let r = R;
    for (const h of harmonics) r += h.amp * Math.sin(h.freq * theta + h.phase);
    return Math.max(r, R * 0.5);
  }

  // 多边形采样（用于绘制边界）
  const SAMPLES = 256;
  const poly = [];
  for (let i = 0; i < SAMPLES; i++) {
    const a = i / SAMPLES * TAU;
    const r = radiusAt(a);
    poly.push([Math.cos(a) * r, Math.sin(a) * r]);
  }

  // 把点约束在边界内（0.97 留边）
  function clampTo(x, y) {
    const a = Math.atan2(y, x);
    const r = Math.hypot(x, y);
    const lim = radiusAt(a) * 0.97;
    if (r > lim) { const s = lim / r; return [x * s, y * s]; }
    return [x, y];
  }

  function isInside(x, y) {
    const a = Math.atan2(y, x);
    return Math.hypot(x, y) <= radiusAt(a) * 0.97;
  }

  // 在地图内随机取点（margin<1 留边）
  function randomPoint(margin = 0.85) {
    const a = rand(0, TAU);
    const r = radiusAt(a) * Math.sqrt(Math.random()) * margin;
    return [Math.cos(a) * r, Math.sin(a) * r];
  }

  // 在离玩家 minDist 外取点（用于刷怪）
  function spawnPointAwayFrom(px, py, minDist) {
    let best = null, bestD = -1;
    for (let t = 0; t < 30; t++) {
      const [x, y] = randomPoint(0.94);
      const d = dist(x, y, px, py);
      if (d > minDist) return [x, y];
      if (d > bestD) { bestD = d; best = [x, y]; }
    }
    return best;
  }

  // 简易圆形地图：没有地形瓦片（永不减速）、也没有生成区（由服务端按玩家周围兜底生成）。
  // 【必须实现 MAP_IFACE 的全部成员】—— 调用方不会挨个 typeof 兜底，
  // 少一个方法就是运行时 TypeError（月石自走就靠 move/solidAtPoint）。
  const inCircle = (x, y, r) => Math.hypot(x, y) < R - (r || 0);
  return {
    R, radiusAt, poly, clampTo, isInside, randomPoint, spawnPointAwayFrom,
    slowAt: () => false,
    spawnZones: [], zoneAt: () => null, randomPointInZone: () => null,
    checkpoints: [], checkpointAt: () => -1,
    checkpointSpawnPoint: () => ({ x: 0, y: 0 }),
    spawnCheckpointPoint: () => null,
    canStandAt: inCircle,
    walkableAt: inCircle,
    solidAtPoint: () => false,
    // 圆形边界就是唯一的墙：走完把位置夹回圆内，法线指向圆心（供"撞墙转向"用）
    move(x, y, dx, dy, r) {
      const rr = r || 0;
      let nx = x + dx, ny = y + dy;
      const d = Math.hypot(nx, ny), lim = R - rr;
      if (d > lim && d > 0) {
        const k = lim / d;
        nx *= k; ny *= k;
        return { x: nx, y: ny, normals: [[-nx / (lim || 1), -ny / (lim || 1)]] };
      }
      return { x: nx, y: ny, normals: null };
    },
    mobBlockedAt: () => false,
    lineBlocked: () => false
  };
}

const TILED_GID_MASK = 0x0fffffff;
const TILED_FLIP_H = 0x80000000;
const TILED_FLIP_V = 0x40000000;
const TILED_FLIP_D = 0x20000000;

// 运行时 memo：所有地图共用同一份 tileset（tileset.tsj 很大，解析一次要几十~几百 ms）。
// 只是把已经 fetch+JSON.parse 的结果留在内存里复用，不是预处理产物，也不写盘。
const _tsjCache = new Map();

async function loadGardenData(url = 'assets/static/maps/garden.tmj') {
  const mapUrl = new URL(url, document.baseURI);
  // 【重试】：开服瞬间服务端还在同步生成世界（1650 只生物），静态请求会排队。
  // 只打一次的话，先上线的玩家会直接看到 "Failed to load garden.tmj"。
  // 地图是必须成功的资源，这里失败要重试而不是让玩家重开页面。
  const fetchJson = async (u, what) => {
    let lastErr = null;
    for (let i = 0; i < 5; i++) {
      try {
        const r = await fetch(u, { cache: 'no-cache' });
        if (r.ok) return await r.json();
        lastErr = new Error(`Failed to load ${u}: ${r.status}`);
        // 404/403 是配置问题，重试没用
        if (r.status === 404 || r.status === 403) break;
      } catch (e) { lastErr = e; }
      await new Promise((res) => setTimeout(res, 300 * (i + 1)));
    }
    throw lastErr || new Error(`Failed to load ${what}`);
  };
  const tmj = await fetchJson(mapUrl, 'garden.tmj');
  const tilesets = await Promise.all((tmj.tilesets || []).map(async (ref) => {
    const tsjUrl = new URL(ref.source, mapUrl);
    const ck = tsjUrl.href;
    let data = _tsjCache.get(ck);
    if (!data) {
      data = await fetchJson(tsjUrl, 'tileset');
      _tsjCache.set(ck, data);
    }
    return { firstgid: ref.firstgid, url: tsjUrl, data };
  }));
  tilesets.sort((a, b) => a.firstgid - b.firstgid);

  const tileInfo = new Map();
  const collisionShapes = {};
  for (const tileset of tilesets) {
    for (const tile of tileset.data.tiles || []) {
      if (!tile.image) continue;
      const imagePath = new URL(tile.image, tileset.url).pathname;
      const name = decodeURIComponent(imagePath.slice(imagePath.lastIndexOf('/') + 1)).replace(/\.svg$/i, '');
      const gid = tileset.firstgid + tile.id;
      // 碰撞对象坐标是【瓦片图像像素空间】（各瓦片 SVG 均为 256×256，见 tile.imagewidth/imageheight）。
      // 不能拿 tileset 的 tilewidth/tileheight 归一：官方 ant_hell.tsj 声明 320×256、factory.tsj 声明
      // 512×320（因为混有非方形装饰图），照它归一会把碰撞体缩小（0.8x / 0.5x），墙里出现大量
      // 细缝 —— 小地图上那些"莫名其妙的白色部分"就是这么来的。
      const iw = tile.imagewidth || tileset.data.tilewidth || 256;
      const ih = tile.imageheight || tileset.data.tileheight || 256;
      tileInfo.set(gid, {
        name, image: new URL(tile.image, tileset.url).href,
        tw: iw, th: ih
      });
      const objects = tile.objectgroup && tile.objectgroup.objects;
      if (objects && objects.length) {
        collisionShapes[name] = objects.map((object) => {
          const rotation = (object.rotation || 0) * Math.PI / 180;
          const points = object.polygon
            ? object.polygon.map((point) => [point.x, point.y])
            : [[0, 0], [object.width, 0], [object.width, object.height], [0, object.height]];
          const cos = Math.cos(rotation), sin = Math.sin(rotation);
          return points.map(([x, y]) => {
            const px = (object.x || 0) + x, py = (object.y || 0) + y;
            return [
              (px * cos - py * sin) / iw,
              (px * sin + py * cos) / ih
            ];
          });
        });
      }
    }
  }

  const width = tmj.width, height = tmj.height;
  const layers = [];
  // 渲染顺序表：官方新地图把「装饰对象层」（objectgroup 里带 gid 的瓦片对象：花草、落叶、藤蔓…）
  // 与瓦片层交错摆放，必须按 tmj 图层原始顺序画才和官方一致。瓦片层同时进 layers（碰撞/小地图只读它）。
  const renderStack = [];
  const usedAssets = new Map();
  for (const layer of tmj.layers || []) {
    if (layer.visible === false) continue;
    if (layer.type === 'tilelayer') {
      if (!layer.data) continue;
      const encoded = Uint8Array.from(atob(layer.data), (char) => char.charCodeAt(0));
      let decoded;
      if (layer.compression === 'gzip') {
        if (typeof DecompressionStream === 'undefined') throw new Error('This browser does not support gzip map decoding');
        decoded = new Uint8Array(await new Response(new Blob([encoded]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
      } else if (layer.compression === 'zlib') {
        if (typeof DecompressionStream === 'undefined') throw new Error('This browser does not support zlib map decoding');
        decoded = new Uint8Array(await new Response(new Blob([encoded]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
      } else {
        decoded = encoded;
      }

      const view = new DataView(decoded.buffer, decoded.byteOffset, decoded.byteLength);
      const tiles = new Array(width * height);
      for (let i = 0; i < tiles.length; i++) {
        const rawGid = view.getUint32(i * 4, true);
        const gid = rawGid & TILED_GID_MASK;
        if (!gid) {
          tiles[i] = -1;
          continue;
        }
        let tile = null;
        for (let ts = tilesets.length - 1; ts >= 0; ts--) {
          if (gid >= tilesets[ts].firstgid) {
            tile = tileInfo.get(gid);
            break;
          }
        }
        if (!tile) {
          tiles[i] = -1;
          continue;
        }
        const flags = (rawGid & TILED_FLIP_H ? 1 : 0) |
          (rawGid & TILED_FLIP_V ? 2 : 0) |
          (rawGid & TILED_FLIP_D ? 4 : 0);
        tiles[i] = flags ? `${tile.name}#${flags}` : tile.name;
        usedAssets.set(tile.name, tile.image);
      }
      const properties = Object.fromEntries((layer.properties || []).map((property) => [property.name, property.value]));
      const tileLayer = { name: layer.name, tiles, collisions: properties.collisions !== false, opacity: layer.opacity == null ? 1 : layer.opacity };
      layers.push(tileLayer);
      renderStack.push({ type: 'tile', layer: tileLayer });
    } else if (layer.type === 'objectgroup') {
      // 装饰瓦片对象（gid 对象）：官方新地图的「各种叶子 / 花 / 石头 / 装饰」都在这里。
      // 几何口径（Tiled 瓦片对象）：x,y 是瓦片左下角锚点，rotation 绕锚点顺时针旋转，width/height 是缩放后的尺寸。
      const objs = [];
      for (const obj of layer.objects || []) {
        if (!obj.gid || obj.visible === false) continue;
        const gid = obj.gid & TILED_GID_MASK;
        const tile = tileInfo.get(gid);
        if (!tile) continue;
        const flags = (obj.gid & TILED_FLIP_H ? 1 : 0) |
          (obj.gid & TILED_FLIP_V ? 2 : 0) |
          (obj.gid & TILED_FLIP_D ? 4 : 0);
        objs.push({
          name: tile.name,
          x: obj.x || 0, y: obj.y || 0,
          w: obj.width > 0 ? obj.width : tile.tw,
          h: obj.height > 0 ? obj.height : tile.th,
          rot: obj.rotation || 0,
          flags,
        });
        usedAssets.set(tile.name, tile.image);
      }
      if (objs.length) renderStack.push({ type: 'deco', name: layer.name, objects: objs, opacity: layer.opacity == null ? 1 : layer.opacity });
    }
  }

  // ---- 生物生成区（地图自带）----
  // objectgroup 里 type=spawn_mobs 的对象就是官方生成区：
  //   · polygon     区域范围（可凹多边形）
  //   · mobs        物种/组权重串，如 "rock:0.25;\nant_soldier:1;\ngarden:1;"
  //   · difficulty  该区域难度（-5 ~ 75），决定稀有度分布
  //   · density     密度系数（目标只数 = 面积(格) × density × SPAWN_PER_TILE）
  //   · extra_spawn_delay  该区【每生成一只之后】要额外等多少秒才能再生成下一只
  //                  （0 / 省略 = 完全跟全局节奏）。官方用它把稀有生物做成"守更久才可能刷出"。
  //   · team        该区生物的阵营（见 sim/constants.js 的 FACTION）。省略 = 野生(1)。
  //                  例如 garden 的 mobs2 机械区是 team=2，与玩家、野生生物都敌对。
  // 注意：地图只给【组名】（garden 之类），组成员在 florr 的服务端配置里，tmj 内没有。
  const spawnZones = [];
  for (const layer of tmj.layers || []) {
    if (layer.type !== 'objectgroup' || !layer.visible) continue;
    for (const obj of layer.objects || []) {
      if (obj.type !== 'spawn_mobs') continue;
      const polygon = obj.polygon;
      if (!polygon || polygon.length < 3) continue;
      const props = Object.fromEntries((obj.properties || []).map((p) => [p.name, p.value]));
      spawnZones.push({
        layer: layer.name,
        mobs: String(props.mobs || ''),
        density: parseFloat(props.density) || 1,
        difficulty: parseFloat(props.difficulty) || 0,
        // 生成后的额外等待（秒）。官方导出里是浮点秒（常见 60），负数当 0。
        extraSpawnDelay: Math.max(0, parseFloat(props.extra_spawn_delay) || 0),
        // 阵营：没写 = 0 = "不指定"，由生成逻辑落到 FACTION.WILD；写了就原样用。
        team: Math.max(0, Math.round(parseFloat(props.team) || 0)),
        // 官方生成区扩展属性：max_rarity（稀有度上限，如 rare / unusual）、force_rarity（强制稀有度序号）
        maxRarity: props.max_rarity ? String(props.max_rarity).trim().toLowerCase() : null,
        forceRarity: (props.force_rarity !== undefined && props.force_rarity !== '' && isFinite(parseFloat(props.force_rarity)))
          ? Math.round(parseFloat(props.force_rarity)) : null,
        // 保留 tmj 对象坐标，世界坐标换算放到 createGardenMap（那里才知道 half）
        raw: polygon.map((pt) => [obj.x + pt.x, obj.y + pt.y])
      });
    }
  }

  // ---- 传送门（地图自带）----
  // objectgroup 里 type=warp 的对象就是一个门（官方导出里是 point 对象）：
  //   · name         这个门在【本图】里的名字（如 to_ant_hill）
  //   · map          目标地图名（如 ant_hill）
  //   · warp_point   目标地图里【对应的那个门】的名字（如 to_garden）—— 我们从那里出来
  //   · enabled      Tiled 布尔属性：false = 这道门不参与触发/绘制，但【仍是落点】
  //                  （例如 crystal_room 的 from_garden：只给从花园过来的人当出口）
  // 另有 type=warp_destination：只是"到达点标记"（没有 map 属性，不能被进入），
  //   例如 garden 的 from_training_grounds —— 训练场传回花园时落在这里。
  // 多地图之间只靠这张表连接，代码里不写死任何一对地图。
  const warps = [];
  for (const layer of tmj.layers || []) {
    if (layer.type !== 'objectgroup' || !layer.visible) continue;
    for (const obj of layer.objects || []) {
      if (obj.type === 'warp_destination') {
        warps.push({
          name: obj.name || '',
          to: '',
          toPoint: null,
          enabled: false,
          destOnly: true,
          raw: [obj.x, obj.y]
        });
        continue;
      }
      if (obj.type !== 'warp') continue;
      const props = Object.fromEntries((obj.properties || []).map((p) => [p.name, p.value]));
      const to = String(props.map || '').trim().toLowerCase();
      if (!to) continue;
      warps.push({
        name: obj.name || '',
        to,
        toPoint: props.warp_point ? String(props.warp_point) : null,
        enabled: props.enabled !== false,
        raw: [obj.x, obj.y]
      });
    }
  }

  // ---- 密道区块（地图自带）----
  // 密道 = objectgroup 里 type=shortcut 的【矩形对象】（tmj 像素坐标，tile=512），不是靠识别瓦片：
  //   · tilelayer 'shortcut' 只负责"看起来是墙"的画面（属性 collisions=false，碰撞层里没有它，
  //     所以能穿过去）；它只是贴图，不代表哪里算密道。
  //   · 真正定义"这一块是密道"的是这些矩形区块：生成/落位判定（蜡块、花粉…不许暴露密道）
  //     按区块范围排除。没有区块的地图（哪怕有 collisions=false 的贴图层）不算密道。
  const shortcuts = [];
  for (const layer of tmj.layers || []) {
    if (layer.type !== 'objectgroup' || !layer.visible) continue;
    for (const obj of layer.objects || []) {
      if (obj.type !== 'shortcut') continue;
      shortcuts.push({ raw: [obj.x || 0, obj.y || 0, obj.width || 0, obj.height || 0] });
    }
  }

  // ---- 复活区域（地图自带）----
  // objectgroup 里 type=checkpoint 的对象是【矩形区域】（不是点），带 level 属性；
  // 顺序 = (level 升序, 距原点升序)，也就是玩家由近及远的推进顺序。
  const checkpoints = [];
  for (const layer of tmj.layers || []) {
    if (layer.type !== 'objectgroup' || !layer.visible) continue;
    for (const obj of layer.objects || []) {
      if (obj.type !== 'checkpoint') continue;
      const props = Object.fromEntries((obj.properties || []).map((p) => [p.name, p.value]));
      const lv = parseInt(props.level, 10);
      checkpoints.push({
        level: Number.isFinite(lv) ? lv : 0,
        // tmj 对象坐标（世界坐标换算放到 createGardenMap）
        raw: [obj.x, obj.y, obj.width || 0, obj.height || 0]
      });
    }
  }

  return {
    // 地图名（如 garden）：/init <map> 用它校验；tmj 本身没有 name 字段，取文件名
    name: (String(url).split('/').pop() || '').replace(/\.[^.]+$/, '') || 'map',
    width,
    height,
    tile: tmj.tilewidth,
    size: width * tmj.tilewidth,
    layers,
    renderStack,
    collisionShapes,
    spawnZones,
    checkpoints,
    warps,
    shortcuts,
    assets: [...usedAssets].map(([name, src]) => ['tile' + name, src])
  };
}

function transformTiledPoint(x, y, flags) {
  if (flags & 4) [x, y] = [y, x];
  if (flags & 1) x = 1 - x;
  if (flags & 2) y = 1 - y;
  return [x, y];
}

// 统一多边形绕向（一律顺时针，即面积为负）。
// 为什么要做：Tiled 对象组的绕向并不统一。若直接用 nonzero 规则，绕向相反的相邻多边形会互相
// 抵消，在墙体内部留下孔洞；而若用 evenodd 规则，重叠对象又会被"挖空"（环绕数为 2 -> 不填充）。
// 本工程全部 7 个多对象瓦片（grate_* / hut_* / castle_tri_0 / cellar_door）都是「并集」形状
// （L 形、十字格栅、门框），没有一个需要挖洞 —— 所以统一绕向后用 nonzero，重叠即取并集。
function normalizeWinding(poly) {
  let area = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    area += poly[j][0] * poly[i][1] - poly[i][0] * poly[j][1];
  }
  return area > 0 ? poly.slice().reverse() : poly;
}

function pointInPolygon(x, y, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i], [xj, yj] = polygon[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Create a playable map from Tiled's original compressed layer data and tileset collision objects.
function createGardenMap(data) {
  const W = data.width, H = data.height, tile = GARDEN_TILE;
  // 非正方形地图（training_grounds 30×45、shipwreck 116×56、crystal_room 6×7）必须按轴分别取半宽/半高：
  // 以前 x/y 共用 (W*tile)/2，竖向会被裁到宽度那一半 —— 后半张图不渲染、下半部分走不到。
  const halfW = (W * tile) / 2, halfH = (H * tile) / 2;
  const FW = W * 2, FH = H * 2, ht = tile / 2;   // 半格(象限)尺寸
  let solid = new Uint8Array(W * H);
  let solidQuad = new Uint8Array(FW * FH);

  // Tiled 瓦片对象组被栅格化为细碰撞网格；移动时用扫掠圆检测并沿墙面滑动。
  let grid = null, GW = 0, GH = 0, ss = 0;   // 细网格（GW×GH，单位 ss 世界像素）
  let collisionTiles = null;
  // 与 collisionTiles 同构的【每个多边形的局部 AABB】（瓦片内 0..1 坐标）。
  // 这是 circleContact 的第一道廉价排除：没有它时，每只生物每步都要对整格多边形
  // 做"全边最近点 + 点在多边形内"，实测占服务端 step 的 40%（生物一多就掉帧）。
  let collisionBoxes = null;
  const SUB = 48;                            // 碰撞对象的逐瓦片采样分辨率
  const _mmCache = new Map();                 // 小地图位图缓存（px -> canvas，多级尺寸）

  function isSolid(tx, ty) {                 // 整格（兼容/小地图）
    if (tx < 0 || ty < 0 || tx >= W || ty >= H) return true;  // 地图外视为墙
    return solid[ty * W + tx] === 1;
  }
  function isSolidQuad(sx, sy) {             // 四分之一格
    if (sx < 0 || sy < 0 || sx >= FW || sy >= FH) return true;
    return solidQuad[sy * FW + sx] === 1;
  }
  // 出生点/小地图等判定：细网格优先，否则退回四分之一格
  function solidAtPoint(x, y) {
    if (grid) {
      const gx = Math.floor((x + halfW) / ss), gy = Math.floor((y + halfH) / ss);
      if (gx < 0 || gy < 0 || gx >= GW || gy >= GH) return true;
      return grid[gy * GW + gx] === 1;
    }
    return isSolidQuad(Math.floor((x + halfW) / ht), Math.floor((y + halfH) / ht));
  }

  function circleContact(x, y, r) {
    const gx0 = Math.max(0, Math.floor((x - r + halfW) / tile));
    const gx1 = Math.min(W - 1, Math.floor((x + r + halfW) / tile));
    const gy0 = Math.max(0, Math.floor((y - r + halfH) / tile));
    const gy1 = Math.min(H - 1, Math.floor((y + r + halfH) / tile));
    let deepest = null;
    for (let gy = gy0; gy <= gy1; gy++) for (let gx = gx0; gx <= gx1; gx++) {
      const polygons = collisionTiles && collisionTiles[gy * W + gx];
      if (!polygons) continue;
      const boxes = collisionBoxes && collisionBoxes[gy * W + gx];
      const offsetX = gx * tile - halfW, offsetY = gy * tile - halfH;
      // 圆在【瓦片局部 0..1 坐标】下的中心与半径：AABB 排除与点在多边形内共用同一套坐标，
      // 不再每次现算 (x - offsetX) / tile。
      const lx = (x - offsetX) / tile, ly = (y - offsetY) / tile, lr = r / tile;
      for (let k = 0; k < polygons.length; k++) {
        const polygon = polygons[k];
        const box = boxes && boxes[k];
        // AABB 排除：整格多边形里绝大多数离这个圆很远，连边循环都不用进。
        if (box && (lx + lr < box[0] || lx - lr > box[2] || ly + lr < box[1] || ly - lr > box[3])) continue;
        // 【先判内外，再算最近边】
        // 半径为 0（shapeContact 逐顶点测试）且点不在墙内时，最近边算出来也没用
        // —— 旧代码照样把整圈边跑一遍才 continue，这是生物移动掉帧的主因。
        const inside = pointInPolygon(lx, ly, polygon);
        if (!inside && r <= 0) continue;
        let nearestX = 0, nearestY = 0, minDistanceSquared = Infinity;
        for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
          const ax = offsetX + polygon[j][0] * tile, ay = offsetY + polygon[j][1] * tile;
          const bx = offsetX + polygon[i][0] * tile, by = offsetY + polygon[i][1] * tile;
          const edgeX = bx - ax, edgeY = by - ay;
          const lengthSquared = edgeX * edgeX + edgeY * edgeY;
          const t = lengthSquared ? clamp(((x - ax) * edgeX + (y - ay) * edgeY) / lengthSquared, 0, 1) : 0;
          const px = ax + t * edgeX, py = ay + t * edgeY;
          const dx = x - px, dy = y - py, distanceSquared = dx * dx + dy * dy;
          if (distanceSquared < minDistanceSquared) {
            minDistanceSquared = distanceSquared;
            nearestX = px; nearestY = py;
          }
        }

        if (!inside && minDistanceSquared >= r * r) continue;
        let nx = x - nearestX, ny = y - nearestY;
        const distance = Math.sqrt(minDistanceSquared);
        if (distance > 1e-5) {
          if (inside) { nx = -nx / distance; ny = -ny / distance; }
          else { nx /= distance; ny /= distance; }
        } else {
          const a = polygon[0], b = polygon[1];
          const ex = b[0] - a[0], ey = b[1] - a[1];
          const area = polygon.reduce((sum, p, i) => {
            const next = polygon[(i + 1) % polygon.length];
            return sum + p[0] * next[1] - next[0] * p[1];
          }, 0);
          const sign = area >= 0 ? 1 : -1;
          nx = sign * ey; ny = -sign * ex;
          const length = Math.hypot(nx, ny) || 1;
          nx /= length; ny /= length;
        }

        const penetration = inside ? r + distance : r - distance;
        if (!deepest || penetration > deepest.penetration) deepest = { x: nx, y: ny, penetration };
      }
    }
    return deepest;
  }

  function recoverEmbedded(x, y, r) {
    for (let pass = 0; pass < 8; pass++) {
      const contact = circleContact(x, y, r);
      if (!contact) return [x, y];
      x += contact.x * (contact.penetration + 0.05);
      y += contact.y * (contact.penetration + 0.05);
    }
    if (!circleContact(x, y, r)) return [x, y];

    const startX = Math.floor((x + halfW) / ss), startY = Math.floor((y + halfH) / ss);
    for (let radius = 1; radius <= 64; radius++) {
      for (let oy = -radius; oy <= radius; oy++) for (let ox = -radius; ox <= radius; ox++) {
        if (Math.max(Math.abs(ox), Math.abs(oy)) !== radius) continue;
        const gx = startX + ox, gy = startY + oy;
        if (gx < 0 || gy < 0 || gx >= GW || gy >= GH) continue;
        const candidateX = gx * ss - halfW + ss / 2;
        const candidateY = gy * ss - halfH + ss / 2;
        if (!circleContact(candidateX, candidateY, r)) return [candidateX, candidateY];
      }
    }
    return [x, y];
  }

  function moveCircle(x, y, dx, dy, r) {
    x = clamp(x, -halfW + r, halfW - r);
    y = clamp(y, -halfH + r, halfH - r);
    if (!grid) return { x: x + dx, y: y + dy, normals: [] };
    if (circleContact(x, y, r)) [x, y] = recoverEmbedded(x, y, r);

    const startX = x, startY = y;
    const maxStep = Math.max(2, ss * 0.4);
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / maxStep));
    const stepX = dx / steps, stepY = dy / steps;
    const normals = [];
    for (let step = 0; step < steps; step++) {
      let remainingX = stepX, remainingY = stepY;
      for (let slide = 0; slide < 4; slide++) {
        if (Math.abs(remainingX) + Math.abs(remainingY) < 1e-5) break;
        const candidateX = clamp(x + remainingX, -halfW + r, halfW - r);
        const candidateY = clamp(y + remainingY, -halfH + r, halfH - r);
        const contact = circleContact(candidateX, candidateY, r);
        if (!contact) {
          x = candidateX; y = candidateY;
          break;
        }

        if (!normals.some((normal) => normal.x * contact.x + normal.y * contact.y > 0.98)) {
          normals.push({ x: contact.x, y: contact.y });
        }
        const intoWall = remainingX * contact.x + remainingY * contact.y;
        if (intoWall >= -1e-6) {
          const separation = contact.penetration + 0.01;
          x = candidateX + contact.x * separation;
          y = candidateY + contact.y * separation;
          break;
        }
        remainingX -= intoWall * contact.x;
        remainingY -= intoWall * contact.y;
      }
    }
    return { x, y, dx: x - startX, dy: y - startY, normals };
  }

  function collide(x, y, r) {
    const result = moveCircle(x, y, 0, 0, r);
    return [result.x, result.y];
  }

  // ---- 任意凸多边形碰撞（生物用：外形取自其 SVG 的实际轮廓）----
  // poly 为归一化到 [-0.5,0.5] 的顶点表，scale = 碰撞外形的直径（世界像素）。
  // 复用 circleContact(px,py,0)：半径为 0 时它只在"点落在墙内"时返回，并给出
  // 指向墙外法线 + 到最近边的穿透深度 —— 正好就是逐顶点推出所需要的。
  // 多边形顶点表的外接半径（归一化坐标下），按数组缓存：
  // 同一份 hull / shapePoly 每步被问很多次，逐顶点扫一遍太亏。
  function _polyBoundR(poly) {
    let m = poly._boundR;
    if (m == null) {
      let d2 = 0;
      for (let i = 0; i < poly.length; i++) {
        const x = poly[i][0], y = poly[i][1];
        const d = x * x + y * y;
        if (d > d2) d2 = d;
      }
      m = Math.sqrt(d2);
      poly._boundR = m;
    }
    return m;
  }

  // shapeContact 的临时顶点坐标缓冲（复用，避免每次调用分配数组）
  let _scWx = new Float64Array(128), _scWy = new Float64Array(128);

  function shapeContact(poly, ox, oy, scale) {
    // 【性能：按形状 AABB 直接查候选多边形，不再逐顶点调 circleContact】
    // 旧实现：先 circleContact(ox,oy,guard)，命中后对 poly 的每个顶点再调一次
    // circleContact(px,py,0)。蜈蚣体节 walkHull 有 96 个顶点，贴墙时每步要跑上百次
    // 「扫 4 格瓦片 + 多边形内外判定 + 全边最近点」，实测单次 moveShape 0.5~1ms，
    // 几条链就能把服务端 step 吃掉 20%+。
    // 语义与旧实现完全一致：只有【顶点落在碰撞多边形内】才算接触，取穿透最深的那个顶点，
    // 法线朝外、穿透深度 = 顶点到最近边的距离。
    const n = poly.length;
    if (!n) return null;
    // 1) 形状 AABB（世界坐标）：顶点坐标算一次，后面复用
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const wx = _scWx.length >= n ? _scWx : (_scWx = new Float64Array(n + 16));
    const wy = _scWy.length >= n ? _scWy : (_scWy = new Float64Array(n + 16));
    for (let i = 0; i < n; i++) {
      const p = poly[i];
      const x = ox + p[0] * scale, y = oy + p[1] * scale;
      wx[i] = x; wy[i] = y;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    // 2) 只遍历与形状 AABB 相交的瓦片 / 多边形（AABB 不相交的不可能包含任何顶点）
    const gx0 = Math.max(0, Math.floor((minX + halfW) / tile));
    const gx1 = Math.min(W - 1, Math.floor((maxX + halfW) / tile));
    const gy0 = Math.max(0, Math.floor((minY + halfH) / tile));
    const gy1 = Math.min(H - 1, Math.floor((maxY + halfH) / tile));
    let deepest = null;
    for (let gy = gy0; gy <= gy1; gy++) {
      const row = gy * W;
      for (let gx = gx0; gx <= gx1; gx++) {
        const polygons = collisionTiles && collisionTiles[row + gx];
        if (!polygons) continue;
        const boxes = collisionBoxes && collisionBoxes[row + gx];
        const offsetX = gx * tile - halfW, offsetY = gy * tile - halfH;
        const inv = 1 / tile;
        const bx0 = (minX - offsetX) * inv, by0 = (minY - offsetY) * inv;
        const bx1 = (maxX - offsetX) * inv, by1 = (maxY - offsetY) * inv;
        for (let k = 0; k < polygons.length; k++) {
          const polygon = polygons[k];
          const box = boxes && boxes[k];
          if (box && (bx1 < box[0] || bx0 > box[2] || by1 < box[1] || by0 > box[3])) continue;
          const plen = polygon.length;
          for (let vi = 0; vi < n; vi++) {
            const pxw = wx[vi], pyw = wy[vi];
            const lx = (pxw - offsetX) * inv, ly = (pyw - offsetY) * inv;
            // 顶点先过多边形 AABB：96 顶点的蜈蚣体节里绝大多数顶点离墙很远，
            // 不做这一步就会对每个顶点跑整圈 pointInPolygon。
            if (box && (lx < box[0] || lx > box[2] || ly < box[1] || ly > box[3])) continue;
            if (!pointInPolygon(lx, ly, polygon)) continue;
            // 最近边（与 circleContact 的 r=0 内点分支同口径）
            let nearestX = 0, nearestY = 0, minD2 = Infinity;
            for (let i = 0, j = plen - 1; i < plen; j = i++) {
              const ax = offsetX + polygon[j][0] * tile, ay = offsetY + polygon[j][1] * tile;
              const bx = offsetX + polygon[i][0] * tile, by = offsetY + polygon[i][1] * tile;
              const edgeX = bx - ax, edgeY = by - ay;
              const len2 = edgeX * edgeX + edgeY * edgeY;
              const t = len2 ? clamp(((pxw - ax) * edgeX + (pyw - ay) * edgeY) / len2, 0, 1) : 0;
              const qx = ax + t * edgeX, qy = ay + t * edgeY;
              const dx = pxw - qx, dy = pyw - qy, d2 = dx * dx + dy * dy;
              if (d2 < minD2) { minD2 = d2; nearestX = qx; nearestY = qy; }
            }
            let nx = pxw - nearestX, ny = pyw - nearestY;
            const distance = Math.sqrt(minD2);
            if (distance > 1e-5) { nx = -nx / distance; ny = -ny / distance; }
            else {
              const a = polygon[0], b = polygon[1];
              const ex = b[0] - a[0], ey = b[1] - a[1];
              let area = 0;
              for (let i = 0; i < plen; i++) {
                const p1 = polygon[i], p2 = polygon[(i + 1) % plen];
                area += p1[0] * p2[1] - p2[0] * p1[1];
              }
              const sign = area >= 0 ? 1 : -1;
              nx = sign * ey; ny = -sign * ex;
              const length = Math.sqrt(nx * nx + ny * ny) || 1;
              nx /= length; ny /= length;
            }
            const penetration = distance;
            if (!deepest || penetration > deepest.penetration) deepest = { x: nx, y: ny, penetration };
          }
        }
      }
    }
    return deepest;
  }

  function moveShape(x, y, dx, dy, poly, scale) {
    const clampR = scale * 0.5;
    x = clamp(x, -halfW + clampR, halfW - clampR);
    y = clamp(y, -halfH + clampR, halfH - clampR);
    if (!grid) return { x: x + dx, y: y + dy, normals: [] };

    // 起始就嵌在墙里 -> 先原地推出
    let contact = shapeContact(poly, x, y, scale);
    for (let pass = 0; pass < 8 && contact; pass++) {
      x += contact.x * (contact.penetration + 0.05);
      y += contact.y * (contact.penetration + 0.05);
      contact = shapeContact(poly, x, y, scale);
    }

    const startX = x, startY = y;
    const maxStep = Math.max(2, ss * 0.4);
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / maxStep));
    const stepX = dx / steps, stepY = dy / steps;
    const normals = [];
    for (let step = 0; step < steps; step++) {
      let remainingX = stepX, remainingY = stepY;
      for (let slide = 0; slide < 4; slide++) {
        if (Math.abs(remainingX) + Math.abs(remainingY) < 1e-5) break;
        const candidateX = clamp(x + remainingX, -halfW + clampR, halfW - clampR);
        const candidateY = clamp(y + remainingY, -halfH + clampR, halfH - clampR);
        contact = shapeContact(poly, candidateX, candidateY, scale);
        if (!contact) { x = candidateX; y = candidateY; break; }

        if (!normals.some((n) => n.x * contact.x + n.y * contact.y > 0.98)) {
          normals.push({ x: contact.x, y: contact.y });
        }
        const intoWall = remainingX * contact.x + remainingY * contact.y;
        if (intoWall >= -1e-6) {
          const separation = contact.penetration + 0.01;
          x = candidateX + contact.x * separation;
          y = candidateY + contact.y * separation;
          break;
        }
        remainingX -= intoWall * contact.x;
        remainingY -= intoWall * contact.y;
      }
    }
    return { x, y, dx: x - startX, dy: y - startY, normals };
  }

  // Rasterize the collision polygons and rectangles stored in the original Tiled tileset.
  function buildCollision() {
    const N = SUB;
    const gw = W * N, gh = H * N, s = tile / N;
    const g = new Uint8Array(gw * gh);
    const templates = new Map();
    const exactTiles = Array.from({ length: W * H }, () => null);
    const layers = data.layers || [];
    for (const layer of layers) {
      if (layer.collisions === false) continue;
      for (let i = 0; i < W * H; i++) {
        const value = layer.tiles[i];
        if (value === -1 || value == null) continue;
        const text = String(value), hash = text.indexOf('#');
        const name = hash < 0 ? text : text.slice(0, hash);
        const flags = hash < 0 ? 0 : (parseInt(text.slice(hash + 1), 10) || 0);
        const shapes = data.collisionShapes[name];
        if (!shapes || !shapes.length) continue;

        const key = name + '#' + flags;
        let template = templates.get(key);
        if (!template) {
          const mask = new Uint8Array(N * N);
          const transformedShapes = shapes.map((polygon) =>
            normalizeWinding(polygon.map(([px, py]) => transformTiledPoint(px, py, flags))));
          for (let sy = 0; sy < N; sy++) {
            for (let sx = 0; sx < N; sx++) {
              const [px, py] = transformTiledPoint((sx + 0.5) / N, (sy + 0.5) / N, flags);
              if (shapes.some((polygon) => pointInPolygon(px, py, polygon))) mask[sy * N + sx] = 1;
            }
          }
          template = { mask, shapes: transformedShapes };
          templates.set(key, template);
        }

        const tx = i % W, ty = (i / W) | 0, bx = tx * N, by = ty * N;
        if (!exactTiles[i]) exactTiles[i] = [];
        exactTiles[i].push(...template.shapes);
        for (let sy = 0; sy < N; sy++) {
          const row = (by + sy) * gw + bx, maskRow = sy * N;
          for (let sx = 0; sx < N; sx++) if (template.mask[maskRow + sx]) g[row + sx] = 1;
        }
      }
    }

    solid = new Uint8Array(W * H);
    solidQuad = new Uint8Array(FW * FH);
    // 四分之一格（角块）判定：扫描该象限内全部 Q×Q 个细网格采样，只要有一个落在碰撞体内就算实心。
    // 只取象限中心单点会漏判细斜边与窄边，使小地图出现"看着能走、实际被挡"的白块。
    const Q = N >> 1;                 // 每象限 Q×Q 个采样（N=48 -> 24×24）
    for (let ty = 0; ty < H; ty++) for (let tx = 0; tx < W; tx++) {
      let occupied = false;
      for (let qy = 0; qy < 2; qy++) for (let qx = 0; qx < 2; qx++) {
        const x0 = tx * N + qx * Q, y0 = ty * N + qy * Q;
        let blocked = 0;
        for (let sy = y0; sy < y0 + Q && !blocked; sy++) {
          const row = sy * gw;
          for (let sx = x0; sx < x0 + Q; sx++) if (g[row + sx]) { blocked = 1; break; }
        }
        solidQuad[(ty * 2 + qy) * FW + tx * 2 + qx] = blocked;
        occupied = occupied || !!blocked;
      }
      solid[ty * W + tx] = occupied ? 1 : 0;
    }
    grid = g; GW = gw; GH = gh; ss = s; collisionTiles = exactTiles;
    // 与 collisionTiles 同构的 AABB 表（一次建好，之后只读）。
    collisionBoxes = new Array(W * H);
    for (let i = 0; i < exactTiles.length; i++) {
      const polys = exactTiles[i];
      if (!polys || !polys.length) continue;
      const boxes = new Array(polys.length);
      for (let k = 0; k < polys.length; k++) {
        const p = polys[k];
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (let v = 0; v < p.length; v++) {
          const px = p[v][0], py = p[v][1];
          if (px < x0) x0 = px;
          if (px > x1) x1 = px;
          if (py < y0) y0 = py;
          if (py > y1) y1 = py;
        }
        boxes[k] = [x0, y0, x1, y1];
      }
      collisionBoxes[i] = boxes;
    }
    _mmCache.clear();                         // 碰撞体重建后小地图缓存失效
  }

  // 小地图位图：直接按「真实碰撞多边形」精确栅格化（细斜边/窄边/圆弧都是真实轮廓）。
  // 使用多级尺寸缓存：UI 端按"显示尺寸 × dpr 取整到 48 的倍数"请求，
  // 每个尺寸只构建一次，动画期间不会逐帧重建。
  function minimapCanvas(px) {
    px = Math.max(32, Math.round(px || 256));
    const hit = _mmCache.get(px);
    if (hit) return hit;
    const cv = document.createElement('canvas');
    cv.width = cv.height = px;
    const c = cv.getContext('2d');
    const k = px / (W * tile);                // 世界像素 -> 画布像素（画布左上角 = 世界左上角）
    c.fillStyle = '#d7ddcf';                   // 可走底色
    c.fillRect(0, 0, px, px);
    c.fillStyle = '#11130f';                   // 碰撞体
    c.beginPath();
    for (let ty = 0; ty < H; ty++) for (let tx = 0; tx < W; tx++) {
      const polys = collisionTiles && collisionTiles[ty * W + tx];
      if (!polys || !polys.length) continue;
      const ox = tx * tile, oy = ty * tile;    // 顶点在瓦片内的归一化坐标 0..1
      for (const poly of polys) {
        for (let i = 0; i < poly.length; i++) {
          const cx = (ox + poly[i][0] * tile) * k;
          const cy = (oy + poly[i][1] * tile) * k;
          if (i === 0) c.moveTo(cx, cy); else c.lineTo(cx, cy);
        }
        c.closePath();
      }
    }
    // nonzero + 统一绕向：重叠的碰撞对象取并集。
    // （早先用 evenodd，重叠区域环绕数为 2 会被判成"空心"——grate/hut 这类多对象瓦片的
    //   交叉处就这样在墙里挖出白色空腔。现已改为绕向归一化 + nonzero。）
    c.fill('nonzero');
    _mmCache.set(px, cv);
    if (_mmCache.size > 8) _mmCache.delete(_mmCache.keys().next().value);   // 限制缓存规模
    return cv;
  }

  // 实时矢量绘制碰撞几何（小地图"局部模式"用）：只遍历视图范围内的瓦片，按当前缩放直接画路径，
  // 任意尺寸/dpr 都锐利，不依赖任何预渲染图片（这正是"小档模糊"的解法）。
  // rect = { x0, y0, size }：世界坐标下的正方形区域（x0/y0 为左上角，size 为边长）。
  function drawCollisionRegion(ctx, rect, scale, color) {
    // 防御：任何一个量为 NaN/Infinity 都会让下面的循环一次都不执行（静默画不出东西 -> 小地图一片白）
    if (!isFinite(rect.x0) || !isFinite(rect.y0) || !isFinite(rect.size) || !(scale > 0)) return 0;
    const tx0 = Math.max(0, Math.floor((rect.x0 + halfW) / tile));
    const ty0 = Math.max(0, Math.floor((rect.y0 + halfH) / tile));
    const tx1 = Math.min(W - 1, Math.floor((rect.x0 + rect.size + halfW) / tile));
    const ty1 = Math.min(H - 1, Math.floor((rect.y0 + rect.size + halfH) / tile));
    if (tx1 < tx0 || ty1 < ty0) return 0;
    ctx.beginPath();
    let n = 0;
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
      const polys = collisionTiles && collisionTiles[ty * W + tx];
      if (!polys || !polys.length) continue;
      // 注意坐标空间：tx*tile 是「地图左上角为原点」的空间(0..W*tile)，
      // 而 rect.x0/rect.y0 是「世界」空间(-half..+half)。必须先 +half 统一，否则会差出
      // 一整个 half（约 10 倍视野），多边形全部画到屏幕外 -> 小地图一片白。
      const ox = tx * tile - (rect.x0 + halfW), oy = ty * tile - (rect.y0 + halfH);
      for (const poly of polys) {
        for (let i = 0; i < poly.length; i++) {
          const cx = (ox + poly[i][0] * tile) * scale;
          const cy = (oy + poly[i][1] * tile) * scale;
          if (i === 0) ctx.moveTo(cx, cy); else ctx.lineTo(cx, cy);
        }
        ctx.closePath();
        n++;
      }
    }
    ctx.fillStyle = color || '#11130f';
    ctx.fill('nonzero');   // 与 minimapCanvas 一致：统一绕向后重叠对象取并集，不会挖出空腔
    return n;   // 实际画出的碰撞体数量：0 表示视野内没有墙（调用方可回退到位图，保证不会一片白）
  }

  function isInside(x, y) { return Math.abs(x) <= halfW && Math.abs(y) <= halfH; }

  function randomPoint(margin = 0.92) {
    for (let i = 0; i < 200; i++) {
      const x = (Math.random() * 2 - 1) * halfW * margin;
      const y = (Math.random() * 2 - 1) * halfH * margin;
      if (!solidAtPoint(x, y)) return [x, y];
    }
    return [0, 0];
  }

  function spawnPointAwayFrom(px, py, minDist) {
    let best = null, bestD = -1;
    for (let i = 0; i < 40; i++) {
      const p = randomPoint(0.96); const d = dist(p[0], p[1], px, py);
      if (d > minDist) return p;
      if (d > bestD) { bestD = d; best = p; }
    }
    return best || [0, 0];
  }

  buildCollision();

  // ---- 密道区块（shortcut）判定 ----
  // 地图文件里 objectgroup 的 type=shortcut 矩形对象才是密道本体（见 loadGardenData 的 shortcuts）。
  // tmj 对象坐标是"每格 tmj.tilewidth(=512)px"，世界是"每格 GARDEN_TILE(288)px"，
  // 所以统一乘 OBJ_SCALE、再平移 -half 换到世界坐标（与 spawnZones / warps 同一口径）。
  // 注意：不按"shortcut 贴图层"识别 —— 那层只是墙的贴图（collisions=false 只影响碰撞），
  // 没有密道区块的地图（如 sewers 的 grate_bg）不应被当成密道。
  const OBJ_SCALE_S = GARDEN_TILE / (data.tile || 512);
  const secretRects = (data.shortcuts || []).map((sc) => {
    const raw = sc.raw || sc;
    const x0 = raw[0] * OBJ_SCALE_S - halfW, y0 = raw[1] * OBJ_SCALE_S - halfH;
    return { x0, y0, x1: x0 + raw[2] * OBJ_SCALE_S, y1: y0 + raw[3] * OBJ_SCALE_S };
  }).filter((r) => r.x1 > r.x0 && r.y1 > r.y0);
  // 某世界坐标是否落在密道区块内（矩形区块范围，含边界）
  function secretAt(x, y) {
    for (let i = 0; i < secretRects.length; i++) {
      const r = secretRects[i];
      if (x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1) return true;
    }
    return false;
  }

  // ---- 生物生成区（世界坐标）----
  // tmj 的对象坐标系是"每格 tmj.tilewidth(=512)px"（121 格 = 61952px），
  // 世界是"每格 GARDEN_TILE(288)px"，所以统一乘 OBJ_SCALE、再平移 -half 换到世界坐标。
  const OBJ_SCALE = GARDEN_TILE / (data.tile || 512);
  function polyArea(pts) {
    let a = 0;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      a += pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1];
    }
    return Math.abs(a) / 2;
  }
  const spawnZones = (data.spawnZones || []).map((z) => {
    const pts = z.raw.map(([px, py]) => [px * OBJ_SCALE - halfW, py * OBJ_SCALE - halfH]);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of pts) {
      if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0];
      if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1];
    }
    return {
      mobs: z.mobs, density: z.density, difficulty: z.difficulty,
      extraSpawnDelay: z.extraSpawnDelay || 0, team: z.team || 0,
      maxRarity: z.maxRarity || null, forceRarity: (z.forceRarity == null ? null : z.forceRarity),
      pts, bbox: [x0, y0, x1, y1], area: polyArea(pts)
    };
  }).filter((z) => z.area > 1);

  // 某世界坐标落在哪个生成区（后定义的覆盖先定义的：层顺序与 Tiled 一致）
  function zoneAt(x, y) {
    let hit = null;
    for (const z of spawnZones) {
      const b = z.bbox;
      if (x < b[0] || x > b[2] || y < b[1] || y > b[3]) continue;
      if (pointInPolygon(x, y, z.pts)) hit = z;
    }
    return hit;
  }

  // 在区域内的"玩家附近环带"取一个可站立点（不在实体内），取不到返回 null
  function randomPointInZone(zone, cx, cy, rMin, rMax) {
    const b = zone.bbox;
    for (let i = 0; i < 120; i++) {
      let x, y;
      if (cx != null) {
        const a = Math.random() * TAU, d = rMin + Math.random() * (rMax - rMin);
        x = cx + Math.cos(a) * d;
        y = cy + Math.sin(a) * d;
      } else {
        x = b[0] + Math.random() * (b[2] - b[0]);
        y = b[1] + Math.random() * (b[3] - b[1]);
      }
      if (x < b[0] || x > b[2] || y < b[1] || y > b[3]) continue;
      if (!pointInPolygon(x, y, zone.pts)) continue;
      if (solidAtPoint(x, y)) continue;
      return [x, y];
    }
    return null;
  }

  // ---- 传送门（世界坐标）----
  // 门的坐标就是 tmj 对象坐标（官方导出里正好落在蚁穴瓦片正中间），
  // 换算口径与生成区/复活区完全一致：× OBJ_SCALE、再平移 -half。
  // 半径用 sim/constants.js 的 PORTAL_* —— 判定只有这一份，视觉上的"呼吸"不改判定。
  const portals = (data.warps || []).map((w, i) => ({
    id: i,
    name: w.name,
    to: w.to,
    toPoint: w.toPoint,
    // enabled=false（或纯到达点 destOnly）：不触发、不绘制、不吸人，但仍可被 portalNamed 当落点
    enabled: w.enabled !== false && !w.destOnly,
    destOnly: !!w.destOnly,
    x: w.raw[0] * OBJ_SCALE - halfW,
    y: w.raw[1] * OBJ_SCALE - halfH,
    coreR: PORTAL_CORE_R,
    pullR: PORTAL_PULL_R,
    phase: (i * 2.1) % TAU          // 外环呼吸的相位：每道门错开，不会整齐划一
  }));
  // 按名字找门（"从哪道门出来"只看目标地图里那道门的名字；含不参与触发的到达点）
  function portalNamed(name) {
    if (!name) return null;
    for (const pt of portals) if (pt.name === name) return pt;
    return null;
  }

  // ---- 复活区域（世界坐标）----
  // 顺序 = (level 升序, 距原点升序)：服务端用这个顺序判断"下一个/上一个"复活点。
  const checkpoints = (data.checkpoints || []).map((c) => {
    const px = c.raw[0], py = c.raw[1], pw = c.raw[2], ph = c.raw[3];
    const x = px * OBJ_SCALE - halfW, y = py * OBJ_SCALE - halfH;
    const w = pw * OBJ_SCALE, h = ph * OBJ_SCALE;
    const cx = x + w / 2, cy = y + h / 2;
    return { level: c.level, x, y, w, h, cx, cy, dist: Math.hypot(cx, cy) };
  }).sort((a, b) => (a.level - b.level) || (a.dist - b.dist));

  // 某坐标落在哪个复活区域里（-1 = 不在任何复活区）
  function checkpointAt(x, y) {
    for (let i = 0; i < checkpoints.length; i++) {
      const c = checkpoints[i];
      if (x >= c.x && x <= c.x + c.w && y >= c.y && y <= c.y + c.h) return i;
    }
    return -1;
  }

  // "这个点能站人吗"：点本身不在实心瓦片，且【玩家半径内不压墙】（含碰撞多边形）。
  // 与 /tp 的判定同一口径 —— 只判一个点会让"贴着墙出生"把角色卡进墙里。
  function canStandAt(x, y, r) {
    if (solidAtPoint(x, y)) return false;
    if (r > 0 && circleContact(x, y, r)) return false;
    return true;
  }

  // 复活落点：【在复活区域内部随机】取一个能站人的位置。
  //   · 不再优先区域中心 —— 检查点是一大片矩形（常常是一整段走廊/房间），
  //     中心既可能正好压墙，也会让每次复活都固定在同一点；
  //   · 区域内随机 = 每次重生落在整片区域里的不同位置（同一次死亡重试也一样）。
  function checkpointSpawnPoint(cp, radius) {
    if (!cp) return { x: 0, y: 0 };
    const r = (typeof radius === 'number' && radius > 0) ? radius : 22;
    const w = Math.max(1, cp.w), h = Math.max(1, cp.h);
    // 1) 随机采样：区域通常是一大片空地，命中率很高
    for (let i = 0; i < 96; i++) {
      const x = cp.x + Math.random() * w;
      const y = cp.y + Math.random() * h;
      if (canStandAt(x, y, r)) return { x, y };
    }
    // 2) 兜底：网格扫描，把区域内所有能站人的点收集起来再随机取一个。
    //    狭窄 L 形走廊等"随机点几乎全落墙里"的地形也能复活，且仍然是随机的。
    const step = Math.max(24, r * 1.5);
    const cand = [];
    for (let y = cp.y + step * 0.5; y < cp.y + h; y += step) {
      for (let x = cp.x + step * 0.5; x < cp.x + w; x += step) {
        if (canStandAt(x, y, r)) cand.push([x, y]);
      }
    }
    if (cand.length) {
      const q = cand[(Math.random() * cand.length) | 0];
      return { x: q[0], y: q[1] };
    }
    // 3) 最后兜底：区域中心 + 碰撞推离（宁可贴着墙，也不嵌进墙里）
    const c = collide(cp.cx, cp.cy, r);
    return { x: c[0], y: c[1] };
  }

  // 出生点 = 等级最低的那个复活区域（checkpoints 已按 level/距离排序）。
  // 客户端开局与服务端"未解锁任何复活区时的复活"都用它 —— 不再固定落在世界原点 (0,0)。
  function spawnCheckpointPoint(radius) {
    if (!checkpoints.length) return null;
    return checkpointSpawnPoint(checkpoints[0], radius);
  }

  // ---- 减速瓦片（地形效果）----
  // foliage / seaweed / vine 系列（树叶、海草、藤蔓）会拖慢玩家并把花瓣打回"待加载"。
  // 关键：这些瓦片的美术只覆盖格子的【一部分】（如 foliage_tl_0 只占左上角约 56%），
  // 所以不能用"整格命中"判定 —— 否则人还没走进叶子就开始减速。
  // 这里按素材【实际不透明像素】判定：首次访问某瓦片时把它的 SVG 采样成 16×16 的
  // alpha 掩码并缓存，之后用亚格坐标（u,v）查表，精度 1/16 格。
  // 官方新瓦片库把密道贴图材质扩展到 root（蚁丘）/ tumbleweed（沙漠），与 foliage/seaweed/vine 一样会拖慢玩家
  const SLOW_TILE_PREFIXES = ['foliage', 'seaweed', 'vine', 'root', 'tumbleweed'];
  const SLOW_MASK_N = 16;
  const _slowMaskCache = new Map();          // 瓦片名 -> Uint8Array(N*N) | null（素材未就绪）
  const _slowOffCanvas = document.createElement('canvas');
  _slowOffCanvas.width = _slowOffCanvas.height = SLOW_MASK_N;

  function slowMaskFor(name) {
    if (_slowMaskCache.has(name)) return _slowMaskCache.get(name);
    let mask = null;
    try {
      const img = (typeof SpriteStore !== 'undefined' && SpriteStore.get) ? SpriteStore.get('tile' + name) : null;
      if (img && img.complete && (img.naturalWidth || img.width)) {
        const c = _slowOffCanvas.getContext('2d', { willReadFrequently: true });
        c.clearRect(0, 0, SLOW_MASK_N, SLOW_MASK_N);
        c.drawImage(img, 0, 0, SLOW_MASK_N, SLOW_MASK_N);
        const px = c.getImageData(0, 0, SLOW_MASK_N, SLOW_MASK_N).data;
        mask = new Uint8Array(SLOW_MASK_N * SLOW_MASK_N);
        for (let i = 0; i < mask.length; i++) mask[i] = px[i * 4 + 3] > 40 ? 1 : 0;
      }
    } catch (e) {
      mask = null;                            // 跨域/取不到像素：退回按后缀估算
    }
    _slowMaskCache.set(name, mask);           // 注意：null 也要缓存，否则每帧重试很浪费
    return mask;
  }

  // 素材未就绪时的兜底：按官方命名后缀估算覆盖区域（数值来自实际掩码实测）
  //   _c_   整格； _t_   顶部 56% 横带； _tl_ 左上 56% 方块； _bri_ 右下 56% 方块
  function slowFallbackHit(name, u, v) {
    const R = 0.5625;
    if (name.indexOf('_bri') >= 0) return u >= R && v >= R;
    if (name.indexOf('_tl') >= 0) return u < R && v < R;
    if (name.indexOf('_t_') >= 0) return v < R;
    return true;                              // 无后缀（整格图案）：整格都算
  }

  function slowAt(x, y) {
    const fx = (x + halfW) / tile, fy = (y + halfH) / tile;
    const tx = Math.floor(fx), ty = Math.floor(fy);
    if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
    const idx = ty * W + tx;
    let u = fx - tx, v = fy - ty;
    for (let i = 0; i < data.layers.length; i++) {
      const layer = data.layers[i];
      const raw = layer.tiles && layer.tiles[idx];
      if (!raw || raw === -1) continue;
      let name = raw, flags = 0;
      const hash = (typeof raw === 'string') ? raw.indexOf('#') : -1;
      if (hash >= 0) { name = raw.slice(0, hash); flags = parseInt(raw.slice(hash + 1), 10) || 0; }
      let slow = false;
      for (let p = 0; p < SLOW_TILE_PREFIXES.length; p++) {
        if (name.indexOf(SLOW_TILE_PREFIXES[p]) === 0) { slow = true; break; }
      }
      if (!slow) continue;
      // 翻转位：掩码查询时把亚格坐标镜像回去，与实际显示一致
      const uu = (flags & 1) ? 1 - u : u;
      const vv = (flags & 2) ? 1 - v : v;
      const mask = slowMaskFor(name);
      if (!mask) { if (slowFallbackHit(name, uu, vv)) return true; continue; }
      const mx = clamp(Math.floor(uu * SLOW_MASK_N), 0, SLOW_MASK_N - 1);
      const my = clamp(Math.floor(vv * SLOW_MASK_N), 0, SLOW_MASK_N - 1);
      if (mask[my * SLOW_MASK_N + mx]) return true;
    }
    return false;
  }

  // ---- 减速瓦片对【生物】是实心地形（对玩家仍然可通行，只是减速）----
  // 逐格预筛表：只要这一格上叠了任何减速瓦片就置 1。绝大多数格子是 0，
  // 于是 movBlocked 的常规成本 = 一次数组查表（不触碰 16×16 遮罩）。
  const slowTileMask = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) {
    for (let li = 0; li < data.layers.length; li++) {
      const raw = data.layers[li].tiles && data.layers[li].tiles[i];
      if (!raw || raw === -1) continue;
      const name = (typeof raw === 'string' && raw.indexOf('#') >= 0) ? raw.slice(0, raw.indexOf('#')) : String(raw);
      let slow = false;
      for (let p = 0; p < SLOW_TILE_PREFIXES.length; p++) {
        if (name.indexOf(SLOW_TILE_PREFIXES[p]) === 0) { slow = true; break; }
      }
      if (slow) { slowTileMask[i] = 1; break; }
    }
  }

  // 生物能不能站在这儿：中心或半径 0.7 处落在减速瓦片里 => 挡住。
  // （半径留 0.7 而不是 1.0：让生物的贴图可以稍微压进叶子边缘，但身体不会进去。）
  function mobBlockedAt(x, y, r) {
    const rad = r || 0;
    const gx0 = Math.floor((x - rad + halfW) / tile), gx1 = Math.floor((x + rad + halfW) / tile);
    const gy0 = Math.floor((y - rad + halfH) / tile), gy1 = Math.floor((y + rad + halfH) / tile);
    let near = false;
    for (let gy = gy0; gy <= gy1 && !near; gy++) {
      if (gy < 0 || gy >= H) continue;
      for (let gx = gx0; gx <= gx1; gx++) {
        if (gx < 0 || gx >= W) continue;
        if (slowTileMask[gy * W + gx]) { near = true; break; }
      }
    }
    if (!near) return false;
    if (slowAt(x, y)) return true;
    if (rad > 0) {
      const d = rad * 0.7;
      if (slowAt(x + d, y) || slowAt(x - d, y) || slowAt(x, y + d) || slowAt(x, y - d)) return true;
    }
    return false;
  }

  // 视线：两点之间是否被墙挡住（只看实心瓦片，减速瓦片不挡视线）。
  // 【skipA / skipB】= 两端各跳过多少距离不采样（世界像素）。
  // 为什么需要：生物被击退/推挤后经常【贴着墙站】甚至半个身子陷进几何体，
  // 这时从它中心出发的第一个采样点就落在墙里 -> 任何一次受击都被判成"墙后偷袭"
  // -> 莫名其妙逃跑。跳过自身半径（+余量）之后，只有"中间真的隔着墙"才算挡视线。
  function lineBlocked(x1, y1, x2, y2, skipA, skipB) {
    const dx = x2 - x1, dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) return false;
    const a = Math.max(0, skipA || 0), b = Math.max(0, skipB || 0);
    const from = a / len, to = 1 - b / len;
    if (to <= from) return false;                 // 两端互相贴住：中间没有墙可言
    const n = Math.max(2, Math.ceil(len / 10));
    for (let i = 1; i < n; i++) {
      const t = i / n;
      if (t <= from || t >= to) continue;
      if (solidAtPoint(x1 + dx * t, y1 + dy * t)) return true;
    }
    return false;
  }

  const poly = [[-halfW, -halfH], [halfW, -halfH], [halfW, halfH], [-halfW, halfH]];
  // Canvas 上下文丢失恢复：小地图位图缓存 / 静态地形缓存作废（下次绘制时按需重建）
  if (typeof CanvasGuard !== 'undefined') {
    CanvasGuard.onRecover(() => { try { _mmCache.clear(); _tileCaches.clear(); } catch (e) { /* ignore */ } });
  }
  return {
    R: Math.max(halfW, halfH), half: Math.max(halfW, halfH), halfW, halfH, tile, width: W, height: H, size: data.size, solid, solidQuad, FW, FH, poly,
    isSolid, solidAtPoint, secretAt, secretRects, collide, move: moveCircle, moveShape, isInside, randomPoint, spawnPointAwayFrom,
    clampTo: (x, y, r) => collide(x, y, r || 22),
    minimapCanvas, drawCollisionRegion,
    name: data.name || 'map',
    slowAt, mobBlockedAt, lineBlocked,
    spawnZones, zoneAt, randomPointInZone,
    portals, portalNamed,
    checkpoints, checkpointAt, checkpointSpawnPoint, spawnCheckpointPoint, canStandAt,
    buildCollision
    };
    }

    // 实时绘制地图瓦片与装饰。
    // 按 data.renderStack 的原始图层顺序：瓦片层画格子，装饰层（objectgroup 的 gid 瓦片对象）按
    // Tiled 瓦片对象几何绘制——(x,y) 是左下角锚点、rotation 绕锚点顺时针、width/height 为缩放后尺寸。
    //
    // 【静态地形缓存（性能核心）】
    // 瓦片与装饰在一帧里是完全静态的，只有相机在动。以前每帧都要逐格重画 7 层上百个瓦片
    // （每个 drawImage 还带 tile+1 的缩放采样），是渲染/光栅化最大的开销。
    // 现在把「视口 + 余量」按当前设备缩放一次性画进离屏画布，之后每帧只做 1 次 1:1 设备像素
    // blit（source 与 dest 同尺寸，零采样）；只有相机移出缓存范围、缩放变化或图层变化时才重画。
    // 像素预算 12M（约 48MB）；超大视口（设备像素超过预算）自动退回逐格绘制。
    const TILE_CACHE_MAX_PX = 12 * 1024 * 1024;
    // 静态地形缓存（data -> { cv, left, top, w, h, scale, stack, pending, t }）。
    // 放在模块级：drawGardenTiles 在 createGardenMap 之外（顶层函数），而上下文丢失恢复回调
    // 注册在 createGardenMap 内部 —— 两者都能访问到同一份缓存表。
    const _tileCaches = new Map();

    // 在 pctx 当前变换（世界坐标）下，绘制 [regL, regT, regR, regB] 范围内的瓦片与装饰。
    // 返回贴图尚未就绪的跳过次数（>0 表示缓存不完整，稍后需要重画）。
    function paintTerrainRegion(pctx, data, stack, halfW, halfH, decoScale, regL, regT, regR, regB, tile, crisp) {
      const w = data.width, h = data.height;
      let tx0 = Math.floor((regL + halfW) / tile), ty0 = Math.floor((regT + halfH) / tile);
      let tx1 = Math.floor((regR + halfW) / tile), ty1 = Math.floor((regB + halfH) / tile);
      tx0 = clamp(tx0, 0, w - 1); tx1 = clamp(tx1, 0, w - 1);
      ty0 = clamp(ty0, 0, h - 1); ty1 = clamp(ty1, 0, h - 1);
      let pending = 0;
      for (const item of stack) {
        if (item.type === 'tile') {
          const tiles = item.layer.tiles;
          for (let ty = ty0; ty <= ty1; ty++) {
            for (let tx = tx0; tx <= tx1; tx++) {
              const t = tiles[ty * w + tx];
              if (t === -1 || !t) continue;
              // 瓦片可能是 "svg名"（无翻转）或 "svg名#翻转码"（1=H 2=V 4=D，来自 Tiled 翻转位）
              let name = t, flags = 0;
              const hash = (typeof t === 'string') ? t.indexOf('#') : -1;
              if (hash >= 0) { name = t.slice(0, hash); flags = parseInt(t.slice(hash + 1), 10) || 0; }
              const key = 'tile' + name;
              const img = SpriteStore.get(key);
              if (!img || !img.complete) { pending++; continue; }          // 贴图未就绪：暂留绿底
              // 优先用高分辨率版本（见 SpriteStore.canvasFlipHi）：camZoom 把瓦片放大画，
              // 288px 的位图会被拉伸发糊；拿不到（老实现/素材未就绪）再退回普通版。
              const cv = (SpriteStore.canvasFlipHi ? SpriteStore.canvasFlipHi(key, tile, flags) : null)
                || SpriteStore.canvasFlip(key, tile, flags);
              if (!cv) { pending++; continue; }
              if (crisp) {
                // 像素对齐（scale 为 1 / 2 等常见整数倍率）：1:1 拷贝，零重采样、无接缝
                pctx.drawImage(cv, tx * tile - halfW, ty * tile - halfH, tile, tile);
              } else {
                pctx.drawImage(cv, tx * tile - halfW - 0.5, ty * tile - halfH - 0.5, tile + 1, tile + 1);  // 重叠 1px：消除缩放/平移下的瓦片缝隙
              }
            }
          }
          continue;
        }
        if (item.type === 'deco') {
          const layerAlpha = item.opacity == null ? 1 : item.opacity;
          for (const o of item.objects) {
            const img = SpriteStore.get('tile' + o.name);
            if (!img || !img.complete || !img.naturalWidth) { pending++; continue; }
            const dw = o.w * decoScale, dh = o.h * decoScale;
            const ax = o.x * decoScale - halfW, ay = o.y * decoScale - halfH;
            // 视口剔除：锚点离视口超过对象外接圆半径就不画
            const reach = Math.hypot(dw, dh) + 2;
            if (ax < regL - reach || ax > regR + reach || ay < regT - reach || ay > regB + reach) continue;
            pctx.save();
            if (layerAlpha !== 1) pctx.globalAlpha *= layerAlpha;
            pctx.translate(ax, ay);
            if (o.rot) pctx.rotate(o.rot * Math.PI / 180);
            pctx.translate(0, -dh);                 // 瓦片左上角 = 锚点上方 h；底边与锚点对齐
            const f = o.flags || 0;
            if (f) {
              // 与 transformTiledPoint 同序：先对角交换 D，再水平 H，再垂直 V
              if (f & 4) pctx.transform(0, 1, 1, 0, 0, 0);
              if (f & 1) pctx.transform(-1, 0, 0, 1, dw, 0);
              if (f & 2) pctx.transform(1, 0, 0, -1, 0, dh);
            }
            pctx.drawImage(img, 0, 0, dw, dh);
            pctx.restore();
          }
        }
      }
      return pending;
    }

    function drawGardenTiles(ctx, data, camX, camY, viewW, viewH) {
      const tile = GARDEN_TILE;
      const halfW = (data.width * tile) / 2, halfH = (data.height * tile) / 2;
      const left = camX - viewW / 2, top = camY - viewH / 2;
      const right = camX + viewW / 2, bottom = camY + viewH / 2;
      let stack = data.renderStack;
      if (!stack) stack = data._tileStack || (data._tileStack = (data.layers || []).map((layer) => ({ type: 'tile', layer })));
      const decoScale = tile / (data.tile || 512);   // tmj 像素 -> 世界像素
      // 当前世界 -> 设备像素的变换（主画布 = dpr * 相机 translate/scale）
      let m = null;
      try { m = (typeof document !== 'undefined' && ctx.getTransform) ? ctx.getTransform() : null; } catch (e) { m = null; }
      const scale = (m && m.a > 0.05 && m.d > 0.05 && Math.abs(m.b) < 1e-6 && Math.abs(m.c) < 1e-6) ? m.a : 0;
      const viewPx = (viewW * scale) * (viewH * scale);
      if (!scale || viewPx > TILE_CACHE_MAX_PX) {
        // 无变换信息 / 超大视口：逐格直接画（旧路径）
        paintTerrainRegion(ctx, data, stack, halfW, halfH, decoScale, left, top, right, bottom, tile, false);
        return;
      }
      // 瓦片边界是否落在整数设备像素上（scale=1/2 等常见情况）：是则 1:1 拷贝，无接缝也无需 +1 重叠
      const crisp = Math.abs(tile * scale - Math.round(tile * scale)) < 0.01
        && Math.abs(halfW * scale - Math.round(halfW * scale)) < 0.01
        && Math.abs(halfH * scale - Math.round(halfH * scale)) < 0.01;
      const mL = -halfW, mT = -halfH, mR = halfW, mB = halfH;
      const eps = 2 / scale;
      const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      let c = _tileCaches.get(data);
      const miss = !c || c.stack !== stack
        || Math.abs(c.scale - scale) > scale * 0.005
        || (left - eps) < c.left || (top - eps) < c.top
        || (right + eps) > c.left + c.w || (bottom + eps) > c.top + c.h
        || (c.pending && (now - c.t) > 400);
      if (miss) {
        if (!c) { c = { cv: document.createElement('canvas') }; _tileCaches.set(data, c); }
        // 缓存范围 = 视口 + 55% 余量（减少重画频率），夹在地图内
        const marginX = viewW * 0.55, marginY = viewH * 0.55;
        let cLeft = Math.max(mL, left - marginX), cTop = Math.max(mT, top - marginY);
        let cRight = Math.min(mR, right + marginX), cBottom = Math.min(mB, bottom + marginY);
        let pw = Math.max(1, Math.ceil((cRight - cLeft) * scale));
        let ph = Math.max(1, Math.ceil((cBottom - cTop) * scale));
        if (pw * ph > TILE_CACHE_MAX_PX) {
          // 预算内收缩余量：至少完整覆盖视口（+4 世界 px 余量）
          const k = Math.sqrt(TILE_CACHE_MAX_PX / (pw * ph));
          const hw = Math.max(viewW / 2 + 4, (cRight - cLeft) * k / 2);
          const hh = Math.max(viewH / 2 + 4, (cBottom - cTop) * k / 2);
          cLeft = Math.max(mL, camX - hw); cRight = Math.min(mR, camX + hw);
          cTop = Math.max(mT, camY - hh); cBottom = Math.min(mB, camY + hh);
          pw = Math.max(1, Math.ceil((cRight - cLeft) * scale));
          ph = Math.max(1, Math.ceil((cBottom - cTop) * scale));
        }
        // 缓存原点/终点对齐到设备像素网格：blit 才能与屏幕 1:1 像素对齐（不重采样、不糊）
        cLeft = Math.floor(cLeft * scale) / scale;
        cTop = Math.floor(cTop * scale) / scale;
        cRight = Math.ceil(cRight * scale) / scale;
        cBottom = Math.ceil(cBottom * scale) / scale;
        pw = Math.max(1, Math.round((cRight - cLeft) * scale));
        ph = Math.max(1, Math.round((cBottom - cTop) * scale));
        const cv = c.cv;
        if (cv.width !== pw || cv.height !== ph) { cv.width = pw; cv.height = ph; }
        const cctx = cv.getContext('2d');
        cctx.setTransform(1, 0, 0, 1, 0, 0);
        cctx.clearRect(0, 0, pw, ph);
        cctx.imageSmoothingQuality = 'high';
        cctx.setTransform(scale, 0, 0, scale, -cLeft * scale, -cTop * scale);
        const pending = paintTerrainRegion(cctx, data, stack, halfW, halfH, decoScale, cLeft, cTop, cRight, cBottom, tile, crisp);
        c.left = cLeft; c.top = cTop; c.w = cRight - cLeft; c.h = cBottom - cTop;
        c.scale = scale; c.stack = stack; c.pending = pending; c.t = now;
      }
      // 1:1 设备像素 blit：只取缓存里覆盖视口的那一块，不做缩放采样
      const cv = c.cv;
      const sx = Math.max(0, Math.floor((left - c.left) * scale) - 1);
      const sy = Math.max(0, Math.floor((top - c.top) * scale) - 1);
      const sw = Math.min(cv.width - sx, Math.ceil((right - left) * scale) + 2);
      const sh = Math.min(cv.height - sy, Math.ceil((bottom - top) * scale) + 2);
      if (sw <= 0 || sh <= 0) return;
      // 缓存像素 (sx, sy) 对应的设备像素位置（m.e / m.f = 世界原点的设备坐标）
      const ox = Math.round(m.e + (c.left + sx / scale) * scale);
      const oy = Math.round(m.f + (c.top + sy / scale) * scale);
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(cv, sx, sy, sw, sh, ox, oy, sw, sh);
      ctx.restore();
    }


