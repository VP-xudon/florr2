// server/geo.js — 按访问来源国家/地区做访问限制（Node 专用）
//
// 【为什么放在服务端而不是客户端】
//   客户端判地区要额外请求一个 IP 地理库，既慢又能被改包绕过；
//   而真实部署时（Cloudflare / Vercel / Nginx+GeoIP）边缘节点已经把国家码
//   写进请求头了，服务端读一行就够，而且无法被客户端伪造。
//
// 【没有国家码时一律放行】
//   本地开发、直连 IP、内网访问都不会带这些头。把它们当成"受限地区"会让
//   开发者连自己的页面都打不开，所以缺省是 allow —— 限制只在有明确证据时生效。
//
// 测试用：环境变量 GEO_COUNTRY=US 可强制指定国家码（不影响生产，未设置时忽略）。
'use strict';

const { page } = require('./macaron-page');

// 受限地区：美国及其全部海外领地 + 巴西及其全部所属领土。
//   US 本土 / PR 波多黎各 / GU 关岛 / VI 美属维尔京群岛 / AS 美属萨摩亚 /
//   MP 北马里亚纳群岛 / UM 美国本土外小岛屿。
//   巴西的州与属地共用同一个 ISO 国家码 BR，没有单独的二级码。
const BLOCKED = new Set(['US', 'PR', 'GU', 'VI', 'AS', 'MP', 'UM', 'BR']);

// 从请求头取国家码。按"越可信越靠前"排列：
//   cf-ipcountry      Cloudflare（最常用，且无法被客户端覆盖）
//   x-vercel-ip-country Vercel
//   x-country-code / x-geoip-country / x-real-country  常见反代约定
function countryOf(req) {
  const forced = process.env.GEO_COUNTRY;
  if (forced) return String(forced).toUpperCase().slice(0, 2);
  const h = (req && req.headers) || {};
  const raw = h['cf-ipcountry'] || h['x-vercel-ip-country'] || h['x-country-code']
    || h['x-geoip-country'] || h['x-real-country'] || '';
  const cc = String(raw).trim().toUpperCase();
  // 只接受两位字母（Cloudflare 的 "XX"/"T1" 这类占位值不参与判定）
  return /^[A-Z]{2}$/.test(cc) ? cc : '';
}

function isBlocked(req) {
  const cc = countryOf(req);
  return !!cc && BLOCKED.has(cc);
}

// 提示文案：按 Accept-Language 的主语言挑一条，挑不到用英文。
// 这些是"法律声明"，必须短且准确，不做任何品牌露出（用户口径：不予展示任何）。
const NOTICE = {
  zh: '对不起，因为法律因素，本页面不对您所在的国家或地区开放。',
  en: 'Sorry. Due to legal reasons, this page is not available in your country or region.',
  ja: '申し訳ありません。法的な理由により、このページはお住まいの国または地域ではご利用いただけません。',
  ko: '죄송합니다. 법적 사유로 인해 이 페이지는 귀하의 국가 또는 지역에서 제공되지 않습니다.',
  ru: 'Извините. По юридическим причинам эта страница недоступна в вашей стране или регионе.',
  es: 'Lo sentimos. Por motivos legales, esta página no está disponible en su país o región.',
  pt: 'Desculpe. Por motivos legais, esta página não está disponível no seu país ou região.',
  fr: 'Désolé. Pour des raisons légales, cette page n\'est pas disponible dans votre pays ou région.',
  de: 'Entschuldigung. Aus rechtlichen Gründen ist diese Seite in Ihrem Land oder Ihrer Region nicht verfügbar.',
  it: 'Ci scusiamo. Per motivi legali, questa pagina non è disponibile nel tuo paese o regione.',
};

function blockedHtml(req) { return page(req, NOTICE); }

module.exports = { countryOf, isBlocked, blockedHtml, BLOCKED, NOTICE };
