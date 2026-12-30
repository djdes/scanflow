import { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { logger } from '../utils/logger';
import { itemNameKey } from '../mapping/nameKey';

type Executor = Pool | PoolConnection;

/**
 * Each migration has:
 *   - version: monotonic integer. NEVER reorder or reuse numbers.
 *   - name:    short human-readable tag stored in migration_history.
 *   - detect:  returns true when the migration's changes are ALREADY present
 *              in the schema (lets us mark already-applied migrations on DBs
 *              that predate migration_history). May be null for migrations
 *              added after migration_history existed — they just run.
 *   - run:     performs the actual schema change. MySQL DDL is not
 *              transactional, so each ALTER/CREATE is idempotent (uses
 *              IF NOT EXISTS guards or the hasColumn/hasTable helpers).
 */
interface Migration {
  version: number;
  name: string;
  detect: ((exec: Executor) => Promise<boolean>) | null;
  run: (exec: Executor) => Promise<void>;
}

async function hasColumn(exec: Executor, table: string, column: string): Promise<boolean> {
  const [rows] = await exec.query<RowDataPacket[]>(
    `SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column]
  );
  return rows.length > 0;
}

async function hasTable(exec: Executor, table: string): Promise<boolean> {
  const [rows] = await exec.query<RowDataPacket[]>(
    `SELECT 1 FROM INFORMATION_SCHEMA.TABLES
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [table]
  );
  return rows.length > 0;
}

async function hasIndex(exec: Executor, table: string, index: string): Promise<boolean> {
  const [rows] = await exec.query<RowDataPacket[]>(
    `SELECT 1 FROM INFORMATION_SCHEMA.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?
       LIMIT 1`,
    [table, index]
  );
  return rows.length > 0;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial schema',
    detect: (exec) => hasTable(exec, 'invoices'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS invoices (
          id              INT AUTO_INCREMENT PRIMARY KEY,
          file_name       VARCHAR(512) NOT NULL,
          file_path       VARCHAR(1024) NOT NULL,
          invoice_number  VARCHAR(255) NULL,
          invoice_date    VARCHAR(32) NULL,
          supplier        VARCHAR(512) NULL,
          total_sum       DOUBLE NULL,
          raw_text        MEDIUMTEXT NULL,
          status          VARCHAR(32) NOT NULL DEFAULT 'new',
          ocr_engine      VARCHAR(64) NULL,
          error_message   TEXT NULL,
          created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          sent_at         DATETIME NULL,
          INDEX idx_invoices_status (status),
          INDEX idx_invoices_created_at (created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await exec.query(`
        CREATE TABLE IF NOT EXISTS invoice_items (
          id                  INT AUTO_INCREMENT PRIMARY KEY,
          invoice_id          INT NOT NULL,
          original_name       VARCHAR(1024) NOT NULL,
          mapped_name         VARCHAR(1024) NULL,
          quantity            DOUBLE NULL,
          unit                VARCHAR(64) NULL,
          price               DOUBLE NULL,
          total               DOUBLE NULL,
          mapping_confidence  DOUBLE DEFAULT 0,
          INDEX idx_invoice_items_invoice_id (invoice_id),
          CONSTRAINT fk_invoice_items_invoice
            FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await exec.query(`
        CREATE TABLE IF NOT EXISTS nomenclature_mappings (
          id              INT AUTO_INCREMENT PRIMARY KEY,
          scanned_name    VARCHAR(512) NOT NULL UNIQUE,
          mapped_name_1c  VARCHAR(512) NOT NULL,
          category        VARCHAR(255) NULL,
          default_unit    VARCHAR(64) NULL,
          approved        TINYINT(1) NOT NULL DEFAULT 0,
          created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_mappings_scanned_name (scanned_name)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await exec.query(`
        CREATE TABLE IF NOT EXISTS webhook_config (
          id          INT AUTO_INCREMENT PRIMARY KEY,
          url         VARCHAR(1024) NOT NULL,
          enabled     TINYINT(1) NOT NULL DEFAULT 0,
          auth_token  VARCHAR(255) NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: 2,
    name: 'supplier details + analyzer_config',
    detect: async (exec) => (await hasColumn(exec, 'invoices', 'invoice_type')) && (await hasTable(exec, 'analyzer_config')),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoices', 'invoice_type'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN invoice_type VARCHAR(32) NULL`);
        await exec.query(`ALTER TABLE invoices ADD COLUMN supplier_inn VARCHAR(32) NULL`);
        await exec.query(`ALTER TABLE invoices ADD COLUMN supplier_bik VARCHAR(32) NULL`);
        await exec.query(`ALTER TABLE invoices ADD COLUMN supplier_account VARCHAR(64) NULL`);
        await exec.query(`ALTER TABLE invoices ADD COLUMN supplier_corr_account VARCHAR(64) NULL`);
        await exec.query(`ALTER TABLE invoices ADD COLUMN supplier_address VARCHAR(1024) NULL`);
      }
      if (!(await hasTable(exec, 'analyzer_config'))) {
        await exec.query(`
          CREATE TABLE analyzer_config (
            id                INT PRIMARY KEY,
            mode              VARCHAR(32) NOT NULL DEFAULT 'hybrid',
            anthropic_api_key TEXT NULL,
            CHECK (id = 1)
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);
        await exec.query(
          `INSERT INTO analyzer_config (id, mode, anthropic_api_key) VALUES (1, 'hybrid', NULL)`
        );
      }
    },
  },
  {
    version: 3,
    name: 'VAT columns',
    detect: (exec) => hasColumn(exec, 'invoice_items', 'vat_rate'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoice_items', 'vat_rate'))) {
        await exec.query(`ALTER TABLE invoice_items ADD COLUMN vat_rate DOUBLE NULL`);
      }
      if (!(await hasColumn(exec, 'invoices', 'vat_sum'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN vat_sum DOUBLE NULL`);
      }
    },
  },
  {
    version: 4,
    name: 'approved_for_1c workflow',
    detect: (exec) => hasColumn(exec, 'invoices', 'approved_for_1c'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoices', 'approved_for_1c'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN approved_for_1c TINYINT(1) NOT NULL DEFAULT 0`);
      }
      if (!(await hasColumn(exec, 'invoices', 'approved_at'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN approved_at DATETIME NULL`);
      }
    },
  },
  {
    version: 5,
    name: 'api_requests_log',
    detect: (exec) => hasTable(exec, 'api_requests_log'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS api_requests_log (
          id          INT AUTO_INCREMENT PRIMARY KEY,
          timestamp   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          method      VARCHAR(10) NOT NULL,
          path        VARCHAR(1024) NOT NULL,
          remote_addr VARCHAR(64) NULL,
          user_agent  VARCHAR(512) NULL,
          status_code INT NULL,
          duration_ms INT NULL,
          INDEX idx_api_requests_log_timestamp (timestamp)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: 6,
    name: 'onec_nomenclature catalog',
    detect: (exec) => hasTable(exec, 'onec_nomenclature'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS onec_nomenclature (
          guid         VARCHAR(64) PRIMARY KEY,
          code         VARCHAR(64) NULL,
          name         VARCHAR(512) NOT NULL,
          full_name    VARCHAR(1024) NULL,
          unit         VARCHAR(32) NULL,
          parent_guid  VARCHAR(64) NULL,
          is_folder    TINYINT(1) NOT NULL DEFAULT 0,
          is_weighted  TINYINT(1) NOT NULL DEFAULT 0,
          synced_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_onec_nomenclature_name (name),
          INDEX idx_onec_nomenclature_parent (parent_guid)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: 7,
    name: 'onec_guid on mappings + invoice_items',
    detect: async (exec) =>
      (await hasColumn(exec, 'nomenclature_mappings', 'onec_guid')) &&
      (await hasColumn(exec, 'invoice_items', 'onec_guid')),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'nomenclature_mappings', 'onec_guid'))) {
        await exec.query(`ALTER TABLE nomenclature_mappings ADD COLUMN onec_guid VARCHAR(64) NULL`);
        await exec.query(`ALTER TABLE nomenclature_mappings ADD COLUMN times_seen INT NOT NULL DEFAULT 0`);
        await exec.query(`ALTER TABLE nomenclature_mappings ADD COLUMN last_seen_supplier VARCHAR(512) NULL`);
        await exec.query(`ALTER TABLE nomenclature_mappings ADD COLUMN last_seen_at DATETIME NULL`);
        if (!(await hasIndex(exec, 'nomenclature_mappings', 'idx_nomenclature_mappings_onec_guid'))) {
          await exec.query(`CREATE INDEX idx_nomenclature_mappings_onec_guid ON nomenclature_mappings(onec_guid)`);
        }
      }
      if (!(await hasColumn(exec, 'invoice_items', 'onec_guid'))) {
        await exec.query(`ALTER TABLE invoice_items ADD COLUMN onec_guid VARCHAR(64) NULL`);
      }
    },
  },
  {
    version: 8,
    name: 'mapping_supplier_usage',
    detect: (exec) => hasTable(exec, 'mapping_supplier_usage'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS mapping_supplier_usage (
          mapping_id    INT NOT NULL,
          supplier      VARCHAR(512) NOT NULL,
          first_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          last_seen_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          times_seen    INT NOT NULL DEFAULT 1,
          PRIMARY KEY (mapping_id, supplier),
          INDEX idx_mapping_supplier_usage_supplier (supplier),
          CONSTRAINT fk_mapping_supplier_usage_mapping
            FOREIGN KEY (mapping_id) REFERENCES nomenclature_mappings(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: 9,
    name: 'auto_send_1c flag',
    detect: (exec) => hasColumn(exec, 'webhook_config', 'auto_send_1c'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'webhook_config', 'auto_send_1c'))) {
        await exec.query(`ALTER TABLE webhook_config ADD COLUMN auto_send_1c TINYINT(1) NOT NULL DEFAULT 0`);
      }
    },
  },
  {
    version: 10,
    name: 'claude_model in analyzer_config',
    detect: (exec) => hasColumn(exec, 'analyzer_config', 'claude_model'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'analyzer_config', 'claude_model'))) {
        await exec.query(
          `ALTER TABLE analyzer_config ADD COLUMN claude_model VARCHAR(64) NOT NULL DEFAULT 'claude-sonnet-4-6'`
        );
      }
    },
  },
  {
    version: 11,
    name: 'fix stale dated model id',
    // Data-only migration: idempotent UPDATE.
    detect: async (exec) => {
      const [rows] = await exec.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS cnt FROM analyzer_config WHERE claude_model LIKE '%20250627%'`
      );
      return rows[0].cnt === 0;
    },
    run: async (exec) => {
      await exec.query(
        `UPDATE analyzer_config SET claude_model = 'claude-sonnet-4-6' WHERE claude_model LIKE '%20250627%'`
      );
    },
  },
  {
    version: 12,
    name: 'file_hash on invoices',
    detect: (exec) => hasColumn(exec, 'invoices', 'file_hash'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoices', 'file_hash'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN file_hash VARCHAR(64) NULL`);
        if (!(await hasIndex(exec, 'invoices', 'idx_invoices_file_hash'))) {
          await exec.query(`CREATE INDEX idx_invoices_file_hash ON invoices(file_hash)`);
        }
      }
    },
  },
  {
    version: 13,
    name: 'pack_size / pack_unit on nomenclature_mappings',
    detect: (exec) => hasColumn(exec, 'nomenclature_mappings', 'pack_size'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'nomenclature_mappings', 'pack_size'))) {
        await exec.query(`ALTER TABLE nomenclature_mappings ADD COLUMN pack_size DOUBLE NULL`);
        await exec.query(`ALTER TABLE nomenclature_mappings ADD COLUMN pack_unit VARCHAR(32) NULL`);
      }
    },
  },
  {
    version: 14,
    name: 'UNIQUE index on file_hash (atomic dedup)',
    // MySQL UNIQUE allows multiple NULLs, so a regular UNIQUE index has the
    // same semantic as SQLite's `WHERE file_hash IS NOT NULL` partial index:
    // two invoices with the same non-null hash collide; rows without a hash
    // don't.
    detect: (exec) => hasIndex(exec, 'invoices', 'idx_invoices_file_hash_unique'),
    run: async (exec) => {
      // Clean up duplicates first (cascade removes their items).
      await exec.query(`
        DELETE FROM invoices
         WHERE file_hash IS NOT NULL
           AND id NOT IN (
             SELECT min_id FROM (
               SELECT MIN(id) AS min_id FROM invoices WHERE file_hash IS NOT NULL GROUP BY file_hash
             ) AS keepers
           )
      `);
      if (await hasIndex(exec, 'invoices', 'idx_invoices_file_hash')) {
        await exec.query(`DROP INDEX idx_invoices_file_hash ON invoices`);
      }
      if (!(await hasIndex(exec, 'invoices', 'idx_invoices_file_hash_unique'))) {
        await exec.query(`CREATE UNIQUE INDEX idx_invoices_file_hash_unique ON invoices(file_hash)`);
      }
    },
  },
  {
    version: 15,
    name: 'items_total_mismatch flag on invoices',
    detect: (exec) => hasColumn(exec, 'invoices', 'items_total_mismatch'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoices', 'items_total_mismatch'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN items_total_mismatch TINYINT(1) NOT NULL DEFAULT 0`);
      }
    },
  },
  {
    version: 16,
    name: 'llm_mapper_enabled flag on analyzer_config',
    detect: (exec) => hasColumn(exec, 'analyzer_config', 'llm_mapper_enabled'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'analyzer_config', 'llm_mapper_enabled'))) {
        await exec.query(`ALTER TABLE analyzer_config ADD COLUMN llm_mapper_enabled TINYINT(1) NOT NULL DEFAULT 1`);
      }
    },
  },
  {
    version: 17,
    name: 'users table (per-account API keys)',
    detect: (exec) => hasTable(exec, 'users'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS users (
          id              INT AUTO_INCREMENT PRIMARY KEY,
          username        VARCHAR(255) NOT NULL UNIQUE,
          password_hash   VARCHAR(512) NOT NULL,
          api_key         VARCHAR(128) NOT NULL UNIQUE,
          role            VARCHAR(32) NOT NULL DEFAULT 'user',
          created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          last_login_at   DATETIME NULL,
          INDEX idx_users_api_key (api_key)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: 18,
    name: 'user notification settings',
    detect: async (exec) =>
      (await hasColumn(exec, 'users', 'email')) && (await hasTable(exec, 'notification_events')),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'users', 'email'))) {
        await exec.query(`ALTER TABLE users ADD COLUMN email VARCHAR(255) NULL`);
      }
      if (!(await hasColumn(exec, 'users', 'notify_mode'))) {
        await exec.query(`ALTER TABLE users ADD COLUMN notify_mode VARCHAR(32) NOT NULL DEFAULT 'digest_hourly'`);
      }
      if (!(await hasColumn(exec, 'users', 'notify_events'))) {
        const defaultEvents = JSON.stringify([
          'photo_uploaded',
          'invoice_recognized',
          'recognition_error',
          'suspicious_total',
          'elevated_prices',
          'invoice_edited',
          'approved_for_1c',
          'sent_to_1c',
        ]);
        // Vanilla MySQL forbids DEFAULT on TEXT/BLOB columns; MariaDB (≥10.2)
        // allows it. To work on both: add as NULL, backfill, then enforce NOT NULL.
        await exec.query(`ALTER TABLE users ADD COLUMN notify_events TEXT NULL`);
        await exec.query(
          `UPDATE users SET notify_events = ? WHERE notify_events IS NULL`,
          [defaultEvents],
        );
        await exec.query(`ALTER TABLE users MODIFY COLUMN notify_events TEXT NOT NULL`);
      }

      const mailTo = (process.env.MAIL_TO || '').trim();
      if (mailTo && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mailTo)) {
        await exec.query('UPDATE users SET email = ? WHERE email IS NULL', [mailTo]);
      }

      if (!(await hasTable(exec, 'notification_events'))) {
        await exec.query(`
          CREATE TABLE notification_events (
            id           INT AUTO_INCREMENT PRIMARY KEY,
            user_id      INT NOT NULL,
            event_type   VARCHAR(64) NOT NULL,
            payload_json TEXT NOT NULL,
            created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            sent_at      DATETIME NULL,
            INDEX idx_notif_pending (user_id, sent_at),
            CONSTRAINT fk_notif_events_user
              FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);
      }
    },
  },
  {
    version: 19,
    name: 'telegram notification fields',
    detect: async (exec) =>
      (await hasColumn(exec, 'users', 'telegram_chat_id')) &&
      (await hasColumn(exec, 'users', 'telegram_bot_token')) &&
      (await hasColumn(exec, 'invoices', 'telegram_message_id')),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'users', 'telegram_chat_id'))) {
        await exec.query(`ALTER TABLE users ADD COLUMN telegram_chat_id VARCHAR(64) NULL`);
      }
      if (!(await hasColumn(exec, 'users', 'telegram_bot_token'))) {
        await exec.query(`ALTER TABLE users ADD COLUMN telegram_bot_token VARCHAR(255) NULL`);
      }
      if (!(await hasColumn(exec, 'invoices', 'telegram_message_id'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN telegram_message_id BIGINT NULL`);
      }
    },
  },
  {
    version: 20,
    name: 'Sber Business payments',
    detect: async (exec) =>
      (await hasTable(exec, 'sber_tokens')) &&
      (await hasTable(exec, 'suppliers')) &&
      (await hasTable(exec, 'sber_payments')) &&
      (await hasColumn(exec, 'invoices', 'supplier_kpp')) &&
      (await hasColumn(exec, 'users', 'sber_purpose_template')),
    run: async (exec) => {
      if (!(await hasTable(exec, 'sber_tokens'))) {
        await exec.query(`
          CREATE TABLE sber_tokens (
            id                       INT PRIMARY KEY,
            access_token             TEXT NOT NULL,
            refresh_token            TEXT NOT NULL,
            expires_at               DATETIME NOT NULL,
            account_number           VARCHAR(64) NULL,
            org_name                 VARCHAR(512) NULL,
            payer_inn                VARCHAR(32) NULL,
            payer_kpp                VARCHAR(32) NULL,
            payer_bank_bic           VARCHAR(32) NULL,
            payer_bank_corr_account  VARCHAR(64) NULL,
            created_at               DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at               DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CHECK (id = 1)
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);
      }
      if (!(await hasTable(exec, 'suppliers'))) {
        await exec.query(`
          CREATE TABLE suppliers (
            inn                VARCHAR(32) PRIMARY KEY,
            name               VARCHAR(512) NOT NULL,
            kpp                VARCHAR(32) NULL,
            account            VARCHAR(64) NULL,
            bank_bic           VARCHAR(32) NOT NULL,
            bank_corr_account  VARCHAR(64) NULL,
            bank_name          VARCHAR(512) NULL,
            address            VARCHAR(1024) NULL,
            verified           TINYINT(1) NOT NULL DEFAULT 0,
            source             VARCHAR(64) NULL,
            notes              TEXT NULL,
            created_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            last_used_at       DATETIME NULL,
            INDEX idx_suppliers_name (name)
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);
      }
      if (!(await hasTable(exec, 'sber_payments'))) {
        await exec.query(`
          CREATE TABLE sber_payments (
            id                  INT AUTO_INCREMENT PRIMARY KEY,
            invoice_id          INT NOT NULL UNIQUE,
            external_id         VARCHAR(64) NOT NULL UNIQUE,
            status              VARCHAR(32) NOT NULL,
            payment_purpose     VARCHAR(512) NOT NULL,
            amount              DOUBLE NOT NULL,
            payer_account       VARCHAR(64) NOT NULL,
            payee_inn           VARCHAR(32) NOT NULL,
            request_payload     TEXT NULL,
            response_body       TEXT NULL,
            sber_payment_number VARCHAR(64) NULL,
            error_message       TEXT NULL,
            created_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_sber_payments_invoice_id (invoice_id),
            CONSTRAINT fk_sber_payments_invoice
              FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);
      }
      if (!(await hasColumn(exec, 'invoices', 'supplier_kpp'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN supplier_kpp VARCHAR(32) NULL`);
      }
      if (!(await hasColumn(exec, 'users', 'sber_purpose_template'))) {
        await exec.query(`
          ALTER TABLE users ADD COLUMN sber_purpose_template VARCHAR(512)
            DEFAULT 'Оплата по накладной № {invoice_number} от {invoice_date_dot}, {vat_clause}'
        `);
      }
    },
  },
  {
    version: 21,
    name: 'duplicate invoice detection',
    detect: (exec) => hasColumn(exec, 'invoices', 'duplicate_of'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoices', 'duplicate_of'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN duplicate_of INT NULL`);
        if (!(await hasIndex(exec, 'invoices', 'idx_invoices_duplicate_of'))) {
          await exec.query(`CREATE INDEX idx_invoices_duplicate_of ON invoices(duplicate_of)`);
        }
      }
    },
  },
  {
    version: 22,
    name: 'auto-send flags in analyzer_config',
    detect: async (exec) =>
      (await hasColumn(exec, 'analyzer_config', 'auto_send_1c')) &&
      (await hasColumn(exec, 'analyzer_config', 'auto_send_sber')),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'analyzer_config', 'auto_send_1c'))) {
        await exec.query(`ALTER TABLE analyzer_config ADD COLUMN auto_send_1c TINYINT(1) NOT NULL DEFAULT 0`);
      }
      if (!(await hasColumn(exec, 'analyzer_config', 'auto_send_sber'))) {
        await exec.query(`ALTER TABLE analyzer_config ADD COLUMN auto_send_sber TINYINT(1) NOT NULL DEFAULT 0`);
      }
    },
  },
  {
    version: 23,
    name: 'magic-link token for email-only auth',
    detect: (exec) => hasColumn(exec, 'users', 'magic_token'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'users', 'magic_token'))) {
        await exec.query(`ALTER TABLE users ADD COLUMN magic_token VARCHAR(64) NULL`);
      }
      if (!(await hasColumn(exec, 'users', 'magic_token_expires_at'))) {
        await exec.query(`ALTER TABLE users ADD COLUMN magic_token_expires_at DATETIME NULL`);
      }
      if (!(await hasIndex(exec, 'users', 'idx_users_magic_token'))) {
        await exec.query(`CREATE INDEX idx_users_magic_token ON users(magic_token)`);
      }
    },
  },
  {
    version: 24,
    name: 'nomenclature_price_stats: median price per GUID',
    detect: (exec) => hasTable(exec, 'nomenclature_price_stats'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS nomenclature_price_stats (
          onec_guid    VARCHAR(64) NOT NULL PRIMARY KEY,
          median_price DOUBLE      NOT NULL,
          price_unit   VARCHAR(32) NOT NULL,
          samples      INT         NOT NULL,
          updated_at   DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      // Пересчёт идёт текущим кодом, а он читает invoices.owner_user_id (миграция
      // 41+). На новой базе колонки ещё нет, строк тоже — пересчитывать нечего,
      // а запрос падал и не давал приложению стартовать вовсе.
      if (!(await hasColumn(exec, 'invoices', 'owner_user_id'))) return;
      const { backfillAllStats } = await import('../pricing/priceStats');
      await backfillAllStats();
    },
  },
  {
    version: 25,
    name: 'dispatcher mode: task_id + token + started_at on invoices',
    detect: (exec) => hasColumn(exec, 'invoices', 'dispatcher_task_id'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoices', 'dispatcher_task_id'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN dispatcher_task_id VARCHAR(64) NULL`);
      }
      if (!(await hasColumn(exec, 'invoices', 'dispatcher_token'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN dispatcher_token CHAR(64) NULL`);
      }
      if (!(await hasColumn(exec, 'invoices', 'dispatcher_started_at'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN dispatcher_started_at DATETIME NULL`);
      }
      if (!(await hasIndex(exec, 'invoices', 'idx_invoices_dispatcher_started'))) {
        await exec.query(
          `CREATE INDEX idx_invoices_dispatcher_started ON invoices (dispatcher_started_at)`,
        );
      }
    },
  },
  {
    version: 26,
    name: 'dispatcher mode: projectsflow_token on analyzer_config',
    detect: (exec) => hasColumn(exec, 'analyzer_config', 'projectsflow_token'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'analyzer_config', 'projectsflow_token'))) {
        await exec.query(`ALTER TABLE analyzer_config ADD COLUMN projectsflow_token VARCHAR(255) NULL`);
      }
    },
  },
  {
    version: 27,
    name: 'dispatcher mode: projectsflow_project_id on analyzer_config',
    detect: (exec) => hasColumn(exec, 'analyzer_config', 'projectsflow_project_id'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'analyzer_config', 'projectsflow_project_id'))) {
        await exec.query(`ALTER TABLE analyzer_config ADD COLUMN projectsflow_project_id VARCHAR(64) NULL`);
      }
    },
  },
  {
    version: 28,
    name: 'invoice_items.row_no — line sequence number for multi-page merge',
    detect: (exec) => hasColumn(exec, 'invoice_items', 'row_no'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoice_items', 'row_no'))) {
        await exec.query(`ALTER TABLE invoice_items ADD COLUMN row_no INT NULL`);
      }
    },
  },
  {
    version: 29,
    name: 'supplier_extract_jobs — async requisite recognition via dispatcher',
    detect: (exec) => hasTable(exec, 'supplier_extract_jobs'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS supplier_extract_jobs (
          id           INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
          token        CHAR(64)     NOT NULL,
          task_id      VARCHAR(64)  NULL,
          status       VARCHAR(20)  NOT NULL DEFAULT 'processing',
          file_name    VARCHAR(255) NOT NULL,
          file_path    TEXT         NOT NULL,
          content_type VARCHAR(64)  NOT NULL DEFAULT 'image/jpeg',
          result_json  TEXT         NULL,
          error        TEXT         NULL,
          created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: 30,
    name: 'notify_events: opt-in elevated_prices for existing users',
    detect: async (exec) => {
      const [total] = await exec.query<RowDataPacket[]>(`SELECT COUNT(*) AS c FROM users`);
      const [have]  = await exec.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS c FROM users WHERE notify_events LIKE '%"elevated_prices"%'`,
      );
      const t = Number(total[0]?.c ?? 0);
      const h = Number(have[0]?.c ?? 0);
      return t > 0 && t === h;
    },
    run: async (exec) => {
      const [users] = await exec.query<RowDataPacket[]>(`SELECT id, notify_events FROM users`);
      for (const u of users) {
        let events: unknown;
        try { events = JSON.parse(u.notify_events); } catch { events = []; }
        const arr: string[] = Array.isArray(events) ? events.filter((e): e is string => typeof e === 'string') : [];
        if (arr.includes('elevated_prices')) continue;
        arr.push('elevated_prices');
        await exec.query(`UPDATE users SET notify_events = ? WHERE id = ?`, [JSON.stringify(arr), u.id]);
      }
    },
  },
  {
    version: 31,
    name: 'history tab: recognized_at + upload_source + upload_user_agent on invoices',
    detect: async (exec) =>
      (await hasColumn(exec, 'invoices', 'recognized_at')) &&
      (await hasColumn(exec, 'invoices', 'upload_source')) &&
      (await hasColumn(exec, 'invoices', 'upload_user_agent')),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoices', 'recognized_at'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN recognized_at DATETIME NULL`);
      }
      if (!(await hasColumn(exec, 'invoices', 'upload_source'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN upload_source VARCHAR(32) NULL`);
      }
      if (!(await hasColumn(exec, 'invoices', 'upload_user_agent'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN upload_user_agent VARCHAR(512) NULL`);
      }
    },
  },
  {
    version: 32,
    name: 'integration_events — activity log for 1C/Sber/webhook actions',
    detect: (exec) => hasTable(exec, 'integration_events'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS integration_events (
          id           INT AUTO_INCREMENT PRIMARY KEY,
          ts           DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
          integration  VARCHAR(16)   NOT NULL,
          event_type   VARCHAR(48)   NOT NULL,
          status       VARCHAR(8)    NOT NULL DEFAULT 'ok',
          invoice_id   INT           NULL,
          summary      VARCHAR(512)  NOT NULL,
          detail       TEXT          NULL,
          INDEX idx_integration_events_ts (ts),
          INDEX idx_integration_events_integration (integration)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: 33,
    name: 'integration_sync_state — single-row flag: nomenclature needs export to 1C',
    detect: (exec) => hasTable(exec, 'integration_sync_state'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS integration_sync_state (
          id                              TINYINT      NOT NULL PRIMARY KEY,
          nomenclature_sync_requested_at  DATETIME     NULL,
          CONSTRAINT chk_sync_state_single CHECK (id = 1)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await exec.query(
        `INSERT IGNORE INTO integration_sync_state (id, nomenclature_sync_requested_at) VALUES (1, NULL)`
      );
    },
  },
  {
    version: 34,
    name: 'invoices.dispatcher_fetched_at — when the worker first claimed the photo (queue-aware timeout)',
    detect: (exec) => hasColumn(exec, 'invoices', 'dispatcher_fetched_at'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoices', 'dispatcher_fetched_at'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN dispatcher_fetched_at DATETIME NULL`);
      }
    },
  },
  {
    version: 35,
    name: 'analyzer_config.dadata_api_key — DaData key configurable from the Settings UI',
    detect: (exec) => hasColumn(exec, 'analyzer_config', 'dadata_api_key'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'analyzer_config', 'dadata_api_key'))) {
        await exec.query(`ALTER TABLE analyzer_config ADD COLUMN dadata_api_key VARCHAR(255) NULL`);
      }
    },
  },
  {
    version: 36,
    name: 'fix retired claude-opus-4-20250514 model id → sonnet-4-6',
    // Data-only, idempotent. The Settings dropdown used to offer the retired
    // Opus 4.0 snapshot (claude-opus-4-20250514), which now 404s from the
    // Anthropic API → OCR fails on every invoice. Rewrite it to the live default.
    detect: async (exec) => {
      const [rows] = await exec.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS cnt FROM analyzer_config WHERE claude_model LIKE '%opus-4-20250514%'`
      );
      return rows[0].cnt === 0;
    },
    run: async (exec) => {
      await exec.query(
        `UPDATE analyzer_config SET claude_model = 'claude-sonnet-4-6' WHERE claude_model LIKE '%opus-4-20250514%'`
      );
    },
  },
  {
    version: 37,
    name: 'invoices.onec_pulled_at — reservation window vs concurrent 1C double-pull duplicates',
    detect: (exec) => hasColumn(exec, 'invoices', 'onec_pulled_at'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoices', 'onec_pulled_at'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN onec_pulled_at DATETIME NULL`);
      }
    },
  },
  {
    version: 38,
    name: 'backfill vat_sum from per-item rates (multi-page desync + missed "в т.ч. НДС")',
    // Data-only, idempotent. vat_sum is a derived field (prices are VAT-included
    // by convention — see deriveVatSum / claudeApiAnalyzer). Older invoices have
    // a wrong/partial vat_sum: дофоткать bumped total_sum to the grand total but
    // left vat_sum at a page-1 subtotal, or Claude missed a dash "в т.ч. НДС".
    // Recompute it as Σ ROUND(total × rate/(100+rate), 2) — per-row rounding, same
    // as deriveVatSum — but ONLY for invoices where every priced line carries a
    // rate, and only when the stored value diverges by > 1 ₽.
    detect: async (exec) => {
      const [rows] = await exec.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS cnt
           FROM invoices i
           JOIN (
             SELECT invoice_id,
                    SUM(ROUND(total * vat_rate / (100 + vat_rate), 2)) AS derived_vat,
                    COUNT(*) AS n_priced,
                    SUM(CASE WHEN vat_rate IS NULL THEN 1 ELSE 0 END) AS n_null_rate
               FROM invoice_items
              WHERE total > 0
              GROUP BY invoice_id
           ) x ON x.invoice_id = i.id
          WHERE x.n_priced > 0 AND x.n_null_rate = 0
            AND (i.vat_sum IS NULL OR ABS(i.vat_sum - x.derived_vat) > 1)`
      );
      return rows[0].cnt === 0;
    },
    run: async (exec) => {
      await exec.query(
        `UPDATE invoices i
           JOIN (
             SELECT invoice_id,
                    SUM(ROUND(total * vat_rate / (100 + vat_rate), 2)) AS derived_vat,
                    COUNT(*) AS n_priced,
                    SUM(CASE WHEN vat_rate IS NULL THEN 1 ELSE 0 END) AS n_null_rate
               FROM invoice_items
              WHERE total > 0
              GROUP BY invoice_id
           ) x ON x.invoice_id = i.id
            SET i.vat_sum = x.derived_vat
          WHERE x.n_priced > 0 AND x.n_null_rate = 0
            AND (i.vat_sum IS NULL OR ABS(i.vat_sum - x.derived_vat) > 1)`
      );
    },
  },
  {
    version: 39,
    name: 'invoice_items.name_overridden — user-set name that must be created in 1C',
    detect: (exec) => hasColumn(exec, 'invoice_items', 'name_overridden'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoice_items', 'name_overridden'))) {
        await exec.query(
          `ALTER TABLE invoice_items ADD COLUMN name_overridden TINYINT NOT NULL DEFAULT 0`
        );
      }
    },
  },
  {
    version: 40,
    name: 'invoices.owner_user_id — per-tenant ownership (data isolation; scoping is flag-gated via DATA_SCOPING_ENABLED)',
    // Additive + idempotent. The column is harmless until DATA_SCOPING_ENABLED is
    // turned on (the scoping layer is the only reader). Backfill assigns all
    // existing invoices to the platform owner (lowest-id admin), so enabling
    // scoping never orphans historical data. See
    // docs/superpowers/specs/2026-06-24-multitenant-data-isolation-design.md
    detect: async (exec) => {
      if (!(await hasColumn(exec, 'invoices', 'owner_user_id'))) return false;
      const [rows] = await exec.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS cnt FROM invoices WHERE owner_user_id IS NULL`
      );
      return rows[0].cnt === 0;
    },
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoices', 'owner_user_id'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN owner_user_id INT NULL`);
        await exec.query(`CREATE INDEX idx_invoices_owner_user_id ON invoices(owner_user_id)`);
      }
      // Idempotent backfill: only touches NULLs. If no admin exists yet, the
      // EXISTS guard skips every row (leaves NULL = system/owner-owned).
      await exec.query(
        `UPDATE invoices SET owner_user_id = (SELECT MIN(id) FROM users WHERE role='admin')
          WHERE owner_user_id IS NULL AND EXISTS (SELECT 1 FROM users WHERE role='admin')`
      );
    },
  },
  {
    version: 41,
    name: 'analyzer_config.claude_model — roll forward Sonnet 4.6 → Sonnet 5 (latest Sonnet)',
    // Data-only, idempotent. Switch installs still on the previous Sonnet default
    // to claude-sonnet-5. Only rows explicitly on claude-sonnet-4-6 are touched —
    // a manual Opus/Haiku choice is preserved. detect() is satisfied once no row
    // remains on 4-6, so re-runs are no-ops.
    detect: async (exec) => {
      const [rows] = await exec.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS cnt FROM analyzer_config WHERE claude_model = 'claude-sonnet-4-6'`
      );
      return rows[0].cnt === 0;
    },
    run: async (exec) => {
      await exec.query(
        `UPDATE analyzer_config SET claude_model = 'claude-sonnet-5' WHERE claude_model = 'claude-sonnet-4-6'`
      );
    },
  },
  {
    version: 42,
    name: 'invoices.recovery_attempts — bound the crash-recovery retry loop',
    // Startup recovery used to DELETE a stale invoice and drop its photo back
    // into inbox/ for the watcher to re-ingest. Deleting the row also erased the
    // file_hash that processFile's SHA-256 dedup checks, so a photo that
    // reliably crashed the process came back as a BRAND-NEW invoice — and a
    // fresh photo_uploaded notification — on every restart. That was the
    // 2026-07-14 storm: ~20 rounds of 3 invoices in 40 minutes.
    //
    // The row is no longer deleted, so this counter survives across restarts and
    // the retry loop can terminate. See src/watcher/crashRecovery.ts.
    detect: (exec) => hasColumn(exec, 'invoices', 'recovery_attempts'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoices', 'recovery_attempts'))) {
        await exec.query(
          `ALTER TABLE invoices ADD COLUMN recovery_attempts TINYINT NOT NULL DEFAULT 0`
        );
      }
    },
  },
  {
    version: 43,
    name: 'notification_sends — send log backing the notification rate limit',
    // The rate limiter's counter MUST live in the DB. During the 2026-07-14 storm
    // PM2 restarted the process every 90 seconds, so an in-memory counter would
    // have reset on every restart and never tripped. See notifications/rateLimit.ts.
    detect: (exec) => hasTable(exec, 'notification_sends'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS notification_sends (
          id         INT AUTO_INCREMENT PRIMARY KEY,
          event_type VARCHAR(64) NOT NULL,
          invoice_id INT NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_notification_sends_created_at (created_at)
        )
      `);
    },
  },
  {
    version: 44,
    name: 'Sber-overdue alerts — invoices.sber_overdue_notified_at + backfill notify_events',
    // Additive + idempotent. Column marks that we already sent the "no Sber
    // payment in 14 days" alert (once-per-invoice cadence). Backfill adds the new
    // sber_payment_overdue event to existing users' notify_events so the alert is
    // on by default for them too (new users get it via ALL_EVENT_TYPES).
    // detect() requires BOTH the column AND the backfill so a partial failure
    // replays cleanly (invariant #16).
    detect: async (exec) => {
      if (!(await hasColumn(exec, 'invoices', 'sber_overdue_notified_at'))) return false;
      const [rows] = await exec.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS cnt FROM users WHERE notify_events NOT LIKE '%sber_payment_overdue%'`
      );
      return rows[0].cnt === 0;
    },
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoices', 'sber_overdue_notified_at'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN sber_overdue_notified_at DATETIME NULL`);
      }
      // Backfill notify_events (TEXT holding a JSON array) in TS so we don't
      // depend on JSON functions and can guard against malformed rows.
      const [users] = await exec.query<RowDataPacket[]>(
        `SELECT id, notify_events FROM users WHERE notify_events NOT LIKE '%sber_payment_overdue%'`
      );
      for (const u of users) {
        let events: string[];
        try {
          events = JSON.parse((u.notify_events as string) || '[]');
          if (!Array.isArray(events)) events = [];
        } catch {
          events = [];
        }
        if (!events.includes('sber_payment_overdue')) events.push('sber_payment_overdue');
        await exec.query(`UPDATE users SET notify_events = ? WHERE id = ?`, [JSON.stringify(events), u.id]);
      }
    },
  },
  {
    version: 45,
    name: 'operations suite — autopilot, approvals, inbound channels and supplier mappings',
    // A single additive release. detect() requires every column and table so a
    // partial MySQL DDL failure replays the guarded statements on the next boot.
    detect: async (exec) =>
      (await hasColumn(exec, 'analyzer_config', 'auto_require_all_mapped')) &&
      (await hasColumn(exec, 'analyzer_config', 'auto_block_total_mismatch')) &&
      (await hasColumn(exec, 'analyzer_config', 'auto_min_mapping_confidence')) &&
      (await hasColumn(exec, 'analyzer_config', 'auto_max_total')) &&
      (await hasColumn(exec, 'analyzer_config', 'auto_require_verified_supplier')) &&
      (await hasColumn(exec, 'analyzer_config', 'payment_approval_threshold')) &&
      (await hasColumn(exec, 'invoices', 'duplicate_score')) &&
      (await hasColumn(exec, 'invoices', 'duplicate_reasons')) &&
      (await hasColumn(exec, 'suppliers', 'payment_terms_days')) &&
      (await hasTable(exec, 'approval_requests')) &&
      (await hasTable(exec, 'inbound_channels')) &&
      (await hasTable(exec, 'supplier_nomenclature_mappings')),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'analyzer_config', 'auto_require_all_mapped'))) {
        await exec.query(`ALTER TABLE analyzer_config ADD COLUMN auto_require_all_mapped TINYINT(1) NOT NULL DEFAULT 1`);
      }
      if (!(await hasColumn(exec, 'analyzer_config', 'auto_block_total_mismatch'))) {
        await exec.query(`ALTER TABLE analyzer_config ADD COLUMN auto_block_total_mismatch TINYINT(1) NOT NULL DEFAULT 1`);
      }
      if (!(await hasColumn(exec, 'analyzer_config', 'auto_min_mapping_confidence'))) {
        await exec.query(`ALTER TABLE analyzer_config ADD COLUMN auto_min_mapping_confidence DOUBLE NOT NULL DEFAULT 0.80`);
      }
      if (!(await hasColumn(exec, 'analyzer_config', 'auto_max_total'))) {
        await exec.query(`ALTER TABLE analyzer_config ADD COLUMN auto_max_total DOUBLE NULL`);
      }
      if (!(await hasColumn(exec, 'analyzer_config', 'auto_require_verified_supplier'))) {
        await exec.query(`ALTER TABLE analyzer_config ADD COLUMN auto_require_verified_supplier TINYINT(1) NOT NULL DEFAULT 1`);
      }
      if (!(await hasColumn(exec, 'analyzer_config', 'payment_approval_threshold'))) {
        await exec.query(`ALTER TABLE analyzer_config ADD COLUMN payment_approval_threshold DOUBLE NULL DEFAULT 50000`);
      }

      if (!(await hasColumn(exec, 'invoices', 'duplicate_score'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN duplicate_score DOUBLE NULL`);
      }
      if (!(await hasColumn(exec, 'invoices', 'duplicate_reasons'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN duplicate_reasons TEXT NULL`);
      }

      if (!(await hasColumn(exec, 'suppliers', 'payment_terms_days'))) {
        await exec.query(`ALTER TABLE suppliers ADD COLUMN payment_terms_days INT NOT NULL DEFAULT 7`);
      }

      await exec.query(`
        CREATE TABLE IF NOT EXISTS approval_requests (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          invoice_id    INT NOT NULL,
          action        VARCHAR(16) NOT NULL,
          status        VARCHAR(16) NOT NULL DEFAULT 'pending',
          requested_by  INT NULL,
          decided_by    INT NULL,
          request_note  TEXT NULL,
          decision_note TEXT NULL,
          execution_error TEXT NULL,
          created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          decided_at    DATETIME NULL,
          INDEX idx_approval_status_created (status, created_at),
          INDEX idx_approval_invoice (invoice_id),
          CONSTRAINT fk_approval_invoice FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      await exec.query(`
        CREATE TABLE IF NOT EXISTS inbound_channels (
          user_id                 INT PRIMARY KEY,
          telegram_enabled        TINYINT(1) NOT NULL DEFAULT 0,
          telegram_secret_hash    CHAR(64) NULL,
          email_enabled           TINYINT(1) NOT NULL DEFAULT 0,
          email_secret_hash       CHAR(64) NULL,
          telegram_last_update_id BIGINT NULL,
          updated_at              DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          CONSTRAINT fk_inbound_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      await exec.query(`
        CREATE TABLE IF NOT EXISTS supplier_nomenclature_mappings (
          id             INT AUTO_INCREMENT PRIMARY KEY,
          supplier_key   VARCHAR(64) NOT NULL,
          scanned_hash   CHAR(64) NOT NULL,
          scanned_name   VARCHAR(512) NOT NULL,
          mapped_name_1c VARCHAR(512) NOT NULL,
          onec_guid      VARCHAR(64) NOT NULL,
          times_seen     INT NOT NULL DEFAULT 1,
          created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_supplier_scan (supplier_key, scanned_hash),
          INDEX idx_supplier_mapping_guid (onec_guid)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: 46,
    name: 'business control and secure 1C onboarding',
    // Additive and replay-safe. Every ALTER is guarded because MySQL DDL is
    // implicitly committed and a deploy can stop between statements.
    detect: async (exec) =>
      (await hasColumn(exec, 'invoices', 'payment_due_date')) &&
      (await hasColumn(exec, 'invoices', 'payment_priority')) &&
      (await hasColumn(exec, 'invoices', 'payment_hold_reason')) &&
      (await hasColumn(exec, 'invoices', 'onec_status')) &&
      (await hasColumn(exec, 'invoices', 'onec_document_ref')) &&
      (await hasColumn(exec, 'invoices', 'onec_error')) &&
      (await hasColumn(exec, 'invoices', 'onec_updated_at')) &&
      (await hasColumn(exec, 'approval_requests', 'batch_id')) &&
      (await hasColumn(exec, 'suppliers', 'verification_source')) &&
      (await hasColumn(exec, 'suppliers', 'verified_at')) &&
      (await hasColumn(exec, 'suppliers', 'verification_fingerprint')) &&
      (await hasColumn(exec, 'suppliers', 'verification_risk')) &&
      (await hasColumn(exec, 'analyzer_config', 'payment_cash_balance')) &&
      (await hasTable(exec, 'bank_statement_entries')) &&
      (await hasTable(exec, 'ocr_corrections')) &&
      (await hasTable(exec, 'onec_connections')) &&
      (await hasTable(exec, 'approval_delegates')),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoices', 'payment_due_date'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN payment_due_date DATE NULL`);
      }
      if (!(await hasColumn(exec, 'invoices', 'payment_priority'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN payment_priority VARCHAR(16) NOT NULL DEFAULT 'normal'`);
      }
      if (!(await hasColumn(exec, 'invoices', 'payment_hold_reason'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN payment_hold_reason VARCHAR(512) NULL`);
      }
      if (!(await hasColumn(exec, 'invoices', 'onec_status'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN onec_status VARCHAR(24) NOT NULL DEFAULT 'not_sent'`);
      }
      if (!(await hasColumn(exec, 'invoices', 'onec_document_ref'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN onec_document_ref VARCHAR(255) NULL`);
      }
      if (!(await hasColumn(exec, 'invoices', 'onec_error'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN onec_error TEXT NULL`);
      }
      if (!(await hasColumn(exec, 'invoices', 'onec_updated_at'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN onec_updated_at DATETIME NULL`);
      }
      if (!(await hasColumn(exec, 'approval_requests', 'batch_id'))) {
        await exec.query(`ALTER TABLE approval_requests ADD COLUMN batch_id CHAR(36) NULL`);
        if (!(await hasIndex(exec, 'approval_requests', 'idx_approval_batch'))) {
          await exec.query(`CREATE INDEX idx_approval_batch ON approval_requests(batch_id)`);
        }
      }
      for (const [column, ddl] of [
        ['verification_source', 'VARCHAR(32) NULL'],
        ['verified_at', 'DATETIME NULL'],
        ['verification_fingerprint', 'CHAR(64) NULL'],
        ['verification_risk', 'TEXT NULL'],
      ] as const) {
        if (!(await hasColumn(exec, 'suppliers', column))) {
          await exec.query(`ALTER TABLE suppliers ADD COLUMN ${column} ${ddl}`);
        }
      }
      if (!(await hasColumn(exec, 'analyzer_config', 'payment_cash_balance'))) {
        await exec.query(`ALTER TABLE analyzer_config ADD COLUMN payment_cash_balance DOUBLE NULL`);
      }

      await exec.query(`
        CREATE TABLE IF NOT EXISTS bank_statement_entries (
          id                    INT AUTO_INCREMENT PRIMARY KEY,
          owner_user_id         INT NULL,
          operation_date        DATE NOT NULL,
          amount                DOUBLE NOT NULL,
          direction             VARCHAR(8) NOT NULL,
          counterparty          VARCHAR(512) NULL,
          counterparty_inn      VARCHAR(32) NULL,
          account               VARCHAR(64) NULL,
          purpose               TEXT NULL,
          external_id           VARCHAR(128) NULL,
          operation_hash        CHAR(64) NOT NULL,
          matched_invoice_id    INT NULL,
          match_score           DOUBLE NULL,
          match_reason          VARCHAR(512) NULL,
          imported_by           INT NULL,
          created_at            DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uq_bank_entry_owner_hash (owner_user_id, operation_hash),
          INDEX idx_bank_entry_invoice (matched_invoice_id),
          INDEX idx_bank_entry_date (operation_date),
          CONSTRAINT fk_bank_entry_invoice FOREIGN KEY (matched_invoice_id) REFERENCES invoices(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      await exec.query(`
        CREATE TABLE IF NOT EXISTS ocr_corrections (
          id               INT AUTO_INCREMENT PRIMARY KEY,
          supplier_key     VARCHAR(128) NOT NULL,
          field_name       VARCHAR(64) NOT NULL,
          original_hash    CHAR(64) NOT NULL,
          original_value   VARCHAR(1024) NOT NULL,
          corrected_value  VARCHAR(1024) NOT NULL,
          times_seen       INT NOT NULL DEFAULT 1,
          created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          last_used_at     DATETIME NULL,
          UNIQUE KEY uq_ocr_correction (supplier_key, field_name, original_hash)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      await exec.query(`
        CREATE TABLE IF NOT EXISTS onec_connections (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          owner_user_id INT NOT NULL,
          name          VARCHAR(128) NOT NULL,
          token_hash    CHAR(64) NOT NULL UNIQUE,
          token_prefix  VARCHAR(12) NOT NULL,
          active        TINYINT(1) NOT NULL DEFAULT 1,
          last_used_at  DATETIME NULL,
          last_ip       VARCHAR(64) NULL,
          created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          revoked_at    DATETIME NULL,
          INDEX idx_onec_connection_owner (owner_user_id, active),
          CONSTRAINT fk_onec_connection_user FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      await exec.query(`
        CREATE TABLE IF NOT EXISTS approval_delegates (
          id                INT AUTO_INCREMENT PRIMARY KEY,
          delegator_user_id INT NOT NULL,
          delegate_user_id  INT NOT NULL,
          max_amount        DOUBLE NULL,
          valid_until       DATE NULL,
          active            TINYINT(1) NOT NULL DEFAULT 1,
          created_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          revoked_at        DATETIME NULL,
          INDEX idx_approval_delegate_active (delegate_user_id, active, valid_until),
          CONSTRAINT fk_approval_delegator FOREIGN KEY (delegator_user_id) REFERENCES users(id) ON DELETE CASCADE,
          CONSTRAINT fk_approval_delegate FOREIGN KEY (delegate_user_id) REFERENCES users(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: 47,
    name: 'supplier_extract_jobs.owner_user_id — владелец задачи извлечения реквизитов',
    // Аддитивно и идемпотентно: только nullable-колонка + индекс, ключи не трогаем.
    // Бэкфилл не нужен — задачи одноразовые и живут минуты; строка без владельца
    // просто не породит уведомление (см. notifySupplierExtractError).
    detect: async (exec) => hasColumn(exec, 'supplier_extract_jobs', 'owner_user_id'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'supplier_extract_jobs', 'owner_user_id'))) {
        await exec.query(`ALTER TABLE supplier_extract_jobs ADD COLUMN owner_user_id INT NULL`);
        await exec.query(
          `CREATE INDEX idx_supplier_extract_jobs_owner ON supplier_extract_jobs(owner_user_id)`
        );
      }
    },
  },
  {
    version: 48,
    name: 'supplier_cards — пер-тенантный справочник поставщиков (без DROP)',
    // СТРОГО АДДИТИВНАЯ миграция: только CREATE TABLE + копирование строк.
    // Никаких DROP и никаких ALTER существующих таблиц.
    //
    // Почему новая таблица, а не перестройка `suppliers`: там PRIMARY KEY (inn),
    // то есть один ИНН физически может существовать лишь в одном экземпляре, и
    // две компании не могут держать свои реквизиты одного поставщика. Убрать это
    // ограничение можно только сняв первичный ключ — а DROP запрещён. Поэтому
    // заводим новую таблицу нужной формы, а старая `suppliers` остаётся нетронутой.
    //
    // Побочная выгода: откат = вернуть код. Данные в `suppliers` при этом целы,
    // терять нечего даже при полном провале выкатки.
    detect: async (exec) => hasTable(exec, 'supplier_cards'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS supplier_cards (
          id                       INT AUTO_INCREMENT PRIMARY KEY,
          owner_user_id            INT NULL,
          inn                      VARCHAR(32) NOT NULL,
          name                     VARCHAR(512) NOT NULL,
          kpp                      VARCHAR(32) NULL,
          account                  VARCHAR(64) NULL,
          bank_bic                 VARCHAR(32) NOT NULL,
          bank_corr_account        VARCHAR(64) NULL,
          bank_name                VARCHAR(512) NULL,
          address                  VARCHAR(1024) NULL,
          verified                 TINYINT(1) NOT NULL DEFAULT 0,
          source                   VARCHAR(64) NULL,
          notes                    TEXT NULL,
          created_at               DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at               DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          last_used_at             DATETIME NULL,
          payment_terms_days       INT NOT NULL DEFAULT 7,
          verification_source      VARCHAR(32) NULL,
          verified_at              DATETIME NULL,
          verification_fingerprint CHAR(64) NULL,
          verification_risk        TEXT NULL,
          UNIQUE KEY uq_supplier_cards_owner_inn (owner_user_id, inn),
          INDEX idx_supplier_cards_name (name)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      // Переносим существующий справочник админской компании. Владельца
      // проставляем конкретным id, а не NULL: MySQL не схлопывает NULL в UNIQUE,
      // поэтому строки с NULL потеряли бы защиту от дублей.
      //
      // ON DUPLICATE KEY делает копирование идемпотентным: повторный прогон
      // (в т.ч. после обрыва деплоя) не создаёт дублей и ничего не перетирает.
      if (await hasTable(exec, 'suppliers')) {
        await exec.query(`
          INSERT INTO supplier_cards
            (owner_user_id, inn, name, kpp, account, bank_bic, bank_corr_account,
             bank_name, address, verified, source, notes, created_at, updated_at,
             last_used_at, payment_terms_days, verification_source, verified_at,
             verification_fingerprint, verification_risk)
          SELECT (SELECT MIN(id) FROM users WHERE role = 'admin'),
                 s.inn, s.name, s.kpp, s.account, s.bank_bic, s.bank_corr_account,
                 s.bank_name, s.address, s.verified, s.source, s.notes,
                 s.created_at, s.updated_at, s.last_used_at, s.payment_terms_days,
                 s.verification_source, s.verified_at,
                 s.verification_fingerprint, s.verification_risk
            FROM suppliers s
           WHERE EXISTS (SELECT 1 FROM users WHERE role = 'admin')
          ON DUPLICATE KEY UPDATE supplier_cards.id = supplier_cards.id
        `);
      }
    },
  },
  {
    version: 49,
    name: 'sber_connections — подключение к Сберу на компанию (без DROP)',
    // Строго аддитивно. sber_tokens имеет CHECK (id = 1), то есть физически
    // допускает одно подключение на всю установку; снять это можно только через
    // DROP, что запрещено. Поэтому новая таблица, а старая остаётся нетронутой.
    detect: async (exec) => hasTable(exec, 'sber_connections'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS sber_connections (
          id                       INT AUTO_INCREMENT PRIMARY KEY,
          owner_user_id            INT NOT NULL,
          access_token             TEXT NOT NULL,
          refresh_token            TEXT NOT NULL,
          expires_at               DATETIME NOT NULL,
          account_number           VARCHAR(64) NULL,
          org_name                 VARCHAR(512) NULL,
          payer_inn                VARCHAR(32) NULL,
          payer_kpp                VARCHAR(32) NULL,
          payer_bank_bic           VARCHAR(32) NULL,
          payer_bank_corr_account  VARCHAR(64) NULL,
          created_at               DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at               DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uq_sber_connections_owner (owner_user_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      // Переносим единственное существующее подключение админской компании.
      // ON DUPLICATE KEY делает повторный прогон no-op: токены не перетираются,
      // если после копирования успел пройти refresh.
      if (await hasTable(exec, 'sber_tokens')) {
        await exec.query(`
          INSERT INTO sber_connections
            (owner_user_id, access_token, refresh_token, expires_at, account_number,
             org_name, payer_inn, payer_kpp, payer_bank_bic, payer_bank_corr_account,
             created_at, updated_at)
          SELECT (SELECT MIN(id) FROM users WHERE role = 'admin'),
                 t.access_token, t.refresh_token, t.expires_at, t.account_number,
                 t.org_name, t.payer_inn, t.payer_kpp, t.payer_bank_bic,
                 t.payer_bank_corr_account, t.created_at, t.updated_at
            FROM sber_tokens t
           WHERE EXISTS (SELECT 1 FROM users WHERE role = 'admin')
          ON DUPLICATE KEY UPDATE sber_connections.id = sber_connections.id
        `);
      }
    },
  },
  {
    version: 50,
    name: 'бэкфилл invoices.owner_user_id для накладных из inbox/',
    // Накладные, подхваченные watcher-ом из папки inbox/, создавались без
    // владельца: у файла на диске нет пользовательского контекста. Пока данные
    // были общими, это ни на что не влияло. После разделения по компаниям такая
    // накладная перестала работать — справочник поставщиков не подставлялся,
    // отправка в Сбер отклонялась с «не указан владелец».
    //
    // Папка inbox/ на сервере принадлежит оператору платформы, поэтому «ничьи»
    // накладные достаются админской компании — ровно как сделала миграция 40 для
    // легаси-строк. Только UPDATE, ничего не создаётся и не удаляется.
    detect: async (exec) => {
      const [rows] = await exec.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS cnt FROM invoices WHERE owner_user_id IS NULL`
      );
      return Number(rows[0].cnt) === 0;
    },
    run: async (exec) => {
      await exec.query(
        `UPDATE invoices
            SET owner_user_id = (SELECT MIN(id) FROM users WHERE role = 'admin')
          WHERE owner_user_id IS NULL
            AND EXISTS (SELECT 1 FROM users WHERE role = 'admin')`
      );
    },
  },
  {
    version: 51,
    name: 'onec_nomenclature_cards + nomenclature_price_stat_cards — каталог 1С на компанию (без DROP)',
    // Строго аддитивно. У onec_nomenclature первичный ключ — guid, у
    // nomenclature_price_stats — onec_guid, то есть обе физически допускают одну
    // строку на ключ и два каталога 1С в них не помещаются. Снять это можно
    // только через DROP, что запрещено, поэтому заводим двойники, а старые
    // таблицы остаются нетронутыми (откат = вернуть код).
    detect: async (exec) =>
      (await hasTable(exec, 'onec_nomenclature_cards')) &&
      (await hasTable(exec, 'nomenclature_price_stat_cards')),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS onec_nomenclature_cards (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          owner_user_id INT NOT NULL,
          guid          VARCHAR(64) NOT NULL,
          code          VARCHAR(64) NULL,
          name          VARCHAR(512) NOT NULL,
          full_name     VARCHAR(1024) NULL,
          unit          VARCHAR(32) NULL,
          parent_guid   VARCHAR(64) NULL,
          is_folder     TINYINT(1) NOT NULL DEFAULT 0,
          is_weighted   TINYINT(1) NOT NULL DEFAULT 0,
          synced_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uq_onec_cards_owner_guid (owner_user_id, guid),
          INDEX idx_onec_cards_name (name),
          INDEX idx_onec_cards_parent (owner_user_id, parent_guid)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      await exec.query(`
        CREATE TABLE IF NOT EXISTS nomenclature_price_stat_cards (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          owner_user_id INT NOT NULL,
          onec_guid     VARCHAR(64) NOT NULL,
          median_price  DOUBLE NOT NULL,
          price_unit    VARCHAR(32) NOT NULL,
          samples       INT NOT NULL,
          updated_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uq_price_stat_cards_owner_guid (owner_user_id, onec_guid)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      if (await hasTable(exec, 'onec_nomenclature')) {
        await exec.query(`
          INSERT INTO onec_nomenclature_cards
            (owner_user_id, guid, code, name, full_name, unit, parent_guid, is_folder, is_weighted, synced_at)
          SELECT (SELECT MIN(id) FROM users WHERE role = 'admin'),
                 n.guid, n.code, n.name, n.full_name, n.unit,
                 n.parent_guid, n.is_folder, n.is_weighted, n.synced_at
            FROM onec_nomenclature n
           WHERE EXISTS (SELECT 1 FROM users WHERE role = 'admin')
          ON DUPLICATE KEY UPDATE onec_nomenclature_cards.id = onec_nomenclature_cards.id
        `);
      }

      if (await hasTable(exec, 'nomenclature_price_stats')) {
        await exec.query(`
          INSERT INTO nomenclature_price_stat_cards
            (owner_user_id, onec_guid, median_price, price_unit, samples, updated_at)
          SELECT (SELECT MIN(id) FROM users WHERE role = 'admin'),
                 p.onec_guid, p.median_price, p.price_unit, p.samples, p.updated_at
            FROM nomenclature_price_stats p
           WHERE EXISTS (SELECT 1 FROM users WHERE role = 'admin')
          ON DUPLICATE KEY UPDATE nomenclature_price_stat_cards.id = nomenclature_price_stat_cards.id
        `);
      }
    },
  },
  {
    version: 52,
    name: 'nomenclature_mapping_cards и спутники — сопоставления на компанию (без DROP)',
    // scanned_name в nomenclature_mappings уникален ГЛОБАЛЬНО, поэтому две
    // компании не могут выучить разные сопоставления для одного и того же текста
    // из скана. Снять уникальность можно только через DROP INDEX — запрещено.
    detect: async (exec) =>
      (await hasTable(exec, 'nomenclature_mapping_cards')) &&
      (await hasTable(exec, 'mapping_supplier_usage_cards')) &&
      (await hasTable(exec, 'supplier_nomenclature_mapping_cards')),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS nomenclature_mapping_cards (
          id                 INT AUTO_INCREMENT PRIMARY KEY,
          owner_user_id      INT NOT NULL,
          scanned_name       VARCHAR(512) NOT NULL,
          mapped_name_1c     VARCHAR(512) NOT NULL,
          category           VARCHAR(255) NULL,
          default_unit       VARCHAR(64) NULL,
          approved           TINYINT(1) NOT NULL DEFAULT 0,
          onec_guid          VARCHAR(64) NULL,
          times_seen         INT NOT NULL DEFAULT 0,
          last_seen_supplier VARCHAR(512) NULL,
          last_seen_at       DATETIME NULL,
          pack_size          DOUBLE NULL,
          pack_unit          VARCHAR(32) NULL,
          created_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uq_mapping_cards_owner_scanned (owner_user_id, scanned_name),
          INDEX idx_mapping_cards_guid (onec_guid)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      await exec.query(`
        CREATE TABLE IF NOT EXISTS mapping_supplier_usage_cards (
          mapping_card_id INT NOT NULL,
          supplier        VARCHAR(512) NOT NULL,
          first_seen_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          last_seen_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          times_seen      INT NOT NULL DEFAULT 1,
          PRIMARY KEY (mapping_card_id, supplier),
          INDEX idx_usage_cards_supplier (supplier),
          CONSTRAINT fk_usage_cards_mapping
            FOREIGN KEY (mapping_card_id) REFERENCES nomenclature_mapping_cards(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      await exec.query(`
        CREATE TABLE IF NOT EXISTS supplier_nomenclature_mapping_cards (
          id             INT AUTO_INCREMENT PRIMARY KEY,
          owner_user_id  INT NOT NULL,
          supplier_key   VARCHAR(64) NOT NULL,
          scanned_hash   CHAR(64) NOT NULL,
          scanned_name   VARCHAR(512) NOT NULL,
          mapped_name_1c VARCHAR(512) NOT NULL,
          onec_guid      VARCHAR(64) NOT NULL,
          times_seen     INT NOT NULL DEFAULT 1,
          created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_supplier_scan_cards (owner_user_id, supplier_key, scanned_hash),
          INDEX idx_supplier_mapping_cards_guid (onec_guid)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      if (await hasTable(exec, 'nomenclature_mappings')) {
        await exec.query(`
          INSERT INTO nomenclature_mapping_cards
            (owner_user_id, scanned_name, mapped_name_1c, category, default_unit, approved,
             onec_guid, times_seen, last_seen_supplier, last_seen_at, pack_size, pack_unit, created_at)
          SELECT (SELECT MIN(id) FROM users WHERE role = 'admin'),
                 m.scanned_name, m.mapped_name_1c, m.category, m.default_unit, m.approved,
                 m.onec_guid, m.times_seen, m.last_seen_supplier, m.last_seen_at,
                 m.pack_size, m.pack_unit, m.created_at
            FROM nomenclature_mappings m
           WHERE EXISTS (SELECT 1 FROM users WHERE role = 'admin')
          ON DUPLICATE KEY UPDATE nomenclature_mapping_cards.id = nomenclature_mapping_cards.id
        `);
      }

      // Связь переносим по естественному ключу (scanned_name): id в новой
      // таблице свои, старые mapping_id к ней не применимы.
      if (await hasTable(exec, 'mapping_supplier_usage')) {
        await exec.query(`
          INSERT INTO mapping_supplier_usage_cards
            (mapping_card_id, supplier, first_seen_at, last_seen_at, times_seen)
          SELECT c.id, u.supplier, u.first_seen_at, u.last_seen_at, u.times_seen
            FROM mapping_supplier_usage u
            JOIN nomenclature_mappings m ON m.id = u.mapping_id
            JOIN nomenclature_mapping_cards c
              ON c.scanned_name = m.scanned_name
             AND c.owner_user_id = (SELECT MIN(id) FROM users WHERE role = 'admin')
           WHERE EXISTS (SELECT 1 FROM users WHERE role = 'admin')
          ON DUPLICATE KEY UPDATE mapping_supplier_usage_cards.times_seen = mapping_supplier_usage_cards.times_seen
        `);
      }

      if (await hasTable(exec, 'supplier_nomenclature_mappings')) {
        await exec.query(`
          INSERT INTO supplier_nomenclature_mapping_cards
            (owner_user_id, supplier_key, scanned_hash, scanned_name, mapped_name_1c,
             onec_guid, times_seen, created_at, updated_at)
          SELECT (SELECT MIN(id) FROM users WHERE role = 'admin'),
                 s.supplier_key, s.scanned_hash, s.scanned_name, s.mapped_name_1c,
                 s.onec_guid, s.times_seen, s.created_at, s.updated_at
            FROM supplier_nomenclature_mappings s
           WHERE EXISTS (SELECT 1 FROM users WHERE role = 'admin')
          ON DUPLICATE KEY UPDATE supplier_nomenclature_mapping_cards.id = supplier_nomenclature_mapping_cards.id
        `);
      }
    },
  },
  {
    version: 53,
    name: 'ocr_correction_cards — выученные исправления OCR на компанию (без DROP)',
    // Строго аддитивно: только CREATE TABLE + копирование строк.
    //
    // В ocr_corrections уникальный ключ (supplier_key, field_name, original_hash)
    // ГЛОБАЛЬНЫЙ, владельца в таблице нет вовсе. Поэтому исправление, выученное
    // одной компанией, подставлялось в сканы всех остальных: и утечка (по
    // corrected_value видны чужие контрагенты, их счета и адреса), и порча данных
    // (чужой БИК/КПП молча переписывал распознанный). Плюс две компании физически
    // не могли выучить разные исправления одного и того же значения.
    //
    // Расширить ключ владельцем можно только через DROP INDEX — запрещено.
    // Поэтому двойник нужной формы, а старая ocr_corrections остаётся нетронутой:
    // откат = вернуть код, данные при этом целы.
    detect: async (exec) => hasTable(exec, 'ocr_correction_cards'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS ocr_correction_cards (
          id               INT AUTO_INCREMENT PRIMARY KEY,
          owner_user_id    INT NOT NULL,
          supplier_key     VARCHAR(128) NOT NULL,
          field_name       VARCHAR(64) NOT NULL,
          original_hash    CHAR(64) NOT NULL,
          original_value   VARCHAR(1024) NOT NULL,
          corrected_value  VARCHAR(1024) NOT NULL,
          times_seen       INT NOT NULL DEFAULT 1,
          created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          last_used_at     DATETIME NULL,
          UNIQUE KEY uq_ocr_correction_cards (owner_user_id, supplier_key, field_name, original_hash)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      // Всё, что было выучено до разделения, достаётся админской компании —
      // ровно как в миграциях 48/49/51/52. owner_user_id проставляем конкретным
      // id, а не NULL: MySQL не схлопывает NULL в UNIQUE, и строки с NULL
      // потеряли бы защиту от дублей.
      //
      // ON DUPLICATE KEY делает копирование идемпотентным: повторный прогон
      // (в т.ч. после обрыва деплоя) не создаёт дублей и ничего не перетирает —
      // times_seen/corrected_value, накопленные уже в новой таблице, целы.
      if (await hasTable(exec, 'ocr_corrections')) {
        await exec.query(`
          INSERT INTO ocr_correction_cards
            (owner_user_id, supplier_key, field_name, original_hash, original_value,
             corrected_value, times_seen, created_at, updated_at, last_used_at)
          SELECT (SELECT MIN(id) FROM users WHERE role = 'admin'),
                 c.supplier_key, c.field_name, c.original_hash, c.original_value,
                 c.corrected_value, c.times_seen, c.created_at, c.updated_at, c.last_used_at
            FROM ocr_corrections c
           WHERE EXISTS (SELECT 1 FROM users WHERE role = 'admin')
          ON DUPLICATE KEY UPDATE ocr_correction_cards.id = ocr_correction_cards.id
        `);
      }
    },
  },
  {
    version: 54,
    name: 'integration_sync_state_cards + webhook_config_cards — состояние обмена и вебхук на компанию (без DROP)',
    // Строго аддитивно, как миграции 48/49/51/52: только CREATE TABLE и
    // INSERT … SELECT … ON DUPLICATE KEY. Ни DROP, ни ALTER существующих таблиц,
    // поэтому откат = вернуть код, а старые таблицы остаются целыми.
    //
    // Почему двойники, а не доработка существующих:
    //   * integration_sync_state держит CONSTRAINT chk_sync_state_single CHECK (id = 1),
    //     то есть физически одна строка на всю установку. Снять CHECK можно только
    //     через ALTER … DROP CONSTRAINT — запрещено. А флаг «каталог 1С нужно
    //     выгрузить заново» общим быть не может: новая позиция у одной компании
    //     поднимала бы выгрузку в базе 1С другой.
    //   * webhook_config формально AUTO_INCREMENT, но весь код работает через
    //     WHERE id = 1, то есть это тоже синглтон. Две компании, настроившие
    //     вебхук, перетирали бы друг другу URL и токен авторизации.
    detect: async (exec) =>
      (await hasTable(exec, 'integration_sync_state_cards')) &&
      (await hasTable(exec, 'webhook_config_cards')),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS integration_sync_state_cards (
          id                              INT AUTO_INCREMENT PRIMARY KEY,
          owner_user_id                   INT NOT NULL,
          nomenclature_sync_requested_at  DATETIME NULL,
          UNIQUE KEY uq_sync_state_cards_owner (owner_user_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      await exec.query(`
        CREATE TABLE IF NOT EXISTS webhook_config_cards (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          owner_user_id INT NOT NULL,
          url           VARCHAR(1024) NOT NULL,
          enabled       TINYINT(1) NOT NULL DEFAULT 0,
          auth_token    VARCHAR(255) NULL,
          auto_send_1c  TINYINT(1) NOT NULL DEFAULT 0,
          UNIQUE KEY uq_webhook_config_cards_owner (owner_user_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      // Единственную существующую строку каждой таблицы отдаём админской
      // компании — ровно как миграции 48/49/51/52. ON DUPLICATE KEY делает
      // повторный прогон (в т.ч. после обрыва деплоя) no-op: ничего не
      // дублируется и ничего не перетирается уже настроенным.
      if (await hasTable(exec, 'integration_sync_state')) {
        await exec.query(`
          INSERT INTO integration_sync_state_cards
            (owner_user_id, nomenclature_sync_requested_at)
          SELECT (SELECT MIN(id) FROM users WHERE role = 'admin'),
                 s.nomenclature_sync_requested_at
            FROM integration_sync_state s
           WHERE s.id = 1
             AND EXISTS (SELECT 1 FROM users WHERE role = 'admin')
          ON DUPLICATE KEY UPDATE integration_sync_state_cards.id = integration_sync_state_cards.id
        `);
      }

      if (await hasTable(exec, 'webhook_config')) {
        await exec.query(`
          INSERT INTO webhook_config_cards
            (owner_user_id, url, enabled, auth_token, auto_send_1c)
          SELECT (SELECT MIN(id) FROM users WHERE role = 'admin'),
                 w.url, w.enabled, w.auth_token, w.auto_send_1c
            FROM webhook_config w
           WHERE w.id = 1
             AND EXISTS (SELECT 1 FROM users WHERE role = 'admin')
          ON DUPLICATE KEY UPDATE webhook_config_cards.id = webhook_config_cards.id
        `);
      }
    },
  },
  {
    version: 55,
    name: 'invoices.read_at + paid_externally — прочтение и «оплачено вне сервиса»',
    // Аддитивно: две новые колонки в invoices через hasColumn-guard + ADD COLUMN
    // (идиом миграций 2/4/28), без DROP и без ALTER существующих колонок. Повторный
    // прогон — no-op. Бэкфилл read_at существующим строкам ставится РОВНО один раз
    // (внутри guard добавления колонки), чтобы весь бэклог стартовал прочитанным, а
    // новые непрочитанные накладные при случайном переигрывании не были затёрты.
    detect: async (exec) =>
      (await hasColumn(exec, 'invoices', 'read_at')) &&
      (await hasColumn(exec, 'invoices', 'paid_externally')),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoices', 'read_at'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN read_at DATETIME NULL`);
        await exec.query(
          `UPDATE invoices SET read_at = COALESCE(recognized_at, created_at) WHERE read_at IS NULL`,
        );
      }
      if (!(await hasColumn(exec, 'invoices', 'paid_externally'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN paid_externally TINYINT(1) NOT NULL DEFAULT 0`);
      }
    },
  },
  {
    version: 56,
    name: 'onec_pairing_codes — short one-time codes for self-service 1C onboarding',
    detect: (exec) => hasTable(exec, 'onec_pairing_codes'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS onec_pairing_codes (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          code          VARCHAR(20) NOT NULL,
          owner_user_id INT NOT NULL,
          base_name     VARCHAR(128) NOT NULL DEFAULT '',
          created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          expires_at    DATETIME NOT NULL,
          used_at       DATETIME NULL,
          UNIQUE KEY uq_onec_pairing_code (code),
          INDEX idx_onec_pairing_owner (owner_user_id),
          CONSTRAINT fk_onec_pairing_user FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: 57,
    name: 'invoices.attr_checked_* — чек-лист сверенных реквизитов перед оплатой',
    // Пять булевых отметок «сверено с фотографией» на полях шапки. Пока не
    // отмечены все пять, сервер не даёт создать платёж в Сбере (см.
    // docs/superpowers/specs/2026-08-03-attribute-verification-before-sber-design.md).
    //
    // Бэкфилла НЕТ намеренно: все существующие накладные стартуют
    // непроверенными. Проставить им «сверено» значило бы объявить проверенным
    // то, чего никто не сверял, — а вся ценность отметки в её честности.
    // Уже оплаченные накладные это не затрагивает: гейт стоит только на
    // создании НОВОГО платежа.
    detect: (exec) => hasColumn(exec, 'invoices', 'attr_checked_vat'),
    run: async (exec) => {
      for (const col of ['number', 'date', 'supplier', 'total', 'vat']) {
        const name = `attr_checked_${col}`;
        if (!(await hasColumn(exec, 'invoices', name))) {
          await exec.query(`ALTER TABLE invoices ADD COLUMN ${name} TINYINT(1) NOT NULL DEFAULT 0`);
        }
      }
    },
  },
  {
    version: 58,
    name: 'invoices.attr_checked_vat_rate — сверка ставки НДС отдельно от суммы',
    // Шестой пункт чек-листа. Отдельная миграция, а не правка 57: 57 к этому
    // моменту уже применилась на dev-базе, и дописывание колонки в неё оставило
    // бы dev без колонки навсегда (runMigrations сверяется только с номером —
    // см. правило 16 в CLAUDE.md).
    //
    // Зачем отдельно от attr_checked_vat: сумма НДС может сойтись с документом
    // при неверной ставке (22% вместо 20% на другой базе), поэтому «сумма
    // сверена» не означает «ставка сверена».
    detect: (exec) => hasColumn(exec, 'invoices', 'attr_checked_vat_rate'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoices', 'attr_checked_vat_rate'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN attr_checked_vat_rate TINYINT(1) NOT NULL DEFAULT 0`);
      }
    },
  },
  {
    version: 59,
    name: 'несколько Telegram-чатов: users.telegram_chat_id → список + invoice_telegram_messages',
    // См. docs/superpowers/specs/2026-08-03-multiple-telegram-chats-design.md
    //
    // Прогресс по накладной — ОДНО редактируемое сообщение, но Telegram
    // адресует его парой (chat_id, message_id), и в каждом чате id свой.
    // Поэтому пары переезжают в отдельную таблицу, а колонка
    // invoices.telegram_message_id остаётся как есть (её удаление необратимо
    // и ничего не даёт).
    detect: (exec) => hasTable(exec, 'invoice_telegram_messages'),
    run: async (exec) => {
      // VARCHAR(64) вмещал один id; список нескольких — уже нет.
      await exec.query(`ALTER TABLE users MODIFY COLUMN telegram_chat_id TEXT NULL`);

      await exec.query(`
        CREATE TABLE IF NOT EXISTS invoice_telegram_messages (
          invoice_id  INT NOT NULL,
          chat_id     VARCHAR(64) NOT NULL,
          message_id  INT NOT NULL,
          created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (invoice_id, chat_id),
          CONSTRAINT fk_itm_invoice FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      // Бэкфилл обязателен: без него у накладных с уже отправленным
      // уведомлением пузырь «потеряется» и на следующем событии придёт дубль
      // вместо редактирования. Привязываем к текущему чату владельца.
      // INSERT IGNORE — повторный прогон миграции безопасен.
      await exec.query(`
        INSERT IGNORE INTO invoice_telegram_messages (invoice_id, chat_id, message_id)
        SELECT i.id, u.telegram_chat_id, i.telegram_message_id
        FROM invoices i
        JOIN users u ON u.id = i.owner_user_id
        WHERE i.telegram_message_id IS NOT NULL
          AND u.telegram_chat_id IS NOT NULL
          AND u.telegram_chat_id <> ''
          AND u.telegram_chat_id NOT LIKE '%,%'
      `);
    },
  },
  {
    version: 60,
    name: 'invoice_merges — куда делась склеенная страница (починка битых ссылок из бота)',
    // Инцидент 16.07: в бот ушло уведомление о накладной №654 со ссылкой, а
    // страница оказалась продолжением №653 — временная строка удалилась при
    // склейке, ссылка умерла, в логах связи не осталось.
    // См. docs/superpowers/specs/2026-08-04-merged-page-dead-link-design.md
    detect: (exec) => hasTable(exec, 'invoice_merges'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS invoice_merges (
          source_id  INT NOT NULL PRIMARY KEY,
          target_id  INT NOT NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_invoice_merges_target (target_id),
          CONSTRAINT fk_merges_target FOREIGN KEY (target_id) REFERENCES invoices(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      // FK только на target_id: source_id — идентификатор уже удалённой строки,
      // ссылаться не на что. Задним числом связи не восстановить (данные о том,
      // какая страница куда вошла, нигде не сохранялись) — таблица наполняется
      // только новыми склейками.
    },
  },
  {
    version: 61,
    name: 'invoices.supplier_match — откуда взяты реквизиты поставщика (ИНН / название / вручную)',
    // Реквизиты для оплаты берутся из справочника утверждённых поставщиков.
    // Если ИНН с фото в справочнике не нашёлся, карточка подбирается по
    // названию (без ООО/ИП/кавычек) — и об этом нужно честно предупредить.
    // supplier_match: 'inn' | 'name' | 'manual' (NULL = не привязана).
    // supplier_inn_ocr / supplier_name_ocr — что было на фото до привязки.
    // См. src/services/supplierMatch.ts.
    detect: async (exec) =>
      (await hasColumn(exec, 'invoices', 'supplier_match'))
      && (await hasColumn(exec, 'invoices', 'supplier_inn_ocr'))
      && (await hasColumn(exec, 'invoices', 'supplier_name_ocr')),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoices', 'supplier_match'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN supplier_match VARCHAR(16) NULL`);
      }
      if (!(await hasColumn(exec, 'invoices', 'supplier_inn_ocr'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN supplier_inn_ocr VARCHAR(12) NULL`);
      }
      if (!(await hasColumn(exec, 'invoices', 'supplier_name_ocr'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN supplier_name_ocr VARCHAR(500) NULL`);
      }
    },
  },  {
    version: 62,
    name: 'analyzer_config.engine_flags — переключатели движков пакета v2',
    // JSON в TEXT (прод — MariaDB 10.11, у TEXT без DEFAULT). NULL = все движки
    // включены; выключенный движок = прежнее поведение кода. См.
    // src/services/engineFlags.ts и docs/runbooks/rollback-v2.md.
    detect: (exec) => hasColumn(exec, 'analyzer_config', 'engine_flags'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'analyzer_config', 'engine_flags'))) {
        await exec.query(`ALTER TABLE analyzer_config ADD COLUMN engine_flags MEDIUMTEXT NULL`);
      }
    },
  },  {
    version: 63,
    name: 'invoice_snapshots — снимки номера/даты/суммы/НДС для отката (baseline + recognized)',
    // Требование заказчика к пакету v2: «если что-то будет не так — вернуться
    // хотя бы к правильным суммам, НДС и номерам счетов». baseline — состояние
    // всех накладных на момент выкладки v2 (бэкфилл ниже), recognized — пишется
    // при каждом распознавании до пересчёта единиц. Строки — JSON для аудита.
    // «Применено» = таблица есть И у каждой накладной есть baseline (иначе
    // оборванный бэкфилл навсегда остался бы недоделанным).
    detect: async (exec) => {
      if (!(await hasTable(exec, 'invoice_snapshots'))) return false;
      const [r] = await exec.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM invoices i
        WHERE NOT EXISTS (SELECT 1 FROM invoice_snapshots s WHERE s.invoice_id = i.id AND s.kind = 'baseline')`);
      return Number(r[0].n) === 0;
    },
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS invoice_snapshots (
          id              INT AUTO_INCREMENT PRIMARY KEY,
          invoice_id      INT NOT NULL,
          kind            VARCHAR(16) NOT NULL,
          invoice_number  VARCHAR(255) NULL,
          invoice_date    VARCHAR(32) NULL,
          total_sum       DOUBLE NULL,
          vat_sum         DOUBLE NULL,
          supplier        VARCHAR(512) NULL,
          supplier_inn    VARCHAR(12) NULL,
          items_json      MEDIUMTEXT NULL,
          created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_snapshots_invoice (invoice_id, kind, id),
          CONSTRAINT fk_snapshots_invoice FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      // Бэкфилл baseline — только тем, у кого его ещё нет (повторный прогон безопасен).
      const [invs] = await exec.query<RowDataPacket[]>(`
        SELECT i.id, i.invoice_number, i.invoice_date, i.total_sum, i.vat_sum, i.supplier, i.supplier_inn
          FROM invoices i
         WHERE NOT EXISTS (SELECT 1 FROM invoice_snapshots s WHERE s.invoice_id = i.id AND s.kind = 'baseline')
      `);
      for (const inv of invs) {
        const [items] = await exec.query<RowDataPacket[]>(
          `SELECT id, original_name, mapped_name, quantity, unit, price, total, vat_rate, onec_guid, row_no
             FROM invoice_items WHERE invoice_id = ? ORDER BY id`, [inv.id]);
        await exec.query(
          `INSERT INTO invoice_snapshots (invoice_id, kind, invoice_number, invoice_date, total_sum, vat_sum, supplier, supplier_inn, items_json)
           VALUES (?, 'baseline', ?, ?, ?, ?, ?, ?, ?)`,
          [inv.id, inv.invoice_number, inv.invoice_date, inv.total_sum, inv.vat_sum, inv.supplier,
            inv.supplier_inn ? String(inv.supplier_inn).slice(0, 12) : null, JSON.stringify(items)]);
      }
    },
  },
  {
    version: 64,
    name: 'edit_log — журнал правок «было → стало» (основа самообучения)',
    // Без внешнего ключа на invoices: запись о правке переживает удаление
    // накладной (это и есть смысл журнала).
    detect: (exec) => hasTable(exec, 'edit_log'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS edit_log (
          id             BIGINT AUTO_INCREMENT PRIMARY KEY,
          owner_user_id  INT NULL,
          user_id        INT NULL,
          invoice_id     INT NULL,
          item_id        INT NULL,
          entity         VARCHAR(16) NOT NULL,
          field          VARCHAR(48) NOT NULL,
          old_value      TEXT NULL,
          new_value      TEXT NULL,
          context        MEDIUMTEXT NULL,
          created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_edit_log_invoice (invoice_id, id),
          INDEX idx_edit_log_owner_time (owner_user_id, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: 65,
    name: 'сопоставления: источник, подтверждение, ключ товара, «позиции нет в каталоге» вместо удаления',
    // До v2 выгрузка каталога из 1С пачками по 500 после первой пачки УДАЛЯЛА
    // сопоставления позиций из следующих пачек (removeOrphaned на каждом sync).
    // Теперь такие строки только помечаются orphaned_at. source/confirmed_at:
    // подтверждённые правила важнее выбора ИИ; name_key — один ключ на все
    // написания товара (src/mapping/nameKey.ts).
    // «Применено» = колонки есть И ключи заполнены (оборванный бэкфилл доделается).
    detect: async (exec) => {
      if (!(await hasColumn(exec, 'nomenclature_mapping_cards', 'name_key'))
        || !(await hasColumn(exec, 'nomenclature_mapping_cards', 'orphaned_at'))
        || !(await hasColumn(exec, 'nomenclature_mapping_cards', 'source'))
        || !(await hasColumn(exec, 'supplier_nomenclature_mapping_cards', 'name_key'))) return false;
      const [r] = await exec.query<RowDataPacket[]>(`SELECT
        (SELECT COUNT(*) FROM nomenclature_mapping_cards WHERE name_key IS NULL OR source IS NULL)
        + (SELECT COUNT(*) FROM supplier_nomenclature_mapping_cards WHERE name_key IS NULL) AS n`);
      return Number(r[0].n) === 0;
    },
    run: async (exec) => {
      const t = 'nomenclature_mapping_cards';
      if (!(await hasColumn(exec, t, 'source'))) await exec.query(`ALTER TABLE ${t} ADD COLUMN source VARCHAR(16) NULL`);
      if (!(await hasColumn(exec, t, 'confirmed_at'))) await exec.query(`ALTER TABLE ${t} ADD COLUMN confirmed_at DATETIME NULL`);
      if (!(await hasColumn(exec, t, 'confirmed_by'))) await exec.query(`ALTER TABLE ${t} ADD COLUMN confirmed_by INT NULL`);
      if (!(await hasColumn(exec, t, 'orphaned_at'))) await exec.query(`ALTER TABLE ${t} ADD COLUMN orphaned_at DATETIME NULL`);
      if (!(await hasColumn(exec, t, 'name_key'))) await exec.query(`ALTER TABLE ${t} ADD COLUMN name_key VARCHAR(255) NULL`);
      if (!(await hasIndex(exec, t, 'idx_nmc_owner_name_key'))) await exec.query(`CREATE INDEX idx_nmc_owner_name_key ON ${t} (owner_user_id, name_key)`);
      // Первичный импорт (approved=1) — подтверждённые правила; остальное —
      // выучено автоматически (ИИ / fuzzy / ручной выбор без подтверждения).
      await exec.query(`UPDATE ${t} SET source = 'import', confirmed_at = COALESCE(confirmed_at, created_at) WHERE source IS NULL AND approved = 1`);
      await exec.query(`UPDATE ${t} SET source = 'learned' WHERE source IS NULL`);

      const s = 'supplier_nomenclature_mapping_cards';
      if (!(await hasColumn(exec, s, 'name_key'))) await exec.query(`ALTER TABLE ${s} ADD COLUMN name_key VARCHAR(255) NULL`);
      if (!(await hasIndex(exec, s, 'idx_snmc_owner_supplier_key'))) await exec.query(`CREATE INDEX idx_snmc_owner_supplier_key ON ${s} (owner_user_id, supplier_key, name_key)`);

      // Пачками по 400 (UPDATE … CASE id): поштучно 3860 строк шли минуту, а
      // миграции выполняются на старте процесса — это минута простоя прода.
      for (const table of [t, s]) {
        const [rows] = await exec.query<RowDataPacket[]>(`SELECT id, scanned_name FROM ${table} WHERE name_key IS NULL`);
        for (let i = 0; i < rows.length; i += 400) {
          const chunk = rows.slice(i, i + 400);
          const params: unknown[] = [];
          for (const r of chunk) params.push(r.id, itemNameKey(String(r.scanned_name ?? '')).slice(0, 255));
          for (const r of chunk) params.push(r.id);
          await exec.query(
            `UPDATE ${table} SET name_key = CASE id ${chunk.map(() => 'WHEN ? THEN ?').join(' ')} END
              WHERE id IN (${chunk.map(() => '?').join(',')})`,
            params,
          );
        }
      }
    },
  },
  {
    version: 66,
    name: 'ocr_correction_cards: правило единицы — для товара, а не для всего поставщика',
    // Инцидент: одна правка «шт→кг» у СВИТ ЛАЙФ (17.07) переписывала единицу у
    // ВСЕХ строк поставщика — яйца «С1 360шт» стали «1080 кг». Теперь правило
    // item_unit хранит item_key (itemNameKey названия строки). Старые правила
    // без товара выключаются (active=0), а не удаляются — для отката.
    detect: async (exec) =>
      (await hasColumn(exec, 'ocr_correction_cards', 'item_key'))
      && (await hasColumn(exec, 'ocr_correction_cards', 'active')),
    run: async (exec) => {
      const t = 'ocr_correction_cards';
      if (!(await hasColumn(exec, t, 'item_key'))) await exec.query(`ALTER TABLE ${t} ADD COLUMN item_key VARCHAR(191) NOT NULL DEFAULT ''`);
      if (!(await hasColumn(exec, t, 'active'))) await exec.query(`ALTER TABLE ${t} ADD COLUMN active TINYINT NOT NULL DEFAULT 1`);
      // Уникальность — с учётом товара (иначе два товара одного поставщика с
      // одинаковой «сырой» единицей не могли бы иметь разные правила).
      if (!(await hasIndex(exec, t, 'uq_ocr_correction_cards_item'))) {
        await exec.query(`CREATE UNIQUE INDEX uq_ocr_correction_cards_item ON ${t} (owner_user_id, supplier_key, field_name, original_hash, item_key)`);
      }
      if (await hasIndex(exec, t, 'uq_ocr_correction_cards')) {
        await exec.query(`ALTER TABLE ${t} DROP INDEX uq_ocr_correction_cards`);
      }
      await exec.query(`UPDATE ${t} SET active = 0 WHERE field_name = 'item_unit' AND item_key = ''`);
    },
  },
  {
    version: 67,
    name: 'invoice_items: значения «как в накладной» (raw_*) и результат пересчёта единиц (conv_*, qty_flag)',
    // Пересчёт v2 всегда идёт от raw_* — повторный /remap больше не умножает
    // второй раз, а строку можно вернуть «как в накладной». Для старых строк
    // raw_* = текущие значения (как было на самом деле, уже не узнать), а
    // conv_source = 'legacy_stored' — такие строки автоматически не
    // пересчитываются, только по явному действию человека.
    detect: async (exec) =>
      (await hasColumn(exec, 'invoice_items', 'raw_quantity'))
      && (await hasColumn(exec, 'invoice_items', 'qty_flag_note')),
    run: async (exec) => {
      const t = 'invoice_items';
      const cols: Array<[string, string]> = [
        ['raw_quantity', 'DOUBLE NULL'],
        ['raw_unit', 'VARCHAR(32) NULL'],
        ['raw_price', 'DOUBLE NULL'],
        ['raw_total', 'DOUBLE NULL'],
        ['conv_factor', 'DOUBLE NULL'],
        ['conv_note', 'VARCHAR(255) NULL'],
        ['conv_source', 'VARCHAR(16) NULL'],
        ['qty_flag', 'VARCHAR(24) NULL'],
        ['qty_flag_note', 'VARCHAR(255) NULL'],
      ];
      for (const [c, def] of cols) {
        if (!(await hasColumn(exec, t, c))) await exec.query(`ALTER TABLE ${t} ADD COLUMN ${c} ${def}`);
      }
      await exec.query(`UPDATE ${t}
        SET raw_quantity = quantity, raw_unit = unit, raw_price = price, raw_total = total,
            conv_source = 'legacy_stored'
        WHERE conv_source IS NULL`);
    },
  },
  {
    version: 68,
    name: 'item_unit_rules — правила пересчёта единиц «поставщик + товар»',
    // «1 шт «Батон 0,4 кг» у поставщика X = 0,4 кг». supplier_key '' — правило
    // для товара у любого поставщика; raw_unit '' — для любой единицы накладной.
    // Пустые строки, а не NULL: MySQL/MariaDB не схлопывают NULL в UNIQUE.
    detect: (exec) => hasTable(exec, 'item_unit_rules'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS item_unit_rules (
          id             INT AUTO_INCREMENT PRIMARY KEY,
          owner_user_id  INT NOT NULL,
          supplier_key   VARCHAR(64) NOT NULL DEFAULT '',
          name_key       VARCHAR(191) NOT NULL,
          raw_unit       VARCHAR(32) NOT NULL DEFAULT '',
          target_unit    VARCHAR(32) NOT NULL,
          factor         DOUBLE NOT NULL,
          source         VARCHAR(16) NOT NULL,
          note           VARCHAR(255) NULL,
          active         TINYINT NOT NULL DEFAULT 1,
          times_used     INT NOT NULL DEFAULT 0,
          last_used_at   DATETIME NULL,
          created_by     INT NULL,
          created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_item_unit_rules (owner_user_id, supplier_key, name_key, raw_unit),
          INDEX idx_item_unit_rules_key (owner_user_id, name_key)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: 69,
    name: 'mapping_rejections — «не это»: отклонённые человеком позиции для товара',
    // Человек заменил или очистил сопоставление — запоминаем, что эта позиция
    // 1С для этого товара (name_key) НЕ подходит. До v2 тот же неверный
    // товар возвращался на следующей накладной.
    detect: (exec) => hasTable(exec, 'mapping_rejections'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS mapping_rejections (
          id             INT AUTO_INCREMENT PRIMARY KEY,
          owner_user_id  INT NOT NULL,
          name_key       VARCHAR(191) NOT NULL,
          onec_guid      VARCHAR(64) NOT NULL,
          scanned_name   VARCHAR(512) NULL,
          created_by     INT NULL,
          created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uq_mapping_rejections (owner_user_id, name_key, onec_guid)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: 70,
    name: 'rule_proposals — предложения правил из ночного разбора правок (самообучение)',
    // Ночной разбор (src/learning) не меняет правила сам — он предлагает, а
    // человек принимает или отклоняет на странице «Предложения правил».
    detect: (exec) => hasTable(exec, 'rule_proposals'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS rule_proposals (
          id             INT AUTO_INCREMENT PRIMARY KEY,
          owner_user_id  INT NOT NULL,
          kind           VARCHAR(24) NOT NULL,
          supplier_key   VARCHAR(64) NOT NULL DEFAULT '',
          name_key       VARCHAR(191) NOT NULL DEFAULT '',
          title          VARCHAR(512) NOT NULL,
          payload        MEDIUMTEXT NOT NULL,
          evidence       MEDIUMTEXT NULL,
          source         VARCHAR(8) NOT NULL,
          status         VARCHAR(12) NOT NULL DEFAULT 'pending',
          created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          decided_at     DATETIME NULL,
          decided_by     INT NULL,
          INDEX idx_rule_proposals_owner (owner_user_id, status, id),
          INDEX idx_rule_proposals_key (owner_user_id, kind, supplier_key, name_key)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: 71,
    name: 'эталоны: invoices.golden/golden_at + golden_runs',
    // п.17 пакета v2. Проверенную накладную отмечают «⭐ Эталон»: её фото не
    // удаляет очистка через 90 дней, а админ может заново распознать эталоны
    // текущей моделью/промптом и сравнить номер, дату, сумму, НДС, ИНН и строки
    // с сохранёнными (src/golden/*). В накладные прогон НЕ пишет — только в
    // golden_runs. summary/results — JSON в MEDIUMTEXT (прод — MariaDB 10.11:
    // без JSON-типа и без DEFAULT у TEXT).
    // Номера 63–70 зарезервированы под задачи 2–18 плана v2 — не перенумеровывать.
    detect: async (exec) =>
      (await hasColumn(exec, 'invoices', 'golden'))
      && (await hasColumn(exec, 'invoices', 'golden_at'))
      && (await hasTable(exec, 'golden_runs')),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoices', 'golden'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN golden TINYINT(1) NOT NULL DEFAULT 0`);
      }
      if (!(await hasColumn(exec, 'invoices', 'golden_at'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN golden_at DATETIME NULL`);
      }
      await exec.query(`
        CREATE TABLE IF NOT EXISTS golden_runs (
          id             INT AUTO_INCREMENT PRIMARY KEY,
          owner_user_id  INT NULL,
          started_by     INT NULL,
          started_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          finished_at    DATETIME NULL,
          status         VARCHAR(16) NOT NULL DEFAULT 'running',
          model          VARCHAR(64) NULL,
          summary        MEDIUMTEXT NULL,
          results        MEDIUMTEXT NULL,
          INDEX idx_golden_runs_owner (owner_user_id, id),
          INDEX idx_golden_runs_status (status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: 72,
    name: 'new_item_requests — «Создать в 1С»: новые позиции с именем, единицей и группой',
    // п.12 пакета v2. До v2 строка без позиции 1С уходила в 1С, и модуль
    // создавал Номенклатуру по mapped_name ВСЕГДА с единицей «кг». Теперь
    // человек на странице «Новые товары» либо сопоставляет группу строк
    // (name_key) с существующей позицией, либо просит 1С создать позицию с
    // нужными названием/единицей/группой: заявка уходит в /pending как
    // item.new_item. status: pending (попросили, в справочнике ещё нет) →
    // created (позиция появилась после выгрузки каталога, onec_guid связан) |
    // cancelled. name_key — itemNameKey(original_name), обрезанный до 191.
    detect: (exec) => hasTable(exec, 'new_item_requests'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS new_item_requests (
          id             INT AUTO_INCREMENT PRIMARY KEY,
          owner_user_id  INT NOT NULL,
          name_key       VARCHAR(191) NOT NULL,
          name           VARCHAR(512) NOT NULL,
          unit           VARCHAR(32) NOT NULL,
          parent_guid    VARCHAR(64) NULL,
          status         VARCHAR(12) NOT NULL DEFAULT 'pending',
          onec_guid      VARCHAR(64) NULL,
          created_by     INT NULL,
          created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_new_item_requests (owner_user_id, name_key),
          INDEX idx_new_item_requests_status (owner_user_id, status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: 73,
    name: 'ocr_correction_cards: правила единицы для товара — под своим именем поля (безопасный откат кода)',
    // Код до v2 применял ЛЮБУЮ строку field_name='item_unit' ко всем строкам
    // поставщика. После миграции 66 такие строки бывают двух видов: для товара
    // (item_key <> '') и выключенные «общие» (active = 0). Старый код не знает
    // ни item_key, ни active — при откате кода он снова испортил бы единицы.
    // Переименовываем: для товара → 'item_unit_item' (его читает v2), общие
    // выключенные → 'item_unit_off' (не читает никто, лежат для истории).
    detect: async (exec) => {
      const [rows] = await exec.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ocr_correction_cards WHERE field_name = 'item_unit'`);
      return Number(rows[0]?.n ?? 0) === 0;
    },
    run: async (exec) => {
      await exec.query(`UPDATE ocr_correction_cards SET field_name = 'item_unit_item' WHERE field_name = 'item_unit' AND item_key <> ''`);
      await exec.query(`UPDATE ocr_correction_cards SET field_name = 'item_unit_off', active = 0 WHERE field_name = 'item_unit' AND item_key = ''`);
    },
  },
  {
    version: 74,
    name: 'Сбер: секрет приложения в БД (бессрочный), срок и ошибки обновления токенов, банковский статус платёжек',
    // Авторизация Сбера без ежемесячной ручной вставки ключа
    // (docs/superpowers/specs/2026-09-29-queue-sber-analytics-design.md):
    //  • sber_app — client_secret приложения, зашифрованный (AES-256-GCM),
    //    со сроком (40 дней) или признаком «бессрочный»;
    //  • sber_connections — когда получен refresh (живёт 180 дней с последнего
    //    использования), последнее обновление и его ошибка, источник пары;
    //  • sber_payments — банковский статус платёжки (IMPLEMENTED, REFUSEDBYBANK…).
    detect: async (exec) =>
      (await hasTable(exec, 'sber_app'))
      && (await hasColumn(exec, 'sber_connections', 'last_refresh_error'))
      && (await hasColumn(exec, 'sber_payments', 'bank_status')),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS sber_app (
          id                 INT AUTO_INCREMENT PRIMARY KEY,
          client_id          VARCHAR(64) NOT NULL,
          client_secret_enc  MEDIUMTEXT NULL,
          secret_set_at      DATETIME NULL,
          secret_expires_at  DATETIME NULL,
          secret_perpetual   TINYINT NOT NULL DEFAULT 0,
          last_error         VARCHAR(500) NULL,
          updated_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uq_sber_app_client (client_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      const c = 'sber_connections';
      if (!(await hasColumn(exec, c, 'token_source'))) await exec.query(`ALTER TABLE ${c} ADD COLUMN token_source VARCHAR(16) NULL`);
      if (!(await hasColumn(exec, c, 'refresh_obtained_at'))) await exec.query(`ALTER TABLE ${c} ADD COLUMN refresh_obtained_at DATETIME NULL`);
      if (!(await hasColumn(exec, c, 'last_refresh_at'))) await exec.query(`ALTER TABLE ${c} ADD COLUMN last_refresh_at DATETIME NULL`);
      if (!(await hasColumn(exec, c, 'last_refresh_error'))) await exec.query(`ALTER TABLE ${c} ADD COLUMN last_refresh_error VARCHAR(500) NULL`);
      const p = 'sber_payments';
      if (!(await hasColumn(exec, p, 'bank_status'))) await exec.query(`ALTER TABLE ${p} ADD COLUMN bank_status VARCHAR(32) NULL`);
      if (!(await hasColumn(exec, p, 'bank_status_at'))) await exec.query(`ALTER TABLE ${p} ADD COLUMN bank_status_at DATETIME NULL`);
      if (!(await hasColumn(exec, p, 'bank_comment'))) await exec.query(`ALTER TABLE ${p} ADD COLUMN bank_comment VARCHAR(1000) NULL`);
      if (!(await hasColumn(exec, p, 'status_checked_at'))) await exec.query(`ALTER TABLE ${p} ADD COLUMN status_checked_at DATETIME NULL`);
    },
  },
  {
    version: 75,
    name: 'owner_alerts — когда владельцу последний раз отправлено служебное оповещение (не спамить)',
    // «В 1С ничего не уходит 7 дней», «Сбер: не удалось обновить токен» и т.п.
    // шлются не чаще заданного интервала; здесь — время последней отправки.
    detect: (exec) => hasTable(exec, 'owner_alerts'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS owner_alerts (
          owner_user_id  INT NOT NULL,
          kind           VARCHAR(32) NOT NULL,
          last_sent_at   DATETIME NOT NULL,
          detail         VARCHAR(500) NULL,
          PRIMARY KEY (owner_user_id, kind)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: 76,
    name: 'queue_reocr_results — перераспознавание очереди в 1С: предложенные строки и что они заменили',
    // «Очередь в 1С» (агент A, дизайн 2026-09-29). Фото неотправленной
    // накладной заново распознаётся текущим движком; результат — ПРЕДЛОЖЕННЫЕ
    // строки (proposed), шапку накладной он не трогает никогда. Строки
    // заменяются только по кнопке человека; тогда в replaced ложатся прежние
    // строки (рычаг отката). Одна строка на прогон накладной (история не
    // затирается), актуальная — с наибольшим id. JSON — в MEDIUMTEXT без
    // DEFAULT (прод — MariaDB 10.11, локально — MySQL 9.6).
    // Номера 74–75 — основная сессия, 77–78 — агенты B и C.
    detect: (exec) => hasTable(exec, 'queue_reocr_results'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS queue_reocr_results (
          id                 INT AUTO_INCREMENT PRIMARY KEY,
          owner_user_id      INT NOT NULL,
          invoice_id         INT NOT NULL,
          status             VARCHAR(16) NOT NULL,
          model              VARCHAR(64) NULL,
          pages              INT NULL,
          lines_fingerprint  VARCHAR(64) NULL,
          summary            MEDIUMTEXT NULL,
          header_diff        MEDIUMTEXT NULL,
          proposed           MEDIUMTEXT NULL,
          replaced           MEDIUMTEXT NULL,
          error              VARCHAR(500) NULL,
          started_by         INT NULL,
          started_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          finished_at        DATETIME NULL,
          applied_at         DATETIME NULL,
          applied_by         INT NULL,
          INDEX idx_queue_reocr_owner (owner_user_id, invoice_id, id),
          INDEX idx_queue_reocr_invoice (invoice_id, id),
          CONSTRAINT fk_queue_reocr_invoice FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: 78,
    name: 'owner_digest_sends — еженедельные сводки владельцу: одна на компанию за неделю',
    // «Подорожания за неделю» (аналитика, п.11; src/notifications/priceDigest.ts).
    // Строка ставится ДО отправки (INSERT IGNORE по первичному ключу) — повторный
    // запуск крона (рестарт, второй процесс) сводку не повторит. period_key —
    // ISO-неделя «2026-W40». Номера 74–77 заняты параллельными ветками.
    detect: (exec) => hasTable(exec, 'owner_digest_sends'),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS owner_digest_sends (
          owner_user_id  INT NOT NULL,
          kind           VARCHAR(32) NOT NULL,
          period_key     VARCHAR(16) NOT NULL,
          items          INT NOT NULL DEFAULT 0,
          created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (owner_user_id, kind, period_key)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: 79,
    name: 'invoices: дубликат по хешу файла — внутри компании (UNIQUE owner_user_id + file_hash)',
    // Уникальность file_hash была по всей базе: одинаковый файл второй компании
    // «находил» накладную первой — у второй загрузка молча пропадала, а чужую
    // накладную она открыть не может (правило 19). Сначала новый индекс (данные
    // уже уникальны по хешу — значит, и по паре), потом снимаем старый.
    // Строки без владельца (NULL) индекс не ограничивает — их ловит проверка
    // в processFile до вставки.
    detect: async (exec) =>
      (await hasIndex(exec, 'invoices', 'idx_invoices_owner_file_hash'))
      && !(await hasIndex(exec, 'invoices', 'idx_invoices_file_hash_unique')),
    run: async (exec) => {
      if (!(await hasIndex(exec, 'invoices', 'idx_invoices_owner_file_hash'))) {
        await exec.query(`CREATE UNIQUE INDEX idx_invoices_owner_file_hash ON invoices(owner_user_id, file_hash)`);
      }
      if (await hasIndex(exec, 'invoices', 'idx_invoices_file_hash_unique')) {
        await exec.query(`DROP INDEX idx_invoices_file_hash_unique ON invoices`);
      }
    },
  },
  {
    version: 80,
    name: 'invoice_source_regions: source coordinates for review workspace',
    detect: (exec) => hasTable(exec, 'invoice_source_regions'),
    run: async (exec) => {
      await exec.query(`CREATE TABLE IF NOT EXISTS invoice_source_regions (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        invoice_id INT NOT NULL,
        filename VARCHAR(512) NOT NULL,
        target_key VARCHAR(80) NOT NULL,
        x DOUBLE NOT NULL, y DOUBLE NOT NULL, width DOUBLE NOT NULL, height DOUBLE NOT NULL,
        printed_text VARCHAR(500) NULL,
        origin VARCHAR(16) NOT NULL,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_source_region (invoice_id, filename, target_key),
        CONSTRAINT fk_source_invoice FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    },
  },
  {
    version: 81,
    name: 'analyzer_config.gpt_model — модель для режима распознавания gpt (шлюз ProjectsFlow)',
    // NULL — модель по умолчанию из кода (DEFAULT_GPT_MODEL в src/ocr/gptVision.ts).
    detect: (exec) => hasColumn(exec, 'analyzer_config', 'gpt_model'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'analyzer_config', 'gpt_model'))) {
        await exec.query(`ALTER TABLE analyzer_config ADD COLUMN gpt_model VARCHAR(64) NULL`);
      }
    },
  },
  {
    version: 82,
    name: 'chatgpt_connection + chatgpt_device_login — своё подключение подписки ChatGPT по коду',
    // Одно подключение на платформу (id = 1), как analyzer_config. Токены — зашифрованы
    // (sealSecret, purpose 'chatgpt-oauth'). Времена, по которым принимаются решения
    // (срок access-токена, лимит, срок кода), — BIGINT мс эпохи: база прода живёт по МСК,
    // а DATETIME без зоны уже путал сроки токенов Сбера (правило 29).
    // version — оптимистичная блокировка: refresh-токен одноразовый, два обновления
    // подряд выбили бы сессию.
    detect: async (exec) => (await hasTable(exec, 'chatgpt_connection')) && (await hasTable(exec, 'chatgpt_device_login')),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS chatgpt_connection (
          id                  TINYINT       NOT NULL PRIMARY KEY,
          status              VARCHAR(32)   NOT NULL DEFAULT 'active',
          account_id          VARCHAR(128)  NULL,
          account_email       VARCHAR(255)  NULL,
          plan_type           VARCHAR(64)   NULL,
          access_token        TEXT          NOT NULL,
          refresh_token       TEXT          NULL,
          id_token            TEXT          NULL,
          access_expires_ms   BIGINT        NULL,
          last_refresh_ms     BIGINT        NULL,
          rate_limited_until_ms BIGINT      NULL,
          last_used_ms        BIGINT        NULL,
          last_error          VARCHAR(500)  NULL,
          version             INT UNSIGNED  NOT NULL DEFAULT 0,
          created_by          INT           NULL,
          created_at          DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at          DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await exec.query(`
        CREATE TABLE IF NOT EXISTS chatgpt_device_login (
          id                TINYINT       NOT NULL PRIMARY KEY,
          user_code         VARCHAR(32)   NOT NULL,
          device_auth_id    VARCHAR(255)  NOT NULL,
          verification_url  VARCHAR(255)  NOT NULL,
          interval_sec      INT           NOT NULL DEFAULT 5,
          expires_ms        BIGINT        NOT NULL,
          created_by        INT           NULL,
          created_at        DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: 83,
    name: 'users.units_all_kg — «всё в кг» как настройка компании, а не платформы',
    // У каждой компании своя база 1С (2026-10-07: основная — всё в кг, «Я Так Ем» —
    // как в своей 1С). По умолчанию 0 — единицы своей 1С; админская компания, для
    // которой правило и принималось, получает 1 при первом применении.
    detect: (exec) => hasColumn(exec, 'users', 'units_all_kg'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'users', 'units_all_kg'))) {
        await exec.query(`ALTER TABLE users ADD COLUMN units_all_kg TINYINT(1) NOT NULL DEFAULT 0`);
        await exec.query(`UPDATE users SET units_all_kg = 1 WHERE role = 'admin'`);
      }
    },
  },
  {
    version: 84,
    name: 'integration_events.owner_user_id — журнал интеграций своей компании',
    // Журнал был только у админа и общий на платформу: пользователь компании
    // видел «Ошибка загрузки журнала» (403) и думал, что накладные не доходят до
    // 1С. Владелец события — компания накладной или подключения 1С; старые
    // события с накладной получают владельца из invoices, прочие остаются NULL
    // (их видит только админ).
    detect: (exec) => hasColumn(exec, 'integration_events', 'owner_user_id'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'integration_events', 'owner_user_id'))) {
        await exec.query(`ALTER TABLE integration_events ADD COLUMN owner_user_id INT NULL, ADD INDEX idx_integration_events_owner_ts (owner_user_id, ts)`);
      }
      await exec.query(`
        UPDATE integration_events e JOIN invoices i ON i.id = e.invoice_id
        SET e.owner_user_id = i.owner_user_id
        WHERE e.owner_user_id IS NULL AND e.invoice_id IS NOT NULL
      `);
    },
  },
  {
    version: 85,
    name: 'invoices.pages_confirmed — «все страницы на месте» снимает проверку полноты',
    // Проверка полноты по сквозной нумерации строк закрывает отправку в 1С. Номер
    // строки может быть прочитан неверно или напечатан с пропуском — тогда человек
    // сверяет бумагу и подтверждает, что страниц больше нет (в журнале правок).
    detect: (exec) => hasColumn(exec, 'invoices', 'pages_confirmed'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoices', 'pages_confirmed'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN pages_confirmed TINYINT(1) NOT NULL DEFAULT 0`);
      }
    },
  },
  {
    version: 86,
    name: 'invoice_items.mapping_reason — объяснение выбора позиции 1С',
    detect: (exec) => hasColumn(exec, 'invoice_items', 'mapping_reason'),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'invoice_items', 'mapping_reason'))) {
        await exec.query('ALTER TABLE invoice_items ADD COLUMN mapping_reason TEXT NULL');
      }
    },
  },
  {
    version: 87,
    name: 'invoice_items: ручное подтверждение количества и единицы строки',
    detect: async (exec) => (await hasColumn(exec, 'invoice_items', 'qty_confirmed'))
      && (await hasColumn(exec, 'invoice_items', 'qty_confirmed_at'))
      && (await hasColumn(exec, 'invoice_items', 'qty_confirmed_by')),
    run: async (exec) => {
      for (const [name, type] of [['qty_confirmed', 'TINYINT(1) NOT NULL DEFAULT 0'], ['qty_confirmed_at', 'DATETIME NULL'], ['qty_confirmed_by', 'INT NULL']]) {
        if (!(await hasColumn(exec, 'invoice_items', name))) await exec.query(`ALTER TABLE invoice_items ADD COLUMN ${name} ${type}`);
      }
    },
  },
  {
    version: 88,
    name: 'Цена расходной единицы: подтверждённые формулы и просмотренные расчёты',
    detect: async (exec) => (await hasTable(exec, 'item_cost_rules')) && (await hasTable(exec, 'item_cost_decisions')),
    run: async (exec) => {
      await exec.query(`CREATE TABLE IF NOT EXISTS item_cost_rules (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        owner_user_id INT NOT NULL,
        supplier_key VARCHAR(64) NOT NULL,
        name_key CHAR(64) NOT NULL,
        raw_unit VARCHAR(32) NOT NULL,
        scanned_name TEXT NOT NULL,
        units_per_pack BIGINT NOT NULL,
        unit_kind VARCHAR(16) NOT NULL,
        active TINYINT(1) NOT NULL DEFAULT 1,
        created_by INT NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_item_cost_rule (owner_user_id, supplier_key, name_key, raw_unit),
        INDEX idx_item_cost_owner (owner_user_id, active)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await exec.query(`CREATE TABLE IF NOT EXISTS item_cost_decisions (
        owner_user_id INT NOT NULL,
        item_id INT NOT NULL,
        fingerprint CHAR(64) NOT NULL,
        action VARCHAR(16) NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (owner_user_id, item_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    },
  },
  {
    version: 89,
    name: 'pd_consents — согласия на обработку персональных данных',
    // 152-ФЗ, ст. 9 ч. 3: доказать получение согласия обязан оператор. Форма
    // регистрации отмечает его галочкой; здесь — когда, на какую редакцию
    // текста /consent, с какого адреса и браузера оно дано.
    detect: (exec) => hasTable(exec, 'pd_consents'),
    run: async (exec) => {
      await exec.query(`CREATE TABLE IF NOT EXISTS pd_consents (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        user_id INT NULL,
        email VARCHAR(255) NOT NULL,
        document VARCHAR(32) NOT NULL,
        version VARCHAR(32) NOT NULL,
        ip VARCHAR(64) NULL,
        user_agent VARCHAR(512) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_pd_consents_user (user_id),
        INDEX idx_pd_consents_email (email)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    },
  },
  {
    version: 90,
    name: 'Durable recognition queue: leases, unlimited retries and upload receipts',
    detect: async exec => (await hasTable(exec, 'recognition_jobs')) && (await hasTable(exec, 'recognition_worker_lease')),
    run: async exec => {
      await exec.query(`CREATE TABLE IF NOT EXISTS recognition_jobs (
        id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        owner_user_id INT NOT NULL,
        file_name TEXT NOT NULL,
        file_path TEXT NOT NULL,
        file_hash CHAR(64) NOT NULL,
        original_name VARCHAR(500) NOT NULL,
        source VARCHAR(32) NOT NULL DEFAULT 'web',
        user_agent VARCHAR(512) NULL,
        force_engine VARCHAR(32) NULL,
        invoice_id INT NULL,
        state VARCHAR(16) NOT NULL DEFAULT 'queued',
        attempts INT NOT NULL DEFAULT 0,
        next_attempt_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_error TEXT NULL,
        lease_token CHAR(36) NULL,
        lease_expires_at DATETIME NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        completed_at DATETIME NULL,
        UNIQUE KEY uq_recognition_content (owner_user_id, file_hash),
        INDEX idx_recognition_due (state, next_attempt_at),
        INDEX idx_recognition_owner (owner_user_id, state, id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await exec.query(`CREATE TABLE IF NOT EXISTS recognition_worker_lease (
        id INT PRIMARY KEY, token CHAR(36) NULL, expires_at DATETIME NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await exec.query('INSERT IGNORE INTO recognition_worker_lease (id) VALUES (1)');
    },
  },
  {
    version: 91,
    name: 'users: суперадмин, управление доступом и тарифными планами',
    detect: async (exec) =>
      (await hasColumn(exec, 'users', 'is_superadmin'))
      && (await hasColumn(exec, 'users', 'is_blocked'))
      && (await hasColumn(exec, 'users', 'tariff_plan'))
      && (await hasColumn(exec, 'users', 'tariff_limit'))
      && (await hasColumn(exec, 'users', 'tariff_expires_at'))
      && (await hasColumn(exec, 'users', 'company_name')),
    run: async (exec) => {
      const cols: Array<[string, string]> = [
        ['is_superadmin', 'TINYINT(1) NOT NULL DEFAULT 0'],
        ['is_blocked', 'TINYINT(1) NOT NULL DEFAULT 0'],
        ['tariff_plan', "VARCHAR(32) NOT NULL DEFAULT 'beta'"],
        ['tariff_limit', 'INT NULL'],
        ['tariff_expires_at', 'DATETIME NULL'],
        ['company_name', 'VARCHAR(255) NULL'],
      ];
      for (const [name, def] of cols) {
        if (!(await hasColumn(exec, 'users', name))) {
          await exec.query(`ALTER TABLE users ADD COLUMN ${name} ${def}`);
        }
      }
      await exec.query(
        `UPDATE users
            SET role = 'admin',
                is_superadmin = 1
          WHERE username = 'admin'
             OR email = 'admin@scanflow.ru'
             OR username = 'admin@scanflow.ru'`
      );
    },
  },
  {
    version: 92,
    name: 'backfill unflagged multi-page and re-uploaded duplicate invoices',
    detect: async () => false,
    run: async (exec) => {
      await exec.query(`
        UPDATE invoices dup
          JOIN invoices orig
            ON orig.id <> dup.id
           AND orig.owner_user_id <=> dup.owner_user_id
           AND orig.duplicate_of IS NULL
           AND orig.status NOT IN ('duplicate', 'error', 'failed')
           AND TRIM(orig.invoice_number) = TRIM(dup.invoice_number)
           AND orig.invoice_date = dup.invoice_date
           AND (
             (COALESCE(TRIM(dup.supplier_inn), '') <> '' AND orig.supplier_inn = dup.supplier_inn)
             OR (COALESCE(TRIM(dup.supplier), '') <> '' AND orig.supplier = dup.supplier)
           )
           AND (
             ABS(COALESCE(dup.total_sum, 0) - COALESCE(orig.total_sum, 0)) <= 1
             OR orig.status = 'sent_to_1c'
           )
           AND (orig.status = 'sent_to_1c' OR orig.id < dup.id)
           SET dup.duplicate_of = orig.id,
               dup.status = 'duplicate',
               dup.duplicate_score = CASE
                 WHEN ABS(COALESCE(dup.total_sum, 0) - COALESCE(orig.total_sum, 0)) <= 1 THEN 0.95
                 ELSE 0.90
               END,
               dup.duplicate_reasons = CASE
                 WHEN ABS(COALESCE(dup.total_sum, 0) - COALESCE(orig.total_sum, 0)) <= 1
                   THEN '["Совпадает номер","Совпадает поставщик","Совпадает дата","Совпадает сумма"]'
                 ELSE '["Совпадает номер","Совпадает поставщик","Совпадает дата","Оригинал уже отправлен в 1С"]'
               END
         WHERE dup.status = 'processed'
           AND dup.duplicate_of IS NULL
           AND COALESCE(TRIM(dup.invoice_number), '') <> ''
           AND dup.invoice_date IS NOT NULL
      `);
    },
  },
  {
    version: 93,
    name: 'per-company product assistant connections',
    detect: exec => hasTable(exec, 'product_assistant_connections'),
    run: async exec => {
      await exec.query(`CREATE TABLE IF NOT EXISTS product_assistant_connections (
        owner_user_id INT NOT NULL PRIMARY KEY,
        label VARCHAR(80) NOT NULL,
        api_base_url VARCHAR(500) NOT NULL,
        api_token_enc TEXT NOT NULL,
        enabled TINYINT(1) NOT NULL DEFAULT 0,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    },
  },
  {
    // Уведомления на телефон (Web Push, мобильное приложение /m/ — правило 48):
    // подписки устройств и ключ VAPID сервера (закрытая часть — зашифрована от
    // JWT_SECRET). Адрес подписки длинный, уникальность — по его SHA-256.
    version: 94,
    name: 'web push subscriptions and VAPID key',
    detect: async exec => (await hasTable(exec, 'push_subscriptions')) && (await hasTable(exec, 'push_vapid_keys')),
    run: async exec => {
      await exec.query(`CREATE TABLE IF NOT EXISTS push_subscriptions (
        id INT AUTO_INCREMENT PRIMARY KEY,
        owner_user_id INT NOT NULL,
        endpoint_hash CHAR(64) NOT NULL,
        endpoint TEXT NOT NULL,
        p256dh VARCHAR(255) NOT NULL,
        auth VARCHAR(255) NOT NULL,
        user_agent VARCHAR(512) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_success_at DATETIME NULL,
        UNIQUE KEY uq_push_endpoint (endpoint_hash),
        KEY idx_push_owner (owner_user_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await exec.query(`CREATE TABLE IF NOT EXISTS push_vapid_keys (
        id TINYINT NOT NULL PRIMARY KEY,
        public_key VARCHAR(255) NOT NULL,
        private_key_enc TEXT NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    },
  },
  {
    // Корзина (2026-11-17): удалённая пользователем накладная 30 дней хранится снимком —
    // строка накладной, строки товаров и снимки шапки в JSON; фото не удаляются до очистки.
    version: 95,
    name: 'deleted_invoices trash',
    detect: exec => hasTable(exec, 'deleted_invoices'),
    run: async exec => {
      await exec.query(`CREATE TABLE IF NOT EXISTS deleted_invoices (
        id INT AUTO_INCREMENT PRIMARY KEY,
        invoice_id INT NOT NULL,
        owner_user_id INT NULL,
        invoice_number VARCHAR(255) NULL,
        supplier VARCHAR(500) NULL,
        total_sum DECIMAL(15,2) NULL,
        file_name TEXT NULL,
        invoice_json MEDIUMTEXT NOT NULL,
        items_json MEDIUMTEXT NOT NULL,
        snapshots_json MEDIUMTEXT NULL,
        deleted_by INT NULL,
        reason VARCHAR(64) NULL,
        deleted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_deleted_owner (owner_user_id, deleted_at),
        KEY idx_deleted_invoice (invoice_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    },
  },
  {
    // Заметки к накладной (2026-11-17): кто, когда, текст. В корзину уходят вместе с накладной.
    version: 96,
    name: 'invoice_comments + deleted_invoices.comments_json',
    detect: async exec => (await hasTable(exec, 'invoice_comments')) && (await hasColumn(exec, 'deleted_invoices', 'comments_json')),
    run: async exec => {
      await exec.query(`CREATE TABLE IF NOT EXISTS invoice_comments (
        id INT AUTO_INCREMENT PRIMARY KEY,
        invoice_id INT NOT NULL,
        owner_user_id INT NULL,
        user_id INT NULL,
        author VARCHAR(255) NULL,
        body TEXT NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_comments_invoice (invoice_id, id),
        CONSTRAINT fk_comments_invoice FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      if (!(await hasColumn(exec, 'deleted_invoices', 'comments_json'))) {
        await exec.query('ALTER TABLE deleted_invoices ADD COLUMN comments_json MEDIUMTEXT NULL');
      }
    },
  },
  {
    version: 97,
    name: 'users.phone_login_token',
    detect: async exec => (await hasColumn(exec, 'users', 'phone_login_expires_at'))
      && (await hasIndex(exec, 'users', 'uq_users_phone_login_hash')),
    run: async exec => {
      if (!(await hasColumn(exec, 'users', 'phone_login_hash'))) {
        await exec.query('ALTER TABLE users ADD COLUMN phone_login_hash BINARY(32) NULL');
      }
      if (!(await hasColumn(exec, 'users', 'phone_login_expires_at'))) {
        await exec.query('ALTER TABLE users ADD COLUMN phone_login_expires_at DATETIME NULL');
      }
      if (!(await hasIndex(exec, 'users', 'uq_users_phone_login_hash'))) {
        await exec.query('ALTER TABLE users ADD UNIQUE KEY uq_users_phone_login_hash (phone_login_hash)');
      }
    },
  },
  {
    version: 98,
    name: 'Сбер: клиентский TLS-сертификат в sber_app — загрузка из кабинета и срок действия',
    // Сертификат Sber API живёт 12 месяцев и продлевается только выпуском нового
    // в личном кабинете (docs/superpowers/specs/2026-11-05-sber-tls-cert-design.md).
    // Файл .p12 (base64) и пароль — зашифрованы sealSecret, срок — UTC.
    detect: async (exec) =>
      (await hasColumn(exec, 'sber_app', 'tls_pfx_enc'))
      && (await hasColumn(exec, 'sber_app', 'tls_set_at')),
    run: async (exec) => {
      const t = 'sber_app';
      if (!(await hasColumn(exec, t, 'tls_pfx_enc'))) await exec.query(`ALTER TABLE ${t} ADD COLUMN tls_pfx_enc MEDIUMTEXT NULL`);
      if (!(await hasColumn(exec, t, 'tls_pass_enc'))) await exec.query(`ALTER TABLE ${t} ADD COLUMN tls_pass_enc TEXT NULL`);
      if (!(await hasColumn(exec, t, 'tls_valid_to'))) await exec.query(`ALTER TABLE ${t} ADD COLUMN tls_valid_to DATETIME NULL`);
      if (!(await hasColumn(exec, t, 'tls_subject'))) await exec.query(`ALTER TABLE ${t} ADD COLUMN tls_subject VARCHAR(255) NULL`);
      if (!(await hasColumn(exec, t, 'tls_set_at'))) await exec.query(`ALTER TABLE ${t} ADD COLUMN tls_set_at DATETIME NULL`);
    },
  },
  {
    // Владение почтой: email_verified_at ставится, когда использована ссылка из письма
    // (вход или восстановление). pending_password_hash — пароль из письма
    // восстановления: вступает в силу только после перехода по ссылке.
    version: 99,
    name: 'users: email_verified_at и отложенный пароль восстановления',
    detect: async (exec) =>
      (await hasColumn(exec, 'users', 'email_verified_at'))
      && (await hasColumn(exec, 'users', 'pending_password_hash')),
    run: async (exec) => {
      if (!(await hasColumn(exec, 'users', 'email_verified_at'))) {
        await exec.query(`ALTER TABLE users ADD COLUMN email_verified_at DATETIME NULL`);
      }
      if (!(await hasColumn(exec, 'users', 'pending_password_hash'))) {
        // Действующие аккаунты считаем подтверждёнными: первый вход по ссылке не должен
        // менять им ключ API (им пользуются 1С и камера). Правило — для новых.
        await exec.query(
          `UPDATE users SET email_verified_at = created_at WHERE email IS NOT NULL AND email_verified_at IS NULL`,
        );
        await exec.query(`ALTER TABLE users ADD COLUMN pending_password_hash VARCHAR(255) NULL`);
      }
    },
  },
  {
    // Сколько раз задание распознавания прерывалось падением процесса (аренда
    // истекла в состоянии processing) — «ядовитый» файл не держит очередь вечно.
    version: 100,
    name: 'recognition_jobs.interrupted_count',
    detect: exec => hasColumn(exec, 'recognition_jobs', 'interrupted_count'),
    run: async exec => {
      if (!(await hasColumn(exec, 'recognition_jobs', 'interrupted_count'))) {
        await exec.query(`ALTER TABLE recognition_jobs ADD COLUMN interrupted_count INT NOT NULL DEFAULT 0`);
      }
    },
  },
  {
    // Мультиязычность (по аналогии с WeSetup): переводы всех языков хранятся в БД
    // без JSON-файлов и папок маршрутов; настройки видимости, ночного и фонового
    // автоперевода — в platform_settings; история правок — в translation_audit_log;
    // личный язык и право переводчика — на users.
    version: 101,
    name: 'i18n: translation_overrides, platform_settings, translation_audit_log, users.locale/can_edit_translations',
    detect: async (exec) =>
      (await hasTable(exec, 'translation_overrides'))
      && (await hasTable(exec, 'platform_settings'))
      && (await hasTable(exec, 'translation_audit_log'))
      && (await hasColumn(exec, 'users', 'locale'))
      && (await hasColumn(exec, 'users', 'can_edit_translations')),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS translation_overrides (
          id             INT AUTO_INCREMENT PRIMARY KEY,
          locale         VARCHAR(16) NOT NULL,
          msg_key        VARCHAR(191) NOT NULL,
          value          MEDIUMTEXT NOT NULL,
          source_ru      MEDIUMTEXT NULL,
          updated_by_id  INT NULL,
          created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_translation_overrides_locale_key (locale, msg_key),
          KEY idx_translation_overrides_locale_updated (locale, updated_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await exec.query(`
        CREATE TABLE IF NOT EXISTS platform_settings (
          setting_key  VARCHAR(128) NOT NULL PRIMARY KEY,
          value        MEDIUMTEXT NOT NULL,
          updated_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await exec.query(`
        CREATE TABLE IF NOT EXISTS translation_audit_log (
          id          BIGINT AUTO_INCREMENT PRIMARY KEY,
          user_id     INT NULL,
          user_name   VARCHAR(128) NULL,
          action      VARCHAR(48) NOT NULL,
          entity_id   VARCHAR(255) NOT NULL,
          details     MEDIUMTEXT NULL,
          created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          KEY idx_translation_audit_entity (entity_id, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      if (!(await hasColumn(exec, 'users', 'locale'))) {
        await exec.query(`ALTER TABLE users ADD COLUMN locale VARCHAR(16) NULL`);
      }
      if (!(await hasColumn(exec, 'users', 'can_edit_translations'))) {
        await exec.query(`ALTER TABLE users ADD COLUMN can_edit_translations TINYINT(1) NOT NULL DEFAULT 0`);
      }
    },
  },
  {
    version: 102,
    name: 'i18n: translation_glossary & users.currency_pref',
    detect: async (exec) =>
      (await hasTable(exec, 'translation_glossary'))
      && (await hasColumn(exec, 'users', 'currency_pref')),
    run: async (exec) => {
      await exec.query(`
        CREATE TABLE IF NOT EXISTS translation_glossary (
          id               INT AUTO_INCREMENT PRIMARY KEY,
          term             VARCHAR(191) NOT NULL,
          do_not_translate TINYINT(1) NOT NULL DEFAULT 0,
          translations_json MEDIUMTEXT NOT NULL,
          note             VARCHAR(512) NULL,
          updated_by_id    INT NULL,
          updated_by_name  VARCHAR(128) NULL,
          created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_translation_glossary_term (term)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      if (!(await hasColumn(exec, 'users', 'currency_pref'))) {
        await exec.query(`ALTER TABLE users ADD COLUMN currency_pref VARCHAR(16) NULL`);
      }
    },
  },
  {
    version: 103,
    name: 'invoices.supplier_bank_name',
    detect: exec => hasColumn(exec, 'invoices', 'supplier_bank_name'),
    run: async exec => {
      if (!(await hasColumn(exec, 'invoices', 'supplier_bank_name'))) {
        await exec.query(`ALTER TABLE invoices ADD COLUMN supplier_bank_name VARCHAR(512) NULL`);
      }
    },
  },
  {
    version: 104,
    name: 'supplier_cards: confirmed contract for payment purpose',
    detect: async exec => (await hasColumn(exec, 'supplier_cards', 'contract_number'))
      && (await hasColumn(exec, 'supplier_cards', 'contract_date')),
    run: async exec => {
      if (!(await hasColumn(exec, 'supplier_cards', 'contract_number'))) {
        await exec.query('ALTER TABLE supplier_cards ADD COLUMN contract_number VARCHAR(50) NULL');
      }
      if (!(await hasColumn(exec, 'supplier_cards', 'contract_date'))) {
        await exec.query('ALTER TABLE supplier_cards ADD COLUMN contract_date DATE NULL');
      }
    },
  },
  {
    version: 105,
    name: 'invoice_items.payment_group',
    detect: exec => hasColumn(exec, 'invoice_items', 'payment_group'),
    run: async exec => {
      if (!(await hasColumn(exec, 'invoice_items', 'payment_group'))) {
        await exec.query('ALTER TABLE invoice_items ADD COLUMN payment_group VARCHAR(64) NULL');
      }
    },
  },
  {
    version: 106,
    name: 'approval_requests.requested_amount — согласованный потолок суммы платежа',
    detect: exec => hasColumn(exec, 'approval_requests', 'requested_amount'),
    run: async exec => {
      if (!(await hasColumn(exec, 'approval_requests', 'requested_amount'))) {
        await exec.query('ALTER TABLE approval_requests ADD COLUMN requested_amount DECIMAL(14,2) NULL');
      }
    },
  },
  {
    version: 107,
    name: 'notification_sends.owner_user_id — пер-тенантный лимит уведомлений',
    detect: async exec =>
      (await hasColumn(exec, 'notification_sends', 'owner_user_id'))
      && (await hasIndex(exec, 'notification_sends', 'idx_notification_sends_owner_created')),
    run: async exec => {
      if (!(await hasColumn(exec, 'notification_sends', 'owner_user_id'))) {
        await exec.query('ALTER TABLE notification_sends ADD COLUMN owner_user_id INT NULL');
      }
      if (!(await hasIndex(exec, 'notification_sends', 'idx_notification_sends_owner_created'))) {
        await exec.query('CREATE INDEX idx_notification_sends_owner_created ON notification_sends (owner_user_id, created_at)');
      }
    },
  },
];

export async function runMigrations(pool: Pool): Promise<void> {
  logger.info('Running database migrations...');

  await pool.query(`
    CREATE TABLE IF NOT EXISTS migration_history (
      version     INT PRIMARY KEY,
      name        VARCHAR(255) NOT NULL,
      applied_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      duration_ms INT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  const [appliedRows] = await pool.query<RowDataPacket[]>('SELECT version FROM migration_history');
  const applied = new Set(appliedRows.map((r) => r.version as number));

  for (const mig of MIGRATIONS) {
    if (applied.has(mig.version)) continue;

    if (mig.detect && (await mig.detect(pool))) {
      await pool.query(
        'INSERT IGNORE INTO migration_history (version, name, applied_at, duration_ms) VALUES (?, ?, NOW(), 0)',
        [mig.version, mig.name]
      );
      logger.info('Migration already present, backfilled history', { version: mig.version, name: mig.name });
      continue;
    }

    const t0 = Date.now();
    logger.info('Applying migration', { version: mig.version, name: mig.name });
    try {
      // MySQL DDL is NOT transactional — each ALTER/CREATE auto-commits.
      // Migrations themselves are written to be idempotent (IF NOT EXISTS,
      // hasColumn/hasTable guards) so a partial failure can be safely retried.
      await mig.run(pool);
      await pool.query(
        'INSERT INTO migration_history (version, name, applied_at, duration_ms) VALUES (?, ?, NOW(), ?)',
        [mig.version, mig.name, Date.now() - t0]
      );
      logger.info('Migration applied', { version: mig.version, name: mig.name, durationMs: Date.now() - t0 });
    } catch (err) {
      logger.error('Migration failed', {
        version: mig.version,
        name: mig.name,
        error: (err as Error).message,
      });
      throw err;
    }
  }

  logger.info('Database migrations completed');
}
