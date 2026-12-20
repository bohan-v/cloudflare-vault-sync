import type { WireRevisionRecord } from "@ocs/protocol";
import type { VaultSubkeys } from "./crypto/keys.js";
import type {
  HttpTransport,
  SyncStateSnapshot,
  SyncStateStore,
  TrackedFileState,
  VaultStorage,
} from "./ports.js";
import {
  decryptRevisionMetadata,
  type EchoGuard,
  type RevisionMetadataEnvelope,
} from "./revision-metadata.js";
import { pullChanges } from "./sync-api-client.js";
import {
  applyRemoteDelete,
  type RecordApplyOutcome,
  writeVerifiedRemoteFile,
} from "./sync-pull-apply.js";
import {
  fetchAndVerifyRemotePlaintext,
  findTrackedByFileId,
  mapLocalRawPathsByNfc,
  probeInboundUpsertSafety,
  type SyncConflict,
} from "./sync-pull-inspection.js";

export type { SyncConflict };

export interface PullExecutionContext {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly subkeys: VaultSubkeys;
  readonly vaultStorage: VaultStorage;
  readonly stateStore: SyncStateStore;
  readonly echoGuard: EchoGuard;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
  readonly customConfigDir?: string;
}

export interface PullSummary {
  readonly appliedUpserts: number;
  readonly appliedDeletes: number;
  readonly conflicts: readonly SyncConflict[];
  readonly lastSyncedSeq: number;
}

interface MutableSyncState {
  readonly vaultId: string;
  lastSyncedSeq: number;
  filesByPath: Record<string, TrackedFileState>;
  fileRevsById: Record<string, number>;
  pendingRemoteRecords: Record<string, WireRevisionRecord>;
}

const toSnapshot = (s: MutableSyncState): SyncStateSnapshot => ({
  vaultId: s.vaultId,
  lastSyncedSeq: s.lastSyncedSeq,
  filesByPath: { ...s.filesByPath },
  fileRevsById: { ...s.fileRevsById },
  pendingRemoteRecords: { ...s.pendingRemoteRecords },
});

function recordTrackedRemoteUpsert(params: {
  readonly state: MutableSyncState;
  readonly rawByNfc: Map<string, string>;
  readonly existing: TrackedFileState | undefined;
  readonly record: WireRevisionRecord;
  readonly meta: RevisionMetadataEnvelope;
}): void {
  const { state, rawByNfc, existing, record, meta } = params;
  if (existing && existing.path !== meta.normalizedPath) {
    delete state.filesByPath[existing.path];
    rawByNfc.delete(existing.path);
  }
  rawByNfc.set(meta.normalizedPath, meta.normalizedPath);
  state.filesByPath[meta.normalizedPath] = {
    path: meta.normalizedPath,
    fileId: record.fileId,
    fileRev: record.fileRev,
    plainSha256: meta.plainSha256,
    plainSize: meta.plainSize,
    blobId: record.blobId ?? "",
    cipherSha256: record.cipherSha256 ?? "",
    cipherSize: record.cipherSize ?? 0,
    blobFileId: meta.blobFileId ?? record.fileId,
    blobRev: meta.blobRev ?? record.fileRev,
    mtime: meta.mtime,
    ctime: meta.ctime,
  };
  state.fileRevsById[record.fileId] = record.fileRev;
}

async function applyRemoteUpsert(params: {
  readonly ctx: PullExecutionContext;
  readonly state: MutableSyncState;
  readonly record: WireRevisionRecord;
  readonly meta: RevisionMetadataEnvelope;
  readonly existing: TrackedFileState | undefined;
  readonly rawByNfc: Map<string, string>;
  readonly conflicts: SyncConflict[];
}): Promise<RecordApplyOutcome> {
  const { ctx, state, record, meta, existing, rawByNfc, conflicts } = params;
  const targetPath = meta.normalizedPath;
  const safety = await probeInboundUpsertSafety({
    vaultStorage: ctx.vaultStorage,
    targetPath,
    existing,
    record,
    remotePlainSha256: meta.plainSha256,
    filesByPath: state.filesByPath,
    rawByNfc,
  });
  if (!safety.ok) {
    conflicts.push(safety.conflict);
    return "conflict";
  }
  const plaintext = await fetchAndVerifyRemotePlaintext({ ...ctx, record, meta });
  await writeVerifiedRemoteFile({
    vaultStorage: ctx.vaultStorage,
    echoGuard: ctx.echoGuard,
    targetPath,
    meta,
    plaintext,
    existing,
    diskAtTarget: safety.diskAtTarget,
    rawByNfc,
  });
  recordTrackedRemoteUpsert({ state, rawByNfc, existing, record, meta });
  return "upsert";
}

async function applySingleRecord(params: {
  readonly ctx: PullExecutionContext;
  readonly state: MutableSyncState;
  readonly record: WireRevisionRecord;
  readonly rawByNfc: Map<string, string>;
  readonly conflicts: SyncConflict[];
}): Promise<RecordApplyOutcome> {
  const { ctx, state, record, rawByNfc, conflicts } = params;
  if ((state.fileRevsById[record.fileId] ?? 0) >= record.fileRev) return "noop";
  const meta = await decryptRevisionMetadata(ctx.subkeys.metadataKey, record.metaCiphertext, {
    vaultId: ctx.vaultId,
    fileId: record.fileId,
    rev: record.fileRev,
  });
  if (meta.deleted !== (record.op === "delete")) {
    throw new Error("RevisionMetadataEnvelope deleted flag contradicts wire op");
  }
  const existing = findTrackedByFileId(state.filesByPath, record.fileId);
  return record.op === "delete"
    ? applyRemoteDelete({
        vaultStorage: ctx.vaultStorage,
        echoGuard: ctx.echoGuard,
        state,
        record,
        existing,
        rawByNfc,
        conflicts,
      })
    : applyRemoteUpsert({ ctx, state, record, meta, existing, rawByNfc, conflicts });
}

async function fetchCollapsedRemoteHeads(
  ctx: PullExecutionContext,
  state: MutableSyncState,
): Promise<{ readonly records: WireRevisionRecord[]; readonly headVaultSeq: number }> {
  const latestByFile = new Map<string, WireRevisionRecord>();
  for (const pending of Object.values(state.pendingRemoteRecords)) {
    if ((state.fileRevsById[pending.fileId] ?? 0) < pending.fileRev) {
      latestByFile.set(pending.fileId, pending);
    }
  }
  let cursor = state.lastSyncedSeq;
  let headVaultSeq = cursor;
  while (true) {
    const page = await pullChanges({
      serverUrl: ctx.serverUrl,
      vaultId: ctx.vaultId,
      deviceToken: ctx.deviceToken,
      since: cursor,
      ...(ctx.transport ? { transport: ctx.transport } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    headVaultSeq = Math.max(headVaultSeq, page.vaultSeq);
    for (const rec of page.changes) {
      cursor = Math.max(cursor, rec.vaultSeq);
      const prev = latestByFile.get(rec.fileId);
      if (!prev || rec.fileRev >= prev.fileRev) {
        latestByFile.set(rec.fileId, rec);
      }
    }
    if (!page.hasMore || page.changes.length === 0) break;
  }
  const records = [...latestByFile.values()].sort((a, b) => a.vaultSeq - b.vaultSeq);
  return { records, headVaultSeq: Math.max(headVaultSeq, cursor) };
}

export async function executeInboundPull(ctx: PullExecutionContext): Promise<PullSummary> {
  const loaded = await ctx.stateStore.load();
  const state: MutableSyncState = {
    vaultId: ctx.vaultId,
    lastSyncedSeq: loaded.lastSyncedSeq,
    filesByPath: { ...loaded.filesByPath },
    fileRevsById: { ...loaded.fileRevsById },
    pendingRemoteRecords: { ...(loaded.pendingRemoteRecords ?? {}) },
  };
  const rawByNfc = await mapLocalRawPathsByNfc(ctx.vaultStorage, ctx.customConfigDir);
  const { records, headVaultSeq } = await fetchCollapsedRemoteHeads(ctx, state);
  const conflicts: SyncConflict[] = [];
  let [appliedUpserts, appliedDeletes] = [0, 0];

  for (const record of records) {
    const outcome = await applySingleRecord({ ctx, state, record, rawByNfc, conflicts });
    if (outcome === "conflict") {
      state.pendingRemoteRecords[record.fileId] = record;
    } else {
      delete state.pendingRemoteRecords[record.fileId];
      if (outcome === "upsert") appliedUpserts += 1;
      if (outcome === "delete") appliedDeletes += 1;
    }
  }
  state.lastSyncedSeq = Math.max(state.lastSyncedSeq, headVaultSeq);
  await ctx.stateStore.save(toSnapshot(state));
  return { appliedUpserts, appliedDeletes, conflicts, lastSyncedSeq: state.lastSyncedSeq };
}
