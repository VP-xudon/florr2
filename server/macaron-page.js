// server/macaron-page.js — 统一的"马卡龙红 + 白字黑描边"整页提示
//
// 地区限制页与 IP 封禁页共用这一份视觉，两处观感必须完全一致
// （同一个背景色、同一套描边、同一个字体），只有文案不同。
//
// 为什么是服务端整页 HTML 而不是前端渲染：
//   这两类拒绝发生在【页面加载之前】—— 受限地区连 index.html 都不该拿到，
//   被封 IP 也不该收到任何站点资源。所以必须是服务端直接吐出的一整页。
'use strict';

// 红色马卡龙色（客户端封禁页 js/ui/ban-screen.js 的 MACARON 是同一个值）
const MACARON = '#F49AA7';

// 按 Accept-Language 的主语言选文案；挑不到用英文。
function langOf(req, texts) {
  const al = String((req && req.headers && req.headers['accept-language']) || '').toLowerCase();
  for (const part of al.split(',')) {
    const tag = part.split(';')[0].trim().slice(0, 2);
    if (texts[tag]) return tag;
  }
  return 'en';
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// texts = { zh: '...', en: '...', ... }
function page(req, texts) {
  const lang = langOf(req, texts);
  const text = texts[lang] || texts.en;
  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>403</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Ubuntu:wght@500;700&display=swap">
<style>
  html,body{height:100%;margin:0}
  body{
    background:${MACARON};
    display:flex;align-items:center;justify-content:center;
    padding:6vw;box-sizing:border-box;
    font-family:Ubuntu,'Ubuntu',system-ui,-apple-system,sans-serif;
  }
  /* 白色字 + 黑色描边：纯色描边（项目禁用渐变），用多重 text-shadow 拼一圈 */
  p{
    margin:0;max-width:22em;
    color:#fff;
    font-size:clamp(18px,2.6vw,34px);
    font-weight:700;
    line-height:1.6;
    text-align:center;
    letter-spacing:.01em;
    text-shadow:
      -2px -2px 0 #000, 0 -2px 0 #000, 2px -2px 0 #000,
      -2px 0 0 #000, 2px 0 0 #000,
      -2px 2px 0 #000, 0 2px 0 #000, 2px 2px 0 #000;
  }
</style>
</head>
<body><p>${esc(text)}</p></body>
</html>`;
}

// ---- IP 封禁页（永久，不参与倒计时）----
const IP_NOTICE = {
  zh: '您的 IP 地址已被封禁，且不会自动解除。',
  en: 'Your IP address has been banned permanently.',
  ja: 'お客様の IP アドレスは永久にブロックされています。',
  ko: '귀하의 IP 주소는 영구적으로 차단되었습니다.',
  ru: 'Ваш IP-адрес заблокирован навсегда.',
  es: 'Su dirección IP ha sido bloqueada de forma permanente.',
  pt: 'Seu endereço IP foi bloqueado permanentemente.',
  fr: 'Votre adresse IP a été bannie définitivement.',
  de: 'Ihre IP-Adresse wurde dauerhaft gesperrt.',
  it: 'Il tuo indirizzo IP è stato bloccato in modo permanente.',
};

function ipBannedHtml(req) { return page(req, IP_NOTICE); }

module.exports = { MACARON, langOf, page, esc, IP_NOTICE, ipBannedHtml };
