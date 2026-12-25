/**
 * Marks the server's own loopback requests (bulk send, auto send to Sber,
 * approvals) with a per-process secret, so they are recognised without trusting
 * the client address — behind a reverse proxy every request comes from 127.0.0.1.
 */
import { randomBytes, timingSafeEqual } from 'crypto';

const INTERNAL_HEADER = 'x-internal-call';
const secret = Buffer.from(randomBytes(32).toString('hex'));

export function internalCallHeaders(): Record<string, string> {
  return { [INTERNAL_HEADER]: secret.toString() };
}

export function isInternalCall(headers: Record<string, unknown>): boolean {
  const value = headers[INTERNAL_HEADER];
  if (typeof value !== 'string') return false;
  const given = Buffer.from(value);
  return given.length === secret.length && timingSafeEqual(given, secret);
}
