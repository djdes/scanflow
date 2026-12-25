/**
 * Small signed markers used by the anti-clone guard. They are not credentials:
 * neither one gives access to any data.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';

const IMPERSONATION_TTL_MS = 12 * 60 * 60 * 1000;
const processKey = randomBytes(32).toString('hex');

function sign(data: string): string {
  return createHmac('sha256', `${process.env.JWT_SECRET || processKey}:anti-clone`)
    .update(data).digest('base64url');
}

function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * The hidden honeypot link is followed by a plain navigation, without the API
 * key, so it carries the signed account id.
 */
export function trapToken(userId: number): string {
  return `${userId}.${sign(`trap:${userId}`)}`;
}

export function readTrapToken(token: unknown): number | null {
  if (typeof token !== 'string') return null;
  const match = /^(\d{1,10})\.([A-Za-z0-9_-]{20,100})$/.exec(token);
  if (!match || !same(match[2], sign(`trap:${match[1]}`))) return null;
  return Number(match[1]);
}

/**
 * Given to an admin together with the target's API key («войти как»), so the
 * guard does not challenge the admin looking at a customer's cabinet.
 */
export function impersonationProof(adminId: number, targetId: number, now = Date.now()): string {
  const body = `${adminId}.${targetId}.${now + IMPERSONATION_TTL_MS}`;
  return `${body}.${sign(`impersonation:${body}`)}`;
}

export function isImpersonationProof(value: unknown, userId: number, now = Date.now()): boolean {
  if (typeof value !== 'string') return false;
  const match = /^(\d{1,10}\.(\d{1,10})\.(\d{13,16}))\.([A-Za-z0-9_-]{20,100})$/.exec(value);
  if (!match || !same(match[4], sign(`impersonation:${match[1]}`))) return false;
  return Number(match[2]) === userId && Number(match[3]) > now;
}
