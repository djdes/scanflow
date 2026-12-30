import { getDb } from '../database/db';
import { DEFAULT_LOCALE, isDbLocale, isLocale, TARGET_LOCALES, type Locale, type TargetLocale } from '../i18n/locales';
import { isStaleOverride, nothingToTranslate, type FlatCatalog } from './catalog';
import { autoTranslatePriority } from './categories';
import { getBaseCatalog } from './snapshots';
import type { CellMeta } from './view';

export interface StoredOverrideRow {
  locale: Locale;
  key: string;
  value: string;
  sourceRu: string | null;
  updatedById: number | null;
  updatedAt: string | null;
}

const CACHE_MAX_LOCALES = 5;
const localeCache = new Map<Locale, { version: string; rows: Map<string, StoredOverrideRow> }>();

export function noteTranslationWrite(locale?: Locale): void {
  if (locale) localeCache.delete(locale);
  else localeCache.clear();
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

function mapRow(r: Record<string, unknown>): StoredOverrideRow {
  return {
    locale: (isLocale(r.locale) ? r.locale : 'ru') as Locale,
    key: String(r.msg_key),
    value: String(r.value),
    sourceRu: r.source_ru != null ? String(r.source_ru) : null,
    updatedById: r.updated_by_id != null ? Number(r.updated_by_id) : null,
    updatedAt: r.updated_at != null ? String(r.updated_at) : null,
  };
}

/** Загружает строки переопределений для списка языков с кэшированием по (COUNT, MAX(updated_at)). */
export async function loadRows(locales: readonly Locale[]): Promise<Map<Locale, Map<string, StoredOverrideRow>>> {
  const unique = [...new Set(locales)];
  const result = new Map<Locale, Map<string, StoredOverrideRow>>();
  if (unique.length === 0) return result;

  const versions = await getDb()
    .prepare(
      `SELECT locale, CONCAT(COUNT(*), ':', COALESCE(MAX(updated_at), '')) AS ver
         FROM translation_overrides
        WHERE locale IN (${placeholders(unique.length)})
        GROUP BY locale`,
    )
    .all<{ locale: string; ver: string }>(...unique);

  const verMap = new Map<string, string>();
  for (const v of versions) verMap.set(v.locale, String(v.ver));

  const staleLocales: Locale[] = [];
  for (const loc of unique) {
    const curVer = verMap.get(loc) ?? '0:';
    const hit = localeCache.get(loc);
    if (hit && hit.version === curVer) {
      result.set(loc, hit.rows);
      localeCache.delete(loc);
      localeCache.set(loc, hit);
    } else {
      staleLocales.push(loc);
    }
  }

  if (staleLocales.length > 0) {
    const rows = await getDb()
      .prepare(
        `SELECT locale, msg_key, value, source_ru, updated_by_id, updated_at
           FROM translation_overrides
          WHERE locale IN (${placeholders(staleLocales.length)})`,
      )
      .all<Record<string, unknown>>(...staleLocales);

    const grouped = new Map<Locale, Map<string, StoredOverrideRow>>();
    for (const loc of staleLocales) grouped.set(loc, new Map());
    for (const raw of rows) {
      const mapped = mapRow(raw);
      grouped.get(mapped.locale)?.set(mapped.key, mapped);
    }
    for (const loc of staleLocales) {
      const map = grouped.get(loc)!;
      const curVer = verMap.get(loc) ?? '0:';
      if (localeCache.size >= CACHE_MAX_LOCALES) {
        const oldest = localeCache.keys().next().value;
        if (oldest !== undefined) localeCache.delete(oldest);
      }
      localeCache.set(loc, { version: curVer, rows: map });
      result.set(loc, map);
    }
  }

  return result;
}

/** Точечная выборка строк для ограниченного списка ключей (используется при сохранении и автопереводе). */
export async function loadRowsForKeys(
  locales: readonly Locale[],
  keys: readonly string[],
): Promise<Map<Locale, Map<string, StoredOverrideRow>>> {
  const result = new Map<Locale, Map<string, StoredOverrideRow>>();
  const uniqueLocales = [...new Set(locales)];
  const uniqueKeys = [...new Set(keys)];
  for (const l of uniqueLocales) result.set(l, new Map());
  if (!uniqueLocales.length || !uniqueKeys.length) return result;

  const CHUNK = 500;
  for (let i = 0; i < uniqueKeys.length; i += CHUNK) {
    const slice = uniqueKeys.slice(i, i + CHUNK);
    const rows = await getDb()
      .prepare(
        `SELECT locale, msg_key, value, source_ru, updated_by_id, updated_at
           FROM translation_overrides
          WHERE locale IN (${placeholders(uniqueLocales.length)})
            AND msg_key IN (${placeholders(slice.length)})`,
      )
      .all<Record<string, unknown>>(...uniqueLocales, ...slice);
    for (const raw of rows) {
      const mapped = mapRow(raw);
      result.get(mapped.locale)?.set(mapped.key, mapped);
    }
  }
  return result;
}

export function effectiveRussian(
  key: string,
  base: FlatCatalog,
  ruRows?: ReadonlyMap<string, StoredOverrideRow>,
): string {
  return ruRows?.get(key)?.value ?? base[key] ?? '';
}

export function cellState(
  locale: Locale,
  key: string,
  base: FlatCatalog,
  row: StoredOverrideRow | undefined,
  currentRu: string,
): CellMeta {
  const untranslated = isDbLocale(locale) && !nothingToTranslate(currentRu) && !row;
  const manual = Boolean(row && row.updatedById !== null);
  const automatic = Boolean(row && row.updatedById === null);
  const stale = row ? isStaleOverride(row, currentRu) : false;
  return {
    value: row ? row.value : (locale === DEFAULT_LOCALE ? (base[key] ?? '') : null),
    manual,
    automatic,
    untranslated,
    stale,
    updatedAt: row?.updatedAt ?? null,
  };
}

export function needsAutoTranslation(
  locale: TargetLocale,
  key: string,
  base: FlatCatalog,
  row: StoredOverrideRow | undefined,
  currentRu: string,
): boolean {
  if (nothingToTranslate(currentRu)) return false;
  if (!row) return true;
  if (row.updatedById !== null) return false;
  return isStaleOverride({ locale, sourceRu: row.sourceRu }, currentRu);
}

/** Список ключей, требующих автоперевода, упорядоченный по приоритету (публичные → кабинет → редактор). */
export async function listMissingKeys(locale: TargetLocale, baseCatalog?: FlatCatalog): Promise<string[]> {
  const base = baseCatalog ?? getBaseCatalog();
  const data = await loadRows([DEFAULT_LOCALE, locale]);
  const ruRows = data.get(DEFAULT_LOCALE);
  const targetRows = data.get(locale);
  const missing: string[] = [];
  for (const key of Object.keys(base)) {
    const ru = effectiveRussian(key, base, ruRows);
    if (needsAutoTranslation(locale, key, base, targetRows?.get(key), ru)) {
      missing.push(key);
    }
  }
  return missing.sort((a, b) => {
    const pa = autoTranslatePriority(a);
    const pb = autoTranslatePriority(b);
    if (pa !== pb) return pa - pb;
    return a.localeCompare(b);
  });
}

export interface LanguageStat {
  locale: Locale;
  total: number;
  translated: number;
  missing: number;
  stale: number;
  manual: number;
  automatic: number;
  percent: number;
}

export async function listLanguageStats(
  baseCatalog?: FlatCatalog,
  targets: readonly TargetLocale[] = TARGET_LOCALES,
): Promise<LanguageStat[]> {
  const base = baseCatalog ?? getBaseCatalog();
  const allKeys = Object.keys(base);
  const data = await loadRows([DEFAULT_LOCALE, ...targets]);
  const ruRows = data.get(DEFAULT_LOCALE);

  const translatableKeys = allKeys.filter((k) => !nothingToTranslate(effectiveRussian(k, base, ruRows)));
  const total = translatableKeys.length;

  const ruStat: LanguageStat = {
    locale: DEFAULT_LOCALE,
    total,
    translated: total,
    missing: 0,
    stale: 0,
    manual: ruRows?.size ?? 0,
    automatic: 0,
    percent: 100,
  };

  const out: LanguageStat[] = [ruStat];
  for (const locale of targets) {
    const rows = data.get(locale);
    let translated = 0;
    let missing = 0;
    let stale = 0;
    let manual = 0;
    let automatic = 0;
    for (const k of translatableKeys) {
      const ru = effectiveRussian(k, base, ruRows);
      const row = rows?.get(k);
      if (!row) {
        missing++;
      } else {
        translated++;
        if (row.updatedById !== null) manual++;
        else automatic++;
        if (isStaleOverride(row, ru)) stale++;
      }
    }
    const percent = total > 0 ? Math.floor(((translated - stale) * 100) / total) : 100;
    out.push({ locale, total, translated, missing, stale, manual, automatic, percent });
  }
  return out;
}

/**
 * Пакетная запись автоматических переводов (`updated_by_id = NULL`).
 * SQL-защита: существующая ручная правка (`updated_by_id IS NOT NULL`) НИКОГДА не перезаписывается.
 */
export async function writeAutomaticRows(
  locale: TargetLocale,
  entries: ReadonlyArray<{ key: string; value: string; sourceRu: string }>,
): Promise<number> {
  if (entries.length === 0) return 0;
  const CHUNK = 50;
  let written = 0;
  for (let i = 0; i < entries.length; i += CHUNK) {
    const slice = entries.slice(i, i + CHUNK);
    const tuples = slice.map(() => '(?, ?, ?, ?, NULL, NOW(), NOW())').join(', ');
    const params: unknown[] = [];
    for (const e of slice) {
      params.push(locale, e.key, e.value, e.sourceRu);
    }
    const result = await getDb()
      .prepare(
        `INSERT INTO translation_overrides (locale, msg_key, value, source_ru, updated_by_id, created_at, updated_at)
         VALUES ${tuples}
         ON DUPLICATE KEY UPDATE
           value = IF(updated_by_id IS NULL, VALUES(value), value),
           source_ru = IF(updated_by_id IS NULL, VALUES(source_ru), source_ru),
           updated_at = IF(updated_by_id IS NULL, NOW(), updated_at)`,
      )
      .run(...params);
    // affectedRows в MySQL/MariaDB: 1 за insert, 2 за update, 0 если ничего не поменялось
    written += Math.min(slice.length, result.changes);
  }
  noteTranslationWrite(locale);
  return written;
}

export async function upsertManualOverride(input: {
  locale: Locale;
  key: string;
  value: string;
  sourceRu: string | null;
  userId: number;
}): Promise<void> {
  await getDb()
    .prepare(
      `INSERT INTO translation_overrides (locale, msg_key, value, source_ru, updated_by_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NOW(), NOW())
       ON DUPLICATE KEY UPDATE
         value = VALUES(value),
         source_ru = VALUES(source_ru),
         updated_by_id = VALUES(updated_by_id),
         updated_at = NOW()`,
    )
    .run(input.locale, input.key, input.value, input.sourceRu, input.userId);
  noteTranslationWrite(input.locale);
}

/** Пакетная запись ручных переводов (для импорта больших словарей без таймаута). */
export async function upsertManualOverridesBulk(
  locale: Locale,
  entries: ReadonlyArray<{ key: string; value: string; sourceRu: string | null }>,
  userId: number,
): Promise<void> {
  if (entries.length === 0) return;
  const CHUNK = 50;
  for (let i = 0; i < entries.length; i += CHUNK) {
    const slice = entries.slice(i, i + CHUNK);
    const tuples = slice.map(() => '(?, ?, ?, ?, ?, NOW(), NOW())').join(', ');
    const params: unknown[] = [];
    for (const e of slice) {
      params.push(locale, e.key, e.value, e.sourceRu, userId);
    }
    await getDb()
      .prepare(
        `INSERT INTO translation_overrides (locale, msg_key, value, source_ru, updated_by_id, created_at, updated_at)
         VALUES ${tuples}
         ON DUPLICATE KEY UPDATE
           value = VALUES(value),
           source_ru = VALUES(source_ru),
           updated_by_id = VALUES(updated_by_id),
           updated_at = NOW()`,
      )
      .run(...params);
  }
  noteTranslationWrite(locale);
}

export async function deleteOverride(locale: Locale, key: string): Promise<void> {
  await getDb()
    .prepare('DELETE FROM translation_overrides WHERE locale = ? AND msg_key = ?')
    .run(locale, key);
  noteTranslationWrite(locale);
}

/** Удаляет только автоматические переводы (`updated_by_id IS NULL`), не трогая ручные правки. */
export async function deleteAutomaticOverrides(locale: TargetLocale): Promise<number> {
  const res = await getDb()
    .prepare('DELETE FROM translation_overrides WHERE locale = ? AND updated_by_id IS NULL')
    .run(locale);
  noteTranslationWrite(locale);
  return res.changes;
}

export async function readPlatformSetting(key: string): Promise<string | null> {
  const row = await getDb()
    .prepare('SELECT value FROM platform_settings WHERE setting_key = ?')
    .get<{ value: string }>(key);
  return row ? String(row.value) : null;
}

export async function writePlatformSetting(key: string, value: string): Promise<void> {
  await getDb()
    .prepare(
      `INSERT INTO platform_settings (setting_key, value, updated_at)
       VALUES (?, ?, NOW())
       ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = NOW()`,
    )
    .run(key, value);
}

/** Оптимистичное обновление настройки в `platform_settings` (CAS-петля). */
export async function updatePlatformSetting<T>(
  key: string,
  updater: (current: string | null) => { next: string; result: T },
  maxAttempts = 8,
): Promise<T> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const current = await readPlatformSetting(key);
    const { next, result } = updater(current);
    if (next === current) return result;
    if (current === null) {
      const ins = await getDb()
        .prepare('INSERT IGNORE INTO platform_settings (setting_key, value, updated_at) VALUES (?, ?, NOW())')
        .run(key, next);
      if (ins.changes > 0) return result;
    } else {
      const upd = await getDb()
        .prepare('UPDATE platform_settings SET value = ?, updated_at = NOW() WHERE setting_key = ? AND value = ?')
        .run(next, key, current);
      if (upd.changes > 0) return result;
    }
  }
  throw new Error(`Concurrent update conflict for setting ${key}`);
}

export async function writeTranslationAudit(input: {
  userId: number | null;
  userName: string | null;
  action: string;
  entityId: string;
  details: Record<string, unknown>;
}): Promise<void> {
  await getDb()
    .prepare(
      `INSERT INTO translation_audit_log (user_id, user_name, action, entity_id, details, created_at)
       VALUES (?, ?, ?, ?, ?, NOW())`,
    )
    .run(
      input.userId,
      input.userName,
      input.action,
      input.entityId,
      JSON.stringify(input.details),
    );
}

export async function listTranslationAudit(input: {
  entityId?: string;
  limit?: number;
}): Promise<Array<{
  id: number;
  user_id: number | null;
  user_name: string | null;
  action: string;
  entity_id: string | null;
  details: string | null;
  created_at: string;
}>> {
  const limit = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 50)));
  if (input.entityId) {
    return getDb()
      .prepare(
        `SELECT id, user_id, user_name, action, entity_id, details, created_at
           FROM translation_audit_log
          WHERE entity_id = ?
          ORDER BY id DESC
          LIMIT ${limit}`,
      )
      .all(input.entityId);
  }
  return getDb()
    .prepare(
      `SELECT id, user_id, user_name, action, entity_id, details, created_at
         FROM translation_audit_log
        ORDER BY id DESC
        LIMIT ${limit}`,
    )
    .all();
}
