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
  loadRows,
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
    if (!cur || cur.id !== id) return { next: raw ?? '', result: null };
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
    const base = getBaseCatalog();
    const total = Object.keys(base).length;
    if (total === 0) return false;
    const rowsMap = await loadRows([locale]);
    const rows = rowsMap.get(locale) ?? new Map();
    let translated = 0;
    for (const k of Object.keys(base)) {
      if (rows.get(k)?.value?.trim()) translated++;
    }
    const percent = Math.round((translated / total) * 100);
    if (percent < 80) return false;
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

async function finishJob(id: string, status: 'done' | 'stopped' | 'failed', errorCode: AutoJobErrorCode | null): Promise<AutoJobState | null> {
  const finished = await patchJob(id, (cur) => ({
    ...cur,
    status,
    errorCode,
    retrying: false,
    finishedAt: new Date().toISOString(),
  }));
  if (finished && status === 'done' && finished.autoPublish) {
    await maybeAutoPublishLocale(finished.locale, { id: finished.startedBy, name: finished.startedByName });
  }
  if (finished && (status === 'done' || status === 'failed')) {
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
  if (!aiCheck.ok) return { ok: false, code: 'ai_not_configured' };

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

  activeJobId = jobId;
  writeTranslationAudit({
    userId: input.startedBy,
    userName: input.startedByName,
    action: 'auto_job_start',
    entityId: `${input.locale}:*`,
    details: {
      locale: input.locale,
      total: missing.length,
      queue: input.queue ?? [],
      autoPublish: Boolean(input.autoPublish),
      automatic: true,
    },
  }).catch(() => {});

  setImmediate(() => {
    runJobLoop(jobId, input.locale, missing).catch((err) => {
      logger.error('auto-translate job crashed', { jobId, locale: input.locale, error: (err as Error).message });
      finishJob(jobId, 'failed', 'internal').catch(() => {});
    }).finally(() => {
      if (activeJobId === jobId) activeJobId = null;
    });
  });

  return { ok: true, job: created };
}

/** Запускает последовательный перевод нескольких языков (например, всех 6 индексируемых). */
export async function startBatchLanguageJob(input: {
  locales: TargetLocale[];
  autoPublish?: boolean;
  startedBy: number | null;
  startedByName: string | null;
}): Promise<{ ok: true; job: AutoJobState } | { ok: false; code: 'ai_not_configured' | 'job_running' | 'nothing_to_translate' }> {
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
    if (cur.status !== 'running') return { next: raw ?? '', result: cur };
    if (isJobStale(cur) || activeJobId !== cur.id) {
      const stopped: AutoJobState = {
        ...cur,
        status: 'stopped',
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

async function runJobLoop(jobId: string, locale: TargetLocale, keys: string[]): Promise<void> {
  const base = getBaseCatalog();
  const heartbeat = setInterval(() => {
    patchJob(jobId, (c) => c).catch(() => {});
  }, AUTO_JOB_HEARTBEAT_MS);

  let batchesDone = 0;
  let totalDone = 0;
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
      if (!state || state.id !== jobId) return;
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
        const res = await translateBatchWithAi(locale, items);
        const acceptedEntries = Object.entries(res.accepted).map(([key, value]) => ({
          key,
          value,
          sourceRu: items.find((it) => it.key === key)?.ru ?? base[key] ?? '',
        }));

        if (acceptedEntries.length === 0) {
          consecutiveFailures++;
          totalRejected += res.rejected.length;
          pushRejected(res.rejected);
          if (consecutiveFailures >= AUTO_JOB_MAX_FAILURES) {
            await patchJob(jobId, (c) => ({ ...c, done: totalDone, rejected: totalRejected, rejectedKeys: [...rejectedKeys], consecutiveFailures }));
            await finishJob(jobId, 'failed', 'ai_bad_replies');
            await refreshTranslationSnapshot(locale).catch(() => {});
            return;
          }
          await patchJob(jobId, (c) => ({ ...c, rejected: totalRejected, rejectedKeys: [...rejectedKeys], consecutiveFailures, retrying: true }));
          await sleep(backoffDelayMs(consecutiveFailures));
          continue;
        }

        await writeAutomaticRows(locale, acceptedEntries);
        totalDone += acceptedEntries.length;
        totalRejected += res.rejected.length;
        pushRejected(res.rejected);
        consecutiveFailures = 0;
        batchesDone++;
        offset += slice.length;

        await patchJob(jobId, (c) => ({
          ...c,
          done: totalDone,
          rejected: totalRejected,
          rejectedKeys: [...rejectedKeys],
          consecutiveFailures: 0,
          retrying: false,
        }));

        if (batchesDone % 10 === 0) {
          await refreshTranslationSnapshot(locale).catch(() => {});
        }
      } catch (err) {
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

    await patchJob(jobId, (c) => ({ ...c, done: totalDone, rejected: totalRejected, consecutiveFailures: 0, retrying: false }));
    const finished = await finishJob(jobId, 'done', null);
    await refreshTranslationSnapshot(locale).catch(() => {});
    logger.info('auto-translate job finished', { jobId, locale, done: totalDone, rejected: totalRejected });

    // Если в очереди есть следующие языки — запускаем следующий автоматически
    if (finished && finished.queue.length > 0 && !finished.stopRequested) {
      if (activeJobId === jobId) activeJobId = null;
      await startBatchLanguageJob({
        locales: finished.queue,
        autoPublish: finished.autoPublish,
        startedBy: finished.startedBy,
        startedByName: finished.startedByName,
      }).catch((err) => {
        logger.warn('auto-translate queue chain failed', { error: (err as Error).message });
      });
    }
  } finally {
    clearInterval(heartbeat);
  }
}
