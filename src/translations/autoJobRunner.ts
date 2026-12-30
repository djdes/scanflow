import crypto from 'crypto';
import { AiUnavailableError } from '../ai/errors';
import { userRepo } from '../database/repositories/userRepo';
import { LANGUAGES, type TargetLocale } from '../i18n/locales';
import { parseValidChatIds } from '../notifications/telegram/chatIds';
import { sendMessage } from '../notifications/telegram/telegramClient';
import { logger } from '../utils/logger';
import {
  AUTO_JOB_HEARTBEAT_MS,
  AUTO_JOB_MAX_FAILURES,
  AUTO_JOB_SETTING,
  backoffDelayMs,
  createRunningJob,
  isJobLive,
  isJobStale,
  parseAutoJobState,
  type AutoJobErrorCode,
  type AutoJobState,
} from './autoJob';
import { AUTO_TRANSLATE_BATCH, isAiConfiguredForTranslations, translateBatchWithAi } from './autoTranslate';
import {
  getBaseCatalog,
  HIDDEN_LOCALES_SETTING,
  parseHiddenLocalesSetting,
  refreshHiddenLocalesSnapshot,
  refreshTranslationSnapshot,
} from './snapshots';
import {
  effectiveRussian,
  listMissingKeys,
  listLanguageStats,
  loadRowsForKeys,
  readPlatformSetting,
  updatePlatformSetting,
  writeAutomaticRows,
  writeTranslationAudit,
} from './store';

let activeJobId: string | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function readAutoJob(): Promise<(AutoJobState & { stale: boolean }) | null> {
  const raw = await readPlatformSetting(AUTO_JOB_SETTING);
  const job = parseAutoJobState(raw);
  if (!job) return null;
  return { ...job, stale: isJobStale(job) };
}

async function patchJob(id: string, fn: (job: AutoJobState) => AutoJobState): Promise<AutoJobState | null> {
  return updatePlatformSetting(AUTO_JOB_SETTING, (raw) => {
    const cur = parseAutoJobState(raw);
    if (!cur || cur.id !== id || cur.status !== 'running') return { next: raw ?? '', result: null };
    const next = { ...fn(cur), updatedAt: new Date().toISOString() };
    return { next: JSON.stringify(next), result: next };
  });
}

async function notifyAdminJobFinished(job: AutoJobState): Promise<void> {
  try {
    const recipientId = job.startedBy ?? (await userRepo.firstUserId());
    if (!recipientId) return;
    const tg = await userRepo.getTelegramConfig(recipientId);
    const chatIds = parseValidChatIds(tg?.chat_id);
    if (!tg?.bot_token || chatIds.length === 0) return;
    const name = `${LANGUAGES[job.locale].name} (${job.locale.toUpperCase()})`;
    const icon = job.status === 'done' ? '✅' : '⚠️';
    const header = job.status === 'done'
      ? `${icon} Автоперевод завершён: ${name}`
      : `${icon} Автоперевод остановился с ошибкой: ${name}`;
    const lines = [
      header,
      `Записано: ${job.done} из ${job.total}${job.rejected > 0 ? ` · отклонено: ${job.rejected}` : ''}`,
    ];
    if (job.errorCode) lines.push(`Причина: ${job.errorCode}`);
    if (job.startedByName === 'nightly') lines.push('Режим: ночной автоперевод');
    const text = lines.join('\n');
    for (const chatId of chatIds) {
      await sendMessage(tg.bot_token, chatId, text).catch(() => {});
    }
  } catch {
    // уведомление не должно ломать завершение задачи
  }
}

async function maybeAutoPublishLocale(locale: TargetLocale, actor: { id: number | null; name: string | null }): Promise<boolean> {
  try {
    const [, stats] = await listLanguageStats(undefined, [locale]);
    if (!stats?.total || stats.percent < 80) return false;
    const { percent } = stats;
    const changed = await updatePlatformSetting(HIDDEN_LOCALES_SETTING, (raw) => {
      const hidden = parseHiddenLocalesSetting(raw);
      if (!hidden.includes(locale)) return { next: JSON.stringify(hidden), result: false };
      const next = hidden.filter((l) => l !== locale);
      return { next: JSON.stringify(next), result: true };
    });
    if (changed) {
      await refreshHiddenLocalesSnapshot().catch(() => {});
      writeTranslationAudit({
        userId: actor.id,
        userName: actor.name,
        action: 'locale_auto_publish',
        entityId: `locale:${locale}`,
        details: { locale, percent, automatic: true },
      }).catch(() => {});
    }
    return Boolean(changed);
  } catch {
    return false;
  }
}

async function finishJob(
  id: string, status: 'done' | 'stopped' | 'failed', errorCode: AutoJobErrorCode | null, published = false,
): Promise<AutoJobState | null> {
  const finished = await patchJob(id, (cur) => ({
    ...cur,
    status: cur.stopRequested ? 'stopped' : status,
    queue: status === 'done' && !cur.stopRequested ? [] : cur.queue,
    errorCode: cur.stopRequested ? null : errorCode,
    retrying: false,
    finishedAt: new Date().toISOString(),
  }));
  if (finished?.status === 'done' && finished.autoPublish && !published) {
    await maybeAutoPublishLocale(finished.locale, { id: finished.startedBy, name: finished.startedByName });
  }
  if (finished && (finished.status === 'done' || finished.status === 'failed')) {
    await notifyAdminJobFinished(finished);
  }
  return finished;
}

export async function startLanguageJob(input: {
  locale: TargetLocale;
  startedBy: number | null;
  startedByName: string | null;
  queue?: TargetLocale[];
  autoPublish?: boolean;
}): Promise<{ ok: true; job: AutoJobState } | { ok: false; code: 'ai_not_configured' | 'job_running' | 'nothing_to_translate' }> {
  const aiCheck = await isAiConfiguredForTranslations();
  if (!aiCheck.ok && (!aiCheck.retryAtMs || !aiCheck.engine)) return { ok: false, code: 'ai_not_configured' };

  const missing = await listMissingKeys(input.locale);
  if (missing.length === 0) return { ok: false, code: 'nothing_to_translate' };

  const jobId = crypto.randomBytes(8).toString('hex');
  const created = await updatePlatformSetting(AUTO_JOB_SETTING, (raw) => {
    const cur = parseAutoJobState(raw);
    if (isJobLive(cur)) {
      return { next: raw ?? '', result: null };
    }
    const nextJob = createRunningJob({
      id: jobId,
      engine: aiCheck.engine,
      retryAtMs: aiCheck.ok ? null : aiCheck.retryAtMs,
      locale: input.locale,
      total: missing.length,
      startedBy: input.startedBy,
      startedByName: input.startedByName,
      queue: input.queue,
      autoPublish: input.autoPublish,
    });
    return { next: JSON.stringify(nextJob), result: nextJob };
  });

  if (!created) return { ok: false, code: 'job_running' };

  writeTranslationAudit({
    userId: input.startedBy,
    userName: input.startedByName,
    action: 'auto_job_start',
    entityId: `${input.locale}:*`,
    details: {
      locale: input.locale,
      total: missing.length,
      retryAtMs: created.retryAtMs,
      queue: input.queue ?? [],
      autoPublish: Boolean(input.autoPublish),
      automatic: true,
    },
  }).catch(() => {});

  if (created.status === 'running') launchWorker(created, missing);
  return { ok: true, job: created };
}

function launchWorker(job: AutoJobState, missing: string[]): void {
  activeJobId = job.id;
  setImmediate(() => {
    runJobLoop(job.id, job.locale, missing, job.done).catch(async (err) => {
      logger.error('auto-translate job crashed', { jobId: job.id, error: (err as Error).message });
      await finishJob(job.id, 'failed', 'internal').catch(() => {});
    }).finally(() => {
      if (activeJobId === job.id) activeJobId = null;
    });
  });
}

/** Продолжает только уже запущенное задание. CAS исключает захват двумя процессами
 * и запуск после отмены. Новый id при восстановлении обрывает запоздавший старый воркер. */
export async function resumePendingTranslation(now: Date = new Date()): Promise<boolean> {
  const job = await readAutoJob();
  if (!job || job.stopRequested || !job.engine || activeJobId === job.id) return false;
  const due = job.status === 'waiting' && job.retryAtMs !== null && job.retryAtMs <= now.getTime();
  if (!due && !isJobStale(job, now.getTime())) return false;

  // Перечитываем остаток: за время ожидания могли появиться ручные переводы.
  const missing = await listMissingKeys(job.locale);
  const resumed = await updatePlatformSetting<AutoJobState | null>(AUTO_JOB_SETTING, (raw) => {
    const cur = parseAutoJobState(raw);
    if (!cur || cur.id !== job.id || cur.status !== job.status || cur.stopRequested || cur.updatedAt !== job.updatedAt) {
      return { next: raw ?? '', result: null };
    }
    const next = createRunningJob({
      ...cur,
      id: due ? cur.id : crypto.randomBytes(8).toString('hex'),
      retryAtMs: null,
      total: cur.done + missing.length,
      now,
    });
    next.done = cur.done;
    return { next: JSON.stringify(next), result: next };
  });
  if (!resumed) return false;
  launchWorker(resumed, missing);
  logger.info('auto-translate resumed', { jobId: resumed.id, locale: resumed.locale, remaining: missing.length });
  return true;
}

/** Запускает последовательный перевод нескольких языков (например, всех индексируемых). */
export async function startBatchLanguageJob(input: {
  locales: TargetLocale[];
  autoPublish?: boolean;
  startedBy: number | null;
  startedByName: string | null;
}): Promise<{ ok: true; job: AutoJobState } | { ok: false; code: 'ai_not_configured' | 'job_running' | 'nothing_to_translate' }> {
  if (isJobLive(await readAutoJob())) return { ok: false, code: 'job_running' };
  const unique = [...new Set(input.locales)];
  for (let i = 0; i < unique.length; i++) {
    const loc = unique[i];
    const missing = await listMissingKeys(loc);
    if (missing.length > 0) {
      return startLanguageJob({
        locale: loc,
        queue: unique.slice(i + 1),
        autoPublish: input.autoPublish,
        startedBy: input.startedBy,
        startedByName: input.startedByName,
      });
    }
    if (input.autoPublish) {
      await maybeAutoPublishLocale(loc, { id: input.startedBy, name: input.startedByName });
    }
  }
  return { ok: false, code: 'nothing_to_translate' };
}

export async function stopLanguageJob(actor?: { id: number | null; name: string | null }): Promise<AutoJobState | null> {
  const updated = await updatePlatformSetting(AUTO_JOB_SETTING, (raw) => {
    const cur = parseAutoJobState(raw);
    if (!cur) return { next: raw ?? '', result: null };
    if (cur.status !== 'running' && cur.status !== 'waiting') return { next: raw ?? '', result: cur };
    if (cur.status === 'waiting' || isJobStale(cur) || activeJobId !== cur.id) {
      const stopped: AutoJobState = {
        ...cur,
        status: 'stopped',
        retryAtMs: null,
        stopRequested: true,
        retrying: false,
        updatedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      };
      return { next: JSON.stringify(stopped), result: stopped };
    }
    const next: AutoJobState = {
      ...cur,
      stopRequested: true,
      updatedAt: new Date().toISOString(),
    };
    return { next: JSON.stringify(next), result: next };
  });
  if (updated && actor) {
    writeTranslationAudit({
      userId: actor.id,
      userName: actor.name,
      action: 'auto_job_stop',
      entityId: `${updated.locale}:*`,
      details: { locale: updated.locale, done: updated.done, total: updated.total, automatic: true },
    }).catch(() => {});
  }
  return updated;
}

async function runJobLoop(jobId: string, locale: TargetLocale, keys: string[], alreadyDone = 0): Promise<void> {
  const base = getBaseCatalog();
  const heartbeat = setInterval(() => {
    patchJob(jobId, (c) => c).catch(() => {});
  }, AUTO_JOB_HEARTBEAT_MS);
  heartbeat.unref?.();

  let batchesDone = 0;
  // Если осталось больше пятой части каталога, порог 80% ещё недостижим.
  // После этого проверяем реальную готовность после каждой записанной пачки.
  const maxMissing = Math.floor(Object.keys(base).length / 5);
  let published = false;
  async function snapshotProgress(checkPublication: boolean): Promise<void> {
    try {
      await refreshTranslationSnapshot(locale);
      if (!checkPublication || published) return;
      const owner = await readAutoJob();
      if (owner?.id !== jobId || owner.stopRequested || owner.locale !== locale || !isJobLive(owner)) return;
      published = await maybeAutoPublishLocale(locale, { id: owner.startedBy, name: owner.startedByName });
    } catch (error) {
      logger.warn('auto-translate snapshot refresh failed', { locale, error: (error as Error).message });
    }
  }

  let totalDone = alreadyDone;
  let totalRejected = 0;
  const rejectedKeys: string[] = [];
  const pushRejected = (keysList: readonly string[]) => {
    for (const k of keysList) {
      if (rejectedKeys.length >= 50) break;
      if (!rejectedKeys.includes(k)) rejectedKeys.push(k);
    }
  };
  let consecutiveFailures = 0;
  let offset = 0;

  try {
    while (offset < keys.length) {
      const state = await readAutoJob();
      if (!state || state.id !== jobId || state.status !== 'running') return;
      if (state.stopRequested) {
        await finishJob(jobId, 'stopped', null);
        await refreshTranslationSnapshot(locale).catch(() => {});
        return;
      }

      const slice = keys.slice(offset, offset + AUTO_TRANSLATE_BATCH);
      const rowsByLoc = await loadRowsForKeys(['ru', locale], slice);
      const ruRows = rowsByLoc.get('ru');
      const targetRows = rowsByLoc.get(locale);

      const items = slice
        .filter((k) => {
          const existing = targetRows?.get(k);
          return !existing || existing.updatedById === null;
        })
        .map((k) => ({ key: k, ru: effectiveRussian(k, base, ruRows) }));

      if (items.length === 0) {
        offset += slice.length;
        continue;
      }

      try {
        const res = await translateBatchWithAi(locale, items, state.engine);
        const acceptedEntries = Object.entries(res.accepted).map(([key, value]) => ({
          key,
          value,
          sourceRu: items.find((it) => it.key === key)?.ru ?? base[key] ?? '',
        }));

        if (acceptedEntries.length === 0) {
          consecutiveFailures++;
          if (consecutiveFailures >= AUTO_JOB_MAX_FAILURES) {
            totalRejected += res.rejected.length;
            pushRejected(res.rejected);
            await patchJob(jobId, (c) => ({ ...c, done: totalDone, rejected: totalRejected, rejectedKeys: [...rejectedKeys], consecutiveFailures }));
            await finishJob(jobId, 'failed', 'ai_bad_replies');
            await refreshTranslationSnapshot(locale).catch(() => {});
            return;
          }
          await patchJob(jobId, (c) => ({ ...c, rejected: totalRejected, rejectedKeys: [...rejectedKeys], consecutiveFailures, retrying: true }));
          await sleep(backoffDelayMs(consecutiveFailures));
          continue;
        }

        const owner = await readAutoJob();
        if (owner?.id !== jobId || owner.status !== 'running') return;
        totalDone += await writeAutomaticRows(locale, acceptedEntries);
        totalRejected += res.rejected.length;
        pushRejected(res.rejected);
        consecutiveFailures = 0;
        batchesDone++;
        offset += slice.length;

        const progress = await patchJob(jobId, (c) => ({
          ...c,
          done: totalDone,
          rejected: totalRejected,
          rejectedKeys: [...rejectedKeys],
          consecutiveFailures: 0,
          retrying: false,
        }));

        const checkPublication = progress?.autoPublish && !progress.stopRequested && !published
          && offset < keys.length && keys.length - offset + totalRejected <= maxMissing;
        if (checkPublication || batchesDone % 10 === 0) {
          await snapshotProgress(Boolean(checkPublication));
        }
      } catch (err) {
        if (err instanceof AiUnavailableError && err.reason === 'rate_limited' && err.retryAtMs && err.retryAtMs > Date.now()) {
          const retryAtMs = err.retryAtMs;
          const paused = await patchJob(jobId, (cur) => ({
            ...cur,
            engine: cur.engine ?? err.engine,
            status: cur.stopRequested ? 'stopped' : 'waiting',
            finishedAt: cur.stopRequested ? new Date().toISOString() : null,
            retryAtMs: cur.stopRequested ? null : retryAtMs,
            done: totalDone,
            rejected: totalRejected,
            consecutiveFailures: 0,
            retrying: false,
          }));
          if (paused) {
            await snapshotProgress(paused.status === 'waiting' && paused.autoPublish);
            logger.info('auto-translate paused', { jobId, locale, retryAtMs: paused.retryAtMs });
          }
          return;
        }
        if (err instanceof AiUnavailableError && (err.reason === 'not_connected' || err.reason === 'reauth_required')) {
          await patchJob(jobId, (c) => ({ ...c, done: totalDone, rejected: totalRejected }));
          await finishJob(jobId, 'failed', 'ai_not_configured');
          await refreshTranslationSnapshot(locale).catch(() => {});
          return;
        }
        consecutiveFailures++;
        logger.warn('auto-translate batch failed', {
          jobId, locale, offset, consecutiveFailures, error: (err as Error).message,
        });
        if (consecutiveFailures >= AUTO_JOB_MAX_FAILURES) {
          await patchJob(jobId, (c) => ({ ...c, done: totalDone, rejected: totalRejected, consecutiveFailures }));
          await finishJob(jobId, 'failed', 'ai_failed');
          await refreshTranslationSnapshot(locale).catch(() => {});
          return;
        }
        await patchJob(jobId, (c) => ({ ...c, consecutiveFailures, retrying: true }));
        await sleep(backoffDelayMs(consecutiveFailures));
      }
    }

    // Не показываем done между языками. Пока меняется язык, блокировка очереди
    // остаётся у того же задания, включая время записи снимка и уведомления.
    await refreshTranslationSnapshot(locale);
    const current = await patchJob(jobId, (c) => ({
      ...c, done: totalDone, rejected: totalRejected, consecutiveFailures: 0, retrying: false,
    }));
    if (!current) return;
    logger.info('auto-translate language finished', { jobId, locale, done: totalDone, rejected: totalRejected });
    for (const [index, nextLocale] of current.queue.entries()) {
      const owner = await readAutoJob();
      if (owner?.id !== jobId || owner.status !== 'running') return;
      if (owner.stopRequested) break;
      const missing = await listMissingKeys(nextLocale);
      if (!missing.length) {
        if (current.autoPublish) {
          await maybeAutoPublishLocale(nextLocale, { id: current.startedBy, name: current.startedByName });
        }
        continue;
      }
      const next = await patchJob(jobId, (c) => c.stopRequested ? c : createRunningJob({
        id: jobId,
        engine: current.engine,
        locale: nextLocale,
        total: missing.length,
        queue: current.queue.slice(index + 1),
        autoPublish: current.autoPublish,
        startedBy: current.startedBy,
        startedByName: current.startedByName,
      }));
      if (!next) return;
      if (next.stopRequested) break;
      if (current.autoPublish && !published) {
        await maybeAutoPublishLocale(locale, { id: current.startedBy, name: current.startedByName });
      }
      await notifyAdminJobFinished({ ...current, status: 'done' });
      // Stop this locale's heartbeat BEFORE recursing into the next locale,
      // otherwise up to 17 intervals stack up until the entire queue finishes.
      clearInterval(heartbeat);
      return runJobLoop(jobId, nextLocale, missing);
    }
    await finishJob(jobId, 'done', null, published);
  } finally {
    clearInterval(heartbeat);
  }
}
