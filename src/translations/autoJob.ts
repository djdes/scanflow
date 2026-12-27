import type { AiEngine } from '../ai/types';
import { isTargetLocale, type TargetLocale } from '../i18n/locales';

export const AUTO_JOB_SETTING = 'i18n.auto_translate_job';
export const AUTO_JOB_STALE_MS = 90_000;
export const AUTO_JOB_HEARTBEAT_MS = 20_000;
export const AUTO_JOB_MAX_FAILURES = 5;
export const AUTO_JOB_BACKOFF_MS = [15_000, 30_000, 60_000, 120_000] as const;

export type AutoJobStatus = 'waiting' | 'running' | 'done' | 'stopped' | 'failed';
export type AutoJobErrorCode = 'ai_not_configured' | 'ai_failed' | 'ai_bad_replies' | 'internal';

export interface AutoJobState {
  id: string;
  locale: TargetLocale;
  status: AutoJobStatus;
  /** Не менять движок без согласия при возобновлении. У старых заданий не задан. */
  engine: AiEngine | null;
  retryAtMs: number | null;
  total: number;
  done: number;
  rejected: number;
  rejectedKeys: string[];
  queue: TargetLocale[];
  autoPublish: boolean;
  consecutiveFailures: number;
  stopRequested: boolean;
  retrying: boolean;
  errorCode: AutoJobErrorCode | null;
  startedBy: number | null;
  startedByName: string | null;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export function parseAutoJobState(raw: string | null | undefined): AutoJobState | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<AutoJobState>;
    if (!p || typeof p.id !== 'string' || !isTargetLocale(p.locale)) return null;
    if (!['waiting', 'running', 'done', 'stopped', 'failed'].includes(String(p.status))) return null;
    const retryAtMs = typeof p.retryAtMs === 'number' && Number.isFinite(p.retryAtMs) && p.retryAtMs > 0
      && p.retryAtMs <= 8.64e15 ? p.retryAtMs : null;
    const engine = p.engine === 'gpt' || p.engine === 'claude' ? p.engine : null;
    if (p.status === 'waiting' && (!retryAtMs || !engine)) return null;
    return {
      id: p.id,
      locale: p.locale,
      status: p.status as AutoJobStatus,
      engine,
      retryAtMs: p.status === 'waiting' ? retryAtMs : null,
      total: Number(p.total ?? 0),
      done: Number(p.done ?? 0),
      rejected: Number(p.rejected ?? 0),
      rejectedKeys: Array.isArray(p.rejectedKeys) ? p.rejectedKeys.filter((k): k is string => typeof k === 'string').slice(0, 50) : [],
      queue: Array.isArray(p.queue) ? p.queue.filter((l): l is TargetLocale => isTargetLocale(l)) : [],
      autoPublish: Boolean(p.autoPublish),
      consecutiveFailures: Number(p.consecutiveFailures ?? 0),
      stopRequested: Boolean(p.stopRequested),
      retrying: Boolean(p.retrying),
      errorCode: (p.errorCode ?? null) as AutoJobErrorCode | null,
      startedBy: typeof p.startedBy === 'number' ? p.startedBy : null,
      startedByName: typeof p.startedByName === 'string' ? p.startedByName : null,
      startedAt: String(p.startedAt ?? new Date().toISOString()),
      updatedAt: String(p.updatedAt ?? new Date().toISOString()),
      finishedAt: p.finishedAt ? String(p.finishedAt) : null,
    };
  } catch {
    return null;
  }
}

export function isJobStale(job: AutoJobState, nowMs: number = Date.now()): boolean {
  if (job.status !== 'running') return false;
  const updated = Date.parse(job.updatedAt);
  if (Number.isNaN(updated)) return true;
  return nowMs - updated > AUTO_JOB_STALE_MS;
}

export function isJobLive(job: AutoJobState | null, nowMs: number = Date.now()): boolean {
  return job?.status === 'waiting' || Boolean(job && job.status === 'running' && !isJobStale(job, nowMs));
}

export function backoffDelayMs(consecutiveFailures: number): number {
  const idx = Math.max(0, Math.min(AUTO_JOB_BACKOFF_MS.length - 1, consecutiveFailures - 1));
  return AUTO_JOB_BACKOFF_MS[idx];
}

export function createRunningJob(input: {
  id: string;
  locale: TargetLocale;
  total: number;
  startedBy: number | null;
  startedByName: string | null;
  queue?: TargetLocale[];
  autoPublish?: boolean;
  now?: Date;
  engine?: AiEngine | null;
  retryAtMs?: number | null;
}): AutoJobState {
  const ts = (input.now ?? new Date()).toISOString();
  return {
    id: input.id,
    locale: input.locale,
    status: input.retryAtMs ? 'waiting' : 'running',
    engine: input.engine ?? null,
    retryAtMs: input.retryAtMs ?? null,
    total: input.total,
    done: 0,
    rejected: 0,
    rejectedKeys: [],
    queue: input.queue ? [...input.queue] : [],
    autoPublish: Boolean(input.autoPublish),
    consecutiveFailures: 0,
    stopRequested: false,
    retrying: false,
    errorCode: null,
    startedBy: input.startedBy,
    startedByName: input.startedByName,
    startedAt: ts,
    updatedAt: ts,
    finishedAt: null,
  };
}
