import type { WireRevisionRecord } from "@ocs/protocol";
import { canonicalCaseKey } from "./path-policy.js";
import type { TrackedFileState, VaultStorage } from "./ports.js";
import type { EchoGuard, RevisionMetadataEnvelope } from "./revision-metadata.js";
import {
  type DiskFileProbe,
  readDiskSha256ForNfcPath,
  type SyncConflict,
} from "./sync-pull-inspection.js";

export type RecordApplyOutcome = "upsert" | "delete" | "conflict" | "noop";

export interface MutablePullFileMapState {
  filesByPath: Record<string, TrackedFileState>;
  fileRevsById: Record<string, number>;
}

export async function applyRemoteDelete(params: {
  readonly vaultStorage: VaultStorage;
  readonly echoGuard: EchoGuard;
  readonly state: MutablePullFileMapState;
  readonly record: WireRevisionRecord;
  readonly existing: TrackedFileState | undefined;
  readonly rawByNfc: Map<string, string>;
  readonly conflicts: SyncConflict[];
}): Promise<RecordApplyOutcome> {
  const { vaultStorage, echoGuard, state, record, existing, rawByNfc, conflicts } = params;
  if (!existing) {
    state.fileRevsById[record.fileId] = record.fileRev;
    return "noop";
  }
  const disk = await readDiskSha256ForNfcPath(vaultStorage, existing.path, rawByNfc);
  if (disk.exists && disk.sha256 !== existing.plainSha256) {
    conflicts.push({
      path: existing.path,
      fileId: record.fileId,
      reason: "local_modified_vs_remote_delete",
      message: `Local edits on "${existing.path}" conflict with remote deletion`,
    });
    return "conflict";
  }
  await echoGuard.runRemoteApply([existing.path], { [existing.path]: null }, async () => {
    if (disk.exists) {
      await vaultStorage.remove(disk.diskPath);
    }
  });
  delete state.filesByPath[existing.path];
  rawByNfc.delete(existing.path);
  state.fileRevsById[record.fileId] = record.fileRev;
  return "delete";
}

async function replaceWithAliasRollback(params: {
  readonly vaultStorage: VaultStorage;
  readonly aliasPaths: readonly string[];
  readonly targetPath: string;
  readonly plaintext: Uint8Array<ArrayBuffer>;
  readonly meta: RevisionMetadataEnvelope;
}): Promise<void> {
  const { vaultStorage, aliasPaths, targetPath, plaintext, meta } = params;
  const backups: Array<{ readonly path: string; readonly bytes: Uint8Array<ArrayBuffer> }> = [];
  for (const aliasPath of aliasPaths) {
    backups.push({ path: aliasPath, bytes: await vaultStorage.readBinary(aliasPath) });
    await vaultStorage.remove(aliasPath);
  }
  try {
    await vaultStorage.writeBinary(targetPath, plaintext, {
      mtime: meta.mtime,
      ctime: meta.ctime,
    });
  } catch (err) {
    for (const backup of backups) {
      await vaultStorage.writeBinary(backup.path, backup.bytes).catch(() => undefined);
    }
    throw err;
  }
}

export async function writeVerifiedRemoteFile(params: {
  readonly vaultStorage: VaultStorage;
  readonly echoGuard: EchoGuard;
  readonly targetPath: string;
  readonly meta: RevisionMetadataEnvelope;
  readonly plaintext: Uint8Array<ArrayBuffer>;
  readonly existing: TrackedFileState | undefined;
  readonly diskAtTarget: DiskFileProbe;
  readonly rawByNfc: Map<string, string>;
}): Promise<void> {
  const { vaultStorage, echoGuard, targetPath, meta, plaintext, existing, diskAtTarget, rawByNfc } =
    params;
  const affectedPaths =
    existing && existing.path !== targetPath ? [targetPath, existing.path] : [targetPath];
  const expectedHashes: Record<string, string | null> = { [targetPath]: meta.plainSha256 };
  if (existing && existing.path !== targetPath) expectedHashes[existing.path] = null;

  await echoGuard.runRemoteApply(affectedPaths, expectedHashes, async () => {
    const oldDisk =
      existing && existing.path !== targetPath
        ? await readDiskSha256ForNfcPath(vaultStorage, existing.path, rawByNfc)
        : null;
    const targetCaseKey = canonicalCaseKey(targetPath);
    const aliasesTarget = (p: string): boolean => canonicalCaseKey(p) === targetCaseKey;
    const preWriteAliases: string[] = [];
    if (oldDisk?.exists && aliasesTarget(oldDisk.diskPath)) preWriteAliases.push(oldDisk.diskPath);
    if (
      diskAtTarget.exists &&
      diskAtTarget.diskPath !== targetPath &&
      diskAtTarget.diskPath !== oldDisk?.diskPath &&
      aliasesTarget(diskAtTarget.diskPath)
    ) {
      preWriteAliases.push(diskAtTarget.diskPath);
    }
    await replaceWithAliasRollback({
      vaultStorage,
      aliasPaths: preWriteAliases,
      targetPath,
      plaintext,
      meta,
    });
    if (oldDisk?.exists && !aliasesTarget(oldDisk.diskPath)) {
      await vaultStorage.remove(oldDisk.diskPath);
    }
  });
}
