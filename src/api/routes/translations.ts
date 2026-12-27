import { Router, type Request, type Response } from 'express';
import { AiUnavailableError } from '../../ai/errors';
import { userRepo } from '../../database/repositories/userRepo';
import { isLocale, isTargetLocale, LANGUAGES, TARGET_LOCALES, type Locale, type TargetLocale } from '../../i18n/locales';
import { logger } from '../../utils/logger';
import { readAutoJob, startBatchLanguageJob, startLanguageJob, stopLanguageJob } from '../../translations/autoJobRunner';
import { deleteGlossaryTerm, listGlossary, upsertGlossaryTerm } from '../../translations/glossary';
import { runLocaleQualityAudit } from '../../translations/qualityAudit';
import { AUTO_TRANSLATE_BATCH, isAiConfiguredForTranslations, translateBatchWithAi } from '../../translations/autoTranslate';
import {
  exportLocaleEntries,
  getEntries,
  getLanguagesOverview,
  getTranslationActor,
  hideIncompleteLocales,
  importLocaleEntries,
  listCandidateKeys,
  listCategoryStats,
  listEntries,
  listTranslationHistory,
  resetAutomaticOverrides,
  saveOverride,
  setLocaleVisibility,
  setNightly,
} from '../../translations/editorService';
import { getBaseCatalog, refreshTranslationSnapshot } from '../../translations/snapshots';
import { loadRowsForKeys, writeTranslationAudit } from '../../translations/store';
import { isTranslationFilter, parseTranslationView } from '../../translations/view';

const router = Router();

// Лимит чернового автоперевода из редактора: 6 запросов / 60 секунд на пользователя.
const AUTO_WINDOW_MS = 60_000;
const AUTO_MAX_REQUESTS = 6;
const autoHits = new Map<number, number[]>();

function checkAutoRateLimit(userId: number): number | null {
  const now = Date.now();
  const prev = (autoHits.get(userId) ?? []).filter((t) => now - t < AUTO_WINDOW_MS);
  if (prev.length >= AUTO_MAX_REQUESTS) {
    const retryAfter = Math.max(1, Math.ceil((AUTO_WINDOW_MS - (now - prev[0])) / 1000));
    return retryAfter;
  }
  prev.push(now);
  autoHits.set(userId, prev);
  return null;
}

function errorStatus(code: string): number {
  if (code === 'forbidden') return 403;
  if (code === 'job_running') return 409;
  if (code === 'ai_not_configured') return 503;
  if (code === 'user_not_found' || code === 'unknown_key') return 404;
  return 400;
}

function requireActor(req: Request, res: Response) {
  const actor = getTranslationActor(req);
  if (!actor) {
    res.status(403).json({ error: 'forbidden' });
    return null;
  }
  return actor;
}

function requireManager(req: Request, res: Response) {
  const actor = requireActor(req, res);
  if (!actor) return null;
  if (!actor.canManageLanguages) {
    res.status(403).json({ error: 'forbidden' });
    return null;
  }
  return actor;
}

router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  next();
});

// GET /api/translations — строки редактора + сводка языков + разделы.
router.get('/', async (req: Request, res: Response) => {
  const actor = requireActor(req, res);
  if (!actor) return;
  try {
    const view = parseTranslationView(req.query as Record<string, unknown>);
    const [listing, overview, categories] = await Promise.all([
      listEntries(view),
      getLanguagesOverview(),
      listCategoryStats(),
    ]);
    res.json({
      actor: {
        canEditTranslations: actor.canEditTranslations,
        canManageLanguages: actor.canManageLanguages,
      },
      view,
      ...listing,
      ...overview,
      categories,
    });
  } catch (err) {
    logger.error('GET /api/translations failed', { error: (err as Error).message });
    res.status(500).json({ error: 'generic' });
  }
});

// GET /api/translations/categories — только список разделов с количеством строк.
router.get('/categories', async (req: Request, res: Response) => {
  const actor = requireActor(req, res);
  if (!actor) return;
  const categories = await listCategoryStats();
  res.json({ categories });
});

// GET /api/translations/history — история правок (вся или по конкретной ячейке).
router.get('/history', async (req: Request, res: Response) => {
  const actor = requireActor(req, res);
  if (!actor) return;
  const locale = typeof req.query.locale === 'string' && isLocale(req.query.locale) ? req.query.locale : undefined;
  const key = typeof req.query.key === 'string' ? req.query.key.trim() : undefined;
  const limit = Number(req.query.limit) || 50;
  const items = await listTranslationHistory({ locale, key, limit });
  res.json({ items });
});

// PUT /api/translations — сохранение одной правки или пачки черновиков.
router.put('/', async (req: Request, res: Response) => {
  const actor = requireActor(req, res);
  if (!actor) return;
  const body = (req.body ?? {}) as {
    locale?: string;
    key?: string;
    value?: string;
    keep?: boolean;
    items?: Array<{ locale?: string; key?: string; value?: string; keep?: boolean }>;
  };

  const batch = Array.isArray(body.items)
    ? body.items
    : [{ locale: body.locale, key: body.key, value: body.value, keep: body.keep }];

  if (batch.length === 0 || batch.length > 200) {
    res.status(400).json({ error: 'bad_request' });
    return;
  }

  const results: Array<{ ok: boolean; locale?: string; key?: string; action?: string; value?: string | null; code?: string; expected?: string }> = [];
  let savedCount = 0;

  // Один снимок на язык, в том числе если часть пачки уже записана до ошибки.
  const changed = new Set<Locale>();
  try {
    for (const item of batch) {
      if (typeof item?.locale !== 'string' || typeof item?.key !== 'string' || typeof item?.value !== 'string') {
        results.push({ ok: false, locale: item?.locale, key: item?.key, code: 'bad_request' });
        continue;
      }
      const r = await saveOverride({
        locale: item.locale,
        key: item.key,
        value: item.value,
        keep: Boolean(item.keep),
        actor,
        deferSnapshot: true,
      });
      if (r.ok) {
        changed.add(r.locale);
        savedCount++;
        results.push(r);
      } else {
        results.push({ ok: false, locale: item.locale, key: item.key, code: r.code, expected: r.expected });
      }
    }
  } finally {
    await Promise.all([...changed].map((locale) => refreshTranslationSnapshot(locale)));
  }

  if (batch.length === 1 && !results[0].ok) {
    res.status(errorStatus(results[0].code || 'bad_request')).json({
      error: results[0].code || 'bad_request',
      expected: results[0].expected,
    });
    return;
  }

  res.json({ ok: savedCount > 0 || batch.every((x) => !x), savedCount, results });
});

// PATCH /api/translations — управление видимостью языка, скрытием неготовых и ночным автопереводом (только админ).
router.patch('/', async (req: Request, res: Response) => {
  const actor = requireManager(req, res);
  if (!actor) return;
  const body = (req.body ?? {}) as { locale?: string; visible?: boolean; nightly?: boolean; hideIncompleteBelow?: number };

  try {
    if (typeof body.nightly === 'boolean') {
      const nightly = await setNightly(body.nightly, actor);
      res.json({ ok: true, nightly });
      return;
    }
    if (typeof body.hideIncompleteBelow === 'number' && Number.isFinite(body.hideIncompleteBelow)) {
      const result = await hideIncompleteLocales(body.hideIncompleteBelow, actor);
      res.json({ ok: true, ...result });
      return;
    }
    if (typeof body.locale === 'string' && typeof body.visible === 'boolean') {
      if (!isTargetLocale(body.locale)) {
        res.status(400).json({ error: 'unknown_locale' });
        return;
      }
      const hidden = await setLocaleVisibility(body.locale, body.visible, actor);
      res.json({ ok: true, hidden });
      return;
    }
    res.status(400).json({ error: 'bad_request' });
  } catch (err) {
    const code = (err as { code?: string }).code || 'generic';
    res.status(errorStatus(code)).json({ error: code });
  }
});

// DELETE /api/translations/auto-rows?locale=xx — сбросить только автоматические переводы языка (только админ).
router.delete('/auto-rows', async (req: Request, res: Response) => {
  const actor = requireManager(req, res);
  if (!actor) return;
  const locale = typeof req.query.locale === 'string' ? req.query.locale : '';
  if (!isTargetLocale(locale)) {
    res.status(400).json({ error: 'unknown_locale' });
    return;
  }
  const deleted = await resetAutomaticOverrides(locale, actor);
  res.json({ ok: true, locale, deleted });
});

// GET /api/translations/export?locale=xx — выгрузка словаря языка в JSON.
router.get('/export', async (req: Request, res: Response) => {
  const actor = requireActor(req, res);
  if (!actor) return;
  const locale = typeof req.query.locale === 'string' ? req.query.locale : '';
  if (!isLocale(locale)) {
    res.status(400).json({ error: 'unknown_locale' });
    return;
  }
  const payload = await exportLocaleEntries(locale);
  res.setHeader('Content-Disposition', `attachment; filename="scanflow-translations-${locale}.json"`);
  res.json(payload);
});

// POST /api/translations/import — импорт переводов из JSON (валидирует ICU и защищает ручные правки).
router.post('/import', async (req: Request, res: Response) => {
  const actor = requireActor(req, res);
  if (!actor) return;
  const body = (req.body ?? {}) as {
    locale?: string;
    entries?: unknown;
    overwriteManual?: boolean;
  };
  if (!isLocale(body.locale)) {
    res.status(400).json({ error: 'unknown_locale' });
    return;
  }
  let pairs: Array<{ key: string; value: string }> = [];
  if (Array.isArray(body.entries)) {
    pairs = body.entries
      .filter((x): x is { key: string; value: string } => Boolean(x && typeof x === 'object' && typeof (x as { key?: unknown }).key === 'string' && typeof (x as { value?: unknown }).value === 'string'))
      .map((x) => ({ key: x.key, value: x.value }));
  } else if (body.entries && typeof body.entries === 'object') {
    pairs = Object.entries(body.entries as Record<string, unknown>)
      .filter(([, v]) => typeof v === 'string')
      .map(([k, v]) => ({ key: k, value: v as string }));
  } else {
    res.status(400).json({ error: 'bad_request' });
    return;
  }
  if (pairs.length === 0 || pairs.length > 20_000) {
    res.status(400).json({ error: 'bad_request' });
    return;
  }
  const result = await importLocaleEntries({
    locale: body.locale,
    entries: pairs,
    overwriteManual: Boolean(body.overwriteManual) && actor.canManageLanguages,
    actor,
  });
  res.json({ ok: true, ...result });
});

// GET /api/translations/auto — статус фоновой задачи и доступность ИИ-шлюза.
router.get('/auto', async (req: Request, res: Response) => {
  const actor = requireActor(req, res);
  if (!actor) return;
  const [job, ai] = await Promise.all([readAutoJob(), isAiConfiguredForTranslations()]);

  let candidates: string[] | undefined;
  const locale = typeof req.query.locale === 'string' ? req.query.locale : '';
  if (isTargetLocale(locale) && req.query.candidates === '1') {
    const section = typeof req.query.section === 'string' ? req.query.section : undefined;
    const filter = isTranslationFilter(req.query.filter) ? req.query.filter : undefined;
    const query = typeof req.query.q === 'string' ? req.query.q : undefined;
    candidates = await listCandidateKeys(locale, { section, filter, query });
  }

  res.json({
    job,
    aiAvailable: ai.ok,
    aiDetail: ai.ok ? null : ai.detail,
    ...(candidates ? { candidates } : {}),
  });
});

// GET /api/translations/glossary — список терминов глоссария.
router.get('/glossary', async (req: Request, res: Response) => {
  const actor = requireActor(req, res);
  if (!actor) return;
  const entries = await listGlossary({ bypassCache: true });
  res.json({ entries });
});

// POST /api/translations/glossary — создать или обновить термин глоссария.
router.post('/glossary', async (req: Request, res: Response) => {
  const actor = requireActor(req, res);
  if (!actor) return;
  const body = (req.body ?? {}) as {
    id?: number;
    term?: string;
    doNotTranslate?: boolean;
    translations?: Record<string, string>;
    note?: string | null;
  };
  const result = await upsertGlossaryTerm(
    {
      id: body.id,
      term: body.term ?? '',
      doNotTranslate: body.doNotTranslate,
      translations: body.translations,
      note: body.note,
    },
    actor,
  );
  if (!result.ok) {
    res.status(errorStatus(result.code)).json({ error: result.code });
    return;
  }
  const entries = await listGlossary({ bypassCache: true });
  res.json({ ok: true, entry: result.entry, entries });
});

// DELETE /api/translations/glossary/:id — удалить термин глоссария (только админ).
router.delete('/glossary/:id', async (req: Request, res: Response) => {
  const actor = requireManager(req, res);
  if (!actor) return;
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'bad_request' });
    return;
  }
  const result = await deleteGlossaryTerm(id, actor);
  const entries = await listGlossary({ bypassCache: true });
  res.json({ ok: true, deleted: result.deleted, entries });
});

// GET /api/translations/audit?locale=xx — автоматический аудит качества переводов локали.
router.get('/audit', async (req: Request, res: Response) => {
  const actor = requireActor(req, res);
  if (!actor) return;
  const locale = typeof req.query.locale === 'string' ? req.query.locale : '';
  if (!isTargetLocale(locale)) {
    res.status(400).json({ error: 'unknown_locale' });
    return;
  }
  const report = await runLocaleQualityAudit(locale);
  res.json(report);
});

// POST /api/translations/auto — либо фоновый перевод всего языка / пачки языков (админ), либо черновики для пачки ключей.
router.post('/auto', async (req: Request, res: Response) => {
  const actor = requireActor(req, res);
  if (!actor) return;
  const body = (req.body ?? {}) as {
    whole?: boolean;
    batch?: 'indexed' | string[];
    autoPublish?: boolean;
    locale?: string;
    keys?: string[];
  };

  if (body.batch) {
    if (!actor.canManageLanguages) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    const locales: TargetLocale[] = body.batch === 'indexed'
      ? TARGET_LOCALES.filter((l) => LANGUAGES[l].indexed)
      : (Array.isArray(body.batch) ? body.batch.filter((l): l is TargetLocale => isTargetLocale(l)) : []);
    if (locales.length === 0) {
      res.status(400).json({ error: 'bad_request' });
      return;
    }
    const started = await startBatchLanguageJob({
      locales,
      autoPublish: Boolean(body.autoPublish),
      startedBy: actor.userId,
      startedByName: actor.username,
    });
    if (!started.ok) {
      res.status(errorStatus(started.code)).json({ error: started.code });
      return;
    }
    res.status(202).json({ ok: true, job: started.job });
    return;
  }

  if (!isTargetLocale(body.locale)) {
    res.status(400).json({ error: 'unknown_locale' });
    return;
  }
  const locale: TargetLocale = body.locale;

  if (body.whole) {
    if (!actor.canManageLanguages) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    const started = await startLanguageJob({
      locale,
      autoPublish: Boolean(body.autoPublish),
      startedBy: actor.userId,
      startedByName: actor.username,
    });
    if (!started.ok) {
      res.status(errorStatus(started.code)).json({ error: started.code });
      return;
    }
    res.status(202).json({ ok: true, job: started.job });
    return;
  }

  const retryAfter = checkAutoRateLimit(actor.userId);
  if (retryAfter !== null) {
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({ error: 'rate_limited', retryAfter });
    return;
  }

  const rawKeys = Array.isArray(body.keys) ? body.keys.filter((k): k is string => typeof k === 'string') : [];
  if (rawKeys.length === 0) {
    res.status(400).json({ error: 'bad_request' });
    return;
  }
  const slice = [...new Set(rawKeys)].slice(0, AUTO_TRANSLATE_BATCH);
  const base = getBaseCatalog();
  const existing = await loadRowsForKeys([locale], slice);
  const targetRows = existing.get(locale);

  const entries = await getEntries(locale, slice);
  const toTranslate: Array<{ key: string; ru: string }> = [];
  let skippedManual = 0;

  for (const e of entries) {
    if (!Object.hasOwn(base, e.key)) continue;
    if (targetRows?.get(e.key)?.updatedById != null) {
      skippedManual++;
      continue;
    }
    toTranslate.push({ key: e.key, ru: e.ru });
  }

  if (toTranslate.length === 0) {
    res.json({ accepted: {}, rejected: [], skippedManual });
    return;
  }

  try {
    const result = await translateBatchWithAi(locale, toTranslate);
    res.json({ accepted: result.accepted, rejected: result.rejected, skippedManual });
  } catch (err) {
    if (err instanceof AiUnavailableError) {
      res.status(503).json({ error: 'ai_not_configured', detail: err.text });
      return;
    }
    logger.error('POST /api/translations/auto failed', { locale, error: (err as Error).message });
    res.status(502).json({ error: 'ai_failed' });
  }
});

// DELETE /api/translations/auto — остановка фонового автоперевода (только админ).
router.delete('/auto', async (req: Request, res: Response) => {
  const actor = requireManager(req, res);
  if (!actor) return;
  const job = await stopLanguageJob({ id: actor.userId, name: actor.username });
  res.json({ ok: true, job });
});

// GET /api/translations/translators — список переводчиков (только админ).
router.get('/translators', async (req: Request, res: Response) => {
  const actor = requireManager(req, res);
  if (!actor) return;
  const translators = await userRepo.listTranslators();
  res.json({ translators });
});

// POST /api/translations/translators — выдать или снять право переводчика (только админ).
router.post('/translators', async (req: Request, res: Response) => {
  const actor = requireManager(req, res);
  if (!actor) return;
  const body = (req.body ?? {}) as { login?: string; enabled?: boolean };
  const login = typeof body.login === 'string' ? body.login.trim() : '';
  if (!login || typeof body.enabled !== 'boolean') {
    res.status(400).json({ error: 'bad_request' });
    return;
  }
  const user = await userRepo.findByLogin(login);
  if (!user) {
    res.status(404).json({ error: 'user_not_found' });
    return;
  }
  await userRepo.setCanEditTranslations(user.id, body.enabled);
  await writeTranslationAudit({
    userId: actor.userId,
    userName: actor.username,
    action: body.enabled ? 'translator_grant' : 'translator_revoke',
    entityId: `user:${user.id}`,
    details: { targetUserId: user.id, targetUsername: user.username, enabled: body.enabled },
  }).catch(() => {});
  const translators = await userRepo.listTranslators();
  res.json({ ok: true, translators });
});

export default router;
