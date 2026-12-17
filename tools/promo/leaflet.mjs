// Листовка ScanFlow: две страницы A4 в стиле лендинга (Geist, один синий акцент), HTML → PDF
// в Chromium. Первая страница — что это, как работает и что сервис берёт на себя; вторая —
// карточка со сканом, с чем работает, тарифы и контакты. Порядок — docs/promo.md:
//
//   node tools/promo/capture.mjs     снимки кабинета (если ещё не сняты)
//   node tools/promo/leaflet.mjs
//
// Тексты — те же, что на лендинге (public/index.html): обещания только подтверждённые кодом
// (правило 36 CLAUDE.md). Тарифы читаются прямо из блока тарифов лендинга и сверяются с
// src/billing/catalog.ts: цена или число страниц разошлись — скрипт падает. Поменялись тексты
// лендинга — пересоберите листовку.
//
// Никаких теней, размытия, opacity и полупрозрачных цветов: Chromium кладёт их в PDF мягкими
// масками (/SMask), а просмотрщик на iPhone рисует такие маски серыми плашками поверх текста.
// Скрипт падает, если маска всё же попала в PDF.
//
// Пишет public/promo/scanflow-leaflet.pdf, превью первой страницы public/promo/leaflet.webp
// (карточка на главной) и раздел leaflet в public/promo/overview.json. Снимки обеих страниц
// для проверки глазами — output/promo/leaflet-{1,2}.png.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import QRCode from 'qrcode';
import { OUT, PUBLIC_PROMO, ROOT, launchChromium, mkdirp, readJson, sha, sh, writeJson } from './lib.mjs';

const SHOTS = path.join(OUT, 'shots');
const JPG = path.join(OUT, 'leaflet-img');
export const PDF_NAME = 'scanflow-leaflet.pdf';
const MANIFEST = path.join(PUBLIC_PROMO, 'overview.json');
const LANDING = path.join(ROOT, 'public/index.html');
const SITE = 'scanflow.ru';
const EMAIL = 'hi@scanflow.ru';
const QR_URL = 'https://scanflow.ru/?utm_source=leaflet&utm_medium=print';
// Превью на лендинге — 110 CSS px в ширину; 330 px хватает экрану с плотностью 3×.
const PREVIEW_W = 330;
const PREVIEW_NAME = 'leaflet.webp';

// Снимки кабинета в PDF — JPEG: PNG Chromium вшивает без сжатия с потерями.
// Ширина в пикселях: экран ПК (1440 CSS px) и телефона (390 CSS px) в 2×.
const LEAFLET_SHOTS = { ready: 1400, 'review-1': 2000, 'm-home': 560 };

const file = (p) => pathToFileURL(p).href;
const NB = '\u00a0';

/** Текст из куска нашей разметки: без тегов, &nbsp; → неразрывный пробел. */
export function plainText(html) {
  return String(html).replace(/<[^>]+>/g, '').replace(/&nbsp;/g, NB).replace(/&laquo;/g, '«').replace(/&raquo;/g, '»')
    .replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
}

/**
 * Тарифы с лендинга: карточки .plan внутри .plans и строка Enterprise (.plan-wide).
 * Пункты списка остаются нашей разметкой (strong, &nbsp;) — их вставляем как есть.
 */
export function landingPlans(html) {
  const block = html.split('<div class="plans">')[1]?.split('<div class="plan-wide"')[0];
  const wide = html.split('<div class="plan-wide"')[1]?.split('</div>')[0];
  if (!block || !wide) throw new Error('Нет блока тарифов в public/index.html');
  const pick = (re, s, what) => {
    const m = s.match(re);
    if (!m) throw new Error(`В тарифах лендинга нет ${what}`);
    return m[1];
  };
  const plans = [...block.matchAll(/<article class="plan[^"]*"[\s\S]*?<\/article>/g)].map(([a]) => ({
    featured: /plan--featured/.test(a),
    flag: a.match(/class="plan__flag">([\s\S]*?)<\/p>/)?.[1] ?? null,
    name: plainText(pick(/class="plan__name">([\s\S]*?)<\/h3>/, a, 'названия')),
    price: plainText(pick(/class="plan__price"><b>([\s\S]*?)<\/b>/, a, 'цены')),
    unit: plainText(pick(/class="plan__price"><b>[\s\S]*?<\/b><span>([\s\S]*?)<\/span>/, a, 'единицы цены')),
    period: pick(/class="plan__period">([\s\S]*?)<\/p>/, a, 'срока'),
    items: [...a.matchAll(/<li( class="is-off")?>[\s\S]*?<span>([\s\S]*?)<\/span><\/li>/g)].map((m) => ({ off: !!m[1], html: m[2] })),
  }));
  const enterprise = {
    name: plainText(pick(/class="plan-wide__title">([^<]*)</, wide, 'Enterprise')),
    price: pick(/class="plan-wide__title">[^<]*<span>([\s\S]*?)<\/span>/, wide, 'цены Enterprise'),
    text: pick(/<p>([\s\S]*?)<\/p>/, wide, 'описания Enterprise'),
  };
  return { plans, enterprise };
}

/**
 * Цены и страницы лендинга против src/billing/catalog.ts. Node 22 сам снимает типы с .mts,
 * а .ts в проекте с "type": "commonjs" так не загрузить — поэтому копия во временный .mts
 * (в файле нет импортов).
 */
async function checkAgainstCatalog(plans) {
  const tmp = path.join(OUT, 'billing-catalog.mts');
  fs.writeFileSync(tmp, fs.readFileSync(path.join(ROOT, 'src/billing/catalog.ts'), 'utf8'));
  const { billingPlans } = await import(`${file(tmp)}?t=${Date.now()}`);
  const digits = (s) => String(s).replace(/\D/g, '');
  for (const bp of billingPlans) {
    const lp = plans.find((p) => p.name === bp.name);
    if (!lp) throw new Error(`Тарифа «${bp.name}» из src/billing/catalog.ts нет на лендинге`);
    if (digits(lp.price) !== String(Math.round(bp.monthlyPriceKopecks / 100))) {
      throw new Error(`Цена «${bp.name}»: на лендинге ${lp.price}, в src/billing/catalog.ts ${bp.monthlyPriceKopecks / 100}`);
    }
    if (!lp.items.some((i) => digits(plainText(i.html).split('страниц')[0]) === String(bp.pagesPerMonth) && /страниц/.test(i.html))) {
      throw new Error(`Страниц в «${bp.name}»: на лендинге не ${bp.pagesPerMonth}`);
    }
  }
  if (plans.length !== billingPlans.length) throw new Error(`Тарифов на лендинге ${plans.length}, в каталоге ${billingPlans.length}`);
}

/** Значки лендинга (Phosphor) — те же symbol, что в спрайте public/index.html. */
function sprite(html) {
  const block = html.split('<!-- ICON-SPRITE:START')[1]?.split('<!-- ICON-SPRITE:END')[0];
  if (!block) throw new Error('Нет спрайта значков в public/index.html');
  return (block.match(/<symbol[\s\S]*?<\/symbol>/g) || []).join('');
}
const ico = (name) => `<svg class="ico"><use href="#i-${name}"/></svg>`;

function fontFaces() {
  const ranges = {
    latin: 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD',
    'latin-ext': 'U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C4, U+2113, U+2C60-2C7F, U+A720-A7FF',
    cyrillic: 'U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116',
  };
  const face = (family, fileBase, weights) => Object.entries(ranges).map(([subset, range]) =>
    `@font-face{font-family:"${family}";font-weight:${weights};src:url("${file(path.join(ROOT, `public/fonts/${fileBase}-${subset}.woff2`))}") format("woff2");unicode-range:${range}}`).join('\n');
  return `${face('Geist', 'geist-v5', '400 700')}\n${face('Geist Mono', 'geist-mono-v6', '400 500')}`;
}

// Знак ScanFlow, как в шапке лендинга; полупрозрачные полосы — сплошными цветами (без /SMask).
const LOGO = '<svg viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="16" fill="#1a6ed8"/><path d="M17 21.5h30" stroke="#fff" stroke-width="5.5" stroke-linecap="round"/><path d="M17 32h23" stroke="#c6dbf5" stroke-width="5.5" stroke-linecap="round"/><path d="M17 42.5h16" stroke="#9cc0ee" stroke-width="5.5" stroke-linecap="round"/></svg>';

// Факты под заголовком — как на первом экране лендинга (hero__facts).
const FACTS = [
  ['≈&nbsp;30&nbsp;с', 'обычно на&nbsp;распознавание'],
  ['4&nbsp;типа', 'документов и&nbsp;XML из&nbsp;ЭДО'],
  ['РФ', 'храним в&nbsp;России, читает ИИ за&nbsp;рубежом'],
  ['0&nbsp;₽', 'все тарифы в&nbsp;открытой бете, карта не&nbsp;нужна'],
];

// Как это работает — четыре шага, как главы видеообзора.
const STEPS = [
  ['camera', 'Фото накладной', 'Снимите телефоном в&nbsp;приложении или перешлите фото боту в&nbsp;Telegram, письмом на&nbsp;почту.'],
  ['sparkle', 'Распознавание', 'ИИ читает номер, дату, поставщика по&nbsp;ИНН и&nbsp;все строки. Обычно около <b>30&nbsp;секунд</b>.'],
  ['seal-check', 'Проверка', 'Количество × цена = сумма в&nbsp;каждой строке, сумма строк = итог. Не&nbsp;сошлось&nbsp;— накладная ждёт вас.'],
  ['arrow-right', 'Приходная в&nbsp;1С', 'Обработка 1С сама забирает одобренные накладные и&nbsp;создаёт приходную с&nbsp;фото оригинала.'],
];

// Стрелка — значком лендинга: в наборах Geist нет «→», браузер взял бы её из другого шрифта.
const ARROW = '<svg class="ico arr"><use href="#i-arrow-right"/></svg>';

// Что ScanFlow берёт на себя — блок «Возможности» лендинга.
const FEATURES = [
  ['check-circle', 'Сверяет каждую строку', 'Количество × цена против суммы и&nbsp;сумма строк против итога. Расхождение больше процента&nbsp;— накладная ждёт проверки.', '12 × 207,00 = 2&nbsp;484,00'],
  ['squares-four', 'Пересчитывает упаковки', '«Кальмар 5&nbsp;кг», шесть коробок: в&nbsp;1С придёт 30&nbsp;кг. Единицы&nbsp;— как в&nbsp;вашей базе, килограммы или штуки.', `6 кор. ${ARROW} 30 кг`],
  ['files', 'Собирает листы', 'Страницы с&nbsp;одним номером и&nbsp;поставщиком склеиваются сами. Пропущенный лист видно по&nbsp;нумерации строк.', 'строки 1–14 · 15–28'],
  ['warning', 'Следит за&nbsp;ценами', 'История цен по&nbsp;каждой позиции. Цена выше обычной&nbsp;— сразу сообщение, по&nbsp;понедельникам&nbsp;— сводка подорожаний.', 'Лук красный +12%'],
  ['sparkle', 'Подбирает позиции 1С', 'ИИ находит пару для строки в&nbsp;вашем справочнике 1С и&nbsp;запоминает подтверждённые.', `Шампиньоны ${ARROW} Грибы шампиньоны`],
  ['file-code', 'Читает XML из&nbsp;ЭДО', 'Электронный УПД или счёт-фактуру разбираем без распознавания: числа&nbsp;— прямо из&nbsp;файла.', 'УПД · .xml'],
];

const PAPER = ['ТОРГ-12', 'УПД', 'Счёт на&nbsp;оплату', 'Счёт-фактура'];

// С чем работает — только настоящие интеграции (правило 36).
const WORKS = [
  ['1С', '1С:УНФ от&nbsp;1.6', 'Одна внешняя обработка: сама забирает накладные и&nbsp;создаёт приходные.'],
  ['bank', 'СберБизнес', 'Черновик платёжки. Подписываете вы, своим токеном.'],
  ['telegram-logo', 'Telegram', 'Уведомления и&nbsp;приём фото через своего бота.'],
  ['envelope-simple', 'Почта', 'Адрес для пересылки писем с&nbsp;накладными.'],
];

const img = (name) => `<img src="${file(path.join(JPG, `${name}.jpg`))}" alt="">`;
const laptop = (name) => `<div class="laptop"><div class="lid">${img(name)}</div><div class="base"></div></div>`;
const phone = (name) => `<div class="phone">${img(name)}</div>`;

async function html(landing) {
  const { plans, enterprise } = landingPlans(landing);
  await checkAgainstCatalog(plans);
  // «от 30 000 ₽ в месяц»: «в месяц» — мелко, как у остальных тарифов.
  const entPrice = enterprise.price.replace(/\s+(в(?:&nbsp;|\s)месяц)$/, (_, unit) => ` <span>${unit}</span>`);
  const qr = await QRCode.toString(QR_URL, { type: 'svg', margin: 0, color: { dark: '#171717ff', light: '#ffffffff' } });
  const top = (tag) => `<div class="top"><span class="logo">${LOGO}<span>ScanFlow</span></span><span class="tag">${tag}</span><span class="url">${SITE}</span></div>`;
  const foot = (n) => `<div class="foot"><span>${SITE} · ${EMAIL}</span><span>${n} / 2</span></div>`;
  const plan = (p) => `<div class="plan${p.featured ? ' hot' : ''}">
      ${p.flag ? `<span class="badge">${p.flag}</span>` : ''}
      <h3>${p.name}</h3>
      <div class="price">${p.price}${NB}<span>${p.unit}</span></div>
      <div class="note">${p.period}</div>
      <ul>${p.items.map((i) => `<li class="${i.off ? 'off' : ''}">${ico(i.off ? 'minus' : 'check')}<span>${i.html}</span></li>`).join('')}</ul>
    </div>`;
  return `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><title>ScanFlow — распознавание накладных для 1С:УНФ</title><style>
${fontFaces()}
@page { size: A4; margin: 0; }
* { box-sizing: border-box; margin: 0; padding: 0; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { font-family: "Geist", sans-serif; color: #404040; font-size: 11.5px; line-height: 1.45; background: #e5e5e5; -webkit-font-smoothing: antialiased; }
b, strong { font-weight: 600; color: #171717; }
.ico { width: 1em; height: 1em; fill: currentColor; flex: none; }
.page { width: 210mm; height: 297mm; padding: 10mm 13mm 7.5mm; position: relative; overflow: hidden; background: #ffffff; page-break-after: always; display: flex; flex-direction: column; }
.page:last-child { page-break-after: auto; }
.page > * { flex-shrink: 0; }
@media screen { .page { margin: 0 auto 16px; } }
h1, h2, h3 { color: #171717; font-weight: 600; letter-spacing: -0.03em; }
h2 { font-size: 18.5px; line-height: 1.15; margin-bottom: 3mm; }
.sec { margin-top: 5.5mm; }
.page + .page .sec { margin-top: 5mm; }
.eyebrow { display: inline-flex; align-items: center; gap: 7px; color: #525252; font-size: 11.5px; font-weight: 500; }
.eyebrow::before { content: ""; width: 7px; height: 7px; border-radius: 2px; background: #1a6ed8; }

.top { display: flex; align-items: center; gap: 6mm; margin-bottom: 4.5mm; }
.logo { display: inline-flex; align-items: center; gap: 8px; font-weight: 600; font-size: 19px; letter-spacing: -0.02em; color: #171717; }
.logo svg { width: 27px; height: 27px; }
.top .tag { flex: 1; color: #737373; font-size: 11.5px; font-weight: 500; }
.top .url { font-weight: 600; color: #1a6ed8; font-size: 13px; }

/* Первый экран — как герой лендинга: слева подзаголовок, заголовок и лид, справа экраны */
.hero { padding: 6.5mm 7mm 5.5mm; border-radius: 16px; border: 1px solid #e8e8e8;
  background-color: #fafafa; background-image: radial-gradient(circle, #dedede 0.9px, #fafafa 1.2px); background-size: 14px 14px; }
.hero-grid { display: grid; grid-template-columns: minmax(0, 1fr) 84mm; gap: 6mm; align-items: center; }
.hero h1 { font-size: 34px; line-height: 1.03; letter-spacing: -0.045em; margin: 3.2mm 0 3mm; }
.hero h1 .dim { color: #5c5c5c; }
.hero .lead { font-size: 12.6px; line-height: 1.5; color: #404040; }
.devices { position: relative; height: 66mm; }
.devices .laptop { position: absolute; left: 5mm; top: 3mm; width: 70mm; }
.devices .phone { position: absolute; right: 0; top: 9mm; width: 25.5mm; border: 3px solid #fafafa; border-radius: 21px; }
.facts { list-style: none; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 5mm; margin-top: 4.6mm; padding-top: 3.6mm; border-top: 1px solid #e8e8e8; }
.facts li { display: flex; flex-direction: column; gap: 1px; padding-left: 3.2mm; border-left: 1.5px solid #d4d4d4; }
.facts li:last-child { border-left-color: #1a6ed8; }
.facts b { font-size: 17px; line-height: 1.15; letter-spacing: -0.03em; }
.facts span { font-size: 10.6px; color: #525252; }

/* Экраны: кабинет — ноутбук, приложение — телефон. Плоские рамки без теней. */
.laptop .lid { background: #1c1c1c; padding: 4px 4px 5px; border-radius: 9px 9px 0 0; }
.laptop .lid img { display: block; width: 100%; border-radius: 3px; }
.laptop .base { position: relative; height: 6px; margin: 0 -5mm; background: #d4d4d4; border-radius: 0 0 11px 11px; }
.laptop .base::before { content: ""; position: absolute; left: 50%; top: 0; width: 14mm; margin-left: -7mm; height: 3px; border-radius: 0 0 4px 4px; background: #bdbdbd; }
.phone { background: #1c1c1c; padding: 3.5px; border-radius: 18px; }
.phone img { display: block; width: 100%; border-radius: 14px; }

/* Как это работает */
.steps { list-style: none; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 5mm; }
.steps li { position: relative; }
.steps li:not(:last-child)::after { content: ""; position: absolute; top: 17px; left: 44px; right: -3mm; border-top: 1.5px dashed #c9dbf3; }
.steps .ic { position: relative; width: 34px; height: 34px; border-radius: 10px; background: #edf3fc; color: #1a6ed8; display: grid; place-items: center; font-size: 18px; }
.steps .n { position: absolute; top: -6px; right: -7px; width: 18px; height: 18px; border-radius: 50%; border: 2px solid #fff; background: #1a6ed8; color: #fff; font: 500 9.5px/14px "Geist Mono"; text-align: center; }
.steps h3 { font-size: 13.5px; line-height: 1.25; margin: 2.4mm 0 0.8mm; }
.steps p { font-size: 11px; line-height: 1.45; }

/* Что ScanFlow берёт на себя */
.features { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 3.5mm; }
.feature { border: 1px solid #e8e8e8; border-radius: 12px; padding: 3.4mm 3.8mm 3.2mm; display: flex; flex-direction: column; }
.feature .hd { display: flex; align-items: center; gap: 7px; }
.feature .hd .ico { font-size: 16px; color: #1a6ed8; }
.feature h3 { font-size: 12.5px; letter-spacing: -0.02em; }
.feature p { margin-top: 1.4mm; font-size: 10.6px; line-height: 1.45; }
.feature .eg { margin-top: auto; padding-top: 2mm; }
.ico.arr { width: 0.95em; height: 0.95em; vertical-align: -0.12em; }
.nw { white-space: nowrap; }
.feature .eg span { display: inline-block; padding: 2px 7px; border-radius: 6px; background: #f4f4f4; color: #171717; font-family: "Geist Mono", monospace; font-size: 9.8px; }

.docs { margin-top: 3.5mm; display: flex; align-items: center; gap: 2.5mm; padding: 2.8mm 4.5mm; border-radius: 12px; background: #f4f4f4; }
.docs > b { font-size: 12px; margin-right: 2mm; }
.doc { display: inline-flex; padding: 3px 9px; border-radius: 8px; background: #ffffff; border: 1px solid #e3e3e3; font-weight: 600; font-size: 11.2px; color: #171717; }
.docs-note { margin-left: auto; font-size: 10.4px; color: #525252; }

.foot { margin-top: auto; padding-top: 2.5mm; display: flex; justify-content: space-between; color: #737373; font-size: 10.5px; border-top: 1px solid #ececec; }

/* Страница 2 */
.review { display: grid; grid-template-columns: 104mm minmax(0, 1fr); gap: 7mm; align-items: center; }
.review .dev { border-radius: 16px; background: #f4f4f4; padding: 5.5mm 8mm 3.5mm; }
.points { list-style: none; }
.points li { position: relative; padding-left: 15px; margin-bottom: 2.4mm; font-size: 11.3px; line-height: 1.42; }
.points li:last-child { margin-bottom: 0; }
.points li::before { content: ""; position: absolute; left: 1px; top: 5.5px; width: 7px; height: 7px; border-radius: 2px; background: #1a6ed8; }

.works { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 3.5mm; }
.work { border: 1px solid #e8e8e8; border-radius: 12px; padding: 3.2mm 3.6mm; }
.work .hd { display: flex; align-items: center; gap: 7px; }
.work .lg { width: 24px; height: 24px; border-radius: 7px; background: #f4f4f4; color: #171717; display: grid; place-items: center; font-size: 14px; font-weight: 700; }
.work .lg.onec { background: #171717; color: #fafafa; font-size: 10px; }
.work h3 { font-size: 12px; letter-spacing: -0.02em; }
.work p { margin-top: 1.3mm; font-size: 10.4px; line-height: 1.42; }

.beta { margin-bottom: 3mm; font-size: 11.4px; }
.plans { display: grid; grid-template-columns: 1.04fr 1.1fr 1.04fr 0.92fr; gap: 3.2mm; }
.plan { position: relative; border-radius: 12px; border: 1px solid #e3e3e3; padding: 3.4mm 3.6mm 3mm; }
.plan.hot { border: 1.5px solid #1a6ed8; }
.plan .badge { position: absolute; top: -8px; right: 10px; padding: 1px 8px; border-radius: 999px; background: #1a6ed8; color: #fff; font-weight: 500; font-size: 9.5px; }
.plan h3 { font-size: 12.5px; }
.plan .price { margin-top: 1mm; font-weight: 600; font-size: 21px; line-height: 1.1; letter-spacing: -0.03em; color: #171717; }
.plan .price span { font-size: 11px; font-weight: 500; letter-spacing: 0; color: #525252; }
.plan .note { margin: 0.8mm 0 1.6mm; color: #737373; font-size: 9.8px; line-height: 1.35; }
.plan ul { list-style: none; }
.plan li { display: grid; grid-template-columns: 13px minmax(0, 1fr); gap: 3px; margin-bottom: 0.45mm; font-size: 10.2px; line-height: 1.36; }
.plan li .ico { margin-top: 2px; font-size: 11px; color: #1a6ed8; }
.plan li.off { color: #8a8a8a; }
.plan li.off .ico { color: #a3a3a3; }
.plan.ent { background: #fafafa; }
.plan.ent .price { line-height: 1.05; }
.plan.ent p { font-size: 10.2px; line-height: 1.4; margin-top: 1.6mm; }
.plans-note { display: flex; align-items: flex-start; gap: 6px; margin-top: 2.6mm; color: #525252; font-size: 10.2px; }
.plans-note .ico { margin-top: 2px; font-size: 11px; color: #737373; }

.cta { margin-top: 4.6mm; border-radius: 16px; padding: 4.2mm 7mm; display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 7mm; align-items: center; color: #d4d4d4; background: #171717; }
.cta h2 { color: #fafafa; font-size: 17px; margin-bottom: 1mm; }
.cta .url { font-weight: 600; font-size: 26px; line-height: 1.15; letter-spacing: -0.03em; color: #ffffff; }
.cta .row { margin-top: 1mm; font-size: 11.4px; }
.cta .row b { color: #ffffff; }
.qr { width: 23.5mm; padding: 6px; border-radius: 10px; background: #fff; text-align: center; color: #171717; font-size: 8.8px; font-weight: 500; white-space: nowrap; }
.qr svg { display: block; width: 100%; height: auto; margin-bottom: 3px; }
.small { margin-top: 3mm; color: #737373; font-size: 9.6px; line-height: 1.45; }
</style></head><body>
<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>${sprite(landing)}</defs></svg>

<section class="page">
  ${top('')}
  <div class="hero">
    <div class="hero-grid">
      <div>
        <span class="eyebrow">Распознавание накладных для 1С:УНФ</span>
        <h1>Накладные в&nbsp;1С<br><span class="dim">без ручного ввода</span></h1>
        <p class="lead">Сфотографируйте ТОРГ-12, УПД или счёт. Примерно через полминуты в&nbsp;1С готова приходная с&nbsp;товарами из&nbsp;вашего справочника, а&nbsp;в&nbsp;СберБизнесе ждёт черновик платёжки.</p>
      </div>
      <div class="devices">${laptop('ready')}${phone('m-home')}</div>
    </div>
    <ul class="facts">${FACTS.map(([v, t]) => `<li><b>${v}</b><span>${t}</span></li>`).join('')}</ul>
  </div>

  <div class="sec">
    <h2>Как это работает</h2>
    <ol class="steps">${STEPS.map(([i, t, d], n) => `<li><span class="ic">${ico(i)}<span class="n">${n + 1}</span></span><h3>${t}</h3><p>${d}</p></li>`).join('')}</ol>
  </div>

  <div class="sec">
    <h2>Что ScanFlow берёт на&nbsp;себя</h2>
    <div class="features">${FEATURES.map(([i, t, d, eg]) => `<div class="feature"><div class="hd">${ico(i)}<h3>${t}</h3></div><p>${d}</p><div class="eg"><span>${eg}</span></div></div>`).join('')}</div>
    <div class="docs"><b>Подходят</b>${PAPER.map((t) => `<span class="doc">${t}</span>`).join('')}<span class="docs-note">фото или скан JPG, PNG, PDF и&nbsp;XML из&nbsp;ЭДО</span></div>
  </div>
  ${foot(1)}
</section>

<section class="page">
  ${top('Сверка со сканом и отправка в 1С')}
  <h2>Карточка накладной и&nbsp;скан&nbsp;— рядом</h2>
  <div class="review">
    <div class="dev">${laptop('review-1')}</div>
    <ul class="points">
      <li>Нажмите на&nbsp;реквизит&nbsp;— <b>скан откроется на&nbsp;нём</b>. «Совпадает»&nbsp;— и&nbsp;к&nbsp;следующему.</li>
      <li>Строки&nbsp;— с&nbsp;<b>позициями из&nbsp;вашего справочника 1С</b>; строка без позиции видна сразу.</li>
      <li>Сумма не&nbsp;сошлась&nbsp;— накладная <b>ждёт проверки</b> и&nbsp;в&nbsp;1С сама не&nbsp;уйдёт.</li>
      <li>Чистые накладные может отправлять <b>автопилот</b>&nbsp;— в&nbsp;пределах заданной суммы.</li>
      <li>Каждая правка&nbsp;— в&nbsp;журнале: кто, когда, <span class="nw">было ${ARROW} стало</span>.</li>
    </ul>
  </div>

  <div class="sec">
    <h2>С чем работает</h2>
    <div class="works">${WORKS.map(([i, t, d]) => `<div class="work"><div class="hd"><span class="lg${i === '1С' ? ' onec' : ''}">${i === '1С' ? '1С' : ico(i)}</span><h3>${t}</h3></div><p>${d}</p></div>`).join('')}</div>
  </div>

  <div class="sec">
    <h2>Тарифы: платите за&nbsp;страницы, а&nbsp;пока бесплатно</h2>
    <p class="beta">Идёт <b>открытая бета</b>: все тарифы доступны без оплаты. Платные включим после релиза и&nbsp;предупредим заранее.</p>
    <div class="plans">${plans.map(plan).join('')}
      <div class="plan ent"><h3>${enterprise.name}</h3><div class="price">${entPrice}</div><p>${enterprise.text}</p></div>
    </div>
    <p class="plans-note">${ico('lock-simple')}<span>Платёжки в&nbsp;банк создаются черновиками: подписываете вы, своим токеном. ScanFlow готовит документ и&nbsp;не&nbsp;списывает деньги.</span></p>
  </div>

  <div class="cta">
    <div>
      <h2>Попробуйте бесплатно</h2>
      <div class="url">${SITE}</div>
      <div class="row">Регистрация по&nbsp;email: логин и&nbsp;пароль придут письмом.</div>
      <div class="row">Вопросы и&nbsp;помощь с&nbsp;подключением 1С: <b>${EMAIL}</b></div>
    </div>
    <div class="qr">${qr}Наведите камеру</div>
  </div>
  <p class="small">Фото накладных храним в&nbsp;России, читает их ИИ за&nbsp;рубежом: изображение передаётся внешней модели по&nbsp;защищённому соединению. Подробно&nbsp;— ${SITE}/privacy. Компания, поставщики и&nbsp;накладные на&nbsp;снимках вымышлены.</p>
  ${foot(2)}
</section>
</body></html>`;
}

/** PNG-снимки (2×) → JPEG нужной ширины (ffmpeg, качество ~88%). */
function toJpeg() {
  mkdirp(JPG);
  for (const [name, width] of Object.entries(LEAFLET_SHOTS)) {
    const src = path.join(SHOTS, `${name}.png`);
    if (!fs.existsSync(src)) throw new Error(`Нет снимка ${path.relative(ROOT, src)}: запустите tools/promo/capture.mjs`);
    sh('ffmpeg', ['-v', 'error', '-y', '-i', src, '-vf', `scale=${width}:-2:flags=lanczos`, '-q:v', '3', path.join(JPG, `${name}.jpg`)]);
  }
}

/** Мягкие маски (/SMask) в PDF: так Chromium сохраняет тени, размытие и полупрозрачность. */
export function softMasks(pdf) {
  return pdf.toString('latin1').match(/\/SMask(?!\s*\/None)/g)?.length ?? 0;
}

function published() {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' });
}

async function main() {
  mkdirp(PUBLIC_PROMO);
  toJpeg();
  const htmlFile = path.join(OUT, 'leaflet.html');
  fs.writeFileSync(htmlFile, await html(fs.readFileSync(LANDING, 'utf8')));
  const browser = await launchChromium();
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 1200 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('requestfailed', (r) => errors.push(`не загрузилось: ${r.url()}`));
    await page.goto(file(htmlFile));
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => [...document.images].every((i) => i.complete && i.naturalWidth > 0));
    if (errors.length) throw new Error(errors.join('\n'));
    const count = await page.locator('.page').count();
    if (count !== 2) throw new Error(`Страниц ${count}, ждали 2`);
    // Ничего не вылезает за страницу: подвал стоит внизу, над ним — запас.
    const fit = await page.evaluate(() => [...document.querySelectorAll('.page')].map((p) => {
      const foot = p.querySelector('.foot');
      return { overflow: p.scrollHeight - p.clientHeight, gap: Math.round(foot.getBoundingClientRect().top - foot.previousElementSibling.getBoundingClientRect().bottom) };
    }));
    if (fit.some((f) => f.overflow > 1 || f.gap < 0)) {
      throw new Error(`Содержимое не помещается на страницу: ${fit.map((f) => `${f.overflow} px`).join(', ')}`);
    }
    const pdf = await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true });
    const masks = softMasks(pdf);
    if (masks > 0) {
      throw new Error(`В PDF ${masks} мягких масок (/SMask) — тени, размытие или полупрозрачность. `
        + 'Просмотрщик на iPhone рисует их серыми плашками поверх текста: уберите их из вёрстки листовки.');
    }
    fs.writeFileSync(path.join(PUBLIC_PROMO, PDF_NAME), pdf);
    for (let i = 0; i < count; i++) {
      await page.locator('.page').nth(i).screenshot({ path: path.join(OUT, `leaflet-${i + 1}.png`), type: 'png' });
    }
    const webp = path.join(PUBLIC_PROMO, PREVIEW_NAME);
    sh('ffmpeg', ['-v', 'error', '-y', '-i', path.join(OUT, 'leaflet-1.png'), '-vf', `scale=${PREVIEW_W}:-2:flags=lanczos`, '-quality', '86', webp]);
    const previewH = Number(sh('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=height', '-of', 'csv=p=0', webp]).trim());
    const entry = (name) => {
      const p = path.join(PUBLIC_PROMO, name);
      return { path: name, sha: sha(p), bytes: fs.statSync(p).size };
    };
    let manifest = {};
    try { manifest = readJson(MANIFEST); } catch { /* первый запуск */ }
    manifest.leaflet = {
      files: { pdf: entry(PDF_NAME), preview: entry(PREVIEW_NAME) },
      pages: count,
      previewWidth: PREVIEW_W,
      previewHeight: previewH,
      published: published(),
    };
    writeJson(MANIFEST, manifest);
    console.log(`public/promo/${PDF_NAME}: ${Math.round(pdf.length / 1024)} КБ, ${count} стр., мягких масок нет; запас над подвалом: ${fit.map((f) => `${f.gap} px`).join(', ')}`);
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
