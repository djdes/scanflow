import { messageArguments } from '../i18n/icu';
import { isDbLocale, type Locale } from '../i18n/locales';

export const MAX_TRANSLATION_LENGTH = 10_000;
const CYRILLIC = /[А-Яа-яЁё]/;
const REPLACEMENT_CHAR = '\uFFFD';

export type FlatCatalog = Readonly<Record<string, string>>;

export interface OverrideRecord {
  locale: Locale;
  key: string;
  value: string;
  sourceRu: string | null;
  updatedById: number | null;
  updatedAt: string | null;
}

export type OverrideValidation =
  | { ok: true; kind: 'reset' }
  | { ok: true; kind: 'save'; value: string }
  | { ok: false; code: 'too_long' | 'corrupted' | 'invalid_icu' | 'argument_mismatch'; expected?: string };

/** Есть ли в русском исходнике хоть одна буква кириллицы (числа, URL и «PDF» не переводим). */
export function nothingToTranslate(russian: string): boolean {
  return !CYRILLIC.test(russian);
}

/** Сравнивает набор ICU-подстановок с русским эталоном. */
export function argumentsMatch(reference: string, candidate: string): { ok: true } | { ok: false; code: 'invalid_icu' | 'argument_mismatch'; expected?: string } {
  let refArgs: string[];
  try {
    refArgs = messageArguments(reference);
  } catch {
    return { ok: true };
  }
  let candArgs: string[];
  try {
    candArgs = messageArguments(candidate);
  } catch {
    return { ok: false, code: 'invalid_icu' };
  }
  if (refArgs.length !== candArgs.length || refArgs.some((a, i) => a !== candArgs[i])) {
    return { ok: false, code: 'argument_mismatch', expected: refArgs.join(', ') };
  }
  return { ok: true };
}

/**
 * Проверка правки перед сохранением:
 * - пустая строка или пробелы → `reset` (удалить запись из БД);
 * - совпадение с исходником без `keep` для `ru` → `reset`;
 * - для нерусских языков БД (`isDbLocale`) совпадение с исходником при `keep` или ручной записи сохраняется, чтобы строка не считалась непереведённой;
 * - максимум 10 000 символов, запрет символа повреждения кодировки `\uFFFD`, совпадение подстановок.
 */
export function validateOverride(input: {
  locale: Locale;
  value: string;
  base: string;
  sourceRu: string;
  keep?: boolean;
}): OverrideValidation {
  const { locale, value, base, sourceRu, keep } = input;
  if (value.trim() === '') return { ok: true, kind: 'reset' };
  if (value.length > MAX_TRANSLATION_LENGTH) return { ok: false, code: 'too_long' };
  if (value.includes(REPLACEMENT_CHAR)) return { ok: false, code: 'corrupted' };

  const argsCheck = argumentsMatch(sourceRu, value);
  if (!argsCheck.ok) return argsCheck;

  if (value === base && !keep && !isDbLocale(locale)) {
    return { ok: true, kind: 'reset' };
  }
  return { ok: true, kind: 'save', value };
}

/** Перевод устарел, если сохранённый русский исходник отличается от текущего русского текста. */
export function isStaleOverride(
  row: Pick<OverrideRecord, 'locale' | 'sourceRu'>,
  currentSourceRu: string,
): boolean {
  if (!isDbLocale(row.locale)) return false;
  if (row.sourceRu === null) return false;
  return row.sourceRu !== currentSourceRu;
}

/** Отбирает только безопасные переопределения, совместимые по ICU-подстановкам с актуальным русским. */
export function selectSafeOverrides(
  locale: Locale,
  baseCatalog: FlatCatalog,
  rows: Readonly<Record<string, string>>,
  effectiveRu: FlatCatalog,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(rows)) {
    const base = baseCatalog[key];
    if (base === undefined) continue;
    const sourceRu = effectiveRu[key] ?? base;
    if (typeof value !== 'string' || !value.trim() || value.length > MAX_TRANSLATION_LENGTH) continue;
    if (value.includes(REPLACEMENT_CHAR)) continue;
    const argsCheck = argumentsMatch(sourceRu, value);
    if (!argsCheck.ok) continue;
    if (locale === 'ru' && value === base) continue;
    out[key] = value;
  }
  return out;
}
