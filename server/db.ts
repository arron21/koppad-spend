import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const requireModule = createRequire(import.meta.url);

export interface AsyncDbDriver {
  readonly backend: 'postgres' | 'sqlite' | 'ephemeral_json';
  initSchema(): Promise<void>;
  run(sql: string, params?: unknown[]): Promise<{ changes: number }>;
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export function getPostgresUrl(): string | null {
  const candidates = [
    process.env.DATABASE_URL,
    process.env.POSTGRES_URL,
    process.env.POSTGRES_PRISMA_URL,
    process.env.NEON_DATABASE_URL,
  ];
  for (const c of candidates) {
    if (c && c.trim()) return c.trim();
  }
  // Support custom-prefixed Vercel Storage integrations (e.g. KOPPAD_DATABASE_URL / KOPPAD_POSTGRES_URL)
  for (const [key, val] of Object.entries(process.env)) {
    if (
      val &&
      val.trim().startsWith('postgres') &&
      /(DATABASE_URL|POSTGRES_URL)$/i.test(key)
    ) {
      return val.trim();
    }
  }
  return null;
}

function toPgParams(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

class PostgresDriver implements AsyncDbDriver {
  public readonly backend = 'postgres' as const;
  private pool: pg.Pool;

  constructor(connectionString: string) {
    const isLocal =
      connectionString.includes('localhost') || connectionString.includes('127.0.0.1');
    this.pool = new pg.Pool({
      connectionString,
      max: 5,
      ssl: isLocal ? undefined : { rejectUnauthorized: false },
    });
  }

  public async initSchema(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL DEFAULT '',
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS user_settings (
        user_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (user_id, key)
      );

      CREATE TABLE IF NOT EXISTS user_daily_notes (
        user_id TEXT NOT NULL,
        date TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, date)
      );

      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL DEFAULT 'legacy',
        name TEXT NOT NULL,
        institution TEXT NOT NULL,
        mask TEXT DEFAULT '',
        type TEXT NOT NULL CHECK(type IN ('credit', 'debit')),
        source TEXT NOT NULL CHECK(source IN ('plaid', 'mock_plaid', 'csv', 'manual')),
        plaid_item_id TEXT,
        plaid_access_token TEXT,
        plaid_account_id TEXT,
        sync_cursor TEXT,
        last_synced_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS transactions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL DEFAULT 'legacy',
        account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
        account_label TEXT NOT NULL,
        card_type TEXT NOT NULL CHECK(card_type IN ('credit', 'debit', 'cash')),
        date TEXT NOT NULL,
        merchant TEXT NOT NULL,
        raw_description TEXT NOT NULL,
        amount DOUBLE PRECISION NOT NULL,
        category TEXT NOT NULL CHECK(category IN ('dining', 'shopping', 'groceries', 'home', 'self_care', 'bills', 'leisure')),
        fruit_alias TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('plaid', 'mock_plaid', 'csv', 'manual')),
        external_id TEXT,
        dedupe_hash TEXT NOT NULL UNIQUE,
        is_excluded INTEGER NOT NULL DEFAULT 0,
        exclude_reason TEXT,
        refund_status TEXT NOT NULL DEFAULT 'none',
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(date);
      CREATE INDEX IF NOT EXISTS idx_transactions_excluded ON transactions(is_excluded);
      CREATE INDEX IF NOT EXISTS idx_transactions_account ON transactions(account_id);

      CREATE TABLE IF NOT EXISTS daily_notes (
        date TEXT PRIMARY KEY,
        note TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_logs (
        id SERIAL PRIMARY KEY,
        user_id TEXT NOT NULL DEFAULT 'legacy',
        source TEXT NOT NULL,
        status TEXT NOT NULL,
        added_count INTEGER NOT NULL DEFAULT 0,
        skipped_count INTEGER NOT NULL DEFAULT 0,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS push_subscriptions (
        endpoint TEXT PRIMARY KEY,
        user_id TEXT NOT NULL DEFAULT 'legacy',
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        timezone TEXT NOT NULL DEFAULT 'America/Los_Angeles',
        user_agent TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
    `);

    // Zero-downtime column migrations for existing live Postgres databases
    await this.pool.query(`
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS refund_status TEXT NOT NULL DEFAULT 'none';
      ALTER TABLE accounts ADD COLUMN IF NOT EXISTS user_id TEXT NOT NULL DEFAULT 'legacy';
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS user_id TEXT NOT NULL DEFAULT 'legacy';
      ALTER TABLE sync_logs ADD COLUMN IF NOT EXISTS user_id TEXT NOT NULL DEFAULT 'legacy';
      ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS user_id TEXT NOT NULL DEFAULT 'legacy';

      CREATE INDEX IF NOT EXISTS idx_accounts_user ON accounts(user_id);
      CREATE INDEX IF NOT EXISTS idx_transactions_user_date ON transactions(user_id, date);
      CREATE INDEX IF NOT EXISTS idx_sync_logs_user ON sync_logs(user_id);
      CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subscriptions(user_id);
    `);

    // Upgrade existing live Postgres CHECK constraint to allow 'home' and 'self_care'
    await this.pool.query(`
      DO $$
      DECLARE
        con_name text;
      BEGIN
        FOR con_name IN
          SELECT c.conname
          FROM pg_constraint c
          JOIN pg_class t ON c.conrelid = t.oid
          WHERE t.relname = 'transactions'
            AND c.contype = 'c'
            AND pg_get_constraintdef(c.oid) ILIKE '%category%'
            AND pg_get_constraintdef(c.oid) NOT ILIKE '%self_care%'
        LOOP
          EXECUTE format('ALTER TABLE transactions DROP CONSTRAINT %I', con_name);
        END LOOP;
        IF NOT EXISTS (
          SELECT 1
          FROM pg_constraint c
          JOIN pg_class t ON c.conrelid = t.oid
          WHERE t.relname = 'transactions'
            AND c.contype = 'c'
            AND pg_get_constraintdef(c.oid) ILIKE '%self_care%'
        ) THEN
          ALTER TABLE transactions
            ADD CONSTRAINT transactions_category_check
            CHECK (category IN ('dining', 'shopping', 'groceries', 'home', 'self_care', 'bills', 'leisure'));
        END IF;
      END $$;
    `);
  }

  public async run(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    const res = await this.pool.query(toPgParams(sql), params);
    return { changes: res.rowCount ?? 0 };
  }

  public async get<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<T | undefined> {
    const res = await this.pool.query(toPgParams(sql), params);
    return (res.rows[0] as T | undefined) ?? undefined;
  }

  public async all<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<T[]> {
    const res = await this.pool.query(toPgParams(sql), params);
    return res.rows as T[];
  }
}

interface SyncStmt {
  run: (...params: unknown[]) => { changes: number };
  get: (...params: unknown[]) => unknown;
  all: (...params: unknown[]) => unknown[];
}

interface SyncSqliteLike {
  exec: (sql: string) => void;
  prepare: (sql: string) => SyncStmt;
}

class LocalSqliteDriver implements AsyncDbDriver {
  public readonly backend = 'sqlite' as const;
  private sqlite: SyncSqliteLike;

  constructor(sqlite: SyncSqliteLike) {
    this.sqlite = sqlite;
  }

  private ensureColumn(table: string, colName: string, definition: string): void {
    const cols = this.sqlite.prepare(`PRAGMA table_info('${table}')`).all() as Array<{
      name: string;
    }>;
    if (cols.length > 0 && !cols.some((c) => c.name === colName)) {
      this.sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${colName} ${definition}`);
    }
  }

  public async initSchema(): Promise<void> {
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL DEFAULT '',
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS user_settings (
        user_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (user_id, key)
      );

      CREATE TABLE IF NOT EXISTS user_daily_notes (
        user_id TEXT NOT NULL,
        date TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, date)
      );

      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL DEFAULT 'legacy',
        name TEXT NOT NULL,
        institution TEXT NOT NULL,
        mask TEXT DEFAULT '',
        type TEXT NOT NULL CHECK(type IN ('credit', 'debit')),
        source TEXT NOT NULL CHECK(source IN ('plaid', 'mock_plaid', 'csv', 'manual')),
        plaid_item_id TEXT,
        plaid_access_token TEXT,
        plaid_account_id TEXT,
        sync_cursor TEXT,
        last_synced_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS transactions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL DEFAULT 'legacy',
        account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
        account_label TEXT NOT NULL,
        card_type TEXT NOT NULL CHECK(card_type IN ('credit', 'debit', 'cash')),
        date TEXT NOT NULL,
        merchant TEXT NOT NULL,
        raw_description TEXT NOT NULL,
        amount REAL NOT NULL,
        category TEXT NOT NULL CHECK(category IN ('dining', 'shopping', 'groceries', 'home', 'self_care', 'bills', 'leisure')),
        fruit_alias TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('plaid', 'mock_plaid', 'csv', 'manual')),
        external_id TEXT,
        dedupe_hash TEXT NOT NULL UNIQUE,
        is_excluded INTEGER NOT NULL DEFAULT 0,
        exclude_reason TEXT,
        refund_status TEXT NOT NULL DEFAULT 'none',
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(date);
      CREATE INDEX IF NOT EXISTS idx_transactions_excluded ON transactions(is_excluded);
      CREATE INDEX IF NOT EXISTS idx_transactions_account ON transactions(account_id);

      CREATE TABLE IF NOT EXISTS daily_notes (
        date TEXT PRIMARY KEY,
        note TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL DEFAULT 'legacy',
        source TEXT NOT NULL,
        status TEXT NOT NULL,
        added_count INTEGER NOT NULL DEFAULT 0,
        skipped_count INTEGER NOT NULL DEFAULT 0,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS push_subscriptions (
        endpoint TEXT PRIMARY KEY,
        user_id TEXT NOT NULL DEFAULT 'legacy',
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        timezone TEXT NOT NULL DEFAULT 'America/Los_Angeles',
        user_agent TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
    `);

    // Ensure new columns exist on older local SQLite databases
    this.ensureColumn('transactions', 'refund_status', "TEXT NOT NULL DEFAULT 'none'");
    this.ensureColumn('accounts', 'user_id', "TEXT NOT NULL DEFAULT 'legacy'");
    this.ensureColumn('transactions', 'user_id', "TEXT NOT NULL DEFAULT 'legacy'");
    this.ensureColumn('sync_logs', 'user_id', "TEXT NOT NULL DEFAULT 'legacy'");
    this.ensureColumn('push_subscriptions', 'user_id', "TEXT NOT NULL DEFAULT 'legacy'");

    this.sqlite.exec(`
      CREATE INDEX IF NOT EXISTS idx_accounts_user ON accounts(user_id);
      CREATE INDEX IF NOT EXISTS idx_transactions_user_date ON transactions(user_id, date);
      CREATE INDEX IF NOT EXISTS idx_sync_logs_user ON sync_logs(user_id);
      CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subscriptions(user_id);
    `);

    // Upgrade older local SQLite table CHECK constraint if needed
    const tbl = this.sqlite
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'transactions'")
      .get() as { sql?: string } | undefined;
    if (tbl?.sql && !tbl.sql.includes("'self_care'")) {
      this.sqlite.exec(`
        PRAGMA foreign_keys = OFF;
        CREATE TABLE transactions_new (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL DEFAULT 'legacy',
          account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
          account_label TEXT NOT NULL,
          card_type TEXT NOT NULL CHECK(card_type IN ('credit', 'debit', 'cash')),
          date TEXT NOT NULL,
          merchant TEXT NOT NULL,
          raw_description TEXT NOT NULL,
          amount REAL NOT NULL,
          category TEXT NOT NULL CHECK(category IN ('dining', 'shopping', 'groceries', 'home', 'self_care', 'bills', 'leisure')),
          fruit_alias TEXT NOT NULL,
          source TEXT NOT NULL CHECK(source IN ('plaid', 'mock_plaid', 'csv', 'manual')),
          external_id TEXT,
          dedupe_hash TEXT NOT NULL UNIQUE,
          is_excluded INTEGER NOT NULL DEFAULT 0,
          exclude_reason TEXT,
          refund_status TEXT NOT NULL DEFAULT 'none',
          notes TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL
        );
        INSERT INTO transactions_new (
          id, user_id, account_id, account_label, card_type, date, merchant, raw_description,
          amount, category, fruit_alias, source, external_id, dedupe_hash,
          is_excluded, exclude_reason, refund_status, notes, created_at
        )
        SELECT
          id, user_id, account_id, account_label, card_type, date, merchant, raw_description,
          amount, category, fruit_alias, source, external_id, dedupe_hash,
          is_excluded, exclude_reason, refund_status, notes, created_at
        FROM transactions;
        DROP TABLE transactions;
        ALTER TABLE transactions_new RENAME TO transactions;
        CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(date);
        CREATE INDEX IF NOT EXISTS idx_transactions_excluded ON transactions(is_excluded);
        CREATE INDEX IF NOT EXISTS idx_transactions_account ON transactions(account_id);
        CREATE INDEX IF NOT EXISTS idx_transactions_user_date ON transactions(user_id, date);
        PRAGMA foreign_keys = ON;
      `);
    }
  }

  public async run(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    const res = this.sqlite.prepare(sql).run(...params);
    return { changes: Number(res.changes ?? 0) };
  }

  public async get<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<T | undefined> {
    return (this.sqlite.prepare(sql).get(...params) as T | undefined) ?? undefined;
  }

  public async all<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<T[]> {
    return this.sqlite.prepare(sql).all(...params) as T[];
  }
}

interface JsonStore {
  users: Array<{
    id: string;
    email: string;
    display_name: string;
    password_hash: string;
    created_at: string;
  }>;
  user_settings: Array<{ user_id: string; key: string; value: string }>;
  user_daily_notes: Array<{ user_id: string; date: string; note: string; updated_at: string }>;
  accounts: Array<Record<string, unknown>>;
  transactions: Array<Record<string, unknown>>;
  daily_notes: Array<Record<string, unknown>>;
  settings: Array<{ key: string; value: string }>;
  sync_logs: Array<Record<string, unknown>>;
  push_subscriptions: Array<Record<string, unknown>>;
  nextLogId: number;
}

class EphemeralJsonDriver implements AsyncDbDriver {
  public readonly backend = 'ephemeral_json' as const;
  private filePath: string;
  private store: JsonStore;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.store = this.load();
  }

  private load(): JsonStore {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<JsonStore>;
        return {
          users: parsed.users || [],
          user_settings: parsed.user_settings || [],
          user_daily_notes: parsed.user_daily_notes || [],
          accounts: parsed.accounts || [],
          transactions: parsed.transactions || [],
          daily_notes: parsed.daily_notes || [],
          settings: parsed.settings || [],
          sync_logs: parsed.sync_logs || [],
          push_subscriptions: parsed.push_subscriptions || [],
          nextLogId: parsed.nextLogId || 1,
        };
      }
    } catch {
      // Ignore corrupted /tmp file
    }
    return {
      users: [],
      user_settings: [],
      user_daily_notes: [],
      accounts: [],
      transactions: [],
      daily_notes: [],
      settings: [],
      sync_logs: [],
      push_subscriptions: [],
      nextLogId: 1,
    };
  }

  private save(): void {
    try {
      fs.writeFileSync(this.filePath, JSON.stringify(this.store), 'utf8');
    } catch {
      // Ignore write failures
    }
  }

  public async initSchema(): Promise<void> {}

  public async run(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    const q = sql.replace(/\s+/g, ' ').trim();

    if (/^INSERT INTO users/i.test(q)) {
      const [id, email, display_name, password_hash, created_at] = params as string[];
      if (this.store.users.some((u) => u.email === email)) {
        throw new Error('Email already exists');
      }
      this.store.users.push({ id, email, display_name, password_hash, created_at });
      this.save();
      return { changes: 1 };
    }

    if (/^INSERT INTO user_settings/i.test(q)) {
      const [user_id, key, value] = params as [string, string, string];
      const existing = this.store.user_settings.find(
        (s) => s.user_id === user_id && s.key === key
      );
      if (existing) {
        if (/DO NOTHING/i.test(q)) return { changes: 0 };
        existing.value = value;
      } else {
        this.store.user_settings.push({ user_id, key, value });
      }
      this.save();
      return { changes: 1 };
    }

    if (/^INSERT INTO settings/i.test(q)) {
      const [key, value] = params as [string, string];
      const existing = this.store.settings.find((s) => s.key === key);
      if (existing) {
        if (/DO NOTHING/i.test(q)) return { changes: 0 };
        existing.value = value;
      } else {
        this.store.settings.push({ key, value });
      }
      this.save();
      return { changes: 1 };
    }

    if (/^UPDATE accounts SET user_id = \? WHERE user_id = 'legacy'/i.test(q)) {
      const [uid] = params;
      let changes = 0;
      for (const a of this.store.accounts) {
        if (!a.user_id || a.user_id === 'legacy') {
          a.user_id = uid;
          changes++;
        }
      }
      if (changes > 0) this.save();
      return { changes };
    }

    if (/^UPDATE transactions SET user_id = \? WHERE user_id = 'legacy'/i.test(q)) {
      const [uid] = params;
      let changes = 0;
      for (const t of this.store.transactions) {
        if (!t.user_id || t.user_id === 'legacy') {
          t.user_id = uid;
          changes++;
        }
      }
      if (changes > 0) this.save();
      return { changes };
    }

    if (/^DELETE FROM transactions WHERE user_id = \?$/i.test(q)) {
      const [uid] = params;
      const before = this.store.transactions.length;
      this.store.transactions = this.store.transactions.filter((t) => t.user_id !== uid);
      this.save();
      return { changes: before - this.store.transactions.length };
    }
    if (/^DELETE FROM accounts WHERE user_id = \?$/i.test(q)) {
      const [uid] = params;
      const before = this.store.accounts.length;
      this.store.accounts = this.store.accounts.filter((a) => a.user_id !== uid);
      this.save();
      return { changes: before - this.store.accounts.length };
    }
    if (/^DELETE FROM user_daily_notes WHERE user_id = \?$/i.test(q)) {
      const [uid] = params;
      const before = this.store.user_daily_notes.length;
      this.store.user_daily_notes = this.store.user_daily_notes.filter((n) => n.user_id !== uid);
      this.save();
      return { changes: before - this.store.user_daily_notes.length };
    }
    if (/^DELETE FROM sync_logs WHERE user_id = \?$/i.test(q)) {
      const [uid] = params;
      const before = this.store.sync_logs.length;
      this.store.sync_logs = this.store.sync_logs.filter((l) => l.user_id !== uid);
      this.save();
      return { changes: before - this.store.sync_logs.length };
    }

    if (/^INSERT INTO sync_logs/i.test(q)) {
      const [user_id, source, status, added_count, skipped_count, message, created_at] = params;
      this.store.sync_logs.push({
        id: this.store.nextLogId++,
        user_id,
        source,
        status,
        added_count,
        skipped_count,
        message,
        created_at,
      });
      this.save();
      return { changes: 1 };
    }

    if (/INTO user_daily_notes/i.test(q)) {
      const doNothing = /DO NOTHING/i.test(q);
      const [user_id, date, note, updated_at] = params as [string, string, string, string];
      const existing = this.store.user_daily_notes.find(
        (n) => n.user_id === user_id && n.date === date
      );
      if (existing) {
        if (doNothing) return { changes: 0 };
        existing.note = note;
        existing.updated_at = updated_at;
      } else {
        this.store.user_daily_notes.push({ user_id, date, note, updated_at });
      }
      this.save();
      return { changes: 1 };
    }

    return { changes: 0 };
  }

  public async get<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<T | undefined> {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (/^SELECT COUNT\(\*\) as c FROM users/i.test(q)) {
      return { c: this.store.users.length } as unknown as T;
    }
    if (/^SELECT \* FROM users WHERE email = \?/i.test(q)) {
      const [email] = params;
      return this.store.users.find((u) => u.email === email) as unknown as T | undefined;
    }
    if (/^SELECT id, email, display_name, created_at FROM users WHERE id = \?/i.test(q)) {
      const [id] = params;
      return this.store.users.find((u) => u.id === id) as unknown as T | undefined;
    }
    return undefined;
  }

  public async all<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<T[]> {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (/^SELECT key, value FROM user_settings WHERE user_id = \?/i.test(q)) {
      const [uid] = params;
      return this.store.user_settings.filter((s) => s.user_id === uid) as unknown as T[];
    }
    if (/^SELECT key, value FROM settings/i.test(q)) {
      return [...this.store.settings] as unknown as T[];
    }
    return [];
  }
}

function createDriver(): AsyncDbDriver {
  const pgUrl = getPostgresUrl();
  if (pgUrl) {
    return new PostgresDriver(pgUrl);
  }

  const dataDir = process.env.VERCEL
    ? path.join('/tmp', 'koppad-data')
    : path.resolve(__dirname, '..', 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  if (!process.env.VERCEL) {
    try {
      const sqliteMod = requireModule('node:sqlite') as {
        DatabaseSync: new (p: string) => SyncSqliteLike;
      };
      const sqliteDb = new sqliteMod.DatabaseSync(path.join(dataDir, 'koppad.db'));
      sqliteDb.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
      return new LocalSqliteDriver(sqliteDb);
    } catch {
      // Fallback to JSON if node:sqlite unavailable
    }
  }

  return new EphemeralJsonDriver(path.join(dataDir, 'koppad.json'));
}

export const db: AsyncDbDriver = createDriver();

let schemaInitPromise: Promise<void> | null = null;

export function ensureDatabaseReady(onReady?: () => Promise<void>): Promise<void> {
  if (!schemaInitPromise) {
    schemaInitPromise = (async () => {
      await db.initSchema();
      const defaults: Array<[string, string]> = [
        ['monthly_budget', '2100'],
        ['daily_target_override', ''],
        ['sync_mode', 'sunset'],
        ['sunset_sync_time', '21:00'],
        ['captain_persona', 'auto'],
      ];
      for (const [key, value] of defaults) {
        await db.run(
          'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING',
          [key, value]
        );
      }
      if (onReady) {
        await onReady();
      }
    })().catch((err) => {
      schemaInitPromise = null;
      throw err;
    });
  }
  return schemaInitPromise;
}

/**
 * When the very first user creates an account on an upgraded database,
 * automatically assign any pre-existing ('legacy') cards, transactions,
 * notes, settings, and push subscriptions to them so nothing is lost.
 */
export async function claimLegacyDataForFirstUser(userId: string): Promise<void> {
  await db.run("UPDATE accounts SET user_id = ? WHERE user_id = 'legacy'", [userId]);
  await db.run("UPDATE transactions SET user_id = ? WHERE user_id = 'legacy'", [userId]);
  await db.run("UPDATE sync_logs SET user_id = ? WHERE user_id = 'legacy'", [userId]);
  await db.run("UPDATE push_subscriptions SET user_id = ? WHERE user_id = 'legacy'", [userId]);

  const legacyNotes = await db.all<{ date: string; note: string; updated_at: string }>(
    'SELECT date, note, updated_at FROM daily_notes'
  );
  for (const n of legacyNotes) {
    await db.run(
      `INSERT INTO user_daily_notes (user_id, date, note, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, date) DO NOTHING`,
      [userId, n.date, n.note, n.updated_at]
    );
  }

  const legacySettings = await db.all<{ key: string; value: string }>(
    'SELECT key, value FROM settings'
  );
  const allowedKeys = new Set([
    'monthly_budget',
    'daily_target_override',
    'sync_mode',
    'sunset_sync_time',
    'captain_persona',
  ]);
  for (const s of legacySettings) {
    if (allowedKeys.has(s.key)) {
      await db.run(
        `INSERT INTO user_settings (user_id, key, value)
         VALUES (?, ?, ?)
         ON CONFLICT (user_id, key) DO NOTHING`,
        [userId, s.key, s.value]
      );
    }
  }
}

export interface AppSettings {
  monthlyBudget: number;
  dailyTargetOverride: number | null;
  syncMode: 'sunset' | 'hourly' | 'manual';
  sunsetSyncTime: string;
  captainPersona: 'auto' | 'alph' | 'brittany' | 'charlie';
}

export async function getSettings(userId = 'legacy'): Promise<AppSettings> {
  const rows = await db.all<{ key: string; value: string }>(
    'SELECT key, value FROM user_settings WHERE user_id = ?',
    [userId]
  );
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const monthlyBudget = Number(map.get('monthly_budget') ?? '2100') || 2100;
  const rawOverride = map.get('daily_target_override') ?? '';
  const parsedOverride = rawOverride.trim() !== '' ? Number(rawOverride) : null;
  const syncModeRaw = map.get('sync_mode') ?? 'sunset';
  const syncMode: AppSettings['syncMode'] =
    syncModeRaw === 'hourly' || syncModeRaw === 'manual' ? syncModeRaw : 'sunset';
  const sunsetSyncTime = map.get('sunset_sync_time') ?? '21:00';
  const personaRaw = map.get('captain_persona') ?? 'auto';
  const captainPersona: AppSettings['captainPersona'] =
    personaRaw === 'alph' || personaRaw === 'brittany' || personaRaw === 'charlie'
      ? personaRaw
      : 'auto';

  return {
    monthlyBudget,
    dailyTargetOverride:
      parsedOverride !== null && Number.isFinite(parsedOverride) && parsedOverride > 0
        ? parsedOverride
        : null,
    syncMode,
    sunsetSyncTime,
    captainPersona,
  };
}

export async function updateSettings(
  userId: string,
  patch: Partial<AppSettings>
): Promise<AppSettings> {
  const upsertSql =
    'INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?) ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value';
  if (
    patch.monthlyBudget !== undefined &&
    Number.isFinite(patch.monthlyBudget) &&
    patch.monthlyBudget > 0
  ) {
    await db.run(upsertSql, [
      userId,
      'monthly_budget',
      String(Math.round(patch.monthlyBudget * 100) / 100),
    ]);
  }
  if (patch.dailyTargetOverride !== undefined) {
    await db.run(upsertSql, [
      userId,
      'daily_target_override',
      patch.dailyTargetOverride && patch.dailyTargetOverride > 0
        ? String(Math.round(patch.dailyTargetOverride * 100) / 100)
        : '',
    ]);
  }
  if (patch.syncMode !== undefined) {
    await db.run(upsertSql, [userId, 'sync_mode', patch.syncMode]);
  }
  if (patch.sunsetSyncTime !== undefined && /^\d{2}:\d{2}$/.test(patch.sunsetSyncTime)) {
    await db.run(upsertSql, [userId, 'sunset_sync_time', patch.sunsetSyncTime]);
  }
  if (patch.captainPersona !== undefined) {
    await db.run(upsertSql, [userId, 'captain_persona', patch.captainPersona]);
  }
  return getSettings(userId);
}

export async function logSync(
  userId: string,
  source: string,
  status: 'success' | 'error',
  addedCount: number,
  skippedCount: number,
  message: string
): Promise<void> {
  await db.run(
    `INSERT INTO sync_logs (user_id, source, status, added_count, skipped_count, message, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [userId, source, status, addedCount, skippedCount, message, new Date().toISOString()]
  );
}
