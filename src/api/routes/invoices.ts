import { isInvoiceListView, REVIEW_REASON_SQL } from '../../database/repositories/invoiceListWorkflow';
import { trashRepo, TrashRestoreError, TRASH_DAYS } from '../../database/repositories/trashRepo';
import invoiceReviewRouter from './invoiceReview';
import { canRememberItemWeight, confirmItemQuantity, quantityReviewToken, QuantityConfirmationError } from '../../services/itemQuantityConfirmation';
import { Router, Request, Response, NextFunction } from 'express';
import multer from 'multer';
import { MULTIPART_UTF8 } from '../../utils/uploadFileName';
import path from 'path';
import fs from 'fs';
import {
  invoiceRepo,
  type Invoice,
  type AttrKey,
  ATTR_KEYS,
  ATTR_LABELS,
  ATTR_COLUMNS,
  ATTR_FIELD_TO_KEY,
  isAttrKey,
  uncheckedAttrs,
} from '../../database/repositories/invoiceRepo';
import { mappingRepo } from '../../database/repositories/mappingRepo';
import { onecNomenclatureRepo } from '../../database/repositories/onecNomenclatureRepo';
import { getDb } from '../../database/db';
import { sendToWebhook } from '../../integration/webhook';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { canonicalizeSupplierName, suppliersMatch } from '../../utils/invoiceNumber';
import { NomenclatureMapper } from '../../mapping/nomenclatureMapper';
import { resolveAndApplyPackTransform } from '../../mapping/packTransform';
import { sanitizeItemVatPerItem } from '../../parser/itemSanitizer';
import { llmRemapInvoice } from '../../services/llmRemap';
import { emit as emitNotification } from '../../notifications/events';
import { itemCostViews } from '../../services/itemUnitCost';
import { recognitionJobRepo } from '../../database/repositories/recognitionJobRepo';
import { acquireRecognitionActivity } from '../../services/recognitionActivity';
import { logIntegrationEvent } from '../../integration/integrationLog';
import { randomUUID } from 'node:crypto';
import { sberTokenRepo } from '../../database/repositories/sberTokenRepo';
import { supplierRepo, type Supplier } from '../../database/repositories/supplierRepo';
import { confirmedContract } from '../../services/supplierContract';
import { sberPaymentRepo } from '../../database/repositories/sberPaymentRepo';
import { userRepo } from '../../database/repositories/userRepo';
import { syncStateRepo } from '../../database/repositories/syncStateRepo';
import { getValidAccessToken, withSberToken } from '../../sber/oauth';
import { createPaymentOrder, SberApiError, bankStatusKind, bankStatusLabel } from '../../sber/payments';
import { effectivePurposeTemplate, renderPurpose } from '../../sber/purposeTemplate';
import { redact } from '../../sber/redact';
import { enrichInvoiceWithSupplier } from '../../services/enrichSupplier';
import { storedAlignmentProblems } from '../../automation/qualityGate';
import { invoiceCompleteness } from '../../ocr/invoiceCompleteness';
import { readPdfFirstPageText } from '../../ocr/pdfPages';
import { bankNameBeforeBik } from '../../ocr/supplierBank';
import { storedInvoiceCompleteness } from '../../services/invoiceCompleteness';
import { findSuppliersByName, AUTO_LINK_MIN_SCORE } from '../../services/supplierMatch';
import { bulkSend1c, bulkSendSber } from '../../services/bulkSend';
import { requireAdmin } from '../middleware/auth';
import { automationRepo } from '../../database/repositories/automationRepo';
import { approvalRepo } from '../../database/repositories/approvalRepo';
import { makeSupplierKey, supplierMappingRepo } from '../../database/repositories/supplierMappingRepo';
import { ocrCorrectionRepo, supplierCorrectionKey } from '../../database/repositories/ocrCorrectionRepo';
import { logEdit, editLogRepo } from '../../database/repositories/editLogRepo';
import { isValidInn } from '../../utils/inn';
import { reconvertStoredItem } from '../../services/itemReconvert';
import { getEngineFlags } from '../../services/engineFlags';
import { companyAllKg } from '../../services/companyUnits';
import { isMagSupply } from '../../mapping/magSupplies';
import { magPurchaseReview } from '../../services/magPurchaseReview';
import { itemUnitRuleRepo } from '../../database/repositories/itemUnitRuleRepo';
import { itemNameKey } from '../../mapping/nameKey';
import { rejectionRepo } from '../../database/repositories/rejectionRepo';
import { canonUnit } from '../../mapping/unitConverter';
import type { InvoiceItem } from '../../database/repositories/invoiceRepo';
import { snapshotRepo, headerRestorePatch, RESTORABLE_HEADER_FIELDS, type RestorableField, type SnapshotKind } from '../../database/repositories/snapshotRepo';
import { invoiceFileKind, isXmlFileName, isXmlInvoice, xmlDownloadName } from '../../xml';
import { AiUnavailableError } from '../../ai/errors';
import { mergeBlockedByNumber } from '../../services/mergeDecision';
import { mergeInvoicePages, mergeSelectedInvoicePages, ManualMergeError } from '../../services/manualInvoiceMerge';
import { aiEngineState } from '../../ai/engine';
import { rub } from '../../utils/ru';

/**
 * Attach Sber payment status to a batch of invoices (for the list view —
 * a single SQL roundtrip instead of N + 1 queries to sber_payments).
 *
 * Adds `sber_payment_status` ('created' | 'failed' | 'pending' | null) and
 * `sber_payment_number` so the frontend can render a status icon next to
 * each row without opening the invoice.
 */
type WithSberStatus<T> = T & {
  sber_payment_status: string | null;
  sber_payment_number: string | null;
  sber_bank_status: string | null;
  sber_bank_kind: string | null;
  sber_bank_label: string | null;
};

async function attachSberStatus<T extends { id: number }>(invoices: T[]): Promise<WithSberStatus<T>[]> {
  if (invoices.length === 0) return [] as WithSberStatus<T>[];
  const ids = invoices.map(i => i.id);
  const placeholders = ids.map(() => '?').join(',');
  const rows = await getDb().prepare(
    `SELECT invoice_id, status, sber_payment_number, bank_status
     FROM sber_payments WHERE invoice_id IN (${placeholders})`
  ).all<{ invoice_id: number; status: string; sber_payment_number: string | null; bank_status: string | null }>(...ids);
  const map = new Map(rows.map(r => [r.invoice_id, r]));
  return invoices.map(inv => {
    const p = map.get(inv.id);
    return {
      ...inv,
      sber_payment_status: p?.status ?? null,
      sber_payment_number: p?.sber_payment_number ?? null,
      sber_bank_status: p?.bank_status ?? null,
      sber_bank_kind: p?.bank_status ? bankStatusKind(p.bank_status) : null,
      sber_bank_label: p?.bank_status ? bankStatusLabel(p.bank_status) : null,
    };
  });
}

/**
 * Attach the count of elevated-price line items to a batch of invoices (for the
 * list view) — one SQL roundtrip instead of N+1 queries.
 *
 * An item is "elevated" by the SAME rule the detail endpoint uses (see
 * GET /:id below): it has a median price stat with samples >= 3, its unit
 * matches the stat's price_unit, its price is positive, and that price is
 * more than 10% above the median. Keeping the definition identical means the
 * list badge and the detail page's "повышенная цена" never disagree.
 *
 * Adds `elevated_price_count` (0 when none) so the frontend can render a badge.
 */
async function attachElevatedPriceCount<T extends { id: number }>(invoices: T[]): Promise<(T & { elevated_price_count: number })[]> {
  if (invoices.length === 0) return [] as (T & { elevated_price_count: number })[];
  const ids = invoices.map(i => i.id);
  const placeholders = ids.map(() => '?').join(',');
  const rows = await getDb().prepare(
    `SELECT ii.invoice_id AS invoice_id, COUNT(*) AS c
       FROM invoice_items ii
       JOIN invoices i ON i.id = ii.invoice_id
       JOIN nomenclature_price_stat_cards ps
         ON ps.onec_guid = ii.onec_guid AND ps.owner_user_id = i.owner_user_id
      WHERE ii.invoice_id IN (${placeholders})
        AND ps.samples >= 3
        AND ps.median_price > 0
        AND ii.unit = ps.price_unit
        AND ii.price > 0
        AND ii.price > ps.median_price * 1.10
      GROUP BY ii.invoice_id`
  ).all<{ invoice_id: number; c: number }>(...ids);
  const map = new Map(rows.map(r => [r.invoice_id, Number(r.c)]));
  return invoices.map(inv => ({ ...inv, elevated_price_count: map.get(inv.id) ?? 0 }));
}

/**
 * Attach live sibling/duplicate cross-references to a batch of invoices for the
 * list view (#/invoices), even when `duplicate_of` was not set on one of the rows.
 * Matches by normalized invoice_number + invoice_date + supplier_inn/supplier
 * within the same company (`owner_user_id`).
 */
async function attachSiblingDuplicates<T extends {
  id: number;
  owner_user_id?: number | null;
  invoice_number?: string | null;
  invoice_date?: string | null;
  supplier?: string | null;
  supplier_inn?: string | null;
  total_sum?: number | null;
  status?: string;
  duplicate_of?: number | null;
  review_reason?: string | null;
}>(invoices: T[], ownerUserId?: number): Promise<(T & {
  sibling_duplicate_id: number | null;
  sibling_duplicate_status: string | null;
  sibling_is_copy: boolean;
})[]> {
  if (invoices.length === 0) return [];
  const numbers = [...new Set(
    invoices
      .map(i => (i.invoice_number || '').trim())
      .filter(Boolean),
  )];
  if (numbers.length === 0) {
    return invoices.map(inv => ({
      ...inv,
      sibling_duplicate_id: null,
      sibling_duplicate_status: null,
      sibling_is_copy: false,
    }));
  }
  const placeholders = numbers.map(() => '?').join(',');
  const ownerClause = ownerUserId != null ? ` AND owner_user_id = ${Number(ownerUserId)}` : '';
  const candidates = await getDb().prepare(
    `SELECT id, owner_user_id, invoice_number, invoice_date, supplier, supplier_inn, total_sum, status, duplicate_of
       FROM invoices
      WHERE TRIM(invoice_number) IN (${placeholders})
        AND status NOT IN ('error', 'failed')${ownerClause}
      ORDER BY (status = 'sent_to_1c') DESC, id ASC`
  ).all<{
    id: number;
    owner_user_id: number | null;
    invoice_number: string | null;
    invoice_date: string | null;
    supplier: string | null;
    supplier_inn: string | null;
    total_sum: number | null;
    status: string;
    duplicate_of: number | null;
  }>(...numbers);

  return invoices.map(inv => {
    const num = (inv.invoice_number || '').trim().toLowerCase();
    if (!num || !inv.invoice_date) {
      return { ...inv, sibling_duplicate_id: null, sibling_duplicate_status: null, sibling_is_copy: false };
    }
    const matches = candidates.filter(c =>
      c.id !== inv.id &&
      (c.owner_user_id ?? null) === (inv.owner_user_id ?? null) &&
      (c.invoice_number || '').trim().toLowerCase() === num &&
      c.invoice_date === inv.invoice_date &&
      (inv.supplier_inn && c.supplier_inn
        ? inv.supplier_inn === c.supplier_inn
        : suppliersMatch(inv.supplier ?? null, c.supplier ?? null)),
    );
    if (matches.length === 0) {
      return { ...inv, sibling_duplicate_id: null, sibling_duplicate_status: null, sibling_is_copy: false };
    }
    const best = matches[0];
    const isCopy = inv.status !== 'sent_to_1c' && (best.status === 'sent_to_1c' || best.id < inv.id);
    return {
      ...inv,
      review_reason: inv.review_reason || (isCopy && inv.status === 'processed' ? 'duplicate' : inv.review_reason ?? null),
      sibling_duplicate_id: best.id,
      sibling_duplicate_status: best.status,
      sibling_is_copy: isCopy,
    };
  });
}

let mapper: NomenclatureMapper | null = null;
export function setMapper(m: NomenclatureMapper): void {
  mapper = m;
}

// Injected by server.ts at startup. Used by /:id/rescan to drive the
// FileWatcher's reprocessInvoice() — keeps the OCR/Claude/mapping pipeline
// in one place instead of duplicating it across watcher + routes.
let fileWatcher: import('../../watcher/fileWatcher').FileWatcher | null = null;
export function setFileWatcher(fw: import('../../watcher/fileWatcher').FileWatcher): void {
  fileWatcher = fw;
}

// Multipart upload for "дофоткать страницы". Saves straight into processedDir —
// NOT the watched inbox — so the chokidar watcher can never race markProcessing
// and ingest the page as a SEPARATE invoice. addPageToInvoice reads it in place
// (processedDir is already where the photo endpoint serves from).
const addPagesUpload = multer({
  ...MULTIPART_UTF8,
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, config.processedDir),
    filename: (_req, file, cb) => {
      const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e6)}`;
      cb(null, `upload-${uniqueSuffix}${path.extname(file.originalname)}`);
    },
  }),
  fileFilter: (_req, file, cb) => {
    const allowed = ['.jpg', '.jpeg', '.png', '.bmp', '.tiff', '.webp'];
    cb(null, allowed.includes(path.extname(file.originalname).toLowerCase()));
  },
  limits: { fileSize: 20 * 1024 * 1024 },
});

const router = Router();
router.use(invoiceReviewRouter);

// ── Multi-tenant ownership guard ────────────────────────────────────────────
// Runs for every :id / :invoiceId route below.
// Isolation is unconditional: a company may only reach its own invoices, and the
// admin role does NOT bypass it. A request without an authenticated user is left
// to the auth middleware to reject.
async function invoiceOwnershipGuard(
  req: Request, res: Response, next: NextFunction, value: string,
): Promise<void> {
  try {
    if (req.user == null) { next(); return; }
    const id = parseInt(value, 10);
    if (!Number.isFinite(id)) { next(); return; }
    const inv = await invoiceRepo.getById(id);
    if (inv && inv.owner_user_id !== req.user?.id) {
      res.status(404).json({ error: 'Накладная не найдена' });
      return;
    }
    next();
  } catch (err) {
    next(err);
  }
}
router.param('id', invoiceOwnershipGuard);
router.param('invoiceId', invoiceOwnershipGuard);

// Owner filter for list/stats. Always the caller's own id — isolation is
// unconditional and the admin role grants NO cross-company data access.
//
// admin remains privileged for PLATFORM configuration (analyzer settings, models,
// webhook, debug) — that is enforced by requireAdmin on those routes and is
// orthogonal to who owns a company's invoices.
function ownerScopeFor(req: Request): number | undefined {
  return req.user?.id;
}

// Корзина (2026-11-17): удалённые накладные своей компании за 30 дней. До /:id.
router.get('/trash', async (req: Request, res: Response) => {
  const ownerId = req.user?.id;
  if (ownerId == null) { res.status(401).json({ error: 'Нужно войти заново' }); return; }
  res.json({ data: await trashRepo.list(ownerId), days: TRASH_DAYS });
});

router.post('/trash/:trashId/restore', async (req: Request, res: Response) => {
  const ownerId = req.user?.id;
  const trashId = Number(req.params.trashId);
  if (ownerId == null) { res.status(401).json({ error: 'Нужно войти заново' }); return; }
  if (!Number.isInteger(trashId) || trashId <= 0) { res.status(400).json({ error: 'bad trash id' }); return; }
  try {
    const invoiceId = await trashRepo.restore(trashId, ownerId);
    logger.info('Invoice restored from trash', { ownerId, trashId, invoiceId });
    res.json({ data: { invoice_id: invoiceId } });
  } catch (err) {
    if (err instanceof TrashRestoreError) {
      res.status(err.code === 'not_found' ? 404 : 409).json({ error: err.message, code: err.code });
      return;
    }
    logger.error('Trash restore failed', { trashId, error: (err as Error).message });
    res.status(500).json({ error: 'Не удалось вернуть накладную' });
  }
});

router.delete('/trash/:trashId', async (req: Request, res: Response) => {
  const ownerId = req.user?.id;
  const trashId = Number(req.params.trashId);
  if (ownerId == null) { res.status(401).json({ error: 'Нужно войти заново' }); return; }
  if (!Number.isInteger(trashId) || trashId <= 0) { res.status(400).json({ error: 'bad trash id' }); return; }
  const ok = await trashRepo.deleteForever(trashId, ownerId);
  if (!ok) { res.status(404).json({ error: 'Запись в корзине не найдена' }); return; }
  res.json({ data: { deleted: true } });
});

// GET /api/invoices/stats — dashboard statistics (must be before /:id)
router.get('/stats', async (req: Request, res: Response) => {
  const db = getDb();
  const uid = ownerScopeFor(req);
  const ownerWhere = uid != null ? ` WHERE owner_user_id = ${Number(uid)}` : '';
  const byStatus = await db.prepare(`SELECT status, COUNT(*) as count FROM invoices${ownerWhere} GROUP BY status`).all();
  const totalRow = await db.prepare(`SELECT COUNT(*) as count FROM invoices${ownerWhere}`).get<{ count: number }>();

  const unreadWhere = uid != null
    ? ` WHERE owner_user_id = ${Number(uid)} AND read_at IS NULL`
    : ' WHERE read_at IS NULL';
  const unreadRow = await db.prepare(`SELECT COUNT(*) as count FROM invoices${unreadWhere}`).get<{ count: number }>();

  // Sum of invoices NOT sent to Sber in the last 30 days (payable backlog)
  const sberUnsent = await db.prepare(
    `SELECT COUNT(*) as count, COALESCE(SUM(i.total_sum), 0) as total_sum
     FROM invoices i
     LEFT JOIN sber_payments sp ON sp.invoice_id = i.id
     WHERE i.created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)
       AND sp.id IS NULL
       AND i.paid_externally = 0
       AND i.status IN ('processed', 'sent_to_1c')${uid != null ? ` AND i.owner_user_id = ${Number(uid)}` : ''}`
  ).get<{ count: number; total_sum: number }>();

  // Кнопка «Удалить дубликаты за 24 ч» видна, только когда есть что удалять — та же выборка, что у неё.
  const recentDuplicates = req.user?.id != null ? (await recentDuplicatesForDeletion(req.user.id)).length : 0;

  res.json({
    data: {
      recentDuplicates,
      workflow: await invoiceRepo.workflowStats(uid),
      byStatus,
      total: totalRow?.count ?? 0,
      unreadCount: unreadRow?.count ?? 0,
      sberUnsent: {
        count: sberUnsent?.count ?? 0,
        totalSum: sberUnsent?.total_sum ?? 0,
      },
    },
  });
});

// GET /api/invoices — list all invoices
router.get('/', async (req: Request, res: Response) => {
  // По имени файла — для async upload polling.
  const fileName = req.query.file_name as string | undefined;
  if (fileName) {
    const invoice = await invoiceRepo.findByFileName(fileName);
    // Respect ownership: a non-admin polling by filename only sees their own.
    const visible = invoice
      && invoice.owner_user_id === req.user?.id
      ? invoice : null;
    const enriched = visible ? [await enrichInvoiceWithSupplier(visible)] : [];
    res.json({ data: enriched, count: enriched.length });
    return;
  }

  const status = req.query.status as string | undefined;
  const limit = parseInt(req.query.limit as string) || 100;
  const offset = parseInt(req.query.offset as string) || 0;
  const q = typeof req.query.q === 'string' ? req.query.q : undefined;
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  const from = typeof req.query.from === 'string' && dateRe.test(req.query.from) ? req.query.from : undefined;
  const to = typeof req.query.to === 'string' && dateRe.test(req.query.to) ? req.query.to : undefined;

  // Пер-колоночные фильтры. Строки режем по длине (в SQL уходят как LIKE-параметры),
  // числа пропускаем только конечные, sber — строго из белого списка значений.
  const str = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() ? v.trim().slice(0, 128) : undefined;
  const num = (v: unknown): number | undefined => {
    if (typeof v !== 'string' || !v.trim()) return undefined;
    const n = Number(v.replace(',', '.'));
    return Number.isFinite(n) ? n : undefined;
  };
  const number = str(req.query.number);
  const supplier = str(req.query.supplier);
  const sumFrom = num(req.query.sum_from);
  const sumTo = num(req.query.sum_to);
  const sberValues = ['paid', 'unpaid', 'settled', 'draft', 'missing', 'failed', 'due_week', 'due_overdue'] as const;
  const sber = sberValues.find(value => value === req.query.sber);
  const view = isInvoiceListView(req.query.view) ? req.query.view : undefined;

  const rawInvoices = await invoiceRepo.getAll(status, limit, offset, ownerScopeFor(req), {
    q, from, to, number, supplier, sumFrom, sumTo, sber, view,
  });
  const enriched = await Promise.all(rawInvoices.map(enrichInvoiceWithSupplier));
  const withSber = await attachSberStatus(enriched);
  const withPrices = await attachElevatedPriceCount(withSber);
  const invoices = await attachSiblingDuplicates(withPrices, ownerScopeFor(req));
  const total = await invoiceRepo.countList(status, ownerScopeFor(req), {
    q, from, to, number, supplier, sumFrom, sumTo, sber, view,
  });
  res.json({ data: invoices, count: invoices.length, total });
});

// GET /api/invoices/pending?limit=100&offset=0 — invoices ready for 1C.
// Default limit 100, hard max 500 (enforced in repo). 1C polls this; without
// paging a backlog of thousands would blow up memory + response size.
router.get('/pending', async (req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store');
  const limitRaw = parseInt(req.query.limit as string, 10);
  const offsetRaw = parseInt(req.query.offset as string, 10);
  const limit = Number.isFinite(limitRaw) ? limitRaw : undefined;
  const offset = Number.isFinite(offsetRaw) ? offsetRaw : undefined;
  const { rows, total } = await invoiceRepo.getPendingWithItems({
    limit,
    offset,
    ownerUserId: ownerScopeFor(req),
    supportsSfidRetry: req.get('X-ScanFlow-Idempotency') === 'sfid-v1',
  });
  // Enrich each invoice's supplier fields from the verified suppliers table —
  // this is what 1С actually receives and uses to find/create контрагент.
  const enriched = await Promise.all(rows.map(async r => ({ ...(await enrichInvoiceWithSupplier(r)), items: r.items })));
  res.json({ data: enriched, count: enriched.length, total, limit: limit ?? 100, offset: offset ?? 0 });
});

// GET /api/invoices/:id/neighbours — prev/next invoice for in-detail navigation.
// Returns {prev, next} each with {id, invoice_number, supplier, invoice_date} or null.
router.get('/:id/neighbours', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'invalid id' });
  const neighbours = await invoiceRepo.getNeighbours(id, ownerScopeFor(req));
  res.json({ data: neighbours });
});

// GET /api/invoices/:id/photos — list photo files for an invoice
router.get('/:id/photos', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string);
  const invoice = await invoiceRepo.getById(id);

  if (!invoice) {
    res.status(404).json({ error: 'Накладная не найдена' });
    return;
  }

  const fileNames = (invoice.file_name || '')
    .split(',')
    .map(f => f.trim())
    .filter(f => f.length > 0);

  // kind — чем показать файл в карточке (картинка, PDF, электронный документ
  // XML); exists — лежит ли файл на диске (фото удаляются по сроку хранения).
  const photos = fileNames.map(filename => ({
    filename,
    url: `/api/invoices/${id}/photos/${encodeURIComponent(filename)}`,
    kind: invoiceFileKind(filename),
    exists: findStoredInvoiceFile(filename) != null,
  }));

  res.json({ data: photos });
});

// GET /api/invoices/:id/photos/:filename — serve photo file.
router.get('/:id/photos/:filename', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string);
  const invoice = await invoiceRepo.getById(id);

  if (!invoice) {
    res.status(404).json({ error: 'Накладная не найдена' });
    return;
  }

  const requestedFile = req.params.filename as string;

  // Validate file belongs to this invoice
  const fileNames = (invoice.file_name || '')
    .split(',')
    .map(f => f.trim());

  if (!fileNames.includes(requestedFile)) {
    res.status(404).json({ error: 'Файл накладной не найден' });
    return;
  }

  // Path-traversal protection: use basename only
  const safeFilename = path.basename(requestedFile);

  const filePath = findStoredInvoiceFile(safeFilename);
  if (!filePath) {
    res.status(404).json({ error: 'Файл накладной не найден' });
    return;
  }

  // Исходный XML — только скачиванием: открытый в браузере с нашего домена,
  // присланный кем угодно XML мог бы выполнить скрипт (XHTML-разметка внутри)
  // рядом с ключом API в localStorage. Имя — как в ЭДО (ИдФайл), если известно.
  if (isXmlFileName(safeFilename)) {
    res.attachment(xmlDownloadName(invoice.raw_text, safeFilename));
  }
  res.sendFile(filePath);
});

/**
 * Файл накладной на диске: processed → failed → inbox (в таком порядке).
 * Накладные с ошибкой держат фото в failed/ (см. fileWatcher), и именно тогда
 * фото нужнее всего — поправить данные руками. null — файла нет (удалён по
 * сроку хранения или не найден). Имя — уже basename.
 */
function findStoredInvoiceFile(fileName: string): string | null {
  const safe = path.basename(fileName);
  for (const dir of [config.processedDir, config.failedDir, config.inboxDir]) {
    const candidate = path.join(dir, safe);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// GET /api/invoices/:id — single invoice with items.
// Supplier fields enriched from verified `suppliers` row when ИНН matches.
router.get('/:id', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string);
  const raw = await invoiceRepo.getWithItems(id);
  if (!raw) {
    // Строки нет — возможно, это была страница, вошедшая в другую накладную.
    // Уведомление «фото загружено» уходит ДО распознавания, поэтому ссылка на
    // такую страницу успевает разойтись по чатам (инцидент 16.07, накладная
    // №654). Подсказываем фронту, куда переключиться, вместо «не найдено».
    const mergedInto = await invoiceRepo.resolveMergeTarget(id, ownerScopeFor(req));
    if (mergedInto) {
      res.status(404).json({ error: 'Накладная уже объединена с другой', merged_into: mergedInto });
      return;
    }
    res.status(404).json({ error: 'Накладная не найдена' });
    return;
  }
  // Открытие детали владельцем помечает накладную прочитанной (идемпотентно —
  // setRead(true) не перетирает уже стоящий read_at). Внутренние вызовы без
  // req.user и чужой доступ (его и так режет invoiceOwnershipGuard) read-статус
  // компании не трогают.
  if (req.user?.id != null && raw.owner_user_id === req.user.id && raw.read_at == null) {
    await invoiceRepo.setRead(id, true);
    raw.read_at = new Date().toISOString();
  }
  const enriched = { ...(await enrichInvoiceWithSupplier(raw)), items: raw.items };
  enriched.items = enriched.items.map((item: any) => {
    const hasStats = item.median_price != null && item.median_samples != null && item.median_samples >= 3;
    const unitsMatch = item.unit && item.median_price_unit && item.unit === item.median_price_unit;
    const priceValid = typeof item.price === 'number' && item.price > 0;

    let price_deviation_pct: number | null = null;
    if (hasStats && unitsMatch && priceValid && item.median_price > 0) {
      price_deviation_pct = ((item.price - item.median_price) / item.median_price) * 100;
    }

    return {
      ...item,
      median_price: hasStats ? item.median_price : null,
      median_price_unit: hasStats ? item.median_price_unit : null,
      median_samples: hasStats ? item.median_samples : null,
      price_deviation_pct,
    };
  });

  // Единица учёта позиции 1С у каждой строки — чтобы интерфейс видел
  // расхождение «в накладной шт, в 1С кг» и предлагал пересчёт (пакет v2).
  const guids = Array.from(new Set(enriched.items.map((it: any) => it.onec_guid).filter(Boolean)));
  let unitsByGuid = new Map<string, string | null>();
  if (guids.length && raw.owner_user_id != null) {
    const units = await getDb().prepare(
      `SELECT guid, unit FROM onec_nomenclature_cards WHERE owner_user_id = ? AND guid IN (${guids.map(() => '?').join(',')})`,
    ).all<{ guid: string; unit: string | null }>(raw.owner_user_id, ...guids);
    unitsByGuid = new Map(units.map(u => [u.guid, u.unit]));
  }
  // В какую единицу считается строка: «Всё в кг» — всегда кг (штучную позицию
  // обработка 1С при загрузке переведёт на кг), иначе — единица позиции 1С.
  const allKg = await companyAllKg(raw.owner_user_id);
  const knownSupplier = !!makeSupplierKey(raw.supplier_inn, raw.supplier);
  enriched.items = enriched.items.map(it => {
    const onecUnit = it.onec_guid ? unitsByGuid.get(it.onec_guid) ?? null : null;
    const supply = isMagSupply(raw.owner_user_id, it.original_name);
    const targetUnit = supply
      ? (canonUnit(onecUnit)?.cls === 'count' ? onecUnit : null)
      : (allKg ? 'кг' : onecUnit);
    return { ...it, onec_unit: onecUnit, target_unit: targetUnit, qty_review_token: quantityReviewToken(it),
      can_remember_weight: knownSupplier && canRememberItemWeight(it, targetUnit) };
  });
  if (raw.owner_user_id != null) {
    const costs = await itemCostViews(raw.owner_user_id, raw, enriched.items);
    enriched.items = enriched.items.map((it: any, index: number) => ({ ...it, unit_cost: costs[index] }));
  }

  (enriched as typeof enriched & { possible_siblings: unknown }).possible_siblings =
    await invoiceRepo.findSiblings(id);
  // Признаки сдвига строк (фото под углом): пустая строка, одно название у
  // соседей с разными числами — показать предупреждение над таблицей.
  (enriched as typeof enriched & { alignment_problems: string[] }).alignment_problems =
    await storedAlignmentProblems(id).catch(() => []);
  // Та же причина «Проверить», что в списке: мобильное приложение (/m/) по ней
  // решает, предлагать ли «Отправить в 1С».
  (enriched as typeof enriched & { review_reason: string | null }).review_reason =
    await invoiceRepo.reviewReason(id);

  res.json({ data: { ...enriched, completeness: invoiceCompleteness(raw) } });
});

// GET /api/invoices/:id/edits — журнал правок и снимки шапки (вкладка «История»).
router.get('/:id/edits', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'invalid id' });
  const invoice = await invoiceRepo.getById(id);
  if (!invoice || invoice.owner_user_id !== req.user?.id) return res.status(404).json({ error: 'Накладная не найдена' });
  const [edits, snapshots] = await Promise.all([
    editLogRepo.listForInvoice(id).catch(() => []),
    snapshotRepo.list(id).catch(() => []),
  ]);
  return res.json({ data: { edits, snapshots } });
});

// POST /api/invoices/:id/restore-snapshot — вернуть номер/дату/сумму/НДС из снимка.
// body: { kind: 'recognized' | 'baseline', fields?: [...] }. Строки не трогает.
// Страховка пакета v2: «вернуться хотя бы к правильным суммам, НДС и номерам».
router.post('/:id/restore-snapshot', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'invalid id' });
  const invoice = await invoiceRepo.getById(id);
  if (!invoice || invoice.owner_user_id !== req.user?.id) return res.status(404).json({ error: 'Накладная не найдена' });
  const body = (req.body ?? {}) as { kind?: string; fields?: unknown };
  const kind: SnapshotKind = body.kind === 'baseline' ? 'baseline' : 'recognized';
  const fields = Array.isArray(body.fields)
    ? RESTORABLE_HEADER_FIELDS.filter(f => (body.fields as unknown[]).includes(f))
    : [...RESTORABLE_HEADER_FIELDS];
  const snap = await snapshotRepo.latest(id, kind);
  if (!snap) return res.status(404).json({ error: kind === 'baseline' ? 'Снимка на момент обновления нет' : 'Снимка распознавания нет' });
  const patch = headerRestorePatch(invoice as unknown as Partial<Record<RestorableField, string | number | null>>, snap, fields);
  await snapshotRepo.applyHeaderPatch(id, patch);
  for (const [field, value] of Object.entries(patch)) {
    await logEdit({
      ownerUserId: invoice.owner_user_id, userId: req.user?.id ?? null, invoiceId: id,
      entity: 'invoice', field, oldValue: (invoice as unknown as Record<string, unknown>)[field], newValue: value,
      context: { restored_from: kind, snapshot_id: snap.id },
    });
  }
  const updated = await invoiceRepo.getById(id);
  return res.json({ data: { restored: patch, snapshot_id: snap.id, invoice: updated ? await enrichInvoiceWithSupplier(updated) : null } });
});

// PATCH /api/invoices/:id — отредактировать header-поля накладной.
// Используется UI-формой «Реквизиты накладной» когда юзеру нужно дозаполнить
// или поправить распознанные данные перед отправкой в 1С / Сбербанк.
//
// Принимает любой subset полей. Поля, переданные как пустая строка, сбрасываются
// в null. Поля, не переданные, остаются как были. Items не трогаются — для них
// есть отдельный PATCH /:invoiceId/items/:itemId.
router.patch('/:id', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'invalid id' });
  const invoice = await invoiceRepo.getById(id);
  if (!invoice) return res.status(404).json({ error: 'Накладная не найдена' });
  if (invoice.owner_user_id !== req.user?.id) {
    return res.status(404).json({ error: 'Накладная не найдена' });
  }

  const body = req.body as Record<string, unknown>;
  const update: Record<string, unknown> = {};

  // Validation regexes (по той же модели что в /api/sber/seed-token и /api/suppliers).
  const INN_RE = /^([0-9]{10}|[0-9]{12})$/;
  const KPP_RE = /^[0-9]{9}$/;
  const BIC_RE = /^[0-9]{9}$/;
  const ACC_RE = /^[0-9]{20}$/;
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  // Helper: переводит '' и null в null, undefined пропускает (нет в update),
  // строку trim-ит. Используется для всех текстовых полей.
  const trimOrNull = (v: unknown): string | null | undefined => {
    if (v === undefined) return undefined;
    if (v === null) return null;
    if (typeof v !== 'string') return undefined;
    const t = v.trim();
    return t === '' ? null : t;
  };

  // Numeric helper (total_sum, vat_sum)
  const toFinite = (v: unknown): number | null | undefined => {
    if (v === undefined) return undefined;
    if (v === null || v === '') return null;
    const n = typeof v === 'number' ? v : parseFloat(String(v));
    if (!isFinite(n)) return undefined;  // skip — invalid
    return n;
  };

  // Validate + collect
  const invoice_number = trimOrNull(body.invoice_number);
  if (invoice_number !== undefined) update.invoice_number = invoice_number;

  const invoiceType = trimOrNull(body.invoice_type);
  const invoiceTypes = ['счет_на_оплату', 'торг_12', 'упд', 'счет_фактура', 'акт', 'кассовый_чек', 'авансовый_отчет', 'прочее'];
  if (invoiceType !== undefined) {
    if (invoiceType !== null && !invoiceTypes.includes(invoiceType)) return res.status(400).json({ error: 'unsupported invoice_type' });
    update.invoice_type = invoiceType;
  }

  const invoice_date = trimOrNull(body.invoice_date);
  if (invoice_date !== undefined) {
    if (invoice_date !== null && !DATE_RE.test(invoice_date)) {
      return res.status(400).json({ error: 'Дата накладной — в формате ГГГГ-ММ-ДД' });
    }
    update.invoice_date = invoice_date;
  }

  const supplier = trimOrNull(body.supplier);
  if (supplier !== undefined) update.supplier = supplier;

  const supplier_inn = trimOrNull(body.supplier_inn);
  if (supplier_inn !== undefined) {
    if (supplier_inn !== null && !INN_RE.test(supplier_inn)) {
      return res.status(400).json({ error: 'ИНН поставщика — 10 или 12 цифр', code: 'no_inn' });
    }
    if (supplier_inn !== null && !isValidInn(supplier_inn)) {
      return res.status(400).json({ error: 'ИНН не проходит проверку контрольной суммы — проверьте цифры' });
    }
    update.supplier_inn = supplier_inn;
  }

  const supplier_kpp = trimOrNull(body.supplier_kpp);
  if (supplier_kpp !== undefined) {
    if (supplier_kpp !== null && !KPP_RE.test(supplier_kpp)) {
      return res.status(400).json({ error: 'КПП поставщика — 9 цифр' });
    }
    update.supplier_kpp = supplier_kpp;
  }

  const supplier_bik = trimOrNull(body.supplier_bik);
  if (supplier_bik !== undefined) {
    if (supplier_bik !== null && !BIC_RE.test(supplier_bik)) {
      return res.status(400).json({ error: 'БИК банка — 9 цифр' });
    }
    update.supplier_bik = supplier_bik;
  }

  const supplier_account = trimOrNull(body.supplier_account);
  if (supplier_account !== undefined) {
    if (supplier_account !== null && !ACC_RE.test(supplier_account)) {
      return res.status(400).json({ error: 'Расчётный счёт — 20 цифр' });
    }
    update.supplier_account = supplier_account;
  }

  const supplier_corr_account = trimOrNull(body.supplier_corr_account);
  if (supplier_corr_account !== undefined) {
    if (supplier_corr_account !== null && !ACC_RE.test(supplier_corr_account)) {
      return res.status(400).json({ error: 'Корреспондентский счёт — 20 цифр' });
    }
    update.supplier_corr_account = supplier_corr_account;
  }

  const supplier_address = trimOrNull(body.supplier_address);
  if (supplier_address !== undefined) update.supplier_address = supplier_address;

  const total_sum = toFinite(body.total_sum);
  if (total_sum !== undefined) update.total_sum = total_sum;

  const vat_sum = toFinite(body.vat_sum);
  if (vat_sum !== undefined) update.vat_sum = vat_sum;

  if (Object.keys(update).length === 0) {
    return res.status(400).json({ error: 'Нечего сохранять' });
  }

  await invoiceRepo.updateInvoiceData(id, update);
  for (const [field, value] of Object.entries(update)) {
    await logEdit({
      ownerUserId: invoice.owner_user_id, userId: req.user?.id ?? null, invoiceId: id,
      entity: 'invoice', field, oldValue: (invoice as unknown as Record<string, unknown>)[field], newValue: value,
      context: { supplier: invoice.supplier, supplier_inn: invoice.supplier_inn },
    });
  }

  // Правка реквизита обнуляет его отметку «сверено с фото»: галочка означает,
  // что человек сверил КОНКРЕТНОЕ значение, а оно только что изменилось. Другие
  // отметки не трогаем — их значения не менялись. Сбрасываем только реально
  // затронутые поля из пятёрки; правка ИНН/счёта чек-лист не касается.
  const touchedAttrs = Object.keys(update)
    .map(f => ATTR_FIELD_TO_KEY[f])
    .filter((k): k is AttrKey => !!k);
  if (touchedAttrs.length) {
    await invoiceRepo.resetAttrChecks(id, touchedAttrs);
  }

  // Выученные исправления OCR пер-тенантные: учимся только в области владельца
  // накладной. У «ничьей» накладной учить некого — правка применяется, но в
  // общую память распознавания не попадает (иначе досталась бы чужой компании).
  const correctionOwnerId = invoice.owner_user_id;
  if (correctionOwnerId != null) {
    const correctionSupplierKey = supplierCorrectionKey(invoice);
    for (const [field, corrected] of Object.entries(update)) {
      const original = (invoice as unknown as Record<string, unknown>)[field];
      await ocrCorrectionRepo.remember(correctionSupplierKey, field, original, corrected, correctionOwnerId);
    }
  }
  const updated = await invoiceRepo.getById(id);
  return res.json({ data: updated ? await enrichInvoiceWithSupplier(updated) : null });
});

// POST /api/invoices/:id/send — approve invoice for 1C pickup.
//
// Approval workflow (user-controlled):
//   1. User reviews invoice in dashboard
//   2. Clicks "Отправить в 1С" → this endpoint → approved_for_1c = 1
//   3. 1C external processing calls GET /api/invoices/pending → sees this invoice
//   4. 1C creates ПриходнаяНакладная document, then calls POST /:id/confirm
//   5. Confirm endpoint sets status = sent_to_1c
//
// Does NOT call the old webhook (which was never configured in production).
// The webhook path was replaced by this explicit pull/approval model.
router.post('/:id/send', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string);
  const invoice = await invoiceRepo.getById(id);

  if (!invoice) {
    res.status(404).json({ error: 'Накладная не найдена' });
    return;
  }

  if (invoice.status !== 'processed') {
    res.status(400).json({
      error: `Invoice must be in "processed" status, current: "${invoice.status}"`
    });
    return;
  }

  if (invoice.approved_for_1c) {
    return res.json({ data: { id, approved_for_1c: true }, message: 'Накладная уже в очереди 1С.' });
  }
  const purchaseIssue = await magPurchaseReview(id);
  if (purchaseIssue) return res.status(409).json({ error: purchaseIssue, code: 'purchase_review' });
  const onecAutomation = await automationRepo.get();
  const completeness = await storedInvoiceCompleteness(id);
  if (completeness.message) {
    return res.status(409).json({ error: completeness.message, code: 'incomplete_pages', completeness });
  }
  if (onecAutomation.payment_approval_threshold != null
      && (invoice.total_sum ?? 0) > onecAutomation.payment_approval_threshold
      && !(await approvalRepo.hasApproved(id, '1c'))) {
    const approval = await approvalRepo.create(id, '1c', req.user?.id ?? null, 'Автоматически создано по лимиту суммы');
    return res.status(409).json({
      error: `Сумма больше ${rub(onecAutomation.payment_approval_threshold)} — накладная ждёт согласования`,
      needs_approval: true,
      approval_id: approval.id,
    });
  }

  // Also try the legacy webhook if configured — backward compat for anyone
  // who has a webhook URL set up. If no webhook is configured, this is a no-op.
  try {
    await sendToWebhook(id);
  } catch {
    // Webhook is optional; ignore failures
  }

  // Primary flow: mark as approved so 1C picks it up on next /pending call
  await invoiceRepo.approveForOneC(id);

  const invForNotif = await invoiceRepo.getById(id);
  if (invForNotif) {
    emitNotification('approved_for_1c', {
      invoice_id: invForNotif.id,
      invoice_number: invForNotif.invoice_number,
      supplier: invForNotif.supplier,
      total_sum: invForNotif.total_sum,
    }, req.user?.id ?? null).catch(() => {});
  }

  void logIntegrationEvent({
    integration: '1c', event_type: 'approved', invoice_id: id,
    summary: `Накладная №${invForNotif?.invoice_number ?? id} одобрена для отправки в 1С`,
  });

  // If this invoice introduces new (unmatched) nomenclature, flag the catalog
  // for re-export. 1C's scheduled job pulls it back after creating the docs.
  // Флаг пер-тенантный — поднимаем его в компании владельца накладной. У
  // легаси-накладных без владельца берём компанию того, кто нажал «Отправить»:
  // это единственная известная компания в этом запросе, и она же увидит флаг.
  try {
    const syncOwnerId = invoice.owner_user_id ?? req.user?.id ?? null;
    if (syncOwnerId != null && await invoiceRepo.hasUnmatchedItems(id)) {
      await syncStateRepo.markNomenclatureSyncRequested(syncOwnerId);
      void logIntegrationEvent({
        integration: 'nomenclature', event_type: 'sync_requested', invoice_id: id,
        summary: `Накладная №${invForNotif?.invoice_number ?? id} содержит новые позиции — каталог 1С помечен к выгрузке`,
      });
    }
  } catch (e) {
    logger.warn('Failed to set nomenclature sync flag', { id, error: (e as Error).message });
  }

  res.json({
    data: { id, approved_for_1c: true },
    message: 'Накладная помечена для отправки в 1С. Загрузите через обработку в 1С.'
  });
});

// POST /api/invoices/:id/confirm — confirm sent to 1C.
// Called by 1C external processing after it successfully creates the document.
// Sets status = sent_to_1c AND clears approved_for_1c (because it's now done).
//
// Idempotent: if the invoice is already sent_to_1c, returns 200 with
// already_sent=true instead of mutating state. This protects against 1C
// network-retrying the same confirmation and causing duplicate purchase docs
// from being perceived as different invoices on the 1C side.
router.post('/:id/confirm', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string, 10);
  if (!Number.isFinite(id) || id <= 0) {
    res.status(400).json({ error: 'Неверный номер накладной' });
    return;
  }
  const invoice = await invoiceRepo.getById(id);

  if (!invoice) {
    res.status(404).json({ error: 'Накладная не найдена' });
    return;
  }

  if (invoice.status === 'sent_to_1c') {
    res.json({ data: { id, status: 'sent_to_1c', already_sent: true, sent_at: invoice.sent_at } });
    return;
  }

  const confirmed = await getDb().prepare(
    `UPDATE invoices SET status = 'sent_to_1c', sent_at = NOW(), approved_for_1c = 0,
     onec_status = 'posted', onec_error = NULL, onec_updated_at = NOW()
     WHERE id = ? AND status <> 'sent_to_1c'`
  ).run(id);
  if (!confirmed.changes) {
    const current = await invoiceRepo.getById(id);
    if (!current) return res.status(404).json({ error: 'Накладная не найдена' });
    return res.json({ data: { id, status: current.status, already_sent: true, sent_at: current.sent_at } });
  }

  const invConfirmed = await invoiceRepo.getById(id);
  if (invConfirmed) {
    emitNotification('sent_to_1c', {
      invoice_id: invConfirmed.id,
      invoice_number: invConfirmed.invoice_number,
      supplier: invConfirmed.supplier,
      total_sum: invConfirmed.total_sum,
    }, req.user?.id ?? null).catch(() => {});
  }

  void logIntegrationEvent({
    integration: '1c', event_type: 'sent', invoice_id: id,
    summary: `Накладная №${invConfirmed?.invoice_number ?? id} загружена в 1С (подтверждено)`,
  });

  res.json({ data: { id, status: 'sent_to_1c', already_sent: false } });
});

// POST /api/invoices/:id/reset — reset from sent_to_1c back to processed.
// Also clears approved_for_1c flag so user has to explicitly re-approve
// before 1C picks it up again (avoids accidental double-imports).
router.post('/:id/reset', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string);
  const invoice = await invoiceRepo.getById(id);

  if (!invoice) {
    res.status(404).json({ error: 'Накладная не найдена' });
    return;
  }

  const db = getDb();
  const reset = await db.prepare(
    `UPDATE invoices SET status = 'processed', sent_at = NULL, approved_for_1c = 0,
     approved_at = NULL, onec_pulled_at = NULL WHERE id = ? AND status = 'sent_to_1c'`
  ).run(id);
  if (!reset.changes) return res.status(409).json({ error: 'Сброс доступен только после подтверждения из 1С.' });
  void logIntegrationEvent({
    integration: '1c', event_type: 'reset', invoice_id: id,
    summary: `Статус накладной №${invoice.invoice_number ?? id} сброшен (можно отправить в 1С заново)`,
  });
  res.json({ data: { id, status: 'processed', approved_for_1c: false } });
});

// POST /api/invoices/:id/read — пометить прочитанной/непрочитанной. Body {read:boolean}.
// Персональная UX-операция компании: owner-scoped через invoiceOwnershipGuard (не admin-only).
router.post('/:id/read', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string);
  const invoice = await invoiceRepo.getById(id);
  if (!invoice) {
    res.status(404).json({ error: 'Накладная не найдена' });
    return;
  }
  const read = (req.body as { read?: boolean })?.read !== false; // по умолчанию true
  await invoiceRepo.setRead(id, read);
  res.json({ data: { id, read } });
});

// POST /api/invoices/:id/paid-externally — пометить «оплачено вне сервиса». Body {value:boolean}.
// Вынимает накладную из overdue-метки, карточки бэклога и обязательств «Операций».
router.post('/:id/paid-externally', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string);
  const invoice = await invoiceRepo.getById(id);
  if (!invoice) {
    res.status(404).json({ error: 'Накладная не найдена' });
    return;
  }
  const value = (req.body as { value?: boolean })?.value !== false; // по умолчанию true
  await invoiceRepo.setPaidExternally(id, value);
  void logIntegrationEvent({
    integration: 'sber',
    event_type: value ? 'paid_externally_set' : 'paid_externally_cleared',
    invoice_id: id,
    summary: value
      ? `Накладная №${invoice.invoice_number ?? id} помечена «оплачено вне сервиса»`
      : `С накладной №${invoice.invoice_number ?? id} снята отметка «оплачено вне сервиса»`,
  });
  res.json({ data: { id, paid_externally: value } });
});

// Заметки к накладной (2026-11-17, миграция 96). Своя компания — router.param('id').
type InvoiceComment = { id: number; author: string | null; body: string; created_at: string; user_id: number | null };
router.get('/:id/comments', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string);
  const rows = await getDb().prepare(
    'SELECT id, author, body, created_at, user_id FROM invoice_comments WHERE invoice_id = ? ORDER BY id'
  ).all<InvoiceComment>(id);
  res.json({ data: rows.map(r => ({ ...r, mine: r.user_id === req.user?.id })) });
});

router.post('/:id/comments', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string);
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (!body) { res.status(400).json({ error: 'Пустая заметка' }); return; }
  if (body.length > 2000) { res.status(400).json({ error: 'Заметка длиннее 2000 символов' }); return; }
  const invoice = await invoiceRepo.getById(id);
  if (!invoice) { res.status(404).json({ error: 'Накладная не найдена' }); return; }
  const result = await getDb().prepare(
    'INSERT INTO invoice_comments (invoice_id, owner_user_id, user_id, author, body) VALUES (?, ?, ?, ?, ?)'
  ).run(id, invoice.owner_user_id ?? null, req.user?.id ?? null, req.user?.username ?? null, body);
  const row = await getDb().prepare('SELECT id, author, body, created_at, user_id FROM invoice_comments WHERE id = ?')
    .get<InvoiceComment>(Number(result.lastInsertRowid));
  res.json({ data: { ...row, mine: true } });
});

router.delete('/:id/comments/:commentId', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string);
  const commentId = Number(req.params.commentId);
  if (!Number.isInteger(commentId) || commentId <= 0) { res.status(400).json({ error: 'bad comment id' }); return; }
  const result = await getDb().prepare(
    'DELETE FROM invoice_comments WHERE id = ? AND invoice_id = ? AND user_id <=> ?'
  ).run(commentId, id, req.user?.id ?? null);
  if (!result.changes) { res.status(404).json({ error: 'Заметка не найдена' }); return; }
  res.json({ data: { deleted: true } });
});

// POST /api/invoices/:id/pages-confirmed — «все страницы на месте»: человек сверил бумагу,
// разрыв в нумерации строк — не пропущенный лист (номер прочитан неверно или напечатан
// с пропуском). Снимает проверку полноты (отправка в 1С, автопилот, выдача 1С); value=false
// возвращает проверку. Правка — в журнале.
router.post('/:id/pages-confirmed', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string);
  const invoice = await invoiceRepo.getById(id);
  if (!invoice) {
    res.status(404).json({ error: 'Накладная не найдена' });
    return;
  }
  const value = (req.body as { value?: boolean })?.value !== false;
  const before = Number(invoice.pages_confirmed ?? 0) === 1;
  if (before !== value) {
    await getDb().prepare('UPDATE invoices SET pages_confirmed = ? WHERE id = ?').run(value ? 1 : 0, id);
    await logEdit({
      ownerUserId: invoice.owner_user_id, userId: req.user?.id ?? null, invoiceId: id,
      entity: 'invoice', field: 'pages_confirmed', oldValue: before, newValue: value,
    });
  }
  res.json({ data: { id, pages_confirmed: value, completeness: await storedInvoiceCompleteness(id) } });
});

// POST /api/invoices/:id/unapprove — withdraw the "Отправить в 1С" approval.
// Use when user wants to cancel the pending 1C upload before 1C has fetched it.
router.post('/:id/unapprove', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string);
  const invoice = await invoiceRepo.getById(id);

  if (!invoice) {
    res.status(404).json({ error: 'Накладная не найдена' });
    return;
  }

  if (!await invoiceRepo.unapproveForOneC(id)) {
    return res.status(409).json({ error: 'Накладная уже передана в 1С или снята с очереди. Обновите список.' });
  }
  void logIntegrationEvent({
    integration: '1c', event_type: 'unapproved', invoice_id: id,
    summary: `Отозвана отправка накладной №${invoice.invoice_number ?? id} в 1С`,
  });
  res.json({ data: { id, approved_for_1c: false } });
});

// Явное ручное объединение всего выбранного набора в одной транзакции.
router.post('/merge-selected', async (req: Request, res: Response) => {
  const { ids, target_id, confirm_different_numbers } = req.body ?? {};
  if (!Array.isArray(ids) || ids.length < 2 || ids.length > 20 || new Set(ids).size !== ids.length
    || ids.some(id => !Number.isSafeInteger(id) || id <= 0) || !Number.isSafeInteger(target_id) || !ids.includes(target_id)
    || (confirm_different_numbers !== undefined && typeof confirm_different_numbers !== 'boolean')) {
    res.status(400).json({ error: 'Выберите от 2 до 20 разных накладных и основную карточку из выбранных.' });
    return;
  }
  try {
    await mergeSelectedInvoicePages(ids, target_id, req.user!.id, confirm_different_numbers === true);
    res.json({ data: await invoiceRepo.getWithItems(target_id) });
  } catch (error) {
    if (error instanceof ManualMergeError) { res.status(error.status).json({ error: error.message }); return; }
    logger.error('Failed to merge selected invoices', { ids, targetId: target_id, error: (error as Error).message });
    res.status(500).json({ error: 'Не удалось завершить объединение. Обновите список перед повторной попыткой.' });
  }
});

// POST /api/invoices/:id/merge-into/:targetId — manually fold one invoice
// (source) into another (target). For cases where the dispatcher's automatic
// multi-page reconciliation missed a split invoice (e.g. OCR garbled both the
// supplier AND the number so no structural signal fired). Items move source →
// target, the source photo is carried over, the grand total = max(both totals)
// is applied, and the source row is deleted.
router.post('/:id/merge-into/:targetId', async (req: Request, res: Response) => {
  const sourceId = parseInt(req.params.id as string);
  const targetId = parseInt(req.params.targetId as string);

  if (!Number.isFinite(sourceId) || !Number.isFinite(targetId) || sourceId === targetId) {
    res.status(400).json({ error: 'sourceId и targetId должны быть разными накладными' });
    return;
  }

  const source = await invoiceRepo.getById(sourceId);
  const target = await invoiceRepo.getById(targetId);
  // :targetId охранник router.param не проверяет (он висит на :id/:invoiceId) —
  // без этой проверки свою накладную можно было влить в чужую (правило 19).
  if (!source || !target || target.owner_user_id !== req.user?.id) {
    res.status(404).json({ error: 'Накладная не найдена' });
    return;
  }
  // XML — цельный электронный документ: его строки точные, «страниц» у него
  // нет. Фото того же документа — дубль, его удаляют, а не вклеивают.
  if (isXmlInvoice(source) || isXmlInvoice(target)) {
    res.status(409).json({ error: 'Накладная из XML — цельный электронный документ, объединять её с другими нельзя. Лишнюю накладную удалите.' });
    return;
  }

  if (mergeBlockedByNumber(source, target)
      || (source.invoice_date && target.invoice_date && source.invoice_date !== target.invoice_date)
      || (source.supplier_inn && target.supplier_inn && source.supplier_inn !== target.supplier_inn)) {
    res.status(409).json({ error: 'У накладных различаются номер, дата или ИНН поставщика. Объединять их нельзя.' });
    return;
  }

  try {
    const result = await mergeInvoicePages(sourceId, targetId, req.user!.id);

    await logEdit({
      ownerUserId: target.owner_user_id, userId: req.user?.id ?? null, invoiceId: targetId,
      entity: 'invoice', field: 'merge_pages',
      oldValue: { ids: [targetId, sourceId], files: target.file_name },
      newValue: { id: targetId, files: result.files },
    });

    logger.info('Manual invoice merge', { sourceId, targetId });
    const merged = await invoiceRepo.getWithItems(targetId);
    res.json({ data: merged });
  } catch (err) {
    if (err instanceof ManualMergeError) { res.status(err.status).json({ error: err.message }); return; }
    logger.error('Failed to merge invoices', { sourceId, targetId, error: (err as Error).message });
    res.status(500).json({ error: 'Ошибка объединения накладных' });
  }
});

// POST /api/invoices/:id/remap — re-run nomenclature matching.
// Query param: ?all=true to also re-map items that already have a GUID.
// Useful after 1C catalog update — new items may be a better match for
// already-mapped lines.
router.post('/:id/remap', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string);
  const includeAll = req.query.all === 'true';
  const invoice = await invoiceRepo.getById(id);

  if (!invoice) {
    res.status(404).json({ error: 'Накладная не найдена' });
    return;
  }

  // Каталог и сопоставления пер-тенантные: работаем в области владельца
  // накладной, а не действующего пользователя — так админ, правящий чужую
  // накладную, всё равно видит каталог её компании.
  const mappingOwnerId = invoice.owner_user_id ?? -1;

  if (!mapper) {
    res.status(500).json({ error: 'Mapper not initialized' });
    return;
  }

  // Refresh mapper cache to pick up any new nomenclature
  mapper.invalidateCache();

  const items = await invoiceRepo.getItems(id);

  // Header total_sum recovery: invoices processed BEFORE the recalculateTotal
  // fix have a total_sum that was overwritten with Σ items. If raw_text is
  // a Claude JSON response and contains a bigger total_sum, prefer that —
  // it's the original "Всего к оплате" number the supplier signed under.
  // Harmless when raw_text has no total_sum or it matches the DB value.
  let restoredTotal = 0;
  let headerTotal = invoice.total_sum;
  if (invoice.raw_text) {
    const match = invoice.raw_text.match(/"total_sum"\s*:\s*(\d+(?:\.\d+)?)/);
    if (match) {
      const rawTotal = parseFloat(match[1]);
      if (isFinite(rawTotal) && rawTotal > 0 && (!headerTotal || rawTotal > headerTotal * 1.01)) {
        logger.info('Remap: restoring header total_sum from raw_text', {
          id, previous: headerTotal, restored: rawTotal,
        });
        // Extract vat_sum too, if present, to keep things coherent.
        const vatMatch = invoice.raw_text.match(/"vat_sum"\s*:\s*(\d+(?:\.\d+)?)/);
        const rawVat = vatMatch ? parseFloat(vatMatch[1]) : null;
        await invoiceRepo.updateInvoiceData(id, {
          total_sum: rawTotal,
          vat_sum: rawVat && isFinite(rawVat) ? rawVat : undefined,
        });
        headerTotal = rawTotal;
        restoredTotal = 1;
      }
    }
  }

  // Per-item VAT sanity check against header total_sum. This runs at ingest
  // in the watcher, but until now remap didn't retry it — so invoices stored
  // with mixed pre-VAT/post-VAT rows stayed broken forever. Do it first so
  // pack-transform below sees the corrected totals.
  let vatInflated = 0;
  // Строки электронного документа (XML) точные — «чинить» их НДС нечего.
  if (headerTotal != null && headerTotal > 0 && items.length > 0 && !isXmlInvoice(invoice)) {
    const vatFix = sanitizeItemVatPerItem(
      items.map(i => ({
        quantity: i.quantity, unit: i.unit, price: i.price, total: i.total,
        vat_rate: i.vat_rate,
      })),
      headerTotal,
    );
    if (vatFix.report.inflated > 0) {
      logger.info('Remap: per-item VAT sanity inflated lines', vatFix.report);
      for (let k = 0; k < items.length; k++) {
        const before = items[k];
        const after = vatFix.items[k];
        if (after.total !== before.total || after.price !== before.price) {
          await invoiceRepo.updateItemFields(before.id, {
            total: after.total ?? null,
            price: after.price ?? null,
          });
          // Reflect in the in-memory list so the pack-transform loop below
          // sees the corrected numbers.
          items[k] = { ...before, total: after.total ?? null, price: after.price ?? null };
          vatInflated++;
        }
      }
    }
  }

  let remapped = 0;
  let changed = 0;
  let legacyMapped = 0;
  let repacked = 0;
  let cleaned = 0;
  for (const item of items) {
    const alreadyMapped = !!item.onec_guid;
    // Skip mapping lookup for already-mapped items unless ?all=true, but still
    // run pack-transform below so a pack_size learned AFTER first ingest can
    // retroactively convert qty/unit (e.g. 7 шт ведра → 21 кг сельди).
    const shouldLookup = includeAll || !alreadyMapped;
    const mappingContext = { supplierInn: invoice.supplier_inn, supplierName: invoice.supplier };
    const result = shouldLookup ? await mapper.map(item.original_name, mappingOwnerId, mappingContext) : null;

    if (result?.onec_guid) {
      if (result.onec_guid !== item.onec_guid) changed++;
      await invoiceRepo.updateItemMapping(
        item.id,
        result.onec_guid,
        result.mapped_name,
        result.confidence,
        result.mapping_reason ?? null
      );
      remapped++;
    } else if (result?.source === 'legacy' && result.mapped_name !== item.original_name) {
      // Legacy mapping: no onec_guid, but we still have a known 1C name.
      // 1C's BSL code will resolve it via "НайтиИлиСоздатьНоменклатуру" by name.
      // Update the displayed name so the user sees the correct target even
      // without a catalog GUID. mapping_confidence set to 0.9 to match the
      // mapper's internal convention for legacy results.
      await invoiceRepo.updateItemMappingName(item.id, result.mapped_name, result.confidence, result.mapping_reason ?? null);
      legacyMapped++;
    } else if (
      result?.source === 'none' &&
      result.mapped_name &&
      result.mapped_name !== item.mapped_name
    ) {
      // Unmatched: refresh the editable «Название (1С)» with the cleaned name so
      // rows ingested before name-cleaning get fixed when the user re-maps.
      await invoiceRepo.updateItemMappingName(item.id, result.mapped_name, result.confidence, result.mapping_reason ?? null);
      cleaned++;
    }

    // Re-apply pack transform using the (possibly freshly-learned) pack_size
    // on the mapping. Watcher applies this once at ingest; without a repeat
    // here, mappings learned AFTER the invoice was first processed never
    // propagate. Idempotence guard inside applyPackTransform makes repeated
    // calls safe — if unit already matches pack_unit, nothing changes.
    //
    // When we skipped the mapper lookup above (already-mapped item without
    // ?all=true), fetch the current mapping directly so pack_size can still
    // be honoured.
    if ((await getEngineFlags()).units_v2) {
      const fresh = await invoiceRepo.getItemById(item.id);
      if (fresh && await reconvertStoredItem(fresh, invoice)) repacked++;
      continue;
    }
    const mappingForPack = result ?? await mapper.map(item.original_name, mappingOwnerId, mappingContext);
    // Prefer the unit from whatever catalog row this item resolves to —
    // either the mapping's guid (learned mapping) or the item's own guid
    // (freshly placed by LLM-remap without a mappings row yet). Without
    // this, pack-transform runs blind and can mangle rows whose 1C side
    // is countable (e.g. "Бутылка ПЭТ 0,3 …" → qty × 150 × 150).
    const packGuid = mappingForPack.onec_guid || item.onec_guid;
    const remapOnec1cUnit = packGuid
      ? (await onecNomenclatureRepo.getByGuid(packGuid, mappingOwnerId))?.unit ?? null
      : null;
    const resolved = resolveAndApplyPackTransform(
      { quantity: item.quantity, unit: item.unit, price: item.price, total: item.total },
      item.original_name,
      mappingForPack.pack_size,
      mappingForPack.pack_unit,
      mappingForPack.mapped_name,
      remapOnec1cUnit,
    );
    const before = { qty: item.quantity, unit: item.unit, price: item.price };
    const after = resolved.item;
    if (
      after.quantity !== before.qty
      || after.unit !== before.unit
      || after.price !== before.price
    ) {
      await invoiceRepo.updateItemFields(item.id, {
        quantity: after.quantity ?? null,
        unit: after.unit ?? null,
        price: after.price ?? null,
      });
      repacked++;
    }
  }

  // Totals may have shifted if pack-transform changed any prices (it shouldn't
  // — total is preserved — but flag mismatches regardless).
  await invoiceRepo.recalculateTotal(id);

  logger.info('Re-mapped invoice items', { id, remapped, legacyMapped, changed, repacked, cleaned, vatInflated, restoredTotal, total: items.length, all: includeAll });
  res.json({ data: { id, remapped, legacyMapped, changed, repacked, cleaned, vatInflated, restoredTotal, total: items.length } });
});

// POST /api/invoices/:id/llm-remap — ask Claude to map items against the
// current 1C catalog. By default only touches items where onec_guid IS NULL
// (fill-in-the-gaps mode). Pass ?all=true to also reconsider already-mapped
// items — useful when the catalog grew or the existing mapping is dubious.
//
// When all=true and Claude returns null for an already-mapped item we LEAVE
// the existing guid in place (Claude's null is "no better candidate", not
// "unmap this"). pack_size / unit_override from the LLM are applied only
// for items whose guid actually changed or that were unmapped before — we
// don't re-repack rows that already have correct numbers.
//
// Логика — в src/services/llmRemap.ts (ею же пользуется массовый подбор для
// «Очереди в 1С», POST /api/queue/llm-map). С mapping_v2 выбор ИИ проходит те
// же проверки, что при распознавании: подтверждённое правило, «не это», атрибуты.
router.post('/:id/llm-remap', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string);
  const includeAll = req.query.all === 'true' || req.query.all === '1';
  const invoice = await invoiceRepo.getById(id);
  if (!invoice) {
    res.status(404).json({ error: 'Накладная не найдена' });
    return;
  }

  let outcome: Awaited<ReturnType<typeof llmRemapInvoice>>;
  try {
    outcome = await llmRemapInvoice(invoice, { includeAll, userId: req.user?.id ?? null });
  } catch (err) {
    if (err instanceof AiUnavailableError) {
      res.status(503).json({ error: `Подбор ИИ сейчас недоступен: ${err.text}` });
      return;
    }
    throw err;
  }
  if (!outcome.ok) {
    res.status(outcome.status).json({ error: outcome.error });
    return;
  }
  res.json({ data: outcome.data });
});

// DELETE /api/invoices/:id — delete invoice, its items, and associated files
router.delete('/:id', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string);
  const invoice = await invoiceRepo.getById(id);

  if (!invoice) {
    res.status(404).json({ error: 'Накладная не найдена' });
    return;
  }

  try {
    if (invoice.owner_user_id != null && await recognitionJobRepo.processingInvoice(id, invoice.owner_user_id, invoice.file_hash)) {
      return res.status(409).json({ error: 'Накладная сейчас распознаётся. Дождитесь завершения обработки' });
    }
    // В корзину на 30 дней (фото остаются до очистки) — «Вернуть» на странице «Корзина».
    const trashId = await trashRepo.moveToTrash(id, req.user?.id ?? null, 'manual');
    if (invoice.owner_user_id != null) await recognitionJobRepo.cancelInvoice(id, invoice.owner_user_id, invoice.file_hash);

    res.json({ data: { id, deleted: true, trash_id: trashId } });
  } catch (err) {
    logger.error('Failed to delete invoice', { id, error: (err as Error).message });
    res.status(500).json({ error: 'Ошибка удаления накладной' });
  }
});

// Validate a batch `{ids}` body and load the invoices, enforcing that EVERY id
// belongs to the caller (same preflight as delete-batch — a mixed-owner batch
// must not partially act, and 404 avoids leaking another tenant's ids). Returns
// the loaded invoices, or null after already sending the error response.
async function loadOwnedBatch(req: Request, res: Response): Promise<Invoice[] | null> {
  const rawIds = req.body?.ids;
  if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > 500) {
    res.status(400).json({ error: 'ids must be a non-empty array with at most 500 entries' });
    return null;
  }
  if (rawIds.some(id => !Number.isInteger(id) || id <= 0)) {
    res.status(400).json({ error: 'every invoice id must be a positive integer' });
    return null;
  }
  const ids = [...new Set(rawIds as number[])];
  const invoices = await Promise.all(ids.map(id => invoiceRepo.getById(id)));
  const loaded: Invoice[] = [];
  for (const invoice of invoices) {
    if (!invoice || invoice.owner_user_id !== req.user?.id) {
      res.status(404).json({ error: 'Накладная не найдена' });
      return null;
    }
    loaded.push(invoice);
  }
  return loaded;
}

// POST /api/invoices/send-1c-batch — mass "→ 1С" (approve) for selected invoices.
router.post('/send-1c-batch', async (req: Request, res: Response) => {
  const invoices = await loadOwnedBatch(req, res);
  if (!invoices) return;
  const result = await bulkSend1c(invoices, req.header('X-API-Key') ?? '');
  res.json({ data: result });
});

// POST /api/invoices/send-ready — «Отправить все готовые в 1С» (2026-11-17): все накладные
// своей компании в состоянии «Готовы к 1С» (тот же INVOICE_VIEW_SQL.ready, что у фильтра),
// не только отмеченные на странице. { dry_run: true } — сколько и на какую сумму.
router.post('/send-ready', async (req: Request, res: Response) => {
  const ownerId = req.user?.id;
  if (ownerId == null) { res.status(401).json({ error: 'Нужно войти заново' }); return; }
  const ready = await invoiceRepo.getAll(undefined, 500, 0, ownerId, { view: 'ready' });
  if (req.body?.dry_run === true) {
    const sum = ready.reduce((acc, inv) => acc + (Number(inv.total_sum) || 0), 0);
    res.json({ data: { count: ready.length, total_sum: Math.round(sum * 100) / 100 } });
    return;
  }
  const result = await bulkSend1c(ready, req.header('X-API-Key') ?? '');
  res.json({ data: result });
});

// POST /api/invoices/send-sber-batch — mass "→ Сбер" (create payment drafts).
router.post('/send-sber-batch', async (req: Request, res: Response) => {
  const invoices = await loadOwnedBatch(req, res);
  if (!invoices) return;
  const result = await bulkSendSber(invoices, req.header('X-API-Key') ?? '');
  res.json({ data: result });
});

// Дубликаты своей компании, загруженные за последние 24 часа, которые можно удалить:
// признак тот же, что у «Возможный дубликат» в списке (REVIEW_REASON_SQL), он никогда
// не помечает «оригинал» группы — самая ранняя или уже отправленная накладная остаётся.
// Не трогаем то, что уже ушло дальше: одобрено или отправлено в 1С, есть платёжка
// или отметка «оплачено».
type RecentDuplicate = {
  id: number; invoice_number: string | null; supplier: string | null; duplicate_of: number | null; file_hash: string | null;
};
async function recentDuplicatesForDeletion(ownerId: number): Promise<RecentDuplicate[]> {
  return getDb().prepare(
    `SELECT invoices.id, invoices.invoice_number, invoices.supplier, invoices.duplicate_of, invoices.file_hash
       FROM invoices
      WHERE invoices.owner_user_id = ?
        AND invoices.created_at >= NOW() - INTERVAL 24 HOUR
        AND invoices.status IN ('processed', 'duplicate')
        AND COALESCE(invoices.approved_for_1c, 0) = 0
        AND invoices.sent_at IS NULL
        AND COALESCE(invoices.paid_externally, 0) = 0
        AND NOT EXISTS (SELECT 1 FROM sber_payments dp WHERE dp.invoice_id = invoices.id)
        AND (${REVIEW_REASON_SQL}) = 'duplicate'
      ORDER BY invoices.id`
  ).all<RecentDuplicate>(ownerId);
}

// POST /api/invoices/delete-duplicates — «Удалить дубликаты за 24 часа».
// { dry_run: true } — только показать, что будет удалено; { ids } — удалить из
// показанного то, что всё ещё дубликат (новое, появившееся после показа, не трогаем).
router.post('/delete-duplicates', async (req: Request, res: Response) => {
  const ownerId = req.user?.id;
  if (ownerId == null) { res.status(401).json({ error: 'Нужно войти заново' }); return; }
  const candidates = await recentDuplicatesForDeletion(ownerId);
  if (req.body?.dry_run === true) {
    res.json({ data: { count: candidates.length, invoices: candidates.map(({ file_hash: _h, ...row }) => row) } });
    return;
  }
  const rawIds = req.body?.ids;
  if (!Array.isArray(rawIds) || rawIds.length > 500 || rawIds.some(id => !Number.isInteger(id) || id <= 0)) {
    res.status(400).json({ error: 'ids must be an array of positive integers (at most 500)' });
    return;
  }
  const wanted = new Set(rawIds as number[]);
  let deleted = 0;
  let skipped = 0;
  for (const row of candidates) {
    if (!wanted.has(row.id)) continue;
    try {
      if (await recognitionJobRepo.processingInvoice(row.id, ownerId, row.file_hash)) { skipped++; continue; }
      await trashRepo.moveToTrash(row.id, ownerId, 'duplicates_24h');
      await recognitionJobRepo.cancelInvoice(row.id, ownerId, row.file_hash);
      deleted++;
    } catch (err) {
      skipped++;
      logger.error('Failed to delete duplicate invoice', { id: row.id, error: (err as Error).message });
    }
  }
  logger.info('Deleted recent duplicate invoices', { ownerId, deleted, skipped, requested: wanted.size });
  res.json({ data: { deleted, skipped, total: wanted.size } });
});

// POST /api/invoices/delete-batch — delete multiple invoices
router.post('/delete-batch', async (req: Request, res: Response) => {
  const rawIds = req.body?.ids;
  if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > 500) {
    res.status(400).json({ error: 'ids must be a non-empty array with at most 500 entries' });
    return;
  }

  if (rawIds.some(id => !Number.isInteger(id) || id <= 0)) {
    res.status(400).json({ error: 'every invoice id must be a positive integer' });
    return;
  }

  const ids = [...new Set(rawIds as number[])];
  const invoices = await Promise.all(ids.map(id => invoiceRepo.getById(id)));
  for (const invoice of invoices) {
    const visible = invoice && invoice.owner_user_id === req.user?.id;
    if (!visible) {
      // Preflight the whole batch before deleting anything. A mixed-owner batch
      // must not partially succeed, and 404 avoids leaking another tenant's ids.
      res.status(404).json({ error: 'Накладная не найдена' });
      return;
    }
  }

  let deleted = 0;

  for (const id of ids) {
    try {
      const invoice = await invoiceRepo.getById(id);
      if (invoice?.owner_user_id != null && await recognitionJobRepo.processingInvoice(id, invoice.owner_user_id, invoice.file_hash)) continue;
      await trashRepo.moveToTrash(id, req.user?.id ?? null, 'batch');
      if (invoice?.owner_user_id != null) await recognitionJobRepo.cancelInvoice(id, invoice.owner_user_id, invoice.file_hash);
      deleted++;
    } catch (err) {
      logger.error('Failed to delete invoice in batch', { id, error: (err as Error).message });
    }
  }

  res.json({ data: { deleted, total: ids.length } });
});

// POST /api/invoices/canonicalize-suppliers — retroactively rewrite supplier
// names in existing invoices to the canonical form (ООО "Name" / ИП Name).
// Safe to run repeatedly — canonicalizeSupplierName is idempotent.
// Scoped to the caller's own company (rules 19 & 34: unconditional tenant isolation).
router.post('/canonicalize-suppliers', requireAdmin, async (req: Request, res: Response) => {
  const ownerId = ownerScopeFor(req);
  if (ownerId == null) {
    res.status(401).json({ error: 'Нужно войти заново' });
    return;
  }
  const db = getDb();
  const rows = await db.prepare(
    `SELECT id, supplier FROM invoices WHERE owner_user_id = ? AND supplier IS NOT NULL AND supplier != ''`
  ).all<{ id: number; supplier: string }>(ownerId);

  const update = db.prepare('UPDATE invoices SET supplier = ? WHERE id = ? AND owner_user_id = ?');
  let updated = 0;
  const changes: Array<{ id: number; before: string; after: string }> = [];

  for (const row of rows) {
    const canonical = canonicalizeSupplierName(row.supplier);
    if (canonical && canonical !== row.supplier) {
      await update.run(canonical, row.id, ownerId);
      updated++;
      if (changes.length < 20) {
        changes.push({ id: row.id, before: row.supplier, after: canonical });
      }
    }
  }

  logger.info('Canonicalized supplier names', { ownerId, total: rows.length, updated });
  res.json({
    data: {
      scanned: rows.length,
      updated,
      sample_changes: changes,
    },
  });
});

// POST /api/invoices/reprocess — move files from processed/failed back to inbox
// Used to retrigger OCR+parsing after parser improvements, or to retry failed invoices.
// Body: { file_names: string[], wait_for_completion?: boolean }
// Sequential: moves file, waits for processing (DB poll) before moving next.
// This matters for multi-page merging where page N+1 must find page N's DB record.
router.post('/reprocess', requireAdmin, async (req: Request, res: Response) => {
  const { file_names, wait_for_completion = true } = req.body as {
    file_names?: unknown;
    wait_for_completion?: boolean;
  };

  if (!Array.isArray(file_names) || file_names.length === 0) {
    res.status(400).json({ error: 'file_names must be a non-empty array of strings' });
    return;
  }
  if (file_names.some(f => typeof f !== 'string' || !f)) {
    res.status(400).json({ error: 'Each file_name must be a non-empty string' });
    return;
  }

  const results: Array<{ file: string; status: string; from?: string; invoice_id?: number; error?: string }> = [];

  for (let i = 0; i < file_names.length; i++) {
    // Path-traversal protection: take basename only
    const fileName = path.basename(file_names[i] as string);

    const processedPath = path.join(config.processedDir, fileName);
    const failedPath = path.join(config.failedDir, fileName);
    const inboxPath = path.join(config.inboxDir, fileName);

    let source: string | null = null;
    let sourceLabel = '';
    if (fs.existsSync(processedPath)) {
      source = processedPath;
      sourceLabel = 'processed';
    } else if (fs.existsSync(failedPath)) {
      source = failedPath;
      sourceLabel = 'failed';
    }

    if (!source) {
      results.push({ file: fileName, status: 'not_found' });
      continue;
    }

    try {
      // Move file to inbox — the chokidar file watcher will pick it up
      fs.renameSync(source, inboxPath);
      logger.info('Reprocess: moved file to inbox', { file: fileName, from: sourceLabel });

      if (wait_for_completion) {
        // Poll DB for processing completion (max 90s)
        const invoiceId = await waitForProcessed(fileName, 90000);
        if (invoiceId) {
          results.push({ file: fileName, status: 'processed', from: sourceLabel, invoice_id: invoiceId });
        } else {
          results.push({ file: fileName, status: 'timeout', from: sourceLabel });
        }
      } else {
        results.push({ file: fileName, status: 'moved', from: sourceLabel });
      }
    } catch (err) {
      results.push({ file: fileName, status: 'error', error: (err as Error).message });
    }
  }

  res.json({ data: { results } });
});

/**
 * Poll for an invoice record with this fileName to reach a terminal status
 * (processed, sent_to_1c, or error). Returns the invoice id on success,
 * null on timeout.
 */
async function waitForProcessed(fileName: string, timeoutMs: number): Promise<number | null> {
  const start = Date.now();
  const terminalStatuses = ['processed', 'sent_to_1c', 'error'];

  while (Date.now() - start < timeoutMs) {
    const inv = await invoiceRepo.findRecentByFileName(fileName, 10);
    if (inv && terminalStatuses.includes(inv.status)) {
      return inv.id;
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  return null;
}

// PUT /api/invoices/:invoiceId/items/:itemId/map — set or clear onec_guid for a single line item.
//
// When setting (onec_guid is a non-empty string):
//   - Validates the onec_guid exists in onec_nomenclature
//   - Updates invoice_items.onec_guid + mapped_name (to the 1C catalog name)
//   - Upserts nomenclature_mappings for this scan name → onec_guid (learned mapping)
//   - Records supplier usage (times_seen, last_seen_*)
//   - Invalidates mapper cache so the next invoice benefits immediately
//
// When clearing (onec_guid is null, empty string, whitespace):
//   - Clears invoice_items.onec_guid on this item only
//   - Reverts invoice_items.mapped_name to the original_name (raw scan text)
//   - Does NOT touch nomenclature_mappings — clearing one invoice's mapping must not
//     corrupt the global learned mapping that other invoices may still depend on
//   - Invalidates mapper cache (no-op in practice since learned mapping is unchanged,
//     but cheap and defensive)
//
// All mutations are wrapped in a single DB transaction so partial failure cannot
// leave inconsistent state across invoice_items / nomenclature_mappings / mapping_supplier_usage.
router.put('/:invoiceId/items/:itemId/map', async (req: Request, res: Response) => {
  const invoiceId = parseInt(req.params.invoiceId as string, 10);
  const itemId = parseInt(req.params.itemId as string, 10);
  if (Number.isNaN(invoiceId) || Number.isNaN(itemId)) {
    res.status(400).json({ error: 'invalid invoiceId or itemId' });
    return;
  }

  // Normalize onec_guid: empty string / whitespace / missing → null, otherwise trimmed string
  const body = req.body as {
    onec_guid?: string | null;
    pack_size?: number | null;
    pack_unit?: string | null;
  } | undefined;
  const rawGuid = body?.onec_guid;
  const onec_guid: string | null =
    typeof rawGuid === 'string' && rawGuid.trim() !== '' ? rawGuid.trim() : null;

  // Pack fields: accept number (optionally via string), non-positive / NaN → null
  const rawPackSize = body?.pack_size;
  const packSizeNum = rawPackSize == null ? null : Number(rawPackSize);
  const pack_size: number | null =
    packSizeNum != null && isFinite(packSizeNum) && packSizeNum > 0 ? packSizeNum : null;
  const rawPackUnit = body?.pack_unit;
  const pack_unit: string | null =
    typeof rawPackUnit === 'string' && rawPackUnit.trim() !== '' ? rawPackUnit.trim() : null;

  const invoice = await invoiceRepo.getById(invoiceId);
  if (!invoice) {
    res.status(404).json({ error: 'Накладная не найдена' });
    return;
  }

  // Каталог и сопоставления пер-тенантные: работаем в области владельца
  // накладной, а не действующего пользователя — так админ, правящий чужую
  // накладную, всё равно видит каталог её компании.
  const mappingOwnerId = invoice.owner_user_id ?? -1;
  const item = await invoiceRepo.getItemById(itemId);
  if (!item || item.invoice_id !== invoiceId) {
    res.status(404).json({ error: 'Строка накладной не найдена' });
    return;
  }
  const parentInvoice = await invoiceRepo.getById(invoiceId);
  if (!parentInvoice || parentInvoice.owner_user_id !== req.user?.id) {
    res.status(404).json({ error: 'Строка накладной не найдена' });
    return;
  }

  // If setting a mapping, validate the GUID exists in the synced catalog
  let resolvedName: string | null = null;
  if (onec_guid) {
    const onecRow = await onecNomenclatureRepo.getByGuid(onec_guid, mappingOwnerId);
    if (!onecRow) {
      res.status(400).json({ error: 'Такой позиции нет в каталоге 1С — обновите каталог' });
      return;
    }
    resolvedName = onecRow.name;
  }

  // Display name: 1C catalog name when mapping is set, raw scan text when clearing
  const displayName = onec_guid ? resolvedName : item.original_name;

  // If pack transform is provided alongside the mapping, compute the new
  // quantity/unit/price BEFORE the transaction so we can write them atomically
  // with the mapping change. Total is preserved unchanged.
  const engineFlags = await getEngineFlags();
  const unitsV2 = engineFlags.units_v2;
  const mappingV2 = engineFlags.mapping_v2;
  const applyPack = !unitsV2 && onec_guid != null && pack_size != null && pack_unit != null;
  let transformedQty: number | null = item.quantity;
  let transformedUnit: string | null = item.unit;
  let transformedPrice: number | null = item.price;
  if (applyPack && item.quantity != null && item.quantity > 0) {
    const total = item.total != null
      ? item.total
      : (item.price != null ? item.price * item.quantity : null);
    const newQty = item.quantity * (pack_size as number);
    const newPrice = total != null && newQty > 0 ? total / newQty : item.price;
    transformedQty = newQty;
    transformedUnit = pack_unit;
    transformedPrice = newPrice;
  }

  // All mutations in one transaction (AsyncLocalStorage binds getDb() to this txn)
  await getDb().transaction(async () => {
    await invoiceRepo.mapItem(itemId, onec_guid, displayName);

    // Write transformed quantity/unit/price on the item if applicable
    if (applyPack) {
      await invoiceRepo.updateItemQuantity(itemId, transformedQty, transformedUnit, transformedPrice);
    }

    // Learning loop: only touch the global nomenclature_mappings when SETTING.
    // Clearing a single invoice item's mapping must not corrupt a learned mapping
    // that other invoices may still rely on. Pack fields are persisted alongside
    // only when explicitly provided — if the caller omits them, any existing
    // pack values on the learned mapping are preserved (we can't tell from an
    // empty body whether the user wanted to clear or just didn't re-send them).
    if (onec_guid && mappingV2) {
      // Ручной выбор = подтверждённое правило (важнее выбора ИИ, не
      // перезаписывается им). Если эту позицию раньше отклоняли — снимаем.
      await mappingRepo.confirm(item.original_name, onec_guid, resolvedName as string, mappingOwnerId, req.user?.id ?? null);
      await rejectionRepo.clear(mappingOwnerId, itemNameKey(item.original_name), onec_guid);
    }
    if (onec_guid && !mappingV2) {
      const upsertPayload: Parameters<typeof mappingRepo.upsert>[0] = {
        scanned_name: item.original_name,
        mapped_name_1c: resolvedName as string,
        onec_guid,
      };
      if (applyPack) {
        upsertPayload.pack_size = pack_size;
        upsertPayload.pack_unit = pack_unit;
      }
      await mappingRepo.upsert(upsertPayload, mappingOwnerId);
    }
    if (onec_guid) {
      const supplierKey = makeSupplierKey(invoice.supplier_inn, invoice.supplier);
      if (supplierKey) {
        await supplierMappingRepo.upsert({
          supplierKey,
          scannedName: item.original_name,
          mappedName: resolvedName as string,
          onecGuid: onec_guid,
        }, mappingOwnerId);
      }
    }
  });
  // Invalidate mapper cache so the next fuzzy lookup rebuilds
  if (mapper) mapper.invalidateCache(mappingOwnerId);

  if (mappingV2) {
    // Прежняя позиция, которую человек заменил или очистил, — «не это» для
    // этого товара: подбор больше её не предложит.
    if (item.onec_guid && item.onec_guid !== onec_guid) {
      await rejectionRepo.add(mappingOwnerId, itemNameKey(item.original_name), item.onec_guid, item.original_name, req.user?.id ?? null);
    }
    if (onec_guid) await invoiceRepo.setItemConfidence(itemId, 1);
  }

  if (!onec_guid && isMagSupply(mappingOwnerId, item.original_name)) {
    const fresh = await invoiceRepo.getItemById(itemId);
    if (fresh) await reconvertStoredItem(fresh, invoice, { onecGuid: null });
  }
  if (unitsV2 && onec_guid) {
    // Упаковку, подтверждённую человеком («1 шт = 50 кг»), запоминаем как
    // правило для этого товара у этого поставщика — а не как глобальную
    // упаковку сопоставления, которая «протекала» на другие размеры.
    const target = (await onecNomenclatureRepo.getByGuid(onec_guid, mappingOwnerId))?.unit ?? null;
    const rawUnit = canonUnit(item.raw_unit ?? item.unit)?.unit ?? null;
    const packU = pack_unit ? canonUnit(pack_unit) : null;
    const targetU = target ? canonUnit(target) : null;
    if (pack_size && packU && targetU && packU.cls === targetU.cls && invoice.owner_user_id != null) {
      await itemUnitRuleRepo.upsert(invoice.owner_user_id, {
        supplierKey: makeSupplierKey(invoice.supplier_inn, invoice.supplier),
        nameKey: itemNameKey(item.original_name),
        rawUnit,
        targetUnit: targetU.unit,
        factor: (pack_size * packU.toBase) / targetU.toBase,
        source: 'user',
        note: `1 ${rawUnit ?? 'ед.'} = ${pack_size} ${packU.unit} (указано при сопоставлении)`,
        createdBy: req.user?.id ?? null,
      });
    }
    const fresh = await invoiceRepo.getItemById(itemId);
    if (fresh) await reconvertStoredItem(fresh, invoice, { onecGuid: onec_guid, mappedName: resolvedName, force: true });
    await invoiceRepo.recalculateTotal(invoiceId);
  }

  await logEdit({
    ownerUserId: invoice.owner_user_id, userId: req.user?.id ?? null, invoiceId, itemId,
    entity: 'mapping', field: 'onec_guid', oldValue: item.onec_guid, newValue: onec_guid,
    context: {
      original_name: item.original_name, old_name: item.mapped_name, new_name: displayName,
      supplier_inn: invoice.supplier_inn, supplier: invoice.supplier,
      pack: applyPack ? { pack_size, pack_unit } : null,
    },
  });

  const updatedItem = await invoiceRepo.getItemById(itemId);
  if (!updatedItem) {
    res.status(500).json({ error: 'Не удалось получить обновлённую строку' });
    return;
  }
  res.json({ data: updatedItem });
});

// POST /api/invoices/:id/confirm-mappings — «Подтвердить сопоставления»:
// все текущие позиции 1С строк становятся подтверждёнными правилами (важнее
// выбора ИИ), уверенность строк — 1.0 (пакет v2, п.8).
router.post('/:id/confirm-mappings', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string, 10);
  const invoice = await invoiceRepo.getById(id);
  if (!invoice || invoice.owner_user_id !== req.user?.id) return res.status(404).json({ error: 'Накладная не найдена' });
  const owner = invoice.owner_user_id;
  if (owner == null) return res.status(400).json({ error: 'У накладной нет владельца' });
  const items = await invoiceRepo.getItems(id);
  let confirmed = 0;
  for (const it of items) {
    if (!it.onec_guid) continue;
    const onec = await onecNomenclatureRepo.getByGuid(it.onec_guid, owner);
    if (!onec) continue;
    await mappingRepo.confirm(it.original_name, it.onec_guid, onec.name, owner, req.user?.id ?? null);
    await invoiceRepo.setItemConfidence(it.id, 1);
    confirmed++;
  }
  if (mapper) mapper.invalidateCache(owner);
  await logEdit({
    ownerUserId: owner, userId: req.user?.id ?? null, invoiceId: id,
    entity: 'mapping', field: 'confirm_all', oldValue: null, newValue: { confirmed },
    context: { supplier: invoice.supplier, supplier_inn: invoice.supplier_inn },
  });
  res.json({ data: { confirmed, total: items.length } });
});

// GET /api/invoices/:invoiceId/items/:itemId/candidates — топ позиций 1С для
// выбора в один клик (без отклонённых; с пометкой противоречия атрибутов).
router.get('/:invoiceId/items/:itemId/candidates', async (req: Request, res: Response) => {
  const ctx = await loadOwnedItem(req, res);
  if (!ctx) return;
  if (!mapper || ctx.invoice.owner_user_id == null) return res.json({ data: [] });
  const list = await mapper.getCandidates(ctx.item.original_name, ctx.invoice.owner_user_id, 5);
  res.json({ data: list.filter(c => c.guid !== ctx.item.onec_guid).slice(0, 3) });
});

/** Строка + её накладная с проверкой владельца (для маршрутов пересчёта строки). */
async function loadOwnedItem(req: Request, res: Response): Promise<{ item: InvoiceItem; invoice: NonNullable<Awaited<ReturnType<typeof invoiceRepo.getById>>> } | null> {
  const invoiceId = parseInt(req.params.invoiceId as string, 10);
  const itemId = parseInt(req.params.itemId as string, 10);
  if (!Number.isFinite(invoiceId) || !Number.isFinite(itemId)) { res.status(400).json({ error: 'invalid invoiceId or itemId' }); return null; }
  const item = await invoiceRepo.getItemById(itemId);
  const invoice = await invoiceRepo.getById(invoiceId);
  if (!item || item.invoice_id !== invoiceId || !invoice || invoice.owner_user_id !== req.user?.id) {
    res.status(404).json({ error: 'Строка накладной не найдена' });
    return null;
  }
  return { item, invoice };
}

// Quantity confirmation can also save an explicitly requested supplier weight rule.
router.post('/:invoiceId/items/:itemId/quantity-confirmation', async (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Требуется вход' });
  try {
    const data = await confirmItemQuantity(Number(req.params.invoiceId), Number(req.params.itemId), req.user.id, req.body ?? {});
    return res.json({ data });
  } catch (error) {
    if (error instanceof QuantityConfirmationError) return res.status(error.status).json({ error: error.message });
    throw error;
  }
});

// POST /api/invoices/:invoiceId/items/:itemId/reconvert — пересчитать строку в
// единицу 1С от значений «как в накладной» (явное действие человека: работает
// и для строк, созданных до v2).
router.post('/:invoiceId/items/:itemId/reconvert', async (req: Request, res: Response) => {
  const ctx = await loadOwnedItem(req, res);
  if (!ctx) return;
  const before = { quantity: ctx.item.quantity, unit: ctx.item.unit, price: ctx.item.price };
  await reconvertStoredItem(ctx.item, ctx.invoice, { force: true });
  await invoiceRepo.recalculateTotal(ctx.invoice.id);
  const after = await invoiceRepo.getItemById(ctx.item.id);
  await logEdit({
    ownerUserId: ctx.invoice.owner_user_id, userId: req.user?.id ?? null, invoiceId: ctx.invoice.id, itemId: ctx.item.id,
    entity: 'item', field: 'reconvert', oldValue: before,
    newValue: after ? { quantity: after.quantity, unit: after.unit, price: after.price } : null,
    context: { original_name: ctx.item.original_name, note: after?.conv_note ?? null, flag: after?.qty_flag ?? null },
  });
  res.json({ data: after });
});

// POST /api/invoices/:invoiceId/items/:itemId/revert-raw — вернуть строку «как
// в накладной»: количество/единица/цена/сумма = raw_*.
router.post('/:invoiceId/items/:itemId/revert-raw', async (req: Request, res: Response) => {
  const ctx = await loadOwnedItem(req, res);
  if (!ctx) return;
  const it = ctx.item;
  if (it.raw_quantity == null && it.raw_unit == null) return res.status(400).json({ error: 'У строки нет значений «как в накладной»' });
  await invoiceRepo.updateItemConversion(it.id, {
    quantity: it.raw_quantity ?? it.quantity, unit: it.raw_unit ?? it.unit, price: it.raw_price ?? it.price,
    total: it.raw_total ?? it.total,
    conv_factor: 1, conv_source: 'manual', conv_note: 'возвращено как в накладной', qty_flag: null, qty_flag_note: null,
  });
  await invoiceRepo.recalculateTotal(ctx.invoice.id);
  const after = await invoiceRepo.getItemById(it.id);
  await logEdit({
    ownerUserId: ctx.invoice.owner_user_id, userId: req.user?.id ?? null, invoiceId: ctx.invoice.id, itemId: it.id,
    entity: 'item', field: 'revert_raw', oldValue: { quantity: it.quantity, unit: it.unit, price: it.price, total: it.total },
    newValue: after ? { quantity: after.quantity, unit: after.unit, price: after.price, total: after.total } : null,
    context: { original_name: it.original_name },
  });
  res.json({ data: after });
});

// POST /api/invoices/:invoiceId/items/:itemId/unit-rule — «Запомнить пересчёт»:
// body { factor, target_unit?, all_suppliers? }. factor — сколько единиц 1С в
// одной единице накладной (1 шт батона = 0,4 кг → 0.4). Создаёт правило
// «поставщик + товар» (или для товара у любого поставщика) и пересчитывает строку.
// «Всё в кг»: единица правила — кг (и у строки без позиции 1С), правило в другую
// единицу пересчёт всё равно не применил бы.
router.post('/:invoiceId/items/:itemId/unit-rule', async (req: Request, res: Response) => {
  const ctx = await loadOwnedItem(req, res);
  if (!ctx) return;
  const body = (req.body ?? {}) as { factor?: unknown; target_unit?: unknown; all_suppliers?: unknown };
  const factor = Number(body.factor);
  if (!Number.isFinite(factor) || factor <= 0 || factor > 100000) return res.status(400).json({ error: 'factor должен быть положительным числом' });
  if (ctx.invoice.owner_user_id == null) return res.status(400).json({ error: 'У накладной нет владельца' });
  const onecUnit = ctx.item.onec_guid
    ? (await onecNomenclatureRepo.getByGuid(ctx.item.onec_guid, ctx.invoice.owner_user_id))?.unit ?? null
    : null;
  const target = (!isMagSupply(ctx.invoice.owner_user_id, ctx.item.original_name) && await companyAllKg(ctx.invoice.owner_user_id))
    ? canonUnit('кг')
    : canonUnit(typeof body.target_unit === 'string' ? body.target_unit : onecUnit);
  if (!target) return res.status(400).json({ error: 'Не известна единица 1С для строки — сначала сопоставьте позицию' });
  const rawUnit = canonUnit(ctx.item.raw_unit ?? ctx.item.unit)?.unit ?? null;
  const supplierKey = body.all_suppliers === true ? null : makeSupplierKey(ctx.invoice.supplier_inn, ctx.invoice.supplier);
  await itemUnitRuleRepo.upsert(ctx.invoice.owner_user_id, {
    supplierKey, nameKey: itemNameKey(ctx.item.original_name), rawUnit, targetUnit: target.unit, factor,
    source: 'user', note: `«${ctx.item.original_name}»: 1 ${rawUnit ?? 'ед.'} = ${factor} ${target.unit}`.slice(0, 255), createdBy: req.user?.id ?? null,
  });
  await reconvertStoredItem(ctx.item, ctx.invoice, { force: true });
  await invoiceRepo.recalculateTotal(ctx.invoice.id);
  await logEdit({
    ownerUserId: ctx.invoice.owner_user_id, userId: req.user?.id ?? null, invoiceId: ctx.invoice.id, itemId: ctx.item.id,
    entity: 'rule', field: 'unit_rule', oldValue: null,
    newValue: { factor, target_unit: target.unit, raw_unit: rawUnit, supplier_key: supplierKey },
    context: { original_name: ctx.item.original_name },
  });
  res.json({ data: await invoiceRepo.getItemById(ctx.item.id) });
});

// PATCH /api/invoices/:invoiceId/items/:itemId — inline-edit of an item's
// numeric/text fields. Accepts any subset of {quantity, unit, price, total};
// missing keys are left untouched. If quantity+price are both known after
// the update, total is auto-derived unless explicitly provided.
//
// Always triggers recalculateTotal on the parent invoice so the sum +
// items_total_mismatch flag stay accurate.
// Ставки НДС в РФ: 0, 10, 20, 22 (с 2026), 5 и 7 (УСН), 18 (старые документы).
const VAT_RATES = [0, 5, 7, 10, 18, 20, 22] as const;
/** null — без НДС; undefined — недопустимое значение. */
function parseVatRate(v: unknown): number | null | undefined {
  if (v === null || v === '' || v === 'none') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace('%', '').trim());
  return (VAT_RATES as readonly number[]).includes(n) ? n : undefined;
}

async function loadOwnedInvoice(req: Request, res: Response): Promise<Invoice | null> {
  const id = parseInt(req.params.id as string, 10);
  if (!Number.isFinite(id)) { res.status(400).json({ error: 'invalid id' }); return null; }
  const invoice = await invoiceRepo.getById(id);
  if (!invoice || invoice.owner_user_id !== req.user?.id) { res.status(404).json({ error: 'Накладная не найдена' }); return null; }
  return invoice;
}

// POST /api/invoices/:id/items/vat-rate — { vat_rate } — одна ставка для всех строк.
router.post('/:id/items/vat-rate', async (req: Request, res: Response) => {
  const invoice = await loadOwnedInvoice(req, res);
  if (!invoice) return;
  const rate = parseVatRate((req.body ?? {}).vat_rate);
  if (rate === undefined) return res.status(400).json({ error: `Ставка НДС: ${VAT_RATES.join(', ')} % или пусто` });
  const n = await invoiceRepo.setAllItemsVatRate(invoice.id, rate);
  await logEdit({
    ownerUserId: invoice.owner_user_id, userId: req.user?.id ?? null, invoiceId: invoice.id,
    entity: 'item', field: 'vat_rate_all', oldValue: null, newValue: rate, context: { lines: n },
  });
  return res.json({ data: { lines: n, vat_rate: rate } });
});

// POST /api/invoices/:id/items — добавить строку, пропущенную при распознавании.
// body: { original_name, quantity, unit, price?, total?, vat_rate? }; если дана
// только цена или только сумма — вторая считается от количества.
router.post('/:id/items', async (req: Request, res: Response) => {
  const invoice = await loadOwnedInvoice(req, res);
  if (!invoice) return;
  const b = (req.body ?? {}) as Record<string, unknown>;
  const name = typeof b.original_name === 'string' ? b.original_name.trim().slice(0, 500) : '';
  if (!name) return res.status(400).json({ error: 'Укажите название товара' });
  const num = (v: unknown): number | null => {
    if (v === undefined || v === null || v === '') return null;
    const n = typeof v === 'number' ? v : Number(String(v).replace(/\s/g, '').replace(',', '.'));
    return Number.isFinite(n) ? n : NaN;
  };
  const quantity = num(b.quantity);
  let price = num(b.price);
  let total = num(b.total);
  if ([quantity, price, total].some(x => Number.isNaN(x))) return res.status(400).json({ error: 'Количество, цена и сумма — числа' });
  if (quantity == null || quantity <= 0) return res.status(400).json({ error: 'Укажите количество больше нуля' });
  if (price == null && total == null) return res.status(400).json({ error: 'Укажите цену или сумму' });
  if (total == null && price != null) total = Math.round(price * quantity * 100) / 100;
  if (price == null && total != null) price = Math.round((total / quantity) * 10000) / 10000;
  const unit = typeof b.unit === 'string' && b.unit.trim() ? b.unit.trim().slice(0, 32) : 'шт';
  const rate = parseVatRate(b.vat_rate);
  if (rate === undefined) return res.status(400).json({ error: `Ставка НДС: ${VAT_RATES.join(', ')} % или пусто` });
  const created = await invoiceRepo.addItem({
    invoice_id: invoice.id, original_name: name, quantity, unit, price: price!, total: total!,
    vat_rate: rate ?? undefined, row_no: await invoiceRepo.nextRowNo(invoice.id), mapping_confidence: 0,
    conversion: {
      raw_quantity: quantity, raw_unit: unit, raw_price: price, raw_total: total,
      conv_source: 'manual', conv_note: 'строка добавлена вручную',
    },
  });
  await invoiceRepo.recalculateTotal(invoice.id, { keepVat: true });
  await logEdit({
    ownerUserId: invoice.owner_user_id, userId: req.user?.id ?? null, invoiceId: invoice.id, itemId: created.id,
    entity: 'item', field: 'added', oldValue: null, newValue: { name, quantity, unit, price, total, vat_rate: rate },
  });
  return res.status(201).json({ data: created });
});

// DELETE /api/invoices/:invoiceId/items/:itemId — удалить строку (например,
// «Итого» или «Доставка», распознанные как товар). Строка — в журнал правок.
router.delete('/:invoiceId/items/:itemId', async (req: Request, res: Response) => {
  const invoiceId = parseInt(req.params.invoiceId as string, 10);
  const itemId = parseInt(req.params.itemId as string, 10);
  if (!Number.isFinite(invoiceId) || !Number.isFinite(itemId)) return res.status(400).json({ error: 'invalid id' });
  const invoice = await invoiceRepo.getById(invoiceId);
  const item = await invoiceRepo.getItemById(itemId);
  if (!invoice || invoice.owner_user_id !== req.user?.id || !item || item.invoice_id !== invoiceId) {
    return res.status(404).json({ error: 'Строка накладной не найдена' });
  }
  await invoiceRepo.deleteItem(itemId);
  await invoiceRepo.recalculateTotal(invoiceId, { keepVat: true });
  await logEdit({
    ownerUserId: invoice.owner_user_id, userId: req.user?.id ?? null, invoiceId, itemId,
    entity: 'item', field: 'deleted',
    oldValue: { name: item.original_name, quantity: item.quantity, unit: item.unit, price: item.price, total: item.total, onec_guid: item.onec_guid },
    newValue: null,
  });
  return res.json({ data: { deleted: itemId } });
});

router.patch('/:invoiceId/items/:itemId', async (req: Request, res: Response) => {
  const invoiceId = parseInt(req.params.invoiceId as string, 10);
  const itemId = parseInt(req.params.itemId as string, 10);
  if (!Number.isFinite(invoiceId) || !Number.isFinite(itemId)) {
    res.status(400).json({ error: 'invalid invoiceId or itemId' });
    return;
  }

  const item = await invoiceRepo.getItemById(itemId);
  if (!item || item.invoice_id !== invoiceId) {
    res.status(404).json({ error: 'Строка накладной не найдена' });
    return;
  }
  const editedInvoice = await invoiceRepo.getById(invoiceId);
  if (!editedInvoice || editedInvoice.owner_user_id !== req.user?.id) {
    res.status(404).json({ error: 'Строка накладной не найдена' });
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;

  // Custom name for an UNMATCHED item: this exact text is what 1C creates
  // Номенклатура from. Handled separately — it clears any catalog match and
  // flags the override so the dashboard can confirm it visually.
  if ('mapped_name' in body) {
    const raw = body.mapped_name;
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name) {
      res.status(400).json({ error: 'mapped_name must be a non-empty string' });
      return;
    }
    const updated = await invoiceRepo.setItemCustomName(itemId, name);
    await logEdit({
      ownerUserId: editedInvoice.owner_user_id, userId: req.user?.id ?? null, invoiceId, itemId,
      entity: 'item', field: 'mapped_name', oldValue: item.mapped_name, newValue: name,
      context: { original_name: item.original_name, onec_guid: item.onec_guid, supplier_inn: editedInvoice.supplier_inn },
    });
    res.json({ data: updated });
    return;
  }

  // Ставка НДС строки: уходит в 1С построчно. Деньги строки не меняет.
  if ('vat_rate' in body) {
    const rate = parseVatRate(body.vat_rate);
    if (rate === undefined) {
      res.status(400).json({ error: `Ставка НДС: ${VAT_RATES.join(', ')} % или пусто` });
      return;
    }
    await invoiceRepo.setItemVatRate(itemId, rate);
    await logEdit({
      ownerUserId: editedInvoice.owner_user_id, userId: req.user?.id ?? null, invoiceId, itemId,
      entity: 'item', field: 'vat_rate', oldValue: item.vat_rate, newValue: rate,
      context: { original_name: item.original_name },
    });
    const inv = await invoiceRepo.getById(invoiceId);
    res.json({ data: { item: await invoiceRepo.getItemById(itemId), invoice_total_sum: inv?.total_sum ?? null, vat_sum: inv?.vat_sum ?? null } });
    return;
  }

  const toNumOrNull = (v: unknown): number | null | undefined => {
    if (v === undefined) return undefined;
    if (v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined; // undefined → caller passed garbage, ignore
  };

  const fields: { quantity?: number | null; unit?: string | null; price?: number | null; total?: number | null } = {};
  if ('quantity' in body) {
    const q = toNumOrNull(body.quantity);
    if (q === undefined) { res.status(400).json({ error: 'invalid quantity' }); return; }
    fields.quantity = q;
  }
  if ('unit' in body) {
    const u = body.unit;
    fields.unit = (typeof u === 'string' && u.trim() !== '') ? u.trim() : null;
  }
  if ('price' in body) {
    const p = toNumOrNull(body.price);
    if (p === undefined) { res.status(400).json({ error: 'invalid price' }); return; }
    fields.price = p;
  }
  if ('total' in body) {
    const t = toNumOrNull(body.total);
    if (t === undefined) { res.status(400).json({ error: 'invalid total' }); return; }
    fields.total = t;
  }

  if ((await getEngineFlags()).units_v2 && !('price' in fields) && !('total' in fields)
      && ('quantity' in fields || 'unit' in fields)) {
    // Пакет v2: деньги строки не трогаем. Правка количества = ручной итог в
    // единице 1С (цена = сумма / количество). Правка единицы:
    //  • внутри одного класса (уп → упак, г → кг) — исправление прочитанной
    //    единицы: raw_* переписываются, строка пересчитывается от raw, а
    //    исправление запоминается для этого товара;
    //  • смена класса (кг ↔ шт, л ↔ шт) — это пересчёт, а не ошибка чтения:
    //    «как в накладной» не трогаем, строка становится ручной и НЕ
    //    запоминается как исправление OCR — иначе в следующий раз «4,4 кг»
    //    перца превратилось бы в «4,4 шт». Интерфейс сохраняет поля по одному,
    //    поэтому и уже введённое вручную количество здесь не сбрасывается.
    const unitFrom = canonUnit(item.raw_unit ?? item.unit);
    const unitTo = 'unit' in fields ? canonUnit(fields.unit) : null;
    const unitOcrFix = 'unit' in fields && !!unitFrom && !!unitTo && unitFrom.cls === unitTo.cls;
    if ('unit' in fields && !unitOcrFix) {
      const q = 'quantity' in fields ? fields.quantity ?? null : item.quantity;
      const total = item.total;
      const price = q != null && q > 0 && total != null ? Math.round((total / q) * 10000) / 10000 : item.price;
      const rawQ = item.raw_quantity ?? null;
      await invoiceRepo.updateItemConversion(itemId, {
        quantity: q, unit: fields.unit ?? null, price,
        conv_factor: q != null && rawQ ? q / rawQ : null,
        conv_source: 'manual',
        conv_note: `исправлено вручную: ${item.quantity ?? '—'} ${item.unit ?? ''} → ${q ?? '—'} ${fields.unit ?? ''}`.slice(0, 255),
        qty_flag: null, qty_flag_note: null,
      });
    } else if ('unit' in fields) {
      await invoiceRepo.updateItemConversion(itemId, {
        quantity: item.quantity, unit: item.unit, price: item.price,
        raw_unit: fields.unit ?? null,
        raw_quantity: 'quantity' in fields ? fields.quantity ?? null : (item.raw_quantity ?? item.quantity),
      });
      const fresh = await invoiceRepo.getItemById(itemId);
      if (fresh) await reconvertStoredItem(fresh, editedInvoice, { force: true });
    } else {
      const q = fields.quantity ?? null;
      const total = item.total;
      const price = q != null && q > 0 && total != null ? Math.round((total / q) * 10000) / 10000 : item.price;
      const rawQ = item.raw_quantity ?? null;
      await invoiceRepo.updateItemConversion(itemId, {
        quantity: q, unit: item.unit, price,
        conv_factor: q != null && rawQ ? q / rawQ : null,
        conv_source: 'manual',
        conv_note: `исправлено вручную: ${item.quantity ?? '—'} → ${q ?? '—'} ${item.unit ?? ''}`.slice(0, 255),
        qty_flag: null, qty_flag_note: null,
      });
    }
    await invoiceRepo.recalculateTotal(invoiceId);
    for (const [field, value] of Object.entries(fields)) {
      await logEdit({
        ownerUserId: editedInvoice.owner_user_id, userId: req.user?.id ?? null, invoiceId, itemId,
        entity: 'item', field, oldValue: (item as unknown as Record<string, unknown>)[field], newValue: value,
        context: {
          original_name: item.original_name, onec_guid: item.onec_guid,
          supplier_inn: editedInvoice.supplier_inn, supplier: editedInvoice.supplier,
          before: { quantity: item.quantity, unit: item.unit, price: item.price, total: item.total },
          raw: { quantity: item.raw_quantity, unit: item.raw_unit, price: item.raw_price, total: item.raw_total },
        },
      });
    }
    if (unitOcrFix && editedInvoice.owner_user_id != null) {
      await ocrCorrectionRepo.remember(
        supplierCorrectionKey(editedInvoice), 'item_unit', item.raw_unit ?? item.unit, fields.unit, editedInvoice.owner_user_id,
        item.original_name,
      );
    }
    const updatedV2 = await invoiceRepo.getItemById(itemId);
    const invV2 = await invoiceRepo.getById(invoiceId);
    return res.json({
      data: { item: updatedV2, invoice_total_sum: invV2?.total_sum ?? null, items_total_mismatch: invV2?.items_total_mismatch ?? 0 },
    });
  }

  // Auto-derive total from qty*price if both are set after this patch and
  // caller didn't explicitly set total. This mirrors what the UI expects when
  // user edits just qty or price.
  const effQty = 'quantity' in fields ? fields.quantity : item.quantity;
  const effPrice = 'price' in fields ? fields.price : item.price;
  if (!('total' in fields) && effQty != null && effPrice != null) {
    fields.total = Math.round(effQty * effPrice * 100) / 100;
  }

  if (Object.keys(fields).length === 0) {
    res.status(400).json({ error: 'no editable fields provided' });
    return;
  }

  await getDb().transaction(async () => {
    await invoiceRepo.updateItemFields(itemId, fields);
    // Keep the invoice total + mismatch flag in sync with the edited items.
    await invoiceRepo.recalculateTotal(invoiceId);
  });
  for (const [field, value] of Object.entries(fields)) {
    await logEdit({
      ownerUserId: editedInvoice.owner_user_id, userId: req.user?.id ?? null, invoiceId, itemId,
      entity: 'item', field, oldValue: (item as unknown as Record<string, unknown>)[field], newValue: value,
      context: {
        original_name: item.original_name, onec_guid: item.onec_guid,
        supplier_inn: editedInvoice.supplier_inn, supplier: editedInvoice.supplier,
        before: { quantity: item.quantity, unit: item.unit, price: item.price, total: item.total },
      },
    });
  }
  // Единицу измерения запоминаем только в области владельца накладной и только
  // для ЭТОГО товара (см. миграцию 66) — не для всех строк поставщика.
  if ('unit' in fields && editedInvoice.owner_user_id != null) {
    await ocrCorrectionRepo.remember(
      supplierCorrectionKey(editedInvoice), 'item_unit', item.unit, fields.unit, editedInvoice.owner_user_id,
      item.original_name,
    );
  }

  const updated = await invoiceRepo.getItemById(itemId);
  const invoice = await invoiceRepo.getById(invoiceId);

  if (invoice) {
    emitNotification('invoice_edited', {
      invoice_id: invoice.id,
      invoice_number: invoice.invoice_number,
      supplier: invoice.supplier,
      total_sum: invoice.total_sum,
    }, req.user?.id ?? null).catch(() => {});
  }

  res.json({
    data: {
      item: updated,
      invoice_total_sum: invoice?.total_sum ?? null,
      items_total_mismatch: invoice?.items_total_mismatch ?? 0,
    },
  });
});

// POST /api/invoices/:id/rescan — full re-process: re-OCR + re-Claude + re-map.
// Используется кнопкой UI «Пересканировать фото» когда юзеру нужен полный
// rerun pipeline (например, после обновления промпта или 1С-каталога).
// Файл должен ещё лежать на диске (processed/ или inbox/).
router.post('/:id/rescan', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'invalid id' });
  if (!fileWatcher) return res.status(500).json({ error: 'FileWatcher not initialized' });

  const invoice = await invoiceRepo.getById(id);
  if (!invoice) return res.status(404).json({ error: 'Накладная не найдена' });

  // Модель недоступна — сразу понятный ответ, накладную не трогаем (отметки «сверено»
  // перераспознавание сбрасывает в самом начале).
  if (!isXmlInvoice(invoice)) {
    const state = await aiEngineState();
    if (!state.available) return res.status(503).json({ error: `Распознавание сейчас недоступно: ${state.text}` });
  }
  if (await recognitionJobRepo.ownsInvoice(id)) return res.status(409).json({ error: 'Накладная находится в постоянной очереди распознавания. Она будет обработана автоматически' });
  const release = acquireRecognitionActivity();
  if (!release) return res.status(409).json({ error: 'Сейчас распознаётся другая фотография. Повторите после завершения' });
  try {
    await fileWatcher.reprocessInvoice(id);
    return res.json({ success: true });
  } catch (err) {
    if (err instanceof AiUnavailableError) {
      return res.status(503).json({ error: `Распознавание сейчас недоступно: ${err.text}` });
    }
    logger.error('Rescan failed', { id, error: (err as Error).message });
    return res.status(502).json({ error: (err as Error).message });
  } finally { release(); }
});

// POST /api/invoices/:id/unlink-duplicate — отметить накладную как «не дубликат».
// Сбрасывает duplicate_of в NULL и возвращает status='processed'. Items при этом
// НЕ восстанавливаются — если юзер хочет полную обработку, нужно нажать «Удалить»
// и переотсканировать.
router.post('/:id/unlink-duplicate', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'invalid id' });
  const invoice = await invoiceRepo.getById(id);
  if (!invoice) return res.status(404).json({ error: 'Накладная не найдена' });
  if (invoice.duplicate_of == null) {
    return res.status(400).json({ error: 'Накладная не помечена как дубликат' });
  }
  await invoiceRepo.unmarkAsDuplicate(id);
  return res.json({ success: true });
});

// Предпросмотр, одиночная отправка и массовые платежи используют один текст.
async function paymentPurpose(invoice: Invoice, card: Supplier | null, override?: string) {
  const template = override?.trim() || effectivePurposeTemplate(
    invoice.owner_user_id == null ? null : await userRepo.getPurposeTemplate(invoice.owner_user_id),
  );
  const items = await invoiceRepo.getItems(invoice.id);
  const purpose = renderPurpose(template, {
    invoice_type: invoice.invoice_type,
    invoice_number: invoice.invoice_number,
    invoice_date: invoice.invoice_date,
    total_sum: invoice.total_sum,
    vat_sum: invoice.vat_sum,
    vat_rate: items[0]?.vat_rate ?? null,
    supplier: card?.name ?? invoice.supplier,
    contract_number: card?.contract_number,
    contract_date: card?.contract_date,
    items,
  });
  return { template, purpose };
}

// GET /api/invoices/:id/sber-preview — что уйдёт в Сбер: сумма и назначение
// (по шаблону компании). Окно отправки даёт их поправить для этой платёжки.
router.get('/:id/sber-preview', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'invalid id' });
  const invoice = await invoiceRepo.getById(id);
  if (!invoice || invoice.owner_user_id !== req.user?.id) return res.status(404).json({ error: 'Накладная не найдена' });
  const card = invoice.supplier_inn ? await supplierRepo.findByInn(invoice.supplier_inn, invoice.owner_user_id) : null;
  const { purpose, template } = await paymentPurpose(invoice, card);
  return res.json({
    data: {
      amount: typeof invoice.total_sum === 'number' ? Math.round(invoice.total_sum * 100) / 100 : null,
      total_sum: invoice.total_sum,
      vat_sum: invoice.vat_sum,
      purpose,
      template,
      payee: card ? { name: card.name, inn: card.inn, account: card.account, bank_bic: card.bank_bic } : null,
    },
  });
});

router.get('/:id/sber-status', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'invalid id' });
  // Платёжка — данные компании-владельца накладной: чужая → 404 (правило 19).
  const invoice = await invoiceRepo.getById(id);
  if (!invoice || invoice.owner_user_id !== req.user?.id) return res.status(404).json({ error: 'Накладная не найдена' });
  const payment = await sberPaymentRepo.findByInvoiceId(id);
  return res.json({
    payment: payment ? {
      ...payment,
      bank_status_label: payment.bank_status ? bankStatusLabel(payment.bank_status) : null,
      bank_status_kind: payment.bank_status ? bankStatusKind(payment.bank_status) : null,
    } : null,
  });
});

// DELETE /api/invoices/:id/sber-payment — удалить запись о платеже из БД ScanFlow.
// Реальный черновик в СберБизнес НЕ удаляется (Sber API в нашем scope такое не
// позволяет). Юзер должен открыть свой банк и удалить вручную. Этот endpoint
// нужен для retry-сценария и для очистки записей, которые юзер уже разрулил
// в банке.
router.delete('/:id/sber-payment', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'invalid id' });
  const invoice = await invoiceRepo.getById(id);
  if (!invoice || invoice.owner_user_id !== req.user?.id) return res.status(404).json({ error: 'Накладная не найдена' });
  await sberPaymentRepo.deleteByInvoiceId(id);
  return res.json({ success: true });
});

/**
 * Текущее состояние чек-листа для ответа фронту. `all_checked` считается ОТ
 * пяти флагов, отдельного поля в БД нет — иначе появился бы второй источник
 * правды, который однажды разойдётся с флагами.
 */
function attrCheckState(inv: Invoice) {
  const state: Record<string, boolean> = {};
  for (const k of ATTR_KEYS) state[k] = !!inv[ATTR_COLUMNS[k]];
  const unchecked = uncheckedAttrs(inv);
  return { ...state, all_checked: unchecked.length === 0, unchecked };
}

// POST /api/invoices/:id/attr-check — отметить реквизит как сверенный с фото.
// { attr: 'number'|'date'|'supplier'|'total'|'vat'|'all', value: boolean }
// Доступно любому пользователю аккаунта: это рабочая операция, не админская.
router.post('/:id/attr-check', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'invalid id' });
  const invoice = await invoiceRepo.getById(id);
  if (!invoice) return res.status(404).json({ error: 'Накладная не найдена' });
  // 404, а не 403 — чтобы не подтверждать существование чужой накладной.
  if (invoice.owner_user_id !== req.user?.id) {
    return res.status(404).json({ error: 'Накладная не найдена' });
  }

  const { attr, value } = req.body ?? {};
  if (typeof value !== 'boolean') {
    return res.status(400).json({ error: 'value must be boolean' });
  }
  if (attr === 'all') {
    await invoiceRepo.setAllAttrsChecked(id, value);
  } else if (isAttrKey(attr)) {
    await invoiceRepo.setAttrChecked(id, attr, value);
  } else {
    return res.status(400).json({ error: `attr must be one of: ${ATTR_KEYS.join(', ')}, all` });
  }

  const updated = await invoiceRepo.getById(id);
  return res.json({ data: updated ? attrCheckState(updated) : null });
});

/**
 * Гейт перед созданием платежа: пока человек не отметил все пять реквизитов
 * как сверенные с фотографией, платить нельзя. Живёт на сервере, потому что
 * disabled-кнопка обходится прямым запросом, а здесь речь про деньги.
 * Возвращает подписи несверённых полей (пусто = можно платить).
 */
function unverifiedAttrLabels(invoice: Invoice): string[] {
  return uncheckedAttrs(invoice).map(k => ATTR_LABELS[k]);
}

async function invoiceBankName(invoice: Invoice, cardBik?: string): Promise<string | null> {
  const bik = invoice.supplier_bik;
  if (cardBik && cardBik !== bik) return null;
  if (invoice.supplier_bank_name) return invoice.supplier_bank_name;
  if (!bik || !/^\d{9}$/.test(bik)) return null;

  // Ранее обработанные счета: в hybrid хранится текст, у GPT — только JSON.
  const raw = invoice.raw_text?.trimStart();
  const fromText = raw && !raw.startsWith('{') && bankNameBeforeBik(raw, bik);
  if (fromText) return fromText;
  const pdf = (invoice.file_name || '').split(',').map(f => f.trim()).find(f => invoiceFileKind(f) === 'pdf');
  const file = pdf && findStoredInvoiceFile(pdf);
  if (!file) return null;
  try {
    return bankNameBeforeBik(await readPdfFirstPageText(file), bik);
  } catch {
    // Повреждённый или удалённый PDF не должен блокировать ручное заполнение.
    return null;
  }
}

// POST /api/invoices/:id/send-sber — создать черновик платежа в СберБизнес
router.post('/:id/send-sber', async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'invalid id' });
  const invoice = await invoiceRepo.getById(id);
  if (!invoice) return res.status(404).json({ error: 'Накладная не найдена' });

  // Чек-лист сверенных реквизитов. Стоит ПЕРЕД созданием платежа и до любого
  // обращения к Сберу — непроверенная накладная не должна оставлять следов.
  // 409 (а не 400): запрос корректен, не позволяет состояние объекта — тем же
  // кодом отвечают лимит согласования и «платёж уже создан» ниже.
  const unverified = unverifiedAttrLabels(invoice);
  if (unverified.length) {
    return res.status(409).json({
      error: `Реквизиты не сверены с фото: ${unverified.join(', ')}. Отметьте их в карточке накладной.`,
      attrs_unchecked: uncheckedAttrs(invoice),
    });
  }

  // Сумма платежа: по умолчанию — сумма накладной; человек может поправить её
  // для этой платёжки в окне Сбера (amount_override), не трогая накладную.
  // Разбираем ДО проверки лимита согласования, чтобы amount_override не обходил порог.
  const rawAmount = (req.body as { amount_override?: unknown }).amount_override;
  let amountOverride: number | null = null;
  if (rawAmount !== undefined && rawAmount !== null && rawAmount !== '') {
    const n = typeof rawAmount === 'number' ? rawAmount : Number(String(rawAmount).replace(/\s/g, '').replace(',', '.'));
    if (!Number.isFinite(n) || n < 0.01 || n > 1e10) return res.status(400).json({ error: 'Сумма платежа должна быть положительным числом' });
    amountOverride = Math.round(n * 100) / 100;
  }
  const invoiceTotalRounded = typeof invoice.total_sum === 'number'
    ? Math.round(invoice.total_sum * 100) / 100
    : 0;
  const effectiveAmount = amountOverride ?? invoiceTotalRounded;
  if (amountOverride == null && (!invoice.total_sum || invoice.total_sum <= 0)) {
    return res.status(400).json({ error: 'В накладной нет суммы — укажите её', code: 'no_total' });
  }

  // Amount-based approval gate. The existing payment route remains the single
  // execution path; a large payment first creates an auditable request and can
  // only continue after an admin decision covering effectiveAmount.
  const automation = await automationRepo.get();
  if (automation.payment_approval_threshold != null
      && effectiveAmount > automation.payment_approval_threshold
      && !(await approvalRepo.hasApproved(id, 'sber', effectiveAmount))) {
    const approvalNote = amountOverride != null && amountOverride !== invoiceTotalRounded
      ? `Автоматически создано по лимиту суммы (сумма платежа: ${rub(effectiveAmount)})`
      : 'Автоматически создано по лимиту суммы';
    const approval = await approvalRepo.create(id, 'sber', req.user?.id ?? null, approvalNote, null, effectiveAmount);
    return res.status(409).json({
      error: `Платёж больше ${rub(automation.payment_approval_threshold)} — ждёт согласования`,
      needs_approval: true,
      approval_id: approval.id,
    });
  }

  const existingPayment = await sberPaymentRepo.findByInvoiceId(id);
  if (existingPayment) {
    if (existingPayment.status === 'failed') {
      // Предыдущая попытка упала — разрешаем retry (юзер явно нажал кнопку
      // ещё раз). Удаляем старую строку, дальше идёт обычный create.
      await sberPaymentRepo.deleteByInvoiceId(id);
    } else {
      // status === 'created' | 'pending' — реальный конфликт.
      return res.status(409).json({
        error: 'Платёжка по этой накладной уже создана',
        existing_status: existingPayment.status,
        existing_payment_number: existingPayment.sber_payment_number,
      });
    }
  }
  // Нет ИНН — не отказ: ниже поставщика можно выбрать из справочника.

  // Подключение к Сберу и справочник поставщиков пер-тенантные: работаем только
  // в области владельца накладной. Без владельца платить нельзя — иначе и счёт
  // списания, и реквизиты пришлось бы брать у чужой компании.
  const supplierOwnerId = invoice.owner_user_id;
  if (supplierOwnerId == null) {
    return res.status(400).json({ error: 'У накладной не указан владелец — отправка в Сбербанк невозможна' });
  }

  const tokenRow = await sberTokenRepo.get(supplierOwnerId);
  if (!tokenRow) return res.status(400).json({ error: 'Сбербанк не подключён', code: 'sber_not_connected' });
  if (!tokenRow.account_number || !tokenRow.org_name || !tokenRow.payer_inn ||
      !tokenRow.payer_bank_bic || !tokenRow.payer_bank_corr_account) {
    return res.status(400).json({ error: 'Не заполнены реквизиты плательщика: Настройки → Сбербанк', code: 'payer_incomplete' });
  }

  // Resolve supplier. Реквизиты для оплаты — ТОЛЬКО из справочника поставщиков:
  // по ИНН накладной, а если его там нет — человек подтверждает карточку в окне
  // (с подсказками по названию и выпадающим списком всего справочника).
  const overrides = (req.body as { supplier_overrides?: Record<string, unknown> }).supplier_overrides;
  let supplier = invoice.supplier_inn
    ? await supplierRepo.findByInn(invoice.supplier_inn, supplierOwnerId)
    : null;
  if (overrides) {
    const o = overrides as {
      inn?: string; name?: string; kpp?: string;
      account?: string; bank_bic?: string; bank_corr_account?: string;
      bank_name?: string; address?: string;
    };
    if (!o.inn || !o.name || !o.bank_bic) {
      return res.status(400).json({ error: 'Заполните ИНН, название и БИК банка поставщика' });
    }
    if (!/^([0-9]{10}|[0-9]{12})$/.test(o.inn)) {
      return res.status(400).json({ error: 'ИНН поставщика — 10 или 12 цифр' });
    }
    if (!isValidInn(o.inn)) {
      return res.status(400).json({ error: 'ИНН не проходит проверку контрольной суммы — проверьте цифры' });
    }
    if (!/^[0-9]{9}$/.test(o.bank_bic)) {
      return res.status(400).json({ error: 'БИК банка — 9 цифр' });
    }
    if (o.account && !/^[0-9]{20}$/.test(String(o.account).trim())) {
      return res.status(400).json({ error: 'Расчётный счёт поставщика — 20 цифр' });
    }
    if (o.bank_corr_account && !/^[0-9]{20}$/.test(String(o.bank_corr_account).trim())) {
      return res.status(400).json({ error: 'Корреспондентский счёт банка — 20 цифр' });
    }
    if (o.kpp && !/^[0-9]{9}$/.test(String(o.kpp).trim())) {
      return res.status(400).json({ error: 'КПП поставщика — 9 цифр' });
    }
    const contract = confirmedContract(overrides);
    if (typeof contract === 'string') return res.status(400).json({ error: contract });
    supplier = await supplierRepo.upsert({
      ...contract,
      inn: o.inn, name: o.name, kpp: o.kpp ?? null,
      account: o.account ?? null, bank_bic: o.bank_bic,
      bank_corr_account: o.bank_corr_account ?? null,
      bank_name: o.bank_name ?? null, address: o.address ?? null,
      verified: 1, source: 'invoice',
    }, supplierOwnerId);
    // Человек выбрал/подтвердил поставщика — закрепляем накладную за карточкой,
    // чтобы 1С, повторные отправки и карточка накладной видели тот же ИНН.
    // Что было на фото — сохраняем (если уже сохранено при автопривязке — не
    // затираем).
    if (supplier.inn !== invoice.supplier_inn || invoice.supplier_match === 'name') {
      const changedInn = supplier.inn !== invoice.supplier_inn;
      await invoiceRepo.setSupplierLink(id, {
        supplier: supplier.name,
        supplier_inn: supplier.inn,
        match: 'manual',
        supplier_inn_ocr: invoice.supplier_inn_ocr ?? (changedInn ? invoice.supplier_inn : null),
        supplier_name_ocr: invoice.supplier_name_ocr ?? (changedInn ? invoice.supplier : null),
      });
      logger.info('[sber] invoice supplier linked manually', {
        invoice_id: id, from_inn: invoice.supplier_inn, to_inn: supplier.inn,
      });
      await logEdit({
        ownerUserId: invoice.owner_user_id, userId: req.user?.id ?? null, invoiceId: id,
        entity: 'supplier', field: 'supplier_inn', oldValue: invoice.supplier_inn, newValue: supplier.inn,
        context: { old_name: invoice.supplier, new_name: supplier.name, via: 'send-sber', prev_match: invoice.supplier_match },
      });
    }
  }
  // Карточка, подобранная при распознавании ПО НАЗВАНИЮ, требует явного
  // подтверждения перед первой оплатой: ИНН на фото с ней не совпал.
  const linkedByName = !overrides && invoice.supplier_match === 'name';
  // Карточка с ИНН, не проходящим контрольную сумму (OCR-ошибка, сохранённая
  // как «подтверждённая»), — платить по ней без человека нельзя.
  const cardInnInvalid = !!supplier && !isValidInn(supplier.inn);
  if (!supplier || !supplier.verified || linkedByName || cardInnInvalid) {
    // Префилл: карточка по ИНН (даже verified=0 — например, из фото-экстракта),
    // иначе — лучшая похожая по названию, иначе — OCR-данные накладной.
    let base = supplier;
    let match: 'inn' | 'name' | null = supplier ? (linkedByName ? 'name' : 'inn') : null;
    const candidates = supplier
      ? []
      : await findSuppliersByName(invoice.supplier, supplierOwnerId);
    // Подставляем в форму только уверенное совпадение; остальные похожие —
    // лишь в выпадающем списке, выбирает человек.
    if (!base && candidates[0] && candidates[0].score >= AUTO_LINK_MIN_SCORE) {
      base = candidates[0].supplier;
      match = 'name';
    }
    return res.status(409).json({
      needs_supplier_confirmation: true,
      supplier_match: match,
      inn_invalid: cardInnInvalid,
      // Что распознано на фото — для предупреждения «подобрано по названию».
      ocr: {
        inn: invoice.supplier_inn_ocr ?? (linkedByName ? null : invoice.supplier_inn),
        name: invoice.supplier_name_ocr ?? invoice.supplier,
      },
      candidates: candidates.slice(0, 5).map(c => ({
        inn: c.supplier.inn,
        name: c.supplier.name,
        verified: c.supplier.verified,
        score: Math.round(c.score * 100) / 100,
      })),
      prefilled: {
        inn: base?.inn ?? invoice.supplier_inn ?? '',
        name: base?.name ?? invoice.supplier ?? '',
        kpp: base?.kpp ?? invoice.supplier_kpp ?? null,
        bank_bic: base?.bank_bic ?? invoice.supplier_bik ?? null,
        account: base?.account ?? invoice.supplier_account ?? null,
        bank_corr_account: base?.bank_corr_account ?? invoice.supplier_corr_account ?? null,
        bank_name: base?.bank_name?.trim() || await invoiceBankName(invoice, base?.bank_bic),
        contract_number: base?.contract_number ?? null,
        contract_date: base?.contract_date ?? null,
        address: base?.address ?? invoice.supplier_address ?? null,
      },
    });
  }

  // После выбора другой карточки или подтверждения договора назначение
  // может измениться. Сначала покажем новый текст, не создавая черновика.
  const { purpose_override, expected_purpose } = req.body;
  if (purpose_override != null && typeof purpose_override !== 'string') {
    return res.status(400).json({ error: 'Проверьте назначение платежа' });
  }
  const { purpose } = await paymentPurpose(invoice, supplier, purpose_override);
  if (!purpose_override && typeof expected_purpose === 'string' && purpose !== expected_purpose) {
    return res.status(409).json({
      code: 'purpose_changed', purpose,
      error: 'Назначение платежа изменилось. Проверьте его и нажмите «Создать черновик» ещё раз.',
    });
  }

  // Get token (auto-refresh)
  let accessToken: string;
  try {
    accessToken = await getValidAccessToken(supplierOwnerId);
  } catch (err) {
    // NB: must NOT be 401 here. The frontend treats *any* 401 as "your ScanFlow
    // X-API-Key is dead" and logs the user out (see App.api in public/js/app.js).
    // A failed *Sber* OAuth refresh is an upstream-auth problem, not a ScanFlow
    // session problem — return 502 (same as the SberApiError branch below) so
    // the user sees an actionable error instead of being kicked to the login page.
    return res.status(502).json({
      error: `Не удалось авторизоваться в Сбербанке: ${(err as Error).message}. Переподключите Сбербанк на странице /#/sber.`,
    });
  }

  const externalId = randomUUID();
  // Payment document date in Moscow time (business TZ). toISOString() uses UTC,
  // which yields yesterday's date for sends between 21:00–23:59 MSK. en-CA
  // formats as YYYY-MM-DD, which passes the Sber payload date validation.
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(new Date());

  // Quantize to kopecks. total_sum is a DOUBLE, so a sum of per-item totals can
  // carry binary-float artifacts (e.g. 300.30000000000007). Sber expects a
  // 2-decimal currency amount, and the audit row should store the exact value
  // shown in the UI / purpose line. No-op for already-2-decimal values.
  const amount = amountOverride ?? (typeof invoice.total_sum === 'number'
    ? Math.round(invoice.total_sum * 100) / 100
    : invoice.total_sum) as number;

  // Build payload first so we can persist it BEFORE the request — that way
  // if Sber API/TLS errors out, the row in sber_payments still has the
  // request_payload for debugging.
  const payload = {
    date: today,
    externalId,
    amount,
    purpose,
    payerName: tokenRow.org_name,
    payerInn: tokenRow.payer_inn,
    payerKpp: tokenRow.payer_kpp ?? undefined,
    payerAccount: tokenRow.account_number,
    payerBankBic: tokenRow.payer_bank_bic,
    payerBankCorrAccount: tokenRow.payer_bank_corr_account,
    payeeName: supplier.name,
    payeeInn: supplier.inn,
    payeeKpp: supplier.kpp ?? undefined,
    payeeAccount: supplier.account ?? undefined,
    payeeBankBic: supplier.bank_bic,
    payeeBankCorrAccount: supplier.bank_corr_account ?? undefined,
  };

  // INSERT pending row — UNIQUE invoice_id защищает от двойного клика
  try {
    await sberPaymentRepo.create({
      invoice_id: id,
      external_id: externalId,
      status: 'pending',
      payment_purpose: purpose,
      amount,
      payer_account: tokenRow.account_number,
      payee_inn: supplier.inn,
      request_payload: JSON.stringify(redact(payload)),
    });
  } catch (err) {
    if ((err as Error).message.includes('UNIQUE') || (err as Error).message.includes('Duplicate')) {
      return res.status(409).json({ error: 'Платёжка по этой накладной уже создана' });
    }
    throw err;
  }

  try {
    // На 401 (токен отозван/протух раньше срока) — обновить и повторить один раз.
    void accessToken;
    const result = await withSberToken(supplierOwnerId, t => createPaymentOrder(t, payload));
    if (amountOverride != null && amountOverride !== Math.round((invoice.total_sum ?? 0) * 100) / 100) {
      await logEdit({
        ownerUserId: invoice.owner_user_id, userId: req.user?.id ?? null, invoiceId: id,
        entity: 'invoice', field: 'sber_amount', oldValue: invoice.total_sum, newValue: amountOverride,
        context: { external_id: externalId, note: 'сумма платёжки отличается от суммы накладной' },
      });
    }
    await sberPaymentRepo.updateStatus(id, {
      status: 'created',
      sber_payment_number: result.number ?? null,
      response_body: JSON.stringify(redact(result)),
    });
    await supplierRepo.touchLastUsed(supplier.inn, supplierOwnerId);
    logger.info('[sber] payment created', { invoice_id: id, number: result.number, externalId });
    void logIntegrationEvent({
      integration: 'sber', event_type: 'payment_created', invoice_id: id,
      summary: `Платёж в Сбербанк по №${invoice.invoice_number ?? id} создан (черновик)${result.number ? `, № ${result.number}` : ''}`,
    });
    return res.json({
      success: true,
      payment_number: result.number ?? null,
      external_id: externalId,
    });
  } catch (err) {
    if (err instanceof SberApiError) {
      await sberPaymentRepo.updateStatus(id, {
        status: 'failed',
        response_body: err.body,
        error_message: `${err.status}: ${err.body.slice(0, 500)}`,
      });
      logger.error('[sber] payment failed', { invoice_id: id, status: err.status });
      void logIntegrationEvent({
        integration: 'sber', event_type: 'payment_failed', status: 'error', invoice_id: id,
        summary: `Ошибка платежа в Сбербанк по №${invoice.invoice_number ?? id}: HTTP ${err.status}`,
        detail: err.body,
      });
      return res.status(502).json({ error: 'Сбербанк вернул ошибку', sber_status: err.status, sber_body: err.body });
    }
    await sberPaymentRepo.updateStatus(id, {
      status: 'failed',
      error_message: (err as Error).message.slice(0, 500),
    });
    logger.error('[sber] payment send error', { invoice_id: id, err: (err as Error).message });
    void logIntegrationEvent({
      integration: 'sber', event_type: 'payment_failed', status: 'error', invoice_id: id,
      summary: `Ошибка платежа в Сбербанк по №${invoice.invoice_number ?? id}`,
      detail: (err as Error).message,
    });
    return res.status(500).json({ error: (err as Error).message });
  }
});

// POST /api/invoices/:id/add-pages — "дофоткать": append photographed pages to
// an existing invoice. Multipart field "files" (1..10 images). Async like
// /api/upload (OCR is slow → nginx 502s on a synchronous request): returns 202
// and processes in the background; the client polls GET /invoices/:id until the
// item count grows. Files land in processedDir (unwatched), so the watcher can
// never ingest them as separate invoices.
router.post('/:id/add-pages', addPagesUpload.array('files', 10), async (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string, 10);
  if (!Number.isFinite(id)) { res.status(400).json({ error: 'invalid id' }); return; }
  if (!fileWatcher) { res.status(500).json({ error: 'FileWatcher not initialized' }); return; }
  const invoice = await invoiceRepo.getById(id);
  if (!invoice) { res.status(404).json({ error: 'Накладная не найдена' }); return; }
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  // Электронный документ из XML — всегда целиком: страниц к нему не бывает.
  // Файлы multer уже положил в processed/ — убираем, чтобы не висели ничьими.
  if (isXmlInvoice(invoice)) {
    for (const f of files) {
      try { fs.unlinkSync(f.path); } catch { /* уже нет — не страшно */ }
    }
    res.status(409).json({ error: 'Накладная загружена из XML (электронный документ) — страницы фото к ней не добавляются' });
    return;
  }
  if (files.length === 0) { res.status(400).json({ error: 'No files uploaded (field "files")' }); return; }

  // Страницы читаются в фоне: при недоступной модели они бы молча потерялись — отвечаем сразу.
  const aiState = await aiEngineState();
  if (!aiState.available) {
    for (const f of files) {
      try { fs.unlinkSync(f.path); } catch { /* уже нет — не страшно */ }
    }
    res.status(503).json({ error: `Распознавание сейчас недоступно: ${aiState.text}. Добавьте страницы позже.` });
    return;
  }

  // Files are in processedDir (unwatched) — no watcher race, no markProcessing needed.
  const fw = fileWatcher;

  res.status(202).json({ message: 'Pages queued', count: files.length });

  void (async () => {
    for (const f of files) {
      try {
        await fw.addPageToInvoice(id, f.path, f.filename);
      } catch (err) {
        logger.error('add-pages: failed', { id, file: f.filename, error: (err as Error).message });
      }
    }
  })();
});

// POST /api/invoices/merge-suppliers?dry_run=true|false
// Groups existing supplier spellings by ≥70% similarity (guarded by ИНН — two
// different non-null ИНН are never merged), picks the most-used spelling as the
// canonical, and rewrites all invoices in each group to it. dry_run (default
// true) only reports the proposed groups without writing.
router.post('/merge-suppliers', requireAdmin, async (req: Request, res: Response) => {
  const dryRun = String(req.query.dry_run ?? 'true') !== 'false';
  const SUP_THRESHOLD = 0.70;

  // Только своя компания: администратор — тоже компания, чужие написания не трогаем (правило 19).
  const ownerId = req.user?.id ?? null;
  const sups = await invoiceRepo.distinctSuppliers(ownerId); // most-used first
  const used = new Set<number>();
  const groups: Array<{ canonical: string; canonical_count: number; merge: Array<{ supplier: string; count: number }> }> = [];

  for (let i = 0; i < sups.length; i++) {
    if (used.has(i)) continue;
    used.add(i);
    const merge: Array<{ supplier: string; count: number }> = [];
    for (let j = i + 1; j < sups.length; j++) {
      if (used.has(j)) continue;
      // ИНН guard: never merge two distinct legal entities.
      if (sups[i].supplier_inn && sups[j].supplier_inn && sups[i].supplier_inn !== sups[j].supplier_inn) continue;
      if (suppliersMatch(sups[i].supplier, sups[j].supplier, SUP_THRESHOLD)) {
        used.add(j);
        merge.push({ supplier: sups[j].supplier, count: sups[j].count });
      }
    }
    if (merge.length > 0) {
      groups.push({ canonical: sups[i].supplier, canonical_count: sups[i].count, merge });
    }
  }

  let invoicesUpdated = 0;
  if (!dryRun) {
    for (const g of groups) {
      invoicesUpdated += await invoiceRepo.renameSupplier(g.merge.map(m => m.supplier), g.canonical, ownerId);
    }
  }

  logger.info('merge-suppliers', { dryRun, groups: groups.length, invoicesUpdated });
  res.json({ data: { dry_run: dryRun, groups_found: groups.length, invoices_updated: invoicesUpdated, groups } });
});

export default router;
