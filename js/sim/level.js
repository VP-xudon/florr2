// sim/level.js — 等级 <-> 经验 的换算（服务端权威，客户端只读）
//
// 为什么单独一个文件：等级和经验是【强关联】的两个字段，不是可以各改各的。
// 这个换算以前只存在于 _grantXp 的 while 循环里，所以「管理端直接写库」、
// 「入服灌存档」这些路径都绕过了它 —— 表现就是改了经验等级不动、改了等级
// 经验不跟着变。现在换算只有这一份实现，凡是要动 level/xp 的地方都调它。
//
// 语义（与官方一致）
//   · 同一级内 xp 是【本级已累计】的进度，不是总值。升一级先扣掉 xpForLevel(level)。
//   · 满级（XP_MAX_LEVEL）之后不再累积经验：xp 归 0、xpForLevel 返回 Infinity。
//
// 用法
//   normalizeLevelXp(1, 1000)            -> { level, xp, xpNext }   // 自动连续升级
//   levelXpFromCumulative(10, 50000)     -> 第 10 级已攒 50000【总值】时的状态
//   cumulativeXpOf(level, xp)            -> 从 1 级练到现在一共需要多少 XP
const LevelMath = {
  // 把 (level, xp) 拉回自洽状态：等级升到经验撑得住的最高级，余量留在 xp。
  // 入参非法（NaN / 负数 / 越界）一律夹到合法区间，不抛异常 ——
  // 调用它的既有入服路径也有管理端写入，两者都不该因为一个脏值炸掉。
  normalizeLevelXp(level, xp) {
    const maxLv = (typeof XP_MAX_LEVEL === 'number') ? XP_MAX_LEVEL : 300;
    let lv = Math.floor(Number(level));
    if (!Number.isFinite(lv) || lv < 1) lv = 1;
    if (lv > maxLv) lv = maxLv;
    let rest = Math.floor(Number(xp));
    if (!Number.isFinite(rest) || rest < 0) rest = 0;

    while (lv < maxLv) {
      const need = xpForLevel(lv);
      if (!(rest >= need)) break;
      rest -= need;
      lv++;
    }
    // 满级：不再累积（否则经验条会一直溢出到无意义的天文数字）
    if (lv >= maxLv) rest = 0;
    // 满级没有"下一级"：xpNext 必须是 0（xpForLevel(300) 仍会返回表里最后一项，
    // 直接拿它当进度条分母会让满级玩家的条永远空着）。
    const next = (lv >= maxLv) ? 0 : xpForLevel(lv);
    return { level: lv, xp: rest, xpNext: Number.isFinite(next) ? next : 0 };
  },

  // 从 1 级 0 经验开始，练到 (level, xp) 一共需要多少 XP。
  // 用于「按总值改经验」：管理员填一个累计值，反推该落在哪一级。
  cumulativeXpOf(level, xp) {
    const n = this.normalizeLevelXp(level, xp);
    let sum = 0;
    for (let i = 1; i < n.level; i++) {
      const need = xpForLevel(i);
      if (!Number.isFinite(need)) break;
      sum += need;
    }
    return sum + n.xp;
  },

  // 反方向：给定一个累计总值，算出等级与本级进度。
  // 总值是单调的，所以直接逐级减；300 级最多循环 300 次，代价可以忽略。
  levelXpFromCumulative(total) {
    const maxLv = (typeof XP_MAX_LEVEL === 'number') ? XP_MAX_LEVEL : 300;
    let rest = Math.floor(Number(total));
    if (!Number.isFinite(rest) || rest < 0) rest = 0;
    let lv = 1;
    while (lv < maxLv) {
      const need = xpForLevel(lv);
      if (!Number.isFinite(need) || !(rest >= need)) break;
      rest -= need;
      lv++;
    }
    if (lv >= maxLv) rest = 0;
    const next = (lv >= maxLv) ? 0 : xpForLevel(lv);
    return { level: lv, xp: rest, xpNext: Number.isFinite(next) ? next : 0 };
  },
};

if (typeof module !== 'undefined' && module.exports) module.exports = { LevelMath };
