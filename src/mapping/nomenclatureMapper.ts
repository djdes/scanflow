import Fuse, { IFuseOptions } from 'fuse.js';
import { mappingRepo, NomenclatureMapping } from '../database/repositories/mappingRepo';
import { onecNomenclatureRepo, OnecNomenclatureRow } from '../database/repositories/onecNomenclatureRepo';
import { detectPackFromName } from './packTransform';
import { itemNameKey, extractAttrs, attrsConflict, type ItemAttrs } from './nameKey';
import { rejectionRepo } from '../database/repositories/rejectionRepo';
import { getEngineFlags } from '../services/engineFlags';
import { cleanItemName } from './nameCleaner';
import { logger } from '../utils/logger';
import { makeSupplierKey, supplierMappingRepo } from '../database/repositories/supplierMappingRepo';
import { getOnecUsage, usageSource, type OnecUsage } from '../integration/onecUsage';
import { isSemiFinished, MAG_OWNER, purchaseCardAllowed, purchaseNameAllowed } from './purchaseCatalog';
import { supplyDimensions } from './magSupplies';

export interface MappingResult {
  original_name: string;
  mapped_name: string;
  onec_guid: string | null;
  confidence: number;
  source: 'supplier' | 'learned' | 'onec_exact' | 'onec_token' | 'onec_fuzzy' | 'onec_usage' | 'legacy' | 'none';
  mapping_reason?: string | null;
  confirmed_by_user?: boolean;
  mapping_id: number | null; // id of nomenclature_mappings row if matched
  // Pack transform carried through from the learned mapping (if any).
  // When both are non-null, the watcher rewrites the item:
  //   quantity *= pack_size, unit = pack_unit, price = total / new quantity
  pack_size: number | null;
  pack_unit: string | null;
}

const ONEC_FUSE_OPTIONS: IFuseOptions<OnecNomenclatureRow> = {
  keys: ['name', 'full_name'],
  threshold: 0.4, // Fuse score — best score must be ≤ 0.4, i.e. confidence ≥ 0.6
  includeScore: true,
  minMatchCharLength: 3,
};

// Stage 1.5: fuzzy lookup among previously-saved learned mappings.
// Fuse (char-level) was too strict for long Russian names like
// "Продукт жировой йогуртовый без наполнителя 3кг" vs
// "Продукт жировой йогуртовый 20% ведро 3л" — Fuse score stayed 0.79
// (confidence 0.21) even though these are the same product.
//
// Switched to Jaccard similarity on normalised tokens. Normalisation strips
// weight/volume suffixes and standalone digits, then we split on whitespace
// and dashes and throw away 3-letter stop-words ("для", "без"). Similarity
// is |A∩B| / |A∪B| — the two pairs from the failing case score 0.75 and
// 0.67, both ≥ threshold 0.5.
const LEARNED_TOKEN_MIN_SIMILARITY = 0.5;
const LEARNED_STOPWORDS = new Set([
  'для', 'без', 'из', 'от', 'при', 'на', 'по', 'со', 'до', 'и', 'в',
  'упак', 'уп', 'шт', 'кг', 'гр', 'мл', 'короб', 'ведро', 'бут', 'пач',
]);

function tokenize(s: string): Set<string> {
  return new Set(
    s.toLowerCase()
      .replace(/[^а-яёa-z0-9%\-\s]/gi, ' ')
      .split(/[\s\-]+/)
      .map(t => t.trim())
      .filter(t => t.length >= 3 && !LEARNED_STOPWORDS.has(t))
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const x of a) if (b.has(x)) intersection++;
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

// Minimum confidence to return a fuzzy match at all (user sees it)
const MIN_FUZZY_CONFIDENCE = 0.6;

// --- Stage 2a: stemmed token-IDF matching against the 1C catalog ---------
//
// Fuse's char-level scoring is poor for Russian: it's defeated by word
// reordering ("Филе грудки куриной" vs "Куриное Филе грудки") and morphology
// ("куриного"/"куриная"/"куриное"), and it produces false positives by latching
// onto a shared common word ("Бедро куриное ЗАМОРОЖЕННОЕ" → "Сердце Говяжье
// ЗАМОРОЖЕННОЕ"). We add a token matcher: light Russian stemming → IDF-weighted
// overlap, so distinctive tokens (анчоус, камбал, шаурм, яйц) dominate and
// generic state words (зам, охлажд, говяж) carry little weight.

// Min asymmetric-overlap score to AUTO-APPLY a token match at ingest. Raised
// from 0.5 → 0.8 (decision 2026-06-09): only confident token matches map
// automatically; weaker ones are left for the editor's catalog picker to
// surface and the user to confirm. Exact (normalized-name) matches bypass this.
const MIN_TOKEN_CONFIDENCE = 0.8;

// Normalize a name to the key used for exact catalog matching: drop parens /
// measures (normalizeName), then case-fold + trim so "Лавровый Лист 50г" and
// catalog "Лавровый лист" collide.
function exactKey(name: string): string {
  return normalizeName(name).toLowerCase().trim();
}

// Inflectional endings stripped to unify morphological variants. Longest first;
// a 4-char stem floor stops over-stemming short roots ("яйцо" stays "яйцо").
const RU_ENDINGS = [
  'ого', 'его', 'ому', 'ему', 'ыми', 'ими', 'ыми', 'ого',
  'ая', 'яя', 'ое', 'ее', 'ые', 'ие', 'ый', 'ий', 'ой', 'ом', 'ем',
  'ах', 'ях', 'ам', 'ям', 'ов', 'ев', 'ью', 'ия', 'ие', 'ья', 'ье', 'ьи',
  'ка', 'ки', 'ку', 'ок',
  'а', 'я', 'о', 'е', 'ы', 'и', 'у', 'ю', 'ь', 'й',
].sort((a, b) => b.length - a.length);

function stemRu(t: string): string {
  for (const e of RU_ENDINGS) {
    if (t.length - e.length >= 4 && t.endsWith(e)) { t = t.slice(0, -e.length); break; }
  }
  // Trim a leftover soft sign so adjective forms collapse together
  // ("говяжья"→"говяжь"→"говяж", matching "говяжий"→"говяж").
  if (t.length >= 5 && t.endsWith('ь')) t = t.slice(0, -1);
  return t;
}

// Mutually-exclusive species — a beef item must never match a pork/chicken one,
// even when the cut ("лопатка") and state ("зам") tokens coincide. Keys are
// stemmed token forms; values are the species class.
const SPECIES = new Map<string, string>([
  ['говяж', 'beef'], ['говядин', 'beef'],
  ['свин', 'pork'], ['свинин', 'pork'],
  ['курин', 'chicken'], ['куриц', 'chicken'], ['кур', 'chicken'],
  ['индейк', 'turkey'], ['индюш', 'turkey'],
  ['баран', 'lamb'], ['ягнятин', 'lamb'],
  ['утк', 'duck'], ['утин', 'duck'],
  ['крол', 'rabbit'], ['индоутк', 'duck'],
  ['телятин', 'veal'], ['теляч', 'veal'],
]);
function speciesOf(tokens: Set<string>): Set<string> {
  const s = new Set<string>();
  for (const t of tokens) { const sp = SPECIES.get(t); if (sp) s.add(sp); }
  return s;
}
function speciesConflict(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  for (const x of a) if (b.has(x)) return false; // share at least one species → ok
  return true; // both name a species, none in common → conflict
}

// Collapse state/temperature word variants so "зам" matches "замороженная" and
// "охл" matches "охлажденное" — this both links abbreviations and disambiguates
// a frozen scan toward the frozen catalog item over the chilled one.
const STATE_MAP = new Map<string, string>([
  ['зам', 'замор'], ['замор', 'замор'], ['заморож', 'замор'], ['заморозк', 'замор'],
  ['заморожен', 'замор'], ['замороженн', 'замор'],
  ['охл', 'охлажд'], ['охлажд', 'охлажд'], ['охлажден', 'охлажд'], ['охлажденн', 'охлажд'],
]);
function canonicalToken(stem: string): string {
  return STATE_MAP.get(stem) ?? stem;
}

// Words whose FOLLOWING token is negated and must be dropped: "без кости"
// (boneless) must not match the "Кости" (bones) product.
const NEGATIONS = new Set(['без', 'не']);

// Order-aware tokenizer: light Russian stemming + negation skip + state-word
// canonicalisation. (Distinct from `tokenize`, which is order-free and feeds the
// learned-mapping Jaccard stage.)
function stemmedTokenSet(s: string): Set<string> {
  const raw = normalizeName(s)
    .toLowerCase()
    .replace(/[^а-яёa-z0-9%\-\s]/gi, ' ')
    .split(/[\s\-]+/)
    .map(t => t.trim())
    .filter(Boolean);
  const out = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i];
    if (NEGATIONS.has(t)) { i++; continue; } // skip the negation AND the negated word
    if (t.length < 3 || LEARNED_STOPWORDS.has(t)) continue;
    if (/^\d+$/.test(t)) continue; // bare numbers ("300", "500") are not identity words
    out.add(canonicalToken(stemRu(t)));
  }
  return out;
}

interface OnecTokenDoc {
  item: OnecNomenclatureRow;
  tokens: Set<string>;
  idfSum: number;
  // The catalog item's single most distinctive token (highest IDF). The scan
  // MUST contain it to match — this is the product's identity word, so it stops
  // "Лопатка говяжья" matching "Печень говяжья" on shared category/state words.
  topToken: string | null;
}

// Minimum confidence to AUTO-SAVE a fuzzy match as a learned mapping.
// Higher than MIN_FUZZY_CONFIDENCE so questionable matches don't pollute
// learned mappings (they would become "exact" 1.0-confidence lookups next time).
// Matches between 0.6 and 0.8 are shown but NOT saved — user can approve manually.
const AUTO_SAVE_CONFIDENCE = 0.8;

/**
 * Strip weight/volume/count suffixes and packaging info from scanned names.
 * "Капуста морская(3кг)" → "Капуста морская"
 * "Батон Нарезной 0,4 кг" → "Батон Нарезной"
 * "Вода 1.5л пэт" → "Вода пэт"  (keeps non-measure words)
 */
export function normalizeName(name: string): string {
  let s = name;
  // Remove ALL content in parentheses: "(помидоры)", "(вес)", "(3кг)" etc.
  s = s.replace(/\s*\([^)]*\)\s*/g, ' ');
  // Remove weight/volume/count anywhere: "5кг", "0,4 кг", "1.5л", "500г", "10шт", "360шт", "50мл"
  s = s.replace(/\d+[.,]?\d*\s*(?:кг|г|гр|л|мл|шт|уп|упак|пач|бут)\.?/gi, '');
  // Remove standalone numbers that look like weight: "5", "1.5", "0,4" (only if surrounded by spaces/edges)
  s = s.replace(/(?:^|\s)\d+[.,]?\d*(?:\s|$)/g, ' ');
  // Remove packaging/brand suffixes: "пэт", "в/у", "б/у", "вбу", "в вакууме"
  s = s.replace(/\b(?:пэт|ПЭТ|в\/у|б\/у|вбу|б\/к|б\/г|в вакууме|с\/м|с\/к|с\/с|в\/к|в\/с)\b/gi, '');
  // Remove trailing dashes with content: "- 5,3 кг"
  s = s.replace(/\s*-\s*[\d.,]+\s*(?:кг|г|л|мл|шт)?\.?\s*/gi, '');
  // Clean up extra spaces
  s = s.replace(/\s{2,}/g, ' ').trim();
  return s;
}

interface LearnedToken {
  row: NomenclatureMapping;
  tokens: Set<string>;
}

/**
 * Построенный индекс каталога ОДНОЙ компании.
 *
 * Раньше эти шесть полей лежали прямо на экземпляре маппера, а экземпляр один на
 * процесс. Это означало, что после первого же запроса каталог одной компании
 * отвечал на запросы всех остальных — фильтрация в SQL такое не ловит, потому что
 * индекс живёт в памяти между запросами.
 */
interface CatalogIndex {
  manualOnly: Set<string>;
  units: Map<string, string | null>;
  onecFuse: Fuse<OnecNomenclatureRow> | null;
  learnedTokens: LearnedToken[] | null;
  onecTokenIndex: OnecTokenDoc[] | null;
  onecIdf: ((token: string) => number) | null;
  onecDf: Map<string, number> | null;
  // exactKey → catalog row, or null when >1 catalog rows share that key (ambiguous).
  onecExactIndex: Map<string, OnecNomenclatureRow | null> | null;
}

function emptyIndex(): CatalogIndex {
  return {
    manualOnly: new Set(),
    units: new Map(),
    onecFuse: null, learnedTokens: null, onecTokenIndex: null,
    onecIdf: null, onecDf: null, onecExactIndex: null,
  };
}

// Каталог 1С бывает крупным, а индексов столько же, сколько активных компаний.
// Держим ограниченное число, вытесняя наименее недавно использованный.
const MAX_CACHED_INDEXES = 8;

export class NomenclatureMapper {
  private indexes = new Map<number, CatalogIndex>();

  private indexFor(ownerUserId: number): CatalogIndex {
    let ix = this.indexes.get(ownerUserId);
    if (!ix) {
      if (this.indexes.size >= MAX_CACHED_INDEXES) {
        // Map хранит ключи в порядке вставки — первый и есть самый давний.
        const oldest = this.indexes.keys().next().value as number | undefined;
        if (oldest !== undefined) this.indexes.delete(oldest);
      }
      ix = emptyIndex();
      this.indexes.set(ownerUserId, ix);
    } else {
      // Освежаем позицию в порядке вставки, чтобы вытеснялся действительно давний.
      this.indexes.delete(ownerUserId);
      this.indexes.set(ownerUserId, ix);
    }
    return ix;
  }

  private async refreshIndex(ownerUserId: number): Promise<void> {
    const ix = this.indexFor(ownerUserId);
    const catalog = await onecNomenclatureRepo.listItems({ ownerUserId, excludeFolders: ownerUserId !== MAG_OWNER });
    const allItems = catalog.filter(it => !it.is_folder);
    ix.onecFuse = new Fuse(allItems, ONEC_FUSE_OPTIONS);
    // Не меняем индексы catalog_idx из промпта и выдачу ручного поиска.
    // В MAG есть и заготовки без пометки в названии, и ПФ вне основной папки.
    if (ownerUserId === MAG_OWNER) {
      ix.units = new Map(allItems.map(it => [it.guid, it.unit]));
      const folders = new Set(catalog.filter(it => it.is_folder && isSemiFinished(it.name)).map(it => it.guid));
      ix.manualOnly = new Set(allItems.filter(it => isSemiFinished(it.name) || isSemiFinished(it.full_name)
        || (it.parent_guid && folders.has(it.parent_guid))).map(it => it.guid));
    }
    const items = allItems.filter(it => !ix.manualOnly.has(it.guid));

    // Build the stemmed-token index + IDF weights over the same catalog.
    const docs = items.map(it => ({
      item: it,
      tokens: stemmedTokenSet(`${it.name} ${it.full_name ?? ''}`),
    }));
    const df = new Map<string, number>();
    for (const d of docs) for (const tk of d.tokens) df.set(tk, (df.get(tk) ?? 0) + 1);
    const N = docs.length || 1;
    // +1 smoothing keeps common tokens positive but small; rare tokens score high.
    const idf = (tk: string): number => Math.log(N / (1 + (df.get(tk) ?? 0))) + 1;
    ix.onecIdf = idf;
    ix.onecDf = df;
    ix.onecTokenIndex = docs.map(d => {
      let idfSum = 0;
      let topToken: string | null = null;
      let topIdf = -1;
      for (const tk of d.tokens) {
        const w = idf(tk);
        idfSum += w;
        // У «Лимоны свежие» отличительное слово — «лимоны», даже если
        // в каталоге много соков и слово «свежие» встречается реже.
        if (ownerUserId === MAG_OWNER && tk === 'свеж' && d.tokens.size > 1) continue;
        if (w > topIdf) { topIdf = w; topToken = tk; }
      }
      return { item: d.item, tokens: d.tokens, idfSum, topToken };
    });

    // Exact normalized-name index. A key shared by >1 distinct rows is marked
    // ambiguous (null) so we never pick arbitrarily.
    const exact = new Map<string, OnecNomenclatureRow | null>();
    const addExact = (key: string, row: OnecNomenclatureRow): void => {
      if (!key) return;
      if (exact.has(key)) {
        const cur = exact.get(key);
        if (cur && cur.guid !== row.guid) exact.set(key, null); // collision → ambiguous
      } else {
        exact.set(key, row);
      }
    };
    for (const it of items) {
      const k1 = exactKey(it.name);
      addExact(k1, it);
      if (it.full_name) {
        const k2 = exactKey(it.full_name);
        if (k2 && k2 !== k1) addExact(k2, it);
      }
    }
    ix.onecExactIndex = exact;

    logger.debug('Nomenclature mapper index refreshed', { ownerUserId, onecItems: items.length });
  }

  private async refreshLearnedIndex(ownerUserId: number): Promise<void> {
    const ix = this.indexFor(ownerUserId);
    // Only rows with a live onec_guid — legacy rows without guid can't help
    // link a new scan to 1С.
    const all = (await mappingRepo.getAll(ownerUserId)).filter(m => m.onec_guid);
    ix.learnedTokens = all.map(row => ({
      row,
      tokens: tokenize(normalizeName(row.scanned_name)),
    }));
    logger.debug('Learned mappings index refreshed', { ownerUserId, learnedCount: all.length });
  }

  private async ensureIndex(ownerUserId: number): Promise<Fuse<OnecNomenclatureRow>> {
    if (!this.indexFor(ownerUserId).onecFuse) {
      await this.refreshIndex(ownerUserId);
    }
    return this.indexFor(ownerUserId).onecFuse!;
  }

  private async ensureLearnedIndex(ownerUserId: number): Promise<LearnedToken[]> {
    if (!this.indexFor(ownerUserId).learnedTokens) {
      await this.refreshLearnedIndex(ownerUserId);
    }
    return this.indexFor(ownerUserId).learnedTokens!;
  }

  /** Без аргумента сбрасывает индексы ВСЕХ компаний (полная пересинхронизация, тесты). */
  invalidateCache(ownerUserId?: number): void {
    if (ownerUserId == null) {
      this.indexes.clear();
      logger.info('Nomenclature mapper cache invalidated (all tenants)');
      return;
    }
    this.indexes.delete(ownerUserId);
    logger.info('Nomenclature mapper cache invalidated', { ownerUserId });
  }

  /**
   * Resolve a scanned item name to a 1C Номенклатура reference.
   * Lookup order:
   *   1. Learned mapping by exact scanned_name → returns onec_guid + name from onec_nomenclature
   *      (or legacy mapped_name_1c if the old row has no onec_guid set)
   *   2. Fuzzy search against onec_nomenclature (confidence ≥ 0.7)
   *   3. None
   */
  async mapSupplierOverride(
    scannedName: string,
    ownerUserId: number,
    context?: { supplierInn?: string | null; supplierName?: string | null },
  ): Promise<MappingResult | null> {
    const supplierKey = makeSupplierKey(context?.supplierInn, context?.supplierName);
    if (supplierKey) {
      let supplierMapping = await supplierMappingRepo.get(supplierKey, scannedName, ownerUserId);
      // v2: правило поставщика находится и по другому написанию того же товара.
      if (!supplierMapping && (await getEngineFlags()).mapping_v2) {
        supplierMapping = await supplierMappingRepo.getByNameKey(supplierKey, itemNameKey(scannedName), ownerUserId).catch(() => null);
      }
      if (supplierMapping) {
        const onec = await onecNomenclatureRepo.getByGuid(supplierMapping.onec_guid, ownerUserId);
        const v2 = (await getEngineFlags()).mapping_v2;
        const rejected = v2 ? await rejectionRepo.guidsFor(ownerUserId, itemNameKey(scannedName)) : new Set<string>();
        const conflict = onec && v2 ? attrsConflict(extractAttrs(scannedName), extractAttrs(onec.name)) : null;
        if (onec && !conflict && !rejected.has(onec.guid) && await purchaseCardAllowed(ownerUserId, scannedName, onec)) {
          const global = await mappingRepo.getByScannedName(scannedName, ownerUserId);
          return {
            original_name: scannedName,
            mapped_name: onec.name,
            onec_guid: supplierMapping.onec_guid,
            confidence: 1,
            source: 'supplier',
            mapping_id: null,
            pack_size: global?.pack_size ?? null,
            pack_unit: global?.pack_unit ?? null,
          };
        }
      }
    }
    return null;
  }

  async map(scannedName: string, ownerUserId: number, context?: { supplierInn?: string | null; supplierName?: string | null }): Promise<MappingResult> {
    const ordinary = await this.mapBase(scannedName, ownerUserId, context);
    return this.refineWithUsage(scannedName, ordinary, ownerUserId);
  }

  /** Общая проверка для обычного подбора и выбора ИИ, включая очередь. */
  async refineWithUsage(scannedName: string, ordinary: MappingResult, ownerUserId: number): Promise<MappingResult> {
    // Даже при выключенной статистике 1С проверяем результат ИИ. Смена
    // карточки не должна переносить подсказку фасовки от отвергнутой позиции.
    if (ownerUserId === MAG_OWNER && ordinary.onec_guid) {
      await this.ensureIndex(ownerUserId);
      if (this.indexFor(ownerUserId).manualOnly.has(ordinary.onec_guid)
          || !purchaseNameAllowed(ownerUserId, scannedName, ordinary.mapped_name, this.indexFor(ownerUserId).units.get(ordinary.onec_guid))) {
        ordinary = await this.mapBase(scannedName, ownerUserId);
      }
    }
    const notes: Record<MappingResult['source'], string> = {
      supplier: 'По сохранённому правилу поставщика.', learned: 'По сохранённому сопоставлению.',
      onec_exact: 'По совпадению названия с каталогом 1С.', onec_token: 'По словам и характеристикам товара.',
      onec_fuzzy: 'По сходству названия с каталогом 1С.', onec_usage: 'По частоте использования в 1С.',
      legacy: 'По прежнему сопоставлению без ссылки на позицию 1С.', none: 'Подходящая позиция 1С не найдена.',
    };
    const base = { ...ordinary, mapping_reason: ordinary.mapping_reason ?? notes[ordinary.source] };
    if (ordinary.source === 'supplier') return base;
    const confirmed = await mappingRepo.getConfirmed(scannedName, ownerUserId);
    if (confirmed?.onec_guid) {
      const row = await onecNomenclatureRepo.getByGuid(confirmed.onec_guid, ownerUserId);
      const same = ordinary.onec_guid === row?.guid;
      const rulePack = confirmed.pack_size && confirmed.pack_size > 0 && confirmed.pack_unit;
      if (row && await purchaseCardAllowed(ownerUserId, scannedName, row)) return {
        ...base, mapped_name: row.name, onec_guid: row.guid, confidence: 1, source: 'learned', mapping_id: confirmed.id,
        pack_size: rulePack ? confirmed.pack_size : same ? ordinary.pack_size : null,
        pack_unit: rulePack ? confirmed.pack_unit : same ? ordinary.pack_unit : null,
        mapping_reason: 'По сопоставлению, подтверждённому человеком.',
        confirmed_by_user: true,
      };
    }
    try {
      if (!usageSource(ownerUserId)) return base;
    } catch {
      return { ...base, mapping_reason: `${base.mapping_reason} Статистика 1С недоступна.` };
    }
    const candidates = await this.usageCandidates(scannedName, ownerUserId);
    if (candidates.length < 2) return base;
    const snapshot = await getOnecUsage(ownerUserId, candidates.map(c => c.item.guid));
    if (!snapshot.available) return {
      ...base, mapping_reason: `${base.mapping_reason} Частота в спецификациях и приходах 1С не проверена: статистика 1С недоступна.`,
    };
    const ranked = candidates.map(c => ({ ...c, usage: snapshot.rows.get(c.item.guid.toLowerCase())! }))
      .sort((a, b) => b.usage.specifications - a.usage.specifications || b.usage.receipts - a.usage.receipts);
    const [winner, next] = ranked;
    const plural = (n: number, forms: [string, string, string]) => forms[n % 100 >= 11 && n % 100 <= 14 ? 2 : n % 10 === 1 ? 0 : n % 10 >= 2 && n % 10 <= 4 ? 1 : 2];
    const count = (u: OnecUsage) => `${u.specifications} ${plural(u.specifications, ['спецификация', 'спецификации', 'спецификаций'])}, ${u.receipts} ${plural(u.receipts, ['приходная накладная', 'приходные накладные', 'приходных накладных'])}`;
    const evidence = ranked.slice(0, 10).map(c => `«${c.item.name.slice(0, 300)}»: ${count(c.usage)}`).join('; ');
    const checkedAt = snapshot.checkedAt ? new Date(snapshot.checkedAt).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', hour12: false }) + ' МСК' : 'дата неизвестна';
    const checked = ` Проверка 1С: ${checkedAt}. Сравнено позиций: ${ranked.length}.${ranked.length > 10 ? ' Показаны первые 10 по частоте.' : ''} ${evidence}.`;
    if (!winner || !next || (winner.usage.specifications === next.usage.specifications && winner.usage.receipts === next.usage.receipts)) {
      return { ...base, mapping_reason: `${base.mapping_reason} Частота не различает подходящие варианты.${checked}` };
    }
    const changed = ordinary.onec_guid !== winner.item.guid;
    return {
      ...base, mapped_name: winner.item.name, onec_guid: winner.item.guid,
      confidence: Math.min(0.95, winner.score), source: 'onec_usage', mapping_id: null,
      pack_size: changed ? null : ordinary.pack_size, pack_unit: changed ? null : ordinary.pack_unit,
      mapping_reason: `Выбрано по ${winner.usage.specifications > next.usage.specifications ? 'частоте в спецификациях' : 'частоте в приходных накладных при равной частоте в спецификациях'} 1С: ${count(winner.usage)}.${checked}`,
    };
  }

  /** Популярность не превращает блюдо «с беконом» в ингредиент «бекон». */
  private async usageCandidates(name: string, ownerUserId: number): Promise<Array<{ item: OnecNomenclatureRow; score: number }>> {
    await this.ensureIndex(ownerUserId);
    const ix = this.indexFor(ownerUserId);
    if (!ix.onecTokenIndex || !ix.onecIdf) return [];
    const tokens = stemmedTokenSet(name);
    const identityTokens = [...tokens].filter(t => !SPECIES.has(t) && !['замор', 'охлажд'].includes(t));
    const identity = identityTokens.sort((a, b) => ix.onecIdf!(b) - ix.onecIdf!(a))[0];
    if (!identity) return [];
    const attrs = extractAttrs(name);
    const rejected = await rejectionRepo.guidsFor(ownerUserId, itemNameKey(name));
    const sum = [...tokens].reduce((n, t) => n + ix.onecIdf!(t), 0);
    const out: Array<{ item: OnecNomenclatureRow; score: number }> = [];
    for (const doc of ix.onecTokenIndex) {
      if (!doc.tokens.has(identity) || rejected.has(doc.item.guid)) continue;
      if (!purchaseNameAllowed(ownerUserId, name, doc.item.name, doc.item.unit)) continue;
      if (speciesConflict(speciesOf(tokens), speciesOf(doc.tokens)) || attrsConflict(attrs, extractAttrs(doc.item.name))) continue;
      if ((tokens.has('замор') && doc.tokens.has('охлажд')) || (tokens.has('охлажд') && doc.tokens.has('замор'))) continue;
      const head = [...stemmedTokenSet(doc.item.name)].find(t => !SPECIES.has(t) && !['замор', 'охлажд'].includes(t));
      if (head !== identity && !(doc.topToken && tokens.has(doc.topToken))) continue;
      const shared = [...tokens].filter(t => doc.tokens.has(t)).reduce((n, t) => n + ix.onecIdf!(t), 0);
      const score = shared / (sum || 1);
      if (score >= MIN_TOKEN_CONFIDENCE) out.push({ item: doc.item, score });
    }
    // Не обрезаем варианты: иначе «популярнейший» мог остаться за лимитом поиска.
    // MCP-клиент разбивает все подходящие GUID на ограниченные пакеты.
    return out;
  }

  private async mapBase(scannedName: string, ownerUserId: number, context?: { supplierInn?: string | null; supplierName?: string | null }): Promise<MappingResult> {
    // Индекс каталога — строго этой компании. Держим ссылку локально: все
    // обращения ниже идут через неё, а не через поля экземпляра.
    const ix = this.indexFor(ownerUserId);
    const cleanName = normalizeName(scannedName);

    // Supplier-specific corrections outrank both the global learning table and
    // Claude catalog picks. The caller can query this method separately when it
    // already has an LLM pick, avoiding a full fuzzy search.
    const supplierOverride = await this.mapSupplierOverride(scannedName, ownerUserId, context);
    if (supplierOverride) return supplierOverride;

    // Пакет v2 (mapping_v2): ключ товара, «не это» и жёсткие атрибуты.
    const v2 = (await getEngineFlags()).mapping_v2;
    const nameKey = v2 ? itemNameKey(scannedName) : '';
    const rejected = v2 ? await rejectionRepo.guidsFor(ownerUserId, nameKey) : new Set<string>();
    const scanAttrs: ItemAttrs | null = v2 ? extractAttrs(scannedName) : null;
    // Кандидат из каталога годится, если его не отклоняли для этого товара и
    // объём/размер/жирность/артикул не противоречат названию из накладной.
    const candidateOk = (guid: string | null | undefined, catalogName: string): boolean => {
      if (guid && ix.manualOnly.has(guid)) return false;
      if (!purchaseNameAllowed(ownerUserId, scannedName, catalogName, guid ? ix.units.get(guid) : null)) return false;
      if (!v2) return true;
      if (guid && rejected.has(guid)) return false;
      return !attrsConflict(scanAttrs as ItemAttrs, extractAttrs(catalogName));
    };

    // 1. Learned mapping (try original first, then cleaned; v2 — и по ключу товара)
    let learned = (await mappingRepo.getByScannedName(scannedName, ownerUserId))
      || (cleanName !== scannedName ? (await mappingRepo.getByScannedName(cleanName, ownerUserId)) : null);
    if (v2 && learned?.onec_guid && rejected.has(learned.onec_guid)) learned = undefined;
    if (v2 && !learned && nameKey) {
      const byKey = await mappingRepo.getByNameKey(nameKey, ownerUserId);
      if (byKey?.onec_guid && !rejected.has(byKey.onec_guid)) learned = byKey;
    }
    if (learned) {
      if (learned.onec_guid) {
        const onec = await onecNomenclatureRepo.getByGuid(learned.onec_guid, ownerUserId);
        if (onec && (learned.confirmed_at || candidateOk(onec.guid, onec.name))
            && await purchaseCardAllowed(ownerUserId, scannedName, onec)) {
          if (v2) void mappingRepo.touchUsage(learned.id, context?.supplierName ?? null).catch(() => {});
          return {
            original_name: scannedName,
            mapped_name: onec.name,
            onec_guid: learned.onec_guid,
            confidence: 1.0,
            source: 'learned',
            mapping_id: learned.id,
            pack_size: learned.pack_size,
            pack_unit: learned.pack_unit,
          };
        }
        // Старое автоматическое правило может указывать как на удалённую,
        // так и на противоречащую товару позицию. Ищем заново в обоих случаях.
        logger.warn('Learned mapping is missing or conflicts with scanned attributes — searching catalog', {
          scannedName,
          onec_guid: learned.onec_guid,
          mapping_id: learned.id,
        });
        // intentional fallthrough — do not return here
      } else if (purchaseNameAllowed(ownerUserId, scannedName, learned.mapped_name_1c)) {
        // Legacy mapping without onec_guid
        return {
          original_name: scannedName,
          mapped_name: learned.mapped_name_1c,
          onec_guid: null,
          confidence: 0.9,
          source: 'legacy',
          mapping_id: learned.id,
          pack_size: learned.pack_size,
          pack_unit: learned.pack_unit,
        };
      }
    }

    // 1.5 Token-based fuzzy against previously-learned scanned names.
    //
    // The catalog often lacks the exact phrase a supplier writes, but the
    // user has usually already mapped a SIMILAR phrase before. Example:
    //   old scan:   "Продукт жировой для блюд 45%"       → Сыр Моцарелла
    //   new scan:   "Продукт белково-жировой для лепки 45%"
    // Onec fuzzy finds nothing (catalog has no "для лепки"), but the two
    // scans share 3+ content tokens — Jaccard here gets us to Моцарелла.
    //
    // Jaccard is used instead of Fuse because Fuse's char-level scoring
    // stays >0.7 even on pairs like ("…йогуртовый без наполнителя 3кг",
    // "…йогуртовый 20% ведро 3л") that obviously refer to the same item.
    const learnedIdx = await this.ensureLearnedIndex(ownerUserId);
    const incomingTokens = tokenize(cleanName || scannedName);
    if (incomingTokens.size >= 2 && learnedIdx.length > 0) {
      let best: { row: NomenclatureMapping; sim: number } | null = null;
      // v2: порог выше (0,6) — «Масло сливочное 82%» и «Масло подсолнечное 82%»
      // делят половину слов, но это разные товары.
      const minSim = v2 ? Math.max(LEARNED_TOKEN_MIN_SIMILARITY, 0.6) : LEARNED_TOKEN_MIN_SIMILARITY;
      for (const entry of learnedIdx) {
        const sim = jaccard(incomingTokens, entry.tokens);
        if (sim >= minSim && (!best || sim > best.sim)) {
          if (v2 && entry.row.onec_guid && rejected.has(entry.row.onec_guid)) continue;
          best = { row: entry.row, sim };
        }
      }
      if (best && best.row.onec_guid) {
        const onecRaw = await onecNomenclatureRepo.getByGuid(best.row.onec_guid, ownerUserId);
        const onec = onecRaw && candidateOk(onecRaw.guid, onecRaw.name)
          && await purchaseCardAllowed(ownerUserId, scannedName, onecRaw) ? onecRaw : undefined;
        if (onec) {
          logger.info('Mapping via learned-name token fuzzy', {
            scannedName,
            matchedScanName: best.row.scanned_name,
            target: onec.name,
            similarity: best.sim.toFixed(3),
          });
          return {
            original_name: scannedName,
            mapped_name: onec.name,
            onec_guid: best.row.onec_guid,
            confidence: best.sim,
            source: 'learned',
            // Never inherit the OTHER row's mapping_id — it belongs to a
            // different scanned_name and shouldn't be overwritten.
            mapping_id: null,
            // v2: упаковку «соседнего» написания не наследуем — так она
            // протекала на другие размеры («Сметана 3кг» получала 5 кг).
            pack_size: v2 ? null : best.row.pack_size,
            pack_unit: v2 ? null : best.row.pack_unit,
          };
        }
      }
    }

    const fuse = await this.ensureIndex(ownerUserId);
    const searchTerm = cleanName || scannedName;

    // У фасовочных пакетов MAG размер в 1С записан через «/», на счёте через «*».
    if (ownerUserId === MAG_OWNER && /^\s*фасовка\s/iu.test(scannedName) && supplyDimensions(scannedName)) {
      const matches = ix.onecTokenIndex?.filter(({ item }) =>
        /^фасовка\s/iu.test(item.name) && candidateOk(item.guid, item.name));
      if (matches?.length === 1) {
        const { item } = matches[0];
        return { original_name: scannedName, mapped_name: item.name, onec_guid: item.guid,
          confidence: 1, source: 'onec_exact', mapping_id: null, pack_size: null, pack_unit: null };
      }
    }

    // 1.9. Exact normalized-name match against the catalog. A verbatim catalog
    // name (e.g. "Лист винограда (ведро)") must always map, deterministically,
    // regardless of Fuse/token scoring. Ambiguous keys (null) fall through.
    if (ix.onecExactIndex) {
      const hit = ix.onecExactIndex.get(exactKey(scannedName));
      if (hit && candidateOk(hit.guid, hit.name)) {
        logger.info('Mapping via catalog exact name', { scannedName, target: hit.name });
        return {
          original_name: scannedName,
          mapped_name: hit.name,
          onec_guid: hit.guid,
          confidence: 1.0,
          source: 'onec_exact',
          mapping_id: null,
          pack_size: null,
          pack_unit: null,
        };
      }
    }

    // Shared query analysis for both the token stage and the Fuse guard.
    const qTokens = stemmedTokenSet(searchTerm);
    const qSpecies = speciesOf(qTokens);
    // The scan's IDENTITY token = its most distinctive token that (a) is not a
    // species word and (b) actually exists in the catalog. Any accepted match
    // MUST share it — that's what stops "Лопатка говяжья" matching "Говяжий
    // фарш" (both beef, but the identity word "лопатка" is absent from фарш).
    // Catalog-absent tokens (потрошеная, пряного) are skipped — they can never
    // be shared and must not become an impossible requirement.
    let qIdentity: string | null = null;
    if (ix.onecIdf && ix.onecDf) {
      let bestIdf = -1;
      for (const tk of qTokens) {
        if (SPECIES.has(tk)) continue;
        if ((ix.onecDf.get(tk) ?? 0) === 0) continue;
        const w = ix.onecIdf(tk);
        if (w > bestIdf) { bestIdf = w; qIdentity = tk; }
      }
    }

    // 2a. Stemmed token-IDF match against the catalog. Runs BEFORE Fuse because
    // it handles Russian word-order/morphology and resists common-word false
    // positives. Score = asymmetric IDF overlap (best of query-coverage and
    // catalog-coverage), so a short catalog name fully contained in a verbose
    // scan ("Анчоусы" ⊂ "Анчоусы Пряного Посола") still scores ~1.
    if (qIdentity && ix.onecTokenIndex && ix.onecTokenIndex.length > 0 && ix.onecIdf) {
      let qSum = 0;
      for (const tk of qTokens) qSum += ix.onecIdf(tk);
      if (qTokens.size > 0 && qSum > 0) {
        let best: { item: OnecNomenclatureRow; score: number } | null = null;
        for (const doc of ix.onecTokenIndex) {
          // The scan's identity word must be present in the candidate.
          if (!doc.tokens.has(qIdentity)) continue;
          // The candidate's identity word must be present in the scan.
          if (doc.topToken && !qTokens.has(doc.topToken)) continue;
          // Never cross species (beef ≠ pork ≠ chicken …).
          if (speciesConflict(qSpecies, speciesOf(doc.tokens))) continue;
          // v2: отклонённые и противоречащие по атрибутам кандидаты — мимо.
          if (!candidateOk(doc.item.guid, doc.item.name)) continue;
          let shared = 0;
          for (const tk of qTokens) if (doc.tokens.has(tk)) shared += ix.onecIdf(tk);
          if (shared <= 0) continue;
          const score = Math.max(shared / qSum, shared / (doc.idfSum || 1));
          if (!best || score > best.score) best = { item: doc.item, score };
        }
        if (best && best.score >= MIN_TOKEN_CONFIDENCE) {
          logger.info('Mapping via catalog token-IDF', {
            scannedName, target: best.item.name, score: best.score.toFixed(3),
          });
          return {
            original_name: scannedName,
            mapped_name: best.item.name,
            onec_guid: best.item.guid,
            confidence: best.score,
            source: 'onec_token',
            mapping_id: null,
            pack_size: null,
            pack_unit: null,
          };
        }
      }
    }

    // 2. Fuzzy search against onec_nomenclature (use cleaned name)
    const allResults = fuse.search(searchTerm, { limit: v2 ? 8 : 1 });
    // v2: берём первого кандидата, прошедшего «не это» и атрибуты (до v2 — только первого).
    const results = allResults.filter(r => candidateOk(r.item.guid, r.item.name));
    if (results.length > 0 && results[0].score !== undefined) {
      const best = results[0];
      const confidence = 1 - (best.score as number);
      // Validate Fuse's char-level pick with the token stage's structural guards
      // so similarity can't cross species or match a different part/cut
      // ("Лопатка говяжья" → "Говяжий фарш"). Both share "говяж" but the
      // identity word (фарш) is absent from the scan.
      const fuseItemTokens = stemmedTokenSet(`${best.item.name} ${best.item.full_name ?? ''}`);
      let fuseTop: string | null = null, fuseTopIdf = -1;
      if (ix.onecIdf) for (const tk of fuseItemTokens) { const w = ix.onecIdf(tk); if (w > fuseTopIdf) { fuseTopIdf = w; fuseTop = tk; } }
      const fuseIdentityOk = !!qIdentity && fuseItemTokens.has(qIdentity) && (!fuseTop || qTokens.has(fuseTop));
      const fuseSpeciesOk = !speciesConflict(qSpecies, speciesOf(fuseItemTokens));
      if (confidence >= MIN_FUZZY_CONFIDENCE && fuseIdentityOk && fuseSpeciesOk) {
        // Auto-save ONLY if confidence is high enough to avoid polluting
        // learned mappings. Matches in [0.6, 0.8) are returned to the user
        // but not persisted — they need manual confirmation.
        if (confidence >= AUTO_SAVE_CONFIDENCE) {
          try {
            // If the scanned name carries pack info ("Мука 50кг"), persist it on
            // the new mapping so future runs skip the regex fallback.
            // Единицу учёта берём у найденной позиции каталога: в названии может
            // быть сразу несколько чисел («10л/9.6кг»), и запомнить надо то,
            // которое соответствует учёту в 1С.
            // v2: упаковку не сохраняем — пересчёт единиц разбирает название сам
            // (src/mapping/unitConverter.ts), а сохранённая упаковка протекала.
            const detected = v2 ? null : detectPackFromName(scannedName, best.item.unit ?? null);
            const packFields = detected
              ? { pack_size: detected.pack_size, pack_unit: detected.pack_unit }
              : {};
            const sourceField = v2 ? { source: 'fuzzy' } : {};
            const existing = await mappingRepo.getByScannedName(scannedName, ownerUserId);
            if (!existing) {
              await mappingRepo.create({
                scanned_name: scannedName,
                mapped_name_1c: best.item.name,
                onec_guid: best.item.guid,
                ...packFields,
                ...sourceField,
              }, ownerUserId);
            }
            // Also save cleaned name variant if different
            if (cleanName !== scannedName) {
              const existingClean = await mappingRepo.getByScannedName(cleanName, ownerUserId);
              if (!existingClean) {
                // Cleaned name has no pack suffix, so no pack fields here.
                await mappingRepo.create({
                  scanned_name: cleanName,
                  mapped_name_1c: best.item.name,
                  onec_guid: best.item.guid,
                  ...sourceField,
                }, ownerUserId);
              }
            }
          } catch (e) {
            logger.warn('Auto-save mapping failed', { scannedName, error: (e as Error).message });
          }
        }

        return {
          original_name: scannedName,
          mapped_name: best.item.name,
          onec_guid: best.item.guid,
          confidence,
          source: 'onec_fuzzy',
          mapping_id: null,
          pack_size: null,
          pack_unit: null,
        };
      }
    }

    // 3. None — unmatched. Clean the scan name so 1C creates a tidy
    // Справочники.Номенклатура (trims "3-4кг", "d120", "ведро", etc.).
    return {
      original_name: scannedName,
      mapped_name: cleanItemName(scannedName),
      onec_guid: null,
      confidence: 0,
      source: 'none',
      mapping_id: null,
      pack_size: null,
      pack_unit: null,
    };
  }

  async mapAll(names: string[], ownerUserId: number): Promise<MappingResult[]> {
    const results: MappingResult[] = [];
    for (const n of names) {
      results.push(await this.map(n, ownerUserId));
    }
    return results;
  }

  /**
   * Кандидаты для выбора «в один клик» (пакет v2, п.13): топ каталога по
   * нечёткому поиску, без отклонённых для этого товара; у каждого — причина
   * несовпадения атрибутов, если она есть (показываем, но не прячем).
   */
  async getCandidates(scannedName: string, ownerUserId: number, limit = 5): Promise<Array<{ guid: string; name: string; unit: string | null; confidence: number; conflict: string | null }>> {
    const fuse = await this.ensureIndex(ownerUserId);
    const rejected = await rejectionRepo.guidsFor(ownerUserId, itemNameKey(scannedName));
    const scanAttrs = extractAttrs(scannedName);
    const results = fuse.search(normalizeName(scannedName) || scannedName, { limit: limit * 3 });
    const out: Array<{ guid: string; name: string; unit: string | null; confidence: number; conflict: string | null }> = [];
    const confirmed = await mappingRepo.getConfirmed(scannedName, ownerUserId);
    const remembered = confirmed?.onec_guid ? await onecNomenclatureRepo.getByGuid(confirmed.onec_guid, ownerUserId) : null;
    if (remembered) out.push({ guid: remembered.guid, name: remembered.name, unit: remembered.unit, confidence: 1, conflict: null });
    for (const r of results) {
      if (r.item.guid === remembered?.guid) continue;
      if (rejected.has(r.item.guid)) continue;
      // Совсем далёкие варианты («Вкладыш» → «Крышка», 0,22) — не подсказка, а шум.
      if (1 - (r.score ?? 1) < 0.35) continue;
      out.push({
        guid: r.item.guid, name: r.item.name, unit: r.item.unit ?? null,
        confidence: Math.round((1 - (r.score ?? 1)) * 100) / 100,
        conflict: attrsConflict(scanAttrs, extractAttrs(r.item.name)),
      });
      if (out.length >= limit) break;
    }
    // Без противоречий — первыми.
    return out.sort((a, b) => Number(!!a.conflict) - Number(!!b.conflict) || b.confidence - a.confidence).slice(0, Math.max(0, limit));
  }

  async getSuggestions(scannedName: string, ownerUserId: number, limit: number = 5): Promise<Array<{ guid: string; name: string; confidence: number }>> {
    const fuse = await this.ensureIndex(ownerUserId);
    const results = fuse.search(normalizeName(scannedName) || scannedName, { limit });
    const confirmed = await mappingRepo.getConfirmed(scannedName, ownerUserId);
    const remembered = confirmed?.onec_guid ? await onecNomenclatureRepo.getByGuid(confirmed.onec_guid, ownerUserId) : null;
    const ordinary = results.filter(r => r.item.guid !== remembered?.guid).map(r => ({
      guid: r.item.guid,
      name: r.item.name,
      confidence: 1 - (r.score || 1),
    }));
    return [...(remembered ? [{ guid: remembered.guid, name: remembered.name, confidence: 1 }] : []), ...ordinary].slice(0, limit);
  }
}

// Re-export for callers that previously used NomenclatureMapping
export type { NomenclatureMapping };
