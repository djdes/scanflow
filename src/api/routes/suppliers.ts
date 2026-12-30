import { Router, Request, Response } from 'express';
import multer from 'multer';
import { MULTIPART_UTF8 } from '../../utils/uploadFileName';
import { ClientError } from '../middleware/errorHandler';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { supplierRepo, type Supplier } from '../../database/repositories/supplierRepo';
import { invoiceRepo } from '../../database/repositories/invoiceRepo';
import { supplierExtractJobRepo } from '../../database/repositories/supplierExtractJobRepo';
import { lookupPartyByInn, DadataNotConfiguredError } from '../../sber/dadata';
import { analyzeImageWithClaudeApi } from '../../ocr/claudeApiAnalyzer';
import { pdfToImages } from '../../ocr/pdfPages';
import { normalizeBankName } from '../../ocr/supplierBank';
import { readSupplierContract } from '../../ocr/supplierContract';
import { confirmedContract, type ContractFields } from '../../services/supplierContract';
import { resolveAiTarget } from '../../ai/engine';
import { AiUnavailableError } from '../../ai/errors';
import { dispatchSupplierExtract, DispatcherConfigError, DispatcherApiError } from '../../dispatcher/createTask';
import { notifySupplierExtractError } from '../../notifications/events';
import { mergeSupplierCards, SupplierMergeError } from '../../services/supplierMerge';
import { isValidInn } from '../../utils/inn';
import { config } from '../../config';
import { logger } from '../../utils/logger';

const router = Router();

// Multer for supplier-extraction uploads. Stores into the persistent
// supplierExtractDir (NOT os.tmpdir): in dispatcher mode the file must outlive
// the request so the external session can download it, and writing here avoids
// a cross-filesystem rename (EXDEV when /tmp is tmpfs). Not data/inbox/, so the
// file watcher never picks it up. Sync mode unlinks it after OCR.
const extractUpload = multer({
  ...MULTIPART_UTF8,
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      try { fs.mkdirSync(config.supplierExtractDir, { recursive: true }); } catch { /* exists */ }
      cb(null, config.supplierExtractDir);
    },
    filename: (_req, file, cb) => {
      const suffix = `${Date.now()}-${Math.round(Math.random() * 1e6)}`;
      cb(null, `supplier-extract-${suffix}${path.extname(file.originalname)}`);
    },
  }),
  fileFilter: (_req, file, cb) => {
    const allowed = ['.jpg', '.jpeg', '.png', '.bmp', '.tiff', '.webp', '.pdf'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowed.includes(ext)) cb(null, true);
    else cb(new ClientError(415, `Такой файл не подходит${ext ? ` (${ext})` : ''}. Подходят фото и PDF`));
  },
  limits: { fileSize: 20 * 1024 * 1024 },
});

function contentTypeForExt(ext: string): string {
  const e = ext.toLowerCase();
  return e === '.pdf' ? 'application/pdf'
    : e === '.png' ? 'image/png'
    : e === '.webp' ? 'image/webp'
    : e === '.bmp' ? 'image/bmp'
    : e === '.tiff' || e === '.tif' ? 'image/tiff'
    : 'image/jpeg';
}

const INN_RE = /^([0-9]{10}|[0-9]{12})$/;
const BIC_RE = /^[0-9]{9}$/;
const ACC_RE = /^[0-9]{20}$/;

// Опечатка OCR в одной цифре ИНН (7724357632 → 7724357832) даёт карточку-
// двойника: по ней уходят платежи не тому получателю, а автопривязка видит
// два «одинаковых» поставщика. Новые карточки с такой опечаткой не сохраняем.
const INN_CHECKSUM_ERROR = 'ИНН не проходит проверку контрольной суммы — проверьте цифры';

interface SupplierBody extends Partial<ContractFields> {
  contract_confirmed?: boolean;
  inn?: string; name?: string; kpp?: string; account?: string;
  bank_bic?: string; bank_corr_account?: string; bank_name?: string;
  address?: string; verified?: number; source?: string; notes?: string;
}

function validateSupplier(body: SupplierBody | undefined): string | null {
  if (!body || typeof body !== 'object') return 'request body is missing or not application/json';
  if (!body.inn || !INN_RE.test(body.inn)) return 'ИНН — 10 или 12 цифр';
  if (!isValidInn(body.inn)) return INN_CHECKSUM_ERROR;
  if (!body.name || body.name.trim().length === 0) return 'Укажите название поставщика';
  if (!body.bank_bic || !BIC_RE.test(body.bank_bic)) return 'БИК банка — 9 цифр';
  if (body.account && !ACC_RE.test(body.account)) return 'Расчётный счёт — 20 цифр';
  if (body.bank_corr_account && !ACC_RE.test(body.bank_corr_account)) return 'Корреспондентский счёт — 20 цифр';
  return null;
}

// Владелец справочника — всегда текущий пользователь. Значения по умолчанию нет:
// роут закрыт apiKeyAuth, поэтому запрос без пользователя сюда не доходит, а если
// дойдёт — пусть падает явно, а не читает чужие банковские реквизиты.
function ownerOf(req: Request): number {
  const id = req.user?.id;
  if (id == null) throw new Error('supplier route reached without an authenticated user');
  return id;
}

/** Карточка для ответа API: + inn_valid — UI помечает карточки с битым ИНН. */
function withInnValid(s: Supplier): Supplier & { inn_valid: boolean } {
  return { ...s, inn_valid: isValidInn(s.inn) };
}

router.get('/', async (req: Request, res: Response) => {
  const q = (req.query.q as string | undefined) || undefined;
  const verified = req.query.verified !== undefined ? Number(req.query.verified) : undefined;
  const limit = Math.min(parseInt((req.query.limit as string) || '100', 10), 500);
  const offset = parseInt((req.query.offset as string) || '0', 10);
  const suppliers = await supplierRepo.list({ ownerUserId: ownerOf(req), q, verified, limit, offset });
  return res.json({ suppliers: suppliers.map(withInnValid) });
});

router.get('/:inn', async (req: Request, res: Response) => {
  const supplier = await supplierRepo.findByInn((req.params.inn as string), ownerOf(req));
  if (!supplier) return res.status(404).json({ error: 'Поставщик не найден' });
  return res.json({ supplier: withInnValid(supplier) });
});

router.post('/', async (req: Request, res: Response) => {
  const err = validateSupplier(req.body as SupplierBody);
  if (err) return res.status(400).json({ error: err });
  const body = req.body as Required<Pick<SupplierBody, 'inn' | 'name' | 'bank_bic'>> & SupplierBody;
  const contract = confirmedContract(body);
  if (typeof contract === 'string') return res.status(400).json({ error: contract });
  if (await supplierRepo.findByInn(body.inn, ownerOf(req))) {
    return res.status(409).json({ error: 'Поставщик с таким ИНН уже есть' });
  }
  const supplier = await supplierRepo.create({
    inn: body.inn, name: body.name, bank_bic: body.bank_bic,
    kpp: body.kpp ?? null, account: body.account ?? null,
    bank_corr_account: body.bank_corr_account ?? null,
    bank_name: body.bank_name ?? null, address: body.address ?? null,
    verified: 1, // ручное создание = подтверждено
    ...contract,
    source: body.source ?? 'manual',
    notes: body.notes ?? null,
  }, ownerOf(req));
  return res.status(201).json({ supplier });
});

router.patch('/:inn', async (req: Request, res: Response) => {
  const existing = await supplierRepo.findByInn((req.params.inn as string), ownerOf(req));
  if (!existing) return res.status(404).json({ error: 'Поставщик не найден' });
  const body = req.body as SupplierBody;
  if (body.bank_bic && !BIC_RE.test(body.bank_bic)) return res.status(400).json({ error: 'БИК банка — 9 цифр' });
  if (body.account && !ACC_RE.test(body.account)) return res.status(400).json({ error: 'Расчётный счёт — 20 цифр' });
  if (body.bank_corr_account && !ACC_RE.test(body.bank_corr_account)) return res.status(400).json({ error: 'Корреспондентский счёт — 20 цифр' });
  const contract = confirmedContract(body);
  if (typeof contract === 'string') return res.status(400).json({ error: contract });
  await supplierRepo.update((req.params.inn as string), ownerOf(req), { ...body, ...contract });
  return res.json({ supplier: await supplierRepo.findByInn((req.params.inn as string), ownerOf(req)) });
});

router.delete('/:inn', async (req: Request, res: Response) => {
  await supplierRepo.delete((req.params.inn as string), ownerOf(req));
  return res.json({ success: true });
});

// POST /api/suppliers/:inn/merge-into/:targetInn — «Объединить с…». Карточка
// :inn (обычно двойник с опечаткой в ИНН) вливается в :targetInn: накладные
// перепривязываются, правила поставщика переносятся, карточка :inn удаляется
// (полная строка — в ответе deleted_card). Только внутри своей компании: обе
// карточки ищутся по владельцу запроса, чужую найти нельзя.
router.post('/:inn/merge-into/:targetInn', async (req: Request, res: Response) => {
  try {
    const result = await mergeSupplierCards(
      ownerOf(req),
      String(req.params.inn),
      String(req.params.targetInn),
      req.user?.id ?? null,
    );
    return res.json(result);
  } catch (err) {
    if (err instanceof SupplierMergeError) return res.status(err.status).json({ error: err.message });
    throw err;
  }
});

// В карточку попадут только подтверждённые поля при отдельном сохранении.
router.post('/extract-contract', extractUpload.single('file'), async (req: Request, res: Response) => {
  if (!req.file) return res.status(400).json({ error: 'Выберите PDF или фото договора' });
  const file = req.file.path;
  let pdf: Awaited<ReturnType<typeof pdfToImages>> | undefined;
  try {
    if (path.extname(file).toLowerCase() === '.pdf') pdf = await pdfToImages(file, { maxPages: 1 });
    const extracted = await readSupplierContract(pdf?.paths[0] ?? file);
    if (!extracted.contract_number && !extracted.contract_date) {
      return res.status(422).json({ error: 'На первой странице не найдены номер и дата договора. Введите их вручную.' });
    }
    return res.json({ extracted });
  } catch (err) {
    if (err instanceof AiUnavailableError) return res.status(503).json({ error: err.text });
    return res.status(422).json({ error: 'Не удалось прочитать договор. Введите реквизиты вручную.' });
  } finally {
    pdf?.cleanup();
    await fs.promises.unlink(file).catch(() => logger.warn('Не удалось удалить временный файл договора'));
  }
});

// POST /api/suppliers/extract-from-photo — extract payee requisites from a
// photo/PDF. In dispatcher mode this is ASYNC: a job is created and dispatched
// to ProjectsFlow, and the route returns { jobId } immediately — the UI polls
// GET /extract-status/:jobId. In claude_api/hybrid mode it stays synchronous,
// returning { extracted } directly. Never saves a supplier (user confirms via
// POST /api/suppliers/merge).
router.post('/extract-from-photo', extractUpload.single('file'), async (req: Request, res: Response) => {
  if (!req.file) return res.status(400).json({ error: 'Файл не получен' });
  const tmpPath = req.file.path;
  const ext = path.extname(req.file.originalname).toLowerCase();
  const cfg = await invoiceRepo.getAnalyzerConfig();

  // ── Dispatcher mode: async via ProjectsFlow ──
  // The uploaded file already sits in the persistent supplierExtractDir (multer
  // storage), so it survives until the external session downloads it.
  if (cfg.mode === 'dispatcher') {
    let jobId: number | null = null;
    try {
      const token = crypto.randomBytes(32).toString('hex');
      jobId = await supplierExtractJobRepo.create({
        token,
        file_name: req.file.originalname,
        file_path: tmpPath,
        content_type: contentTypeForExt(ext),
        owner_user_id: req.user?.id ?? null,
      });
      await dispatchSupplierExtract(jobId, token, ext || '.jpg');
      logger.info('Supplier extract: dispatched', { jobId, fileName: req.file.originalname });
      return res.json({ jobId, async: true });
    } catch (err) {
      fs.promises.unlink(tmpPath).catch(() => { /* best-effort */ });
      // Dispatch failed before any task was created — finalise the job so it
      // doesn't sit in 'processing' until the 15-min stale sweep. The client
      // gets a clear status and offers a Retry (re-uploads the file → new job).
      if (jobId != null) await supplierExtractJobRepo.setError(jobId, (err as Error).message).catch(() => {});
      notifySupplierExtractError(req.file.originalname, (err as Error).message, req.user?.id ?? null).catch(() => {});
      if (err instanceof DispatcherConfigError) return res.status(503).json({ error: err.message });
      if (err instanceof DispatcherApiError) return res.status(502).json({ error: err.message });
      logger.error('Supplier extract dispatch failed', { error: (err as Error).message });
      return res.status(500).json({ error: (err as Error).message });
    }
  }

  // ── Остальные режимы: модель из настроек через ИИ-шлюз, синхронно ──
  let pdfCleanup: (() => void) | null = null;
  try {
    const target = await resolveAiTarget();
    // PDF — первой страницей-картинкой: реквизиты получателя всегда в шапке.
    let imagePath = tmpPath;
    if (ext === '.pdf') {
      const pdf = await pdfToImages(tmpPath, { maxPages: 1 });
      pdfCleanup = pdf.cleanup;
      if (!pdf.paths.length) {
        return res.status(400).json({ error: 'PDF-файл не содержит страниц' });
      }
      imagePath = pdf.paths[0];
    }

    logger.info('Supplier extract: starting OCR', { fileName: req.file.originalname, size: req.file.size, model: target.model });
    const result = await analyzeImageWithClaudeApi(imagePath, target);
    if (!result.success || !result.data) {
      return res.status(500).json({ error: result.error || 'Не удалось распознать реквизиты' });
    }
    const d = result.data;
    res.json({
      extracted: {
        inn: d.supplier_inn ?? null,
        name: d.supplier ?? null,
        bank_bic: d.supplier_bik ?? null,
        account: d.supplier_account ?? null,
        bank_corr_account: d.supplier_corr_account ?? null,
        address: d.supplier_address ?? null,
        kpp: null,
        bank_name: normalizeBankName(d.supplier_bank_name),
      },
    });
  } catch (err) {
    if (err instanceof AiUnavailableError) {
      return res.status(503).json({ error: `Распознавание сейчас недоступно: ${err.text}` });
    }
    logger.error('Supplier extract failed', { error: (err as Error).message });
    res.status(500).json({ error: (err as Error).message });
  } finally {
    pdfCleanup?.();
    fs.promises.unlink(tmpPath).catch(() => { /* best-effort */ });
  }
});

// GET /api/suppliers/extract-status/:jobId — poll an async extraction job.
router.get('/extract-status/:jobId', async (req: Request, res: Response) => {
  const id = parseInt(req.params.jobId as string, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'invalid job id' });
  const job = await supplierExtractJobRepo.getById(id);
  // Реквизиты из документа видит только тот, кто его загрузил (и администратор).
  if (!job || (job.owner_user_id !== req.user?.id && req.user?.role !== 'admin')) {
    return res.status(404).json({ error: 'Распознавание выписки не найдено' });
  }
  if (job.status === 'done') {
    let extracted: unknown = null;
    try { extracted = JSON.parse(job.result_json || '{}'); } catch { extracted = {}; }
    return res.json({ status: 'done', extracted });
  }
  if (job.status === 'error') return res.json({ status: 'error', error: job.error || 'recognition failed' });
  return res.json({ status: 'processing' });
});

// POST /api/suppliers/merge — INSERT or merge-empty-fields. Returns mode.
router.post('/merge', async (req: Request, res: Response) => {
  const body = req.body as SupplierBody;
  const err = validateSupplier(body);
  if (err) return res.status(400).json({ error: err });
  const result = await supplierRepo.mergeEmpty({
    inn: body.inn!,
    name: body.name!,
    bank_bic: body.bank_bic!,
    kpp: body.kpp ?? null,
    account: body.account ?? null,
    bank_corr_account: body.bank_corr_account ?? null,
    bank_name: body.bank_name ?? null,
    address: body.address ?? null,
    verified: body.verified ?? 0,
    source: body.source ?? 'photo-extract',
    notes: body.notes ?? null,
  }, ownerOf(req));
  return res.json(result);
});

router.post('/lookup-dadata', async (req: Request, res: Response) => {
  const inn = (req.body as { inn?: string }).inn;
  if (!inn || !INN_RE.test(inn)) return res.status(400).json({ error: 'ИНН — 10 или 12 цифр' });
  try {
    // Key from the Settings UI (analyzer_config) takes precedence; lookupPartyByInn
    // falls back to process.env.DADATA_API_KEY when this is null.
    const cfg = await invoiceRepo.getAnalyzerConfig();
    const party = await lookupPartyByInn(inn, cfg.dadata_api_key);
    if (!party) return res.json({ party: null });
    return res.json({ party });
  } catch (err) {
    if (err instanceof DadataNotConfiguredError) {
      return res.status(503).json({ error: 'Поиск по ИНН не настроен' });
    }
    return res.status(502).json({ error: (err as Error).message });
  }
});

export default router;
