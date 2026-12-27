import { formatNumber, LOCALE_CURRENCY, type Locale } from './locales';

/** Валюты витрины. Оплата, счета и баланс всегда в рублях — это только показ. */
export const CURRENCIES = [
  'RUB', 'EUR', 'USD', 'KZT', 'BYN', 'UZS', 'KGS', 'TJS', 'AMD', 'AZN', 'TMT', 'MDL', 'RON', 'PLN',
] as const;
export type Currency = (typeof CURRENCIES)[number];

/** Курсы Банка России: сколько единиц валюты за один рубль. */
export interface CurrencyRates {
  date: string;
  perRub: Partial<Record<Currency, number>>;
}

export interface CurrencyView {
  rates: CurrencyRates | null;
  initial: Currency;
}

const SYMBOLS: Partial<Record<Currency, string>> = {
  RUB: '₽', EUR: '€', USD: '$', KZT: '₸', AMD: '֏', AZN: '₼', PLN: 'zł',
};

/** Обозначения, понятные только на языке своей страны; в остальных — код валюты. */
const HOME_SYMBOLS: Partial<Record<Locale, string>> = {
  be: 'Br', uz: 'so‘m', ky: 'сом', tg: 'сомонӣ', ro: 'lei',
};

export function isCurrency(value: unknown): value is Currency {
  return typeof value === 'string' && (CURRENCIES as readonly string[]).includes(value);
}

export function currencySymbol(locale: Locale, currency: Currency): string {
  return SYMBOLS[currency] ?? (LOCALE_CURRENCY[locale] === currency ? HOME_SYMBOLS[locale] : undefined) ?? currency;
}

/** «≈ 1 234 €». Суммы меньше ста — с копейками, иначе округление заметно меняет цену. */
export function formatEstimate(locale: Locale, currency: Currency, amount: number): string {
  const digits = amount !== 0 && Math.abs(amount) < 100 ? 2 : 0;
  const number = formatNumber(locale, amount, { minimumFractionDigits: digits, maximumFractionDigits: digits });
  const symbol = currencySymbol(locale, currency);
  const prefixed = (locale === 'en' && symbol.length === 1) || (locale === 'nl' && symbol === '€');
  const text = !prefixed ? `${number}\u00a0${symbol}` : locale === 'en' ? `${symbol}${number}` : `${symbol}\u00a0${number}`;
  return (amount === 0 ? '' : '≈\u00a0') + text;
}

export const CURRENCY_COOKIE = 'scanflow.currency';

/**
 * Выбор помним вместе с языком (`pl:EUR`): сменил язык — цены снова в валюте
 * этого языка, а не в выбранной на прошлом.
 */
export function currencyChoice(locale: Locale, saved: string | null | undefined): Currency {
  const [savedLocale, currency] = (saved ?? '').split(':');
  return savedLocale === locale && isCurrency(currency) ? currency : LOCALE_CURRENCY[locale];
}
