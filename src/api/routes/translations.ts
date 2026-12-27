import { Router, type Request, type Response } from 'express';
import { AiUnavailableError } from '../../ai/errors';
import { userRepo } from '../../database/repositories/userRepo';
import { isLocale, isTargetLocale, type TargetLocale } from '../../i18n/locales';
import { logger } from '../../utils/logger';
import { readAutoJob, startLanguageJob, stopLanguageJob } from '../../translations/autoJobRunner';
import { AUTO_TRANSLATE_BATCH, isAiConfiguredForTranslations, translateBatchWithAi } from '../../translations/autoTranslate';
import {
  getEntries,
  getLanguagesOverview,
  getTranslationActor,
  listCandidateKeys,
  listCategoryStats,
  listEntries,
  listTranslationHistory,
  saveOverride,
  setLocaleVisibility,
  setNightly,
} from '../../translations/editorService';
import { getBaseCatalog } from '../../translations/snapshots';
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
    });
    if (r.ok) {
      savedCount++;
      results.push(r);
    } else {
      results.push({ ok: false, locale: item.locale, key: item.key, code: r.code, expected: r.expected });
    }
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

// PATCH /api/translations — управление видимостью языка и ночным автопереводом (только админ).
router.patch('/', async (req: Request, res: Response) => {
  const actor = requireManager(req, res);
  if (!actor) return;
  const body = (req.body ?? {}) as { locale?: string; visible?: boolean; nightly?: boolean };

  try {
    if (typeof body.nightly === 'boolean') {
      const nightly = await setNightly(body.nightly, actor);
      res.json({ ok: true, nightly });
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

// POST /api/translations/auto — либо фоновый перевод всего языка (whole: true, админ), либо черновики для пачки ключей.
router.post('/auto', async (req: Request, res: Response) => {
  const actor = requireActor(req, res);
  if (!actor) return;
  const body = (req.body ?? {}) as {
    whole?: boolean;
    locale?: string;
    keys?: string[];
  };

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
