// sim/drops.js — 掉落物：掉落表渲染缓存与地面卡实体
'use strict';

const DROP_SIZE = 36;            // 世界像素边长（与旧的地面卡片 30 接近，略大一点便于辨认）
const DROP_FACE_PX = 144;        // 离屏卡面分辨率（4 倍超采样，缩小绘制仍然清晰）
const DROP_PICK_R = 2;           // 拾取半径 = 2 × 玩家【直径】
const DROP_FLY_T = 0.26;         // 飞回玩家中心并缩小的时长（秒）
const DROP_POP_T = 0.34;         // 从死亡点弹到目标位置的时长（秒）
// 掉落物存活时长统一读 constants.js 的 tick 表；只有渲染计时处换算为秒。
// 到期后的渐隐时长不在这里：退场时长由 EntityFX 的 drop 种类统一定义（sim/exit.js）。
// 呼吸起伏：每 2 秒 3 个来回 -> 周期 2/3 s -> 角频率 2π×(3/2)
const DROP_BREATH_W = (TAU * 3) / 2;
const DROP_BREATH_AMP = 0.024;   // 幅度 2.4%（原 1.2% 的 2 倍）
const DROP_FX_CONT = new Set(['ultra', 'super', 'eternal']);   // 持续冒粒子的稀有度
const _dropFaceCache = {};       // slug|rarity -> 已渲染好的卡面 canvas

// 地面卡片的「持续粒子」时长（秒）—— 按【掉落概率】分级，而不是只看稀有度：
//   ≤ 5%   -> 3s
//   < 1%   -> 6s
//   < 0.3% -> 15s
//   < 0.1% -> Infinity（同 Ultra+：永久迸溅）
//   Ultra 及以上无论概率一律永久（保底表现）
// chance 缺失（旧调用 / 手工生成）视为 1 -> 只有落地那一次 burst。
const DROP_FX_T_5PCT = 3;
const DROP_FX_T_1PCT = 6;
const DROP_FX_T_03PCT = 15;
function dropFxDuration(rarity, chance) {
  if (DROP_FX_CONT.has(rarity)) return Infinity;
  const c = (chance == null) ? 1 : chance;
  if (c < 0.001) return Infinity;        // < 0.1%
  if (c < 0.003) return DROP_FX_T_03PCT; // < 0.3%
  if (c < 0.01) return DROP_FX_T_1PCT;   // < 1%
  if (c <= 0.05) return DROP_FX_T_5PCT;  // ≤ 5%
  return 0;
}

function dropFaceCanvas(slug, rarity, name, svg) {
  const k = slug + '|' + rarity;
  const hit = _dropFaceCache[k];
  if (hit) return hit;
  const cv = document.createElement('canvas');
  if (typeof CardRenderer !== 'undefined' && CardRenderer.renderCardTo) {
    CardRenderer.renderCardTo(cv, {
      svg: (svg != null) ? svg : null, name: name || null,
      rarity, px: DROP_FACE_PX, pad: 0.0756, radius: 0.0588
    });
  }
  _dropFaceCache[k] = cv;
  return cv;
}

// 多张掉落物的排布偏移（相对死亡点）：
//   1 张  -> 正中央
//   2 张  -> 水平并排（中间留 gap）
//   3~6 张 -> 与 Light 多体同思路的环形排布，但半径更大（"离得远一点"）
function dropLayoutOffset(i, n, gap) {
  if (n <= 1) return { x: 0, y: 0 };
  if (n === 2) return { x: (i - 0.5) * gap, y: 0 };
  const R = gap * (n <= 4 ? 0.82 : 0.98);
  const a = -Math.PI / 2 + (i * Math.PI * 2) / n;
  return { x: Math.cos(a) * R, y: Math.sin(a) * R };
}

class DropCard {
  constructor(slug, svg, rarity, name, x, y, off, chance, lifeTicks) {
    this.slug = slug;
    this.svg = svg;
    this.rarity = rarity;
    this.name = name || slug;
    // 出生在【生物死亡点】，再"弹"到各自的目标位置（不是直接出现在那里）
    this.ox = x; this.oy = y;                    // 弹出起点 = 死亡点
    this.tx = x + (off ? off.x : 0);             // 目标位置
    this.ty = y + (off ? off.y : 0);
    this.x = x; this.y = y;
    this.popT = 0;           // 弹出进度 0->1（easeOutBack：先冲出去、再轻轻回落）
    this.count = 1;          // 完全相同的卡牌堆叠在同一张卡上
    this.size = DROP_SIZE;
    const defaultLifeTicks = (DROP_LIFETIME_TICKS[this.rarity] != null)
      ? DROP_LIFETIME_TICKS[this.rarity] : DROP_LIFETIME_TICKS.common;
    this.lifeTicks = (lifeTicks === null && defaultLifeTicks === Infinity)
      ? null
      : (Number.isInteger(lifeTicks) && lifeTicks >= 0 ? lifeTicks : defaultLifeTicks);
    this.life = (this.lifeTicks === null || this.lifeTicks === Infinity)
      ? Infinity : this.lifeTicks * TICK_DT;
    this.fly = 0;            // 0 = 停留；0~1 = 正在飞向玩家（同时缩小）
    this.sx = 0; this.sy = 0;
    this.picked = false;     // 是否已被玩家捡走（到期自然消失 = false）
    this.claimPending = false;
    this.claimDone = false;  // 服务端已确认认领：飞行动画播完后由主循环退场
    this.pickCooldown = 0;
    this.needsRearm = false;
    // 掉落概率（0~1）：由 rollMobDrops 带上，用来决定持续粒子喷多久。
    this.chance = (chance == null) ? null : chance;
    this.sparkT = 0;         // 持续粒子的发射计时
    // 持续冒粒子的总时长：0 = 只有落地那一次 burst；Infinity = 永久（Ultra+ 或 <0.1%）
    this.fxDur = dropFxDuration(this.rarity, this.chance);
    // 随机偏转：-15° ~ +15°（左右各 15 度），让掉在地上的卡看起来是"散落"而非整齐排列。
    // 生成时定死，飞行拾取过程中不再变化。
    this.rot = rand(-Math.PI / 12, Math.PI / 12);
    // 入场 / 退场统一由实体引擎维护（kind = 'drop'：Q 弹入场、到期渐隐并缩 15%）
    EntityFX.spawn(this, 'drop');
  }
  // 开始拾取：记下起点，之后沿缓出曲线飞向玩家中心
  pick() {
    if (this.fly || this.exiting) return;
    this.fly = 0.0001;
    this.picked = true;        // 区分"被捡走"与"到期自然消失"（后者不能进背包）
    this.sx = this.x; this.sy = this.y;
  }
  update(dt, player) {
    // 出场/呼吸/退场计时统一由实体引擎推进；退场期间也要继续走，否则永远播不完、永远回收不掉。
    EntityFX.tickEntity(this, dt);
    this.pickCooldown = Math.max(0, (this.pickCooldown || 0) - dt);
    // 飞行拾取时整体变淡（旧观感）：业务附加倍率由引擎与入场/退场 alpha 相乘
    this.fxAlpha = this.fly ? Math.max(0, 1 - this.fly * 0.85) : null;
    // 认领请求在 pick() 那一刻就发出（与客户端触发同一刻）；飞行与回执并行推进，
    // 所以 claimPending / claimDone 期间仍要继续播飞行动画，不能提前 return。
    if (this.exiting) return;
    // ① 存活时长到期：没有被捡走就开始通用退场（渐隐 + 微缩），播完由引擎回收
    if (!this.fly && Number.isFinite(this.life) && (this.age || 0) >= this.life) {
      EntityFX.despawn(this);
      return;
    }
    // ② 弹出阶段：从死亡点飞向目标位置（期间不可拾取）
    if (this.popT < 1) {
      this.popT = Math.min(1, this.popT + dt / DROP_POP_T);
      const t = this.popT, c1 = 1.10158, c3 = c1 + 1;
      const e = 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);   // easeOutBack，轻微过冲
      this.x = this.ox + (this.tx - this.ox) * e;
      this.y = this.oy + (this.ty - this.oy) * e;
      if (this.popT >= 1) { this.x = this.tx; this.y = this.ty; }
      return;
    }
    if (!this.fly) return;
    this.fly = Math.min(1, this.fly + dt / DROP_FLY_T);
    const t = this.fly;
    const e = 1 - Math.pow(1 - t, 2);            // easeOut：起步快、末端吸附
    this.x = this.sx + (player.x - this.sx) * e;
    this.y = this.sy + (player.y - this.sy) * e;
    // 飞完只表示发起了认领，不代表已进入背包；由服务端回执确认后才能退场。
  }
  // 飞行中缩小到 0.18（看起来就是"被吸进背包"）
  get scale() { return this.fly ? (1 - 0.82 * this.fly) : 1; }
  draw(ctx) {
    const cv = dropFaceCanvas(this.slug, this.rarity, this.name, this.svg);
    // 呼吸：幅度 2.4%，每 2 秒 3 个来回（周期 2/3 s）；飞行缩小由 scale 负责
    const breathe = 1 + DROP_BREATH_AMP * Math.sin((this.age || 0) * DROP_BREATH_W);
    const d = this.size * this.scale * breathe;
    if (d <= 0.5) return;
    // 入场 Q 弹 / 到期渐隐 / 退场缩放全部由 EntityFX.draw 施加，这里只画局部坐标
    EntityFX.draw(ctx, this, (c) => {
      c.rotate(this.rot);
      if (cv) {
        c.imageSmoothingQuality = 'high';
        c.drawImage(cv, -d / 2, -d / 2, d, d);
      } else {
        // 卡面素材尚未就绪：先用稀有度色块占位（不闪烁，拿不到真实卡面时才出现）
        const col = (typeof RARITIES !== 'undefined' && RARITIES[this.rarity]) ? RARITIES[this.rarity].color : '#888';
        c.fillStyle = col;
        c.fillRect(-d / 2, -d / 2, d, d);
      }
      // 数量角标：与背包 .card-count 同一套样式
      if (this.count > 1) {
        c.translate(d * 0.42, -d * 0.30);
        c.rotate(Math.PI / 6);
        const fs = Math.max(6, d * 0.236);
        c.font = '800 ' + fs + 'px ' + CardRenderer.FONT;
        c.textAlign = 'right'; c.textBaseline = 'middle';
        c.lineJoin = 'round'; c.miterLimit = 2;
        c.lineWidth = fs * 0.115;
        c.strokeStyle = '#000';
        c.fillStyle = '#fff';
        const txt = 'x' + fmtNum(this.count);
        c.strokeText(txt, 0, 0);
        c.fillText(txt, 0, 0);
      }
    });
  }
}

// 掉落物粒子（正方形小块，稀有度色）：
//   mode 'burst' = 落地瞬间向四周炸开（Mythic 及以下只有这一下，随后渐隐）
//   mode 'rise'  = Ultra 及以上持续冒出（轻微上飘）
// 出生点固定落在【卡片四周边缘】上（随机一条边、随机位置），并沿外法线方向飞出，
// 所以看起来是从卡面四周冒出来，而不是从卡中心点冒出来。

// Canvas 上下文丢失恢复：掉落卡面离屏缓存作废（下次绘制时重建）
if (typeof CanvasGuard !== 'undefined') {
  CanvasGuard.onRecover(() => { for (const k of Object.keys(_dropFaceCache)) delete _dropFaceCache[k]; });
}
