import {
  type DevicePlatform,
  MIN_CLIENT_FORMAT_VERSION,
  type RevisionOp,
  type WireRevisionRecord,
} from "@ocs/protocol";

export const VAULT_SCHEMA_VERSION = 1 as const;
const DEVICE_WS_TAG_PREFIX = "device:";

export type VaultMetaRow = {
  schema_version: number;
  min_client_format_version: number;
  last_vault_seq: number;
};

export type PragmaColumnRow = {
  name: string;
};

export type PairingCodeRow = {
  code_sha256: string;
  expires_at: string;
  created_at: string;
  created_by_device_id: string | null;
  consumed_at: string | null;
};

export type DeviceRow = {
  device_id: string;
  device_label: string;
  platform: string;
  token_sha256: string;
  created_at: string;
  revoked_at: string | null;
};

export type WsTicketRow = {
  ticket_sha256: string;
  device_id: string;
  expires_at: string;
  consumed_at: string | null;
};

export type FileHeadRow = {
  file_id: string;
  head_rev: number;
  head_vault_seq: number;
};

export type RevisionRow = {
  vault_seq: number;
  file_id: string;
  file_rev: number;
  parent_rev: number;
  op: string;
  meta_ciphertext: string;
  blob_id: string | null;
  cipher_sha256: string | null;
  cipher_size: number | null;
  committed_by_device_id: string;
  committed_at: string;
};

export type IdempotencyKeyRow = {
  request_fingerprint: string;
  file_id: string;
  file_rev: number;
  vault_seq: number;
  committed_at: string;
};

const SCHEMA_STATEMENTS: readonly string[] = [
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

const SEED_VAULT_META_SQL = `
  INSERT OR IGNORE INTO vault_meta (
    id, schema_version, min_client_format_version, last_vault_seq, created_at
  )
  VALUES (1, ?, ?, 0, ?)
`;

export function initializeVaultSchema(sql: SqlStorage): void {
  for (const stmt of SCHEMA_STATEMENTS) {
    sql.exec(stmt);
  }
  const columns = sql.exec<PragmaColumnRow>("PRAGMA table_info(vault_meta)").toArray();
  const hasLastVaultSeq = columns.some((col) => col.name === "last_vault_seq");
  if (!hasLastVaultSeq) {
    sql.exec("ALTER TABLE vault_meta ADD COLUMN last_vault_seq INTEGER NOT NULL DEFAULT 0");
  }
  sql.exec(
    SEED_VAULT_META_SQL,
    VAULT_SCHEMA_VERSION,
    MIN_CLIENT_FORMAT_VERSION,
    new Date().toISOString(),
  );
}

export function readLastVaultSeq(sql: SqlStorage): number {
  const row = sql
    .exec<{ last_vault_seq: number }>("SELECT last_vault_seq FROM vault_meta WHERE id = 1")
    .one();
  return Number(row.last_vault_seq);
}

export function r2BlobObjectKey(vaultId: string, cipherSha256: string): string {
  return `vaults/${vaultId}/blobs/${cipherSha256}`;
}

export function deviceWebSocketTag(deviceId: string): string {
  return `${DEVICE_WS_TAG_PREFIX}${deviceId}`;
}

export function extractDeviceIdFromWsTags(tags: readonly string[]): string | null {
  for (const tag of tags) {
    if (tag.startsWith(DEVICE_WS_TAG_PREFIX) && tag.length > DEVICE_WS_TAG_PREFIX.length) {
      return tag.slice(DEVICE_WS_TAG_PREFIX.length);
    }
  }
  return null;
}

export function toWireRevisionRecord(row: RevisionRow): WireRevisionRecord {
  const op: RevisionOp = row.op === "delete" ? "delete" : "upsert";
  return {
    vaultSeq: Number(row.vault_seq),
    fileId: row.file_id,
    fileRev: Number(row.file_rev),
    parentRev: Number(row.parent_rev),
    op,
    metaCiphertext: row.meta_ciphertext,
    blobId: row.blob_id,
    cipherSha256: row.cipher_sha256,
    cipherSize: row.cipher_size === null ? null : Number(row.cipher_size),
    committedByDeviceId: row.committed_by_device_id,
    committedAt: row.committed_at,
  };
}

export function normalizeStoredPlatform(raw: string): DevicePlatform {
  if (
    raw === "macos" ||
    raw === "windows" ||
    raw === "linux" ||
    raw === "ios" ||
    raw === "android"
  ) {
    return raw;
  }
  return "unknown";
}
