import { Article } from './articles';
import { REGIONAL_PAGES } from './regionalPages';
import { LANGUAGES, LOCALES, type Locale } from '../i18n/locales';
import { localizedHref, siteLanguageAlternates } from '../i18n/siteLocale';

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Date the article last changed: `updated` when set, otherwise `date`. */
function articleLastmod(a: Article): string {
  return a.updated ?? a.date;
}

function pushLocalizedEntry(
  lines: string[],
  base: string,
  basePath: string,
  locale: Locale,
  changefreq: string,
  priority: string,
  lastmod?: string,
): void {
  const locUrl = `${base}${localizedHref(basePath, locale)}`;
  lines.push('  <url>');
  lines.push(`    <loc>${xmlEscape(locUrl)}</loc>`);
  if (lastmod) lines.push(`    <lastmod>${lastmod}</lastmod>`);
  lines.push(`    <changefreq>${changefreq}</changefreq>`);
  lines.push(`    <priority>${priority}</priority>`);
  const alternates = siteLanguageAlternates(basePath, base);
  for (const [hreflang, href] of Object.entries(alternates)) {
    lines.push(`    <xhtml:link rel="alternate" hreflang="${xmlEscape(hreflang)}" href="${xmlEscape(href)}"/>`);
  }
  lines.push('  </url>');
}

/**
 * Build a sitemap.xml document for the site. Static entries are the landing
 * and the blog index; dynamic entries are one per article, across all indexed locales.
 */
export function buildSitemapXml(siteUrl: string, articles: Article[]): string {
  const base = siteUrl.replace(/\/+$/, '');
  const newest = articles
    .map(articleLastmod)
    .filter((d) => ISO_DAY.test(d))
    .sort()
    .pop();
  const indexedLocales = LOCALES.filter((l) => LANGUAGES[l].indexed);
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
  ];
  for (const locale of indexedLocales) {
    pushLocalizedEntry(lines, base, '/', locale, 'monthly', '1.0');
  }
  for (const locale of indexedLocales) {
    pushLocalizedEntry(lines, base, '/blog', locale, 'weekly', '0.8', newest);
  }
  for (const a of articles) {
    const lastmod = articleLastmod(a);
    for (const locale of indexedLocales) {
      pushLocalizedEntry(lines, base, `/blog/${a.slug}`, locale, 'monthly', '0.7', lastmod);
    }
  }
  for (const page of REGIONAL_PAGES) {
    for (const locale of indexedLocales) {
      pushLocalizedEntry(lines, base, `/solutions/${page.slug}`, locale, 'monthly', '0.8');
    }
  }
  lines.push('</urlset>');
  return lines.join('\n');
}
