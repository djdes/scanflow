import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import type { AddressInfo } from 'net';
import { resetDb, closeTestDb } from '../helpers/db';
import { getDb } from '../../src/database/db';
import { sendNotification } from '../../src/utils/mailer';
import { internalCallHeaders } from '../../src/utils/internalCall';
import { resetAntiCloneState } from '../../src/security/antiClone/guard';
import { impersonationProof, trapToken } from '../../src/security/antiClone/tokens';

vi.mock('../../src/watcher/fileWatcher', () => ({ FileWatcher: class {} }));
vi.mock('../../src/mapping/nomenclatureMapper', () => ({ NomenclatureMapper: class {} }));
vi.mock('../../src/utils/mailer', () => ({
  sendAuthEmail: vi.fn().mockResolvedValue(undefined),
  sendNotification: vi.fn().mockResolvedValue(undefined),
  sendErrorEmail: vi.fn().mockResolvedValue(undefined),
  smtpConfigured: () => true,
}));

import { createServer } from '../../src/api/server';
import { FileWatcher } from '../../src/watcher/fileWatcher';
import { NomenclatureMapper } from '../../src/mapping/nomenclatureMapper';

const BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36';
const HEADLESS = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/140.0 Safari/537.36';

let app: express.Express;
beforeAll(() => {
  app = createServer(
    new FileWatcher(undefined as never, undefined as never),
    new NomenclatureMapper(),
  );
});

describe.runIf((process.env.DB_NAME || '').includes('test'))('anti-clone guard on the API', () => {
  let buyerId: number;

  async function insertUser(username: string, key: string, role = 'user', email: string | null = null): Promise<number> {
    const created = await getDb().prepare(
      `INSERT INTO users (username, password_hash, api_key, role, email, notify_events)
       VALUES (?, 'x', ?, ?, ?, '[]')`,
    ).run(username, key, role, email);
    return Number(created.lastInsertRowid);
  }

  const api = (method: 'get' | 'post', url: string, ua = BROWSER, key = 'buyer-key') =>
    request(app)[method](url).set('X-API-Key', key).set('User-Agent', ua)
      .set('X-UI-Signals', 'w=0;h=20').set('Sec-Fetch-Mode', 'cors');

  const sentCode = (): string => {
    const [, subject, html] = vi.mocked(sendNotification).mock.calls.at(-1)!;
    // The subject is logged by the mailer, so it must not carry the code.
    expect(subject).not.toMatch(/\d{6}/);
    return html.match(/>(\d{6})</)![1];
  };

  beforeEach(async () => {
    vi.stubEnv('ANTI_CLONE_MODE', 'enforce');
    vi.mocked(sendNotification).mockClear().mockResolvedValue(undefined);
    resetAntiCloneState();
    await resetDb();
    buyerId = await insertUser('buyer', 'buyer-key', 'user', 'buyer@example.test');
  });
  afterAll(async () => { vi.unstubAllEnvs(); await closeTestDb(); });

  it('challenge → code by e-mail → wrong code → right code → access again', async () => {
    expect((await api('get', '/api/suppliers')).status).toBe(200);

    const challenged = await api('get', '/api/suppliers', HEADLESS);
    expect(challenged.status).toBe(403);
    expect(challenged.body).toMatchObject({ code: 'human_check_required', channel: 'email', hint: 'b***@example.test' });
    // The account is challenged, not one browser.
    expect((await api('get', '/api/mappings')).status).toBe(403);

    const state = await api('get', '/api/security/check');
    expect(state.body).toMatchObject({ required: true, channel: 'email' });
    expect(state.body.trapUrl).toContain('/api/security/full-export?t=');

    const sent = await api('post', '/api/security/check/send');
    expect(sent.body).toMatchObject({ required: true, retryAfter: 60 });
    expect(vi.mocked(sendNotification).mock.calls[0][0]).toBe('buyer@example.test');
    expect((await api('post', '/api/security/check/send')).status).toBe(429);

    const code = sentCode();
    const wrong = code === '000000' ? '111111' : '000000';
    const rejected = await api('post', '/api/security/check/verify').send({ code: wrong });
    expect(rejected.status).toBe(400);
    expect((await api('get', '/api/suppliers')).status).toBe(403);
    const accepted = await api('post', '/api/security/check/verify').send({ code });
    expect(accepted.body).toEqual({ required: false });
    expect((await api('get', '/api/suppliers')).status).toBe(200);

    // Automation after the confirmation is slowed, the normal browser is not.
    expect((await api('get', '/api/suppliers', HEADLESS)).status).toBe(200);
    const throttled = await api('get', '/api/suppliers', HEADLESS);
    expect(throttled.status).toBe(429);
    expect(Number(throttled.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect((await api('get', '/api/suppliers')).status).toBe(200);
  });

  it('never challenges 1C, upload integrations, internal calls, admins or «войти как»', async () => {
    const curl = (method: 'get' | 'post', url: string) =>
      request(app)[method](url).set('X-API-Key', 'buyer-key').set('User-Agent', 'curl/8.5.0');
    for (let i = 0; i < 5; i++) expect((await curl('get', '/api/invoices/pending')).status).toBe(200);
    // Exempt calls are not counted for any User-Agent.
    expect((await curl('get', '/api/invoices/pending').set('User-Agent', HEADLESS)).status).toBe(200);
    expect((await curl('post', '/api/upload').set('User-Agent', 'Playwright/1.56.0')).status).toBe(400);
    expect((await api('get', '/api/suppliers')).status).toBe(200);

    // Even while the account is challenged the integration endpoints keep working.
    expect((await api('get', '/api/suppliers', HEADLESS)).status).toBe(403);
    expect((await curl('get', '/api/invoices/pending')).status).toBe(200);
    expect((await curl('get', '/api/invoices/999999')).status).toBe(404);
    expect((await curl('post', '/api/invoices/999999/confirm')).status).toBe(404);
    expect((await curl('post', '/api/upload')).status).toBe(400);
    expect((await api('get', '/api/profile')).status).toBe(200);
    const loopback = await request(app).get('/api/suppliers').set('X-API-Key', 'buyer-key')
      .set('User-Agent', 'node').set(internalCallHeaders());
    expect(loopback.status).toBe(200);
    const asCustomer = await api('get', '/api/suppliers', HEADLESS)
      .set('X-Impersonation-Proof', impersonationProof(1, buyerId));
    expect(asCustomer.status).toBe(200);

    await insertUser('boss', 'boss-key', 'admin', 'boss@example.test');
    expect((await api('get', '/api/suppliers', HEADLESS, 'boss-key')).status).toBe(200);
  });

  /** A script with the account key: no browser headers. */
  const script = (url: string, ua = 'python-requests/2.32.0', key = 'buyer-key') =>
    request(app).get(url).set('X-API-Key', key).set('User-Agent', ua);

  it('a script with an account key is not challenged for its library User-Agent', async () => {
    for (const ua of ['curl/8.5.0', 'Wget/1.21.4', 'python-requests/2.32.0', 'axios/1.7.0', 'undici', 'node']) {
      expect((await script('/api/suppliers', ua)).status).toBe(200);
    }
    // Older Node versions name their fetch «undici»; it sends Sec-Fetch-Mode too.
    expect((await script('/api/suppliers', 'undici').set('Sec-Fetch-Mode', 'cors')).status).toBe(200);
    expect((await api('get', '/api/suppliers')).status).toBe(200);
    // A browser that reports navigator.webdriver is still asked to confirm.
    expect((await api('get', '/api/suppliers').set('X-UI-Signals', 'w=1;h=3')).status).toBe(403);
  });

  /** One address in every section an ordinary user has. */
  const SECTIONS = [
    '/api/invoices', '/api/queue', '/api/analytics/suppliers', '/api/mappings', '/api/nomenclature',
    '/api/new-items', '/api/learning/rules', '/api/suppliers', '/api/settings/analyzer',
    '/api/sber/status', '/api/integrations/log', '/api/operations/overview', '/api/inbound/status',
    '/api/billing', '/api/product-assistant/config',
  ];

  it('a script sweeping the product is still challenged', async () => {
    const statuses: number[] = [];
    for (const url of SECTIONS) statuses.push((await script(url)).status);
    expect(statuses.slice(0, 13)).not.toContain(403);
    expect(statuses.slice(13)).toEqual([403, 403]);
    expect((await script('/api/suppliers')).body.code).toBe('human_check_required');
  });

  it('a Node.js script crawling the product at an unhurried pace is challenged', async () => {
    // Real Node fetch, so the headers are the ones the runtime itself sends.
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const statuses: number[] = [];
      for (const [index, url] of SECTIONS.entries()) {
        vi.setSystemTime(start + index * 6000); // never 8 sections within 30 s
        for (let i = 0; i < 5; i++) {
          const res = await fetch(base + url, { headers: { 'X-API-Key': 'buyer-key' } });
          await res.arrayBuffer();
          statuses.push(res.status);
        }
      }
      // Challenged at the 14th section, once there were also 60 requests without the web app header.
      expect(statuses.slice(0, 65)).not.toContain(403);
      expect(statuses.slice(65)).toEqual(Array(10).fill(403));
    } finally {
      vi.useRealTimers();
      server.closeAllConnections();
      server.close();
    }
  });

  it('an automation or AI agent name is challenged without any browser headers', async () => {
    for (const ua of [HEADLESS, 'Claude-User/1.0', 'Mozilla/5.0 (compatible; GPTBot/1.2)', 'Playwright/1.56.0']) {
      resetAntiCloneState();
      const res = await script('/api/suppliers', ua);
      expect(res.status, ua).toBe(403);
      expect(res.body.code).toBe('human_check_required');
    }
  });

  it('a library name on a browser-like request is challenged', async () => {
    const res = await script('/api/suppliers', 'python-requests/2.32.0').set('Sec-Fetch-Site', 'same-origin');
    expect(res.status).toBe(403);
  });

  it('a headless browser is challenged even without the web app header', async () => {
    const res = await script('/api/suppliers', HEADLESS)
      .set('Sec-Fetch-Mode', 'cors').set('Sec-Fetch-Site', 'same-origin');
    expect(res.status).toBe(403);
  });

  it('a tab still running the previous web app is not challenged for a missing header', async () => {
    const sections = ['invoices', 'queue', 'analytics/suppliers', 'mappings', 'nomenclature',
      'new-items', 'learning/rules', 'suppliers', 'sber/status', 'billing'];
    for (let round = 0; round < 7; round++) {
      for (const section of sections) {
        const res = await request(app).get(`/api/${section}`).set('X-API-Key', 'buyer-key')
          .set('User-Agent', BROWSER).set('Sec-Fetch-Mode', 'cors').set('Sec-Fetch-Site', 'same-origin');
        expect(res.status).not.toBe(403);
      }
    }
  });

  it('the hidden export link marks the account', async () => {
    const trap = await request(app).get(`/api/security/full-export?t=${trapToken(buyerId)}`).set('User-Agent', BROWSER);
    expect(trap.status).toBe(404);
    expect((await api('get', '/api/suppliers')).status).toBe(403);
    // A forged or missing token marks nobody.
    resetAntiCloneState();
    await request(app).get(`/api/security/full-export?t=${buyerId}.forged-signature-000000000000`);
    expect((await api('get', '/api/suppliers')).status).toBe(200);
  });

  it('never locks out an account it cannot send a code to', async () => {
    await insertUser('nomail', 'nomail-key');
    expect((await api('get', '/api/suppliers', HEADLESS, 'nomail-key')).status).toBe(200);

    vi.mocked(sendNotification).mockRejectedValue(new Error('smtp down'));
    expect((await api('get', '/api/suppliers', HEADLESS)).status).toBe(403);
    expect((await api('post', '/api/security/check/send')).body).toEqual({ required: false });
    expect((await api('get', '/api/suppliers')).status).toBe(200);
  });

  it('stays silent when switched off or only observing', async () => {
    for (const mode of ['off', 'observe']) {
      vi.stubEnv('ANTI_CLONE_MODE', mode);
      expect((await api('get', '/api/suppliers', HEADLESS)).status).toBe(200);
    }
  });
});
