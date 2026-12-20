import {
  type DevicePlatform,
  LEGACY_ABSENT_FORMAT_VERSION,
  MIN_CLIENT_FORMAT_VERSION,
  type RevisionOp,
  type WireRevisionRecord,
} from "@ocs/protocol";
import {
  listAppliedSchemaMigrations,
  runVaultSchemaMigrations,
  type SchemaMigrationRecord,
  type SqlTransactionRunner,
  VAULT_SCHEMA_VERSION,
} from "./do-migrations.js";

export {
  listAppliedSchemaMigrations,
  runVaultSchemaMigrations,
  type SchemaMigrationRecord,
  type SqlTransactionRunner,
  VAULT_SCHEMA_VERSION,
};

const DEVICE_WS_TAG_PREFIX = "device:";
const FORMAT_WS_TAG_PREFIX = "format:";

export type VaultMetaRow = {
  schema_version: number;
  min_client_format_version: number;
  last_vault_seq: number;
  compacted_through_seq: number;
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

export function initializeVaultSchema(
  sql: SqlStorage,
  runStepTransaction?: SqlTransactionRunner,
): void {
  runVaultSchemaMigrations(sql, runStepTransaction);
}

export function readLastVaultSeq(sql: SqlStorage): number {
  const row = sql
    .exec<{ last_vault_seq: number }>("SELECT last_vault_seq FROM vault_meta WHERE id = 1")
    .one();
  return Number(row.last_vault_seq);
}

export function readCompactedThroughSeq(sql: SqlStorage): number {
  const rows = sql
    .exec<{ compacted_through_seq: number }>(
      "SELECT compacted_through_seq FROM vault_meta WHERE id = 1",
    )
    .toArray();
  return rows[0] ? Number(rows[0].compacted_through_seq) : 0;
}

export function readMinClientFormatVersion(sql: SqlStorage): number {
  const rows = sql
    .exec<{ min_client_format_version: number }>(
      "SELECT min_client_format_version FROM vault_meta WHERE id = 1",
    )
    .toArray();
  return rows[0] ? Number(rows[0].min_client_format_version) : MIN_CLIENT_FORMAT_VERSION;
}

export function r2BlobObjectKey(vaultId: string, cipherSha256: string): string {
  return `vaults/${vaultId}/blobs/${cipherSha256}`;
}

export function deviceWebSocketTag(deviceId: string): string {
  return `${DEVICE_WS_TAG_PREFIX}${deviceId}`;
}

export function formatWebSocketTag(clientFormatVersion: number): string {
  return `${FORMAT_WS_TAG_PREFIX}${clientFormatVersion}`;
}

export function extractDeviceIdFromWsTags(tags: readonly string[]): string | null {
  for (const tag of tags) {
    if (tag.startsWith(DEVICE_WS_TAG_PREFIX) && tag.length > DEVICE_WS_TAG_PREFIX.length) {
      return tag.slice(DEVICE_WS_TAG_PREFIX.length);
    }
  }
  return null;
}

export function extractFormatVersionFromWsTags(tags: readonly string[]): number {
  for (const tag of tags) {
    if (tag.startsWith(FORMAT_WS_TAG_PREFIX) && tag.length > FORMAT_WS_TAG_PREFIX.length) {
      const parsed = Number(tag.slice(FORMAT_WS_TAG_PREFIX.length));
      if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed;
    }
  }
  return LEGACY_ABSENT_FORMAT_VERSION;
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
