import { escapeHtmlAttr, escapeHtmlText } from '../i18n/htmlLocalizer';

/**
 * Региональные SEO-страницы СНГ (`/solutions/<slug>` и `/:locale/solutions/<slug>`).
 * Базовый текст написан на русском и автоматически попадает в каталог переводов
 * (`regional.<slug>.*`), после чего локализуется через единый `htmlLocalizer`
 * для всех 18 языков, включая `kk`, `uz`, `ky`, `tg`, `hy`, `en`.
 */

export interface RegionalFaq {
  q: string;
  a: string;
}

export interface RegionalPageDef {
  slug: string;
  countryCode: string;
  countryName: string;
  currencyCode: string;
  primaryLocale: string;
  title: string;
  metaDescription: string;
  eyebrow: string;
  h1: string;
  lead: string;
  highlights: Array<{ title: string; text: string }>;
  steps: string[];
  faq: RegionalFaq[];
}

export const REGIONAL_PAGES: readonly RegionalPageDef[] = [
  {
    slug: 'kazakhstan-1c-esf',
    countryCode: 'KZ',
    countryName: 'Казахстан',
    currencyCode: 'KZT',
    primaryLocale: 'kk',
    title: 'ScanFlow для Казахстана — распознавание накладных и ЭСФ в 1С',
    metaDescription: 'Автоматический ввод накладных на отпуск запасов, счетов-фактур (ЭСФ) и чеков в 1С для компаний Казахстана: распознавание БИН/ИИН, тенге (KZT) и сверка сумм за 30 секунд.',
    eyebrow: 'Казахстан · 1С + ЭСФ + KZT',
    h1: 'Распознавание накладных и загрузка в 1С для бизнеса в Казахстане',
    lead: 'Сфотографируйте бумажную накладную или загрузите PDF/ЭСФ — ScanFlow распознает БИН поставщика, строки товаров и суммы в тенге (KZT), сопоставит номенклатуру и передаст приходную накладную в вашу 1С.',
    highlights: [
      {
        title: 'БИН/ИИН и реквизиты РК',
        text: 'Определяет поставщика по 12-значному БИН/ИИН, проверяет арифметику каждой строки и предупреждает о расхождениях до загрузки в 1С.',
      },
      {
        title: 'Бумага, PDF и ЭСФ в одном окне',
        text: 'Работает с бумажными накладными З-2, печатными формами ЭСФ и многостраничными документами с телефона или Telegram.',
      },
      {
        title: 'Тенге (KZT) и быстрое обучение 1С',
        text: 'Сохраняет подтверждённые связки «товар в накладной → позиция в 1С» и пересчитывает упаковки в нужные единицы учёта.',
      },
    ],
    steps: [
      'Кладовщик снимает накладную в мобильном приложении /m/ или отправляет фото в Telegram.',
      'ИИ за ~30 секунд извлекает шапку, БИН поставщика, количество, цены и итог в тенге.',
      'Бухгалтер проверяет спорные строки с привязкой к фото и отправляет приходную в 1С в один клик.',
    ],
    faq: [
      {
        q: 'Поддерживает ли ScanFlow накладные в тенге (KZT) и БИН поставщиков?',
        a: 'Да, ScanFlow распознаёт 12-значный БИН/ИИН, суммы в тенге и сопоставляет контрагентов с базой 1С.',
      },
      {
        q: 'Можно ли работать на казахском и русском языках одновременно?',
        a: 'Да: кладовщик может выбрать казахский интерфейс на телефоне, а бухгалтер — русский в веб-кабинете. Уведомления приходят на языке каждого сотрудника.',
      },
      {
        q: 'Сколько стоит запуск в период открытой беты?',
        a: 'Во время открытой беты все возможности ScanFlow доступны бесплатно и без привязки банковской карты.',
      },
    ],
  },
  {
    slug: 'uzbekistan-1c-didox',
    countryCode: 'UZ',
    countryName: 'Узбекистан',
    currencyCode: 'UZS',
    primaryLocale: 'uz',
    title: 'ScanFlow для Узбекистана — ввод накладных и ЭСФ Didox в 1С',
    metaDescription: 'Распознавание бумажных накладных, счетов-фактур Didox/Soliq и загрузка приходных документов в 1С для компаний Узбекистана: ИНН, сум (UZS) и интерфейс на узбекском языке.',
    eyebrow: 'Узбекистан · 1С + Didox + UZS',
    h1: 'Автоматический ввод накладных и счетов-фактур в 1С для Узбекистана',
    lead: 'Перестаньте перебивать накладные и распечатки Didox вручную. ScanFlow читает фото и PDF за ~30 секунд, проверяет арифметику в сумах (UZS) и передаёт готовую приходную накладную в 1С.',
    highlights: [
      {
        title: 'Узбекский и русский интерфейс',
        text: 'Полная поддержка O‘zbekcha (латиница) и русского языка: сотрудники склада и бухгалтерии работают на привычном языке.',
      },
      {
        title: 'Контроль цен и пересчёт упаковок',
        text: 'Уведомляет в Telegram, если поставщик поднял цену выше обычной, и автоматически переводит коробки и упаковки в штуки или килограммы.',
      },
      {
        title: 'Работа с фото с телефона и PDF из Didox',
        text: 'Принимает многостраничные накладные с камеры телефона, из Telegram-бота и по электронной почте.',
      },
    ],
    steps: [
      'Загрузите фото бумажной накладной или PDF-документ из Didox.',
      'ScanFlow проверит суммы строк и итоговую сумму в сумах (UZS), подберёт номенклатуру из 1С.',
      'Одобрите документ — обработка 1С автоматически создаст приходную накладную с прикреплённым сканом.',
    ],
    faq: [
      {
        q: 'Работает ли интерфейс на узбекском языке?',
        a: 'Да, переключить язык на узбекский (O‘zbekcha) можно на сайте, в кабинете и в мобильном приложении /m/.',
      },
      {
        q: 'Как ScanFlow помогает при больших суммах в сумах (UZS)?',
        a: 'Арифметический контроль проверяет каждое произведение «количество × цена = сумма» и сумму всех строк, исключая лишний или пропущенный ноль.',
      },
    ],
  },
  {
    slug: 'kyrgyzstan-1c-esf',
    countryCode: 'KG',
    countryName: 'Кыргызстан',
    currencyCode: 'KGS',
    primaryLocale: 'ky',
    title: 'ScanFlow для Кыргызстана — распознавание накладных и ЭСФ в 1С',
    metaDescription: 'Быстрый ввод накладных, счетов-фактур и ЭТТН в 1С для бизнеса в Кыргызстане: распознавание ИНН, сомов (KGS), контроль цен поставщиков и кыргызский интерфейс.',
    eyebrow: 'Кыргызстан · 1С + ЭСФ + KGS',
    h1: 'Накладные и счета-фактуры в 1С без ручного ввода в Кыргызстане',
    lead: 'Снимите накладную на телефон — ScanFlow распознает реквизиты поставщика, все позиции в сомах (KGS), сверит суммы и подготовит приходную накладную для загрузки в вашу 1С.',
    highlights: [
      {
        title: 'Сверка цен и защита от ошибок',
        text: 'Автоматически выявляет ошибки в итоговой сумме и предупреждает о росте закупочных цен по каждому поставщику.',
      },
      {
        title: 'Мобильный приём товара на складе',
        text: 'Приложение /m/ работает на любом смартфоне, умеет копить фото офлайн и отправлять их, как только появится интернет.',
      },
      {
        title: 'Кыргызский и русский интерфейс',
        text: 'Каждый сотрудник выбирает удобный язык в профиле — интерфейс, пуш-уведомления и сообщения Telegram подстраиваются индивидуально.',
      },
    ],
    steps: [
      'Сфотографируйте накладную при приёмке товара или перешлите PDF в Telegram.',
      'Проверьте распознанные строки и сопоставление товаров со справочником 1С.',
      'Отправьте документ в 1С одной кнопкой и контролируйте динамику закупочных цен.',
    ],
    faq: [
      {
        q: 'Подходит ли ScanFlow для розницы, кафе и дистрибуции в Кыргызстане?',
        a: 'Да, сервис особенно экономит время там, где десятки накладных в неделю от разных поставщиков с повторяющейся номенклатурой.',
      },
      {
        q: 'Нужно ли устанавливать сложное ПО на сервер?',
        a: 'Нет, достаточно браузера и стандартного обмена с вашей базой 1С.',
      },
    ],
  },
];

export function findRegionalPage(slug: string): RegionalPageDef | undefined {
  return REGIONAL_PAGES.find((p) => p.slug === slug);
}

/** Собирает полноценную HTML-страницу регионального решения (под дальнейшую локализацию `htmlLocalizer`). */
export function buildRegionalPageHtml(page: RegionalPageDef, siteUrl: string = 'https://scanflow.ru'): string {
  const base = siteUrl.replace(/\/+$/, '');
  const canonical = `${base}/solutions/${page.slug}`;

  const jsonLdSoftware = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: page.title,
    description: page.metaDescription,
    applicationCategory: 'BusinessApplication',
    operatingSystem: 'Web, iOS, Android',
    url: canonical,
    inLanguage: 'ru',
    areaServed: page.countryCode,
  };
  const jsonLdFaq = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    inLanguage: 'ru',
    mainEntity: page.faq.map((f) => ({
      '@type': 'Question',
      name: f.q,
      acceptedAnswer: { '@type': 'Answer', text: f.a },
    })),
  };
  const jsonLdBreadcrumb = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'ScanFlow', item: `${base}/` },
      { '@type': 'ListItem', position: 2, name: page.countryName, item: canonical },
    ],
  };

  const highlightsHtml = page.highlights
    .map(
      (h) => `        <article class="regional-card">
          <h2>${escapeHtmlText(h.title)}</h2>
          <p>${escapeHtmlText(h.text)}</p>
        </article>`,
    )
    .join('\n');

  const stepsHtml = page.steps
    .map((s) => `        <li>${escapeHtmlText(s)}</li>`)
    .join('\n');

  const faqHtml = page.faq
    .map(
      (f) => `        <details class="regional-faq-item">
          <summary>${escapeHtmlText(f.q)}</summary>
          <p>${escapeHtmlText(f.a)}</p>
        </details>`,
    )
    .join('\n');

  const otherLinks = REGIONAL_PAGES
    .filter((p) => p.slug !== page.slug)
    .map((p) => `<a href="/solutions/${p.slug}">${escapeHtmlText(p.countryName)}</a>`)
    .join(' · ');

  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtmlText(page.title)}</title>
  <meta name="description" content="${escapeHtmlAttr(page.metaDescription)}">
  <link rel="canonical" href="${escapeHtmlAttr(canonical)}">
  <meta property="og:type" content="website">
  <meta property="og:title" content="${escapeHtmlAttr(page.title)}">
  <meta property="og:description" content="${escapeHtmlAttr(page.metaDescription)}">
  <meta property="og:url" content="${escapeHtmlAttr(canonical)}">
  <meta property="og:image" content="${escapeHtmlAttr(`${base}/og/default.png`)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHtmlAttr(page.title)}">
  <meta name="twitter:description" content="${escapeHtmlAttr(page.metaDescription)}">
  <meta name="twitter:image" content="${escapeHtmlAttr(`${base}/og/default.png`)}">
  <link rel="stylesheet" href="/css/landing.css">
  <style>
    .regional-wrap { max-width: 960px; margin: 0 auto; padding: 32px 20px 72px; }
    .regional-eyebrow { display: inline-block; font-size: 13px; font-weight: 600; color: #059669; background: #ecfdf5; padding: 4px 12px; border-radius: 999px; margin-bottom: 16px; }
    .regional-hero h1 { font-size: clamp(28px, 4vw, 42px); line-height: 1.15; margin: 0 0 16px; }
    .regional-lead { font-size: 18px; line-height: 1.6; color: #475569; margin: 0 0 28px; }
    .regional-cta { display: inline-flex; align-items: center; gap: 10px; background: #0f172a; color: #fff; text-decoration: none; padding: 14px 24px; border-radius: 10px; font-weight: 600; }
    .regional-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 18px; margin: 40px 0; }
    .regional-card { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 14px; padding: 22px; }
    .regional-card h2 { font-size: 18px; margin: 0 0 8px; }
    .regional-card p { margin: 0; color: #475569; line-height: 1.55; }
    .regional-steps { background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 24px 28px; margin: 32px 0; }
    .regional-steps h2 { margin: 0 0 14px; font-size: 22px; }
    .regional-steps ol { margin: 0; padding-left: 20px; display: grid; gap: 10px; color: #334155; line-height: 1.55; }
    .regional-faq { margin-top: 36px; display: grid; gap: 10px; }
    .regional-faq h2 { font-size: 22px; margin: 0 0 8px; }
    .regional-faq-item { border: 1px solid #e2e8f0; border-radius: 12px; padding: 14px 18px; background: #fff; }
    .regional-faq-item summary { font-weight: 600; cursor: pointer; }
    .regional-faq-item p { margin: 10px 0 0; color: #475569; line-height: 1.55; }
    .regional-foot-links { margin-top: 44px; padding-top: 20px; border-top: 1px solid #e2e8f0; color: #64748b; font-size: 14px; }
    .regional-foot-links a { color: #0f172a; }
  </style>
  <script type="application/ld+json">${JSON.stringify(jsonLdSoftware)}</script>
  <script type="application/ld+json">${JSON.stringify(jsonLdFaq)}</script>
  <script type="application/ld+json">${JSON.stringify(jsonLdBreadcrumb)}</script>
</head>
<body>
  <header class="site-header">
    <div class="site-header__inner">
      <a class="brand" href="/">ScanFlow</a>
      <nav class="site-nav">
        <a href="/">Главная</a>
        <a href="/blog">Блог</a>
        <a href="/#pricing">Тарифы</a>
        <a href="/#try">Попробовать</a>
      </nav>
    </div>
  </header>
  <main id="main-content" class="regional-wrap">
    <section class="regional-hero">
      <span class="regional-eyebrow">${escapeHtmlText(page.eyebrow)}</span>
      <h1>${escapeHtmlText(page.h1)}</h1>
      <p class="regional-lead">${escapeHtmlText(page.lead)}</p>
      <a class="regional-cta" href="/?login=1&amp;mode=register">Попробовать бесплатно</a>
    </section>
    <section class="regional-grid">
${highlightsHtml}
    </section>
    <section class="regional-steps">
      <h2>Как это работает</h2>
      <ol>
${stepsHtml}
      </ol>
    </section>
    <section class="regional-faq">
      <h2>Частые вопросы</h2>
${faqHtml}
    </section>
    <footer class="regional-foot-links">
      <span>Другие регионы: ${otherLinks}</span> · <a href="/blog">Все статьи блога</a>
    </footer>
  </main>
</body>
</html>`;
}
