import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

// Targeted regression suite for security, payment, tenant-isolation,
// AsyncLocalStorage transaction, encryption, and rendering fixes.

describe('db.ts AsyncLocalStorage transaction binding (no pool deadlock / real atomicity)', () => {
  it('binds nested getDb() and nested transaction() calls to the single checked-out connection and releases cleanly', async () => {
    const { getDb, setPool } = await import('../../src/database/db');
    const calls: string[] = [];
    let activeConnCount = 0;

    const fakeConn = {
      async beginTransaction() { calls.push('conn:begin'); },
      async commit() { calls.push('conn:commit'); },
      async rollback() { calls.push('conn:rollback'); },
      release() { activeConnCount--; calls.push('conn:release'); },
      async execute(sql: string) {
        calls.push(`conn:exec:${sql}`);
        return [[{ ok: 1 }], []];
      },
      async query(sql: string) {
        calls.push(`conn:query:${sql}`);
        return [[], []];
      },
    };

    const fakePool = {
      async getConnection() {
        if (activeConnCount >= 1) {
          throw new Error('POOL_EXHAUSTED_DEADLOCK');
        }
        activeConnCount++;
        calls.push('pool:getConnection');
        return fakeConn;
      },
      async execute(sql: string) {
        calls.push(`pool:exec:${sql}`);
        return [[{ ok: 2 }], []];
      },
      async query(sql: string) {
        calls.push(`pool:query:${sql}`);
        return [[], []];
      },
    };

    setPool(fakePool as never);

    await getDb().transaction(async () => {
      await getDb().prepare('UPDATE a SET x = 1').run();
      await getDb().transaction(async () => {
        await getDb().prepare('SELECT * FROM a').get();
      });
    });

    // Outside transaction, getDb() must return to the pool, never touch released conn.
    await getDb().prepare('SELECT 1').get();

    expect(calls).toEqual([
      'pool:getConnection',
      'conn:begin',
      'conn:exec:UPDATE a SET x = 1',
      'conn:exec:SELECT * FROM a',
      'conn:commit',
      'conn:release',
      'pool:exec:SELECT 1',
    ]);

    // Verify rollback on throw inside nested getDb()
    calls.length = 0;
    await expect(
      getDb().transaction(async () => {
        await getDb().prepare('INSERT INTO a VALUES (1)').run();
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(calls).toEqual([
      'pool:getConnection',
      'conn:begin',
      'conn:exec:INSERT INTO a VALUES (1)',
      'conn:rollback',
      'conn:release',
    ]);
  });
});

describe('sberTokenRepo encryption at rest with legacy plaintext compatibility', () => {
  const prevSecret = process.env.JWT_SECRET;

  beforeEach(() => {
    process.env.JWT_SECRET = 'test-only-'.repeat(4);
  });

  afterEach(() => {
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
    vi.restoreAllMocks();
  });

  it('encrypts access_token & refresh_token on write and decrypts on read (while reading legacy plaintext)', async () => {
    const { setPool } = await import('../../src/database/db');
    const { sberTokenRepo } = await import('../../src/database/repositories/sberTokenRepo');

    const stored = new Map<number, { access_token: string; refresh_token: string; expires_at: string }>();
    const fakePool = {
      async execute(sql: string, params: Record<string, unknown>) {
        if (sql.includes('INSERT INTO sber_connections')) {
          stored.set(Number(params.owner_user_id), {
            access_token: String(params.access_token),
            refresh_token: String(params.refresh_token),
            expires_at: String(params.expires_at),
          });
          return [{ affectedRows: 1, insertId: 1 }, []];
        }
        if (sql.includes('UPDATE sber_connections')) {
          const owner = Number(params.p3);
          stored.set(owner, {
            access_token: String(params.p0),
            refresh_token: String(params.p1),
            expires_at: String(params.p2),
          });
          return [{ affectedRows: 1, insertId: 0 }, []];
        }
        if (sql.includes('SELECT * FROM sber_connections')) {
          const owner = Number(params.p0);
          const row = stored.get(owner);
          return [row ? [{ id: 1, owner_user_id: owner, ...row }] : [], []];
        }
        return [[], []];
      },
    };
    setPool(fakePool as never);

    await sberTokenRepo.upsert({
      access_token: 'plain-access-secret',
      refresh_token: 'plain-refresh-secret',
      expires_at: '2030-01-01 00:00:00',
    }, 42);

    const raw = stored.get(42)!;
    expect(raw.access_token.startsWith('v1:')).toBe(true);
    expect(raw.refresh_token.startsWith('v1:')).toBe(true);
    expect(raw.access_token).not.toContain('plain-access-secret');
    expect(raw.refresh_token).not.toContain('plain-refresh-secret');

    const readBack = await sberTokenRepo.get(42);
    expect(readBack?.access_token).toBe('plain-access-secret');
    expect(readBack?.refresh_token).toBe('plain-refresh-secret');

    // Legacy plaintext row written prior to encryption rollout still reads cleanly
    stored.set(99, {
      access_token: 'legacy-plain-access',
      refresh_token: 'legacy-plain-refresh',
      expires_at: '2030-01-01 00:00:00',
    });
    const legacy = await sberTokenRepo.get(99);
    expect(legacy?.access_token).toBe('legacy-plain-access');
    expect(legacy?.refresh_token).toBe('legacy-plain-refresh');
  });
});

describe('invoiceRepo tenant isolation (findSiblingPagesNearUpload & resolveMergeTarget)', () => {
  it('filters sibling pages by owner_user_id <=> ?', async () => {
    const { setPool } = await import('../../src/database/db');
    const { invoiceRepo } = await import('../../src/database/repositories/invoiceRepo');

    let capturedSql = '';
    let capturedParams: Record<string, unknown> = {};
    setPool({
      async execute(sql: string, params: Record<string, unknown>) {
        capturedSql = sql;
        capturedParams = params;
        return [[], []];
      },
    } as never);

    await invoiceRepo.findSiblingPagesNearUpload(10, '2026-12-30 12:00:00', 7, 30);
    expect(capturedSql).toContain('i.owner_user_id <=> :p1');
    expect(capturedParams.p0).toBe(10);
    expect(capturedParams.p1).toBe(7);
    expect(capturedParams.p3).toBe(30);
  });

  it('resolveMergeTarget hides merged invoice IDs belonging to another tenant', async () => {
    const { setPool } = await import('../../src/database/db');
    const { invoiceRepo } = await import('../../src/database/repositories/invoiceRepo');

    setPool({
      async execute(sql: string, params: Record<string, unknown>) {
        if (sql.includes('FROM invoice_merges')) {
          return [Number(params.p0) === 100 ? [{ target_id: 200 }] : [], []];
        }
        if (sql.includes('FROM invoices')) {
          return [Number(params.p0) === 200 ? [{ id: 200, owner_user_id: 5 }] : [], []];
        }
        return [[], []];
      },
    } as never);

    expect(await invoiceRepo.resolveMergeTarget(100, 5)).toBe(200);
    expect(await invoiceRepo.resolveMergeTarget(100, 9)).toBeNull();
  });
});

describe('Sber payment approval gate checks amount_override and validates supplier_overrides', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('blocks amount_override above payment_approval_threshold even when invoice.total_sum is small', async () => {
    const { default: invoicesRouter } = await import('../../src/api/routes/invoices');
    const { ATTR_COLUMNS, invoiceRepo } = await import('../../src/database/repositories/invoiceRepo');
    const { automationRepo } = await import('../../src/database/repositories/automationRepo');
    const { approvalRepo } = await import('../../src/database/repositories/approvalRepo');
    const { sberPaymentRepo } = await import('../../src/database/repositories/sberPaymentRepo');
    const { sberTokenRepo } = await import('../../src/database/repositories/sberTokenRepo');

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: 7, username: 'u', role: 'user' }; next(); });
    app.use('/invoices', invoicesRouter);

    vi.spyOn(invoiceRepo, 'getById').mockResolvedValue({
      ...Object.fromEntries(Object.values(ATTR_COLUMNS).map(k => [k, 1])),
      id: 1, owner_user_id: 7, file_name: 'a.jpg', total_sum: 100, supplier: 'ООО Тест',
      supplier_inn: '7724357632', supplier_bik: '044525225',
    } as never);
    vi.spyOn(automationRepo, 'get').mockResolvedValue({ payment_approval_threshold: 50_000 } as never);
    const hasApprovedSpy = vi.spyOn(approvalRepo, 'hasApproved').mockResolvedValue(false);
    const createApprovalSpy = vi.spyOn(approvalRepo, 'create').mockResolvedValue({ id: 55 } as never);
    const tokenSpy = vi.spyOn(sberTokenRepo, 'get').mockResolvedValue(null);
    vi.spyOn(sberPaymentRepo, 'findByInvoiceId').mockResolvedValue(null);

    const res = await request(app)
      .post('/invoices/1/send-sber')
      .send({ amount_override: 500_000 })
      .expect(409);

    expect(res.body.needs_approval).toBe(true);
    expect(res.body.approval_id).toBe(55);
    expect(hasApprovedSpy).toHaveBeenCalledWith(1, 'sber', 500_000);
    expect(createApprovalSpy).toHaveBeenCalledWith(1, 'sber', 7, expect.stringContaining('500'), null, 500_000);
    expect(tokenSpy).not.toHaveBeenCalled();
  });

  it('rejects malformed account / corr_account / kpp in supplier_overrides with 400', async () => {
    const { default: invoicesRouter } = await import('../../src/api/routes/invoices');
    const { ATTR_COLUMNS, invoiceRepo } = await import('../../src/database/repositories/invoiceRepo');
    const { automationRepo } = await import('../../src/database/repositories/automationRepo');
    const { sberPaymentRepo } = await import('../../src/database/repositories/sberPaymentRepo');
    const { sberTokenRepo } = await import('../../src/database/repositories/sberTokenRepo');
    const { supplierRepo } = await import('../../src/database/repositories/supplierRepo');

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: 7, username: 'u', role: 'user' }; next(); });
    app.use('/invoices', invoicesRouter);

    vi.spyOn(invoiceRepo, 'getById').mockResolvedValue({
      ...Object.fromEntries(Object.values(ATTR_COLUMNS).map(k => [k, 1])),
      id: 1, owner_user_id: 7, file_name: 'a.jpg', total_sum: 100, supplier: 'ООО Тест',
      supplier_inn: '7724357632', supplier_bik: '044525225',
    } as never);
    vi.spyOn(automationRepo, 'get').mockResolvedValue({ payment_approval_threshold: null } as never);
    vi.spyOn(sberPaymentRepo, 'findByInvoiceId').mockResolvedValue(null);
    vi.spyOn(sberTokenRepo, 'get').mockResolvedValue({
      org_name: 'Buyer', account_number: '4'.repeat(20), payer_inn: '7707083893',
      payer_bank_bic: '044525225', payer_bank_corr_account: '3'.repeat(20),
    } as never);
    vi.spyOn(supplierRepo, 'findByInn').mockResolvedValue(null);

    const badAcc = await request(app)
      .post('/invoices/1/send-sber')
      .send({ supplier_overrides: { inn: '7724357632', name: 'ООО Тест', bank_bic: '044525225', account: 'not-20-digits' } })
      .expect(400);
    expect(badAcc.body.error).toContain('20 цифр');

    const badKpp = await request(app)
      .post('/invoices/1/send-sber')
      .send({ supplier_overrides: { inn: '7724357632', name: 'ООО Тест', bank_bic: '044525225', kpp: '123' } })
      .expect(400);
    expect(badKpp.body.error).toContain('9 цифр');
  });
});

describe('operations canDecideApproval enforces tenant isolation even for admins', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('rejects an admin trying to approve another company approval request', async () => {
    const { default: operationsRouter } = await import('../../src/api/routes/operations');
    const { approvalRepo } = await import('../../src/database/repositories/approvalRepo');
    const { invoiceRepo } = await import('../../src/database/repositories/invoiceRepo');

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: 1, username: 'admin', role: 'admin' }; next(); });
    app.use('/operations', operationsRouter);

    vi.spyOn(approvalRepo, 'getById').mockResolvedValue({
      id: 9, invoice_id: 77, action: 'sber', status: 'pending', requested_by: 3,
      decided_by: null, request_note: null, decision_note: null, execution_error: null,
      batch_id: null, created_at: '2026-12-30 10:00:00', decided_at: null,
    });
    vi.spyOn(invoiceRepo, 'getById').mockResolvedValue({
      id: 77, owner_user_id: 3, total_sum: 200_000,
    } as never);
    const decideSpy = vi.spyOn(approvalRepo, 'decide');

    await request(app)
      .post('/operations/approvals/9/decision')
      .send({ decision: 'approved' })
      .expect(403);
    expect(decideSpy).not.toHaveBeenCalled();
  });
});

describe('ogImage wrapLines does not duplicate earlier repeated words on the last line', () => {
  it('wraps titles with repeated words cleanly using current index', async () => {
    const { buildOgSvg } = await import('../../src/seo/ogImage');
    const svg = buildOgSvg({
      locale: 'ru',
      slug: 'test',
      eyebrow: 'Блог',
      title: 'Счета и накладные и акты и документы в 1С и Сбер и отчёты',
      subtitle: 'Подзаголовок',
      urlLabel: 'scanflow.ru',
    });
    // The 3rd line must start near the remaining words, not restart from the first "и".
    const textMatches = [...svg.matchAll(/font-size="54"[^>]*>([^<]+)<\/text>/g)].map(m => m[1]);
    expect(textMatches.length).toBeLessThanOrEqual(3);
    expect(textMatches.at(-1)).not.toMatch(/^и накладные/);
  });
});

describe('GET /magic/:token escapes translated HTML and script strings (no stored XSS)', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('escapes HTML tags and safely JSON-serializes usedText without innerHTML', async () => {
    const serverTMod = await import('../../src/i18n/serverT');
    vi.spyOn(serverTMod, 'serverT').mockImplementation((_loc, key) => {
      if (key === 'magic.title') return '<script>alert(1)</script>';
      if (key === 'magic.opening') return '<img src=x onerror=alert(2)>';
      if (key === 'magic.usedText') return `\\'\n</script><script>alert(3)</script>`;
      return '<b>xss</b>';
    });
    const { userRepo } = await import('../../src/database/repositories/userRepo');
    vi.spyOn(userRepo, 'findByMagicToken').mockResolvedValue({
      id: 1, username: 'u', role: 'user', api_key: 'k', locale: 'ru',
    } as never);
    const { createServer } = await import('../../src/api/server');
    const app = createServer({} as never, {} as never);

    const bad = await request(app).get('/magic/not-valid-token').expect(404);
    expect(bad.text).not.toContain('<b>xss</b>');
    expect(bad.text).toContain('&lt;b&gt;xss&lt;/b&gt;');

    const ok = await request(app).get('/magic/' + 'a'.repeat(32)).expect(200);
    expect(ok.text).not.toContain('<script>alert(1)</script>');
    expect(ok.text).not.toContain('<img src=x onerror=alert(2)>');
    expect(ok.text).not.toContain('</script><script>alert(3)');
    expect(ok.text).not.toContain('document.body.innerHTML');
    expect(ok.text).toContain('textContent = usedText');
    expect(ok.text).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});

describe('multi-chat Telegram delivery in notifySupplierExtractError', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('sends one message per valid chat_id instead of passing the comma-separated string raw', async () => {
    const { userRepo } = await import('../../src/database/repositories/userRepo');
    const telegramClient = await import('../../src/notifications/telegram/telegramClient');
    const { notifySupplierExtractError } = await import('../../src/notifications/events');

    vi.spyOn(userRepo, 'getNotifyConfig').mockResolvedValue({
      email: null, notify_mode: 'realtime', notify_events: ['recognition_error'],
    } as never);
    vi.spyOn(userRepo, 'getTelegramConfig').mockResolvedValue({
      chat_id: '111, -100222', bot_token: 'bot-tok',
    });
    const sendSpy = vi.spyOn(telegramClient, 'sendMessage').mockResolvedValue(1);

    await notifySupplierExtractError('scan.jpg', 'timeout', 7);
    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(sendSpy.mock.calls.map(c => c[1])).toEqual(['111', '-100222']);
  });
});

describe('POST /api/invoices/canonicalize-suppliers is strictly tenant-scoped', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('reads and updates only invoices belonging to req.user.id', async () => {
    const { setPool } = await import('../../src/database/db');
    const { default: invoicesRouter } = await import('../../src/api/routes/invoices');

    const executed: Array<{ sql: string; params: Record<string, unknown> }> = [];
    setPool({
      async execute(sql: string, params: Record<string, unknown>) {
        executed.push({ sql, params });
        if (sql.includes('SELECT id, supplier')) {
          return [[{ id: 10, supplier: 'ООО «Ромашка»' }], []];
        }
        return [{ affectedRows: 1, insertId: 0 }, []];
      },
    } as never);

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: 3, username: 'zakupki', role: 'admin' }; next(); });
    app.use('/invoices', invoicesRouter);

    const res = await request(app).post('/invoices/canonicalize-suppliers').send({}).expect(200);
    expect(res.body.data.scanned).toBe(1);
    expect(executed[0].sql).toContain('owner_user_id = :p0');
    expect(executed[0].params.p0).toBe(3);
    if (executed[1]) {
      expect(executed[1].sql).toContain('owner_user_id = :p2');
      expect(executed[1].params.p2).toBe(3);
    }
  });
});

describe('bulkSend1c handles purchase_review and survives individual loopback errors', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('maps 409 purchase_review and continues past network failures', async () => {
    const { automationRepo } = await import('../../src/database/repositories/automationRepo');
    const { bulkSend1c } = await import('../../src/services/bulkSend');

    vi.spyOn(automationRepo, 'get').mockResolvedValue({ payment_approval_threshold: null } as never);
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 'purchase_review' }), { status: 409 }))
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    const result = await bulkSend1c([
      { id: 1, status: 'processed', approved_for_1c: 0, total_sum: 100 } as never,
      { id: 2, status: 'processed', approved_for_1c: 0, total_sum: 200 } as never,
      { id: 3, status: 'processed', approved_for_1c: 0, total_sum: 300 } as never,
    ], 'k');

    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(result).toEqual({
      sent: 1,
      skipped: [
        { id: 1, reason: 'purchase_review' },
        { id: 2, reason: 'error' },
      ],
      total: 3,
    });
  });
});

describe('frontend invoices.js _safePhotoPath preserves encoded Cyrillic filenames without double-encoding', () => {
  it('keeps percent-encoded Cyrillic segments intact and rejects unsafe schemes', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(path.resolve(process.cwd(), 'public/js/invoices.js'), 'utf8');
    const match = src.match(/_safePhotoPath\(rawUrl\)\s*\{([\s\S]*?)\n  \},/);
    expect(match).toBeTruthy();
    const fn = new Function('rawUrl', match![1]) as (rawUrl: string) => string;
    const encoded = `/api/invoices/12/photos/${encodeURIComponent('накладная 1.pdf')}`;
    expect(fn(encoded)).toBe(encoded);
    expect(fn(encoded)).not.toContain('%25');
    expect(fn('javascript:alert(1)')).toBe('');
    expect(fn('https://evil.test/x.png')).toBe('');
    expect(fn('/api/invoices/12/photos/a"b<c>.jpg')).toBe('/api/invoices/12/photos/a%22b%3Cc%3E.jpg');
  });
});
