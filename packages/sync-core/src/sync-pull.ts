import type { WireRevisionRecord } from "@ocs/protocol";
import { applyUnselectedInboundUpsert } from "./checkout/checkout-reconciler.js";
import {
  isPathSelectedByPolicy,
  type SelectiveCheckoutPolicy,
} from "./checkout/selective-checkout.js";
import type { PreservedConflictRecord } from "./conflict/conflict-namer.js";
import {
  applyOrResolveRemoteDelete,
  applyOrResolveRemoteUpsert,
  type InboundResolveOutcome,
  type MutableConflictPullState,
} from "./conflict/conflict-resolver.js";
import type { VaultSubkeys } from "./crypto/keys.js";
import {
  executeSnapshotPurgeAndPausePass,
  fetchCollapsedRemoteHeads,
} from "./migrations/compaction-reconciler.js";
import {
  migrateSyncStateSnapshot,
  SYNC_STATE_SCHEMA_VERSION,
} from "./migrations/state-migrations.js";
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
import type { BulkDeletePauseInfo, BulkDeleteThreshold } from "./safety/bulk-delete-guard.js";
import {
  findTrackedByFileId,
  mapLocalRawPathsByNfc,
  type SyncConflict,
} from "./sync-pull-inspection.js";

export type { SyncConflict };

export interface PullExecutionContext {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly deviceId?: string;
  readonly clientFormatVersion?: number;
  readonly subkeys: VaultSubkeys;
  readonly vaultStorage: VaultStorage;
  readonly stateStore: SyncStateStore;
  readonly echoGuard: EchoGuard;
  readonly clock?: Clock;
  readonly bulkDeleteThreshold?: BulkDeleteThreshold;
  readonly approveInboundBulkDelete?: boolean;
  readonly selectiveCheckout?: SelectiveCheckoutPolicy;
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
  deferredRemoteRecords: Record<string, WireRevisionRecord>;
  pausedInboundDeleteIds: Set<string>;
  readonly outboundBulkDeletePaused: boolean;
}

interface DecryptedInboundRecord {
  readonly record: WireRevisionRecord;
  readonly meta: RevisionMetadataEnvelope;
}

function toSnapshot(s: MutablePullState): SyncStateSnapshot {
  return {
    stateSchemaVersion: SYNC_STATE_SCHEMA_VERSION,
    vaultId: s.vaultId,
    lastSyncedSeq: s.lastSyncedSeq,
    filesByPath: { ...s.filesByPath },
    fileRevsById: { ...s.fileRevsById },
    pendingRemoteRecords: { ...s.pendingRemoteRecords },
    deferredRemoteRecords: { ...s.deferredRemoteRecords },
    pendingJournalEntries: s.pendingJournalEntries.map((e) => ({ ...e })),
    preservedConflictCount: s.preservedConflictCount,
    recentConflicts: s.recentConflicts.map((c) => ({ ...c })),
    pausedInboundDeleteIds: [...s.pausedInboundDeleteIds],
    outboundBulkDeletePaused: s.outboundBulkDeletePaused,
  };
}

async function decryptApplicableRecords(
  ctx: PullExecutionContext,
  state: MutablePullState,
  records: readonly WireRevisionRecord[],
): Promise<DecryptedInboundRecord[]> {
  const out: DecryptedInboundRecord[] = [];
  for (const record of records) {
    const alreadyAtRev = (state.fileRevsById[record.fileId] ?? 0) >= record.fileRev;
    const isDeferredUnmaterialized =
      state.deferredRemoteRecords[record.fileId] !== undefined &&
      findTrackedByFileId(state.filesByPath, record.fileId) === undefined;
    if (alreadyAtRev && !isDeferredUnmaterialized) {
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
    if (alreadyAtRev && !isPathSelectedByPolicy(meta.normalizedPath, ctx.selectiveCheckout)) {
      continue;
    }
    out.push({ record, meta });
  }
  return out;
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
  if (item.record.op === "delete") {
    delete state.deferredRemoteRecords[item.record.fileId];
    return applyOrResolveRemoteDelete({
      ctx: inboundCtx,
      state,
      record: item.record,
      existing,
      rawByNfc,
    });
  }
  if (!isPathSelectedByPolicy(item.meta.normalizedPath, ctx.selectiveCheckout)) {
    return applyUnselectedInboundUpsert({
      ctx: inboundCtx,
      state,
      record: item.record,
      meta: item.meta,
      existing,
      rawByNfc,
    });
  }
  const outcome = await applyOrResolveRemoteUpsert({
    ctx: inboundCtx,
    state,
    record: item.record,
    meta: item.meta,
    existing,
    rawByNfc,
  });
  if (outcome.kind !== "blocking_conflict") {
    delete state.deferredRemoteRecords[item.record.fileId];
  }
  return outcome;
}

function initMutablePullState(vaultId: string, loaded: SyncStateSnapshot): MutablePullState {
  const migrated = migrateSyncStateSnapshot(loaded, vaultId);
  return {
    vaultId,
    lastSyncedSeq: migrated.lastSyncedSeq,
    filesByPath: { ...migrated.filesByPath },
    fileRevsById: { ...migrated.fileRevsById },
    pendingRemoteRecords: { ...(migrated.pendingRemoteRecords ?? {}) },
    deferredRemoteRecords: { ...(migrated.deferredRemoteRecords ?? {}) },
    pendingJournalEntries: (migrated.pendingJournalEntries ?? []).map((e) => ({ ...e })),
    preservedConflictCount: migrated.preservedConflictCount ?? 0,
    recentConflicts: (migrated.recentConflicts ?? []).map((c) => ({ ...c })),
    pausedInboundDeleteIds: new Set<string>(migrated.pausedInboundDeleteIds ?? []),
    outboundBulkDeletePaused: migrated.outboundBulkDeletePaused ?? false,
    newlyPreservedConflicts: [],
  };
}

async function applyDecryptedBatch(params: {
  readonly ctx: PullExecutionContext;
  readonly clock: Clock;
  readonly state: MutablePullState;
  readonly decrypted: readonly DecryptedInboundRecord[];
  readonly pausedFileIds: ReadonlySet<string>;
  readonly rawByNfc: Map<string, string>;
}): Promise<{
  readonly appliedUpserts: number;
  readonly appliedDeletes: number;
  readonly conflicts: SyncConflict[];
  readonly needsFollowUpPush: boolean;
}> {
  const { ctx, clock, state, decrypted, pausedFileIds, rawByNfc } = params;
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
  return { appliedUpserts, appliedDeletes, conflicts, needsFollowUpPush };
}

export async function executeInboundPull(ctx: PullExecutionContext): Promise<PullSummary> {
  const clock = ctx.clock ?? { now: () => Date.now() };
  const state = initMutablePullState(ctx.vaultId, await ctx.stateStore.load());
  const rawByNfc = await mapLocalRawPathsByNfc(ctx.vaultStorage, ctx.customConfigDir);
  const { records, headVaultSeq, snapshotFileIds } = await fetchCollapsedRemoteHeads({
    ...ctx,
    lastSyncedSeq: state.lastSyncedSeq,
    fileRevsById: state.fileRevsById,
    pendingRemoteRecords: state.pendingRemoteRecords,
    deferredRemoteRecords: state.deferredRemoteRecords,
  });
  const decrypted = await decryptApplicableRecords(ctx, state, records);
  const purgePass = await executeSnapshotPurgeAndPausePass({
    ...ctx,
    clock,
    state,
    snapshotFileIds,
    deleteRecordFileIds: decrypted
      .filter((d) => d.record.op === "delete")
      .map((d) => d.record.fileId),
    rawByNfc,
  });
  const batch = await applyDecryptedBatch({
    ctx,
    clock,
    state,
    decrypted,
    pausedFileIds: purgePass.pausedFileIds,
    rawByNfc,
  });
  if (!(snapshotFileIds !== null && purgePass.pausedFileIds.size > 0)) {
    state.lastSyncedSeq = Math.max(state.lastSyncedSeq, headVaultSeq);
  }
  await ctx.stateStore.save(toSnapshot(state));
  return {
    appliedUpserts: batch.appliedUpserts,
    appliedDeletes: purgePass.appliedDeletes + batch.appliedDeletes,
    conflicts: batch.conflicts,
    preservedConflicts: state.newlyPreservedConflicts,
    needsFollowUpPush: purgePass.needsFollowUpPush || batch.needsFollowUpPush,
    bulkDeletePaused: purgePass.pauseInfo,
    lastSyncedSeq: state.lastSyncedSeq,
  };
}
