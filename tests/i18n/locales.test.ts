import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCALE,
  FALLBACK_LOCALE,
  isDbLocale,
  isLocale,
  isTargetLocale,
  LANGUAGES,
  LOCALES,
  localePrefix,
  offeredLocales,
  resolveLocale,
  TARGET_LOCALES,
  formatNumber,
} from '../../src/i18n/locales';
import { currencyChoice, formatEstimate } from '../../src/i18n/currency';
import { parseCbrRates } from '../../src/i18n/currencyRates';
import { localizedHref, parseCookie, publicLocaleRoute, siteLanguageAlternates } from '../../src/i18n/siteLocale';

describe('i18n locales registry', () => {
  it('defines 18 languages with ru from code and 17 targets from db', () => {
    expect(LOCALES).toHaveLength(18);
    expect(TARGET_LOCALES).toHaveLength(17);
    expect(DEFAULT_LOCALE).toBe('ru');
    expect(LANGUAGES.ru.source).toBe('code');
    expect(isDbLocale('ru')).toBe(false);
    for (const loc of TARGET_LOCALES) {
      expect(LANGUAGES[loc].source).toBe('db');
      expect(isDbLocale(loc)).toBe(true);
      expect(isTargetLocale(loc)).toBe(true);
    }
    expect(isLocale('de')).toBe(true);
    expect(isLocale('xx')).toBe(false);
  });

  it('uses ru fallback for CIS/en and en fallback for European languages', () => {
    expect(FALLBACK_LOCALE.uz).toBe('ru');
    expect(FALLBACK_LOCALE.kk).toBe('ru');
    expect(FALLBACK_LOCALE.de).toBe('en');
    expect(FALLBACK_LOCALE.es).toBe('en');
    expect(FALLBACK_LOCALE.nl).toBe('en');
  });

  it('detects URL prefix and hides locales while keeping ru and current visible', () => {
    expect(localePrefix('/es/blog')).toBe('es');
    expect(localePrefix('/blog')).toBeNull();
    expect(localePrefix('/ru/blog')).toBeNull();
    const list = offeredLocales('es', ['es', 'fr']);
    expect(list).toContain('ru');
    expect(list).toContain('es');
    expect(list).not.toContain('fr');
  });

  it('gives precedence to public URL over user/cookie', () => {
    expect(resolveLocale({ publicLocale: 'de', authenticated: true, userLocale: 'uz', cookieLocale: 'es' })).toBe('de');
    expect(resolveLocale({ authenticated: true, userLocale: 'uz', cookieLocale: 'es' })).toBe('uz');
    expect(resolveLocale({ authenticated: false, userLocale: 'uz', cookieLocale: 'es' })).toBe('es');
  });

  it('formats Uzbek numbers cleanly and builds currency estimates', () => {
    expect(formatNumber('uz', 1234.5)).toBe('1\u00a0234,5');
    expect(currencyChoice('pl', 'pl:EUR')).toBe('EUR');
    expect(currencyChoice('de', 'pl:EUR')).toBe('EUR');
    expect(currencyChoice('en', 'pl:EUR')).toBe('USD');
    expect(formatEstimate('en', 'USD', 150)).toContain('$');
    expect(formatEstimate('ru', 'RUB', 0)).toBe('0\u00a0₽');
  });

  it('parses CBR XML rates and rejects stale payloads', () => {
    const xml = `<ValCurs Date="25.12.2026"><Valute ID="R01235"><CharCode>USD</CharCode><Nominal>1</Nominal><Value>95,50</Value></Valute><Valute ID="R01335"><CharCode>KZT</CharCode><Nominal>100</Nominal><Value>18,50</Value></Valute></ValCurs>`;
    const parsed = parseCbrRates(xml, new Date('2026-12-27T09:00:00Z'));
    expect(parsed?.date).toBe('25.12.2026');
    expect(parsed?.perRub.USD).toBeCloseTo(1 / 95.5, 5);
    expect(parsed?.perRub.KZT).toBeCloseTo(100 / 18.5, 5);
    expect(parseCbrRates(xml, new Date('2027-02-01T00:00:00Z'))).toBeNull();
  });

  it('localizes public paths and leaves API/cabinet paths untouched', () => {
    expect(publicLocaleRoute('/en/blog/test-post')).toEqual({ locale: 'en', pathname: '/blog/test-post' });
    expect(publicLocaleRoute('/es/privacy')).toEqual({ locale: 'es', pathname: '/privacy' });
    expect(localizedHref('/blog?tag=ocr#top', 'de')).toBe('/de/blog?tag=ocr#top');
    expect(localizedHref('/en/blog', 'ru')).toBe('/blog');
    expect(localizedHref('/api/invoices', 'de')).toBe('/api/invoices');
    expect(localizedHref('/app.html#/invoices', 'de')).toBe('/app.html#/invoices');
    expect(localizedHref('/m/', 'de')).toBe('/m/');
    expect(parseCookie('a=1; scanflow.site-locale=kk', 'scanflow.site-locale')).toBe('kk');

    const alt = siteLanguageAlternates('/blog', 'https://scanflow.ru');
    expect(alt.ru).toBe('https://scanflow.ru/blog');
    expect(alt.en).toBe('https://scanflow.ru/en/blog');
    expect(alt['x-default']).toBe('https://scanflow.ru/blog');
    expect(alt.es).toBeUndefined(); // not indexed
  });
});
