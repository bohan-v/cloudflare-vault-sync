import type { VaultSubkeys } from "./crypto/keys.js";
import {
  executeJournaledDelete,
  executeJournaledUpsert,
  resolveCandidateFileTarget,
} from "./journal/journal-coordinator.js";
import {
  advanceSeqOnCommit,
  type MutableJournalPushState,
  snapshotFromJournalPushState,
} from "./journal/journal-types.js";
import type {
  Clock,
  HttpTransport,
  SyncStateSnapshot,
  SyncStateStore,
  TrackedFileState,
  VaultStorage,
} from "./ports.js";
import {
  type BulkDeletePauseInfo,
  type BulkDeleteThreshold,
  DEFAULT_BULK_DELETE_THRESHOLD,
  evaluateBulkDeleteGuard,
} from "./safety/bulk-delete-guard.js";
import type { ResolvedBlobRef } from "./sync-blob-transfer.js";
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
  readonly bulkDeleteThreshold?: BulkDeleteThreshold;
  readonly approveOutboundBulkDelete?: boolean;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
  readonly customConfigDir?: string;
}

export interface PushSummary {
  readonly pushedUpserts: number;
  readonly pushedDeletes: number;
  readonly uploadedBlobs: number;
  readonly deduplicatedBlobs: number;
  readonly replayedCommits: number;
  readonly conflicts: readonly SyncConflict[];
  readonly bulkDeletePaused: BulkDeletePauseInfo | null;
  readonly needsCatchUpPull: boolean;
}

function applyCommittedUpsertToState(params: {
  readonly state: MutableJournalPushState;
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
  advanceSeqOnCommit(state, vaultSeq);
}

function initMutablePushState(vaultId: string, loaded: SyncStateSnapshot): MutableJournalPushState {
  return {
    vaultId,
    lastSyncedSeq: loaded.lastSyncedSeq,
    filesByPath: { ...loaded.filesByPath },
    fileRevsById: { ...loaded.fileRevsById },
    pendingRemoteRecords: { ...(loaded.pendingRemoteRecords ?? {}) },
    pendingJournalEntries: (loaded.pendingJournalEntries ?? []).map((e) => ({ ...e })),
    preservedConflictCount: loaded.preservedConflictCount ?? 0,
    recentConflicts: (loaded.recentConflicts ?? []).map((c) => ({ ...c })),
    pausedInboundDeleteIds: [...(loaded.pausedInboundDeleteIds ?? [])],
    outboundBulkDeletePaused: loaded.outboundBulkDeletePaused ?? false,
    needsCatchUpPull: false,
  };
}

async function commitSingleCandidate(params: {
  readonly ctx: PushExecutionContext;
  readonly state: MutableJournalPushState;
  readonly candidate: LocalCandidate;
  readonly renamedFromByNewPath: ReadonlyMap<string, TrackedFileState>;
  readonly dedupPool: TrackedFileState[];
}) {
  const { ctx, state, candidate, renamedFromByNewPath, dedupPool } = params;
  const baseEntry =
    state.filesByPath[candidate.normalizedPath] ??
    renamedFromByNewPath.get(candidate.normalizedPath);
  const { fileId, expectedBaseRev } = resolveCandidateFileTarget(
    state,
    candidate.normalizedPath,
    baseEntry,
  );
  const res = await executeJournaledUpsert({
    state,
    stateStore: ctx.stateStore,
    endpoint: ctx,
    candidate,
    fileId,
    expectedBaseRev,
    dedupPool,
    clock: ctx.clock,
  });
  if (res.committed && res.fileRev !== undefined && res.vaultSeq !== undefined) {
    applyCommittedUpsertToState({
      state,
      candidate,
      baseEntry,
      fileId: res.fileId,
      fileRev: res.fileRev,
      vaultSeq: res.vaultSeq,
      finalRef: res.finalRef,
      dedupPool,
    });
    await ctx.stateStore.save(snapshotFromJournalPushState(state));
  }
  return res;
}

async function checkOutboundBulkDeletePause(
  ctx: PushExecutionContext,
  state: MutableJournalPushState,
  candidatePaths: readonly string[],
  preScanTrackedCount: number,
): Promise<BulkDeletePauseInfo | null> {
  if (ctx.approveOutboundBulkDelete === true || candidatePaths.length === 0) {
    if (state.outboundBulkDeletePaused) {
      state.outboundBulkDeletePaused = false;
      await ctx.stateStore.save(snapshotFromJournalPushState(state));
    }
    return null;
  }
  const triggered = evaluateBulkDeleteGuard({
    direction: "outbound",
    candidatePaths,
    trackedCount: preScanTrackedCount,
    threshold: ctx.bulkDeleteThreshold ?? DEFAULT_BULK_DELETE_THRESHOLD,
    approved: false,
  });
  if (triggered === null && !state.outboundBulkDeletePaused) return null;
  if (!state.outboundBulkDeletePaused) {
    state.outboundBulkDeletePaused = true;
    await ctx.stateStore.save(snapshotFromJournalPushState(state));
  }
  return (
    triggered ?? {
      direction: "outbound",
      count: candidatePaths.length,
      samplePaths: [...candidatePaths].sort().slice(0, 10),
    }
  );
}

async function runMissingDeletes(params: {
  readonly ctx: PushExecutionContext;
  readonly state: MutableJournalPushState;
  readonly remainingMissing: readonly TrackedFileState[];
  readonly preScanTrackedCount: number;
}): Promise<{
  readonly pushedDeletes: number;
  readonly deleteReplays: number;
  readonly bulkDeletePaused: BulkDeletePauseInfo | null;
}> {
  const { ctx, state, remainingMissing, preScanTrackedCount } = params;
  const bulkDeletePaused = await checkOutboundBulkDeletePause(
    ctx,
    state,
    remainingMissing.map((m) => m.path),
    preScanTrackedCount,
  );
  if (bulkDeletePaused !== null) {
    return { pushedDeletes: 0, deleteReplays: 0, bulkDeletePaused };
  }
  let [pushedDeletes, deleteReplays] = [0, 0];
  for (const missing of remainingMissing) {
    const del = await executeJournaledDelete({
      state,
      stateStore: ctx.stateStore,
      endpoint: ctx,
      missing,
      clock: ctx.clock,
    });
    if (del.committed) pushedDeletes += 1;
    if (del.replayed) deleteReplays += 1;
  }
  return { pushedDeletes, deleteReplays, bulkDeletePaused: null };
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
  let [pushedUpserts, uploadedBlobs, deduplicatedBlobs, replayedCommits] = [0, 0, 0, 0];
  for (const candidate of plan.changed) {
    const res = await commitSingleCandidate({
      ctx,
      state,
      candidate,
      renamedFromByNewPath: plan.renamedFromByNewPath,
      dedupPool,
    });
    uploadedBlobs += res.uploaded;
    deduplicatedBlobs += res.deduplicated;
    if (res.committed) pushedUpserts += 1;
    if (res.committed && res.replayed) replayedCommits += 1;
  }

  const deletes = await runMissingDeletes({
    ctx,
    state,
    remainingMissing: plan.remainingMissing,
    preScanTrackedCount: preScanTracked.length,
  });
  return {
    pushedUpserts,
    pushedDeletes: deletes.pushedDeletes,
    uploadedBlobs,
    deduplicatedBlobs,
    replayedCommits: replayedCommits + deletes.deleteReplays,
    conflicts,
    bulkDeletePaused: deletes.bulkDeletePaused,
    needsCatchUpPull: state.needsCatchUpPull,
  };
}
