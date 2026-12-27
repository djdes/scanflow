import { LEGAL_PAGES } from '../legal/documents';
import { DEFAULT_LOCALE, isLocale, LANGUAGES, LOCALES, localePrefix, resolveLocale, type Locale } from './locales';

export const SITE_LOCALE_COOKIE = 'scanflow.site-locale';
/** Ставится только явным выбором языка на публичном сайте; применяется при входе/регистрации. */
export const PENDING_LOCALE_COOKIE = 'scanflow.pending-locale';

const LEGAL_SET = new Set<string>(LEGAL_PAGES);

export function parseCookie(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  const prefix = `${name}=`;
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      try {
        return decodeURIComponent(trimmed.slice(prefix.length));
      } catch {
        return trimmed.slice(prefix.length);
      }
    }
  }
  return undefined;
}

export function isTranslatedPublicPath(path: string): boolean {
  if (path === '/' || path === '/index.md') return true;
  if (path === '/blog' || path === '/blog.md' || path === '/blog/rss.xml') return true;
  if (path === '/llms.txt' || path === '/llms-full.txt') return true;
  if (/^\/blog\/[a-z0-9]+(-[a-z0-9]+)*(\.md)?$/.test(path)) return true;
  if (/^\/solutions\/[a-z0-9]+(-[a-z0-9]+)*$/.test(path)) return true;
  const bare = path.endsWith('.md') ? path.slice(0, -3) : path;
  if (bare.startsWith('/') && LEGAL_SET.has(bare.slice(1))) return true;
  return false;
}

export function publicLocaleRoute(pathname: string): { locale: Locale; pathname: string } | null {
  const prefix = localePrefix(pathname);
  const path = prefix ? (pathname.slice(prefix.length + 1) || '/') : pathname;
  return isTranslatedPublicPath(path) ? { locale: prefix ?? DEFAULT_LOCALE, pathname: path } : null;
}

export function indexedLocalesForPath(pathname: string): Locale[] {
  const route = publicLocaleRoute(pathname);
  if (!route) return [];
  return LOCALES.filter(locale => LANGUAGES[locale].indexed);
}

/** Локализует только известные публичные пути; API, /app.html, /m/ и внешние ссылки не трогает. */
export function localizedHref(href: string, locale: Locale): string {
  if (!href.startsWith('/') || href.startsWith('//') || href.includes('\\')) return href;
  const split = href.search(/[?#]/);
  const path = split === -1 ? href : href.slice(0, split);
  const suffix = split === -1 ? '' : href.slice(split);
  const route = publicLocaleRoute(path);
  if (!route) return href;
  const target = locale !== 'ru' ? `/${locale}${route.pathname === '/' ? '' : route.pathname}` : route.pathname;
  return target + suffix;
}

export function siteLanguageAlternates(pathname: string, siteUrl: string = 'https://scanflow.ru'): Record<string, string> {
  const base = siteUrl.replace(/\/+$/, '');
  const entries = indexedLocalesForPath(pathname).map(locale => [
    locale,
    `${base}${localizedHref(pathname, locale)}`,
  ]);
  return {
    ...Object.fromEntries(entries),
    'x-default': `${base}${localizedHref(pathname, 'ru')}`,
  };
}

export function parseSiteLocale(value: unknown): Locale {
  return isLocale(value) ? value : DEFAULT_LOCALE;
}

export function resolveRequestLocale(
  req: { path?: string; headers?: { cookie?: string } },
  prefs: { authenticated?: boolean; userLocale?: unknown; fallbackLocale?: unknown } = {},
): Locale {
  const route = req.path ? publicLocaleRoute(req.path) : null;
  const cookieLocale = parseCookie(req.headers?.cookie, SITE_LOCALE_COOKIE);
  return resolveLocale({ ...prefs, publicLocale: route?.locale, cookieLocale });
}
