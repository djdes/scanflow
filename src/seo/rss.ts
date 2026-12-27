import { Article } from './articles';
import { DEFAULT_LOCALE, type Locale } from '../i18n/locales';
import { localizedHref } from '../i18n/siteLocale';
import { textKey } from '../i18n/htmlLocalizer';

/** Экранирование для текста внутри XML. */
function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Дата RFC 822 — её ждут RSS-читалки. Статьи хранят YYYY-MM-DD, берём полночь UTC. */
function rfc822(date: string): string {
  return new Date(`${date}T00:00:00Z`).toUTCString();
}

export const RSS_PATH = '/blog/rss.xml';

/**
 * RSS 2.0 блога: по записи на статью, описание — из articles.json (не весь текст),
 * чтобы читалки и агрегаторы (Дзен, Feedly, Telegram-боты RSS) вели на сайт.
 */
export function buildRssXml(
  siteUrl: string,
  articles: Article[],
  locale: Locale = DEFAULT_LOCALE,
  translations?: Readonly<Record<string, string>>,
): string {
  const base = siteUrl.replace(/\/+$/, '');
  const sorted = [...articles].sort((a, b) =>
    (b.updated ?? b.date).localeCompare(a.updated ?? a.date)
  );
  const lastBuild = sorted[0]
    ? rfc822(sorted[0].updated ?? sorted[0].date)
    : new Date().toUTCString();

  const tr = (scope: string, ru: string): string => {
    if (locale === DEFAULT_LOCALE || !translations) return ru;
    const clean = ru.replace(/\s+/g, ' ').trim();
    return translations[textKey(scope, clean)] || translations[textKey('blogIndex', clean)] || ru;
  };

  const rssSelfPath = localizedHref(RSS_PATH, locale);
  const blogUrl = `${base}${localizedHref('/blog', locale)}`;
  const channelTitle = tr('blogIndex', 'Блог ScanFlow');
  const channelDesc = tr('blogIndex', 'Статьи о распознавании накладных, загрузке в 1С:УНФ и автоматизации закупок.');

  const items = sorted.map((a) => {
    const scope = `blog.${a.slug}`;
    const url = `${base}${localizedHref(`/blog/${a.slug}`, locale)}`;
    const cats = a.tags.map((t) => `      <category>${esc(tr('blogIndex', t))}</category>`);
    return [
      '    <item>',
      `      <title>${esc(tr(scope, a.title))}</title>`,
      `      <link>${esc(url)}</link>`,
      `      <guid isPermaLink="true">${esc(url)}</guid>`,
      `      <description>${esc(tr(scope, a.description))}</description>`,
      `      <pubDate>${rfc822(a.date)}</pubDate>`,
      ...cats,
      '    </item>',
    ].join('\n');
  });

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
    '  <channel>',
    `    <title>${esc(channelTitle)}</title>`,
    `    <link>${esc(blogUrl)}</link>`,
    `    <description>${esc(channelDesc)}</description>`,
    `    <language>${esc(locale)}</language>`,
    `    <lastBuildDate>${lastBuild}</lastBuildDate>`,
    `    <atom:link href="${esc(base + rssSelfPath)}" rel="self" type="application/rss+xml" />`,
    ...items,
    '  </channel>',
    '</rss>',
  ].join('\n');
}

/** Ссылка на ленту в <head>: по ней браузеры и читалки находят RSS сами. */
export function injectRssAlternateLink(html: string, siteUrl: string): string {
  if (html.includes('type="application/rss+xml"')) return html;
  const base = siteUrl.replace(/\/+$/, '');
  const tag = `<link rel="alternate" type="application/rss+xml" title="Блог ScanFlow" href="${base}${RSS_PATH}">`;
  return html.replace('</head>', `  ${tag}\n</head>`);
}
