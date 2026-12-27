import { TARGET_LOCALES, type TargetLocale } from '../i18n/locales';
import { logger } from '../utils/logger';
import { isJobLive } from './autoJob';
import { readAutoJob, resumePendingTranslation, startLanguageJob } from './autoJobRunner';
import { isAiConfiguredForTranslations } from './autoTranslate';
import {
  isLocaleDue,
  isNightInMoscow,
  markTried,
  NIGHTLY_SETTING,
  NIGHTLY_STOPPED_MS,
  parseNightlyState,
} from './nightly';
import { listMissingKeys, readPlatformSetting, updatePlatformSetting } from './store';

export async function isNightlyTranslationOn(): Promise<boolean> {
  return parseNightlyState(await readPlatformSetting(NIGHTLY_SETTING)).enabled;
}

export async function setNightlyTranslation(enabled: boolean): Promise<boolean> {
  return updatePlatformSetting(NIGHTLY_SETTING, (raw) => {
    const cur = parseNightlyState(raw);
    const next = { ...cur, enabled: Boolean(enabled) };
    return { next: JSON.stringify(next), result: next.enabled };
  });
}

/**
 * Вызывается cron раз в 5 минут. В ночном окне (23:00–07:00 МСК) запускает
 * автоперевод для первого языка с недостающими/устаревшими строками, если нет активной задачи.
 */
export async function tickNightlyTranslation(now: Date = new Date()): Promise<TargetLocale | null> {
  // Пауза уже одобренной очереди не зависит от включения ночного перевода новых строк.
  if (await resumePendingTranslation(now)) return null;
  if (!isNightInMoscow(now)) return null;
  const state = parseNightlyState(await readPlatformSetting(NIGHTLY_SETTING));
  if (!state.enabled) return null;

  const job = await readAutoJob();
  if (isJobLive(job, now.getTime())) return null;
  if (job?.status === 'stopped' && job.finishedAt) {
    const stoppedAt = Date.parse(job.finishedAt);
    if (!Number.isNaN(stoppedAt) && now.getTime() - stoppedAt < NIGHTLY_STOPPED_MS) return null;
  }

  const ai = await isAiConfiguredForTranslations();
  if (!ai.ok) return null;

  for (const locale of TARGET_LOCALES) {
    if (!isLocaleDue(state, locale, now.getTime())) continue;
    const missing = await listMissingKeys(locale);
    if (missing.length === 0) continue;

    await updatePlatformSetting(NIGHTLY_SETTING, (raw) => {
      const cur = parseNightlyState(raw);
      return { next: JSON.stringify(markTried(cur, locale, now)), result: true };
    });

    const started = await startLanguageJob({ locale, startedBy: null, startedByName: 'nightly' });
    if (started.ok) {
      logger.info('nightly auto-translate started', { locale, missing: missing.length });
      return locale;
    }
    return null;
  }
  return null;
}
