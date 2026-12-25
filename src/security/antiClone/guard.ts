/**
 * Anti-clone guard: watches the API traffic of ordinary accounts for signs of
 * automated crawling of the product and, only then, asks to confirm the session
 * with a code sent to the account e-mail. Runs inside apiKeyAuth.
 *
 * Never guarded: admins and the superadmin, listed accounts, «войти как», the
 * server's own loopback calls and the endpoints 1C and upload integrations use.
 * Any internal error lets the request through.
 *
 * ANTI_CLONE_MODE = off | observe | enforce (default: enforce in production).
 */
import { createHash, randomInt, timingSafeEqual } from 'crypto';
import type { Request, Response } from 'express';
import { logger } from '../../utils/logger';
import { isInternalCall } from '../../utils/internalCall';
import { alertPlatformOwner, pickChannel, sendCode } from './delivery';
import { CHALLENGE_SCORE, isAutomationUa, parseUiSignals, scoreSignals, sectionOf } from './scoring';
import { AccountStore, type AccountState, type Challenge } from './state';
import { isImpersonationProof } from './tokens';

export type AntiCloneMode = 'off' | 'observe' | 'enforce';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const CHALLENGE_TTL_MS = 12 * HOUR_MS;
const CLEARED_MS = 12 * HOUR_MS;
const SUPPRESS_MS = HOUR_MS;
const THROTTLE_MS = 1500;
const CODE_TTL_MS = 10 * 60 * 1000;
const CODE_ATTEMPTS = 5;
const SEND_INTERVAL_MS = 60 * 1000;
const SENDS_PER_HOUR = 5;

interface GuardedUser {
  id: number;
  role: string;
  is_superadmin?: boolean;
  email?: string | null;
}

const accounts = new AccountStore();
const evaluated = new WeakSet<Request>();
setInterval(() => accounts.sweep(Date.now()), 10 * 60 * 1000).unref();

export function antiCloneMode(): AntiCloneMode {
  const raw = (process.env.ANTI_CLONE_MODE || '').trim().toLowerCase();
  if (raw === 'off' || raw === 'observe' || raw === 'enforce') return raw;
  return process.env.NODE_ENV === 'production' ? 'enforce' : 'off';
}

/** Ordinary accounts only; ANTI_CLONE_ALLOW_USER_IDS exempts the owner's own automation. */
export function isGuardedAccount(user: { id: number; role: string; is_superadmin?: boolean | number | null }): boolean {
  if (user.role === 'admin' || user.is_superadmin) return false;
  return !(process.env.ANTI_CLONE_ALLOW_USER_IDS || '')
    .split(',').map(id => Number(id.trim())).includes(user.id);
}

function requestPath(req: Request): string {
  return `${req.baseUrl || ''}${req.path || ''}`.toLowerCase().replace(/\/+$/, '');
}

function userAgent(req: Request): string {
  return String(req.headers['user-agent'] ?? '');
}

/** For scoring: browsers send Sec-Fetch-Site or the web app's header; Sec-Fetch-Mode alone is not enough. */
function isBrowserRequest(req: Request): boolean {
  return Boolean(req.headers['sec-fetch-site'] || req.headers['x-ui-signals']);
}

function looksLikeBrowser(req: Request): boolean {
  return Boolean(req.headers['sec-fetch-mode']) || isBrowserRequest(req);
}

/** Calls of 1C, camera uploaders and the session basics: never counted, never challenged. */
function isExemptRoute(req: Request): boolean {
  const method = req.method.toUpperCase();
  const path = requestPath(req);
  if (path === '/api/security' || path.startsWith('/api/security/')) return true;
  // 1C processing (1c/*.bsl): the list of invoices to load and «document created».
  if (method === 'GET' && path === '/api/invoices/pending') return true;
  if (method === 'POST' && /^\/api\/invoices\/\d+\/(confirm|reset)$/.test(path)) return true;
  // The same processing reads one invoice with a plain HTTP client, not a browser.
  if (method === 'GET' && /^\/api\/invoices\/\d+$/.test(path) && !looksLikeBrowser(req)) return true;
  // Camera and other upload integrations (the web app uploads through it too).
  if (method === 'POST' && (path === '/api/upload' || path.startsWith('/api/upload/'))) return true;
  // «Who am I» and «Выйти».
  if (method === 'GET' && path === '/api/profile') return true;
  return method === 'POST' && path === '/api/push/unsubscribe';
}

/** True once per `interval` per account and kind (logs and alerts). */
function oncePer(state: AccountState, kind: string, interval: number, now: number): boolean {
  if (now - (state.alertedAt.get(kind) ?? -Infinity) < interval) return false;
  state.alertedAt.set(kind, now);
  return true;
}

/** Account number and signals only: the alert goes through Telegram, IP and browser stay in the server log. */
function alert(kind: string, userId: number, what: string, reasons: string[] = []): void {
  const parts = [
    `ScanFlow, защита от копирования: аккаунт №${userId} — ${what}.`,
    reasons.length ? `Признаки: ${reasons.join(', ')}.` : '',
    `Подробности — в журнале сервера. Если это ваша автоматизация, добавьте ${userId} в ANTI_CLONE_ALLOW_USER_IDS.`,
  ];
  void alertPlatformOwner(`${kind}:${userId}`, parts.filter(Boolean).join(' '));
}

/** Delivery is impossible: never lock a real user out. */
function failOpen(state: AccountState, user: GuardedUser, why: string, now: number): void {
  state.challenge = null;
  state.code = null;
  state.suppressedUntil = now + SUPPRESS_MS;
  logger.warn('anti-clone: confirmation impossible, not blocking', { userId: user.id, why });
  if (oncePer(state, 'open', DAY_MS, now)) {
    alert('acl_open', user.id, `проверку запросить не удалось (${why}), доступ не ограничен`);
  }
}

function respondChallenge(res: Response, challenge: Challenge): true {
  res.status(403).json({
    code: 'human_check_required',
    message: 'Подтвердите, что это вы',
    error: 'Подтвердите, что это вы',
    channel: challenge.channel,
    hint: challenge.hint,
  });
  return true;
}

async function evaluate(req: Request, res: Response, user: GuardedUser, mode: AntiCloneMode): Promise<boolean> {
  const now = Date.now();
  const state = accounts.get(user.id, now);
  const signals = parseUiSignals(req.headers['x-ui-signals']);
  const browserLike = isBrowserRequest(req);
  const automation = isAutomationUa(userAgent(req), browserLike);
  state.window.record(now, {
    section: sectionOf(requestPath(req)), automationUa: automation, browserLike, signals,
  });

  if (state.challenge && state.challenge.until <= now) {
    state.challenge = null;
    state.code = null;
    state.window.reset();
  }
  if (state.challenge) return mode === 'enforce' && respondChallenge(res, state.challenge);

  const cleared = state.clearedUntil > now;
  const { score, reasons } = scoreSignals(state.window.snapshot(now), cleared);
  if (score < CHALLENGE_SCORE) return false;

  const details = { userId: user.id, ip: req.ip, ua: userAgent(req).slice(0, 200), reasons, score };
  if (mode === 'observe') {
    if (oncePer(state, 'observe', HOUR_MS, now)) {
      logger.warn(`anti-clone: would ${cleared ? 'throttle' : 'ask to confirm'} (observe mode)`, details);
    }
    return false;
  }

  if (cleared) {
    if (oncePer(state, 'flagged', DAY_MS, now)) {
      logger.warn('anti-clone: automation after confirmation, throttling', details);
      alert('acl_flag', user.id, 'после подтверждения снова признаки автоматизации, запросы замедлены', reasons);
    }
    // Only the automated traffic is slowed: a person in a normal browser on the same account is not.
    if (!reasons.includes('trap') && !automation && !signals?.webdriver) return false;
    if (now < state.throttleNextAt) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((state.throttleNextAt - now) / 1000))));
      res.status(429).json({ error: 'Слишком много запросов подряд. Подождите немного и повторите' });
      return true;
    }
    state.throttleNextAt = now + THROTTLE_MS;
    return false;
  }

  if (state.suppressedUntil > now) return false;
  const channel = await pickChannel(user);
  if (!channel) {
    failOpen(state, user, 'нет ни почты, ни Telegram', now);
    return false;
  }
  state.challenge = { ...channel, until: now + CHALLENGE_TTL_MS };
  state.code = null;
  logger.warn('anti-clone: confirmation required', details);
  if (oncePer(state, 'challenge', DAY_MS, now)) alert('acl_check', user.id, 'запрошено подтверждение по коду', reasons);
  return respondChallenge(res, state.challenge);
}

/** Called by apiKeyAuth after the user is known. True — the response is already sent. */
export async function antiCloneGuard(req: Request, res: Response): Promise<boolean> {
  try {
    const mode = antiCloneMode();
    const user = req.user;
    if (mode === 'off' || !user || evaluated.has(req)) return false;
    evaluated.add(req);
    if (!isGuardedAccount(user) || isInternalCall(req.headers) || isExemptRoute(req)
      || isImpersonationProof(req.headers['x-impersonation-proof'], user.id)) return false;
    return await evaluate(req, res, user, mode);
  } catch (err) {
    logger.error('anti-clone: guard failed, request allowed', { error: (err as Error).message });
    return false;
  }
}

/** The hidden link was followed: the next API call of this account asks to confirm. */
export function recordTrap(userId: number, req: Request): void {
  if (antiCloneMode() === 'off') return;
  const now = Date.now();
  accounts.get(userId, now).window.trap(now);
  logger.warn('anti-clone: hidden export link followed', { userId, ip: req.ip, ua: userAgent(req).slice(0, 200) });
}

export function challengeStatus(userId: number): { required: boolean; channel?: string; hint?: string } {
  const challenge = accounts.peek(userId)?.challenge;
  if (!challenge || challenge.until <= Date.now() || antiCloneMode() !== 'enforce') return { required: false };
  return { required: true, channel: challenge.channel, hint: challenge.hint };
}

export interface CheckReply {
  status: number;
  body: Record<string, unknown>;
}

const NOT_REQUIRED: CheckReply = { status: 200, body: { required: false } };

function codeHash(code: string): Buffer {
  return createHash('sha256').update(code).digest();
}

/** Send a fresh 6-digit code: at most one a minute and five an hour. */
export async function sendChallengeCode(user: GuardedUser): Promise<CheckReply> {
  const now = Date.now();
  const state = accounts.peek(user.id);
  const challenge = state?.challenge;
  if (!state || !challenge || challenge.until <= now) return NOT_REQUIRED;

  state.codeSentAt = state.codeSentAt.filter(at => now - at < HOUR_MS);
  const last = state.codeSentAt[state.codeSentAt.length - 1];
  const waitMs = last !== undefined && now - last < SEND_INTERVAL_MS ? SEND_INTERVAL_MS - (now - last)
    : state.codeSentAt.length >= SENDS_PER_HOUR ? HOUR_MS - (now - state.codeSentAt[0]) : 0;
  if (waitMs > 0) {
    const retryAfter = Math.ceil(waitMs / 1000);
    const error = retryAfter > 60 ? 'Слишком много кодов за час. Попробуйте позже'
      : `Код уже отправлен. Повторить можно через ${retryAfter} с`;
    return { status: 429, body: { required: true, error, retryAfter } };
  }

  state.codeSentAt.push(now);
  const channel = await pickChannel(user);
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  if (!channel || !(await sendCode(user.id, channel.channel, code))) {
    failOpen(state, user, 'код не отправился', now);
    return NOT_REQUIRED;
  }
  state.challenge = { ...channel, until: challenge.until };
  state.code = { hash: codeHash(code), expiresAt: now + CODE_TTL_MS, attempts: 0 };
  return { status: 200, body: { required: true, ...channel, retryAfter: SEND_INTERVAL_MS / 1000 } };
}

export function verifyChallengeCode(userId: number, code: unknown): CheckReply {
  const now = Date.now();
  const state = accounts.peek(userId);
  if (!state?.challenge || state.challenge.until <= now) return NOT_REQUIRED;
  const pending = state.code;
  if (!pending || pending.expiresAt <= now) {
    return { status: 400, body: { error: 'Код устарел. Отправьте новый' } };
  }
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) {
    return { status: 400, body: { error: 'Введите 6 цифр кода' } };
  }
  pending.attempts++;
  if (!timingSafeEqual(codeHash(code), pending.hash)) {
    if (pending.attempts < CODE_ATTEMPTS) return { status: 400, body: { error: 'Неверный код' } };
    state.code = null;
    return { status: 400, body: { error: 'Неверный код. Отправьте новый' } };
  }
  state.challenge = null;
  state.code = null;
  state.clearedUntil = now + CLEARED_MS;
  state.throttleNextAt = 0;
  state.window.reset();
  logger.info('anti-clone: confirmed by code', { userId });
  return NOT_REQUIRED;
}

export function resetAntiCloneState(): void {
  accounts.clear();
}
