import type { WireRevisionRecord } from "@ocs/protocol";
import { validateVaultPath } from "../path-policy.js";
import type { Clock, SyncStateStore, VaultStorage } from "../ports.js";
import { fetchAndVerifyRemotePlaintext } from "../sync-pull-inspection.js";
import {
  decryptWireRevision,
  fetchWireFileRevisions,
  type HistoryEndpointAuth,
  resolveSubkeys,
} from "./history-client.js";

export interface RestoreRevisionOptions extends HistoryEndpointAuth {
  readonly vaultStorage: VaultStorage;
  readonly stateStore?: SyncStateStore;
  readonly fileId: string;
  readonly fileRev: number;
  readonly targetPath?: string;
  readonly clock?: Clock;
  readonly customConfigDir?: string;
}

export interface RestoreRevisionResult {
  readonly fileId: string;
  readonly restoredFromRev: number;
  readonly targetPath: string;
  readonly plainSha256: string;
  readonly plainSize: number;
}

function selectPayloadRevision(
  revisions: readonly WireRevisionRecord[],
  requestedRev: number,
): { readonly requested: WireRevisionRecord; readonly contentRev: WireRevisionRecord } {
  const requested = revisions.find((r) => r.fileRev === requestedRev);
  if (!requested) throw new Error(`Revision ${requestedRev} not found`);
  if (requested.op === "upsert") return { requested, contentRev: requested };
  const priorUpsert = [...revisions]
    .filter((r) => r.op === "upsert" && r.fileRev < requested.fileRev)
    .sort((a, b) => b.fileRev - a.fileRev)[0];
  if (!priorUpsert) {
    throw new Error(`No recoverable upsert revision exists prior to delete rev ${requestedRev}`);
  }
  return { requested, contentRev: priorUpsert };
}

async function rebindSoftDeletedFileInState(
  stateStore: SyncStateStore | undefined,
  revisions: readonly WireRevisionRecord[],
  fileId: string,
  targetPath: string,
  ctime: number,
): Promise<void> {
  if (!stateStore) return;
  const head = [...revisions].sort((a, b) => b.fileRev - a.fileRev)[0];
  if (head?.op !== "delete") return;
  const loaded = await stateStore.load();
  if (loaded.filesByPath[targetPath] !== undefined) return;
  if (Object.values(loaded.filesByPath).some((f) => f.fileId === fileId)) return;
  await stateStore.save({
    ...loaded,
    filesByPath: {
      ...loaded.filesByPath,
      [targetPath]: {
        path: targetPath,
        fileId,
        fileRev: head.fileRev,
        plainSha256: "",
        plainSize: -1,
        blobId: "",
        cipherSha256: "",
        cipherSize: 0,
        blobFileId: fileId,
        blobRev: head.fileRev,
        mtime: -1,
        ctime,
      },
    },
    fileRevsById: { ...loaded.fileRevsById, [fileId]: head.fileRev },
  });
}

export async function restoreRevision(
  options: RestoreRevisionOptions,
): Promise<RestoreRevisionResult> {
  const [subkeys, wire] = await Promise.all([
    resolveSubkeys(options),
    fetchWireFileRevisions(options, options.fileId),
  ]);
  const { requested, contentRev } = selectPayloadRevision(wire.revisions, options.fileRev);
  const [reqDec, contentDec] = await Promise.all([
    decryptWireRevision(options.vaultId, subkeys, requested),
    decryptWireRevision(options.vaultId, subkeys, contentRev),
  ]);
  const rawTarget = options.targetPath ?? reqDec.entry.normalizedPath;
  const pathCheck = validateVaultPath(
    rawTarget,
    options.customConfigDir !== undefined
      ? { customConfigDir: options.customConfigDir }
      : undefined,
  );
  if (!pathCheck.valid || pathCheck.excluded) {
    throw new Error(`Invalid restore targetPath "${rawTarget}"`);
  }
  const plaintext = await fetchAndVerifyRemotePlaintext({
    ...options,
    subkeys,
    record: contentRev,
    meta: contentDec.meta,
  });
  const nowMs = (options.clock ?? { now: () => Date.now() }).now();
  const prevStat = await options.vaultStorage.stat(pathCheck.normalizedPath);
  const ctime = prevStat?.ctime ?? contentDec.meta.ctime;
  await options.vaultStorage.writeBinary(pathCheck.normalizedPath, plaintext, {
    mtime: Math.max(nowMs, (prevStat?.mtime ?? 0) + 1),
    ctime,
  });
  await rebindSoftDeletedFileInState(
    options.stateStore,
    wire.revisions,
    options.fileId,
    pathCheck.normalizedPath,
    ctime,
  );
  return {
    fileId: options.fileId,
    restoredFromRev: contentRev.fileRev,
    targetPath: pathCheck.normalizedPath,
    plainSha256: contentDec.meta.plainSha256,
    plainSize: contentDec.meta.plainSize,
  };
}
