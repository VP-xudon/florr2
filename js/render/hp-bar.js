// render/hp-bar.js — 通用血条：黑框 + 灰色残影 + 主条 + 外描边（全部纯色，无渐变）
//
// 这是【唯一】的血条绘制实现：生物名牌、主角头顶、Boss 条、左上角状态框都调它。
// 差异只由参数表达：
//   · pad   —— 填充内缩（左上角状态框要"条比框小一点点"，生物/主角用 0）
//   · stroke—— 外描边粗细（生物/主角用 bh*0.22 的黑边；状态框用细边）
//   · ghost —— 残影比例（慢速跟随的那条淡灰缓冲条）
//   · invulnA —— 无敌时整体插值到"白底 + 金色填充"
//
// 调用：drawHpBar(ctx, { x, y, w, h, ratio, ghost, invulnA, pad, fillX, stroke, radius, back, alpha })
//   fillX —— 填充区的左边界（绝对坐标）。用于"黑框从更左边开始、但填充只从可见处开始"的场景
//            （左上角状态框：黑框被头像压住一段，填充从头像右缘开始）。

const HPBAR_DEFAULTS = {
  pad: 0,            // 填充相对黑框的内缩（px）
  stroke: -1,        // 外描边宽度；< 0 = 自动 max(1.2, h * 0.22)
  radius: -1,        // < 0 = min(h / 2, 6)
  back: null,        // null = '#2b2b33'（无敌时插值到 INVULN_BAR_BACK）
  ghost: null,       // null = 直接用 ratio（没有残影）
  invulnA: 0,
  alpha: 1
};

function drawHpBar(ctx, o) {
  if (!ctx || !o) return;
  const w = o.w, h = o.h;
  if (!(w > 0) || !(h > 0)) return;
  const pad = (o.pad == null) ? HPBAR_DEFAULTS.pad : o.pad;
  const rad = (o.radius == null || o.radius < 0) ? Math.min(h / 2, 6) : o.radius;
  const gold = o.invulnA || 0;
  const back = o.back || '#2b2b33';
  const ratio = clamp(o.ratio || 0, 0, 1);
  const ghost = (o.ghost == null) ? ratio : clamp(o.ghost, 0, 1);
  // 填充区：左边界可被 fillX 覆盖（此时左侧不再额外内缩）
  const fx = (o.fillX != null) ? o.fillX : o.x + pad;
  const fy = o.y + pad;
  const fw = Math.max(0, o.x + w - pad - fx);
  const fh = Math.max(0, h - pad * 2);
  const frad = Math.max(0, Math.min(fh / 2, rad - pad));

  ctx.save();
  if (o.alpha != null) ctx.globalAlpha = o.alpha;

  // 黑框（gold = 0 时直接用原色：back 可能是 rgba()，不必走 mixHex）
  roundRectPath(ctx, o.x, o.y, w, h, rad);
  ctx.fillStyle = (gold > 0.001 && typeof mixHex === 'function')
    ? mixHex(back, INVULN_BAR_BACK, gold) : back;
  ctx.fill();

  if (fw > 0 && fh > 0) {
    // 灰色残影（慢速跟随；平时被主条完全盖住，掉血瞬间才露出来）
    if (ghost > 0) {
      roundRectPath(ctx, fx, fy, Math.max(fh, fw * ghost), fh, frad);
      ctx.fillStyle = (gold > 0.001 && typeof mixHex === 'function')
        ? mixHex('#b9bec8', INVULN_BAR_BACK, gold) : '#b9bec8';
      ctx.fill();
    }
    // 主条（纯色，绿 -> 红连续；o.fill 可指定固定色，如经验条的黄色）
    if (ratio > 0) {
      roundRectPath(ctx, fx, fy, Math.max(fh, fw * ratio), fh, frad);
      const c = o.fill || ((typeof hpBarColor === 'function') ? hpBarColor(ratio) : '#4fc23a');
      ctx.fillStyle = (gold > 0.001 && typeof mixHex === 'function')
        ? mixHex(c, INVULN_BAR_FILL, gold) : c;
      ctx.fill();
    }
  }

  // 外描边（画在最后，压住填充边缘）
  const sw = (o.stroke == null || o.stroke < 0) ? Math.max(1.2, h * 0.22) : o.stroke;
  if (sw > 0) {
    ctx.lineWidth = sw;
    ctx.strokeStyle = '#000';
    roundRectPath(ctx, o.x, o.y, w, h, rad);
    ctx.stroke();
  }
  ctx.restore();
}
