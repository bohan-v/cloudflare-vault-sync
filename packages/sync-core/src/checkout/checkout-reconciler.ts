import type { PreservedConflictRecord } from "../conflict/conflict-namer.js";
import { applyOrResolveRemoteUpsert } from "../conflict/conflict-resolver.js";
import type { VaultSubkeys } from "../crypto/keys.js";
import { migrateSyncStateSnapshot } from "../migrations/state-migrations.js";
import type { Clock, HttpTransport, SyncStateStore, VaultStorage } from "../ports.js";
import { decryptRevisionMetadata, type EchoGuard } from "../revision-metadata.js";
import { mapLocalRawPathsByNfc, type SyncConflict } from "../sync-pull-inspection.js";
import {
  applyUnselectedInboundUpsert,
  demoteUnselectedTrackedFiles,
  ensureUnselectedTrackedDemoted,
  type MutableCheckoutState,
} from "./checkout-demote.js";
import {
  isPathSelectedByPolicy,
  normalizeSelectiveCheckoutPolicy,
  type SelectiveCheckoutPolicy,
  type UpdateSelectiveCheckoutOptions,
} from "./selective-checkout.js";

export {
  applyUnselectedInboundUpsert,
  demoteUnselectedTrackedFiles,
  ensureUnselectedTrackedDemoted,
  type MutableCheckoutState,
};

export interface CheckoutReconcileSummary {
  readonly materializedCount: number;
  readonly demotedCount: number;
  readonly prunedLocalCount: number;
  readonly conflicts: readonly SyncConflict[];
  readonly preservedConflicts: readonly PreservedConflictRecord[];
  readonly needsFollowUpPush: boolean;
}

export interface ReconcileCheckoutSelectionParams {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly deviceId?: string;
  readonly clientFormatVersion?: number;
  readonly subkeys: VaultSubkeys;
  readonly vaultStorage: VaultStorage;
  readonly stateStore: SyncStateStore;
  readonly echoGuard: EchoGuard;
  readonly clock: Clock;
  readonly policy: SelectiveCheckoutPolicy;
  readonly options?: UpdateSelectiveCheckoutOptions;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
  readonly customConfigDir?: string;
}

async function materializeSelectedDeferredRecords(
  params: ReconcileCheckoutSelectionParams,
  state: MutableCheckoutState,
  policy: SelectiveCheckoutPolicy,
  rawByNfc: Map<string, string>,
): Promise<{
  readonly materializedCount: number;
  readonly conflicts: SyncConflict[];
  readonly needsFollowUpPush: boolean;
}> {
  let [materializedCount, needsFollowUpPush] = [0, false];
  const conflicts: SyncConflict[] = [];
  const deferredList = Object.values(state.deferredRemoteRecords).sort(
    (a, b) => a.vaultSeq - b.vaultSeq,
  );
  for (const record of deferredList) {
    if (record.op === "delete") {
      delete state.deferredRemoteRecords[record.fileId];
      continue;
    }
    const meta = await decryptRevisionMetadata(params.subkeys.metadataKey, record.metaCiphertext, {
      vaultId: params.vaultId,
      fileId: record.fileId,
      rev: record.fileRev,
    });
    if (!isPathSelectedByPolicy(meta.normalizedPath, policy)) continue;
    const outcome = await applyOrResolveRemoteUpsert({
      ctx: params,
      state,
      record,
      meta,
      existing: undefined,
      rawByNfc,
    });
    if (outcome.kind === "blocking_conflict") {
      conflicts.push(outcome.conflict);
      continue;
    }
    delete state.deferredRemoteRecords[record.fileId];
    materializedCount += 1;
    if (outcome.kind === "preserved_conflict" && outcome.needsFollowUpPush) {
      needsFollowUpPush = true;
    }
  }
  return { materializedCount, conflicts, needsFollowUpPush };
}

export async function reconcileCheckoutSelection(
  params: ReconcileCheckoutSelectionParams,
): Promise<CheckoutReconcileSummary> {
  const normalizedPolicy = normalizeSelectiveCheckoutPolicy(params.policy);
  const loaded = migrateSyncStateSnapshot(await params.stateStore.load(), params.vaultId);
  const state: MutableCheckoutState = {
    vaultId: params.vaultId,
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
    newlyPreservedConflicts: [],
  };
  const rawByNfc = await mapLocalRawPathsByNfc(params.vaultStorage, params.customConfigDir);
  const demoted = await demoteUnselectedTrackedFiles({
    ...params,
    state,
    policy: normalizedPolicy,
    ...(params.options?.pruneUnselectedLocalFiles !== undefined
      ? { pruneUnselectedLocalFiles: params.options.pruneUnselectedLocalFiles }
      : {}),
    rawByNfc,
  });
  const materialized = await materializeSelectedDeferredRecords(
    params,
    state,
    normalizedPolicy,
    rawByNfc,
  );
  await params.stateStore.save(migrateSyncStateSnapshot(state, params.vaultId));
  return {
    materializedCount: materialized.materializedCount,
    demotedCount: demoted.demotedCount,
    prunedLocalCount: demoted.prunedLocalCount,
    conflicts: materialized.conflicts,
    preservedConflicts: state.newlyPreservedConflicts,
    needsFollowUpPush: materialized.needsFollowUpPush,
  };
}
