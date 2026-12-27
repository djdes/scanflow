import { CURRENCIES, type CurrencyRates } from './currency';

const CBR_RATES_URL = 'https://www.cbr.ru/scripts/XML_daily.asp';
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** На новогодних каникулах Банк России не публикует курс до двух недель. */
const MAX_AGE_DAYS = 15;

/** Ответ Банка России: дата «ДД.ММ.ГГГГ» и цена одной единицы валюты в рублях. */
export function parseCbrRates(xml: string, now: Date = new Date()): CurrencyRates | null {
  const date = xml.match(/<ValCurs Date="(\d{2}\.\d{2}\.\d{4})"/)?.[1];
  if (!date) return null;
  const [day, month, year] = date.split('.').map(Number);
  const age = (now.getTime() - Date.UTC(year, month - 1, day)) / DAY_MS;
  if (age < -2 || age > MAX_AGE_DAYS) return null;
  const perRub: CurrencyRates['perRub'] = {};
  for (const item of xml.match(/<Valute [\s\S]*?<\/Valute>/g) ?? []) {
    const code = CURRENCIES.find(currency => item.includes(`<CharCode>${currency}</CharCode>`));
    const value = Number(item.match(/<Value>([\d,]+)<\/Value>/)?.[1].replace(',', '.'));
    const nominal = Number(item.match(/<Nominal>(\d+)<\/Nominal>/)?.[1]);
    if (code && value > 0 && nominal > 0) perRub[code] = nominal / value;
  }
  return Object.keys(perRub).length > 0 ? { date, perRub } : null;
}

let known: { rates: CurrencyRates; at: number } | null = null;
let nextTry = 0;
let pending: Promise<void> | null = null;

async function refresh(): Promise<void> {
  try {
    const response = await fetch(CBR_RATES_URL, { cache: 'no-store', signal: AbortSignal.timeout(2500) });
    const rates = response.ok ? parseCbrRates(await response.text()) : null;
    if (rates) known = { rates, at: Date.now() };
  } catch {
    // Примерный курс не должен мешать показывать настоящие цены в рублях.
  }
  nextTry = Date.now() + (known && Date.now() - known.at < HOUR_MS ? HOUR_MS : 5 * 60_000);
}

/** Курс держим в памяти: ждёт только первый посетитель после запуска, дальше обновляем в фоне. */
export async function readCurrencyRates(): Promise<CurrencyRates | null> {
  if (Date.now() >= nextTry) pending ??= refresh().finally(() => { pending = null; });
  if (!known && pending) await pending;
  return known && Date.now() - known.at < 3 * DAY_MS ? known.rates : null;
}
