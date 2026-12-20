import type { WireRevisionRecord } from "@ocs/protocol";
import type { PreservedConflictRecord } from "../conflict/conflict-namer.js";
import type { PendingJournalEntry } from "../journal/journal-types.js";
import type { SyncStateSnapshot, TrackedFileState } from "../ports.js";

export const SYNC_STATE_SCHEMA_VERSION = 2 as const;

export class UnsupportedStateSchemaError extends Error {
  readonly foundVersion: number;
  readonly maxSupportedVersion: number;

  constructor(foundVersion: number, maxSupportedVersion: number = SYNC_STATE_SCHEMA_VERSION) {
    super(
      `Local sync state schema v${foundVersion} is newer than supported v${maxSupportedVersion}; upgrade plugin before opening this vault.`,
    );
    this.name = "UnsupportedStateSchemaError";
    this.foundVersion = foundVersion;
    this.maxSupportedVersion = maxSupportedVersion;
  }
}

export function createEmptySyncStateSnapshot(vaultId?: string): SyncStateSnapshot {
  const cleanVaultId = vaultId?.trim();
  return {
    stateSchemaVersion: SYNC_STATE_SCHEMA_VERSION,
    ...(cleanVaultId && cleanVaultId.length > 0 ? { vaultId: cleanVaultId } : {}),
    lastSyncedSeq: 0,
    filesByPath: {},
    fileRevsById: {},
    pendingRemoteRecords: {},
    deferredRemoteRecords: {},
    pendingJournalEntries: [],
    preservedConflictCount: 0,
    recentConflicts: [],
    pausedInboundDeleteIds: [],
    outboundBulkDeletePaused: false,
  };
}

function cloneRecordMap<T extends object>(raw: unknown): Record<string, T> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "object" && v !== null) {
      out[k] = { ...(v as T) };
    }
  }
  return out;
}

function cloneRevMap(raw: unknown): Record<string, number> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) {
      out[k] = v;
    }
  }
  return out;
}

function cloneObjectList<T extends object>(raw: unknown): T[] {
  if (!Array.isArray(raw)) return [];
  const out: T[] = [];
  for (const item of raw) {
    if (typeof item === "object" && item !== null) {
      out.push({ ...(item as T) });
    }
  }
  return out;
}

function cloneStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string");
}

function parseVersionField(rawVersion: unknown): number {
  if (rawVersion === undefined) return 1;
  if (typeof rawVersion !== "number" || !Number.isSafeInteger(rawVersion) || rawVersion < 1) {
    throw new Error(`Invalid stateSchemaVersion "${String(rawVersion)}" in SyncStateSnapshot`);
  }
  if (rawVersion > SYNC_STATE_SCHEMA_VERSION) {
    throw new UnsupportedStateSchemaError(rawVersion, SYNC_STATE_SCHEMA_VERSION);
  }
  return rawVersion;
}

function nonNegativeIntOrZero(raw: unknown): number {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : 0;
}

export function migrateSyncStateSnapshot(
  raw: unknown,
  fallbackVaultId?: string,
): SyncStateSnapshot {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return createEmptySyncStateSnapshot(fallbackVaultId);
  }
  const rec = raw as Record<string, unknown>;
  parseVersionField(rec.stateSchemaVersion);
  const resolvedVaultId =
    typeof rec.vaultId === "string" && rec.vaultId.trim().length > 0
      ? rec.vaultId.trim()
      : fallbackVaultId?.trim();

  // Step 1 -> 2: preserve all v1 cursor/file/journal/conflict state and initialize deferredRemoteRecords
  const deferredRemoteRecords = cloneRecordMap<WireRevisionRecord>(rec.deferredRemoteRecords);

  return {
    stateSchemaVersion: SYNC_STATE_SCHEMA_VERSION,
    ...(resolvedVaultId && resolvedVaultId.length > 0 ? { vaultId: resolvedVaultId } : {}),
    lastSyncedSeq: nonNegativeIntOrZero(rec.lastSyncedSeq),
    filesByPath: cloneRecordMap<TrackedFileState>(rec.filesByPath),
    fileRevsById: cloneRevMap(rec.fileRevsById),
    pendingRemoteRecords: cloneRecordMap<WireRevisionRecord>(rec.pendingRemoteRecords),
    deferredRemoteRecords,
    pendingJournalEntries: cloneObjectList<PendingJournalEntry>(rec.pendingJournalEntries),
    preservedConflictCount: nonNegativeIntOrZero(rec.preservedConflictCount),
    recentConflicts: cloneObjectList<PreservedConflictRecord>(rec.recentConflicts),
    pausedInboundDeleteIds: cloneStringList(rec.pausedInboundDeleteIds),
    outboundBulkDeletePaused: rec.outboundBulkDeletePaused === true,
  };
}

export function cloneSyncStateSnapshot(
  snapshot: SyncStateSnapshot,
  fallbackVaultId?: string,
): SyncStateSnapshot {
  return migrateSyncStateSnapshot(snapshot, fallbackVaultId);
}
