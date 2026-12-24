import { describe, it, expect } from 'vitest';
import { resetDb } from '../helpers/db';
import { runMigrations } from '../../src/database/migrations';

describe('migration 99: existing accounts keep their API key', () => {
  it('marks accounts that existed before it as verified', async () => {
    const pool = await resetDb();
    // Recreate the pre-99 state for this one check, then migrate again.
    await pool.query('ALTER TABLE users DROP COLUMN email_verified_at, DROP COLUMN pending_password_hash');
    await pool.query('DELETE FROM migration_history WHERE version = 99');
    await pool.query(
      `INSERT INTO users (username, email, password_hash, api_key, role, notify_events) VALUES ('old', 'old@example.test', 'x', 'k-old', 'user', '[]')`,
    );

    await runMigrations(pool);

    const [rows] = await pool.query<any[]>(`SELECT email_verified_at, api_key FROM users WHERE username = 'old'`);
    expect(rows[0].email_verified_at).toBeTruthy();
    expect(rows[0].api_key).toBe('k-old');
  });
});
