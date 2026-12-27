import { userRepo } from '../database/repositories/userRepo';
import { getMergedCatalog } from '../translations/snapshots';
import { formatMessage } from './icu';
import { DEFAULT_LOCALE, isLocale, type Locale } from './locales';
import { RU_MESSAGES } from './ruMessages';

/**
 * Серверный перевод строки по ключу из `RU_MESSAGES` + файловых снимков `data/promo-cache/`
 * (0 SQL при чтении словаря). Используется в письмах, Telegram, Web Push и `/magic/:token`.
 */
export function serverT(
  locale: Locale,
  key: string,
  params?: Record<string, string | number | null | undefined>,
  fallback?: string,
  opts?: { cacheDir?: string },
): string {
  const merged = locale === DEFAULT_LOCALE ? RU_MESSAGES : getMergedCatalog(locale, opts);
  const template = merged[key] ?? RU_MESSAGES[key] ?? fallback ?? key;
  return params ? formatMessage(template, params, locale) : template;
}

/** Возвращает язык пользователя из БД (или `'ru'`, если не задан / БД недоступна). */
export async function userLocaleOf(userId: number | null | undefined): Promise<Locale> {
  if (userId == null) return DEFAULT_LOCALE;
  try {
    const user = await userRepo.findById(userId);
    return user?.locale && isLocale(user.locale) ? user.locale : DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}
