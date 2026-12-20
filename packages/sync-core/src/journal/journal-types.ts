import type { CommitRevisionRequest, RevisionOp, WireRevisionRecord } from "@ocs/protocol";
import type { SelectiveCheckoutPolicy } from "../checkout/selective-checkout.js";
import type { PreservedConflictRecord } from "../conflict/conflict-namer.js";
import type { VaultMasterKey } from "../crypto/keys.js";
import { SyncApiError } from "../enrollment-client.js";
import { SYNC_STATE_SCHEMA_VERSION } from "../migrations/state-migrations.js";
import type {
  Clock,
  HttpTransport,
  SyncStateSnapshot,
  SyncStateStore,
  TrackedFileState,
  VaultStorage,
} from "../ports.js";
import type { EchoGuard } from "../revision-metadata.js";
import type { BulkDeletePauseInfo, BulkDeleteThreshold } from "../safety/bulk-delete-guard.js";
import { generateOpaqueSyncId, type ResolvedBlobRef } from "../sync-blob-transfer.js";
import type { PullSummary, SyncConflict } from "../sync-pull.js";
import type { PushSummary } from "../sync-push.js";

export interface SyncEngineOptions {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly deviceId?: string;
  readonly clientFormatVersion?: number;
  readonly selectiveCheckout?: SelectiveCheckoutPolicy;
  readonly vaultMasterKey: VaultMasterKey;
  readonly vaultStorage: VaultStorage;
  readonly stateStore?: SyncStateStore;
  readonly echoGuard?: EchoGuard;
  readonly clock?: Clock;
  readonly bulkDeleteThreshold?: BulkDeleteThreshold;
  readonly transport?: HttpTransport;
  readonly customConfigDir?: string;
}

export interface SyncCycleResult {
  readonly pulledUpserts: number;
  readonly pulledDeletes: number;
  readonly pushedUpserts: number;
  readonly pushedDeletes: number;
  readonly uploadedBlobs: number;
  readonly deduplicatedBlobs: number;
  readonly replayedCommits: number;
  readonly conflicts: readonly SyncConflict[];
  readonly preservedConflicts: readonly PreservedConflictRecord[];
  readonly preservedConflictCount: number;
  readonly journalDepth: number;
  readonly bulkDeletePaused: BulkDeletePauseInfo | null;
  readonly lastSyncedSeq: number;
  readonly trackedFileCount: number;
}

export function buildSyncCycleResult(params: {
  readonly replayed: {
    readonly pushedUpserts: number;
    readonly pushedDeletes: number;
    readonly replayedCount: number;
  };
  readonly pull1: PullSummary;
  readonly push1: PushSummary;
  readonly pull2: PullSummary | null;
  readonly push2: PushSummary | null;
  readonly finalState: SyncStateSnapshot;
}): SyncCycleResult {
  const { replayed, pull1, push1, pull2, push2, finalState } = params;
  return {
    pulledUpserts: pull1.appliedUpserts + (pull2?.appliedUpserts ?? 0),
    pulledDeletes: pull1.appliedDeletes + (pull2?.appliedDeletes ?? 0),
    pushedUpserts: replayed.pushedUpserts + push1.pushedUpserts + (push2?.pushedUpserts ?? 0),
    pushedDeletes: replayed.pushedDeletes + push1.pushedDeletes + (push2?.pushedDeletes ?? 0),
    uploadedBlobs: push1.uploadedBlobs + (push2?.uploadedBlobs ?? 0),
    deduplicatedBlobs: push1.deduplicatedBlobs + (push2?.deduplicatedBlobs ?? 0),
    replayedCommits: replayed.replayedCount + push1.replayedCommits + (push2?.replayedCommits ?? 0),
    conflicts: [...pull1.conflicts, ...push1.conflicts, ...(pull2?.conflicts ?? [])],
    preservedConflicts: [...pull1.preservedConflicts, ...(pull2?.preservedConflicts ?? [])],
    preservedConflictCount: finalState.preservedConflictCount ?? 0,
    journalDepth: (finalState.pendingJournalEntries ?? []).length,
    bulkDeletePaused:
      pull2?.bulkDeletePaused ??
      push2?.bulkDeletePaused ??
      push1.bulkDeletePaused ??
      pull1.bulkDeletePaused,
    lastSyncedSeq: finalState.lastSyncedSeq,
    trackedFileCount: Object.keys(finalState.filesByPath).length,
  };
}

export type JournalEntryStage = "queued" | "blob_uploaded" | "committing";

export interface PendingJournalEntry {
  readonly opId: string;
  readonly idempotencyKey: string;
  readonly fileId: string;
  readonly op: RevisionOp;
  readonly path: string;
  readonly expectedBaseRev: number;
  readonly plainSha256: string;
  readonly plainSize: number;
  readonly mtime?: number;
  readonly ctime?: number;
  readonly blobId?: string;
  readonly cipherSha256?: string;
  readonly cipherSize?: number;
  readonly blobFileId?: string;
  readonly blobRev?: number;
  readonly metaCiphertext?: string;
  readonly stage?: JournalEntryStage;
  readonly enqueuedAt: number;
  readonly attemptCount: number;
}

export interface MutableJournalPushState {
  readonly vaultId: string;
  lastSyncedSeq: number;
  filesByPath: Record<string, TrackedFileState>;
  fileRevsById: Record<string, number>;
  pendingRemoteRecords: Record<string, WireRevisionRecord>;
  deferredRemoteRecords: Record<string, WireRevisionRecord>;
  pendingJournalEntries: PendingJournalEntry[];
  readonly preservedConflictCount: number;
  readonly recentConflicts: readonly PreservedConflictRecord[];
  readonly pausedInboundDeleteIds: readonly string[];
  outboundBulkDeletePaused: boolean;
  needsCatchUpPull: boolean;
}

export function createMutableJournalPushState(
  vaultId: string,
  loaded: SyncStateSnapshot,
): MutableJournalPushState {
  return {
    vaultId,
    lastSyncedSeq: loaded.lastSyncedSeq,
    filesByPath: { ...loaded.filesByPath },
    fileRevsById: { ...loaded.fileRevsById },
    pendingRemoteRecords: { ...(loaded.pendingRemoteRecords ?? {}) },
    deferredRemoteRecords: { ...(loaded.deferredRemoteRecords ?? {}) },
    pendingJournalEntries: (loaded.pendingJournalEntries ?? []).map((e) => ({ ...e })),
    preservedConflictCount: loaded.preservedConflictCount ?? 0,
    recentConflicts: (loaded.recentConflicts ?? []).map((c) => ({ ...c })),
    pausedInboundDeleteIds: [...(loaded.pausedInboundDeleteIds ?? [])],
    outboundBulkDeletePaused: loaded.outboundBulkDeletePaused ?? false,
    needsCatchUpPull: false,
  };
}

export function isPurgedRemoteFileError(err: unknown, expectedBaseRev: number): boolean {
  return (
    expectedBaseRev > 0 &&
    err instanceof SyncApiError &&
    err.code === "bad_request" &&
    /expectedBaseRev must be 0/i.test(err.message)
  );
}

export function cloneJournalEntry(entry: PendingJournalEntry): PendingJournalEntry {
  return { ...entry };
}

export function snapshotFromJournalPushState(state: MutableJournalPushState): SyncStateSnapshot {
  return {
    stateSchemaVersion: SYNC_STATE_SCHEMA_VERSION,
    vaultId: state.vaultId,
    lastSyncedSeq: state.lastSyncedSeq,
    filesByPath: { ...state.filesByPath },
    fileRevsById: { ...state.fileRevsById },
    pendingRemoteRecords: { ...state.pendingRemoteRecords },
    deferredRemoteRecords: { ...state.deferredRemoteRecords },
    pendingJournalEntries: state.pendingJournalEntries.map((e) => ({ ...e })),
    preservedConflictCount: state.preservedConflictCount,
    recentConflicts: state.recentConflicts.map((c) => ({ ...c })),
    pausedInboundDeleteIds: [...state.pausedInboundDeleteIds],
    outboundBulkDeletePaused: state.outboundBulkDeletePaused,
  };
}

export function putJournalEntry(state: MutableJournalPushState, entry: PendingJournalEntry): void {
  const idx = state.pendingJournalEntries.findIndex((e) => e.opId === entry.opId);
  if (idx >= 0) {
    state.pendingJournalEntries[idx] = entry;
  } else {
    state.pendingJournalEntries.push(entry);
  }
}

export function dropJournalEntries(
  state: MutableJournalPushState,
  predicate: (entry: PendingJournalEntry) => boolean,
): void {
  state.pendingJournalEntries = state.pendingJournalEntries.filter((e) => !predicate(e));
}

export function advanceSeqOnCommit(state: MutableJournalPushState, vaultSeq: number): void {
  if (vaultSeq === state.lastSyncedSeq + 1) {
    state.lastSyncedSeq = vaultSeq;
  } else if (vaultSeq > state.lastSyncedSeq + 1) {
    state.needsCatchUpPull = true;
  }
}

export function resolveCandidateFileTarget(
  state: MutableJournalPushState,
  candidatePath: string,
  baseEntry: TrackedFileState | undefined,
): { readonly fileId: string; readonly expectedBaseRev: number } {
  if (baseEntry) return { fileId: baseEntry.fileId, expectedBaseRev: baseEntry.fileRev };
  const pendingCreate = state.pendingJournalEntries.find(
    (e) => e.path === candidatePath && e.expectedBaseRev === 0,
  );
  if (pendingCreate) return { fileId: pendingCreate.fileId, expectedBaseRev: 0 };
  return { fileId: generateOpaqueSyncId("file"), expectedBaseRev: 0 };
}

export function readExistingJournalRef(entry: PendingJournalEntry): ResolvedBlobRef | null {
  if (
    !entry.blobId ||
    !entry.cipherSha256 ||
    entry.cipherSize === undefined ||
    !entry.metaCiphertext
  ) {
    return null;
  }
  return {
    blobId: entry.blobId,
    cipherSha256: entry.cipherSha256,
    cipherSize: entry.cipherSize,
    blobFileId: entry.blobFileId ?? entry.fileId,
    blobRev: entry.blobRev ?? entry.expectedBaseRev + 1,
    deduplicated: false,
  };
}

export function toCommitRequestFromJournal(entry: PendingJournalEntry): CommitRevisionRequest {
  if (!entry.metaCiphertext) {
    throw new Error(`Journal entry ${entry.opId} is missing metaCiphertext`);
  }
  if (entry.op === "delete") {
    return {
      idempotencyKey: entry.idempotencyKey,
      fileId: entry.fileId,
      expectedBaseRev: entry.expectedBaseRev,
      op: "delete",
      metaCiphertext: entry.metaCiphertext,
      blobId: null,
      cipherSha256: null,
      cipherSize: null,
    };
  }
  if (!entry.blobId || !entry.cipherSha256 || entry.cipherSize === undefined) {
    throw new Error(`Upsert journal entry ${entry.opId} is missing blob fields`);
  }
  return {
    idempotencyKey: entry.idempotencyKey,
    fileId: entry.fileId,
    expectedBaseRev: entry.expectedBaseRev,
    op: "upsert",
    metaCiphertext: entry.metaCiphertext,
    blobId: entry.blobId,
    cipherSha256: entry.cipherSha256,
    cipherSize: entry.cipherSize,
  };
}
