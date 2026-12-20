import type { CommitRevisionRequest, RevisionOp, WireRevisionRecord } from "@ocs/protocol";
import type { PreservedConflictRecord } from "../conflict/conflict-namer.js";
import { SyncApiError } from "../enrollment-client.js";
import type { SyncStateSnapshot, TrackedFileState } from "../ports.js";
import { generateOpaqueSyncId, type ResolvedBlobRef } from "../sync-blob-transfer.js";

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
  pendingJournalEntries: PendingJournalEntry[];
  readonly preservedConflictCount: number;
  readonly recentConflicts: readonly PreservedConflictRecord[];
  readonly pausedInboundDeleteIds: readonly string[];
  outboundBulkDeletePaused: boolean;
  needsCatchUpPull: boolean;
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
    vaultId: state.vaultId,
    lastSyncedSeq: state.lastSyncedSeq,
    filesByPath: { ...state.filesByPath },
    fileRevsById: { ...state.fileRevsById },
    pendingRemoteRecords: { ...state.pendingRemoteRecords },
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
