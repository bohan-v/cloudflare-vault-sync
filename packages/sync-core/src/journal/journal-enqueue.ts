import type { SelectiveCheckoutPolicy } from "../checkout/selective-checkout.js";
import { migrateSyncStateSnapshot } from "../migrations/state-migrations.js";
import type {
  Clock,
  SyncStateSnapshot,
  SyncStateStore,
  TrackedFileState,
  VaultStorage,
} from "../ports.js";
import { EMPTY_PLAIN_SHA256 } from "../revision-metadata.js";
import { generateOpaqueSyncId } from "../sync-blob-transfer.js";
import type { SyncConflict } from "../sync-pull-inspection.js";
import {
  buildOutboundScanPlan,
  type LocalCandidate,
  type LocalScanPlan,
} from "../sync-push-scan.js";
import type { PendingJournalEntry } from "./journal-types.js";

function buildQueuedUpsertEntry(params: {
  readonly prior: readonly PendingJournalEntry[];
  readonly candidate: LocalCandidate;
  readonly baseEntry: TrackedFileState | undefined;
  readonly nowMs: number;
}): PendingJournalEntry {
  const { prior, candidate, baseEntry, nowMs } = params;
  const expectedBaseRev = baseEntry?.fileRev ?? 0;
  const exact = prior.find(
    (e) =>
      e.op === "upsert" &&
      e.path === candidate.normalizedPath &&
      e.expectedBaseRev === expectedBaseRev &&
      e.plainSha256 === candidate.plainSha256 &&
      e.plainSize === candidate.bytes.byteLength,
  );
  if (exact) return exact;

  const priorCreate = !baseEntry
    ? prior.find((e) => e.path === candidate.normalizedPath && e.expectedBaseRev === 0)
    : undefined;
  return {
    opId: generateOpaqueSyncId("op"),
    idempotencyKey: generateOpaqueSyncId("idem"),
    fileId: baseEntry?.fileId ?? priorCreate?.fileId ?? generateOpaqueSyncId("file"),
    op: "upsert",
    path: candidate.normalizedPath,
    expectedBaseRev,
    plainSha256: candidate.plainSha256,
    plainSize: candidate.bytes.byteLength,
    mtime: candidate.mtime,
    ctime: candidate.ctime,
    stage: "queued",
    enqueuedAt: nowMs,
    attemptCount: 0,
  };
}

function buildQueuedDeleteEntry(
  prior: readonly PendingJournalEntry[],
  missing: TrackedFileState,
  nowMs: number,
): PendingJournalEntry {
  const exact = prior.find(
    (e) =>
      e.op === "delete" && e.fileId === missing.fileId && e.expectedBaseRev === missing.fileRev,
  );
  if (exact) return exact;
  return {
    opId: generateOpaqueSyncId("op"),
    idempotencyKey: generateOpaqueSyncId("idem"),
    fileId: missing.fileId,
    op: "delete",
    path: missing.path,
    expectedBaseRev: missing.fileRev,
    plainSha256: EMPTY_PLAIN_SHA256,
    plainSize: 0,
    stage: "queued",
    enqueuedAt: nowMs,
    attemptCount: 0,
  };
}

function mergeScannedJournalEntries(params: {
  readonly loaded: SyncStateSnapshot;
  readonly plan: LocalScanPlan;
  readonly nowMs: number;
}): PendingJournalEntry[] {
  const { loaded, plan, nowMs } = params;
  const prior = loaded.pendingJournalEntries ?? [];
  const nextEntries: PendingJournalEntry[] = [];
  const seenOpIds = new Set<string>();

  for (const existing of prior) {
    if (existing.stage === "committing") {
      nextEntries.push(existing);
      seenOpIds.add(existing.opId);
    }
  }
  for (const candidate of plan.changed) {
    const baseEntry =
      loaded.filesByPath[candidate.normalizedPath] ??
      plan.renamedFromByNewPath.get(candidate.normalizedPath);
    const entry = buildQueuedUpsertEntry({ prior, candidate, baseEntry, nowMs });
    if (!seenOpIds.has(entry.opId)) {
      nextEntries.push(entry);
      seenOpIds.add(entry.opId);
    }
  }
  for (const missing of plan.remainingMissing) {
    const entry = buildQueuedDeleteEntry(prior, missing, nowMs);
    if (!seenOpIds.has(entry.opId)) {
      nextEntries.push(entry);
      seenOpIds.add(entry.opId);
    }
  }
  return nextEntries;
}

function haveJournalEntriesChanged(
  before: readonly PendingJournalEntry[],
  after: readonly PendingJournalEntry[],
): boolean {
  if (before.length !== after.length) return true;
  for (let i = 0; i < before.length; i += 1) {
    if (before[i]?.opId !== after[i]?.opId || before[i]?.stage !== after[i]?.stage) {
      return true;
    }
  }
  return false;
}

export async function enqueueLocalMutationsToJournal(params: {
  readonly vaultId: string;
  readonly vaultStorage: VaultStorage;
  readonly stateStore: SyncStateStore;
  readonly pendingRenames: ReadonlyMap<string, string>;
  readonly clock: Clock;
  readonly selectiveCheckout?: SelectiveCheckoutPolicy;
  readonly customConfigDir?: string;
}): Promise<void> {
  const { vaultId, vaultStorage, stateStore, pendingRenames, clock, customConfigDir } = params;
  const loaded = migrateSyncStateSnapshot(await stateStore.load(), vaultId);
  const preScanTracked = Object.values(loaded.filesByPath);
  const scanFilesCopy: Record<string, TrackedFileState> = { ...loaded.filesByPath };
  const scanConflicts: SyncConflict[] = [];
  const plan = await buildOutboundScanPlan({
    vaultStorage,
    preScanTracked,
    filesByPath: scanFilesCopy,
    pendingRenames: new Map(pendingRenames),
    conflicts: scanConflicts,
    ...(params.selectiveCheckout ? { selectiveCheckout: params.selectiveCheckout } : {}),
    ...(customConfigDir !== undefined ? { customConfigDir } : {}),
  });

  const prior = loaded.pendingJournalEntries ?? [];
  const nextEntries = mergeScannedJournalEntries({ loaded, plan, nowMs: clock.now() });
  if (!haveJournalEntriesChanged(prior, nextEntries)) return;
  await stateStore.save({ ...loaded, vaultId, pendingJournalEntries: nextEntries });
}
