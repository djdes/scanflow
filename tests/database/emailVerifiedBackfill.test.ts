import { describe, it, expect, afterAll } from 'vitest';
import { resetDb, closeTestDb } from '../helpers/db';
import { runMigrations } from '../../src/database/migrations';
import { userRepo } from '../../src/database/repositories/userRepo';

describe.runIf((process.env.DB_NAME || '').includes('test'))('migration 99: existing accounts keep their API key', () => {
  afterAll(async () => { await closeTestDb(); });

  it('marks accounts that existed before it as verified', async () => {
    const pool = await resetDb();
    // Recreate the pre-99 state for this one check, then migrate again.
    await pool.query('ALTER TABLE users DROP COLUMN email_verified_at, DROP COLUMN pending_password_hash');
    await pool.query('DELETE FROM migration_history WHERE version = 99');
    await pool.query(
      `INSERT INTO users (username, email, password_hash, api_key, role, notify_events, created_at)
       VALUES ('old', 'old@example.test', 'x', 'k-old', 'user', '[]', NOW() - INTERVAL 1 DAY),
              ('nomail', NULL, 'x', 'k-nomail', 'user', '[]', NOW() - INTERVAL 1 DAY)`,
    );

    await runMigrations(pool);

    const [rows] = await pool.query<any[]>(`SELECT email_verified_at, api_key FROM users WHERE username = 'old'`);
    expect(rows[0].email_verified_at).toBeTruthy();
    expect(rows[0].api_key).toBe('k-old');

    // An account without an address then is not confirmed, but its first link keeps the key too.
    const nomail = (await userRepo.findByUsername('nomail'))!;
    expect(nomail.email_verified_at).toBeNull();
    await userRepo.setMagicToken(nomail.id, 'f'.repeat(32), new Date(Date.now() + 24 * 60 * 60 * 1000));
    expect((await userRepo.consumeMagicToken('f'.repeat(32)))!.api_key).toBe('k-nomail');
  });
});
