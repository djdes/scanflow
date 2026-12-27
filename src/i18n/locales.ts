import type { Currency } from './currency';

export interface LanguageConfig {
  /** Название на самом языке — для переключателей. */
  name: string;
  /** Тег Intl для дат и чисел. */
  format: string;
  /** Open Graph: язык_СТРАНА. */
  og: string;
  /** Валюта показа примерных цен (оплата всегда в рублях). */
  currency: Currency;
  /** Язык-подстраховка для непереведённых строк: СНГ — русский, Европа — английский. */
  fallback: 'ru' | 'en';
  /** Где хранятся переводы: исходник — в коде (`source`), остальные языки — только в БД (`db`). */
  source: 'code' | 'db';
  /** Отдавать ли страницы языка поисковикам (hreflang, sitemap, без noindex). */
  indexed: boolean;
}

/**
 * Единственный список языков сайта и кабинета (по аналогии с WeSetup).
 * Новый язык — одна строка здесь с `source: 'db'`: адреса `/<код>/…`,
 * переключатели, редактор переводов и автоперевод подхватывают его сами,
 * без создания файлов и папок маршрутов.
 */
export const LANGUAGES = {
  ru: { name: 'Русский', format: 'ru-RU', og: 'ru_RU', currency: 'RUB', fallback: 'ru', source: 'code', indexed: true },
  en: { name: 'English', format: 'en-GB', og: 'en_GB', currency: 'USD', fallback: 'ru', source: 'db', indexed: true },
  uz: { name: 'O‘zbekcha', format: 'uz-Latn-UZ', og: 'uz_UZ', currency: 'UZS', fallback: 'ru', source: 'db', indexed: true },
  tg: { name: 'Тоҷикӣ', format: 'tg-TJ', og: 'tg_TJ', currency: 'TJS', fallback: 'ru', source: 'db', indexed: false },
  hy: { name: 'Հայերեն', format: 'hy-AM', og: 'hy_AM', currency: 'AMD', fallback: 'ru', source: 'db', indexed: false },
  ky: { name: 'Кыргызча', format: 'ky-KG', og: 'ky_KG', currency: 'KGS', fallback: 'ru', source: 'db', indexed: false },
  kk: { name: 'Қазақша', format: 'kk-KZ', og: 'kk_KZ', currency: 'KZT', fallback: 'ru', source: 'db', indexed: true },
  be: { name: 'Беларуская', format: 'be-BY', og: 'be_BY', currency: 'BYN', fallback: 'ru', source: 'db', indexed: true },
  az: { name: 'Azərbaycanca', format: 'az-Latn-AZ', og: 'az_AZ', currency: 'AZN', fallback: 'ru', source: 'db', indexed: false },
  tk: { name: 'Türkmençe', format: 'tk-TM', og: 'tk_TM', currency: 'TMT', fallback: 'ru', source: 'db', indexed: false },
  ro: { name: 'Română', format: 'ro-RO', og: 'ro_RO', currency: 'RON', fallback: 'en', source: 'db', indexed: false },
  de: { name: 'Deutsch', format: 'de-DE', og: 'de_DE', currency: 'EUR', fallback: 'en', source: 'db', indexed: true },
  fr: { name: 'Français', format: 'fr-FR', og: 'fr_FR', currency: 'EUR', fallback: 'en', source: 'db', indexed: false },
  es: { name: 'Español', format: 'es-ES', og: 'es_ES', currency: 'EUR', fallback: 'en', source: 'db', indexed: false },
  it: { name: 'Italiano', format: 'it-IT', og: 'it_IT', currency: 'EUR', fallback: 'en', source: 'db', indexed: false },
  pl: { name: 'Polski', format: 'pl-PL', og: 'pl_PL', currency: 'PLN', fallback: 'en', source: 'db', indexed: true },
  pt: { name: 'Português', format: 'pt-PT', og: 'pt_PT', currency: 'EUR', fallback: 'en', source: 'db', indexed: false },
  nl: { name: 'Nederlands', format: 'nl-NL', og: 'nl_NL', currency: 'EUR', fallback: 'en', source: 'db', indexed: false },
} as const satisfies Record<string, LanguageConfig>;

export type Locale = keyof typeof LANGUAGES;
export type TargetLocale = Exclude<Locale, 'ru'>;

export const LOCALES = Object.keys(LANGUAGES) as readonly Locale[];
export const TARGET_LOCALES = LOCALES.filter((l): l is TargetLocale => l !== 'ru');
export const DEFAULT_LOCALE: Locale = 'ru';

function languageRecord<K extends keyof LanguageConfig>(field: K): Record<Locale, LanguageConfig[K]> {
  return Object.fromEntries(LOCALES.map(locale => [locale, LANGUAGES[locale][field]])) as Record<Locale, LanguageConfig[K]>;
}

export const LOCALE_NAMES = languageRecord('name');
export const FORMAT_LOCALES = languageRecord('format');
export const OG_LOCALES = languageRecord('og');
export const FALLBACK_LOCALE = languageRecord('fallback');
export const LOCALE_CURRENCY = languageRecord('currency');

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && Object.hasOwn(LANGUAGES, value);
}

export function isTargetLocale(value: unknown): value is TargetLocale {
  return isLocale(value) && value !== 'ru';
}

export function isDbLocale(locale: Locale): locale is TargetLocale {
  return LANGUAGES[locale].source === 'db';
}

/** Язык из префикса публичного адреса (`/es/blog` → `es`); у русского префикса нет. */
export function localePrefix(pathname: string): TargetLocale | null {
  if (!pathname.startsWith('/')) return null;
  const segment = pathname.split('/', 2)[1];
  return isTargetLocale(segment) ? segment : null;
}

/**
 * Языки для переключателя. Скрытые выбирает админ в `#/translations`:
 * адреса, тексты и уже сохранённый выбор скрытого языка продолжают работать,
 * а русский скрыть нельзя.
 */
export function offeredLocales(current?: Locale | null, hidden: readonly Locale[] = []): Locale[] {
  return LOCALES.filter(locale => locale === DEFAULT_LOCALE || !hidden.includes(locale) || locale === current);
}

/** Явный публичный URL побеждает; cookie не перекрывает выбор вошедшего пользователя. */
export function resolveLocale(input: {
  publicLocale?: unknown;
  authenticated?: boolean;
  userLocale?: unknown;
  cookieLocale?: unknown;
  fallbackLocale?: unknown;
}): Locale {
  if (isLocale(input.publicLocale)) return input.publicLocale;
  const personal = input.authenticated ? input.userLocale : input.cookieLocale;
  if (isLocale(personal)) return personal;
  return isLocale(input.fallbackLocale) ? input.fallbackLocale : DEFAULT_LOCALE;
}

/** Название языка для инструкций ИИ; где письменностей две — с нужной. */
export function englishLanguageName(locale: Locale): string {
  const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(locale) ?? locale;
  if (locale === 'uz' || locale === 'az' || locale === 'tk') return `${name} (Latin script)`;
  return ['tg', 'ky', 'kk', 'be'].includes(locale) ? `${name} (Cyrillic)` : name;
}

export function formatNumber(locale: Locale, value: number, options?: Intl.NumberFormatOptions): string {
  const formatter = new Intl.NumberFormat(FORMAT_LOCALES[locale], options);
  if (locale !== 'uz' || !Number.isFinite(value)) return formatter.format(value);
  return formatter.formatToParts(value).map(part =>
    part.type === 'group' ? '\u00a0' : part.type === 'decimal' ? ',' : part.value
  ).join('');
}

export function formatDate(
  locale: Locale,
  value: Date | number | string,
  options: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'long', year: 'numeric' },
): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return new Intl.DateTimeFormat(FORMAT_LOCALES[locale], options).format(d);
}
