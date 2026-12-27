import { getDb } from '../database/db';
import { isTargetLocale, type TargetLocale } from '../i18n/locales';
import { writeTranslationAudit } from './store';

/**
 * Управляемый глоссарий ScanFlow (`translation_glossary`):
 * хранит доменные термины, флаг «не переводить» и эталонные переводы по языкам.
 * Подмешивается в промпт автоперевода и в белый список кириллицы `hasUnexpectedCyrillic`.
 */

export interface GlossaryEntry {
  id: number;
  term: string;
  doNotTranslate: boolean;
  translations: Partial<Record<TargetLocale, string>>;
  note: string | null;
  updatedById: number | null;
  updatedByName: string | null;
  updatedAt: string | null;
  builtIn?: boolean;
}

export interface UpsertGlossaryInput {
  id?: number;
  term: string;
  doNotTranslate?: boolean;
  translations?: Record<string, string>;
  note?: string | null;
}

export const DEFAULT_GLOSSARY_ENTRIES: readonly Omit<GlossaryEntry, 'id' | 'updatedById' | 'updatedByName' | 'updatedAt'>[] = [
  { term: 'ScanFlow', doNotTranslate: true, translations: {}, note: 'Название продукта', builtIn: true },
  { term: '1С:УНФ', doNotTranslate: true, translations: { en: '1C:UNF' }, note: 'Конфигурация 1С', builtIn: true },
  { term: 'ТОРГ-12', doNotTranslate: true, translations: { en: 'TORG-12' }, note: 'Товарная накладная РФ', builtIn: true },
  { term: 'УПД', doNotTranslate: true, translations: { en: 'UPD' }, note: 'Универсальный передаточный документ', builtIn: true },
  { term: 'ЭДО', doNotTranslate: true, translations: { en: 'EDI' }, note: 'Электронный документооборот', builtIn: true },
  { term: 'ИНН', doNotTranslate: true, translations: { en: 'TIN (INN)' }, note: 'Идентификационный номер налогоплательщика', builtIn: true },
  { term: 'НДС', doNotTranslate: false, translations: { en: 'VAT', uz: 'QQS', kk: 'ҚҚС', ky: 'КНС', tg: 'ААИ', de: 'MwSt.', fr: 'TVA', es: 'IVA' }, note: 'Налог на добавленную стоимость', builtIn: true },
  { term: 'СберБизнес', doNotTranslate: true, translations: { en: 'SberBusiness' }, note: 'Интернет-банк для бизнеса', builtIn: true },
  { term: 'Накладная', doNotTranslate: false, translations: { en: 'Invoice', uz: 'Yuk xati', kk: 'Жүкқұжат', ky: 'Коштомо кагаз', tg: 'Борхат', de: 'Lieferschein / Rechnung' }, note: 'Основной документ в ScanFlow', builtIn: true },
  { term: 'Приходная накладная', doNotTranslate: false, translations: { en: 'Goods receipt', uz: 'Kirim yuk xati', kk: 'Кіріс жүкқұжаты', ky: 'Кириш коштомо кагазы', tg: 'Борхати воридотӣ' }, note: 'Документ поступления в 1С', builtIn: true },
  { term: 'Поставщик', doNotTranslate: false, translations: { en: 'Supplier', uz: 'Yetkazib beruvchi', kk: 'Жеткізуші', ky: 'Жеткирүүчү', tg: 'Таъминкунанда' }, note: null, builtIn: true },
  { term: 'Контрагент', doNotTranslate: false, translations: { en: 'Counterparty', uz: 'Kontragent', kk: 'Контрагент', ky: 'Контрагент', tg: 'Контрагент' }, note: null, builtIn: true },
  { term: 'Номенклатура', doNotTranslate: false, translations: { en: 'Product catalog', uz: 'Nomenklatura', kk: 'Номенклатура', ky: 'Номенклатура', tg: 'Номенклатура' }, note: 'Справочник товаров в 1С', builtIn: true },
  { term: 'Платёжное поручение', doNotTranslate: false, translations: { en: 'Payment order', uz: 'To‘lov topshiriqnomasi', kk: 'Төлем тапсырмасы' }, note: null, builtIn: true },
  { term: 'Сверка сумм', doNotTranslate: false, translations: { en: 'Total verification', uz: 'Summalarni solishtirish', kk: 'Сомаларды салыстыру' }, note: null, builtIn: true },
  { term: 'Открытая бета', doNotTranslate: false, translations: { en: 'Open beta', uz: 'Ochiq beta', kk: 'Ашық бета' }, note: null, builtIn: true },
];

interface RawGlossaryRow {
  id: number;
  term: string;
  do_not_translate: number;
  translations_json: string;
  note: string | null;
  updated_by_id: number | null;
  updated_by_name: string | null;
  updated_at: string | Date | null;
}

function parseTranslationsMap(raw: string | Record<string, string> | undefined | null): Partial<Record<TargetLocale, string>> {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out: Partial<Record<TargetLocale, string>> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (isTargetLocale(k) && typeof v === 'string' && v.trim()) {
      out[k] = v.trim().slice(0, 200);
    }
  }
  return out;
}

function mapRow(r: RawGlossaryRow): GlossaryEntry {
  return {
    id: Number(r.id),
    term: String(r.term),
    doNotTranslate: Boolean(r.do_not_translate),
    translations: parseTranslationsMap(r.translations_json),
    note: r.note != null ? String(r.note) : null,
    updatedById: r.updated_by_id != null ? Number(r.updated_by_id) : null,
    updatedByName: r.updated_by_name != null ? String(r.updated_by_name) : null,
    updatedAt: r.updated_at ? (r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at)) : null,
  };
}

let cachedEntries: { expiresAt: number; list: GlossaryEntry[] } | null = null;
const CACHE_TTL_MS = 60_000;

export function clearGlossaryCache(): void {
  cachedEntries = null;
}

/**
 * Возвращает термины глоссария: строки из БД + встроенные по умолчанию,
 * если для термина нет явной записи в БД. Безопасен без БД (в unit-тестах).
 */
export async function listGlossary(opts: { bypassCache?: boolean } = {}): Promise<GlossaryEntry[]> {
  if (!opts.bypassCache && cachedEntries && Date.now() < cachedEntries.expiresAt) {
    return cachedEntries.list;
  }
  let dbRows: GlossaryEntry[] = [];
  try {
    const raw = await getDb()
      .prepare(
        `SELECT id, term, do_not_translate, translations_json, note,
                updated_by_id, updated_by_name, updated_at
           FROM translation_glossary
          ORDER BY term ASC`,
      )
      .all<RawGlossaryRow>();
    dbRows = raw.map(mapRow);
  } catch {
    // Таблица ещё не создана или БД замокана — отдаём встроенный глоссарий.
    dbRows = [];
  }

  const seenLower = new Set(dbRows.map((e) => e.term.toLowerCase()));
  const merged: GlossaryEntry[] = [...dbRows];
  let syntheticId = -1;
  for (const def of DEFAULT_GLOSSARY_ENTRIES) {
    if (seenLower.has(def.term.toLowerCase())) continue;
    merged.push({
      id: syntheticId--,
      term: def.term,
      doNotTranslate: def.doNotTranslate,
      translations: { ...def.translations },
      note: def.note,
      updatedById: null,
      updatedByName: null,
      updatedAt: null,
      builtIn: true,
    });
  }
  merged.sort((a, b) => a.term.localeCompare(b.term, 'ru'));
  cachedEntries = { expiresAt: Date.now() + CACHE_TTL_MS, list: merged };
  return merged;
}

export async function upsertGlossaryTerm(
  input: UpsertGlossaryInput,
  actor: { userId: number; username: string },
): Promise<{ ok: true; entry: GlossaryEntry } | { ok: false; code: 'bad_request' }> {
  const term = typeof input.term === 'string' ? input.term.trim().slice(0, 191) : '';
  if (!term) return { ok: false, code: 'bad_request' };
  const doNotTranslate = Boolean(input.doNotTranslate);
  const translations = parseTranslationsMap(input.translations);
  const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim().slice(0, 500) : null;
  const json = JSON.stringify(translations);

  const db = getDb();
  if (input.id && Number.isInteger(input.id) && input.id > 0) {
    await db
      .prepare(
        `UPDATE translation_glossary
            SET term = ?, do_not_translate = ?, translations_json = ?, note = ?,
                updated_by_id = ?, updated_by_name = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
      )
      .run(term, doNotTranslate ? 1 : 0, json, note, actor.userId, actor.username, input.id);
  } else {
    await db
      .prepare(
        `INSERT INTO translation_glossary
           (term, do_not_translate, translations_json, note, updated_by_id, updated_by_name)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           do_not_translate = VALUES(do_not_translate),
           translations_json = VALUES(translations_json),
           note = VALUES(note),
           updated_by_id = VALUES(updated_by_id),
           updated_by_name = VALUES(updated_by_name),
           updated_at = CURRENT_TIMESTAMP`,
      )
      .run(term, doNotTranslate ? 1 : 0, json, note, actor.userId, actor.username);
  }
  clearGlossaryCache();
  await writeTranslationAudit({
    userId: actor.userId,
    userName: actor.username,
    action: 'glossary_upsert',
    entityId: `glossary:${term}`,
    details: { term, doNotTranslate, translationsCount: Object.keys(translations).length },
  }).catch(() => {});

  const row = await db
    .prepare(
      `SELECT id, term, do_not_translate, translations_json, note,
              updated_by_id, updated_by_name, updated_at
         FROM translation_glossary WHERE term = ? LIMIT 1`,
    )
    .get<RawGlossaryRow>(term);

  const entry: GlossaryEntry = row
    ? mapRow(row)
    : {
        id: input.id && input.id > 0 ? input.id : 1,
        term,
        doNotTranslate,
        translations,
        note,
        updatedById: actor.userId,
        updatedByName: actor.username,
        updatedAt: new Date().toISOString(),
      };
  return { ok: true, entry };
}

export async function deleteGlossaryTerm(
  id: number,
  actor: { userId: number; username: string },
): Promise<{ ok: true; deleted: boolean }> {
  if (!Number.isInteger(id) || id <= 0) return { ok: true, deleted: false };
  const res = await getDb()
    .prepare('DELETE FROM translation_glossary WHERE id = ?')
    .run(id);
  clearGlossaryCache();
  if (res.changes > 0) {
    await writeTranslationAudit({
      userId: actor.userId,
      userName: actor.username,
      action: 'glossary_delete',
      entityId: `glossary:${id}`,
      details: { id },
    }).catch(() => {});
  }
  return { ok: true, deleted: res.changes > 0 };
}

/** Формирует текстовый блок глоссария для system-промпта автоперевода. */
export function formatGlossaryForPrompt(locale: TargetLocale, entries: readonly GlossaryEntry[]): string {
  if (entries.length === 0) return '';
  const lines: string[] = [];
  for (const e of entries) {
    const specific = e.translations[locale];
    if (specific) {
      lines.push(`   - ${e.term} -> ${specific}${e.note ? ` (${e.note})` : ''}`);
    } else if (e.doNotTranslate) {
      lines.push(`   - ${e.term} -> keep verbatim "${e.term}"${e.note ? ` (${e.note})` : ''}`);
    } else if (e.translations.en && locale !== 'en') {
      lines.push(`   - ${e.term} (EN ref: ${e.translations.en})${e.note ? ` — ${e.note}` : ''}`);
    }
  }
  return lines.join('\n');
}

/** Возвращает дополнительные кириллические бренды/термины, допустимые в некириллических локалях. */
export function glossaryAllowedCyrillicTerms(entries: readonly GlossaryEntry[]): string[] {
  const out: string[] = [];
  for (const e of entries) {
    if (e.doNotTranslate && /[А-Яа-яЁё]/.test(e.term)) {
      out.push(e.term);
    }
  }
  return out;
}
