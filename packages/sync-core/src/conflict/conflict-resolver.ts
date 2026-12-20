import type { WireRevisionRecord } from "@ocs/protocol";
import type { TrackedFileState } from "../ports.js";
import type { RevisionMetadataEnvelope } from "../revision-metadata.js";
import { writeVerifiedRemoteFile } from "../sync-pull-apply.js";
import {
  checkInboundCollisions,
  checkInboundLocalEditConflict,
  type DiskFileProbe,
  fetchAndVerifyRemotePlaintext,
  readDiskSha256ForNfcPath,
} from "../sync-pull-inspection.js";
import { resolveUniqueConflictCopyPath } from "./conflict-namer.js";
import {
  clearJournalForFileOrPaths,
  collectDivergentLocalProbes,
  type InboundConflictContext,
  type InboundResolveOutcome,
  type MutableConflictPullState,
  recordConflictEvent,
  setTrackedRemoteUpsert,
} from "./conflict-probe.js";

export type { InboundConflictContext, InboundResolveOutcome, MutableConflictPullState };

export async function applyOrResolveRemoteDelete(params: {
  readonly ctx: InboundConflictContext;
  readonly state: MutableConflictPullState;
  readonly record: WireRevisionRecord;
  readonly existing: TrackedFileState | undefined;
  readonly rawByNfc: Map<string, string>;
}): Promise<InboundResolveOutcome> {
  const { ctx, state, record, existing, rawByNfc } = params;
  if (!existing) {
    clearJournalForFileOrPaths(state, record.fileId, []);
    state.fileRevsById[record.fileId] = record.fileRev;
    return { kind: "noop" };
  }
  const disk = await readDiskSha256ForNfcPath(ctx.vaultStorage, existing.path, rawByNfc);
  if (disk.exists && disk.sha256 !== existing.plainSha256) {
    state.fileRevsById[record.fileId] = record.fileRev;
    state.filesByPath[existing.path] = {
      ...existing,
      fileRev: record.fileRev,
      plainSha256: "",
      plainSize: -1,
      mtime: -1,
    };
    clearJournalForFileOrPaths(state, record.fileId, [existing.path]);
    recordConflictEvent(state, {
      originalPath: existing.path,
      conflictCopyPath: null,
      fileId: record.fileId,
      remoteRev: record.fileRev,
      resolution: "kept_local_over_remote_delete",
      occurredAt: new Date(ctx.clock.now()).toISOString(),
    });
    return { kind: "preserved_conflict", needsFollowUpPush: true };
  }

  await ctx.echoGuard.runRemoteApply([existing.path], { [existing.path]: null }, async () => {
    if (disk.exists) await ctx.vaultStorage.remove(disk.diskPath);
  });
  delete state.filesByPath[existing.path];
  rawByNfc.delete(existing.path);
  state.fileRevsById[record.fileId] = record.fileRev;
  clearJournalForFileOrPaths(state, record.fileId, [existing.path]);
  return { kind: "delete" };
}

async function materializeConflictCopy(params: {
  readonly ctx: InboundConflictContext;
  readonly state: MutableConflictPullState;
  readonly rawByNfc: Map<string, string>;
  readonly diskProbe: DiskFileProbe;
  readonly logicalPath: string;
  readonly record: WireRevisionRecord;
}): Promise<string> {
  const { ctx, state, rawByNfc, diskProbe, logicalPath, record } = params;
  const localBytes = await ctx.vaultStorage.readBinary(diskProbe.diskPath);
  const localStat = await ctx.vaultStorage.stat(diskProbe.diskPath);
  const conflictCopyPath = await resolveUniqueConflictCopyPath({
    vaultStorage: ctx.vaultStorage,
    originalPath: logicalPath,
    epochMs: ctx.clock.now(),
    ...(ctx.deviceId !== undefined ? { deviceId: ctx.deviceId } : {}),
    existingPaths: rawByNfc.keys(),
  });
  await ctx.vaultStorage.writeBinary(
    conflictCopyPath,
    localBytes,
    localStat ? { mtime: localStat.mtime, ctime: localStat.ctime } : undefined,
  );
  rawByNfc.set(conflictCopyPath, conflictCopyPath);
  recordConflictEvent(state, {
    originalPath: logicalPath,
    conflictCopyPath,
    fileId: record.fileId,
    remoteRev: record.fileRev,
    resolution: "conflict_copy",
    occurredAt: new Date(ctx.clock.now()).toISOString(),
  });
  return conflictCopyPath;
}

interface UpsertApplyStepArgs {
  readonly ctx: InboundConflictContext;
  readonly state: MutableConflictPullState;
  readonly record: WireRevisionRecord;
  readonly meta: RevisionMetadataEnvelope;
  readonly existing: TrackedFileState | undefined;
  readonly diskAtTarget: DiskFileProbe;
  readonly diskAtExisting: DiskFileProbe | null;
  readonly rawByNfc: Map<string, string>;
}

async function writeAndCommitRemoteFile(
  args: UpsertApplyStepArgs,
  plaintext: Uint8Array<ArrayBuffer>,
): Promise<void> {
  const { ctx, state, record, meta, existing, diskAtTarget, rawByNfc } = args;
  const targetPath = meta.normalizedPath;
  await writeVerifiedRemoteFile({
    vaultStorage: ctx.vaultStorage,
    echoGuard: ctx.echoGuard,
    targetPath,
    meta,
    plaintext,
    existing,
    diskAtTarget,
    rawByNfc,
  });
  setTrackedRemoteUpsert({ state, rawByNfc, existing, record, meta });
  clearJournalForFileOrPaths(
    state,
    record.fileId,
    existing ? [targetPath, existing.path] : [targetPath],
  );
}

function tryAdoptOwnSupersededJournal(args: UpsertApplyStepArgs): boolean {
  const { state, record, meta, existing, diskAtTarget, rawByNfc } = args;
  const targetPath = meta.normalizedPath;
  const ownJournal = state.pendingJournalEntries.find(
    (j) =>
      j.fileId === record.fileId &&
      j.op === "upsert" &&
      j.path === targetPath &&
      j.plainSha256 === meta.plainSha256,
  );
  if (!ownJournal || !diskAtTarget.exists || diskAtTarget.sha256 === meta.plainSha256) {
    return false;
  }
  setTrackedRemoteUpsert({ state, rawByNfc, existing, record, meta });
  clearJournalForFileOrPaths(state, record.fileId, [targetPath]);
  return true;
}

async function resolveUpsertDivergence(args: UpsertApplyStepArgs): Promise<InboundResolveOutcome> {
  if (tryAdoptOwnSupersededJournal(args)) {
    return { kind: "upsert" };
  }
  const { ctx, state, record, meta, existing, diskAtTarget, diskAtExisting, rawByNfc } = args;
  const targetPath = meta.normalizedPath;
  const plaintext = await fetchAndVerifyRemotePlaintext({ ...ctx, record, meta });
  const divergent = collectDivergentLocalProbes({
    targetPath,
    existing,
    remotePlainSha256: meta.plainSha256,
    diskAtTarget,
    diskAtExisting,
    rawByNfc,
  });
  const createdCopies: string[] = [];
  try {
    for (const item of divergent) {
      createdCopies.push(
        await materializeConflictCopy({
          ctx,
          state,
          rawByNfc,
          diskProbe: item.probe,
          logicalPath: item.logicalPath,
          record,
        }),
      );
    }
    await writeAndCommitRemoteFile(args, plaintext);
  } catch (err) {
    for (const copyPath of createdCopies) {
      rawByNfc.delete(copyPath);
      await ctx.vaultStorage.remove(copyPath).catch(() => undefined);
    }
    throw err;
  }
  if (divergent.length === 0) {
    recordConflictEvent(state, {
      originalPath: targetPath,
      conflictCopyPath: null,
      fileId: record.fileId,
      remoteRev: record.fileRev,
      resolution: "restored_remote_over_local_delete",
      occurredAt: new Date(ctx.clock.now()).toISOString(),
    });
    return { kind: "preserved_conflict", needsFollowUpPush: false };
  }
  return { kind: "preserved_conflict", needsFollowUpPush: true };
}

export async function applyOrResolveRemoteUpsert(params: {
  readonly ctx: InboundConflictContext;
  readonly state: MutableConflictPullState;
  readonly record: WireRevisionRecord;
  readonly meta: RevisionMetadataEnvelope;
  readonly existing: TrackedFileState | undefined;
  readonly rawByNfc: Map<string, string>;
}): Promise<InboundResolveOutcome> {
  const { ctx, state, record, meta, existing, rawByNfc } = params;
  const targetPath = meta.normalizedPath;
  const collision = checkInboundCollisions({
    targetPath,
    record,
    filesByPath: state.filesByPath,
    rawByNfc,
  });
  if (collision !== null) return { kind: "blocking_conflict", conflict: collision };

  const diskAtTarget = await readDiskSha256ForNfcPath(ctx.vaultStorage, targetPath, rawByNfc);
  const diskAtExisting =
    !existing || existing.path === targetPath
      ? existing
        ? diskAtTarget
        : null
      : await readDiskSha256ForNfcPath(ctx.vaultStorage, existing.path, rawByNfc);
  const stepArgs: UpsertApplyStepArgs = { ...params, diskAtTarget, diskAtExisting };
  const conflict = checkInboundLocalEditConflict({
    ...stepArgs,
    targetPath,
    remotePlainSha256: meta.plainSha256,
    filesByPath: state.filesByPath,
  });
  if (conflict !== null) return resolveUpsertDivergence(stepArgs);

  if (
    (!existing || existing.path === targetPath) &&
    diskAtTarget.exists &&
    diskAtTarget.sha256 === meta.plainSha256 &&
    diskAtTarget.diskPath === targetPath
  ) {
    setTrackedRemoteUpsert({ state, rawByNfc, existing, record, meta });
    clearJournalForFileOrPaths(state, record.fileId, [targetPath]);
    return { kind: "upsert" };
  }
  const plaintext = await fetchAndVerifyRemotePlaintext({ ...ctx, record, meta });
  await writeAndCommitRemoteFile(stepArgs, plaintext);
  return { kind: "upsert" };
}
