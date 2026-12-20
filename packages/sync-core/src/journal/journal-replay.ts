import { sha256Hex } from "../crypto/hash.js";
import { SyncApiError } from "../enrollment-client.js";
import type { Clock, SyncStateStore, TrackedFileState, VaultStorage } from "../ports.js";
import { EMPTY_PLAIN_SHA256, encryptRevisionMetadata } from "../revision-metadata.js";
import { commitRevision } from "../sync-api-client.js";
import { type BlobTransferEndpoint, generateOpaqueSyncId } from "../sync-blob-transfer.js";
import {
  advanceSeqOnCommit,
  dropJournalEntries,
  isPurgedRemoteFileError,
  type MutableJournalPushState,
  type PendingJournalEntry,
  putJournalEntry,
  snapshotFromJournalPushState,
  toCommitRequestFromJournal,
} from "./journal-types.js";

async function buildOrReuseDeleteJournalEntry(params: {
  readonly entries: readonly PendingJournalEntry[];
  readonly endpoint: BlobTransferEndpoint;
  readonly missing: TrackedFileState;
  readonly nowMs: number;
}): Promise<PendingJournalEntry> {
  const { entries, endpoint, missing, nowMs } = params;
  const reusable = entries.find(
    (e) =>
      e.op === "delete" && e.fileId === missing.fileId && e.expectedBaseRev === missing.fileRev,
  );
  const metaCiphertext =
    reusable?.metaCiphertext ??
    (await encryptRevisionMetadata(
      endpoint.subkeys.metadataKey,
      {
        normalizedPath: missing.path,
        mtime: nowMs,
        ctime: missing.ctime,
        plainSize: 0,
        plainSha256: EMPTY_PLAIN_SHA256,
        deleted: true,
      },
      { vaultId: endpoint.vaultId, fileId: missing.fileId, rev: missing.fileRev + 1 },
    ));
  if (reusable) {
    return {
      ...reusable,
      metaCiphertext,
      stage: "committing",
      attemptCount: reusable.attemptCount + 1,
    };
  }
  return {
    opId: generateOpaqueSyncId("op"),
    idempotencyKey: generateOpaqueSyncId("idem"),
    fileId: missing.fileId,
    op: "delete",
    path: missing.path,
    expectedBaseRev: missing.fileRev,
    plainSha256: EMPTY_PLAIN_SHA256,
    plainSize: 0,
    metaCiphertext,
    stage: "committing",
    enqueuedAt: nowMs,
    attemptCount: 1,
  };
}

export async function executeJournaledDelete(params: {
  readonly state: MutableJournalPushState;
  readonly stateStore: SyncStateStore;
  readonly endpoint: BlobTransferEndpoint;
  readonly missing: TrackedFileState;
  readonly clock: Clock;
}): Promise<{ readonly committed: boolean; readonly replayed: boolean }> {
  const { state, stateStore, endpoint, missing, clock } = params;
  const entry = await buildOrReuseDeleteJournalEntry({
    entries: state.pendingJournalEntries,
    endpoint,
    missing,
    nowMs: clock.now(),
  });
  dropJournalEntries(
    state,
    (e) => e.opId !== entry.opId && (e.fileId === missing.fileId || e.path === missing.path),
  );
  putJournalEntry(state, entry);
  await stateStore.save(snapshotFromJournalPushState(state));

  let outcome: Awaited<ReturnType<typeof commitRevision>>;
  try {
    outcome = await commitRevision({ ...endpoint, request: toCommitRequestFromJournal(entry) });
  } catch (err) {
    if (!isPurgedRemoteFileError(err, entry.expectedBaseRev)) throw err;
    dropJournalEntries(state, (e) => e.opId === entry.opId);
    delete state.filesByPath[missing.path];
    delete state.fileRevsById[missing.fileId];
    await stateStore.save(snapshotFromJournalPushState(state));
    return { committed: false, replayed: false };
  }
  if (outcome.outcome === "conflict") {
    state.pendingRemoteRecords[missing.fileId] = outcome.headRevision;
    state.needsCatchUpPull = true;
    await stateStore.save(snapshotFromJournalPushState(state));
    return { committed: false, replayed: false };
  }
  dropJournalEntries(state, (e) => e.opId === entry.opId);
  delete state.filesByPath[missing.path];
  state.fileRevsById[missing.fileId] = outcome.fileRev;
  advanceSeqOnCommit(state, outcome.vaultSeq);
  await stateStore.save(snapshotFromJournalPushState(state));
  return { committed: true, replayed: outcome.replayed };
}

async function checkDiskMatchesEntry(
  vaultStorage: VaultStorage,
  entry: PendingJournalEntry,
): Promise<{ readonly matches: boolean; readonly mtime: number; readonly ctime: number }> {
  const stat = await vaultStorage.stat(entry.path);
  if (entry.op === "delete") return { matches: stat === null, mtime: 0, ctime: 0 };
  if (stat === null || stat.size !== entry.plainSize) {
    return { matches: false, mtime: 0, ctime: 0 };
  }
  const sha = await sha256Hex(await vaultStorage.readBinary(entry.path));
  return { matches: sha === entry.plainSha256, mtime: stat.mtime, ctime: stat.ctime };
}

function recordReplayedCommit(
  state: MutableJournalPushState,
  entry: PendingJournalEntry,
  fileRev: number,
  vaultSeq: number,
  stat: { readonly mtime: number; readonly ctime: number },
): void {
  dropJournalEntries(state, (e) => e.opId === entry.opId);
  if (entry.op === "delete") {
    delete state.filesByPath[entry.path];
  } else {
    for (const [p, ex] of Object.entries(state.filesByPath)) {
      if (ex.fileId === entry.fileId && p !== entry.path) delete state.filesByPath[p];
    }
    state.filesByPath[entry.path] = {
      path: entry.path,
      fileId: entry.fileId,
      fileRev,
      plainSha256: entry.plainSha256,
      plainSize: entry.plainSize,
      blobId: entry.blobId ?? "",
      cipherSha256: entry.cipherSha256 ?? "",
      cipherSize: entry.cipherSize ?? 0,
      blobFileId: entry.blobFileId ?? entry.fileId,
      blobRev: entry.blobRev ?? fileRev,
      mtime: entry.mtime ?? stat.mtime,
      ctime: entry.ctime ?? stat.ctime,
    };
  }
  state.fileRevsById[entry.fileId] = fileRev;
  advanceSeqOnCommit(state, vaultSeq);
}

async function handleReplayFallbackError(
  state: MutableJournalPushState,
  stateStore: SyncStateStore,
  entry: PendingJournalEntry,
  err: unknown,
): Promise<boolean> {
  const isBlobMissing = err instanceof SyncApiError && err.code === "blob_missing";
  const isPurged = isPurgedRemoteFileError(err, entry.expectedBaseRev);
  if (!isBlobMissing && !isPurged) return false;

  if (isPurged) {
    delete state.filesByPath[entry.path];
    delete state.fileRevsById[entry.fileId];
    if (entry.op === "delete") {
      dropJournalEntries(state, (e) => e.opId === entry.opId);
      await stateStore.save(snapshotFromJournalPushState(state));
      return true;
    }
  }
  const requeued: PendingJournalEntry = {
    opId: entry.opId,
    idempotencyKey: generateOpaqueSyncId("idem"),
    fileId: isPurged ? generateOpaqueSyncId("file") : entry.fileId,
    op: "upsert",
    path: entry.path,
    expectedBaseRev: isPurged ? 0 : entry.expectedBaseRev,
    plainSha256: entry.plainSha256,
    plainSize: entry.plainSize,
    ...(entry.mtime !== undefined ? { mtime: entry.mtime } : {}),
    ...(entry.ctime !== undefined ? { ctime: entry.ctime } : {}),
    stage: "queued",
    enqueuedAt: entry.enqueuedAt,
    attemptCount: entry.attemptCount,
  };
  putJournalEntry(state, requeued);
  await stateStore.save(snapshotFromJournalPushState(state));
  return true;
}

async function replaySingleCommittingEntry(params: {
  readonly state: MutableJournalPushState;
  readonly stateStore: SyncStateStore;
  readonly vaultStorage: VaultStorage;
  readonly endpoint: BlobTransferEndpoint;
  readonly rawEntry: PendingJournalEntry;
}): Promise<{ readonly committedOp: "upsert" | "delete" | null; readonly replayed: boolean }> {
  const { state, stateStore, vaultStorage, endpoint, rawEntry } = params;
  const check = await checkDiskMatchesEntry(vaultStorage, rawEntry);
  if (!check.matches) return { committedOp: null, replayed: false };
  const entry: PendingJournalEntry = { ...rawEntry, attemptCount: rawEntry.attemptCount + 1 };
  putJournalEntry(state, entry);
  await stateStore.save(snapshotFromJournalPushState(state));

  let outcome: Awaited<ReturnType<typeof commitRevision>>;
  try {
    outcome = await commitRevision({ ...endpoint, request: toCommitRequestFromJournal(entry) });
  } catch (err) {
    if (await handleReplayFallbackError(state, stateStore, entry, err)) {
      return { committedOp: null, replayed: false };
    }
    throw err;
  }
  if (outcome.outcome === "conflict") {
    state.pendingRemoteRecords[entry.fileId] = outcome.headRevision;
    await stateStore.save(snapshotFromJournalPushState(state));
    return { committedOp: null, replayed: false };
  }
  recordReplayedCommit(state, entry, outcome.fileRev, outcome.vaultSeq, check);
  await stateStore.save(snapshotFromJournalPushState(state));
  return { committedOp: entry.op, replayed: outcome.replayed };
}

export async function replayCommittingJournalEntries(params: {
  readonly stateStore: SyncStateStore;
  readonly vaultStorage: VaultStorage;
  readonly endpoint: BlobTransferEndpoint;
}): Promise<{
  readonly pushedUpserts: number;
  readonly pushedDeletes: number;
  readonly replayedCount: number;
}> {
  const { stateStore, vaultStorage, endpoint } = params;
  const loaded = await stateStore.load();
  const candidates = (loaded.pendingJournalEntries ?? []).filter(
    (e) => e.stage === "committing" && e.metaCiphertext !== undefined,
  );
  if (candidates.length === 0) return { pushedUpserts: 0, pushedDeletes: 0, replayedCount: 0 };

  const state: MutableJournalPushState = {
    vaultId: endpoint.vaultId,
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
  let [pushedUpserts, pushedDeletes, replayedCount] = [0, 0, 0];
  for (const rawEntry of candidates) {
    const res = await replaySingleCommittingEntry({
      state,
      stateStore,
      vaultStorage,
      endpoint,
      rawEntry,
    });
    if (res.committedOp === "upsert") pushedUpserts += 1;
    if (res.committedOp === "delete") pushedDeletes += 1;
    if (res.replayed) replayedCount += 1;
  }
  return { pushedUpserts, pushedDeletes, replayedCount };
}
