import { isTargetLocale, type TargetLocale } from '../i18n/locales';
import { MAX_SEARCH_LENGTH } from './search';

export const TRANSLATION_FILTERS = ['all', 'modified', 'untranslated', 'stale'] as const;
export type TranslationFilter = (typeof TRANSLATION_FILTERS)[number];

export const MAX_VIEW_LOCALES = 4;
export const DEFAULT_VIEW_LOCALES: readonly TargetLocale[] = ['en', 'uz'];
export const ALL_SECTIONS = 'all';

export interface TranslationViewState {
  section: string;
  filter: TranslationFilter;
  query: string;
  page: number;
  locales: TargetLocale[];
}

export function isTranslationFilter(value: unknown): value is TranslationFilter {
  return typeof value === 'string' && (TRANSLATION_FILTERS as readonly string[]).includes(value);
}

/** Разбирает список выбранных языков (от 1 до 4 уникальных нерусских). */
export function parseViewLocales(raw: unknown): TargetLocale[] {
  const tokens = Array.isArray(raw)
    ? raw.map(String)
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  const picked: TargetLocale[] = [];
  for (const tok of tokens) {
    const clean = tok.trim();
    if (isTargetLocale(clean) && !picked.includes(clean)) {
      picked.push(clean);
      if (picked.length >= MAX_VIEW_LOCALES) break;
    }
  }
  return picked.length > 0 ? picked : [...DEFAULT_VIEW_LOCALES];
}

export function parseTranslationView(params: Record<string, unknown>): TranslationViewState {
  const rawSection = typeof params.section === 'string' ? params.section.trim() : '';
  const section = rawSection || ALL_SECTIONS;
  const filter = isTranslationFilter(params.filter) ? params.filter : 'all';
  const query = typeof params.q === 'string' ? params.q.slice(0, MAX_SEARCH_LENGTH).trim() : '';
  const rawPage = Number(params.page);
  const page = Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 1;
  const locales = parseViewLocales(params.locales);
  return { section, filter, query, page, locales };
}

export function translationViewSearch(view: Partial<TranslationViewState>): string {
  const sp = new URLSearchParams();
  if (view.section && view.section !== ALL_SECTIONS) sp.set('section', view.section);
  if (view.filter && view.filter !== 'all') sp.set('filter', view.filter);
  if (view.query && view.query.trim()) sp.set('q', view.query.trim().slice(0, MAX_SEARCH_LENGTH));
  if (view.page && view.page > 1) sp.set('page', String(view.page));
  if (view.locales && view.locales.length > 0) sp.set('locales', view.locales.join(','));
  const s = sp.toString();
  return s ? `?${s}` : '';
}

export type CellStateKind = 'untranslated' | 'automatic' | 'modified' | 'stale' | 'default';

export interface CellMeta {
  value: string | null;
  manual: boolean;
  automatic: boolean;
  untranslated: boolean;
  stale: boolean;
  updatedAt: string | null;
}

/**
 * Соответствует фильтру WeSetup:
 * - `modified` — только ручные правки человека (`manual`);
 * - `untranslated` — нет перевода в БД (и в исходнике есть кириллица);
 * - `stale` — русский исходник изменился после сохранения перевода.
 */
export function matchesFilter(cell: CellMeta, filter: TranslationFilter): boolean {
  switch (filter) {
    case 'all': return true;
    case 'modified': return cell.manual;
    case 'untranslated': return cell.untranslated;
    case 'stale': return cell.stale;
  }
}

/** Кандидат на автоперевод: не правился вручную и либо отсутствует, либо авто+устарел. */
export function isAutoCandidate(cell: CellMeta): boolean {
  return !cell.manual && (cell.untranslated || (cell.automatic && cell.stale));
}

export interface TranslationHistoryItem {
  id: number;
  action: 'update' | 'reset';
  locale: string | null;
  key: string | null;
  userId: number | null;
  userName: string | null;
  before: string | null;
  after: string | null;
  automatic: boolean;
  createdAt: string;
}

export function historyItemsFromAudit(rows: ReadonlyArray<{
  id: number;
  user_id: number | null;
  user_name: string | null;
  action: string;
  entity_id: string | null;
  details: string | null;
  created_at: string;
}>): TranslationHistoryItem[] {
  return rows.map((row) => {
    let parsed: Record<string, unknown> = {};
    try {
      if (row.details) parsed = JSON.parse(row.details) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
    const entityParts = (row.entity_id || '').split(':');
    const locale = typeof parsed.locale === 'string' ? parsed.locale : (entityParts[0] || null);
    const key = typeof parsed.key === 'string' ? parsed.key : (entityParts.slice(1).join(':') || null);
    return {
      id: Number(row.id),
      action: row.action.includes('reset') ? 'reset' : 'update',
      locale,
      key,
      userId: row.user_id !== null ? Number(row.user_id) : null,
      userName: row.user_name,
      before: typeof parsed.before === 'string' ? parsed.before : null,
      after: typeof parsed.after === 'string' ? parsed.after : null,
      automatic: Boolean(parsed.automatic),
      createdAt: String(row.created_at),
    };
  });
}
