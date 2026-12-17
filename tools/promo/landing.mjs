// Блок «Обзор» на главной: видеообзор с главами и листовка в PDF. Разметка между
// <!-- PROMO-OVERVIEW:START --> и <!-- PROMO-OVERVIEW:END --> и JSON-LD видео между
// <!-- PROMO-LD:START --> и <!-- PROMO-LD:END --> в public/index.html собираются отсюда из
// public/promo/overview.json (его пишут video.mjs и leaflet.mjs) — руками не править:
//
//   node tools/promo/landing.mjs
//
// Ссылки на файлы — с ?v=<хеш>: сервер отдаёт /promo/* с кешем, новый ролик доходит сразу.
// Тест tests/seo/promoOverview.test.ts сверяет страницу с этой сборкой, файлы — с манифестом.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, clock, isoDuration, mb, readJson } from './lib.mjs';

export const INDEX = path.join(ROOT, 'public/index.html');
export const MANIFEST = path.join(ROOT, 'public/promo/overview.json');
export const MARKS = {
  overview: ['<!-- PROMO-OVERVIEW:START -->', '<!-- PROMO-OVERVIEW:END -->'],
  ld: ['<!-- PROMO-LD:START -->', '<!-- PROMO-LD:END -->'],
};
const ORIGIN = 'https://scanflow.ru';

/** Адрес файла из манифеста: /promo/<имя>?v=<хеш содержимого>. */
export const fileUrl = (f) => `/promo/${f.path}?v=${f.sha}`;

/** 122.9 → «две минуты» — для заголовка блока. */
export function minutesWords(sec) {
  const m = Math.max(1, Math.round(sec / 60));
  const words = { 1: 'одну минуту', 2: 'две минуты', 3: 'три минуты', 4: 'четыре минуты', 5: 'пять минут' };
  return words[m] || `${m} минут`;
}

/** 122.9 → «2 мин 3 с» — для подписи кнопки скринридером. */
export function spokenDuration(sec) {
  const s = Math.round(sec);
  return `${Math.floor(s / 60)} мин ${s % 60} с`;
}

const PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13a.5.5 0 0 0 .76.43l10.4-6.5a.5.5 0 0 0 0-.86L8.76 5.07A.5.5 0 0 0 8 5.5Z" fill="currentColor"/></svg>';

/** Разметка блока (без строк-маркеров). */
export function renderOverview(m) {
  const v = m.video;
  const l = m.leaflet;
  const f = v.files;
  const chapters = v.chapters.map((c) => `
              <li><button type="button" data-at="${c.start}"><span class="overview__t">${clock(c.start)}</span><b>${c.title}</b></button></li>`).join('');
  return `
    <!-- ========== ВИДЕООБЗОР ==========
         Ролик и листовку собирают tools/promo/*.mjs (docs/promo.md) на вымышленных данных.
         Файл видео не грузится до нажатия: 1080p или 720p выбирает landing.js (initOverview). -->
    <section class="overview" id="overview" aria-labelledby="overview-title">
      <div class="container">
        <header class="section-head" data-animate>
          <p class="eyebrow">Видеообзор</p>
          <h2 class="section-title" id="overview-title">ScanFlow за&nbsp;${minutesWords(v.duration).replace(' ', '&nbsp;')}</h2>
          <p class="section-sub">От&nbsp;фото накладной до&nbsp;приходной в&nbsp;1С и&nbsp;черновика платёжки, со&nbsp;звуком и&nbsp;субтитрами. Компания и&nbsp;накладная в&nbsp;ролике вымышлены.</p>
        </header>

        <div class="overview__body" data-overview data-duration="${v.duration}" data-animate>
          <figure class="overview__player">
            <video class="overview__video" preload="none" playsinline width="${v.width}" height="${v.height}"
                   data-src="${fileUrl(f.mp4)}" data-src-small="${fileUrl(f.mp4Small)}"
                   aria-label="Видеообзор ScanFlow: фото накладной, распознавание, проверка сумм, товары из 1С, сверка со сканом, приходная в 1С, оплата и уведомления">
              <track kind="captions" srclang="ru" label="Русский" src="${fileUrl(f.captions)}">
            </video>
            <button type="button" class="overview__poster" data-overview-play aria-label="Смотреть видеообзор ScanFlow со звуком, ${spokenDuration(v.duration)}">
              <picture>
                <source type="image/webp" srcset="${fileUrl(f.posterWebp)}">
                <img src="${fileUrl(f.poster)}" alt="" width="${v.smallWidth}" height="${v.smallHeight}" loading="lazy" decoding="async">
              </picture>
              <span class="overview__cta" aria-hidden="true">
                <span class="overview__play">${PLAY}</span>
                <span class="overview__label" data-overview-label>Смотреть со&nbsp;звуком</span>
                <span class="overview__time">${clock(v.duration)}</span>
              </span>
            </button>
            <div class="overview__end" data-overview-end hidden>
              <p class="overview__end-title">Попробуйте на&nbsp;своих накладных</p>
              <p class="overview__end-sub">Открытая бета: все тарифы бесплатно, карта не&nbsp;нужна.</p>
              <div class="overview__end-actions">
                <a href="#auth" class="btn btn--primary" data-action="register">Создать аккаунт</a>
                <button type="button" class="btn btn--secondary" data-overview-replay>
                  <svg class="ico" aria-hidden="true"><use href="#i-arrow-clockwise"/></svg>
                  Смотреть снова
                </button>
              </div>
            </div>
          </figure>

          <div class="overview__side">
            <ol class="overview__chapters" aria-label="Главы видеообзора">${chapters}
            </ol>
            <a class="overview__leaflet" href="${fileUrl(l.files.pdf)}" download="scanflow-leaflet.pdf" data-leaflet>
              <img src="${fileUrl(l.files.preview)}" alt="" width="${l.previewWidth}" height="${l.previewHeight}" loading="lazy" decoding="async">
              <span class="overview__leaflet-text">
                <b>Листовка в&nbsp;PDF</b>
                <span>${l.pages}&nbsp;страницы A4 · ${mb(l.files.pdf.bytes)}</span>
                <span class="overview__leaflet-go">Скачать
                  <svg class="ico" aria-hidden="true"><use href="#i-arrow-right"/></svg>
                </span>
              </span>
            </a>
          </div>
        </div>
      </div>
    </section>
`;
}

/** VideoObject с главами (Clip): по ним поиск показывает «ключевые моменты». */
export function videoJsonLd(m) {
  const v = m.video;
  const abs = (f) => `${ORIGIN}${fileUrl(f)}`;
  const total = Math.round(v.duration);
  return {
    '@context': 'https://schema.org',
    '@type': 'VideoObject',
    name: `Видеообзор ScanFlow: накладные в 1С без ручного ввода`,
    description: 'Как ScanFlow превращает фото бумажной накладной в приходную в 1С:УНФ: распознавание, проверка сумм, '
      + 'подбор позиций из справочника 1С, сверка со сканом, черновик платёжки в СберБизнесе и уведомления в Telegram.',
    thumbnailUrl: [abs(v.files.poster), abs(v.files.posterWebp)],
    uploadDate: `${v.published}T12:00:00+03:00`,
    duration: isoDuration(v.duration),
    contentUrl: abs(v.files.mp4),
    inLanguage: 'ru',
    publisher: { '@type': 'Organization', name: 'ScanFlow', logo: { '@type': 'ImageObject', url: `${ORIGIN}/icon-512.png` } },
    hasPart: v.chapters.map((c, i) => ({
      '@type': 'Clip',
      name: c.title,
      startOffset: Math.floor(c.start),
      endOffset: i + 1 < v.chapters.length ? Math.floor(v.chapters[i + 1].start) : total,
      url: `${ORIGIN}/?t=${Math.floor(c.start)}#overview`,
    })),
  };
}

export function renderVideoLd(m) {
  const json = JSON.stringify(videoJsonLd(m), null, 2).replace(/</g, '\\u003c').split('\n').join('\n  ');
  return `\n  <script type="application/ld+json">\n  ${json}\n  </script>\n  `;
}

/** Текст между маркерами; маркера нет или он не один — ошибка. */
export function between(html, [start, end]) {
  const a = html.indexOf(start);
  const b = html.indexOf(end);
  if (a < 0 || b < a || html.indexOf(start, a + 1) >= 0) throw new Error(`В public/index.html нет пары ${start} … ${end}`);
  return html.slice(a + start.length, b);
}

export function applyLanding(html, m) {
  let out = html;
  for (const [key, render] of [['overview', renderOverview], ['ld', renderVideoLd]]) {
    const [start, end] = MARKS[key];
    const old = between(out, MARKS[key]);
    out = out.replace(`${start}${old}${end}`, () => `${start}${render(m)}${end}`);
  }
  return out;
}

function main() {
  const m = readJson(MANIFEST);
  if (!m.video || !m.leaflet) throw new Error('В overview.json нет video или leaflet: запустите video.mjs и leaflet.mjs');
  const html = fs.readFileSync(INDEX, 'utf8');
  const next = applyLanding(html, m);
  if (next === html) {
    console.log('public/index.html: без изменений');
    return;
  }
  fs.writeFileSync(INDEX, next);
  console.log('public/index.html: блок «Обзор» и JSON-LD видео обновлены');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
