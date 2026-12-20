import { MIN_CLIENT_FORMAT_VERSION } from "@ocs/protocol";

export const VAULT_SCHEMA_VERSION = 2 as const;

export interface SchemaMigrationRecord {
  readonly version: number;
  readonly name: string;
  readonly appliedAt: string;
}

export type SqlTransactionRunner = <T>(fn: () => T) => T;

type PragmaColumnRow = {
  name: string;
};

type SchemaMigrationRow = {
  version: number;
  name: string;
  applied_at: string;
};

const CREATE_SCHEMA_MIGRATIONS_SQL = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )
`;

const BASELINE_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS vault_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    schema_version INTEGER NOT NULL,
    min_client_format_version INTEGER NOT NULL,
    last_vault_seq INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS pairing_codes (
    code_sha256 TEXT PRIMARY KEY,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    created_by_device_id TEXT,
    consumed_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS devices (
    device_id TEXT PRIMARY KEY,
    device_label TEXT NOT NULL,
    platform TEXT NOT NULL,
    token_sha256 TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    revoked_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_devices_token_sha256 ON devices (token_sha256)`,
  `CREATE TABLE IF NOT EXISTS ws_tickets (
    ticket_sha256 TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    consumed_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS files (
    file_id TEXT PRIMARY KEY,
    head_rev INTEGER NOT NULL,
    head_vault_seq INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS revisions (
    vault_seq INTEGER PRIMARY KEY,
    file_id TEXT NOT NULL,
    file_rev INTEGER NOT NULL,
    parent_rev INTEGER NOT NULL,
    op TEXT NOT NULL,
    meta_ciphertext TEXT NOT NULL,
    blob_id TEXT,
    cipher_sha256 TEXT,
    cipher_size INTEGER,
    committed_by_device_id TEXT NOT NULL,
    committed_at TEXT NOT NULL,
    UNIQUE (file_id, file_rev)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_revisions_file_rev ON revisions (file_id, file_rev)`,
  `CREATE TABLE IF NOT EXISTS idempotency_keys (
    device_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    request_fingerprint TEXT NOT NULL,
    file_id TEXT NOT NULL,
    file_rev INTEGER NOT NULL,
    vault_seq INTEGER NOT NULL,
    committed_at TEXT NOT NULL,
    PRIMARY KEY (device_id, idempotency_key)
  )`,
];

function hasTableColumn(sql: SqlStorage, tableName: string, columnName: string): boolean {
  const columns = sql.exec<PragmaColumnRow>(`PRAGMA table_info(${tableName})`).toArray();
  return columns.some((col) => col.name === columnName);
}

function applyMigrationStep1Baseline(sql: SqlStorage, nowIso: string): void {
  for (const stmt of BASELINE_SCHEMA_STATEMENTS) {
    sql.exec(stmt);
  }
  if (!hasTableColumn(sql, "vault_meta", "last_vault_seq")) {
    sql.exec("ALTER TABLE vault_meta ADD COLUMN last_vault_seq INTEGER NOT NULL DEFAULT 0");
  }
  sql.exec(
    `INSERT OR IGNORE INTO vault_meta (
      id, schema_version, min_client_format_version, last_vault_seq, created_at
    ) VALUES (1, 1, ?, 0, ?)`,
    MIN_CLIENT_FORMAT_VERSION,
    nowIso,
  );
  sql.exec(
    "INSERT OR REPLACE INTO schema_migrations (version, name, applied_at) VALUES (1, ?, ?)",
    "001_baseline_schema",
    nowIso,
  );
}

function applyMigrationStep2Compaction(sql: SqlStorage, nowIso: string): void {
  if (!hasTableColumn(sql, "vault_meta", "compacted_through_seq")) {
    sql.exec("ALTER TABLE vault_meta ADD COLUMN compacted_through_seq INTEGER NOT NULL DEFAULT 0");
  }
  sql.exec("CREATE INDEX IF NOT EXISTS idx_revisions_file_id_rev ON revisions (file_id, file_rev)");
  sql.exec(
    "UPDATE vault_meta SET schema_version = ? WHERE id = 1 AND schema_version < ?",
    VAULT_SCHEMA_VERSION,
    VAULT_SCHEMA_VERSION,
  );
  sql.exec(
    "INSERT OR REPLACE INTO schema_migrations (version, name, applied_at) VALUES (2, ?, ?)",
    "002_compaction_and_revision_index",
    nowIso,
  );
}

export function runVaultSchemaMigrations(
  sql: SqlStorage,
  runStepTransaction: SqlTransactionRunner = (fn) => fn(),
): void {
  runStepTransaction(() => {
    sql.exec(CREATE_SCHEMA_MIGRATIONS_SQL);
  });
  const appliedRows = sql
    .exec<{ version: number }>("SELECT version FROM schema_migrations ORDER BY version ASC")
    .toArray();
  const applied = new Set<number>(appliedRows.map((row) => Number(row.version)));

  if (!applied.has(1)) {
    runStepTransaction(() => {
      applyMigrationStep1Baseline(sql, new Date().toISOString());
    });
  }
  if (!applied.has(2)) {
    runStepTransaction(() => {
      applyMigrationStep2Compaction(sql, new Date().toISOString());
    });
  }
}

export function listAppliedSchemaMigrations(sql: SqlStorage): SchemaMigrationRecord[] {
  const rows = sql
    .exec<SchemaMigrationRow>(
      "SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC",
    )
    .toArray();
  return rows.map((r) => ({
    version: Number(r.version),
    name: r.name,
    appliedAt: r.applied_at,
  }));
}
