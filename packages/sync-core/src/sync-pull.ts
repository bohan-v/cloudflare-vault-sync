import type { WireRevisionRecord } from "@ocs/protocol";
import type { PreservedConflictRecord } from "./conflict/conflict-namer.js";
import {
  applyOrResolveRemoteDelete,
  applyOrResolveRemoteUpsert,
  type InboundResolveOutcome,
  type MutableConflictPullState,
} from "./conflict/conflict-resolver.js";
import type { VaultSubkeys } from "./crypto/keys.js";
import type {
  Clock,
  HttpTransport,
  SyncStateSnapshot,
  SyncStateStore,
  VaultStorage,
} from "./ports.js";
import {
  decryptRevisionMetadata,
  type EchoGuard,
  type RevisionMetadataEnvelope,
} from "./revision-metadata.js";
import {
  type BulkDeletePauseInfo,
  type BulkDeleteThreshold,
  DEFAULT_BULK_DELETE_THRESHOLD,
  evaluateBulkDeleteGuard,
} from "./safety/bulk-delete-guard.js";
import { pullChanges } from "./sync-api-client.js";
import {
  findTrackedByFileId,
  mapLocalRawPathsByNfc,
  readDiskSha256ForNfcPath,
  type SyncConflict,
} from "./sync-pull-inspection.js";

export type { SyncConflict };

export interface PullExecutionContext {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly deviceId?: string;
  readonly subkeys: VaultSubkeys;
  readonly vaultStorage: VaultStorage;
  readonly stateStore: SyncStateStore;
  readonly echoGuard: EchoGuard;
  readonly clock?: Clock;
  readonly bulkDeleteThreshold?: BulkDeleteThreshold;
  readonly approveInboundBulkDelete?: boolean;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
  readonly customConfigDir?: string;
}

export interface PullSummary {
  readonly appliedUpserts: number;
  readonly appliedDeletes: number;
  readonly conflicts: readonly SyncConflict[];
  readonly preservedConflicts: readonly PreservedConflictRecord[];
  readonly needsFollowUpPush: boolean;
  readonly bulkDeletePaused: BulkDeletePauseInfo | null;
  readonly lastSyncedSeq: number;
}

interface MutablePullState extends MutableConflictPullState {
  readonly vaultId: string;
  lastSyncedSeq: number;
  pendingRemoteRecords: Record<string, WireRevisionRecord>;
  pausedInboundDeleteIds: Set<string>;
  readonly outboundBulkDeletePaused: boolean;
}

interface DecryptedInboundRecord {
  readonly record: WireRevisionRecord;
  readonly meta: RevisionMetadataEnvelope;
}

function toSnapshot(s: MutablePullState): SyncStateSnapshot {
  return {
    vaultId: s.vaultId,
    lastSyncedSeq: s.lastSyncedSeq,
    filesByPath: { ...s.filesByPath },
    fileRevsById: { ...s.fileRevsById },
    pendingRemoteRecords: { ...s.pendingRemoteRecords },
    pendingJournalEntries: s.pendingJournalEntries.map((e) => ({ ...e })),
    preservedConflictCount: s.preservedConflictCount,
    recentConflicts: s.recentConflicts.map((c) => ({ ...c })),
    pausedInboundDeleteIds: [...s.pausedInboundDeleteIds],
    outboundBulkDeletePaused: s.outboundBulkDeletePaused,
  };
}

async function fetchCollapsedRemoteHeads(
  ctx: PullExecutionContext,
  state: MutablePullState,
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
      if (!prev || rec.fileRev >= prev.fileRev) latestByFile.set(rec.fileId, rec);
    }
    if (!page.hasMore || page.changes.length === 0) break;
  }
  const records = [...latestByFile.values()].sort((a, b) => a.vaultSeq - b.vaultSeq);
  return { records, headVaultSeq: Math.max(headVaultSeq, cursor) };
}

async function decryptApplicableRecords(
  ctx: PullExecutionContext,
  state: MutablePullState,
  records: readonly WireRevisionRecord[],
): Promise<DecryptedInboundRecord[]> {
  const out: DecryptedInboundRecord[] = [];
  for (const record of records) {
    if ((state.fileRevsById[record.fileId] ?? 0) >= record.fileRev) {
      delete state.pendingRemoteRecords[record.fileId];
      continue;
    }
    const meta = await decryptRevisionMetadata(ctx.subkeys.metadataKey, record.metaCiphertext, {
      vaultId: ctx.vaultId,
      fileId: record.fileId,
      rev: record.fileRev,
    });
    if (meta.deleted !== (record.op === "delete")) {
      throw new Error("RevisionMetadataEnvelope deleted flag contradicts wire op");
    }
    out.push({ record, meta });
  }
  return out;
}

async function collectDestructiveInboundDeletes(
  ctx: PullExecutionContext,
  state: MutablePullState,
  decrypted: readonly DecryptedInboundRecord[],
  rawByNfc: ReadonlyMap<string, string>,
): Promise<{
  readonly pausedFileIds: Set<string>;
  readonly pauseInfo: BulkDeletePauseInfo | null;
}> {
  const trackedCount = Object.keys(state.filesByPath).length;
  const candidatePaths: string[] = [];
  const candidateFileIds = new Set<string>();

  for (const { record } of decrypted) {
    if (record.op !== "delete") continue;
    const existing = findTrackedByFileId(state.filesByPath, record.fileId);
    if (!existing) continue;
    const disk = await readDiskSha256ForNfcPath(ctx.vaultStorage, existing.path, rawByNfc);
    if (disk.exists && disk.sha256 === existing.plainSha256) {
      candidatePaths.push(existing.path);
      candidateFileIds.add(record.fileId);
    }
  }

  if (ctx.approveInboundBulkDelete === true || candidateFileIds.size === 0) {
    state.pausedInboundDeleteIds = new Set<string>();
    return { pausedFileIds: new Set<string>(), pauseInfo: null };
  }
  const hasPriorPause = [...candidateFileIds].some((id) => state.pausedInboundDeleteIds.has(id));
  const triggered = evaluateBulkDeleteGuard({
    direction: "inbound",
    candidatePaths,
    trackedCount,
    threshold: ctx.bulkDeleteThreshold ?? DEFAULT_BULK_DELETE_THRESHOLD,
    approved: false,
  });
  if (triggered === null && !hasPriorPause) {
    state.pausedInboundDeleteIds = new Set<string>();
    return { pausedFileIds: new Set<string>(), pauseInfo: null };
  }
  state.pausedInboundDeleteIds = candidateFileIds;
  const pauseInfo: BulkDeletePauseInfo = triggered ?? {
    direction: "inbound",
    count: candidatePaths.length,
    samplePaths: [...candidatePaths].sort().slice(0, 10),
  };
  return { pausedFileIds: candidateFileIds, pauseInfo };
}

async function dispatchInboundRecord(
  ctx: PullExecutionContext,
  clock: Clock,
  state: MutablePullState,
  item: DecryptedInboundRecord,
  rawByNfc: Map<string, string>,
): Promise<InboundResolveOutcome> {
  const existing = findTrackedByFileId(state.filesByPath, item.record.fileId);
  const inboundCtx = { ...ctx, clock };
  return item.record.op === "delete"
    ? applyOrResolveRemoteDelete({
        ctx: inboundCtx,
        state,
        record: item.record,
        existing,
        rawByNfc,
      })
    : applyOrResolveRemoteUpsert({
        ctx: inboundCtx,
        state,
        record: item.record,
        meta: item.meta,
        existing,
        rawByNfc,
      });
}

function initMutablePullState(vaultId: string, loaded: SyncStateSnapshot): MutablePullState {
  return {
    vaultId,
    lastSyncedSeq: loaded.lastSyncedSeq,
    filesByPath: { ...loaded.filesByPath },
    fileRevsById: { ...loaded.fileRevsById },
    pendingRemoteRecords: { ...(loaded.pendingRemoteRecords ?? {}) },
    pendingJournalEntries: (loaded.pendingJournalEntries ?? []).map((e) => ({ ...e })),
    preservedConflictCount: loaded.preservedConflictCount ?? 0,
    recentConflicts: (loaded.recentConflicts ?? []).map((c) => ({ ...c })),
    pausedInboundDeleteIds: new Set<string>(loaded.pausedInboundDeleteIds ?? []),
    outboundBulkDeletePaused: loaded.outboundBulkDeletePaused ?? false,
    newlyPreservedConflicts: [],
  };
}

export async function executeInboundPull(ctx: PullExecutionContext): Promise<PullSummary> {
  const clock = ctx.clock ?? { now: () => Date.now() };
  const state = initMutablePullState(ctx.vaultId, await ctx.stateStore.load());
  const rawByNfc = await mapLocalRawPathsByNfc(ctx.vaultStorage, ctx.customConfigDir);
  const { records, headVaultSeq } = await fetchCollapsedRemoteHeads(ctx, state);
  const decrypted = await decryptApplicableRecords(ctx, state, records);
  const { pausedFileIds, pauseInfo } = await collectDestructiveInboundDeletes(
    ctx,
    state,
    decrypted,
    rawByNfc,
  );

  const conflicts: SyncConflict[] = [];
  let [appliedUpserts, appliedDeletes, needsFollowUpPush] = [0, 0, false];

  for (const item of decrypted) {
    if (pausedFileIds.has(item.record.fileId)) {
      state.pendingRemoteRecords[item.record.fileId] = item.record;
      continue;
    }
    const outcome = await dispatchInboundRecord(ctx, clock, state, item, rawByNfc);
    if (outcome.kind === "blocking_conflict") {
      conflicts.push(outcome.conflict);
      state.pendingRemoteRecords[item.record.fileId] = item.record;
    } else {
      delete state.pendingRemoteRecords[item.record.fileId];
      if (outcome.kind === "upsert") appliedUpserts += 1;
      if (outcome.kind === "delete") appliedDeletes += 1;
      if (outcome.kind === "preserved_conflict" && outcome.needsFollowUpPush) {
        needsFollowUpPush = true;
      }
    }
  }
  state.lastSyncedSeq = Math.max(state.lastSyncedSeq, headVaultSeq);
  await ctx.stateStore.save(toSnapshot(state));
  return {
    appliedUpserts,
    appliedDeletes,
    conflicts,
    preservedConflicts: state.newlyPreservedConflicts,
    needsFollowUpPush,
    bulkDeletePaused: pauseInfo,
    lastSyncedSeq: state.lastSyncedSeq,
  };
}
