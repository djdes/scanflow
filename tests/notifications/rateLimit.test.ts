import { describe, it, expect, beforeEach, vi } from 'vitest';

// In-memory stand-in for the notification_sends table. Answers the two COUNT
// queries the limiter issues by looking at the SQL text: the "real sends" count
// excludes the muted marker (`event_type != ?`), the "already announced?" count
// selects it (`event_type = ?`).
interface Row { event_type: string; invoice_id: number | null; owner_user_id: number | null }
let rows: Row[] = [];
let dbThrows = false;

const MUTED = '__muted__';

vi.mock('../../src/database/db', () => ({
  getDb: () => ({
    prepare: (sql: string) => ({
      get: async (ownerUserId: number | null, marker: string) => {
        if (dbThrows) throw new Error('pool is closed');
        const scoped = rows.filter(r => r.owner_user_id === ownerUserId);
        const cnt = sql.includes('event_type != ?')
          ? scoped.filter(r => r.event_type !== marker).length
          : scoped.filter(r => r.event_type === marker).length;
        return { cnt };
      },
      run: async (...args: unknown[]) => {
        if (dbThrows) throw new Error('pool is closed');
        if (sql.includes('VALUES (?, NULL, ?)')) {
          const [eventType, ownerUserId] = args as [string, number | null];
          rows.push({ event_type: eventType, invoice_id: null, owner_user_id: ownerUserId ?? null });
        } else {
          const [eventType, invoiceId, ownerUserId] = args as [string, number | null, number | null];
          rows.push({ event_type: eventType, invoice_id: invoiceId ?? null, owner_user_id: ownerUserId ?? null });
        }
        return { changes: 1 };
      },
    }),
  }),
}));

import { checkAndRecordSend, NOTIFY_HOURLY_CAP } from '../../src/notifications/rateLimit';

beforeEach(() => {
  rows = [];
  dbThrows = false;
});

describe('notification rate limit', () => {
  it('allows sends below the cap and records each one', async () => {
    for (let i = 0; i < NOTIFY_HOURLY_CAP; i++) {
      const d = await checkAndRecordSend('photo_uploaded', i, 1);
      expect(d.allow).toBe(true);
    }
    expect(rows).toHaveLength(NOTIFY_HOURLY_CAP);
  });

  it('blocks once the cap is reached', async () => {
    for (let i = 0; i < NOTIFY_HOURLY_CAP; i++) {
      await checkAndRecordSend('photo_uploaded', i, 1);
    }
    const d = await checkAndRecordSend('photo_uploaded', 999, 1);
    expect(d.allow).toBe(false);
    if (!d.allow) expect(d.sentInWindow).toBe(NOTIFY_HOURLY_CAP);
  });

  it('isolates hourly cap per tenant — one company storm does not mute others', async () => {
    for (let i = 0; i < NOTIFY_HOURLY_CAP; i++) {
      await checkAndRecordSend('recognition_error', i, 1);
    }
    const tenant1 = await checkAndRecordSend('recognition_error', 999, 1);
    expect(tenant1.allow).toBe(false);

    const tenant2 = await checkAndRecordSend('invoice_recognized', 500, 2);
    expect(tenant2.allow).toBe(true);
  });

  it('announces the mute exactly once, then stays silent', async () => {
    for (let i = 0; i < NOTIFY_HOURLY_CAP; i++) {
      await checkAndRecordSend('photo_uploaded', i, 1);
    }

    const first = await checkAndRecordSend('photo_uploaded', 100, 1);
    expect(first.allow).toBe(false);
    if (!first.allow) expect(first.announce).toBe(true);

    // Every later drop in the same window must stay quiet — otherwise the
    // "muted" warning becomes the next flood.
    for (const id of [101, 102, 103]) {
      const next = await checkAndRecordSend('photo_uploaded', id, 1);
      expect(next.allow).toBe(false);
      if (!next.allow) expect(next.announce).toBe(false);
    }

    expect(rows.filter(r => r.event_type === MUTED)).toHaveLength(1);
  });

  it('does not count the muted marker itself toward the cap', async () => {
    for (let i = 0; i < NOTIFY_HOURLY_CAP; i++) {
      await checkAndRecordSend('photo_uploaded', i, 1);
    }
    await checkAndRecordSend('photo_uploaded', 100, 1); // inserts the marker

    const d = await checkAndRecordSend('photo_uploaded', 101, 1);
    expect(d.allow).toBe(false);
    // Still exactly the cap — the marker row must not inflate the count.
    if (!d.allow) expect(d.sentInWindow).toBe(NOTIFY_HOURLY_CAP);
  });

  it('fails OPEN when the DB errors — a broken limiter must not eat real alerts', async () => {
    dbThrows = true;
    const d = await checkAndRecordSend('recognition_error', 1, 1);
    expect(d.allow).toBe(true);
  });
});
