// 天赋数据（唯一来源 = assets/data/talents.json，属于 assets 素材库的一部分）
//
// 本文件只保留查询入口 Talents（byKey / maxLevel / tier / costBetween / reqMet / totalCost）。
// 数据字段说明（见 assets/data/talents.json）：
//   key     天赋标识（存档里用的就是这个）
//   name    显示名
//   x / y   天赋大图上的坐标（花心在 0,0）
//   wired   效果是否已接进引擎；false = 数据/UI 有，但只展示不生效
//   tiers[] 逐级：rarity(标志色) / cost(TP) / desc(悬浮说明) / req(前置) / effect(数值)
//     · req = { key, level }，level 是"需要把那个天赋买到第几级"
//     · effect 是该级的【绝对值或倍率】，不是增量
//
// 浏览器：js/data-load.js 在 data.js 之前同步读入 window.GAME_DATA；
// 服务端：server.js 的 loadWorld() 直接读盘注入 sandbox.window.GAME_DATA。
// 数据来源：https://official-florio.fandom.com/wiki/Talents（2026-12 抓取）
'use strict';

const _TD = (typeof window !== 'undefined' && window.GAME_DATA && window.GAME_DATA.talents) || null;
if (!_TD || !Array.isArray(_TD.list)) {
  throw new Error('[talents] assets/data/talents.json 未加载（需要 js/data-load.js 在 talents-data.js 之前，或服务端注入 window.GAME_DATA）');
}
const TALENT_RARITIES = _TD.rarities.slice();

const TALENTS = _TD.list;

// ---- 统一查询入口（所有消费方只走这几个函数，别自己去翻数组）----
const Talents = {
  list: TALENTS,
  // 同一天赋相邻等级的纵向间距（UI 渲染每个等级的圆时用同一个数，
  // 改这里 = 整棵树的行距一起变，不用去改 CSS）
  LEVEL_GAP: 96,
  byKey(key) {
    for (let i = 0; i < TALENTS.length; i++) if (TALENTS[i].key === key) return TALENTS[i];
    return null;
  },
  // 这个天赋最多能买到第几级（= tiers 长度）
  maxLevel(key) {
    const t = this.byKey(key);
    return t ? t.tiers.length : 0;
  },
  // 第 level 级（1-based）的配置；越界返回 null
  tier(key, level) {
    const t = this.byKey(key);
    if (!t || level < 1 || level > t.tiers.length) return null;
    return t.tiers[level - 1];
  },
  // 从 fromLevel 买到 toLevel 的总花费（wiki 的"一次买多级"口径：逐级累加）
  costBetween(key, fromLevel, toLevel) {
    const t = this.byKey(key);
    if (!t) return 0;
    let sum = 0;
    for (let l = Math.max(1, fromLevel + 1); l <= Math.min(toLevel, t.tiers.length); l++) {
      sum += (t.tiers[l - 1].cost || 0);
    }
    return sum;
  },
  // 前置是否满足：req.level 表示"那个天赋至少要买到第几级"
  reqMet(key, level, levels) {
    const t = this.tier(key, level);
    if (!t) return false;
    if (!t.req) return true;
    return ((levels && levels[t.req.key]) | 0) >= t.req.level;
  },
  // 全树总花费（重置时用来校验 / 展示）
  totalCost() {
    let sum = 0;
    for (const t of TALENTS) for (const x of t.tiers) sum += (x.cost || 0);
    return sum;
  },
  // ---- 本地化：官方语言包 Talents/<sid>/Name|Description + {N:fmt} 参数 ----
  // tiers[].sid / params 来自官方天赋导出（见 assets/data/talents.json）：
  //   · {N:tooltip} / {N}：原样数字，最多保留两位小数（0.30000000000000004 -> 0.3）
  //   · {N:perc}：比例转百分数（0.3 -> 30，模板自己带 % 号）
  //   · {N:rarity}：稀有度键（rarity 名由模板里的 {#Rarities/{0}/NameColored} 引用取）
  //   · params 里的 ["pr","eternal"] = 花瓣稀有度键，取第二项
  // 没有 sid 的天赋（如本地自加的 rigidBody）走 assets/data/talents.json 里的英文 desc / 本地 i18n。
  localizedName(t) {
    if (!t) return '';
    const first = (t.tiers && t.tiers[0]) || null;
    const sid = (first && first.sid) || t.key;
    if (typeof I18N !== 'undefined') {
      const v = I18N.opt('Talents/' + sid + '/Name', '');
      if (v) return v;
    }
    return t.name || '';
  },
  localizedDesc(key, level) {
    const t = (typeof key === 'string') ? this.byKey(key) : key;
    const tier = t && t.tiers[level - 1];
    if (!tier) return '';
    const fallback = String(tier.desc || '');
    if (!tier.sid || typeof I18N === 'undefined') return fallback;
    const tpl = I18N.opt('Talents/' + tier.sid + '/Description', '');
    if (!tpl) return fallback;
    return formatTalentDesc(tpl, tier.params || []);
  },
};

// 官方天赋描述里的 {N:fmt} 参数格式化 + {#...} 引用解析（纯文本；<n/> 留给悬浮框换行）。
function _talentParamText(p, fmt) {
  if (Array.isArray(p)) return String(p[1] != null ? p[1] : p[0]);
  if (typeof p !== 'number' || !isFinite(p)) return String(p == null ? '' : p);
  const v = (fmt === 'perc') ? p * 100 : p;
  return String(Math.round(v * 100) / 100);
}
function formatTalentDesc(tpl, params) {
  let s = String(tpl || '');
  s = s.replace(/\{(\d+)(?::([a-z]+))?\}/g, (m, n, fmt) => {
    const i = parseInt(n, 10);
    if (!params || i >= params.length) return '';
    return _talentParamText(params[i], fmt);
  });
  // 参数替换后才成形的引用（如 {#Rarities/{0}/NameColored} -> {#Rarities/eternal/NameColored}）
  for (let pass = 0; pass < 4 && s.indexOf('{#') >= 0; pass++) {
    const before = s;
    s = s.replace(/\{#([^{}#]+)\}/g, (m, k) => I18N.opt(k, '') || m);
    if (s === before) break;
  }
  return s.replace(/<c\b[^>]*>/gi, '').replace(/<\/c>/gi, '');
}
