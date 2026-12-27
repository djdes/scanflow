import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDb } from '../database/db';
import { DEFAULT_LOCALE, FALLBACK_LOCALE, isLocale, isTargetLocale, LOCALES, TARGET_LOCALES, type Locale } from '../i18n/locales';
import { extractHtmlCatalog, extractSiteHtmlCatalogs } from '../i18n/htmlLocalizer';
import { extractSiteJsCatalogs } from '../i18n/jsExtractor';
import { RU_MESSAGES } from '../i18n/ruMessages';
import { extractVttCatalog } from '../i18n/vtt';
import { resolvePromoCacheDir } from '../seo/promoCache';
import { buildRegionalPageHtml, REGIONAL_PAGES } from '../seo/regionalPages';
import { selectSafeOverrides, type FlatCatalog } from './catalog';

/**
 * Атомарные JSON-снапшоты переводов и скрытых языков в `data/promo-cache/`
 * (0 SELECT на публичных запросах, по аналогии с WeSetup).
 */

export const HIDDEN_LOCALES_SETTING = 'i18n.hidden_locales';
const MERGED_LIMIT = 6;

interface SnapshotFile<T> {
  version: 1;
  generatedAt: string;
  data: T;
}

const mergedCache = new Map<string, { stamp: string; catalog: Record<string, string> }>();
let baseCatalogCache: { publicDir: string; catalog: Record<string, string> } | null = null;

export function getBaseCatalog(publicDir: string = path.resolve(process.cwd(), 'public')): Record<string, string> {
  if (baseCatalogCache && baseCatalogCache.publicDir === publicDir) {
    return baseCatalogCache.catalog;
  }
  const html = extractSiteHtmlCatalogs(publicDir);
  const js = extractSiteJsCatalogs(publicDir);
  const vtt = extractVttCatalog(publicDir);
  const regional: Record<string, string> = {};
  for (const page of REGIONAL_PAGES) {
    Object.assign(regional, extractHtmlCatalog(buildRegionalPageHtml(page), `regional.${page.slug}`));
  }
  const merged = { ...RU_MESSAGES, ...html, ...js, ...vtt, ...regional };
  baseCatalogCache = { publicDir, catalog: merged };
  return merged;
}

export function clearBaseCatalogCache(): void {
  baseCatalogCache = null;
}

export function clearMergedCatalogCache(): void {
  mergedCache.clear();
}

function overridesPath(locale: Locale, cacheDir?: string): string {
  return path.join(cacheDir || resolvePromoCacheDir(), `translation-overrides-${locale}.json`);
}

function hiddenLocalesPath(cacheDir?: string): string {
  return path.join(cacheDir || resolvePromoCacheDir(), 'hidden-locales.json');
}

function statStamp(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${Math.trunc(st.mtimeMs)}:${st.size}`;
  } catch {
    return 'missing';
  }
}

function writeAtomicJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload: SnapshotFile<unknown> = {
    version: 1,
    generatedAt: new Date().toISOString(),
    data,
  };
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function readSnapshotJson<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as SnapshotFile<T>;
    if (!parsed || parsed.version !== 1 || parsed.data === undefined) return fallback;
    return parsed.data;
  } catch {
    return fallback;
  }
}

export function readTranslationOverridesSnapshot(
  locale: Locale,
  cacheDir?: string,
): Record<string, string> {
  const data = readSnapshotJson<unknown>(overridesPath(locale, cacheDir), {});
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

export function writeTranslationOverridesSnapshot(
  locale: Locale,
  overrides: Readonly<Record<string, string>>,
  cacheDir?: string,
): void {
  writeAtomicJson(overridesPath(locale, cacheDir), overrides);
  mergedCache.clear();
}

export function readHiddenLocalesSnapshot(cacheDir?: string): Locale[] {
  const data = readSnapshotJson<unknown>(hiddenLocalesPath(cacheDir), TARGET_LOCALES);
  if (!Array.isArray(data)) return [...TARGET_LOCALES];
  return data.filter((v): v is Locale => isTargetLocale(v));
}

export function writeHiddenLocalesSnapshot(hidden: readonly Locale[], cacheDir?: string): void {
  const clean = [...new Set(hidden.filter((v): v is Locale => isTargetLocale(v)))];
  writeAtomicJson(hiddenLocalesPath(cacheDir), clean);
}

export function hiddenLocalesStamp(cacheDir?: string): string {
  return statStamp(hiddenLocalesPath(cacheDir));
}

export function localeOverridesStamp(locale: Locale, cacheDir?: string): string {
  const fb = FALLBACK_LOCALE[locale];
  const parts = [`ru:${statStamp(overridesPath('ru', cacheDir))}`];
  if (fb !== 'ru' && fb !== locale) parts.push(`${fb}:${statStamp(overridesPath(fb, cacheDir))}`);
  if (locale !== 'ru') parts.push(`${locale}:${statStamp(overridesPath(locale, cacheDir))}`);
  return parts.join('|');
}

export function parseHiddenLocalesSetting(raw: string | null | undefined): Locale[] {
  // До первого решения администратора или автопубликации нет открытых переводов.
  // Явно сохранённый [] по-прежнему означает «показывать все».
  if (!raw) return [...TARGET_LOCALES];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [...TARGET_LOCALES];
    return [...new Set(parsed.filter((v): v is Locale => isTargetLocale(v)))];
  } catch {
    return [...TARGET_LOCALES];
  }
}

/** Пересобирает снимок одного языка из БД. Безопасен при отсутствии данных. */
export async function refreshTranslationSnapshot(locale: Locale, cacheDir?: string): Promise<void> {
  const rows = await getDb()
    .prepare('SELECT msg_key, value FROM translation_overrides WHERE locale = ?')
    .all<{ msg_key: string; value: string }>(locale);
  const map: Record<string, string> = {};
  for (const r of rows) {
    if (typeof r.msg_key === 'string' && typeof r.value === 'string') {
      map[r.msg_key] = r.value;
    }
  }
  writeTranslationOverridesSnapshot(locale, map, cacheDir);
}

/** Пересобирает снимок скрытых языков из `platform_settings`. */
export async function refreshHiddenLocalesSnapshot(cacheDir?: string): Promise<Locale[]> {
  const row = await getDb()
    .prepare('SELECT value FROM platform_settings WHERE setting_key = ?')
    .get<{ value: string }>(HIDDEN_LOCALES_SETTING);
  const hidden = parseHiddenLocalesSetting(row?.value);
  writeHiddenLocalesSnapshot(hidden, cacheDir);
  return hidden;
}

/** Пересобирает все снимки языков и список скрытых языков при старте или ручной актуализации. */
export async function refreshAllTranslationSnapshots(cacheDir?: string): Promise<void> {
  const rows = await getDb()
    .prepare('SELECT locale, msg_key, value FROM translation_overrides')
    .all<{ locale: string; msg_key: string; value: string }>();
  const byLocale = new Map<Locale, Record<string, string>>();
  for (const locale of LOCALES) byLocale.set(locale, {});
  for (const r of rows) {
    if (isLocale(r.locale) && typeof r.msg_key === 'string' && typeof r.value === 'string') {
      byLocale.get(r.locale)![r.msg_key] = r.value;
    }
  }
  for (const [locale, map] of byLocale.entries()) {
    writeTranslationOverridesSnapshot(locale, map, cacheDir);
  }
  await refreshHiddenLocalesSnapshot(cacheDir);
}

/**
 * Возвращает полный словарь для языка (только чтение с диска + LRU на 6 языков).
 * Цепочка: код `ru` → правки `ru` → правки языка-подстраховки (`en` для Европы) → правки `locale`.
 */
export function getMergedCatalog(
  locale: Locale,
  opts: { publicDir?: string; cacheDir?: string; baseCatalog?: FlatCatalog } = {},
): Record<string, string> {
  const cacheDir = opts.cacheDir || resolvePromoCacheDir();
  const stamp = localeOverridesStamp(locale, cacheDir);
  const cacheKey = `${cacheDir}::${locale}`;
  if (!opts.baseCatalog) {
    const cached = mergedCache.get(cacheKey);
    if (cached && cached.stamp === stamp) {
      mergedCache.delete(cacheKey);
      mergedCache.set(cacheKey, cached);
      return cached.catalog;
    }
  }

  const base = opts.baseCatalog ?? getBaseCatalog(opts.publicDir);
  const ruRaw = readTranslationOverridesSnapshot('ru', cacheDir);
  const safeRu = selectSafeOverrides(DEFAULT_LOCALE, base, ruRaw, base);
  const effectiveRu: Record<string, string> = { ...base, ...safeRu };

  if (locale === DEFAULT_LOCALE) {
    if (!opts.baseCatalog) {
      setCachedMerged(cacheKey, stamp, effectiveRu);
    }
    return effectiveRu;
  }

  const merged: Record<string, string> = { ...effectiveRu };
  const fb = FALLBACK_LOCALE[locale];
  if (fb !== DEFAULT_LOCALE && fb !== locale) {
    const fbRaw = readTranslationOverridesSnapshot(fb, cacheDir);
    Object.assign(merged, selectSafeOverrides(fb, base, fbRaw, effectiveRu));
  }
  const ownRaw = readTranslationOverridesSnapshot(locale, cacheDir);
  Object.assign(merged, selectSafeOverrides(locale, base, ownRaw, effectiveRu));

  if (!opts.baseCatalog) {
    setCachedMerged(cacheKey, stamp, merged);
  }
  return merged;
}

function setCachedMerged(key: string, stamp: string, catalog: Record<string, string>): void {
  if (mergedCache.size >= MERGED_LIMIT) {
    const oldest = mergedCache.keys().next().value;
    if (oldest !== undefined) mergedCache.delete(oldest);
  }
  mergedCache.set(key, { stamp, catalog });
}

/** Возвращает только клиентский поднабор строк (`RU_MESSAGES`) для `/api/i18n/bundle` и `SF_I18N_BOOT`. */
export function pickClientMessages(merged: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(RU_MESSAGES)) {
    out[key] = merged[key] ?? RU_MESSAGES[key];
  }
  return out;
}
