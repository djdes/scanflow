import { INVOICE_VIEW_SQL, REVIEW_REASON_SQL, FAILED_PAYMENT_SQL, type InvoiceListView } from './invoiceListWorkflow';
import { getDb } from '../db';
import {
  normalizeInvoiceNumber,
  extractDigitSequence,
  suppliersMatch,
  canonicalizeSupplierName,
} from '../../utils/invoiceNumber';
import { recomputeMedianForGuids } from '../../pricing/priceStats';
import { deriveVatSum, isStatedVatConsistent } from '../../parser/itemSanitizer';
import { DuplicateItemLike, scoreDuplicate } from '../../duplicate/duplicateScorer';
import { attachNewItems, indexPendingRequests, type NewItemPayload } from '../../services/newItems';
import { newItemRequestRepo } from './newItemRequestRepo';
import { logger } from '../../utils/logger';
import { incompleteInvoiceSql } from '../../ocr/invoiceCompleteness';
import { normalizeBankName } from '../../ocr/supplierBank';
import { normalizePaymentGroup } from '../../ocr/paymentGroup';
import { normalizeInn } from '../../utils/inn';
import { MAG_OWNER } from '../../mapping/purchaseCatalog';
import { magPurchaseIssues, magPurchaseReview } from '../../services/magPurchaseReview';

// Multi-page hold: a freshly-recognized invoice is withheld from /pending for
// this many minutes so a SECOND photographed page still has time to auto-merge
// into it (the merger only sees rows still in status 'processed' — once 1C
// pulls + confirms page 1, its status flips to 'sent_to_1c' and the second page
// can no longer fold in; see findRecentByNumber). 0 disables the hold.
// Tunable via env without redeploy. Context: invoices #424 (ids 143/145) split
// because page 1 reached 1C 33s after upload, before page 2 was even shot.
const MULTIPAGE_HOLD_MINUTES = (() => {
  const n = Number(process.env.ONEC_MULTIPAGE_HOLD_MINUTES);
  return Number.isFinite(n) && n >= 0 ? n : 5;
})();

// A payable invoice with no Sber payment for this many days is "Sber-overdue"
// (alerted once + highlighted in the UI). Env-tunable without a code change.
export const SBER_OVERDUE_DAYS = (() => {
  const n = Number(process.env.SBER_OVERDUE_DAYS);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 14;
})();

// Single source of truth for "no Sber payment in N days". Interpolates only the
// clamped integer `days`; references the bare `invoices` table so it works both
// as a WHERE clause (cron) and as a SELECT expression `(...) AS sber_overdue`
// (list). A 'failed' payment does NOT count as an issued invoice.
function sberOverduePredicate(days: number): string {
  const d = Math.max(1, Math.floor(days));
  return `(
    invoices.supplier_inn IS NOT NULL AND invoices.supplier_inn <> ''
    AND invoices.total_sum > 0
    AND invoices.duplicate_of IS NULL
    AND invoices.status <> 'error'
    AND invoices.paid_externally = 0
    AND invoices.created_at < (NOW() - INTERVAL ${d} DAY)
    AND NOT EXISTS (
      SELECT 1 FROM sber_payments sp
      WHERE sp.invoice_id = invoices.id AND sp.status <> 'failed'
    )
  )`;
}

/**
 * Чек-лист «сверено с фотографией» на реквизитах шапки. Ключ приходит с фронта,
 * поэтому имя колонки берётся ТОЛЬКО отсюда — интерполировать в SQL что-либо из
 * тела запроса нельзя (правило 18 в CLAUDE.md, инцидент с PATCH /api/suppliers).
 */
export const ATTR_COLUMNS = {
  number: 'attr_checked_number',
  date: 'attr_checked_date',
  supplier: 'attr_checked_supplier',
  total: 'attr_checked_total',
  vat: 'attr_checked_vat',
  // Ставка отдельно от суммы: сумма НДС может сойтись с документом и при
  // неверной ставке, поэтому «сумму сверил» ≠ «ставку сверил».
  vat_rate: 'attr_checked_vat_rate',
} as const;

export type AttrKey = keyof typeof ATTR_COLUMNS;

export const ATTR_KEYS = Object.keys(ATTR_COLUMNS) as AttrKey[];

/** Человеческие подписи — для текста ошибки «не сверены: Сумма, НДС». */
export const ATTR_LABELS: Record<AttrKey, string> = {
  number: 'Номер',
  date: 'Дата',
  supplier: 'Поставщик',
  total: 'Сумма',
  vat: 'НДС',
  vat_rate: 'Ставка НДС',
};

/** Поля шапки, правка которых обнуляет соответствующую отметку. */
export const ATTR_FIELD_TO_KEY: Record<string, AttrKey> = {
  invoice_number: 'number',
  invoice_date: 'date',
  supplier: 'supplier',
  total_sum: 'total',
  vat_sum: 'vat',
};

export function isAttrKey(v: unknown): v is AttrKey {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(ATTR_COLUMNS, v);
}

/** Ключи атрибутов, которые ещё не сверены. Пусто = чек-лист закрыт. */
export function uncheckedAttrs(inv: Invoice): AttrKey[] {
  return ATTR_KEYS.filter(k => !inv[ATTR_COLUMNS[k]]);
}

/**
 * Фильтры списка накладных. `q` — общий поиск (номер ИЛИ поставщик ИЛИ ИНН),
 * остальное — пер-колоночные фильтры из строки под шапкой таблицы; все условия
 * складываются через AND.
 */
export type SupplierMatchKind = 'inn' | 'name' | 'manual';

/** Привязка накладной к карточке справочника поставщиков (см. setSupplierLink). */
export interface SupplierLink {
  supplier: string;
  supplier_inn: string;
  match: SupplierMatchKind;
  supplier_inn_ocr: string | null;
  supplier_name_ocr: string | null;
}

export interface ListFilters {
  q?: string;
  from?: string;
  to?: string;
  number?: string;
  supplier?: string;
  sumFrom?: number;
  sumTo?: number;
  /** 'paid' — есть платёж в Сбере или отметка «оплачено вне сервиса»; 'unpaid' — ни того, ни другого. */
  sber?: 'paid' | 'unpaid' | 'settled' | 'draft' | 'missing' | 'failed' | 'due_week' | 'due_overdue';
  view?: InvoiceListView;
}

export interface Invoice {
  id: number;
  file_name: string;
  file_path: string;
  invoice_number: string | null;
  invoice_date: string | null;
  supplier: string | null;
  total_sum: number | null;
  invoice_type: string | null;
  supplier_inn: string | null;
  supplier_kpp: string | null;
  supplier_bik: string | null;
  supplier_bank_name: string | null;
  supplier_account: string | null;
  supplier_corr_account: string | null;
  supplier_address: string | null;
  vat_sum: number | null;
  raw_text: string | null;
  status: string;
  ocr_engine: string | null;
  error_message: string | null;
  created_at: string;
  sent_at: string | null;
  approved_for_1c: number;
  approved_at: string | null;
  onec_pulled_at?: string | null;
  onec_document_ref?: string | null;
  file_hash: string | null;
  items_total_mismatch: number;
  telegram_message_id: number | null;
  duplicate_of: number | null;
  duplicate_score: number | null;
  duplicate_reasons: string | null;
  recognized_at: string | null;   // set by updateStatus('processed') on first recognition, never at create()
  read_at: string | null;          // NULL = непрочитанная; ставится при открытии детали владельцем или кнопкой
  paid_externally: number;         // 1 = оплачено вне сервиса (наличные/своя карта) → вне overdue/обязательств
  pages_confirmed?: number;        // 1 = «все страницы на месте»: проверка полноты по нумерации строк снята (миграция 85)
  // Чек-лист «сверено с фото». Все пять = 1 — только тогда сервер разрешает
  // создать платёж в Сбере. Правка поля обнуляет свою отметку.
  attr_checked_number: number;
  attr_checked_date: number;
  attr_checked_supplier: number;
  attr_checked_total: number;
  attr_checked_vat: number;
  attr_checked_vat_rate: number;
  upload_source: string | null;
  upload_user_agent: string | null;
  // Owning tenant (multi-tenant isolation). NULL = system/owner-owned (watcher,
  // camera, legacy). Always authoritative — isolation is unconditional.
  owner_user_id: number | null;
  // Timestamp the "no Sber payment in N days" alert was sent (once-per-invoice).
  sber_overdue_notified_at: string | null;
  // Откуда взят текущий supplier_inn (см. src/services/supplierMatch.ts):
  // 'inn' — карточка справочника найдена по ИНН с фото; 'name' — ИНН с фото в
  // справочнике нет, карточка подобрана по названию (надо предупредить);
  // 'manual' — пользователь выбрал/подтвердил поставщика сам. NULL — не привязана.
  supplier_match: SupplierMatchKind | null;
  // Что было на фото до привязки по названию/вручную (NULL, если не менялось).
  supplier_inn_ocr: string | null;
  supplier_name_ocr: string | null;
  // Derived (not a column): 1 when this invoice matches the Sber-overdue
  // predicate. Present only on rows returned by queries that SELECT it (getAll,
  // getById). Used to highlight the row in the UI.
  review_reason?: string | null;
  sber_overdue?: number;
  // Derived alongside sber_overdue so the UI displays the configured threshold
  // instead of assuming the default value.
  sber_overdue_days?: number;
}

export interface InvoiceItem {
  id: number;
  invoice_id: number;
  original_name: string;
  payment_group?: string | null;
  mapped_name: string | null;
  quantity: number | null;
  unit: string | null;
  price: number | null;
  total: number | null;
  vat_rate: number | null;
  mapping_confidence: number;
  mapping_reason?: string | null;
  onec_guid: string | null;
  row_no: number | null;
  // 1 when the user manually set mapped_name as the name to create in 1C
  // (unmatched item). Lets the UI mark it and assures it's what 1C will use.
  name_overridden: number;
  // Пакет v2 (миграция 67): значения «как в накладной» и результат пересчёта
  // в единицу 1С. См. src/mapping/unitConverter.ts.
  raw_quantity?: number | null;
  raw_unit?: string | null;
  raw_price?: number | null;
  raw_total?: number | null;
  conv_factor?: number | null;
  conv_note?: string | null;
  conv_source?: string | null;
  qty_flag?: string | null;
  qty_flag_note?: string | null;
  qty_confirmed?: number;
  qty_confirmed_at?: string | null;
  qty_confirmed_by?: number | null;
}

/** Поля результата пересчёта строки (src/services/lineConversion.ts). */
export interface ItemConversionColumns {
  raw_quantity: number | null;
  raw_unit: string | null;
  raw_price: number | null;
  raw_total: number | null;
  conv_factor: number | null;
  conv_note: string | null;
  conv_source: string | null;
  qty_flag: string | null;
  qty_flag_note: string | null;
}

export interface CreateInvoiceData {
  file_name: string;
  file_path: string;
  invoice_number?: string;
  invoice_date?: string;
  supplier?: string;
  invoice_type?: string;
  supplier_inn?: string;
  supplier_kpp?: string;
  supplier_bik?: string;
  supplier_bank_name?: string;
  supplier_account?: string;
  supplier_corr_account?: string;
  supplier_address?: string;
  total_sum?: number;
  vat_sum?: number;
  raw_text?: string;
  ocr_engine?: string;
  file_hash?: string | null;
  upload_source?: string | null;
  upload_user_agent?: string | null;
  owner_user_id?: number | null;
}

// Thrown by invoiceRepo.create() when two uploads race on the same file content.
// Carries the existing invoice row so the caller can reuse it.
export class DuplicateFileHashError extends Error {
  constructor(public existing: Invoice) {
    super(`File hash already registered on invoice ${existing.id}`);
    this.name = 'DuplicateFileHashError';
  }
}

export interface CreateInvoiceItemData {
  invoice_id: number;
  original_name: string;
  payment_group?: string | null;
  mapped_name?: string;
  quantity?: number;
  unit?: string;
  price?: number;
  total?: number;
  vat_rate?: number;
  mapping_confidence?: number;
  mapping_reason?: string | null;
  onec_guid?: string | null;
  row_no?: number | null;
  /** Пакет v2: «как в накладной» + результат пересчёта. Не передано — raw = итоговые значения. */
  conversion?: Partial<ItemConversionColumns> | null;
}

/**
 * Fire-and-forget recompute of median price stats for the given GUIDs.
 * Errors are logged but never re-thrown — the parent invoice write has
 * already committed by the time we get here, and a failed stats refresh
 * must not surface as a user-visible failure.
 */
function triggerStatsRecompute(guids: Array<string | null | undefined>, invoiceId: number | null | undefined): void {
  // Статистика цен пер-тенантная, поэтому владелец резолвится здесь по накладной:
  // тащить его параметром через восемь методов репозитория пришлось бы наружу,
  // до всех их вызывающих. У «ничьей» накладной считать не для кого — выходим,
  // иначе медиана попала бы в чужую компанию.
  if (invoiceId == null) return;
  void (async () => {
    const inv = await invoiceRepo.getById(invoiceId);
    const owner = inv?.owner_user_id ?? null;
    if (owner == null) return;
    await recomputeMedianForGuids(guids, owner);
  })().catch(() => { /* logged inside */ });
}

/** Фильтр «та же компания» для поисков соседних страниц; без владельца — как раньше. */
function ownerScope(ownerUserId: number | null | undefined): { sql: string; params: number[] } {
  return ownerUserId != null ? { sql: '\n       AND owner_user_id = ?', params: [ownerUserId] } : { sql: '', params: [] };
}

/**
 * Окно «загружено рядом по времени» для поиска соседних страниц. Обычно — от NOW().
 * anchor — created_at самой накладной: страницы, ждавшие GPT (waiting_ai), распознаются
 * часы спустя, и окно от NOW() уже не нашло бы соседа, загруженного минутой раньше.
 */
function recentWindow(withinMinutes: number, anchor?: string | null): { sql: string; params: string[] } {
  const mins = Math.max(1, Math.trunc(withinMinutes));
  if (!anchor) return { sql: `created_at > (NOW() - INTERVAL ${mins} MINUTE)`, params: [] };
  return {
    sql: `created_at BETWEEN (CAST(? AS DATETIME) - INTERVAL ${mins} MINUTE) AND (CAST(? AS DATETIME) + INTERVAL ${mins} MINUTE)`,
    params: [anchor, anchor],
  };
}

function invoiceListWhere(status?: string, ownerUserId?: number, opts?: ListFilters) {
    const conds: string[] = [];
    const params: Record<string, unknown> = {};
    if (status) { conds.push('status = :status'); params.status = status; }
    if (ownerUserId != null) { conds.push('owner_user_id = :ownerUserId'); params.ownerUserId = ownerUserId; }
    const q = opts?.q?.trim();
    if (q) {
      conds.push('(invoice_number LIKE :q OR supplier LIKE :q OR supplier_inn LIKE :q)');
      params.q = `%${q}%`;
    }
    // created_at is "YYYY-MM-DD HH:MM:SS" (dateStrings); string-compare against a
    // YYYY-MM-DD bound works. `to` is the EXCLUSIVE upper bound (next day).
    if (opts?.from) { conds.push('created_at >= :from'); params.from = opts.from; }
    if (opts?.to) { conds.push('created_at < :to'); params.to = opts.to; }

    // ── Пер-колоночные фильтры списка накладных ──────────────────────────────
    // Отдельно от общего `q`: тот ищет сразу по номеру/поставщику/ИНН, а эти
    // сужают конкретный столбец и комбинируются через AND.
    const number = opts?.number?.trim();
    if (number) { conds.push('invoice_number LIKE :number'); params.number = `%${number}%`; }
    const supplier = opts?.supplier?.trim();
    if (supplier) { conds.push('supplier LIKE :supplier'); params.supplier = `%${supplier}%`; }
    if (opts?.sumFrom != null) { conds.push('total_sum >= :sumFrom'); params.sumFrom = opts.sumFrom; }
    if (opts?.sumTo != null) { conds.push('total_sum <= :sumTo'); params.sumTo = opts.sumTo; }
    // «Оплачено» = есть неотменённый платёж в Сбере ЛИБО отмечено «оплачено вне
    // сервиса». Предикат про sber_payments намеренно повторяет тот, что внутри
    // sberOverduePredicate (status <> 'failed'): неудавшийся платёж оплатой не
    // считается, иначе накладная выпадала бы и из фильтра, и из overdue-выборки.
    if (opts?.sber === 'paid' || opts?.sber === 'unpaid') {
      const hasPayment = `(invoices.paid_externally = 1 OR EXISTS (
        SELECT 1 FROM sber_payments sp WHERE sp.invoice_id = invoices.id AND sp.status <> 'failed'
      ))`;
      conds.push(opts.sber === 'paid' ? hasPayment : `NOT ${hasPayment}`);
    }
    if (opts?.view) conds.push(INVOICE_VIEW_SQL[opts.view]);
    const paymentFilters: Record<string, string> = {
      settled: `(invoices.paid_externally = 1 OR EXISTS (SELECT 1 FROM sber_payments sp WHERE sp.invoice_id = invoices.id AND sp.status = 'created' AND sp.bank_status = 'IMPLEMENTED'))`,
      draft: `invoices.paid_externally = 0 AND EXISTS (SELECT 1 FROM sber_payments sp WHERE sp.invoice_id = invoices.id AND sp.status = 'created' AND (sp.bank_status IS NULL OR sp.bank_status IN ('CREATED', 'PARTSIGNED')))`,
      missing: INVOICE_VIEW_SQL.payment,
      failed: FAILED_PAYMENT_SQL,
      // Срок оплаты — как в «Операциях → Платежи»: своя дата накладной или дата
      // накладной + отсрочка поставщика (по умолчанию 7 дней). Только без платёжки.
      due_week: `${INVOICE_VIEW_SQL.payment} AND ${PAYMENT_DUE_SQL} BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 7 DAY)`,
      due_overdue: `${INVOICE_VIEW_SQL.payment} AND ${PAYMENT_DUE_SQL} < CURDATE()`,
    };
    if (opts?.sber && paymentFilters[opts.sber]) conds.push(paymentFilters[opts.sber]);
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    return { where, params };
}

/** Срок оплаты накладной (DATE или NULL) — та же формула, что в operationsRepo. */
const PAYMENT_DUE_SQL = `COALESCE(invoices.payment_due_date,
  CASE WHEN invoices.invoice_date REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       THEN DATE_ADD(STR_TO_DATE(invoices.invoice_date, '%Y-%m-%d'), INTERVAL COALESCE((
         SELECT sc.payment_terms_days FROM supplier_cards sc
          WHERE sc.inn = invoices.supplier_inn AND sc.owner_user_id <=> invoices.owner_user_id LIMIT 1), 7) DAY)
       ELSE NULL END)`;

export const invoiceRepo = {
  async create(data: CreateInvoiceData): Promise<Invoice> {
    const db = getDb();
    try {
      const result = await db.prepare(`
        INSERT INTO invoices (file_name, file_path, invoice_number, invoice_date, supplier, invoice_type, supplier_inn, supplier_kpp, supplier_bik, supplier_bank_name, supplier_account, supplier_corr_account, supplier_address, total_sum, vat_sum, raw_text, ocr_engine, file_hash, upload_source, upload_user_agent, owner_user_id)
        VALUES (:file_name, :file_path, :invoice_number, :invoice_date, :supplier, :invoice_type, :supplier_inn, :supplier_kpp, :supplier_bik, :supplier_bank_name, :supplier_account, :supplier_corr_account, :supplier_address, :total_sum, :vat_sum, :raw_text, :ocr_engine, :file_hash, :upload_source, :upload_user_agent, :owner_user_id)
      `).run({
        file_name: data.file_name,
        file_path: data.file_path,
        invoice_number: data.invoice_number ?? null,
        invoice_date: data.invoice_date ?? null,
        supplier: data.supplier ?? null,
        invoice_type: data.invoice_type ?? null,
        supplier_inn: normalizeInn(data.supplier_inn),
        supplier_kpp: data.supplier_kpp ?? null,
        supplier_bik: data.supplier_bik ?? null,
        supplier_bank_name: normalizeBankName(data.supplier_bank_name),
        supplier_account: data.supplier_account ?? null,
        supplier_corr_account: data.supplier_corr_account ?? null,
        supplier_address: data.supplier_address ?? null,
        total_sum: data.total_sum ?? null,
        vat_sum: data.vat_sum ?? null,
        raw_text: data.raw_text ?? null,
        ocr_engine: data.ocr_engine ?? null,
        file_hash: data.file_hash ?? null,
        upload_source: data.upload_source ?? null,
        upload_user_agent: data.upload_user_agent != null ? data.upload_user_agent.slice(0, 512) : null,
        owner_user_id: data.owner_user_id ?? null,
      });
      return (await this.getById(Number(result.lastInsertRowid)))!;
    } catch (err) {
      // Unique constraint on file_hash — triggered when another concurrent
      // upload of the same content beat us to the INSERT. Surface the existing
      // invoice so the caller can reuse it instead of creating a duplicate.
      const e = err as { code?: string; errno?: number; message?: string };
      const isDup =
        e?.code === 'ER_DUP_ENTRY' || e?.errno === 1062 ||
        (e?.message ?? '').includes('Duplicate entry');
      if (data.file_hash && isDup && (e?.message ?? '').toLowerCase().includes('file_hash')) {
        const existing = await this.findByFileHash(data.file_hash, data.owner_user_id ?? null);
        if (existing) throw new DuplicateFileHashError(existing);
      }
      throw err;
    }
  },

  async getById(id: number): Promise<Invoice | undefined> {
    return getDb()
      .prepare(
        `SELECT *, ${sberOverduePredicate(SBER_OVERDUE_DAYS)} AS sber_overdue,
                ${SBER_OVERDUE_DAYS} AS sber_overdue_days
         FROM invoices WHERE id = ?`
      )
      .get<Invoice>(id);
  },

  async getAll(
    status?: string,
    limit: number = 100,
    offset: number = 0,
    ownerUserId?: number,
    opts?: ListFilters,
  ): Promise<Invoice[]> {
    // mysql2's named-placeholder mode (our pool default) can't bind LIMIT/OFFSET
    // as params — server rejects with "Incorrect arguments to mysqld_stmt_execute".
    // Inline the integers after a safe Math.floor/clamp so it's not a literal injection.
    const lim = Math.max(1, Math.min(500, Math.floor(limit)));
    const off = Math.max(0, Math.floor(offset));
    const { where, params } = invoiceListWhere(status, ownerUserId, opts);
    return getDb()
      .prepare(
        `SELECT *, (${REVIEW_REASON_SQL}) AS review_reason, ${sberOverduePredicate(SBER_OVERDUE_DAYS)} AS sber_overdue,
                ${SBER_OVERDUE_DAYS} AS sber_overdue_days
         FROM invoices ${where} ORDER BY created_at DESC, id DESC LIMIT ${lim} OFFSET ${off}`
      )
      .all<Invoice>(params);
  },

  async countList(status?: string, ownerUserId?: number, opts?: ListFilters): Promise<number> {
    const { where, params } = invoiceListWhere(status, ownerUserId, opts);
    const row = await getDb().prepare(`SELECT COUNT(*) AS count FROM invoices ${where}`).get<{ count: number }>(params);
    return Number(row?.count || 0);
  },

  async workflowStats(ownerUserId?: number) {
    const { where, params } = invoiceListWhere(undefined, ownerUserId);
    const row = await getDb().prepare(`SELECT
      COALESCE(SUM(${INVOICE_VIEW_SQL.attention}), 0) AS attention,
      COALESCE(SUM(${INVOICE_VIEW_SQL.ready}), 0) AS ready,
      COALESCE(SUM(${INVOICE_VIEW_SQL.queue}), 0) AS queue,
      COALESCE(SUM(${INVOICE_VIEW_SQL.payment}), 0) AS payment,
      COALESCE(SUM(CASE WHEN ${INVOICE_VIEW_SQL.payment} THEN total_sum ELSE 0 END), 0) AS paymentSum,
      COALESCE(SUM(${INVOICE_VIEW_SQL.unpaid}), 0) AS unpaid,
      COALESCE(SUM(CASE WHEN ${INVOICE_VIEW_SQL.unpaid} THEN total_sum ELSE 0 END), 0) AS unpaidSum
      FROM invoices ${where}`).get<Record<string, number>>(params);
    return Object.fromEntries(Object.entries(row || {}).map(([key, value]) => [key, Number(value)]));
  },

  // Payable invoices past the Sber-overdue threshold that we haven't alerted on
  // yet. Driven by the daily cron; markSberOverdueNotified() stamps each one so
  // the alert fires exactly once.
  async listNewlyOverdueForSber(): Promise<Invoice[]> {
    return getDb()
      .prepare(
        `SELECT * FROM invoices
         WHERE ${sberOverduePredicate(SBER_OVERDUE_DAYS)}
         AND sber_overdue_notified_at IS NULL
         ORDER BY created_at ASC`
      )
      .all<Invoice>();
  },

  /**
   * Поставить/снять одну отметку чек-листа. Имя колонки берётся из ATTR_COLUMNS
   * по валидированному ключу — в SQL ничего из запроса не интерполируется.
   */
  async setAttrChecked(id: number, attr: AttrKey, value: boolean): Promise<void> {
    const col = ATTR_COLUMNS[attr];
    await getDb().prepare(`UPDATE invoices SET ${col} = ? WHERE id = ?`).run(value ? 1 : 0, id);
  },

  /** Общая галочка «все реквизиты сверены» — ставит/снимает все пять разом. */
  async setAllAttrsChecked(id: number, value: boolean): Promise<void> {
    const sets = ATTR_KEYS.map(k => `${ATTR_COLUMNS[k]} = ?`).join(', ');
    await getDb().prepare(`UPDATE invoices SET ${sets} WHERE id = ?`)
      .run(...ATTR_KEYS.map(() => (value ? 1 : 0)), id);
  },

  /**
   * Сброс отметок: перечисленных или всех. Зовётся при правке шапки (сбрасываем
   * только затронутые поля) и при полном перераспознавании (все). Идемпотентен.
   */
  async resetAttrChecks(id: number, attrs?: AttrKey[]): Promise<void> {
    const keys = attrs && attrs.length ? attrs : ATTR_KEYS;
    const sets = keys.map(k => `${ATTR_COLUMNS[k]} = 0`).join(', ');
    await getDb().prepare(`UPDATE invoices SET ${sets} WHERE id = ?`).run(id);
  },

  /**
   * Пузыри накладной по чатам: chat_id → message_id. Telegram адресует
   * сообщение парой (chat_id, message_id), поэтому на каждый чат своя запись —
   * одной колонкой invoices.telegram_message_id несколько чатов не покрыть.
   */
  async getTelegramMessageIds(invoiceId: number): Promise<Map<string, number>> {
    const rows = await getDb()
      .prepare('SELECT chat_id, message_id FROM invoice_telegram_messages WHERE invoice_id = ?')
      .all<{ chat_id: string; message_id: number }>(invoiceId);
    return new Map(rows.map(r => [String(r.chat_id), Number(r.message_id)]));
  },

  /** Запомнить/перезаписать пузырь для конкретного чата (message_id меняется, если старое сообщение удалили). */
  async setTelegramMessageIdForChat(invoiceId: number, chatId: string, messageId: number): Promise<void> {
    await getDb().prepare(
      `INSERT INTO invoice_telegram_messages (invoice_id, chat_id, message_id)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE message_id = VALUES(message_id)`
    ).run(invoiceId, chatId, messageId);
  },

  /**
   * Запомнить, что страница `sourceId` вошла в накладную `targetId`. Пишется
   * ДО удаления временной строки — иначе связь теряется навсегда, и ссылка из
   * бота остаётся мёртвой (инцидент 16.07 с накладной №654).
   */
  async recordMerge(sourceId: number, targetId: number): Promise<void> {
    // Сначала переводим на нового приёмника связи, которые указывали на
    // склеиваемую накладную. Без этого шага они погибли бы вместе с ней по
    // ON DELETE CASCADE: страница A вошла в B, потом B склеили с C — и ссылка
    // на A переставала резолвиться. Заодно цепочки схлопываются в один шаг.
    await getDb()
      .prepare('UPDATE invoice_merges SET target_id = ? WHERE target_id = ?')
      .run(targetId, sourceId);

    await getDb().prepare(
      `INSERT INTO invoice_merges (source_id, target_id) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE target_id = VALUES(target_id)`
    ).run(sourceId, targetId);
  },

  /**
   * Куда в итоге делась удалённая страница. Идём по цепочке: страница могла
   * войти в накладную, которую потом склеили с третьей. Лимит шагов — защита
   * от петли, если данные окажутся кривыми: лучше вернуть null, чем повесить
   * запрос в бесконечном цикле.
   *
   * Если передан `ownerUserId` (в HTTP-контексте), возвращаем приёмник только
   * если он существует и принадлежит этой компании — иначе null (изоляция).
   */
  async resolveMergeTarget(
    sourceId: number,
    ownerUserId?: number | null,
    maxHops = 5,
  ): Promise<number | null> {
    let current = sourceId;
    for (let hop = 0; hop < maxHops; hop++) {
      const row = await getDb()
        .prepare('SELECT target_id FROM invoice_merges WHERE source_id = ?')
        .get<{ target_id: number }>(current);
      if (!row) {
        if (hop === 0) return null;
        break;
      }
      current = row.target_id;
      // Приёмник существует — проверяем владельца (если задан) и возвращаем.
      const exists = await getDb()
        .prepare('SELECT id, owner_user_id FROM invoices WHERE id = ?')
        .get<{ id: number; owner_user_id: number | null }>(current);
      if (exists) {
        if (ownerUserId !== undefined && exists.owner_user_id !== ownerUserId) {
          return null;
        }
        return current;
      }
    }
    return null;
  },

  async markSberOverdueNotified(id: number): Promise<void> {
    await getDb()
      .prepare('UPDATE invoices SET sber_overdue_notified_at = NOW() WHERE id = ?')
      .run(id);
  },

  async getPending(): Promise<Invoice[]> {
    return getDb().prepare(
      `SELECT * FROM invoices
       WHERE approved_for_1c = 1
       AND status IN ('processed', 'parsing', 'ocr_processing')
       AND NOT ${incompleteInvoiceSql()}
       ORDER BY created_at DESC`
    ).all<Invoice>();
  },

  async getPendingWithItems(
    opts: { limit?: number; offset?: number; ownerUserId?: number; supportsSfidRetry?: boolean } = {}
  ): Promise<{ rows: Array<Invoice & { items: InvoiceItem[] }>; total: number }> {
    const db = getDb();
    const limit = Math.max(1, Math.min(500, opts.limit ?? 100));
    const offset = Math.max(0, opts.offset ?? 0);

    // Потеря confirm не доказывает, что в 1С нет прихода. Повтор MAG отдаём
    // только обработке, сериализующей запись по ID, включая ручные запуски.
    // Остальные базы по-прежнему используют свой протокол повтора.
    const RESERVE_MINUTES = 3;
    const retryGuard = opts.supportsSfidRetry ? '' : `AND (owner_user_id IS NULL OR owner_user_id <> ${MAG_OWNER})`;
    // Freshness hold (multi-page window): withhold just-recognized invoices for
    // MULTIPAGE_HOLD_MINUTES so a second page can still auto-merge before 1C
    // pulls page 1. Uses recognized_at (when OCR finished), falling back to
    // created_at for legacy rows. recognized_at sits far in the past for older
    // invoices, so re-approving an old invoice is NOT delayed — only fresh ones.
    const holdClause = MULTIPAGE_HOLD_MINUTES > 0
      ? `AND COALESCE(recognized_at, created_at) <= (NOW() - INTERVAL ${MULTIPAGE_HOLD_MINUTES} MINUTE)`
      : '';
    const ownerClause = opts.ownerUserId != null ? 'AND owner_user_id = ?' : '';
    const ownerParams = opts.ownerUserId != null ? [opts.ownerUserId] : [];
    const pendingWhere =
      `approved_for_1c = 1
       AND status IN ('processed', 'parsing', 'ocr_processing')
       AND NOT ${incompleteInvoiceSql()}
       AND sent_at IS NULL
       AND (onec_pulled_at IS NULL OR (onec_pulled_at < (NOW() - INTERVAL ${RESERVE_MINUTES} MINUTE) ${retryGuard}))
       ${holdClause}
       ${ownerClause}`;

    const totalRow = await db.prepare(
      `SELECT COUNT(*) as c FROM invoices WHERE ${pendingWhere}`
    ).get<{ c: number }>(...ownerParams);
    let total = Number(totalRow?.c ?? 0);
    if (!total) return { rows: [], total };

    // В очереди могут быть старые строки. Отбираем их до LIMIT, чтобы
    // спорная накладная не блокировала выдачу следующей при limit=1.
    const held: number[] = [];
    if (opts.ownerUserId == null || opts.ownerUserId === MAG_OWNER) {
      const mag = await db.prepare(`SELECT id FROM invoices WHERE owner_user_id = ? AND ${pendingWhere}`)
        .all<{ id: number }>(MAG_OWNER, ...ownerParams);
      const issues = await magPurchaseIssues(mag.map(row => row.id), db);
      held.push(...issues.keys());
      total = Math.max(0, total - held.length);
    }

    // limit/offset are sanitized integers above; inline them (mysql2 rejects
    // LIMIT/OFFSET as prepared-statement placeholders on some MySQL builds).
    const candidates = await db.prepare(
      `SELECT id FROM invoices
       WHERE ${pendingWhere} ${held.length ? 'AND id NOT IN (' + held.map(() => '?').join(',') + ')' : ''}
       ORDER BY created_at, id
       LIMIT ${limit} OFFSET ${offset}`
    ).all<{ id: number }>(...ownerParams, ...held);
    if (!candidates.length) return { rows: [], total };

    // Не блокируем весь скан очереди. Повторно проверяем условия под
    // блокировкой конкретных строк, включая отзыв, confirm и чужую выдачу.
    const { invoices, items } = await db.transaction(async tx => {
      const selected = await tx.prepare(
        `SELECT * FROM invoices WHERE id IN (${candidates.map(() => '?').join(',')})
         AND ${pendingWhere} ORDER BY created_at, id FOR UPDATE`
      ).all<Invoice>(...candidates.map(i => i.id), ...ownerParams);
      const issues = await magPurchaseIssues(selected.filter(i => i.owner_user_id === MAG_OWNER).map(i => i.id), tx);
      const locked = selected.filter(i => !issues.has(i.id));
      if (!locked.length) return { invoices: [], items: [] };
      const ids = locked.map(i => i.id);
      const placeholders = ids.map(() => '?').join(',');
      await tx.prepare(
        `UPDATE invoices SET onec_pulled_at = NOW() WHERE id IN (${placeholders})`
      ).run(...ids);
      const lines = await tx.prepare(
        `SELECT * FROM invoice_items WHERE invoice_id IN (${placeholders}) ORDER BY id`
      ).all<InvoiceItem>(...ids);
      return { invoices: locked, items: lines };
    });

    const itemsByInvoice = new Map<number, InvoiceItem[]>();
    for (const item of items) {
      if (!itemsByInvoice.has(item.invoice_id)) itemsByInvoice.set(item.invoice_id, []);
      itemsByInvoice.get(item.invoice_id)!.push(item);
    }

    // «Новые товары» (пакет v2, п.12): строке без позиции 1С, по товару которой
    // компания попросила «Создать в 1С», добавляется new_item {name, unit,
    // parent_guid} — модуль 1С создаст позицию с этой единицей и в этой группе.
    // Один запрос на вызов; остальные строки уходят байт-в-байт как раньше.
    // Сбой здесь не должен останавливать выгрузку в 1С — тогда просто без new_item.
    let newItemIndex = new Map<string, NewItemPayload>();
    const owners = Array.from(new Set(invoices.map(i => i.owner_user_id).filter((o): o is number => o != null)));
    if (owners.length > 0 && items.some(it => !it.onec_guid)) {
      try {
        newItemIndex = indexPendingRequests(await newItemRequestRepo.listPendingForOwners(owners));
      } catch (err) {
        logger.warn('getPendingWithItems: new_item requests unavailable', { error: (err as Error).message });
      }
    }

    return {
      rows: invoices.map(inv => ({
        ...inv,
        items: attachNewItems(itemsByInvoice.get(inv.id) ?? [], inv.owner_user_id, newItemIndex),
      })),
      total: Math.max(invoices.length, total - candidates.length + invoices.length),
    };
  },

  async approveForOneC(id: number): Promise<void> {
    const problem = await magPurchaseReview(id);
    if (problem) throw new Error(problem);
    // Повторное нажатие или согласование не снимает бронь активной загрузки.
    await getDb()
      .prepare(`UPDATE invoices SET approved_for_1c = 1, approved_at = NOW(), onec_status = 'queued',
                onec_error = NULL, onec_updated_at = NOW()
                WHERE id = ? AND approved_for_1c = 0 AND sent_at IS NULL AND status <> 'sent_to_1c'`)
      .run(id);
  },

  async unapproveForOneC(id: number): Promise<boolean> {
    const result = await getDb()
      .prepare(`UPDATE invoices SET approved_for_1c = 0, approved_at = NULL
                WHERE id = ? AND approved_for_1c = 1 AND onec_pulled_at IS NULL AND sent_at IS NULL`)
      .run(id);
    return result.changes === 1;
  },

  /** Distinct supplier spellings with a representative ИНН and invoice count
   *  (most-used spelling first). Backs supplier fuzzy-dedup. */
  // ownerUserId — написания поставщика только своей компании (правило 19).
  async distinctSuppliers(ownerUserId?: number | null): Promise<Array<{ supplier: string; supplier_inn: string | null; count: number }>> {
    const owner = ownerScope(ownerUserId);
    return getDb().prepare(
      `SELECT supplier, MAX(supplier_inn) AS supplier_inn, COUNT(*) AS count
       FROM invoices
       WHERE supplier IS NOT NULL AND supplier <> ''${owner.sql}
       GROUP BY supplier
       ORDER BY count DESC, supplier ASC`
    ).all<{ supplier: string; supplier_inn: string | null; count: number }>(...owner.params);
  },

  /**
   * Resolve a freshly-parsed supplier name to an already-stored canonical
   * spelling so OCR drift ("…ГКОМПАНИЙ" vs "…ГКОМПАНИ") doesn't fork the
   * supplier. Priority: exact ИНН (dominant spelling for that ИНН), then a
   * fuzzy name match ≥ 70%. Never matches across two DIFFERENT non-null ИНН.
   * Returns null when nothing close exists (genuinely new supplier).
   */
  async findCanonicalSupplier(rawName: string, inn: string | null | undefined, ownerUserId?: number | null): Promise<string | null> {
    const db = getDb();
    const innTrim = inn ? String(inn).trim() : '';
    const owner = ownerScope(ownerUserId);
    if (innTrim) {
      const row = await db.prepare(
        `SELECT supplier FROM invoices
         WHERE supplier_inn = ? AND supplier IS NOT NULL AND supplier <> ''${owner.sql}
         GROUP BY supplier ORDER BY COUNT(*) DESC LIMIT 1`
      ).get<{ supplier: string }>(innTrim, ...owner.params);
      if (row?.supplier) return row.supplier;
    }
    const names = await this.distinctSuppliers(ownerUserId);
    let best: { name: string; count: number } | null = null;
    for (const r of names) {
      // Don't merge across distinct legal entities.
      if (innTrim && r.supplier_inn && innTrim !== r.supplier_inn) continue;
      if (suppliersMatch(rawName, r.supplier, 0.70)) {
        if (!best || r.count > best.count) best = { name: r.supplier, count: r.count };
      }
    }
    return best?.name ?? null;
  },

  /** Rewrite every invoice whose supplier is in `fromNames` to `toName` (only this company's when ownerUserId is set). */
  async renameSupplier(fromNames: string[], toName: string, ownerUserId?: number | null): Promise<number> {
    const targets = fromNames.filter(n => n && n !== toName);
    if (targets.length === 0) return 0;
    const placeholders = targets.map(() => '?').join(',');
    const owner = ownerScope(ownerUserId);
    const res = await getDb().prepare(
      `UPDATE invoices SET supplier = ? WHERE supplier IN (${placeholders})${owner.sql}`
    ).run(toName, ...targets, ...owner.params);
    return res.changes;
  },

  async updateFilePath(id: number, filePath: string): Promise<void> {
    await getDb().prepare('UPDATE invoices SET file_path = ? WHERE id = ?').run(filePath, id);
  },

  async updateStatus(id: number, status: string, errorMessage?: string): Promise<void> {
    const db = getDb();
    if (errorMessage) {
      await db.prepare('UPDATE invoices SET status = ?, error_message = ? WHERE id = ?').run(status, errorMessage, id);
    } else if (status === 'processed') {
      // Stamp recognition-finish time the FIRST time the invoice reaches
      // 'processed'. COALESCE preserves the original on later reprocess/rescan,
      // so «Затрачено» (recognized_at − created_at) stays the real OCR time.
      await db.prepare(
        'UPDATE invoices SET status = ?, recognized_at = COALESCE(recognized_at, NOW()) WHERE id = ?'
      ).run(status, id);
    } else {
      await db.prepare('UPDATE invoices SET status = ? WHERE id = ?').run(status, id);
    }
  },

  /**
   * Пометить прочитанной/непрочитанной. read=true ставит read_at=NOW() ТОЛЬКО если
   * он ещё NULL (COALESCE не перетирает исходный момент прочтения при повторных
   * вызовах / авто-пометке из детали). read=false сбрасывает в NULL.
   */
  async setRead(id: number, read: boolean): Promise<void> {
    const sql = read
      ? 'UPDATE invoices SET read_at = COALESCE(read_at, NOW()) WHERE id = ?'
      : 'UPDATE invoices SET read_at = NULL WHERE id = ?';
    await getDb().prepare(sql).run(id);
  },

  /** Пометить/снять «оплачено вне сервиса» — вынимает накладную из overdue/обязательств. */
  async setPaidExternally(id: number, value: boolean): Promise<void> {
    await getDb().prepare('UPDATE invoices SET paid_externally = ? WHERE id = ?').run(value ? 1 : 0, id);
  },

  async updateInvoiceData(id: number, data: Partial<CreateInvoiceData>): Promise<void> {
    const fields: string[] = [];
    const values: Record<string, unknown> = { id };
    // Пустое значение очищает ИНН; нераспознанное «не ИНН» прежний не затирает.
    const supplierInn = data.supplier_inn ? normalizeInn(data.supplier_inn) ?? undefined : data.supplier_inn;

    if (data.invoice_number !== undefined) { fields.push('invoice_number = :invoice_number'); values.invoice_number = data.invoice_number; }
    if (data.invoice_date !== undefined) { fields.push('invoice_date = :invoice_date'); values.invoice_date = data.invoice_date; }
    if (data.supplier !== undefined) { fields.push('supplier = :supplier'); values.supplier = data.supplier; }
    if (data.invoice_type !== undefined) { fields.push('invoice_type = :invoice_type'); values.invoice_type = data.invoice_type; }
    if (supplierInn !== undefined) {
      // supplier_match описывает, откуда взят ТЕКУЩИЙ supplier_inn. Новый ИНН
      // (перераспознавание, ручная правка) делает привязку недействительной.
      // Сбросы стоят ДО присваивания supplier_inn: MySQL вычисляет SET слева
      // направо, и сравнение должно видеть ещё старое значение. Тот же ИНН
      // (форма правки шлёт все поля разом) привязку не трогает.
      fields.push(
        'supplier_match = IF(supplier_inn <=> :supplier_inn, supplier_match, NULL)',
        'supplier_inn_ocr = IF(supplier_inn <=> :supplier_inn, supplier_inn_ocr, NULL)',
        'supplier_name_ocr = IF(supplier_inn <=> :supplier_inn, supplier_name_ocr, NULL)',
        'supplier_inn = :supplier_inn',
      );
      values.supplier_inn = supplierInn;
    }
    if (data.supplier_kpp !== undefined) { fields.push('supplier_kpp = :supplier_kpp'); values.supplier_kpp = data.supplier_kpp; }
    if (data.supplier_bank_name !== undefined) {
      fields.push('supplier_bank_name = :supplier_bank_name');
      values.supplier_bank_name = normalizeBankName(data.supplier_bank_name);
    } else if (data.supplier_bik !== undefined) {
      // При ручной смене БИК не оставляем название прежнего банка.
      fields.push('supplier_bank_name = IF(supplier_bik <=> :supplier_bik, supplier_bank_name, NULL)');
    }
    if (data.supplier_bik !== undefined) { fields.push('supplier_bik = :supplier_bik'); values.supplier_bik = data.supplier_bik; }
    if (data.supplier_account !== undefined) { fields.push('supplier_account = :supplier_account'); values.supplier_account = data.supplier_account; }
    if (data.supplier_corr_account !== undefined) { fields.push('supplier_corr_account = :supplier_corr_account'); values.supplier_corr_account = data.supplier_corr_account; }
    if (data.supplier_address !== undefined) { fields.push('supplier_address = :supplier_address'); values.supplier_address = data.supplier_address; }
    if (data.total_sum !== undefined) { fields.push('total_sum = :total_sum'); values.total_sum = data.total_sum; }
    if (data.vat_sum !== undefined) { fields.push('vat_sum = :vat_sum'); values.vat_sum = data.vat_sum; }
    if (data.raw_text !== undefined) { fields.push('raw_text = :raw_text'); values.raw_text = data.raw_text; }
    if (data.ocr_engine !== undefined) { fields.push('ocr_engine = :ocr_engine'); values.ocr_engine = data.ocr_engine; }

    if (fields.length > 0) {
      await getDb()
        .prepare(`UPDATE invoices SET ${fields.join(', ')} WHERE id = :id`)
        .run(values);
    }
  },

  /** Привязать накладную к карточке справочника (см. src/services/supplierMatch.ts). */
  async setSupplierLink(id: number, link: SupplierLink): Promise<void> {
    await getDb()
      .prepare(`
        UPDATE invoices
           SET supplier = :supplier, supplier_inn = :supplier_inn, supplier_match = :match,
               supplier_inn_ocr = :supplier_inn_ocr, supplier_name_ocr = :supplier_name_ocr
         WHERE id = :id
      `)
      .run({ id, ...link });
  },

  /** Отметить способ привязки, не меняя самих реквизитов (например, 'inn'). */
  async setSupplierMatch(id: number, match: SupplierMatchKind | null): Promise<void> {
    await getDb()
      .prepare('UPDATE invoices SET supplier_match = ?, supplier_inn_ocr = NULL, supplier_name_ocr = NULL WHERE id = ?')
      .run(match, id);
  },

  async markSent(id: number): Promise<void> {
    await getDb()
      .prepare("UPDATE invoices SET status = 'sent_to_1c', sent_at = NOW(), onec_status = 'posted', onec_error = NULL, onec_updated_at = NOW() WHERE id = ?")
      .run(id);
  },

  async addItem(data: CreateInvoiceItemData): Promise<InvoiceItem> {
    const db = getDb();
    const result = await db.prepare(`
      INSERT INTO invoice_items (invoice_id, original_name, payment_group, mapped_name, quantity, unit, price, total, vat_rate, mapping_confidence, onec_guid, row_no,
        raw_quantity, raw_unit, raw_price, raw_total, conv_factor, conv_note, conv_source, qty_flag, qty_flag_note, mapping_reason)
      VALUES (:invoice_id, :original_name, :payment_group, :mapped_name, :quantity, :unit, :price, :total, :vat_rate, :mapping_confidence, :onec_guid, :row_no,
        :raw_quantity, :raw_unit, :raw_price, :raw_total, :conv_factor, :conv_note, :conv_source, :qty_flag, :qty_flag_note, :mapping_reason)
    `).run({
      invoice_id: data.invoice_id,
      original_name: data.original_name,
      payment_group: normalizePaymentGroup(data.payment_group),
      mapped_name: data.mapped_name ?? null,
      quantity: data.quantity ?? null,
      unit: data.unit ?? null,
      price: data.price ?? null,
      total: data.total ?? null,
      vat_rate: data.vat_rate ?? null,
      mapping_confidence: data.mapping_confidence ?? 0,
      mapping_reason: data.mapping_reason ?? null,
      onec_guid: data.onec_guid ?? null,
      row_no: data.row_no ?? null,
      // Без явного пересчёта «как в накладной» = то, что пишем (никаких догадок).
      raw_quantity: data.conversion?.raw_quantity !== undefined ? data.conversion.raw_quantity : (data.quantity ?? null),
      raw_unit: data.conversion?.raw_unit !== undefined ? data.conversion.raw_unit : (data.unit ?? null),
      raw_price: data.conversion?.raw_price !== undefined ? data.conversion.raw_price : (data.price ?? null),
      raw_total: data.conversion?.raw_total !== undefined ? data.conversion.raw_total : (data.total ?? null),
      conv_factor: data.conversion?.conv_factor ?? null,
      conv_note: data.conversion?.conv_note ?? null,
      conv_source: data.conversion?.conv_source ?? null,
      qty_flag: data.conversion?.qty_flag ?? null,
      qty_flag_note: data.conversion?.qty_flag_note ?? null,
    });
    const created = (await db
      .prepare('SELECT * FROM invoice_items WHERE id = ?')
      .get<InvoiceItem>(Number(result.lastInsertRowid)))!;
    triggerStatsRecompute([created.onec_guid], created.invoice_id);
    return created;
  },

  async getItems(invoiceId: number): Promise<InvoiceItem[]> {
    return getDb()
      .prepare('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY id')
      .all<InvoiceItem>(invoiceId);
  },

  async getItemById(id: number): Promise<InvoiceItem | undefined> {
    return getDb()
      .prepare('SELECT * FROM invoice_items WHERE id = ?')
      .get<InvoiceItem>(id);
  },

  async mapItem(itemId: number, onecGuid: string | null, mappedName: string | null): Promise<InvoiceItem | undefined> {
    const db = getDb();
    const prev = await db.prepare('SELECT onec_guid, invoice_id FROM invoice_items WHERE id = ?')
      .get<{ onec_guid: string | null; invoice_id: number }>(itemId);
    // Catalog map (or clear) supersedes any manual name override.
    await db.prepare(
      `UPDATE invoice_items SET qty_confirmed = IF(onec_guid <=> ?, qty_confirmed, 0),
        qty_confirmed_at = IF(onec_guid <=> ?, qty_confirmed_at, NULL), qty_confirmed_by = IF(onec_guid <=> ?, qty_confirmed_by, NULL),
        onec_guid = ?, mapped_name = COALESCE(?, mapped_name), name_overridden = 0, mapping_reason = ? WHERE id = ?`
    ).run(onecGuid, onecGuid, onecGuid, onecGuid, mappedName, onecGuid ? 'Выбрано вручную.' : 'Сопоставление снято вручную.', itemId);
    triggerStatsRecompute([prev?.onec_guid, onecGuid], prev?.invoice_id);
    return db.prepare('SELECT * FROM invoice_items WHERE id = ?').get<InvoiceItem>(itemId);
  },

  async updateItemQuantity(
    itemId: number,
    quantity: number | null,
    unit: string | null,
    price: number | null,
  ): Promise<void> {
    const db = getDb();
    await db.prepare(
      `UPDATE invoice_items SET quantity = ?, unit = ?, price = ?, qty_confirmed = 0, qty_confirmed_at = NULL, qty_confirmed_by = NULL WHERE id = ?`
    ).run(quantity, unit, price, itemId);
    const after = await db.prepare('SELECT onec_guid, invoice_id FROM invoice_items WHERE id = ?')
      .get<{ onec_guid: string | null; invoice_id: number }>(itemId);
    triggerStatsRecompute([after?.onec_guid], after?.invoice_id);
  },

  /**
   * Записать результат пересчёта единиц (итог + «как в накладной» + формула).
   * raw_* пишутся только если переданы — пересчёт существующей строки их не трогает.
   */
  async updateItemConversion(
    itemId: number,
    r: { quantity: number | null; unit: string | null; price: number | null; total?: number | null } & Partial<ItemConversionColumns>,
  ): Promise<void> {
    const sets: string[] = ['quantity = ?', 'unit = ?', 'price = ?', 'qty_confirmed = 0', 'qty_confirmed_at = NULL', 'qty_confirmed_by = NULL'];
    const vals: unknown[] = [r.quantity, r.unit, r.price];
    if (r.total !== undefined) { sets.push('total = ?'); vals.push(r.total); }
    for (const k of ['raw_quantity', 'raw_unit', 'raw_price', 'raw_total', 'conv_factor', 'conv_note', 'conv_source', 'qty_flag', 'qty_flag_note'] as const) {
      if (r[k] !== undefined) { sets.push(`${k} = ?`); vals.push(r[k]); }
    }
    vals.push(itemId);
    const db = getDb();
    await db.prepare(`UPDATE invoice_items SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    const after = await db.prepare('SELECT onec_guid, invoice_id FROM invoice_items WHERE id = ?')
      .get<{ onec_guid: string | null; invoice_id: number }>(itemId);
    triggerStatsRecompute([after?.onec_guid], after?.invoice_id);
  },

  async updateItemFields(
    itemId: number,
    fields: { quantity?: number | null; unit?: string | null; price?: number | null; total?: number | null },
  ): Promise<void> {
    const sets: string[] = [];
    const vals: unknown[] = [];
    if ('quantity' in fields) { sets.push('quantity = ?'); vals.push(fields.quantity); }
    if ('unit' in fields) { sets.push('unit = ?'); vals.push(fields.unit); }
    if ('price' in fields) { sets.push('price = ?'); vals.push(fields.price); }
    if ('total' in fields) { sets.push('total = ?'); vals.push(fields.total); }
    if (sets.length === 0) return;
    sets.push('qty_confirmed = 0', 'qty_confirmed_at = NULL', 'qty_confirmed_by = NULL');
    vals.push(itemId);
    const db = getDb();
    await db.prepare(`UPDATE invoice_items SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    if ('price' in fields || 'unit' in fields) {
      const after = await db.prepare('SELECT onec_guid, invoice_id FROM invoice_items WHERE id = ?')
        .get<{ onec_guid: string | null; invoice_id: number }>(itemId);
      triggerStatsRecompute([after?.onec_guid], after?.invoice_id);
    }
  },

  /** Ставка НДС строки (null — без НДС / не указана). */
  async setItemVatRate(itemId: number, rate: number | null): Promise<void> {
    await getDb().prepare('UPDATE invoice_items SET vat_rate = ? WHERE id = ?').run(rate, itemId);
  },

  /** Одна ставка НДС для всех строк накладной. Возвращает число строк. */
  async setAllItemsVatRate(invoiceId: number, rate: number | null): Promise<number> {
    const r = await getDb().prepare('UPDATE invoice_items SET vat_rate = ? WHERE invoice_id = ?').run(rate, invoiceId);
    return r.changes;
  },

  /** Удалить одну строку (например, «Итого», распознанное как товар). */
  async deleteItem(itemId: number): Promise<void> {
    const db = getDb();
    const prev = await db.prepare('SELECT onec_guid, invoice_id FROM invoice_items WHERE id = ?')
      .get<{ onec_guid: string | null; invoice_id: number }>(itemId);
    await db.prepare('DELETE FROM invoice_items WHERE id = ?').run(itemId);
    if (prev) triggerStatsRecompute([prev.onec_guid], prev.invoice_id);
  },

  async nextRowNo(invoiceId: number): Promise<number> {
    const r = await getDb().prepare('SELECT MAX(row_no) AS m, COUNT(*) AS n FROM invoice_items WHERE invoice_id = ?')
      .get<{ m: number | null; n: number }>(invoiceId);
    return Math.max(Number(r?.m) || 0, Number(r?.n) || 0) + 1;
  },

  async updateItemMapping(itemId: number, onecGuid: string, mappedName: string, confidence: number, reason: string | null = null): Promise<void> {
    const db = getDb();
    const prev = await db.prepare('SELECT onec_guid, invoice_id FROM invoice_items WHERE id = ?')
      .get<{ onec_guid: string | null; invoice_id: number }>(itemId);
    await db.prepare(
      `UPDATE invoice_items SET qty_confirmed = IF(onec_guid <=> ?, qty_confirmed, 0),
        qty_confirmed_at = IF(onec_guid <=> ?, qty_confirmed_at, NULL), qty_confirmed_by = IF(onec_guid <=> ?, qty_confirmed_by, NULL),
        onec_guid = ?, mapped_name = ?, mapping_confidence = ?, name_overridden = 0, mapping_reason = ? WHERE id = ?`
    ).run(onecGuid, onecGuid, onecGuid, onecGuid, mappedName, confidence, reason, itemId);
    triggerStatsRecompute([prev?.onec_guid, onecGuid], prev?.invoice_id);
  },

  /** Уверенность строки (ручной выбор/подтверждение = 1.0). */
  async setItemMappingReason(itemId: number, reason: string | null): Promise<void> {
    await getDb().prepare('UPDATE invoice_items SET mapping_reason = ? WHERE id = ?').run(reason, itemId);
  },

  async setItemConfidence(itemId: number, confidence: number): Promise<void> {
    await getDb().prepare('UPDATE invoice_items SET mapping_confidence = ? WHERE id = ?').run(confidence, itemId);
  },

  async updateItemMappingName(itemId: number, mappedName: string, confidence: number, reason: string | null = null): Promise<void> {
    await getDb().prepare(
      `UPDATE invoice_items SET mapped_name = ?, mapping_confidence = ?, mapping_reason = ? WHERE id = ?`
    ).run(mappedName, confidence, reason, itemId);
  },

  /**
   * User-set name for an UNMATCHED line: this exact text is what 1C will create
   * Номенклатура from (НайтиИлиСоздатьНоменклатуру uses mapped_name). Clears any
   * catalog match (a custom name means "create new, don't use the match") and
   * flags the override so the UI can confirm it visually.
   */
  async setItemCustomName(itemId: number, name: string): Promise<InvoiceItem | undefined> {
    const db = getDb();
    const prev = await db.prepare('SELECT onec_guid, invoice_id FROM invoice_items WHERE id = ?')
      .get<{ onec_guid: string | null; invoice_id: number }>(itemId);
    await db.prepare(
      `UPDATE invoice_items SET mapped_name = ?, onec_guid = NULL, name_overridden = 1, mapping_confidence = 1,
        mapping_reason = 'Название задано вручную.', qty_confirmed = 0, qty_confirmed_at = NULL, qty_confirmed_by = NULL WHERE id = ?`
    ).run(name, itemId);
    triggerStatsRecompute([prev?.onec_guid, null], prev?.invoice_id);
    return db.prepare('SELECT * FROM invoice_items WHERE id = ?').get<InvoiceItem>(itemId);
  },

  /** True when the invoice has at least one item not yet mapped to 1C
   *  (onec_guid IS NULL) — i.e. 1C will create new Номенклатура for it. */
  async hasUnmatchedItems(invoiceId: number): Promise<boolean> {
    const row = await getDb().prepare(
      `SELECT 1 AS x FROM invoice_items WHERE invoice_id = ? AND onec_guid IS NULL LIMIT 1`
    ).get<{ x: number }>(invoiceId);
    return !!row;
  },

  /**
   * Почему накладную надо проверить (`total`, `mapping`, …) или null — то же
   * правило, что у списка и карточек-фильтров (REVIEW_REASON_SQL). Карточке
   * оно нужно, чтобы не предлагать «Отправить в 1С» непроверенной накладной.
   */
  async reviewReason(id: number): Promise<string | null> {
    const row = await getDb().prepare(
      `SELECT (${REVIEW_REASON_SQL}) AS review_reason FROM invoices WHERE invoices.id = ?`,
    ).get<{ review_reason: string | null }>(id);
    return row?.review_reason ?? null;
  },

  async getWithItems(id: number): Promise<(Invoice & { items: Array<InvoiceItem & { median_price: number | null; median_price_unit: string | null; median_samples: number | null }> }) | undefined> {
    const invoice = await this.getById(id);
    if (!invoice) return undefined;
    const items = await getDb().prepare(
      `SELECT ii.*,
              ps.median_price       AS median_price,
              ps.price_unit         AS median_price_unit,
              ps.samples            AS median_samples
       FROM invoice_items ii
       LEFT JOIN nomenclature_price_stat_cards ps
              ON ps.onec_guid = ii.onec_guid AND ps.owner_user_id = ?
       WHERE ii.invoice_id = ?
       ORDER BY ii.id`
    ).all<InvoiceItem & { median_price: number | null; median_price_unit: string | null; median_samples: number | null }>(invoice.owner_user_id, id);
    return { ...invoice, items };
  },

  async findRecentByFileName(fileName: string, withinMinutes: number = 5): Promise<Invoice | undefined> {
    // Dedup ловит ТОЛЬКО реально завершённые накладные.
    return getDb().prepare(
      `SELECT * FROM invoices
       WHERE (file_name = ? OR file_name LIKE ?)
       AND status IN ('processed', 'sent_to_1c', 'duplicate')
       AND created_at > (NOW() - INTERVAL ${withinMinutes} MINUTE)
       ORDER BY created_at DESC LIMIT 1`
    ).get<Invoice>(fileName, `%${fileName}%`);
  },

  async findByFileName(fileName: string): Promise<Invoice | undefined> {
    return getDb().prepare(
      `SELECT * FROM invoices
       WHERE file_name = ? OR file_name LIKE ? OR file_name LIKE ? OR file_name LIKE ?
       ORDER BY created_at DESC
       LIMIT 1`
    ).get<Invoice>(
      fileName,
      `${fileName},%`,
      `%, ${fileName}`,
      `%, ${fileName},%`,
    );
  },

  // Дубликат ищется только среди накладных той же компании (миграция 79):
  // одинаковый файл другой компании — её собственная накладная.
  async findByFileHash(fileHash: string, ownerUserId: number | null): Promise<Invoice | undefined> {
    return getDb().prepare(
      `SELECT * FROM invoices
       WHERE file_hash = ?
       AND owner_user_id <=> ?
       AND status != 'error'
       ORDER BY created_at DESC
       LIMIT 1`
    ).get<Invoice>(fileHash, ownerUserId);
  },

  async setFileHash(id: number, fileHash: string): Promise<void> {
    await getDb().prepare('UPDATE invoices SET file_hash = ? WHERE id = ?').run(fileHash, id);
  },

  async findRecentByFileNamePattern(pattern: string, excludeId: number, withinMinutes: number = 10, ownerUserId?: number | null, anchor?: string | null): Promise<Invoice | undefined> {
    const owner = ownerScope(ownerUserId);
    const win = recentWindow(withinMinutes, anchor);
    return getDb().prepare(
      `SELECT * FROM invoices
       WHERE file_name LIKE ?
       AND id != ?
       AND status != 'error'
       AND ${win.sql}${owner.sql}
       ORDER BY created_at DESC LIMIT 1`
    ).get<Invoice>(pattern, excludeId, ...win.params, ...owner.params);
  },

  /**
   * Модель недоступна (лимит подписки, нужен вход, нет связи): накладная ждёт и будет
   * распознана сама (src/services/aiResume.ts). Причина — в error_message для показа.
   */
  async markWaitingAi(id: number, reason: string, filePath?: string | null): Promise<void> {
    if (filePath) {
      await getDb().prepare("UPDATE invoices SET status = 'waiting_ai', error_message = ?, file_path = ? WHERE id = ?").run(reason, filePath, id);
    } else {
      await getDb().prepare("UPDATE invoices SET status = 'waiting_ai', error_message = ? WHERE id = ?").run(reason, id);
    }
  },

  /** Ждущие модель накладные всех компаний — по порядку загрузки. */
  async listWaitingAiIds(limit: number = 200): Promise<number[]> {
    const n = Math.max(1, Math.min(1000, Math.trunc(limit)));
    const rows = await getDb().prepare(`SELECT i.id FROM invoices i WHERE i.status = 'waiting_ai'
      AND NOT EXISTS (SELECT 1 FROM recognition_jobs j WHERE j.state IN ('queued','processing','retry')
        AND (j.invoice_id = i.id OR (j.owner_user_id = i.owner_user_id AND j.file_hash = i.file_hash)))
      ORDER BY i.id LIMIT ${n}`).all<{ id: number }>();
    return rows.map(r => Number(r.id));
  },

  /** Сколько накладных ждёт модель: своей компании или (null) всех. */
  async countWaitingAi(ownerUserId: number | null): Promise<number> {
    const row = ownerUserId != null
      ? await getDb().prepare("SELECT COUNT(*) AS c FROM invoices WHERE status = 'waiting_ai' AND owner_user_id = ?").get<{ c: number }>(ownerUserId)
      : await getDb().prepare("SELECT COUNT(*) AS c FROM invoices WHERE status = 'waiting_ai'").get<{ c: number }>();
    return Number(row?.c ?? 0);
  },

  async clearErrorMessage(id: number): Promise<void> {
    await getDb().prepare('UPDATE invoices SET error_message = NULL WHERE id = ?').run(id);
  },

  /** Сколько накладных сейчас распознаётся (любая компания — память процесса общая). */
  async countRecognizing(withinMinutes: number = 10): Promise<number> {
    const mins = Math.max(1, Math.trunc(withinMinutes));
    const row = await getDb().prepare(
      `SELECT COUNT(*) AS c FROM invoices
       WHERE status IN ('ocr_processing', 'parsing')
       AND created_at > (NOW() - INTERVAL ${mins} MINUTE)`
    ).get<{ c: number }>();
    return Number(row?.c ?? 0);
  },

  // ownerUserId — страницы одной накладной всегда одной компании: без него
  // страница одной компании могла приклеиться к накладной другой (правило 19).
  async findRecentByNumber(invoiceNumber: string, supplier?: string, withinMinutes: number = 10, ownerUserId?: number | null, anchor?: string | null): Promise<Invoice | undefined> {
    const targetNormalized = normalizeInvoiceNumber(invoiceNumber);
    if (!targetNormalized) return undefined;

    const targetDigits = extractDigitSequence(invoiceNumber);

    const owner = ownerScope(ownerUserId);
    const win = recentWindow(withinMinutes, anchor);
    const candidates = await getDb().prepare(
      `SELECT * FROM invoices
       WHERE invoice_number IS NOT NULL AND invoice_number != ''
       AND ${win.sql}
       AND status IN ('processed', 'parsing', 'ocr_processing')${owner.sql}
       ORDER BY created_at DESC`
    ).all<Invoice>(...win.params, ...owner.params);

    for (const candidate of candidates) {
      if (normalizeInvoiceNumber(candidate.invoice_number) !== targetNormalized) continue;
      // An exact (normalized) invoice number within the window is a strong signal
      // these are pages of one invoice. Refuse only when BOTH sides have a
      // supplier that doesn't match — a missing supplier (OCR skips the header on
      // a continuation page, e.g. #190/#191 number 424) must NOT block the merge.
      if (!supplier || !candidate.supplier
          || candidate.supplier === supplier
          || suppliersMatch(supplier, candidate.supplier)) {
        return candidate;
      }
    }

    if (targetDigits.length >= 3) {
      for (const candidate of candidates) {
        const candDigits = extractDigitSequence(candidate.invoice_number);
        if (candDigits !== targetDigits) continue;
        if (supplier && candidate.supplier && suppliersMatch(supplier, candidate.supplier)) {
          return candidate;
        }
      }
    }

    return undefined;
  },

  // Find "sibling" invoices that are almost certainly pages of the SAME invoice
  // that got split into separate rows (auto-merge window expired or the original
  // was already sent). Unlike findRecentByNumber there is NO time window and NO
  // status filter — the split is often discovered long after both rows are
  // 'sent_to_1c'. Signature is intentionally strict (number + supplier + date)
  // so unrelated invoices that merely share a number never surface.
  async findSiblings(id: number): Promise<Array<{
    id: number;
    invoice_number: string | null;
    invoice_date: string | null;
    supplier: string | null;
    total_sum: number | null;
    status: string;
    approved_for_1c: number;
    items_count: number;
  }>> {
    const self = await this.getById(id);
    if (!self || !self.invoice_number) return [];
    const targetNormalized = normalizeInvoiceNumber(self.invoice_number);
    if (!targetNormalized) return [];

    // SQL pre-filter. When the current invoice HAS a date, narrow to candidates
    // with the same date or no date (the date rule allows a date-less sibling).
    // When it has no date, we can't narrow by date — match on number/supplier.
    const dateClause = self.invoice_date
      ? 'AND (invoice_date = :curDate OR invoice_date IS NULL)'
      : '';
    const candidates = await getDb().prepare(
      `SELECT id, invoice_number, invoice_date, supplier, supplier_inn, total_sum, status, approved_for_1c,
              (SELECT COUNT(*) FROM invoice_items ii WHERE ii.invoice_id = i.id) AS items_count
       FROM invoices i
       WHERE invoice_number IS NOT NULL AND invoice_number != ''
         AND duplicate_of IS NULL
         AND id != :id
         AND owner_user_id <=> :owner
         ${dateClause}
       ORDER BY id ASC`
    ).all<{
      id: number; invoice_number: string | null; invoice_date: string | null;
      supplier: string | null; supplier_inn: string | null; total_sum: number | null; status: string;
      approved_for_1c: number; items_count: number;
    }>(self.invoice_date ? { id, owner: self.owner_user_id ?? null, curDate: self.invoice_date } : { id, owner: self.owner_user_id ?? null });

    return candidates.filter((c) =>
      normalizeInvoiceNumber(c.invoice_number) === targetNormalized &&
      (self.supplier_inn && c.supplier_inn
        ? self.supplier_inn === c.supplier_inn
        : suppliersMatch(self.supplier, c.supplier)),
    );
  },

  async findDuplicateOriginal(
    excludeId: number,
    invoiceNumber: string | null,
    supplierInn: string | null,
    supplierName: string | null,
    invoiceDate: string | null,
    totalSum: number | null,
    days: number = 365,
    incomingItems: DuplicateItemLike[] = [],
    bank?: { account?: string | null; bic?: string | null },
  ): Promise<Invoice | undefined> {
    if (!invoiceNumber || !invoiceDate || totalSum == null) return undefined;
    if (!supplierInn && !supplierName) return undefined;

    const targetNormalized = normalizeInvoiceNumber(invoiceNumber);
    if (!targetNormalized) return undefined;

    const incoming = await this.getById(excludeId);
    const ownerUserId = incoming?.owner_user_id ?? null;
    const candidates = await getDb().prepare(
      `SELECT * FROM invoices
       WHERE id != ?
         AND ((? IS NULL AND owner_user_id IS NULL) OR owner_user_id = ?)
         AND duplicate_of IS NULL
         AND status NOT IN ('duplicate', 'failed', 'error')
         AND invoice_number IS NOT NULL
         AND invoice_date IS NOT NULL
         AND total_sum IS NOT NULL
         AND (created_at > (NOW() - INTERVAL ${days} DAY) OR invoice_date = ?)
       ORDER BY (status = 'sent_to_1c') DESC, id ASC`
    ).all<Invoice>(excludeId, ownerUserId, ownerUserId, invoiceDate);

    let best: Invoice | undefined;
    let bestScore = 0;
    for (const candidate of candidates) {
      if (supplierInn && candidate.supplier_inn) {
        if (supplierInn !== candidate.supplier_inn) continue;
      } else if (!supplierName || !candidate.supplier || !suppliersMatch(supplierName, candidate.supplier)) {
        continue;
      }

      const candidateItems = await this.getItems(candidate.id);
      const evidence = scoreDuplicate({
        invoice_number: invoiceNumber,
        invoice_date: invoiceDate,
        supplier: supplierName,
        supplier_inn: supplierInn,
        total_sum: totalSum,
        supplier_account: bank?.account ?? null,
        supplier_bik: bank?.bic ?? null,
        items: incomingItems,
      }, {
        invoice_number: candidate.invoice_number,
        invoice_date: candidate.invoice_date,
        supplier: candidate.supplier,
        supplier_inn: candidate.supplier_inn,
        total_sum: candidate.total_sum,
        supplier_account: candidate.supplier_account,
        supplier_bik: candidate.supplier_bik,
        items: candidateItems,
      });
      const exactNumber = normalizeInvoiceNumber(candidate.invoice_number) === targetNormalized;
      const compositionStrong = evidence.item_similarity != null && evidence.item_similarity >= 0.75;
      if (evidence.score >= 0.86 && (exactNumber || compositionStrong) && evidence.score > bestScore) {
        bestScore = evidence.score;
        best = {
          ...candidate,
          duplicate_score: evidence.score,
          duplicate_reasons: JSON.stringify(evidence.reasons),
        };
      }
    }
    return best;
  },

  async markAsDuplicate(id: number, originalId: number, score?: number | null, reasons?: string | null): Promise<void> {
    await getDb().prepare(
      `UPDATE invoices SET duplicate_of = ?, duplicate_score = ?, duplicate_reasons = ?, status = 'duplicate' WHERE id = ?`
    ).run(originalId, score ?? null, reasons ?? null, id);
  },

  async unmarkAsDuplicate(id: number): Promise<void> {
    await getDb().prepare(
      `UPDATE invoices SET duplicate_of = NULL, duplicate_score = NULL, duplicate_reasons = NULL, status = 'processed' WHERE id = ?`
    ).run(id);
  },

  /**
   * Evaluate an existing invoice (with its stored header + items) against all
   * candidates for the same company and mark it as duplicate if matched.
   * Used after multi-page merges, dispatcher results, rescans, and page appends.
   */
  async checkAndMarkDuplicate(id: number): Promise<Invoice | undefined> {
    const inv = await this.getById(id);
    if (!inv || inv.status === 'sent_to_1c' || inv.status === 'duplicate' || inv.duplicate_of != null) {
      return undefined;
    }
    const items = await this.getItems(id);
    const dupOriginal = await this.findDuplicateOriginal(
      id,
      inv.invoice_number ?? null,
      inv.supplier_inn ?? null,
      inv.supplier ? canonicalizeSupplierName(inv.supplier) : null,
      inv.invoice_date ?? null,
      inv.total_sum ?? null,
      365,
      items,
      { account: inv.supplier_account, bic: inv.supplier_bik },
    );
    if (dupOriginal) {
      await this.markAsDuplicate(id, dupOriginal.id, dupOriginal.duplicate_score, dupOriginal.duplicate_reasons);
      return dupOriginal;
    }
    return undefined;
  },

  async findMostRecentProcessedForContinuation(excludeId: number, withinMinutes: number = 2, ownerUserId?: number | null, anchor?: string | null): Promise<Invoice | undefined> {
    const owner = ownerScope(ownerUserId);
    const win = recentWindow(withinMinutes, anchor);
    return getDb().prepare(
      `SELECT * FROM invoices
       WHERE id != ?
       AND status = 'processed'
       AND ${win.sql}${owner.sql}
       ORDER BY created_at DESC
       LIMIT 1`
    ).get<Invoice>(excludeId, ...win.params, ...owner.params);
  },

  /**
   * Sweep rows stuck in a non-terminal status (e.g. one that died between the
   * INSERT and its first status flip, so it's still 'new') into 'error'.
   *
   * `excludeIds` spares rows that crash recovery has deliberately parked in
   * 'ocr_processing' pending an in-place OCR retry — without it, this sweep
   * would mark them failed a moment before they get re-driven.
   *
   * 'waiting_ai' — не «зависла», а ждёт модель (лимит подписки, вход): её
   * распознает src/services/aiResume.ts, переводить в ошибку нельзя.
   */
  async markStaleAsFailed(staleMinutes: number = 5, excludeIds: number[] = []): Promise<number> {
    const mins = Math.floor(staleMinutes);
    const exclusion = excludeIds.length
      ? ` AND id NOT IN (${excludeIds.map(() => '?').join(',')})`
      : '';
    // Don't sweep dispatcher rows here — their lifetime is governed by
    // dispatcher_started_at via markStaleDispatchersAsFailed below.
    const result = await getDb().prepare(
      `UPDATE invoices
       SET status = 'error',
           error_message = COALESCE(error_message, 'Processing interrupted (stuck in non-terminal status)')
       WHERE status NOT IN ('processed', 'sent_to_1c', 'duplicate', 'error', 'waiting_ai')
       AND dispatcher_token IS NULL
       AND created_at < (NOW() - INTERVAL ${mins} MINUTE)${exclusion}`
    ).run(...excludeIds);
    return result.changes;
  },

  /**
   * Sweep dispatcher-mode invoices stuck in ocr_processing. The "stale" clock
   * measures from when the worker actually STARTED the task (first photo fetch →
   * dispatcher_fetched_at), NOT from dispatch time. A single serial worker
   * draining a batch leaves later tasks queued for >15 min before it even
   * starts them; killing those while still queued was the production incident
   * (the token got cleared mid-queue → worker hit 401 on the photo).
   *
   *   - fetched but silent > processingStaleMinutes → hung mid-OCR → error
   *   - never fetched     > queueStaleMinutes       → dead worker / abandoned → error
   *
   * `dispatcher_started_at` is non-null only while a row is ocr_processing (set
   * on dispatch, cleared on callback/sweep), so the status guard is belt-and-braces.
   */
  async markStaleDispatchersAsFailed(
    processingStaleMinutes: number = 15,
    queueStaleMinutes: number = 180,
  ): Promise<number> {
    const result = await getDb().prepare(
      `UPDATE invoices
       SET status = 'error',
           error_message = COALESCE(error_message, ?),
           dispatcher_token = NULL,
           dispatcher_started_at = NULL,
           dispatcher_fetched_at = NULL
       WHERE status = 'ocr_processing'
       AND dispatcher_started_at IS NOT NULL
       AND (
         (dispatcher_fetched_at IS NOT NULL AND dispatcher_fetched_at < (NOW() - INTERVAL ${processingStaleMinutes} MINUTE))
         OR
         (dispatcher_fetched_at IS NULL AND dispatcher_started_at < (NOW() - INTERVAL ${queueStaleMinutes} MINUTE))
       )`
    ).run(`Dispatcher timeout (no callback): processing>${processingStaleMinutes}min or queued>${queueStaleMinutes}min`);
    return result.changes;
  },

  /**
   * Stamp the moment the dispatcher worker first claimed this task's photo.
   * This anchors the processing-timeout clock to real work-start instead of
   * dispatch time. Guarded to ocr_processing so a stray late fetch after the
   * row already completed/failed can't re-stamp it.
   */
  async markDispatcherFetched(invoiceId: number): Promise<void> {
    await getDb().prepare(
      `UPDATE invoices SET dispatcher_fetched_at = NOW()
       WHERE id = ? AND status = 'ocr_processing'`
    ).run(invoiceId);
  },

  async listStaleForRecovery(): Promise<Array<{
    id: number; file_name: string; itemsCount: number; recovery_attempts: number;
  }>> {
    return getDb().prepare(
      `SELECT i.id, i.file_name, i.recovery_attempts,
        (SELECT COUNT(*) FROM invoice_items WHERE invoice_id = i.id) AS itemsCount
       FROM invoices i
       WHERE i.status IN ('ocr_processing', 'parsing')`
    ).all<{ id: number; file_name: string; itemsCount: number; recovery_attempts: number }>();
  },

  /**
   * Bump the crash-recovery counter and return the NEW value.
   *
   * Call this BEFORE re-driving the invoice through OCR, never after: a photo
   * that kills the process mid-Claude-call (the 2026-07-14 OOM) must still burn
   * an attempt, otherwise the next boot sees the same count and retries forever.
   */
  async incrementRecoveryAttempts(id: number): Promise<number> {
    await getDb()
      .prepare('UPDATE invoices SET recovery_attempts = recovery_attempts + 1 WHERE id = ?')
      .run(id);
    const row = await getDb()
      .prepare('SELECT recovery_attempts FROM invoices WHERE id = ?')
      .get<{ recovery_attempts: number }>(id);
    return row?.recovery_attempts ?? 0;
  },

  async findRecentBySupplier(supplier: string, excludeId: number, withinMinutes: number = 2, ownerUserId?: number | null, anchor?: string | null): Promise<Invoice | undefined> {
    const owner = ownerScope(ownerUserId);
    const win = recentWindow(withinMinutes, anchor);
    const candidates = await getDb().prepare(
      `SELECT * FROM invoices
       WHERE supplier IS NOT NULL AND supplier != ''
       AND id != ?
       AND ${win.sql}
       AND status IN ('processed', 'parsing', 'ocr_processing')${owner.sql}
       ORDER BY created_at DESC`
    ).all<Invoice>(excludeId, ...win.params, ...owner.params);

    for (const candidate of candidates) {
      if (candidate.supplier && suppliersMatch(supplier, candidate.supplier)) return candidate;
    }
    return undefined;
  },

  /**
   * Count invoices created BEFORE `beforeId` that are still mid-processing
   * (ocr_processing/parsing) within the window. A multi-page sibling commits its
   * supplier/items only at the very end of its run, so while it's in-flight the
   * merge strategies can't see it. A continuation page uses this to wait for an
   * earlier page to finish before deciding it's a standalone invoice.
   */
  async countInFlightOlderThan(beforeId: number, withinMinutes: number, ownerUserId?: number | null): Promise<number> {
    const mins = Math.max(1, Math.trunc(withinMinutes));
    const owner = ownerScope(ownerUserId);
    const row = await getDb().prepare(
      `SELECT COUNT(*) AS c FROM invoices
       WHERE id < ? AND status IN ('ocr_processing', 'parsing')
       AND created_at > (NOW() - INTERVAL ${mins} MINUTE)${owner.sql}`
    ).get<{ c: number }>(beforeId, ...owner.params);
    return Number(row?.c ?? 0);
  },

  /** Reassign every item from one invoice to another (multi-page merge). */
  async moveItemsToInvoice(fromInvoiceId: number, toInvoiceId: number): Promise<void> {
    if (fromInvoiceId === toInvoiceId) return;
    await getDb().transaction(async db => {
      await db.prepare(`INSERT INTO invoice_source_regions
        (invoice_id, filename, target_key, x, y, width, height, printed_text, origin)
        SELECT ?, s.filename, s.target_key, s.x, s.y, s.width, s.height, s.printed_text, s.origin
        FROM invoice_source_regions s WHERE s.invoice_id = ?
        ON DUPLICATE KEY UPDATE invoice_source_regions.id = invoice_source_regions.id`).run(toInvoiceId, fromInvoiceId);
      await db.prepare('DELETE FROM invoice_source_regions WHERE invoice_id = ?').run(fromInvoiceId);
      await db.prepare('UPDATE invoice_items SET invoice_id = ?, qty_confirmed = 0, qty_confirmed_at = NULL, qty_confirmed_by = NULL WHERE invoice_id = ?').run(toInvoiceId, fromInvoiceId);
    });
  },

  /**
   * Sibling pages for dispatcher multi-page reconciliation.
   *
   * Pages of one invoice are UPLOADED together (near-identical created_at) but
   * the dispatcher OCRs each as a separate task, so callbacks can arrive 10+
   * min apart. A NOW()-anchored window therefore misses the sibling. We anchor
   * on proximity to the CURRENT page's upload time instead — that stays tight
   * (seconds) no matter how long OCR took.
   *
   * Returns processed non-duplicate pages within ±windowMinutes of
   * `referenceCreatedAt`, with the aggregates the reconciler needs: item
   * sum/count and the row_no range (for "starts at row > 1" continuation).
   *
   * NOTE: candidates are NOT pre-filtered by supplier. OCR routinely misreads
   * the supplier text differently across pages of one invoice (e.g. ОПТИКОМ vs
   * ОПТТОРГ), so a supplier gate here would discard the real sibling before the
   * decisive structural signals (contiguous row_no / same number) are even
   * checked. The reconciler applies supplier matching per-signal instead.
   */
  async findSiblingPagesNearUpload(
    excludeId: number,
    referenceCreatedAt: string,
    ownerUserId: number | null,
    windowMinutes: number = 30,
  ): Promise<Array<{
    id: number; invoice_number: string | null; invoice_date: string | null; supplier: string | null;
    total_sum: number | null; created_at: string;
    items_sum: number; items_count: number; min_row: number | null; max_row: number | null;
  }>> {
    const safeWindow = Math.max(1, Math.min(24 * 60, Math.trunc(windowMinutes) || 30));
    const rows = await getDb().prepare(
      `SELECT i.id, i.invoice_number, i.invoice_date, i.supplier, i.total_sum, i.created_at,
              (SELECT COALESCE(SUM(total), 0) FROM invoice_items WHERE invoice_id = i.id) AS items_sum,
              (SELECT COUNT(*)              FROM invoice_items WHERE invoice_id = i.id) AS items_count,
              (SELECT MIN(row_no)           FROM invoice_items WHERE invoice_id = i.id) AS min_row,
              (SELECT MAX(row_no)           FROM invoice_items WHERE invoice_id = i.id) AS max_row
         FROM invoices i
        WHERE i.supplier IS NOT NULL AND i.supplier != ''
          AND i.id != ?
          AND i.owner_user_id <=> ?
          AND i.duplicate_of IS NULL
          AND i.status = 'processed'
          AND ABS(TIMESTAMPDIFF(MINUTE, i.created_at, ?)) <= ?
        ORDER BY ABS(TIMESTAMPDIFF(SECOND, i.created_at, ?)) ASC`
    ).all<{
      id: number; invoice_number: string | null; invoice_date: string | null; supplier: string | null;
      total_sum: number | null; created_at: string; items_sum: number; items_count: number;
      min_row: number | null; max_row: number | null;
    }>(excludeId, ownerUserId, referenceCreatedAt, safeWindow, referenceCreatedAt);
    return rows
      .map(r => ({
        ...r,
        items_sum: Number(r.items_sum),
        items_count: Number(r.items_count),
        min_row: r.min_row == null ? null : Number(r.min_row),
        max_row: r.max_row == null ? null : Number(r.max_row),
      }));
  },

  async appendFileName(id: number, newFileName: string): Promise<void> {
    const invoice = await this.getById(id);
    if (invoice) {
      const updatedName = invoice.file_name.includes(newFileName)
        ? invoice.file_name
        : `${invoice.file_name}, ${newFileName}`;
      await getDb().prepare('UPDATE invoices SET file_name = ? WHERE id = ?').run(updatedName, id);
    }
  },

  async appendRawText(id: number, additionalText: string): Promise<void> {
    const invoice = await this.getById(id);
    if (invoice && invoice.raw_text) {
      const separator = '\n\n--- СТРАНИЦА ---\n\n';
      const updatedText = invoice.raw_text + separator + additionalText;
      await getDb().prepare('UPDATE invoices SET raw_text = ? WHERE id = ?').run(updatedText, id);
    }
  },

  /**
   * keepVat — не трогать vat_sum шапки: ручная правка строк (ставка НДС,
   * добавить/удалить строку) не меняет НДС «как в документе»; его человек
   * правит в реквизитах сам.
   */
  async recalculateTotal(id: number, opts: { forceDerive?: boolean; keepVat?: boolean } = {}, db = getDb()): Promise<void> {
    const items = await db.prepare(
      'SELECT total, vat_rate FROM invoice_items WHERE invoice_id = ?'
    ).all<{ total: number | null; vat_rate: number | null }>(id);
    const itemsTotal = items.reduce((s, i) => s + Number(i.total ?? 0), 0);
    const invoice = await db.prepare('SELECT total_sum, vat_sum FROM invoices WHERE id = ?').get<{ total_sum: number | null; vat_sum: number | null }>(id);
    const documentTotal = invoice?.total_sum ?? null;

    let mismatch = 0;
    let nextTotal: number;

    if (documentTotal != null && documentTotal > 0 && itemsTotal > 0) {
      const diff = Math.abs(documentTotal - itemsTotal);
      const relative = diff / Math.max(documentTotal, itemsTotal);
      mismatch = (diff > 1 && relative > 0.01) ? 1 : 0;
      nextTotal = documentTotal;
    } else {
      nextTotal = itemsTotal;
    }

    // VAT (prices are VAT-included by convention). Prefer the document's STATED
    // "в т.ч. НДС" when it's self-consistent with the total at a standard rate:
    // it's a single prominent figure Claude reads reliably, whereas the per-line
    // rate column is often absent (счёт) or misread (e.g. tagged 20% on a 22%
    // document — gives 6560 instead of 7097). Otherwise derive from per-item
    // rates — this still fixes a missed "в т.ч. НДС" cell and a stale multi-page
    // partial (which won't match any standard rate against the grand total).
    const derivedVat = deriveVatSum(
      items.map(i => ({ total: i.total == null ? null : Number(i.total), vat_rate: i.vat_rate == null ? null : Number(i.vat_rate) })),
    );
    // forceDerive is set by the merge/дофоткать append path, where the stored
    // vat_sum is a genuine per-page partial (not a whole-document figure) — there
    // we must recompute from the full item set instead of trusting it.
    const statedVat = invoice?.vat_sum ?? null;
    const finalVat = (!opts.forceDerive && isStatedVatConsistent(statedVat, nextTotal))
      ? statedVat
      : derivedVat;

    if (finalVat != null && !opts.keepVat) {
      await db.prepare(
        'UPDATE invoices SET total_sum = ?, items_total_mismatch = ?, vat_sum = ? WHERE id = ?'
      ).run(nextTotal, mismatch, finalVat, id);
    } else {
      await db.prepare(
        'UPDATE invoices SET total_sum = ?, items_total_mismatch = ? WHERE id = ?'
      ).run(nextTotal, mismatch, id);
    }
  },

  async deleteItems(invoiceId: number): Promise<void> {
    const db = getDb();
    const guids = await db.prepare(
      'SELECT DISTINCT onec_guid FROM invoice_items WHERE invoice_id = ? AND onec_guid IS NOT NULL'
    ).all<{ onec_guid: string }>(invoiceId);
    await db.prepare('DELETE FROM invoice_items WHERE invoice_id = ?').run(invoiceId);
    triggerStatsRecompute(guids.map(g => g.onec_guid), invoiceId);
  },

  async delete(id: number): Promise<{ file_name: string | null }> {
    const invoice = await this.getById(id);
    const fileName = invoice?.file_name ?? null;
    const db = getDb();
    const guids = await db.prepare(
      'SELECT DISTINCT onec_guid FROM invoice_items WHERE invoice_id = ? AND onec_guid IS NOT NULL'
    ).all<{ onec_guid: string }>(id);
    // Владельца снимаем ДО удаления: после транзакции строки накладной уже нет,
    // и resolve по invoice_id вернул бы пусто — статистика осталась бы стухшей.
    const ownerForStats = invoice?.owner_user_id ?? null;
    await db.transaction(async (txn) => {
      await txn.prepare('DELETE FROM invoice_items WHERE invoice_id = ?').run(id);
      await txn.prepare('DELETE FROM invoices WHERE id = ?').run(id);
    });
    if (ownerForStats != null) {
      void recomputeMedianForGuids(guids.map(g => g.onec_guid), ownerForStats)
        .catch(() => { /* logged inside */ });
    }
    return { file_name: fileName };
  },

  async getStats(): Promise<{ byStatus: { status: string; count: number }[]; total: number }> {
    const db = getDb();
    const byStatus = await db.prepare(
      'SELECT status, COUNT(*) as count FROM invoices GROUP BY status'
    ).all<{ status: string; count: number }>();
    const totalRow = await db.prepare('SELECT COUNT(*) as count FROM invoices').get<{ count: number }>();
    return { byStatus, total: totalRow?.count ?? 0 };
  },

  async getAnalyzerConfig(): Promise<{ mode: string; anthropic_api_key: string | null; claude_model: string; gpt_model: string | null; llm_mapper_enabled: boolean; auto_send_1c: boolean; auto_send_sber: boolean; projectsflow_token: string | null; projectsflow_project_id: string | null; dadata_api_key: string | null }> {
    const row = await getDb()
      .prepare('SELECT mode, anthropic_api_key, claude_model, gpt_model, llm_mapper_enabled, auto_send_1c, auto_send_sber, projectsflow_token, projectsflow_project_id, dadata_api_key FROM analyzer_config WHERE id = 1')
      .get<{ mode: string; anthropic_api_key: string | null; claude_model: string | null; gpt_model: string | null; llm_mapper_enabled: number | null; auto_send_1c: number | null; auto_send_sber: number | null; projectsflow_token: string | null; projectsflow_project_id: string | null; dadata_api_key: string | null }>();
    return {
      mode: row?.mode ?? 'hybrid',
      anthropic_api_key: row?.anthropic_api_key ?? null,
      claude_model: row?.claude_model ?? 'claude-sonnet-5',
      gpt_model: row?.gpt_model ?? null,
      llm_mapper_enabled: (row?.llm_mapper_enabled ?? 1) === 1,
      auto_send_1c: (row?.auto_send_1c ?? 0) === 1,
      auto_send_sber: (row?.auto_send_sber ?? 0) === 1,
      projectsflow_token: row?.projectsflow_token ?? null,
      projectsflow_project_id: row?.projectsflow_project_id ?? null,
      dadata_api_key: row?.dadata_api_key ?? null,
    };
  },

  async updateAnalyzerConfig(
    mode: string,
    anthropicApiKey?: string | null,
    claudeModel?: string | null,
    llmMapperEnabled?: boolean,
    autoSend1c?: boolean,
    autoSendSber?: boolean,
    projectsflowToken?: string | null,
    projectsflowProjectId?: string | null,
    dadataApiKey?: string | null,
    gptModel?: string | null,
  ): Promise<void> {
    const sets: string[] = ['mode = ?'];
    const vals: unknown[] = [mode];
    if (anthropicApiKey !== undefined) { sets.push('anthropic_api_key = ?'); vals.push(anthropicApiKey); }
    if (claudeModel !== undefined && claudeModel !== null) { sets.push('claude_model = ?'); vals.push(claudeModel); }
    if (gptModel !== undefined && gptModel !== null) { sets.push('gpt_model = ?'); vals.push(gptModel); }
    if (llmMapperEnabled !== undefined) { sets.push('llm_mapper_enabled = ?'); vals.push(llmMapperEnabled ? 1 : 0); }
    if (autoSend1c !== undefined) { sets.push('auto_send_1c = ?'); vals.push(autoSend1c ? 1 : 0); }
    if (autoSendSber !== undefined) { sets.push('auto_send_sber = ?'); vals.push(autoSendSber ? 1 : 0); }
    if (projectsflowToken !== undefined) { sets.push('projectsflow_token = ?'); vals.push(projectsflowToken); }
    if (projectsflowProjectId !== undefined) { sets.push('projectsflow_project_id = ?'); vals.push(projectsflowProjectId); }
    if (dadataApiKey !== undefined) { sets.push('dadata_api_key = ?'); vals.push(dadataApiKey); }
    await getDb().prepare(`UPDATE analyzer_config SET ${sets.join(', ')} WHERE id = 1`).run(...vals);
  },

  // Returns the adjacent invoices (prev = older, next = newer) for navigation
  // in the detail view. Both are ordered by created_at DESC (same as the list).
  async getNeighbours(
    id: number,
    ownerUserId?: number,
  ): Promise<{
    prev: { id: number; invoice_number: string | null; supplier: string | null; invoice_date: string | null } | null;
    next: { id: number; invoice_number: string | null; supplier: string | null; invoice_date: string | null } | null;
  }> {
    const db = getDb();
    const self = await db
      .prepare('SELECT id, created_at FROM invoices WHERE id = ?')
      .get<{ id: number; created_at: string }>(id);
    if (!self) return { prev: null, next: null };

    const ownerCond = ownerUserId != null ? ' AND owner_user_id = :ownerUserId' : '';
    // "next" in list order = newer (created_at > self OR same ts with smaller id)
    // "prev" in list order = older (created_at < self OR same ts with larger id)
    const nextRow = await db
      .prepare(
        `SELECT id, invoice_number, supplier, invoice_date FROM invoices
         WHERE (created_at > :ts OR (created_at = :ts AND id < :id))${ownerCond}
         ORDER BY created_at ASC, id DESC LIMIT 1`,
      )
      .get<{ id: number; invoice_number: string | null; supplier: string | null; invoice_date: string | null }>(
        { ts: self.created_at, id: self.id, ownerUserId },
      );
    const prevRow = await db
      .prepare(
        `SELECT id, invoice_number, supplier, invoice_date FROM invoices
         WHERE (created_at < :ts OR (created_at = :ts AND id > :id))${ownerCond}
         ORDER BY created_at DESC, id ASC LIMIT 1`,
      )
      .get<{ id: number; invoice_number: string | null; supplier: string | null; invoice_date: string | null }>(
        { ts: self.created_at, id: self.id, ownerUserId },
      );

    return { prev: prevRow ?? null, next: nextRow ?? null };
  },

  async getTelegramMessageId(id: number): Promise<number | null> {
    const row = await getDb()
      .prepare('SELECT telegram_message_id FROM invoices WHERE id = ?')
      .get<{ telegram_message_id: number | null }>(id);
    return row?.telegram_message_id ?? null;
  },

  async setTelegramMessageId(id: number, messageId: number): Promise<void> {
    await getDb()
      .prepare('UPDATE invoices SET telegram_message_id = ? WHERE id = ?')
      .run(messageId, id);
  },
};
