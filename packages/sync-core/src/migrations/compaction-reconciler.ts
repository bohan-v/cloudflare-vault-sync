import type { WireRevisionRecord } from "@ocs/protocol";
import {
  clearJournalForFileOrPaths,
  type MutableConflictPullState,
  recordConflictEvent,
} from "../conflict/conflict-probe.js";
import type { Clock, HttpTransport, TrackedFileState, VaultStorage } from "../ports.js";
import type { EchoGuard } from "../revision-metadata.js";
import {
  type BulkDeletePauseInfo,
  type BulkDeleteThreshold,
  DEFAULT_BULK_DELETE_THRESHOLD,
  evaluateBulkDeleteGuard,
} from "../safety/bulk-delete-guard.js";
import { pullChanges } from "../sync-api-client.js";
import { findTrackedByFileId, readDiskSha256ForNfcPath } from "../sync-pull-inspection.js";

export interface PurgedSnapshotCandidate {
  readonly existing: TrackedFileState;
  readonly cleanOnDisk: boolean;
  readonly modifiedOnDisk: boolean;
  readonly diskPath: string | null;
}

export interface FetchRemoteHeadsParams {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly clientFormatVersion?: number;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
  readonly lastSyncedSeq: number;
  readonly fileRevsById: Readonly<Record<string, number>>;
  readonly pendingRemoteRecords: Record<string, WireRevisionRecord>;
  readonly deferredRemoteRecords: Readonly<Record<string, WireRevisionRecord>>;
}

function seedLatestRecordsMap(params: FetchRemoteHeadsParams): Map<string, WireRevisionRecord> {
  const latestByFile = new Map<string, WireRevisionRecord>();
  for (const deferred of Object.values(params.deferredRemoteRecords)) {
    latestByFile.set(deferred.fileId, deferred);
  }
  for (const pending of Object.values(params.pendingRemoteRecords)) {
    if ((params.fileRevsById[pending.fileId] ?? 0) < pending.fileRev) {
      latestByFile.set(pending.fileId, pending);
    }
  }
  return latestByFile;
}

function prunePurgedPendingEntries(
  latestByFile: Map<string, WireRevisionRecord>,
  pendingRemoteRecords: Record<string, WireRevisionRecord>,
  snapshotFileIds: ReadonlySet<string>,
): void {
  for (const fileId of [...latestByFile.keys()]) {
    if (!snapshotFileIds.has(fileId)) {
      latestByFile.delete(fileId);
      delete pendingRemoteRecords[fileId];
    }
  }
}

export async function fetchCollapsedRemoteHeads(params: FetchRemoteHeadsParams): Promise<{
  readonly records: WireRevisionRecord[];
  readonly headVaultSeq: number;
  readonly snapshotFileIds: ReadonlySet<string> | null;
}> {
  const latestByFile = seedLatestRecordsMap(params);
  const initialSince = params.lastSyncedSeq;
  let [cursor, headVaultSeq, isSnapshot] = [initialSince, initialSince, false];
  let snapshotAfter: number | undefined;
  const snapshotFileIds = new Set<string>();

  while (true) {
    const page = await pullChanges({
      ...params,
      since: isSnapshot ? initialSince : cursor,
      ...(snapshotAfter !== undefined ? { snapshotAfter } : {}),
    });
    if (page.reconcileMode === "head_snapshot") isSnapshot = true;
    headVaultSeq = Math.max(headVaultSeq, page.vaultSeq);
    for (const rec of page.changes) {
      if (isSnapshot) {
        snapshotFileIds.add(rec.fileId);
        snapshotAfter = Math.max(snapshotAfter ?? 0, rec.vaultSeq);
      } else cursor = Math.max(cursor, rec.vaultSeq);
      const prev = latestByFile.get(rec.fileId);
      if (!prev || rec.fileRev >= prev.fileRev) latestByFile.set(rec.fileId, rec);
    }
    if (!page.hasMore || page.changes.length === 0) break;
  }
  if (isSnapshot) {
    prunePurgedPendingEntries(latestByFile, params.pendingRemoteRecords, snapshotFileIds);
  }
  const records = [...latestByFile.values()].sort((a, b) => a.vaultSeq - b.vaultSeq);
  return {
    records,
    headVaultSeq: Math.max(headVaultSeq, cursor),
    snapshotFileIds: isSnapshot ? snapshotFileIds : null,
  };
}

export async function inspectPurgedSnapshotCandidates(params: {
  readonly vaultStorage: VaultStorage;
  readonly state: MutableConflictPullState & {
    deferredRemoteRecords: Record<string, unknown>;
  };
  readonly snapshotFileIds: ReadonlySet<string>;
  readonly rawByNfc: ReadonlyMap<string, string>;
}): Promise<PurgedSnapshotCandidate[]> {
  const { vaultStorage, state, snapshotFileIds, rawByNfc } = params;
  for (const fileId of Object.keys(state.deferredRemoteRecords)) {
    if (!snapshotFileIds.has(fileId)) {
      delete state.deferredRemoteRecords[fileId];
      delete state.fileRevsById[fileId];
    }
  }

  const out: PurgedSnapshotCandidate[] = [];
  for (const existing of Object.values(state.filesByPath)) {
    if (snapshotFileIds.has(existing.fileId)) continue;
    const disk = await readDiskSha256ForNfcPath(vaultStorage, existing.path, rawByNfc);
    out.push({
      existing,
      cleanOnDisk: disk.exists && disk.sha256 === existing.plainSha256,
      modifiedOnDisk: disk.exists && disk.sha256 !== existing.plainSha256,
      diskPath: disk.exists ? disk.diskPath : null,
    });
  }
  return out;
}

export async function applyPurgedSnapshotCandidates(params: {
  readonly vaultStorage: VaultStorage;
  readonly echoGuard: EchoGuard;
  readonly clock: Clock;
  readonly state: MutableConflictPullState;
  readonly candidates: readonly PurgedSnapshotCandidate[];
  readonly pausedFileIds: ReadonlySet<string>;
  readonly rawByNfc: Map<string, string>;
}): Promise<{ readonly appliedDeletes: number; readonly needsFollowUpPush: boolean }> {
  const { vaultStorage, echoGuard, clock, state, candidates, pausedFileIds, rawByNfc } = params;
  let [appliedDeletes, needsFollowUpPush] = [0, false];

  for (const item of candidates) {
    const { existing } = item;
    if (pausedFileIds.has(existing.fileId)) continue;
    if (item.modifiedOnDisk) {
      delete state.filesByPath[existing.path];
      delete state.fileRevsById[existing.fileId];
      clearJournalForFileOrPaths(state, existing.fileId, [existing.path]);
      recordConflictEvent(state, {
        originalPath: existing.path,
        conflictCopyPath: null,
        fileId: existing.fileId,
        remoteRev: existing.fileRev,
        resolution: "kept_local_over_remote_delete",
        occurredAt: new Date(clock.now()).toISOString(),
      });
      needsFollowUpPush = true;
      continue;
    }
    if (item.cleanOnDisk && item.diskPath !== null) {
      const diskPath = item.diskPath;
      await echoGuard.runRemoteApply([existing.path], { [existing.path]: null }, async () => {
        await vaultStorage.remove(diskPath);
      });
      appliedDeletes += 1;
    }
    delete state.filesByPath[existing.path];
    rawByNfc.delete(existing.path);
    delete state.fileRevsById[existing.fileId];
    clearJournalForFileOrPaths(state, existing.fileId, [existing.path]);
  }
  return { appliedDeletes, needsFollowUpPush };
}

interface InboundBulkDeleteProbeParams {
  readonly vaultStorage: VaultStorage;
  readonly filesByPath: Readonly<Record<string, TrackedFileState>>;
  readonly priorPausedIds: ReadonlySet<string>;
  readonly deleteRecordFileIds: readonly string[];
  readonly purgedCandidates: readonly PurgedSnapshotCandidate[];
  readonly rawByNfc: ReadonlyMap<string, string>;
  readonly threshold?: BulkDeleteThreshold;
  readonly approved?: boolean;
}

async function collectCleanDeleteTargets(
  params: InboundBulkDeleteProbeParams,
): Promise<{ readonly candidatePaths: string[]; readonly candidateFileIds: Set<string> }> {
  const { vaultStorage, filesByPath, deleteRecordFileIds, purgedCandidates, rawByNfc } = params;
  const candidatePaths: string[] = [];
  const candidateFileIds = new Set<string>();
  for (const fileId of deleteRecordFileIds) {
    const existing = findTrackedByFileId(filesByPath, fileId);
    if (!existing) continue;
    const disk = await readDiskSha256ForNfcPath(vaultStorage, existing.path, rawByNfc);
    if (disk.exists && disk.sha256 === existing.plainSha256) {
      candidatePaths.push(existing.path);
      candidateFileIds.add(fileId);
    }
  }
  for (const purged of purgedCandidates) {
    if (purged.cleanOnDisk) {
      candidatePaths.push(purged.existing.path);
      candidateFileIds.add(purged.existing.fileId);
    }
  }
  return { candidatePaths, candidateFileIds };
}

export async function resolveInboundBulkDeletePause(params: InboundBulkDeleteProbeParams): Promise<{
  readonly pausedFileIds: Set<string>;
  readonly pauseInfo: BulkDeletePauseInfo | null;
}> {
  const { candidatePaths, candidateFileIds } = await collectCleanDeleteTargets(params);
  if (params.approved === true || candidateFileIds.size === 0) {
    return { pausedFileIds: new Set<string>(), pauseInfo: null };
  }
  const triggered = evaluateBulkDeleteGuard({
    direction: "inbound",
    candidatePaths,
    trackedCount: Object.keys(params.filesByPath).length,
    threshold: params.threshold ?? DEFAULT_BULK_DELETE_THRESHOLD,
    approved: false,
  });
  const hasPriorPause = [...candidateFileIds].some((id) => params.priorPausedIds.has(id));
  if (triggered === null && !hasPriorPause) {
    return { pausedFileIds: new Set<string>(), pauseInfo: null };
  }
  return {
    pausedFileIds: candidateFileIds,
    pauseInfo: triggered ?? {
      direction: "inbound",
      count: candidatePaths.length,
      samplePaths: [...candidatePaths].sort().slice(0, 10),
    },
  };
}

export interface ExecuteSnapshotPurgeParams {
  readonly vaultStorage: VaultStorage;
  readonly echoGuard: EchoGuard;
  readonly clock: Clock;
  readonly state: MutableConflictPullState & {
    deferredRemoteRecords: Record<string, unknown>;
    pausedInboundDeleteIds: Set<string>;
  };
  readonly snapshotFileIds: ReadonlySet<string> | null;
  readonly deleteRecordFileIds: readonly string[];
  readonly rawByNfc: Map<string, string>;
  readonly bulkDeleteThreshold?: BulkDeleteThreshold;
  readonly approveInboundBulkDelete?: boolean;
}

export async function executeSnapshotPurgeAndPausePass(
  params: ExecuteSnapshotPurgeParams,
): Promise<{
  readonly pausedFileIds: Set<string>;
  readonly pauseInfo: BulkDeletePauseInfo | null;
  readonly appliedDeletes: number;
  readonly needsFollowUpPush: boolean;
}> {
  const { state, snapshotFileIds, rawByNfc } = params;
  const purgedCandidates = snapshotFileIds
    ? await inspectPurgedSnapshotCandidates({
        vaultStorage: params.vaultStorage,
        state,
        snapshotFileIds,
        rawByNfc,
      })
    : [];
  const { pausedFileIds, pauseInfo } = await resolveInboundBulkDeletePause({
    vaultStorage: params.vaultStorage,
    filesByPath: state.filesByPath,
    priorPausedIds: state.pausedInboundDeleteIds,
    deleteRecordFileIds: params.deleteRecordFileIds,
    purgedCandidates,
    rawByNfc,
    ...(params.bulkDeleteThreshold ? { threshold: params.bulkDeleteThreshold } : {}),
    ...(params.approveInboundBulkDelete !== undefined
      ? { approved: params.approveInboundBulkDelete }
      : {}),
  });
  state.pausedInboundDeleteIds = pausedFileIds;
  const purgedRes = await applyPurgedSnapshotCandidates({
    vaultStorage: params.vaultStorage,
    echoGuard: params.echoGuard,
    clock: params.clock,
    state,
    candidates: purgedCandidates,
    pausedFileIds,
    rawByNfc,
  });
  return { pausedFileIds, pauseInfo, ...purgedRes };
}
