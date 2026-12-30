import type { Request } from 'express';
import { DEFAULT_LOCALE, isLocale, isTargetLocale, LANGUAGES, LOCALES, type Locale, type TargetLocale } from '../i18n/locales';
import { RU_MESSAGES } from '../i18n/ruMessages';
import { validateOverride } from './catalog';
import { buildCategories, categoryForKey, type BuiltCategory } from './categories';
import { isNightlyTranslationOn, setNightlyTranslation } from './nightlyRunner';
import { readAutoJob } from './autoJobRunner';
import { pageWindow, searchRank, TRANSLATION_PAGE_SIZE } from './search';
import {
  getBaseCatalog,
  HIDDEN_LOCALES_SETTING,
  parseHiddenLocalesSetting,
  refreshHiddenLocalesSnapshot,
  refreshTranslationSnapshot,
} from './snapshots';
import {
  cellState,
  deleteAutomaticOverrides,
  deleteOverride,
  effectiveRussian,
  listLanguageStats,
  listTranslationAudit,
  loadRows,
  loadRowsForKeys,
  readPlatformSetting,
  upsertManualOverride,
  upsertManualOverridesBulk,
  updatePlatformSetting,
  writeTranslationAudit,
} from './store';
import {
  ALL_SECTIONS,
  historyItemsFromAudit,
  isAutoCandidate,
  matchesFilter,
  type CellMeta,
  type TranslationFilter,
  type TranslationHistoryItem,
  type TranslationViewState,
} from './view';

export interface TranslationActor {
  userId: number;
  username: string;
  canEditTranslations: boolean;
  canManageLanguages: boolean;
}

export function getTranslationActor(req: Request): TranslationActor | null {
  if (!req.user) return null;
  const isAdmin = req.user.role === 'admin' || Boolean(req.user.is_superadmin);
  const canEdit = isAdmin || Boolean(req.user.can_edit_translations);
  if (!canEdit) return null;
  return {
    userId: req.user.id,
    username: req.user.username,
    canEditTranslations: canEdit,
    canManageLanguages: isAdmin,
  };
}

export async function readHiddenLocalesFromDb(): Promise<Locale[]> {
  return parseHiddenLocalesSetting(await readPlatformSetting(HIDDEN_LOCALES_SETTING));
}

export async function setLocaleVisibility(
  locale: Locale,
  visible: boolean,
  actor: TranslationActor,
): Promise<Locale[]> {
  if (!isTargetLocale(locale)) {
    throw Object.assign(new Error('unknown_locale'), { code: 'unknown_locale' });
  }
  await updatePlatformSetting(HIDDEN_LOCALES_SETTING, (raw) => {
    const hidden = new Set(parseHiddenLocalesSetting(raw));
    if (visible) hidden.delete(locale);
    else hidden.add(locale);
    return { next: JSON.stringify([...hidden]), result: null };
  });
  const next = await refreshHiddenLocalesSnapshot();
  await writeTranslationAudit({
    userId: actor.userId,
    userName: actor.username,
    action: visible ? 'locale_show' : 'locale_hide',
    entityId: `locale:${locale}`,
    details: { locale, visible },
  }).catch(() => {});
  return next;
}

export async function setNightly(enabled: boolean, actor: TranslationActor): Promise<boolean> {
  const next = await setNightlyTranslation(enabled);
  await writeTranslationAudit({
    userId: actor.userId,
    userName: actor.username,
    action: 'nightly_toggle',
    entityId: 'setting:nightly',
    details: { enabled: next },
  }).catch(() => {});
  return next;
}

export async function getLanguagesOverview() {
  const [stats, hidden, nightly, job] = await Promise.all([
    listLanguageStats(),
    readHiddenLocalesFromDb(),
    isNightlyTranslationOn(),
    readAutoJob(),
  ]);
  const hiddenSet = new Set(hidden);
  return {
    languages: stats.map((st) => ({
      ...st,
      name: LANGUAGES[st.locale].name,
      fallback: LANGUAGES[st.locale].fallback,
      indexed: LANGUAGES[st.locale].indexed,
      source: LANGUAGES[st.locale].source,
      visible: st.locale === DEFAULT_LOCALE ? true : !hiddenSet.has(st.locale),
    })),
    hidden,
    nightly,
    job,
  };
}

export async function listCategoryStats(labelMap?: Readonly<Record<string, string>>): Promise<BuiltCategory[]> {
  const base = getBaseCatalog();
  return buildCategories(Object.keys(base), labelMap ?? RU_MESSAGES);
}

export interface EditorRow {
  key: string;
  section: string;
  ru: string;
  ruBase: string;
  ruModified: boolean;
  cells: Record<string, CellMeta>;
}

export async function listEntries(view: TranslationViewState) {
  const base = getBaseCatalog();
  const allKeys = Object.keys(base);
  const localesToLoad: Locale[] = [DEFAULT_LOCALE, ...view.locales];
  const data = await loadRows(localesToLoad);
  const ruRows = data.get(DEFAULT_LOCALE);

  const hasSearch = Boolean(view.query);
  const matched: Array<{ key: string; rank: number; ru: string; cells: Record<string, CellMeta> }> = [];

  for (const key of allKeys) {
    const cat = categoryForKey(key);
    if (!hasSearch && view.section !== ALL_SECTIONS && cat.id !== view.section) continue;

    const ru = effectiveRussian(key, base, ruRows);
    const cells: Record<string, CellMeta> = {};
    for (const loc of view.locales) {
      cells[loc] = cellState(loc, key, base, data.get(loc)?.get(key), ru);
    }

    if (view.filter !== 'all') {
      const ok = view.locales.some((loc) => matchesFilter(cells[loc], view.filter));
      if (!ok) continue;
    }

    let rank = 0;
    if (hasSearch) {
      const texts = [ru, base[key] ?? '', ...view.locales.map((l) => cells[l].value ?? '')];
      const r = searchRank(key, texts, view.query);
      if (r === null) continue;
      rank = r;
    }

    matched.push({ key, rank, ru, cells });
  }

  matched.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.key.localeCompare(b.key)));

  const candidateCounts: Record<string, number> = {};
  for (const loc of view.locales) {
    let count = 0;
    for (const item of matched) {
      if (isAutoCandidate(item.cells[loc])) count++;
    }
    candidateCounts[loc] = count;
  }

  const total = matched.length;
  const totalPages = Math.max(1, Math.ceil(total / TRANSLATION_PAGE_SIZE));
  const page = Math.min(view.page, totalPages);
  const offset = (page - 1) * TRANSLATION_PAGE_SIZE;
  const slice = matched.slice(offset, offset + TRANSLATION_PAGE_SIZE);

  const rows: EditorRow[] = slice.map((item) => ({
    key: item.key,
    section: categoryForKey(item.key).id,
    ru: item.ru,
    ruBase: base[item.key] ?? '',
    ruModified: Boolean(ruRows?.has(item.key)),
    cells: item.cells,
  }));

  return {
    rows,
    total,
    page,
    pageSize: TRANSLATION_PAGE_SIZE,
    totalPages,
    window: pageWindow(page, totalPages),
    candidateCounts,
  };
}

/** Список ключей-кандидатов для пачечного автоперевода выбранного языка. */
export async function listCandidateKeys(
  locale: TargetLocale,
  opts: { section?: string; filter?: TranslationFilter; query?: string } = {},
): Promise<string[]> {
  const base = getBaseCatalog();
  const data = await loadRows([DEFAULT_LOCALE, locale]);
  const ruRows = data.get(DEFAULT_LOCALE);
  const targetRows = data.get(locale);
  const hasSearch = Boolean(opts.query);
  const out: string[] = [];

  for (const key of Object.keys(base)) {
    if (!hasSearch && opts.section && opts.section !== ALL_SECTIONS && categoryForKey(key).id !== opts.section) {
      continue;
    }
    const ru = effectiveRussian(key, base, ruRows);
    const cell = cellState(locale, key, base, targetRows?.get(key), ru);
    if (!isAutoCandidate(cell)) continue;
    if (opts.filter && opts.filter !== 'all' && !matchesFilter(cell, opts.filter)) continue;
    if (hasSearch && searchRank(key, [ru, cell.value ?? ''], opts.query!) === null) continue;
    out.push(key);
  }
  return out.sort();
}

export async function getEntries(locale: TargetLocale, keys: readonly string[]): Promise<Array<{ key: string; ru: string; cell: CellMeta }>> {
  const base = getBaseCatalog();
  const validKeys = keys.filter((k) => Object.hasOwn(base, k));
  const data = await loadRowsForKeys([DEFAULT_LOCALE, locale], validKeys);
  const ruRows = data.get(DEFAULT_LOCALE);
  const targetRows = data.get(locale);
  return validKeys.map((key) => {
    const ru = effectiveRussian(key, base, ruRows);
    return { key, ru, cell: cellState(locale, key, base, targetRows?.get(key), ru) };
  });
}

export async function saveOverride(input: {
  locale: string;
  key: string;
  value: string;
  keep?: boolean;
  deferSnapshot?: boolean;
  actor: TranslationActor;
}): Promise<{ ok: true; key: string; locale: Locale; action: 'save' | 'reset'; value: string | null } | { ok: false; code: string; expected?: string }> {
  if (!isLocale(input.locale)) return { ok: false, code: 'unknown_locale' };
  const locale = input.locale;
  const base = getBaseCatalog();
  if (!Object.hasOwn(base, input.key)) return { ok: false, code: 'unknown_key' };

  const existingMap = await loadRowsForKeys([DEFAULT_LOCALE, locale], [input.key]);
  const ruRows = existingMap.get(DEFAULT_LOCALE);
  const targetRow = existingMap.get(locale)?.get(input.key);
  const baseVal = base[input.key];
  const sourceRu = effectiveRussian(input.key, base, ruRows);

  const check = validateOverride({
    locale,
    value: input.value,
    base: baseVal,
    sourceRu: locale === DEFAULT_LOCALE ? baseVal : sourceRu,
    keep: input.keep,
  });
  if (!check.ok) return check;

  const before = targetRow?.value ?? null;
  if (check.kind === 'reset') {
    await deleteOverride(locale, input.key);
    await writeTranslationAudit({
      userId: input.actor.userId,
      userName: input.actor.username,
      action: 'override_reset',
      entityId: `${locale}:${input.key}`,
      details: { locale, key: input.key, before, after: null, automatic: false },
    }).catch(() => {});
    if (!input.deferSnapshot) await refreshTranslationSnapshot(locale);
    return { ok: true, key: input.key, locale, action: 'reset', value: locale === DEFAULT_LOCALE ? baseVal : null };
  }

  await upsertManualOverride({
    locale,
    key: input.key,
    value: check.value,
    sourceRu: locale === DEFAULT_LOCALE ? null : sourceRu,
    userId: input.actor.userId,
  });
  await writeTranslationAudit({
    userId: input.actor.userId,
    userName: input.actor.username,
    action: 'override_update',
    entityId: `${locale}:${input.key}`,
    details: { locale, key: input.key, before, after: check.value, automatic: false },
  }).catch(() => {});
  if (!input.deferSnapshot) await refreshTranslationSnapshot(locale);
  return { ok: true, key: input.key, locale, action: 'save', value: check.value };
}

export async function listTranslationHistory(input: { locale?: string; key?: string; limit?: number }): Promise<TranslationHistoryItem[]> {
  const entityId = input.locale && input.key ? `${input.locale}:${input.key}` : undefined;
  const rows = await listTranslationAudit({ entityId, limit: input.limit ?? 50 });
  return historyItemsFromAudit(rows);
}

/** Скрывает в переключателе все нерусские языки с готовностью ниже `threshold` (например 80%). */
export async function hideIncompleteLocales(threshold: number, actor: TranslationActor): Promise<{ hidden: Locale[]; newlyHidden: number }> {
  const minPct = Math.max(1, Math.min(100, Math.trunc(threshold)));
  const stats = await listLanguageStats();
  const newlyHidden = await updatePlatformSetting(HIDDEN_LOCALES_SETTING, (raw) => {
    const next = new Set(parseHiddenLocalesSetting(raw));
    const previous = next.size;
    for (const st of stats) {
      if (st.locale !== DEFAULT_LOCALE && st.percent < minPct) next.add(st.locale);
    }
    return { next: JSON.stringify([...next]), result: next.size - previous };
  });
  const hidden = await refreshHiddenLocalesSnapshot();
  await writeTranslationAudit({
    userId: actor.userId,
    userName: actor.username,
    action: 'locale_hide_incomplete',
    entityId: 'locale:*',
    details: { threshold: minPct, newlyHidden, hiddenCount: hidden.length },
  }).catch(() => {});
  return { hidden, newlyHidden };
}

/** Удаляет только автоматические переводы языка (`updated_by_id IS NULL`), не трогая ручные правки. */
export async function resetAutomaticOverrides(locale: TargetLocale, actor: TranslationActor): Promise<number> {
  const deleted = await deleteAutomaticOverrides(locale);
  await refreshTranslationSnapshot(locale).catch(() => {});
  await writeTranslationAudit({
    userId: actor.userId,
    userName: actor.username,
    action: 'auto_rows_reset',
    entityId: `${locale}:*`,
    details: { locale, deleted },
  }).catch(() => {});
  return deleted;
}

/** Экспорт всех строк языка в JSON (для внешнего переводчика-носителя). */
export async function exportLocaleEntries(locale: Locale) {
  const base = getBaseCatalog();
  const data = await loadRows([DEFAULT_LOCALE, locale]);
  const ruRows = data.get(DEFAULT_LOCALE);
  const targetRows = data.get(locale);
  const entries = Object.keys(base).sort().map((key) => {
    const ru = effectiveRussian(key, base, ruRows);
    const cell = cellState(locale, key, base, targetRows?.get(key), ru);
    return {
      key,
      section: categoryForKey(key).id,
      ru,
      value: cell.value ?? '',
      manual: cell.manual,
      automatic: cell.automatic,
      stale: cell.stale,
    };
  });
  return { locale, exportedAt: new Date().toISOString(), count: entries.length, entries };
}

/** Импорт переводов из JSON с проверкой ICU-подстановок и защитой ручных правок. */
export async function importLocaleEntries(input: {
  locale: Locale;
  entries: ReadonlyArray<{ key: string; value: string }>;
  overwriteManual?: boolean;
  actor: TranslationActor;
}): Promise<{ imported: number; skipped: number; errors: Array<{ key: string; code: string; expected?: string }> }> {
  const base = getBaseCatalog();
  const validPairs = input.entries.filter((e) => typeof e.key === 'string' && typeof e.value === 'string');
  const keys = validPairs.map((e) => e.key).filter((k) => Object.hasOwn(base, k));
  const existingMap = await loadRowsForKeys([DEFAULT_LOCALE, input.locale], keys);
  const ruRows = existingMap.get(DEFAULT_LOCALE);
  const targetRows = existingMap.get(input.locale);

  let imported = 0;
  let skipped = 0;
  const errors: Array<{ key: string; code: string; expected?: string }> = [];
  const toWrite = new Map<string, { key: string; value: string; sourceRu: string | null }>();

  for (const item of validPairs) {
    if (!Object.hasOwn(base, item.key)) {
      skipped++;
      continue;
    }
    const existing = targetRows?.get(item.key);
    if (!input.overwriteManual && existing && existing.updatedById !== null) {
      skipped++;
      continue;
    }
    if (!item.value.trim()) {
      skipped++;
      continue;
    }
    const baseVal = base[item.key];
    const sourceRu = effectiveRussian(item.key, base, ruRows);
    const check = validateOverride({
      locale: input.locale,
      value: item.value,
      base: baseVal,
      sourceRu: input.locale === DEFAULT_LOCALE ? baseVal : sourceRu,
      keep: true,
    });
    if (!check.ok) {
      if (errors.length < 100) errors.push({ key: item.key, code: check.code, expected: check.expected });
      continue;
    }
    if (check.kind === 'save') {
      if (existing && existing.value === check.value && !toWrite.has(item.key)) {
        skipped++;
        continue;
      }
      toWrite.set(item.key, {
        key: item.key,
        value: check.value,
        sourceRu: input.locale === DEFAULT_LOCALE ? null : sourceRu,
      });
    } else {
      skipped++;
    }
  }

  const batchEntries = [...toWrite.values()];
  if (batchEntries.length > 0) {
    await upsertManualOverridesBulk(input.locale, batchEntries, input.actor.userId);
    imported = batchEntries.length;
  }

  if (imported > 0) {
    await refreshTranslationSnapshot(input.locale).catch(() => {});
    await writeTranslationAudit({
      userId: input.actor.userId,
      userName: input.actor.username,
      action: 'override_import',
      entityId: `${input.locale}:*`,
      details: { locale: input.locale, imported, skipped, errorCount: errors.length },
    }).catch(() => {});
  }
  return { imported, skipped, errors };
}

export const SUPPORTED_LOCALES = LOCALES;
