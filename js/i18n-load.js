// i18n-load.js — 语言包【直接读官方 .txt 原文件】，不生成任何中间 json / js。
//
// 为什么必须是同步 XHR：
//   data.js 在【脚本解析期】就会调用 I18N.t(...) 构建花瓣/生物类型表（PETAL_TYPES 是顶层
//   常量），所以语言包必须在 data.js 之前就绪。脚本解析阶段无法 await，只能同步取。
//   代价只在启动时一次：本地/局域网读 ~26 个小 txt（每个几 KB），可忽略。
//
// 解析规则（与官方文件格式一致，绝不另建中间格式）：
//   · 每行 key=value，按【第一个 =】切分；
//   · 空行、以 # 开头的注释行跳过；
//   · key 里没有 '/' 的，用文件名当命名空间前缀（如 ui.txt 的 Close=Close -> ui/Close），
//     与官方 key 风格一致，也避免不同文件同名 key 互相覆盖；
//   · changelog.txt 不是 key=value 格式（日期 + 制表符条目），不属于语言包，不读。
//
// 结果写进 window.I18N_EN / window.I18N_ZH_CN（沿用 lang.js 既有契约），由紧跟着的
// js/lang.js 注册成语言包。
(function () {
  'use strict';

  // 语言包文件清单（官方 static/i18n/<code>/ 下的 13 个 key=value 文件）
  var FILES = [
    'achievements', 'attributes', 'chat', 'commands', 'drops', 'format', 'maps',
    'mobs', 'petals', 'rarities', 'talents', 'tutorial', 'ui'
  ];
  // 目录代码 -> 挂到 window 上的变量名（lang.js 按这两个名字注册）
  var LOCALES = [['en_US', 'I18N_EN'], ['zh_CN', 'I18N_ZH_CN']];

  function fetchText(url) {
    try {
      var xhr = new XMLHttpRequest();
      xhr.open('GET', url, false);          // 同步：见文件头注释
      xhr.send(null);
      if (xhr.status >= 200 && xhr.status < 300) return xhr.responseText;
      // file:// 直接打开时 status 为 0，但 responseText 有内容
      if (xhr.status === 0 && xhr.responseText) return xhr.responseText;
    } catch (e) { /* 读不到就当缺这条语言包，lang.js 会回退到 <键名> */ }
    return null;
  }

  function parseInto(dict, text, ns) {
    if (!text) return;
    var lines = text.split('\n');
    for (var i = 0; i < lines.length; i++) {
      var s = lines[i].replace(/\r$/, '').trim();
      if (!s || s.charAt(0) === '#') continue;
      var eq = s.indexOf('=');
      if (eq < 0) continue;                 // 非 key=value 行（理论上只有 changelog 会有）
      var key = s.slice(0, eq).trim();
      if (!key) continue;
      dict[key.indexOf('/') >= 0 ? key : (ns + '/' + key)] = s.slice(eq + 1);
    }
  }

  // 破缓存：与素材共用 ASSET_VER（util.js 已先加载），避免改完 txt 还读旧缓存
  var ver = (typeof ASSET_VER !== 'undefined') ? ASSET_VER : 0;
  var base = 'assets/static/i18n/';
  var qs = '?v=' + ver;
  for (var l = 0; l < LOCALES.length; l++) {
    var code = LOCALES[l][0], varName = LOCALES[l][1];
    var dict = {};
    for (var f = 0; f < FILES.length; f++) {
      parseInto(dict, fetchText(base + code + '/' + FILES[f] + '.txt' + qs), FILES[f]);
    }
    window[varName] = dict;
  }
})();
