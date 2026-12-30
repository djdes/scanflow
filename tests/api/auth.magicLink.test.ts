import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { resetDb, closeTestDb } from '../helpers/db';
import { getDb } from '../../src/database/db';
import { userRepo } from '../../src/database/repositories/userRepo';
import { hashPassword, verifyPassword } from '../../src/auth/password';
import { sendAuthEmail } from '../../src/utils/mailer';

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

let app: express.Express;
beforeAll(() => {
  app = createServer(
    new FileWatcher(undefined as never, undefined as never),
    new NomenclatureMapper(),
  );
});

describe.runIf((process.env.DB_NAME || '').includes('test'))('magic-link HTTP exchange', () => {
  beforeEach(async () => { await resetDb(); });
  afterAll(async () => { await closeTestDb(); });

  it('does not consume on GET and consumes exactly once on POST', async () => {
    const token = '0123456789abcdef0123456789abcdef';
    const created = await getDb().prepare(
      `INSERT INTO users (username, password_hash, api_key, role, notify_events)
       VALUES ('magic_http', 'x', 'magic-http-key', 'user', '[]')`
    ).run();
    await userRepo.setMagicToken(Number(created.lastInsertRowid), token, new Date(Date.now() + 60_000));

    const page = await request(app).get(`/magic/${token}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('id="sf-entry"');
    expect(page.text).toContain('name="viewport"');
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    expect(page.text).toContain(`/magic/${token}/consume`);
    expect(await userRepo.findByMagicToken(token)).toBeDefined();

    const first = await request(app).post(`/magic/${token}/consume`);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ username: 'magic_http', role: 'user' });
    // Первое подтверждение почты: ключ заменён, прежние сеансы не работают.
    expect(first.body.apiKey).not.toBe('magic-http-key');
    expect((await request(app).get('/api/profile').set('X-API-Key', 'magic-http-key')).status).toBe(401);
    expect((await request(app).get('/api/profile').set('X-API-Key', first.body.apiKey)).status).toBe(200);

    const second = await request(app).post(`/magic/${token}/consume`);
    expect(second.status).toBe(404);
    const expired = await request(app).get(`/magic/${token}`).expect(404);
    expect(expired.text).toContain('href="/?login=1"');
    expect(expired.text).not.toContain('/consume');
  });

  async function insertUser(username: string, email: string | null, role = 'user'): Promise<number> {
    return userRepo.create({
      username, email, role,
      password_hash: hashPassword('oldpass123'),
      api_key: `${username}-key`,
    });
  }

  async function consume(userId: number, token: string): Promise<string> {
    await userRepo.setMagicToken(userId, token, new Date(Date.now() + 60_000));
    const res = await request(app).post(`/magic/${token}/consume`);
    expect(res.status).toBe(200);
    return res.body.apiKey as string;
  }

  it('keeps the key for an already confirmed e-mail and for administrators', async () => {
    const userId = await insertUser('confirmed', 'confirmed@example.test');
    const firstKey = await consume(userId, 'a'.repeat(32));
    expect(firstKey).not.toBe('confirmed-key');
    expect(await consume(userId, 'b'.repeat(32))).toBe(firstKey);

    const adminId = await insertUser('boss', 'boss@example.test', 'admin');
    expect(await consume(adminId, 'c'.repeat(32))).toBe('boss-key');
  });

  it('recovery changes the password only after the emailed link is used', async () => {
    const userId = await insertUser('forgot', 'forgot@example.test');
    const res = await request(app).post('/api/auth/recover').send({ email: 'forgot@example.test' });
    expect(res.status).toBe(200);
    const mail = vi.mocked(sendAuthEmail).mock.calls.at(-1)![0];

    const stored = async () => (await userRepo.findById(userId))!.password_hash;
    expect(verifyPassword('oldpass123', await stored())).toBe(true);
    expect((await request(app).post('/api/auth/login').send({ username: 'forgot', password: 'oldpass123' })).status).toBe(200);

    const token = mail.magicUrl.split('/magic/')[1];
    expect((await request(app).post(`/magic/${token}/consume`)).status).toBe(200);
    expect(verifyPassword(mail.password, await stored())).toBe(true);
    expect(verifyPassword('oldpass123', await stored())).toBe(false);
  });

  it('an account created before e-mail confirmation keeps its key and subscriptions', async () => {
    const userId = await insertUser('veteran', null);
    await getDb().prepare(
      `UPDATE users u JOIN migration_history m ON m.version = 99
          SET u.created_at = m.applied_at - INTERVAL 1 DAY WHERE u.id = ?`,
    ).run(userId);
    await getDb().prepare(
      `INSERT INTO push_subscriptions (owner_user_id, endpoint_hash, endpoint, p256dh, auth)
       VALUES (?, SHA2(UUID(), 256), 'https://push.example.test/veteran', 'p', 'a')`,
    ).run(userId);
    const subscriptions = () => getDb()
      .prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE owner_user_id = ?').get<{ n: number }>(userId);
    const before = Number((await subscriptions())!.n);

    // Adds an address later and recovers access with the e-mailed link.
    expect((await request(app).patch('/api/profile').set('X-API-Key', 'veteran-key')
      .send({ email: 'veteran@example.test' })).status).toBe(200);
    expect((await request(app).post('/api/auth/recover').send({ email: 'veteran@example.test' })).status).toBe(200);
    const mail = vi.mocked(sendAuthEmail).mock.calls.at(-1)![0];
    const res = await request(app).post(`/magic/${mail.magicUrl.split('/magic/')[1]}/consume`);

    expect(res.status).toBe(200);
    expect(res.body.apiKey).toBe('veteran-key');
    expect((await request(app).get('/api/profile').set('X-API-Key', 'veteran-key')).status).toBe(200);
    expect(Number((await subscriptions())!.n)).toBe(before);
    const row = (await userRepo.findById(userId))!;
    expect(row.email_verified_at).toBeTruthy();
    expect(verifyPassword(mail.password, row.password_hash)).toBe(true);
  });

  it('refuses to take an e-mail that belongs to another account', async () => {
    await insertUser('owner', 'owner@example.test');
    await insertUser('other', null);
    const patch = (email: string) =>
      request(app).patch('/api/profile').set('X-API-Key', 'other-key').send({ email });

    expect((await patch('Owner@Example.test')).status).toBe(409);
    expect((await patch('admin@scanflow.ru')).status).toBe(409);
    expect((await patch('other@example.test')).status).toBe(200);
    // Сохранение профиля со своим же адресом не считается сменой.
    expect((await patch('other@example.test')).status).toBe(200);
  });

  it('a changed e-mail loses the confirmation and the pending link', async () => {
    const userId = await insertUser('mover', 'mover@example.test');
    const key = await consume(userId, 'd'.repeat(32));
    expect((await userRepo.findById(userId))!.email_verified_at).toBeTruthy();
    await userRepo.setMagicToken(userId, 'e'.repeat(32), new Date(Date.now() + 60_000), 'pending-hash');

    await request(app).patch('/api/profile').set('X-API-Key', key).send({ email: 'moved@example.test' });
    const after = (await userRepo.findById(userId))!;
    expect(after.email_verified_at).toBeNull();
    expect(after.pending_password_hash).toBeNull();
    expect((await request(app).post(`/magic/${'e'.repeat(32)}/consume`)).status).toBe(404);
  });
});
