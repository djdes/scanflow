#!/usr/bin/env node
/**
 * Обложки превью статей блога: public/og/blog/<slug>.png (1200×630).
 *
 * Зачем: у всех статей был один og:image (/og/default.png), и в Telegram, VK,
 * WhatsApp и Google Discover каждая ссылка на блог выглядела как ссылка на
 * главную. Своя обложка — заголовок статьи + сцена по теме — отличает статью
 * в ленте и подсказывает, о чём она, ещё до клика.
 *
 * Запуск (нужен Chromium Playwright):
 *   node tools/og-covers/render.mjs            # все статьи из articles.json
 *   node tools/og-covers/render.mjs <slug>     # одна
 *
 * Скрипт сам прописывает путь в articles.json (ogImage) и в og:image /
 * twitter:image HTML статьи. Тест tests/seo/ogCovers.test.ts сверяет, что
 * у каждой статьи есть свой PNG 1200×630 и HTML ссылается на него.
 *
 * Шрифт — Geist с нашего домена (public/fonts), как на сайте (правило 35).
 * Компании и ИНН на обложках — вымышленные («Зелёный ряд», ИНН с неверной
 * контрольной цифрой), как в примерах лендинга (правило 36).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PUB = path.join(ROOT, 'public');
const SITE = 'https://scanflow.ru';

/** Сцена справа — по теме статьи. Неизвестный slug получает общую. */
const SCENES = {
  'scanflow-vs-rossiyskie-ocr-servisy': `
    <div class="card">
      <div class="card__head"><span>Сравнение сервисов</span><span class="pill">11 сервисов</span></div>
      <div class="row"><span>Цена за накладную</span><span class="mono">₽</span></div>
      <div class="row"><span>Отправка в 1С:УНФ</span><span class="mono">1С</span></div>
      <div class="row"><span>Платёжка в банк</span><span class="mono">Сбер</span></div>
      <div class="row"><span>Бесплатный старт</span><span class="mono">0 ₽</span></div>
      <div class="row row--last"><span>Фото с телефона</span><span class="mono">JPG</span></div>
    </div>`,
  'ocr-nakladnyh-kak-rabotaet': `
    <div class="paper paper--tilt">
      <div class="paper__title">ТОВАРНАЯ НАКЛАДНАЯ <b class="hl">№ 2841</b></div>
      <div class="paper__line">Поставщик <b class="hl">ООО «Зелёный ряд»</b></div>
      <div class="paper__line">Итого <b class="hl">22 893,00</b></div>
    </div>
    <div class="card card--code">
      <div class="code">{<br>&nbsp;&nbsp;"number": <s>"2841"</s>,<br>&nbsp;&nbsp;"supplier": <s>"ООО «Зелёный ряд»"</s>,<br>&nbsp;&nbsp;"inn": <s>"5024183907"</s>,<br>&nbsp;&nbsp;"total": <s>22893.00</s><br>}</div>
    </div>`,
  'perevod-paper-zacenok-v-1c-unf': `
    <div class="card">
      <div class="card__head"><span>Приходная накладная</span><span class="pill">Проверено</span></div>
      <div class="big">№ 2841 от 21.10.2026</div>
      <div class="row"><span>Баклажаны → <i>Баклажан, кг</i></span><span class="mono">2 484,00</span></div>
      <div class="row"><span>Шампиньоны → <i>Грибы шампиньоны</i></span><span class="mono">900,00</span></div>
      <div class="row row--last"><span>14 строк · НДС 22%</span><span class="sum">22 893,00 ₽</span></div>
    </div>
    <div class="toast"><span class="badge">1С</span><div><b>Приходная создана</b><small>УНФ забрала накладную</small></div></div>`,
  'avto-platezhka-v-sberbiznes': `
    <div class="card">
      <div class="card__head"><span>Платёжное поручение</span><span class="pill">Черновик</span></div>
      <div class="row"><span>Получатель</span><span>ООО «Зелёный ряд»</span></div>
      <div class="row"><span>ИНН</span><span class="mono">5024183907</span></div>
      <div class="row"><span>Назначение</span><span>Оплата по накл. № 2841</span></div>
      <div class="row row--last"><span>Сумма</span><span class="sum">22 893,00 ₽</span></div>
    </div>
    <div class="toast"><span class="badge badge--green">₽</span><div><b>Ждёт подписи</b><small>СберБизнес: черновики</small></div></div>`,
  'torg-12-kak-pravilno-raspoznat': `
    <div class="paper">
      <div class="paper__title">ТОРГ-12 <span class="dim">гр. 10 × гр. 11 = гр. 15</span></div>
      <div class="grid"><span>Баклажаны</span><span>12</span><span>207,00</span><b class="ok">2 484,00</b></div>
      <div class="grid"><span>Шампиньоны</span><span>5</span><span>180,00</span><b class="ok">900,00</b></div>
      <div class="grid"><span>Картофель</span><span>13</span><span>58,00</span><b class="bad">7 540,00</b></div>
    </div>
    <div class="toast"><span class="badge badge--warn">!</span><div><b>13 × 58,00 = 754,00</b><small>сумма строки не сходится</small></div></div>`,
  'dadata-i-kontragenty-po-inn': `
    <div class="card">
      <div class="card__head"><span>Поиск по ИНН</span><span class="pill">DaData</span></div>
      <div class="big mono">5024183907</div>
      <div class="row"><span>Название</span><span>ООО «Зелёный ряд»</span></div>
      <div class="row"><span>КПП</span><span class="mono">502401001</span></div>
      <div class="row row--last"><span>Статус</span><span class="ok">Действующая</span></div>
    </div>`,
  'multi-page-nakladnye-sliyanie': `
    <div class="stack">
      <div class="paper paper--s3"><div class="paper__title">стр. 3 из 3</div><div class="paper__line">Итого 22 893,00</div></div>
      <div class="paper paper--s2"><div class="paper__title">стр. 2 из 3</div><div class="paper__line">строки 15–28</div></div>
      <div class="paper paper--s1"><div class="paper__title">ТОВАРНАЯ НАКЛАДНАЯ № 2841</div><div class="paper__line">стр. 1 из 3 · строки 1–14</div></div>
    </div>
    <div class="toast"><span class="badge">3→1</span><div><b>Одна накладная № 2841</b><small>37 строк, итог сходится</small></div></div>`,
};
const DEFAULT_SCENE = SCENES['perevod-paper-zacenok-v-1c-unf'];

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

function metaContent(html, prop) {
  const m = html.match(new RegExp(`<meta\\s+property="${prop}"\\s+content="([^"]*)"`, 'i'));
  return m ? m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&') : null;
}

function pageHtml({ title, section, minutes, scene }) {
  const fonts = pathToFileURL(path.join(PUB, 'fonts')).href;
  const size = title.length > 46 ? 60 : title.length > 32 ? 68 : 76;
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><style>
@font-face{font-family:Geist;font-weight:400 700;src:url('${fonts}/geist-v5-latin.woff2') format('woff2');unicode-range:U+0000-00FF,U+2000-206F,U+2212}
@font-face{font-family:Geist;font-weight:400 700;src:url('${fonts}/geist-v5-latin-ext.woff2') format('woff2');unicode-range:U+0100-02BA,U+20A0-20C4}
@font-face{font-family:Geist;font-weight:400 700;src:url('${fonts}/geist-v5-cyrillic.woff2') format('woff2');unicode-range:U+0400-045F,U+2116}
@font-face{font-family:GeistMono;font-weight:400 700;src:url('${fonts}/geist-mono-v6-latin.woff2') format('woff2');unicode-range:U+0000-00FF,U+2000-206F}
@font-face{font-family:GeistMono;font-weight:400 700;src:url('${fonts}/geist-mono-v6-latin-ext.woff2') format('woff2');unicode-range:U+0100-02BA,U+20A0-20C4}
@font-face{font-family:GeistMono;font-weight:400 700;src:url('${fonts}/geist-mono-v6-cyrillic.woff2') format('woff2');unicode-range:U+0400-045F,U+2116}
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:1200px;height:630px}
body{font-family:Geist,sans-serif;color:#171717;background:#fafafa url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16'%3E%3Ccircle cx='1' cy='1' r='1' fill='%23171717' fill-opacity='0.09'/%3E%3C/svg%3E");display:flex;overflow:hidden}
.mono,.code,.paper{font-family:GeistMono,monospace}
.left{width:620px;padding:64px 40px 60px 72px;display:flex;flex-direction:column}
.logo{display:flex;align-items:center;gap:14px;font-weight:700;font-size:26px;letter-spacing:-.01em}
.logo svg{width:40px;height:40px}
.kicker{margin-top:auto;display:flex;align-items:center;gap:10px;font-size:22px;color:#525252}
.kicker i{width:10px;height:10px;border-radius:2px;background:#1a6ed8}
h1{margin-top:18px;font-size:${size}px;line-height:1.04;letter-spacing:-.035em;font-weight:700;
  background:linear-gradient(180deg,#000 0%,#3a3a3a 100%);-webkit-background-clip:text;color:transparent}
.meta{margin-top:26px;font-size:20px;color:#737373}
.right{flex:1;position:relative;display:flex;flex-direction:column;justify-content:center;gap:22px;padding:0 64px 0 8px}
.card{background:#fff;border-radius:18px;padding:26px 28px;box-shadow:0 2px 4px rgba(23,23,23,.05),0 24px 48px rgba(23,23,23,.12);font-size:19px}
.card__head{display:flex;justify-content:space-between;align-items:center;color:#525252;margin-bottom:12px;font-size:18px}
.pill{background:rgba(26,110,216,.08);color:#1a6ed8;font-weight:600;font-size:15px;padding:5px 11px;border-radius:7px}
.big{font-size:27px;font-weight:700;margin:2px 0 10px;letter-spacing:-.01em}
.row{display:flex;justify-content:space-between;gap:16px;padding:12px 0;border-bottom:1px solid #e8e8e8}
.row--last{border-bottom:0;padding-bottom:0}
.row i{color:#1a6ed8;font-style:normal}
.sum{font-weight:700;font-size:24px}
.ok{color:#15803d;font-weight:600}.bad{color:#c53030;font-weight:700;background:rgba(197,48,48,.08);border-radius:4px}
.toast{align-self:flex-start;display:flex;align-items:center;gap:14px;background:#fff;border-radius:14px;padding:14px 22px 14px 14px;box-shadow:0 1px 2px rgba(23,23,23,.05),0 8px 24px rgba(23,23,23,.09);font-size:18px}
.toast small{display:block;color:#737373;font-size:15px;margin-top:3px}
.badge{min-width:42px;height:42px;padding:0 6px;border-radius:9px;background:#171717;color:#fff;display:grid;place-items:center;font-weight:700;font-size:16px}
.badge--green{background:#15803d}.badge--warn{background:#9a5b00}
.paper{background:#fdfcf8;color:#262626;padding:24px 26px;box-shadow:0 1px 1px rgba(23,23,23,.08),0 12px 32px rgba(23,23,23,.14);font-size:16px}
.paper--tilt{transform:rotate(-2deg)}
.paper__title{font-weight:700;letter-spacing:.02em;margin-bottom:14px}
.paper__line{padding:8px 0;border-top:1px dashed #dcd8ce;color:#6b6b6b}
.paper .dim{color:#6b6b6b;font-weight:400;font-size:14px;margin-left:8px}
.hl{border:2px solid #1a6ed8;border-radius:6px;padding:1px 6px;color:#171717}
.grid{display:grid;grid-template-columns:1.6fr .5fr 1fr 1.2fr;gap:8px;padding:9px 0;border-top:1px dashed #dcd8ce;text-align:right}
.grid span:first-child{text-align:left}
.card--code{background:#171717;color:#e5e5e5;margin-left:40px}
.code{font-size:17px;line-height:1.6}.code s{text-decoration:none;color:#93c5fd}
.stack{position:relative;height:300px}
.stack .paper{position:absolute;left:0;right:0;height:150px}
.paper--s3{top:0;transform:rotate(4deg) translateX(30px);opacity:.75}
.paper--s2{top:50px;transform:rotate(2deg) translateX(15px);opacity:.88}
.paper--s1{top:110px}
</style></head><body>
<div class="left">
  <div class="logo"><svg viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#1a6ed8"/><path d="M17 21.5h30" stroke="#fff" stroke-width="5.5" stroke-linecap="round"/><path d="M17 32h23" stroke="#fff" stroke-width="5.5" stroke-linecap="round" opacity=".78"/><path d="M17 42.5h16" stroke="#fff" stroke-width="5.5" stroke-linecap="round" opacity=".56"/></svg>ScanFlow · Блог</div>
  <div class="kicker"><i></i>${esc(section)}</div>
  <h1>${esc(title)}</h1>
  <div class="meta">${minutes} ${plural(minutes, 'минута', 'минуты', 'минут')} чтения · scanflow.ru/blog</div>
</div>
<div class="right">${scene}</div>
</body></html>`;
}

function setMeta(html, attr, name, value) {
  const re = new RegExp(`(<meta\\s+${attr}="${name}"\\s+content=")[^"]*(")`, 'i');
  if (!re.test(html)) throw new Error(`нет <meta ${attr}="${name}">`);
  return html.replace(re, `$1${value}$2`);
}

async function main() {
  const only = process.argv[2];
  const listPath = path.join(PUB, 'blog', 'articles.json');
  let listText = fs.readFileSync(listPath, 'utf8');
  const list = JSON.parse(listText);
  const outDir = path.join(PUB, 'og', 'blog');
  fs.mkdirSync(outDir, { recursive: true });

  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });

  for (const a of list.articles) {
    if (only && a.slug !== only) continue;
    const htmlPath = path.join(PUB, 'blog', `${a.slug}.html`);
    let html = fs.readFileSync(htmlPath, 'utf8');
    // На обложке — короткий заголовок превью (og:title): полный не влезает крупно.
    const title = metaContent(html, 'og:title') || a.title;
    const section = metaContent(html, 'article:section') || 'Блог';
    await page.setContent(pageHtml({ title, section, minutes: a.readingMinutes, scene: SCENES[a.slug] || DEFAULT_SCENE }));
    await page.evaluate(() => document.fonts.ready);
    const rel = `/og/blog/${a.slug}.png`;
    await page.screenshot({ path: path.join(PUB, rel), type: 'png' });

    // Правка текстом, а не JSON.stringify: формат файла (теги в строку) остаётся.
    const re = new RegExp(`("slug":\\s*"${a.slug}"[\\s\\S]*?"ogImage":\\s*")[^"]*(")`);
    if (!re.test(listText)) throw new Error(`нет ogImage у ${a.slug} в articles.json`);
    listText = listText.replace(re, `$1${rel}$2`);
    html = setMeta(html, 'property', 'og:image', SITE + rel);
    html = setMeta(html, 'name', 'twitter:image', SITE + rel);
    fs.writeFileSync(htmlPath, html);
    console.log(`✓ ${rel} — «${title}»`);
  }
  await browser.close();
  fs.writeFileSync(listPath, listText);
}

main().catch((e) => { console.error(e); process.exit(1); });
