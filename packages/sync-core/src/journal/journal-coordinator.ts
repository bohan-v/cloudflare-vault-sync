import { SyncApiError } from "../enrollment-client.js";
import type { Clock, SyncStateStore, TrackedFileState } from "../ports.js";
import { encryptRevisionMetadata } from "../revision-metadata.js";
import { commitRevision } from "../sync-api-client.js";
import {
  type BlobTransferEndpoint,
  encryptAndUploadFreshBlob,
  findDeduplicatedBlob,
  generateOpaqueSyncId,
  type ResolvedBlobRef,
} from "../sync-blob-transfer.js";
import type { LocalCandidate } from "../sync-push-scan.js";
import {
  dropJournalEntries,
  isPurgedRemoteFileError,
  type MutableJournalPushState,
  type PendingJournalEntry,
  putJournalEntry,
  readExistingJournalRef,
  resolveCandidateFileTarget,
  snapshotFromJournalPushState,
  toCommitRequestFromJournal,
} from "./journal-types.js";

export { executeJournaledDelete, replayCommittingJournalEntries } from "./journal-replay.js";
export { resolveCandidateFileTarget };

export interface JournalUpsertResult {
  readonly committed: boolean;
  readonly replayed: boolean;
  readonly uploaded: number;
  readonly deduplicated: number;
  readonly finalRef: ResolvedBlobRef;
  readonly fileId: string;
  readonly fileRev?: number;
  readonly vaultSeq?: number;
}

async function encryptUpsertMetadata(
  endpoint: BlobTransferEndpoint,
  candidate: LocalCandidate,
  fileId: string,
  nextRev: number,
  ref: ResolvedBlobRef,
): Promise<string> {
  return encryptRevisionMetadata(
    endpoint.subkeys.metadataKey,
    {
      normalizedPath: candidate.normalizedPath,
      mtime: candidate.mtime,
      ctime: candidate.ctime,
      plainSize: candidate.bytes.byteLength,
      plainSha256: candidate.plainSha256,
      deleted: false,
      cipherSha256: ref.cipherSha256,
      blobFileId: ref.blobFileId,
      blobRev: ref.blobRev,
    },
    { vaultId: endpoint.vaultId, fileId, rev: nextRev },
  );
}

interface PreparedBlobStep {
  readonly entry: PendingJournalEntry;
  readonly ref: ResolvedBlobRef;
  readonly uploaded: number;
  readonly deduplicated: number;
}

async function ensureJournalBlobReady(params: {
  readonly state: MutableJournalPushState;
  readonly stateStore: SyncStateStore;
  readonly endpoint: BlobTransferEndpoint;
  readonly candidate: LocalCandidate;
  readonly entry: PendingJournalEntry;
  readonly dedupPool: readonly TrackedFileState[];
}): Promise<PreparedBlobStep> {
  const { state, stateStore, endpoint, candidate, entry, dedupPool } = params;
  const cachedRef = readExistingJournalRef(entry);
  if (cachedRef !== null) return { entry, ref: cachedRef, uploaded: 0, deduplicated: 0 };

  const nextRev = entry.expectedBaseRev + 1;
  const ref =
    findDeduplicatedBlob(candidate.plainSha256, dedupPool) ??
    (await encryptAndUploadFreshBlob({ endpoint, candidate, fileId: entry.fileId, nextRev }));
  const metaCiphertext = await encryptUpsertMetadata(
    endpoint,
    candidate,
    entry.fileId,
    nextRev,
    ref,
  );
  const updated: PendingJournalEntry = {
    ...entry,
    blobId: ref.blobId,
    cipherSha256: ref.cipherSha256,
    cipherSize: ref.cipherSize,
    blobFileId: ref.blobFileId,
    blobRev: ref.blobRev,
    metaCiphertext,
    stage: "blob_uploaded",
  };
  putJournalEntry(state, updated);
  await stateStore.save(snapshotFromJournalPushState(state));
  return {
    entry: updated,
    ref,
    uploaded: ref.deduplicated ? 0 : 1,
    deduplicated: ref.deduplicated ? 1 : 0,
  };
}

async function commitPreparedEntry(params: {
  readonly state: MutableJournalPushState;
  readonly stateStore: SyncStateStore;
  readonly endpoint: BlobTransferEndpoint;
  readonly entry: PendingJournalEntry;
}): Promise<{
  readonly outcome: Awaited<ReturnType<typeof commitRevision>>;
  readonly committing: PendingJournalEntry;
}> {
  const { state, stateStore, endpoint, entry } = params;
  const committing: PendingJournalEntry = { ...entry, stage: "committing" };
  putJournalEntry(state, committing);
  await stateStore.save(snapshotFromJournalPushState(state));
  const outcome = await commitRevision({
    ...endpoint,
    request: toCommitRequestFromJournal(committing),
  });
  return { outcome, committing };
}

function buildRecoveryRetrySeed(e: PendingJournalEntry, resetFileId: boolean): PendingJournalEntry {
  return {
    opId: e.opId,
    idempotencyKey: generateOpaqueSyncId("idem"),
    fileId: resetFileId ? generateOpaqueSyncId("file") : e.fileId,
    op: "upsert",
    path: e.path,
    expectedBaseRev: resetFileId ? 0 : e.expectedBaseRev,
    plainSha256: e.plainSha256,
    plainSize: e.plainSize,
    ...(e.mtime !== undefined ? { mtime: e.mtime } : {}),
    ...(e.ctime !== undefined ? { ctime: e.ctime } : {}),
    stage: "queued",
    enqueuedAt: e.enqueuedAt,
    attemptCount: e.attemptCount + 1,
  };
}

async function commitOrRecoverMissingBlob(params: {
  readonly state: MutableJournalPushState;
  readonly stateStore: SyncStateStore;
  readonly endpoint: BlobTransferEndpoint;
  readonly candidate: LocalCandidate;
  readonly prepared: PreparedBlobStep;
}): Promise<{
  readonly outcome: Awaited<ReturnType<typeof commitRevision>>;
  readonly finalEntry: PendingJournalEntry;
  readonly ref: ResolvedBlobRef;
  readonly uploaded: number;
  readonly deduplicated: number;
}> {
  const { state, stateStore, endpoint, candidate, prepared } = params;
  try {
    const res = await commitPreparedEntry({ state, stateStore, endpoint, entry: prepared.entry });
    return { ...prepared, outcome: res.outcome, finalEntry: res.committing };
  } catch (err) {
    const isBlobMissing = err instanceof SyncApiError && err.code === "blob_missing";
    const isPurged = isPurgedRemoteFileError(err, prepared.entry.expectedBaseRev);
    if (!isBlobMissing && !isPurged) throw err;
    if (isPurged) delete state.fileRevsById[prepared.entry.fileId];
    const fresh = await ensureJournalBlobReady({
      state,
      stateStore,
      endpoint,
      candidate,
      entry: buildRecoveryRetrySeed(prepared.entry, isPurged),
      dedupPool: [],
    });
    const sent = await commitPreparedEntry({ state, stateStore, endpoint, entry: fresh.entry });
    return {
      outcome: sent.outcome,
      finalEntry: sent.committing,
      ref: fresh.ref,
      uploaded: prepared.uploaded + fresh.uploaded,
      deduplicated: 0,
    };
  }
}

function createInitialUpsertJournalEntry(params: {
  readonly entries: readonly PendingJournalEntry[];
  readonly candidate: LocalCandidate;
  readonly fileId: string;
  readonly expectedBaseRev: number;
  readonly nowMs: number;
}): PendingJournalEntry {
  const { entries, candidate, fileId, expectedBaseRev, nowMs } = params;
  const reusable = entries.find(
    (e) =>
      e.op === "upsert" &&
      e.fileId === fileId &&
      e.path === candidate.normalizedPath &&
      e.expectedBaseRev === expectedBaseRev &&
      e.plainSha256 === candidate.plainSha256 &&
      e.plainSize === candidate.bytes.byteLength,
  );
  if (reusable) return { ...reusable, attemptCount: reusable.attemptCount + 1 };
  return {
    opId: generateOpaqueSyncId("op"),
    idempotencyKey: generateOpaqueSyncId("idem"),
    fileId,
    op: "upsert",
    path: candidate.normalizedPath,
    expectedBaseRev,
    plainSha256: candidate.plainSha256,
    plainSize: candidate.bytes.byteLength,
    mtime: candidate.mtime,
    ctime: candidate.ctime,
    stage: "queued",
    enqueuedAt: nowMs,
    attemptCount: 1,
  };
}

async function finalizeUpsertSend(
  state: MutableJournalPushState,
  stateStore: SyncStateStore,
  sent: Awaited<ReturnType<typeof commitOrRecoverMissingBlob>>,
): Promise<JournalUpsertResult> {
  const fileId = sent.finalEntry.fileId;
  const base = {
    uploaded: sent.uploaded,
    deduplicated: sent.deduplicated,
    finalRef: sent.ref,
    fileId,
  };
  if (sent.outcome.outcome === "conflict") {
    state.pendingRemoteRecords[fileId] = sent.outcome.headRevision;
    state.needsCatchUpPull = true;
    await stateStore.save(snapshotFromJournalPushState(state));
    return { ...base, committed: false, replayed: false };
  }
  dropJournalEntries(state, (e) => e.opId === sent.finalEntry.opId);
  return {
    ...base,
    committed: true,
    replayed: sent.outcome.replayed,
    fileRev: sent.outcome.fileRev,
    vaultSeq: sent.outcome.vaultSeq,
  };
}

export async function executeJournaledUpsert(params: {
  readonly state: MutableJournalPushState;
  readonly stateStore: SyncStateStore;
  readonly endpoint: BlobTransferEndpoint;
  readonly candidate: LocalCandidate;
  readonly fileId: string;
  readonly expectedBaseRev: number;
  readonly dedupPool: readonly TrackedFileState[];
  readonly clock: Clock;
}): Promise<JournalUpsertResult> {
  const { state, stateStore, endpoint, candidate, fileId, expectedBaseRev, dedupPool, clock } =
    params;
  const entry = createInitialUpsertJournalEntry({
    entries: state.pendingJournalEntries,
    candidate,
    fileId,
    expectedBaseRev,
    nowMs: clock.now(),
  });
  dropJournalEntries(
    state,
    (e) => e.opId !== entry.opId && (e.fileId === fileId || e.path === candidate.normalizedPath),
  );
  putJournalEntry(state, entry);
  await stateStore.save(snapshotFromJournalPushState(state));

  const prepared = await ensureJournalBlobReady({
    state,
    stateStore,
    endpoint,
    candidate,
    entry,
    dedupPool,
  });
  const sent = await commitOrRecoverMissingBlob({
    state,
    stateStore,
    endpoint,
    candidate,
    prepared,
  });
  return finalizeUpsertSend(state, stateStore, sent);
}
