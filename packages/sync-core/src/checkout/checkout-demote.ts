import type { WireRevisionRecord } from "@ocs/protocol";
import { resolveUniqueConflictCopyPath } from "../conflict/conflict-namer.js";
import {
  clearJournalForFileOrPaths,
  type InboundConflictContext,
  type InboundResolveOutcome,
  type MutableConflictPullState,
  recordConflictEvent,
} from "../conflict/conflict-probe.js";
import type { VaultSubkeys } from "../crypto/keys.js";
import { migrateSyncStateSnapshot } from "../migrations/state-migrations.js";
import type { Clock, SyncStateStore, TrackedFileState, VaultStorage } from "../ports.js";
import {
  type EchoGuard,
  encryptRevisionMetadata,
  type RevisionMetadataEnvelope,
} from "../revision-metadata.js";
import { mapLocalRawPathsByNfc, readDiskSha256ForNfcPath } from "../sync-pull-inspection.js";
import {
  isPathSelectedByPolicy,
  normalizeSelectiveCheckoutPolicy,
  type SelectiveCheckoutPolicy,
} from "./selective-checkout.js";

export interface MutableCheckoutState extends MutableConflictPullState {
  readonly vaultId: string;
  lastSyncedSeq: number;
  pendingRemoteRecords: Record<string, WireRevisionRecord>;
  deferredRemoteRecords: Record<string, WireRevisionRecord>;
  pausedInboundDeleteIds: readonly string[];
  outboundBulkDeletePaused: boolean;
}

async function synthesizeDeferredRecordFromTracked(params: {
  readonly vaultId: string;
  readonly subkeys: VaultSubkeys;
  readonly tracked: TrackedFileState;
  readonly lastSyncedSeq: number;
  readonly deviceId?: string;
  readonly clock: Clock;
}): Promise<WireRevisionRecord | null> {
  const { vaultId, subkeys, tracked, lastSyncedSeq, deviceId, clock } = params;
  if (tracked.blobId.length === 0 || tracked.plainSize < 0) return null;
  const metaCiphertext = await encryptRevisionMetadata(
    subkeys.metadataKey,
    {
      normalizedPath: tracked.path,
      mtime: tracked.mtime,
      ctime: tracked.ctime,
      plainSize: tracked.plainSize,
      plainSha256: tracked.plainSha256,
      deleted: false,
      cipherSha256: tracked.cipherSha256,
      blobFileId: tracked.blobFileId,
      blobRev: tracked.blobRev,
    },
    { vaultId, fileId: tracked.fileId, rev: tracked.fileRev },
  );
  return {
    vaultSeq: Math.max(1, lastSyncedSeq),
    fileId: tracked.fileId,
    fileRev: tracked.fileRev,
    parentRev: Math.max(0, tracked.fileRev - 1),
    op: "upsert",
    metaCiphertext,
    blobId: tracked.blobId,
    cipherSha256: tracked.cipherSha256,
    cipherSize: Math.max(1, tracked.cipherSize),
    committedByDeviceId: deviceId ?? "local",
    committedAt: new Date(Math.max(0, tracked.mtime || clock.now())).toISOString(),
  };
}

async function preserveDivergentBeforeDemote(params: {
  readonly ctx: InboundConflictContext;
  readonly state: MutableConflictPullState & {
    deferredRemoteRecords: Record<string, WireRevisionRecord>;
  };
  readonly record: WireRevisionRecord;
  readonly existing: TrackedFileState;
  readonly diskPath: string;
  readonly rawByNfc: Map<string, string>;
}): Promise<InboundResolveOutcome> {
  const { ctx, state, record, existing, diskPath, rawByNfc } = params;
  const localBytes = await ctx.vaultStorage.readBinary(diskPath);
  const localStat = await ctx.vaultStorage.stat(diskPath);
  const copyPath = await resolveUniqueConflictCopyPath({
    vaultStorage: ctx.vaultStorage,
    originalPath: existing.path,
    epochMs: ctx.clock.now(),
    ...(ctx.deviceId !== undefined ? { deviceId: ctx.deviceId } : {}),
    existingPaths: rawByNfc.keys(),
  });
  await ctx.vaultStorage.writeBinary(
    copyPath,
    localBytes,
    localStat ? { mtime: localStat.mtime, ctime: localStat.ctime } : undefined,
  );
  rawByNfc.set(copyPath, copyPath);
  await ctx.echoGuard.runRemoteApply([existing.path], { [existing.path]: null }, async () => {
    await ctx.vaultStorage.remove(diskPath);
  });
  delete state.filesByPath[existing.path];
  rawByNfc.delete(existing.path);
  clearJournalForFileOrPaths(state, record.fileId, [existing.path]);
  state.deferredRemoteRecords[record.fileId] = record;
  state.fileRevsById[record.fileId] = record.fileRev;
  recordConflictEvent(state, {
    originalPath: existing.path,
    conflictCopyPath: copyPath,
    fileId: record.fileId,
    remoteRev: record.fileRev,
    resolution: "conflict_copy",
    occurredAt: new Date(ctx.clock.now()).toISOString(),
  });
  return { kind: "preserved_conflict", needsFollowUpPush: true };
}

export async function applyUnselectedInboundUpsert(params: {
  readonly ctx: InboundConflictContext;
  readonly state: MutableConflictPullState & {
    deferredRemoteRecords: Record<string, WireRevisionRecord>;
  };
  readonly record: WireRevisionRecord;
  readonly meta: RevisionMetadataEnvelope;
  readonly existing: TrackedFileState | undefined;
  readonly rawByNfc: Map<string, string>;
}): Promise<InboundResolveOutcome> {
  const { ctx, state, record, meta, existing, rawByNfc } = params;
  if (!existing) {
    state.deferredRemoteRecords[record.fileId] = record;
    state.fileRevsById[record.fileId] = record.fileRev;
    clearJournalForFileOrPaths(state, record.fileId, [meta.normalizedPath]);
    return { kind: "noop" };
  }
  const disk = await readDiskSha256ForNfcPath(ctx.vaultStorage, existing.path, rawByNfc);
  if (disk.exists && disk.sha256 !== existing.plainSha256) {
    return preserveDivergentBeforeDemote({
      ctx,
      state,
      record,
      existing,
      diskPath: disk.diskPath,
      rawByNfc,
    });
  }
  await ctx.echoGuard.runRemoteApply([existing.path], { [existing.path]: null }, async () => {
    if (disk.exists) await ctx.vaultStorage.remove(disk.diskPath);
  });
  delete state.filesByPath[existing.path];
  rawByNfc.delete(existing.path);
  clearJournalForFileOrPaths(state, record.fileId, [existing.path]);
  state.deferredRemoteRecords[record.fileId] = record;
  state.fileRevsById[record.fileId] = record.fileRev;
  return { kind: "delete" };
}

export interface DemoteUnselectedParams {
  readonly vaultId: string;
  readonly subkeys: VaultSubkeys;
  readonly vaultStorage: VaultStorage;
  readonly echoGuard: EchoGuard;
  readonly clock: Clock;
  readonly state: MutableCheckoutState;
  readonly policy?: SelectiveCheckoutPolicy;
  readonly pruneUnselectedLocalFiles?: boolean;
  readonly deviceId?: string;
  readonly rawByNfc: Map<string, string>;
}

export async function demoteUnselectedTrackedFiles(
  params: DemoteUnselectedParams,
): Promise<{ readonly demotedCount: number; readonly prunedLocalCount: number }> {
  const { vaultId, subkeys, vaultStorage, echoGuard, clock, state, policy, rawByNfc } = params;
  const normalized = normalizeSelectiveCheckoutPolicy(policy);
  let [demotedCount, prunedLocalCount] = [0, 0];

  for (const tracked of Object.values(state.filesByPath)) {
    if (isPathSelectedByPolicy(tracked.path, normalized)) continue;
    const prevDeferred = state.deferredRemoteRecords[tracked.fileId];
    if (!prevDeferred || prevDeferred.fileRev < tracked.fileRev) {
      const synthesized = await synthesizeDeferredRecordFromTracked({
        vaultId,
        subkeys,
        tracked,
        lastSyncedSeq: state.lastSyncedSeq,
        ...(params.deviceId !== undefined ? { deviceId: params.deviceId } : {}),
        clock,
      });
      if (synthesized) state.deferredRemoteRecords[tracked.fileId] = synthesized;
    }
    if (params.pruneUnselectedLocalFiles === true) {
      const disk = await readDiskSha256ForNfcPath(vaultStorage, tracked.path, rawByNfc);
      if (disk.exists && disk.sha256 === tracked.plainSha256) {
        await echoGuard.runRemoteApply([tracked.path], { [tracked.path]: null }, async () => {
          await vaultStorage.remove(disk.diskPath);
        });
        rawByNfc.delete(tracked.path);
        prunedLocalCount += 1;
      }
    }
    delete state.filesByPath[tracked.path];
    demotedCount += 1;
  }

  state.pendingJournalEntries = pruneUnselectedJournalEntries(
    state.pendingJournalEntries,
    normalized,
    rawByNfc,
  );
  return { demotedCount, prunedLocalCount };
}

function pruneUnselectedJournalEntries(
  entries: MutableCheckoutState["pendingJournalEntries"],
  policy: SelectiveCheckoutPolicy,
  rawByNfc: ReadonlyMap<string, string>,
): MutableCheckoutState["pendingJournalEntries"] {
  return entries.filter((entry) => {
    if (isPathSelectedByPolicy(entry.path, policy)) return true;
    if (entry.stage !== "committing") return false;
    return entry.op === "delete" || rawByNfc.has(entry.path);
  });
}

export async function ensureUnselectedTrackedDemoted(params: {
  readonly vaultId: string;
  readonly getSubkeys: () => Promise<VaultSubkeys>;
  readonly vaultStorage: VaultStorage;
  readonly stateStore: SyncStateStore;
  readonly echoGuard: EchoGuard;
  readonly clock: Clock;
  readonly policy: SelectiveCheckoutPolicy;
  readonly deviceId?: string;
  readonly customConfigDir?: string;
}): Promise<void> {
  const loaded = migrateSyncStateSnapshot(await params.stateStore.load(), params.vaultId);
  const hasUnselected = Object.values(loaded.filesByPath).some(
    (t) => !isPathSelectedByPolicy(t.path, params.policy),
  );
  if (!hasUnselected) return;
  const subkeys = await params.getSubkeys();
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
  await demoteUnselectedTrackedFiles({ ...params, subkeys, state, rawByNfc });
  await params.stateStore.save(migrateSyncStateSnapshot(state, params.vaultId));
}
