// data-load.js — 游戏数据表【直接读 assets/data/*.json 原文件】，不生成任何中间 js。
//
// 为什么是同步 XHR：data.js / talents-data.js 在【脚本解析期】就用这些表构建类型
// （PETAL_TYPES / MOB_TYPES / TALENTS 都是顶层常量），必须在此之前就绪；解析阶段无法 await。
// 代价只在启动时一次：本地读 7 个小 json（合计 ~550KB），可忽略。
//
// 服务端（server.js 的 vm 沙箱）不走这里：loadWorld() 直接读盘注入 sandbox.window.GAME_DATA
// （结构与这里拼出来的完全一致），避免在沙箱里模拟 XMLHttpRequest。
//
// 结果：window.GAME_DATA = { rarities, levels, petals, mobs, talents, behaviors:{mobs,petals} }
(function () {
  'use strict';

  // 数据表清单（assets/data/<name>.json）；behaviors-* 是官方维基行为描述 + local 本地实现关联
  var FILES = ['rarities', 'levels', 'petals', 'mobs', 'talents', 'behaviors-mobs', 'behaviors-petals'];

  function fetchJson(url) {
    try {
      var xhr = new XMLHttpRequest();
      xhr.open('GET', url, false);          // 同步：见文件头注释
      xhr.send(null);
      var txt = null;
      if (xhr.status >= 200 && xhr.status < 300) txt = xhr.responseText;
      else if (xhr.status === 0 && xhr.responseText) txt = xhr.responseText;   // file:// 兜底
      return txt ? JSON.parse(txt) : null;
    } catch (e) {
      return null;
    }
  }

  // 破缓存：与素材共用 ASSET_VER（util.js 已先加载）
  var ver = (typeof ASSET_VER !== 'undefined') ? ASSET_VER : 0;
  var base = 'assets/data/';
  var qs = '?v=' + ver;
  var raw = {};
  for (var i = 0; i < FILES.length; i++) raw[FILES[i]] = fetchJson(base + FILES[i] + '.json' + qs);

  window.GAME_DATA = {
    rarities: raw.rarities,
    levels: raw.levels,
    petals: raw.petals,
    mobs: raw.mobs,
    talents: raw.talents,
    behaviors: { mobs: raw['behaviors-mobs'], petals: raw['behaviors-petals'] },
  };
})();
