import { isTargetLocale, type TargetLocale } from '../i18n/locales';

export const NIGHTLY_SETTING = 'i18n.auto_nightly';
export const NIGHTLY_RETRY_MS = 20 * 60 * 60 * 1000;
export const NIGHTLY_FORGET_MS = 7 * 24 * 60 * 60 * 1000;
export const NIGHTLY_STOPPED_MS = 12 * 60 * 60 * 1000;

export interface NightlyState {
  enabled: boolean;
  tried: Partial<Record<TargetLocale, string>>;
}

export function isNightInMoscow(date: Date = new Date()): boolean {
  const mskHour = (date.getUTCHours() + 3) % 24;
  return mskHour >= 23 || mskHour < 7;
}

export function parseNightlyState(raw: string | null | undefined): NightlyState {
  if (!raw) return { enabled: false, tried: {} };
  try {
    const p = JSON.parse(raw) as Partial<NightlyState>;
    const tried: Partial<Record<TargetLocale, string>> = {};
    if (p.tried && typeof p.tried === 'object') {
      for (const [k, v] of Object.entries(p.tried)) {
        if (isTargetLocale(k) && typeof v === 'string') tried[k] = v;
      }
    }
    return { enabled: Boolean(p.enabled), tried };
  } catch {
    return { enabled: false, tried: {} };
  }
}

export function pruneTried(tried: Partial<Record<TargetLocale, string>>, nowMs: number = Date.now()): Partial<Record<TargetLocale, string>> {
  const out: Partial<Record<TargetLocale, string>> = {};
  for (const [k, v] of Object.entries(tried)) {
    if (!isTargetLocale(k) || !v) continue;
    const ts = Date.parse(v);
    if (!Number.isNaN(ts) && nowMs - ts < NIGHTLY_FORGET_MS) out[k] = v;
  }
  return out;
}

export function isLocaleDue(
  state: NightlyState,
  locale: TargetLocale,
  nowMs: number = Date.now(),
): boolean {
  const last = state.tried[locale];
  if (!last) return true;
  const ts = Date.parse(last);
  if (Number.isNaN(ts)) return true;
  return nowMs - ts >= NIGHTLY_RETRY_MS;
}

export function markTried(state: NightlyState, locale: TargetLocale, now: Date = new Date()): NightlyState {
  const pruned = pruneTried(state.tried, now.getTime());
  return { ...state, tried: { ...pruned, [locale]: now.toISOString() } };
}
