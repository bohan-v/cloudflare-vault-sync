import type { WireRevisionRecord } from "@ocs/protocol";
import type { VaultSubkeys } from "./crypto/keys.js";
import type {
  Clock,
  HttpTransport,
  SyncStateSnapshot,
  SyncStateStore,
  TrackedFileState,
  VaultStorage,
} from "./ports.js";
import { commitRevision } from "./sync-api-client.js";
import {
  buildDeleteCommitRequest,
  generateOpaqueSyncId,
  type ResolvedBlobRef,
  resolveAndSendUpsert,
} from "./sync-blob-transfer.js";
import type { SyncConflict } from "./sync-pull-inspection.js";
import { buildOutboundScanPlan, type LocalCandidate } from "./sync-push-scan.js";

export interface PushExecutionContext {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly subkeys: VaultSubkeys;
  readonly vaultStorage: VaultStorage;
  readonly stateStore: SyncStateStore;
  readonly clock: Clock;
  readonly pendingRenames: Map<string, string>;
  readonly blockedNormalizedPaths?: ReadonlySet<string>;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
  readonly customConfigDir?: string;
}

export interface PushSummary {
  readonly pushedUpserts: number;
  readonly pushedDeletes: number;
  readonly uploadedBlobs: number;
  readonly deduplicatedBlobs: number;
  readonly conflicts: readonly SyncConflict[];
  readonly needsCatchUpPull: boolean;
}

interface MutablePushState {
  readonly vaultId: string;
  lastSyncedSeq: number;
  filesByPath: Record<string, TrackedFileState>;
  fileRevsById: Record<string, number>;
  readonly pendingRemoteRecords: Readonly<Record<string, WireRevisionRecord>>;
  needsCatchUpPull: boolean;
}

const toSnapshot = (s: MutablePushState): SyncStateSnapshot => ({
  vaultId: s.vaultId,
  lastSyncedSeq: s.lastSyncedSeq,
  filesByPath: { ...s.filesByPath },
  fileRevsById: { ...s.fileRevsById },
  pendingRemoteRecords: { ...s.pendingRemoteRecords },
});

function advanceSeqAfterCommit(state: MutablePushState, committedVaultSeq: number): void {
  if (committedVaultSeq === state.lastSyncedSeq + 1) {
    state.lastSyncedSeq = committedVaultSeq;
  } else if (committedVaultSeq > state.lastSyncedSeq + 1) {
    state.needsCatchUpPull = true;
  }
}

function applyCommittedUpsertToState(params: {
  readonly state: MutablePushState;
  readonly candidate: LocalCandidate;
  readonly baseEntry: TrackedFileState | undefined;
  readonly fileId: string;
  readonly fileRev: number;
  readonly vaultSeq: number;
  readonly finalRef: ResolvedBlobRef;
  readonly dedupPool: TrackedFileState[];
}): void {
  const { state, candidate, baseEntry, fileId, fileRev, vaultSeq, finalRef, dedupPool } = params;
  if (baseEntry && baseEntry.path !== candidate.normalizedPath) {
    delete state.filesByPath[baseEntry.path];
  }
  const tracked: TrackedFileState = {
    path: candidate.normalizedPath,
    fileId,
    fileRev,
    plainSha256: candidate.plainSha256,
    plainSize: candidate.bytes.byteLength,
    blobId: finalRef.blobId,
    cipherSha256: finalRef.cipherSha256,
    cipherSize: finalRef.cipherSize,
    blobFileId: finalRef.blobFileId,
    blobRev: finalRef.blobRev,
    mtime: candidate.mtime,
    ctime: candidate.ctime,
  };
  state.filesByPath[candidate.normalizedPath] = tracked;
  state.fileRevsById[fileId] = fileRev;
  dedupPool.push(tracked);
  advanceSeqAfterCommit(state, vaultSeq);
}

type UpsertStepStats = {
  readonly committed: boolean;
  readonly uploaded: number;
  readonly deduplicated: number;
};

async function commitCandidateUpsert(params: {
  readonly ctx: PushExecutionContext;
  readonly state: MutablePushState;
  readonly candidate: LocalCandidate;
  readonly baseEntry: TrackedFileState | undefined;
  readonly dedupPool: TrackedFileState[];
  readonly conflicts: SyncConflict[];
}): Promise<UpsertStepStats> {
  const { ctx, state, candidate, baseEntry, dedupPool, conflicts } = params;
  const fileId = baseEntry?.fileId ?? generateOpaqueSyncId("file");
  const expectedBaseRev = baseEntry?.fileRev ?? 0;
  const { outcome, finalRef } = await resolveAndSendUpsert({
    endpoint: ctx,
    candidate,
    fileId,
    expectedBaseRev,
    dedupPool,
  });
  const stats = {
    uploaded: finalRef.deduplicated ? 0 : 1,
    deduplicated: finalRef.deduplicated ? 1 : 0,
  };
  if (outcome.outcome === "conflict") {
    conflicts.push({
      path: candidate.normalizedPath,
      fileId,
      reason: "remote_rev_conflict",
      message: `Commit conflict on "${candidate.normalizedPath}" (expected rev ${expectedBaseRev}, server rev ${outcome.currentFileRev})`,
    });
    return { committed: false, ...stats };
  }
  applyCommittedUpsertToState({
    state,
    candidate,
    baseEntry,
    fileId,
    fileRev: outcome.fileRev,
    vaultSeq: outcome.vaultSeq,
    finalRef,
    dedupPool,
  });
  await ctx.stateStore.save(toSnapshot(state));
  return { committed: true, ...stats };
}

async function commitTrackedDeletion(params: {
  readonly ctx: PushExecutionContext;
  readonly state: MutablePushState;
  readonly missing: TrackedFileState;
  readonly conflicts: SyncConflict[];
}): Promise<boolean> {
  const { ctx, state, missing, conflicts } = params;
  const request = await buildDeleteCommitRequest({
    endpoint: ctx,
    missing,
    deletedAtMs: ctx.clock.now(),
  });
  const outcome = await commitRevision({
    serverUrl: ctx.serverUrl,
    vaultId: ctx.vaultId,
    deviceToken: ctx.deviceToken,
    request,
    ...(ctx.transport ? { transport: ctx.transport } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
  if (outcome.outcome === "conflict") {
    conflicts.push({
      path: missing.path,
      fileId: missing.fileId,
      reason: "remote_rev_conflict",
      message: `Delete conflict on "${missing.path}" (expected rev ${missing.fileRev}, server rev ${outcome.currentFileRev})`,
    });
    return false;
  }
  delete state.filesByPath[missing.path];
  state.fileRevsById[missing.fileId] = outcome.fileRev;
  advanceSeqAfterCommit(state, outcome.vaultSeq);
  await ctx.stateStore.save(toSnapshot(state));
  return true;
}

function initMutablePushState(vaultId: string, loaded: SyncStateSnapshot): MutablePushState {
  return {
    vaultId,
    lastSyncedSeq: loaded.lastSyncedSeq,
    filesByPath: { ...loaded.filesByPath },
    fileRevsById: { ...loaded.fileRevsById },
    pendingRemoteRecords: { ...(loaded.pendingRemoteRecords ?? {}) },
    needsCatchUpPull: false,
  };
}

export async function executeOutboundPush(ctx: PushExecutionContext): Promise<PushSummary> {
  const loaded = await ctx.stateStore.load();
  const preScanTracked = Object.values(loaded.filesByPath);
  const state = initMutablePushState(ctx.vaultId, loaded);
  const conflicts: SyncConflict[] = [];
  const plan = await buildOutboundScanPlan({
    vaultStorage: ctx.vaultStorage,
    preScanTracked,
    filesByPath: state.filesByPath,
    pendingRenames: ctx.pendingRenames,
    conflicts,
    ...(ctx.blockedNormalizedPaths ? { blockedNormalizedPaths: ctx.blockedNormalizedPaths } : {}),
    ...(ctx.customConfigDir !== undefined ? { customConfigDir: ctx.customConfigDir } : {}),
  });

  const dedupPool: TrackedFileState[] = [...preScanTracked];
  let [pushedUpserts, pushedDeletes, uploadedBlobs, deduplicatedBlobs] = [0, 0, 0, 0];

  for (const candidate of plan.changed) {
    const baseEntry =
      state.filesByPath[candidate.normalizedPath] ??
      plan.renamedFromByNewPath.get(candidate.normalizedPath);
    const res = await commitCandidateUpsert({
      ctx,
      state,
      candidate,
      baseEntry,
      dedupPool,
      conflicts,
    });
    uploadedBlobs += res.uploaded;
    deduplicatedBlobs += res.deduplicated;
    if (res.committed) pushedUpserts += 1;
  }
  for (const missing of plan.remainingMissing) {
    if (await commitTrackedDeletion({ ctx, state, missing, conflicts })) pushedDeletes += 1;
  }
  return {
    pushedUpserts,
    pushedDeletes,
    uploadedBlobs,
    deduplicatedBlobs,
    conflicts,
    needsCatchUpPull: state.needsCatchUpPull,
  };
}
