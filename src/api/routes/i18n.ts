import { Router, type Request, type Response } from 'express';
import { CURRENCY_COOKIE, currencyChoice } from '../../i18n/currency';
import { readCurrencyRates } from '../../i18n/currencyRates';
import {
  DEFAULT_LOCALE,
  FORMAT_LOCALES,
  isLocale,
  LANGUAGES,
  LOCALE_CURRENCY,
  LOCALE_NAMES,
  offeredLocales,
  type Locale,
} from '../../i18n/locales';
import { RU_MESSAGES } from '../../i18n/ruMessages';
import { parseCookie, SITE_LOCALE_COOKIE } from '../../i18n/siteLocale';
import { getBaseCatalog, getMergedCatalog, pickClientMessages, readHiddenLocalesSnapshot } from '../../translations/snapshots';

const router = Router();

function buildTextMap(locale: Locale, merged: Readonly<Record<string, string>>, scope: string | undefined): Record<string, string> {
  if (locale === DEFAULT_LOCALE) return {};
  const base = getBaseCatalog();
  const out: Record<string, string> = {};
  const allowedPrefixes = scope === 'mobile'
    ? ['mobileHtml.', 'jsMobile.']
    : ['appHtml.', 'jsCabinet.'];
  for (const [key, ruVal] of Object.entries(RU_MESSAGES)) {
    const tr = merged[key];
    if (tr && tr !== ruVal && /[А-Яа-яЁё]/.test(ruVal)) {
      out[ruVal.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim()] = tr;
    }
  }
  for (const [key, ruVal] of Object.entries(base)) {
    if (!allowedPrefixes.some((p) => key.startsWith(p))) continue;
    const tr = merged[key];
    if (tr && tr !== ruVal && /[А-Яа-яЁё]/.test(ruVal)) {
      out[ruVal.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim()] = tr;
    }
  }
  return out;
}

/** GET /api/i18n/bundle?locale=xx — публичный словарь строк для кабинета и мобильного приложения (0 SQL). */
router.get('/bundle', (req: Request, res: Response) => {
  const rawLocale = typeof req.query.locale === 'string' ? req.query.locale : undefined;
  const cookieLocale = parseCookie(req.headers.cookie, SITE_LOCALE_COOKIE);
  const locale: Locale = isLocale(rawLocale) ? rawLocale : (isLocale(cookieLocale) ? cookieLocale : DEFAULT_LOCALE);
  const hidden = readHiddenLocalesSnapshot();
  const offered = offeredLocales(locale, hidden);
  const merged = getMergedCatalog(locale);
  const messages = pickClientMessages(merged);
  const scope = typeof req.query.scope === 'string' ? req.query.scope : undefined;
  const includeTextMap = req.query.textMap === '1';

  res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
  res.json({
    locale,
    format: FORMAT_LOCALES[locale],
    currency: LOCALE_CURRENCY[locale],
    fallback: LANGUAGES[locale].fallback,
    indexed: LANGUAGES[locale].indexed,
    offered,
    names: Object.fromEntries(offered.map((c) => [c, LOCALE_NAMES[c]])),
    messages,
    ...(includeTextMap ? { textMap: buildTextMap(locale, merged, scope) } : {}),
  });
});

/** GET /api/i18n/currency — текущие курсы ЦБ РФ (кэш в памяти, без блокировки на внешних запросах). */
router.get('/currency', async (req: Request, res: Response) => {
  const rawLocale = typeof req.query.locale === 'string' ? req.query.locale : undefined;
  const cookieLocale = parseCookie(req.headers.cookie, SITE_LOCALE_COOKIE);
  const locale: Locale = isLocale(rawLocale) ? rawLocale : (isLocale(cookieLocale) ? cookieLocale : DEFAULT_LOCALE);

  const rawCurrency = typeof req.query.currency === 'string' ? req.query.currency : undefined;
  const cookieCurrency = parseCookie(req.headers.cookie, CURRENCY_COOKIE);
  const selected = currencyChoice(locale, rawCurrency ? `${locale}:${rawCurrency}` : cookieCurrency);

  const snapshot = await readCurrencyRates();

  res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=600');
  res.json({
    currency: selected,
    defaultCurrency: LOCALE_CURRENCY[locale],
    available: snapshot !== null,
    date: snapshot?.date ?? null,
    perRub: snapshot?.perRub ?? { RUB: 1 },
  });
});

export default router;
