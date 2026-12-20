import type { WireRevisionRecord } from "@ocs/protocol";
import type { VaultSubkeys } from "../crypto/keys.js";
import type { PendingJournalEntry } from "../journal/journal-types.js";
import { canonicalCaseKey } from "../path-policy.js";
import type { Clock, HttpTransport, TrackedFileState, VaultStorage } from "../ports.js";
import type { EchoGuard, RevisionMetadataEnvelope } from "../revision-metadata.js";
import type { DiskFileProbe, SyncConflict } from "../sync-pull-inspection.js";
import { appendPreservedConflict, type PreservedConflictRecord } from "./conflict-namer.js";

export interface MutableConflictPullState {
  filesByPath: Record<string, TrackedFileState>;
  fileRevsById: Record<string, number>;
  pendingJournalEntries: PendingJournalEntry[];
  preservedConflictCount: number;
  recentConflicts: PreservedConflictRecord[];
  newlyPreservedConflicts: PreservedConflictRecord[];
}

export type InboundResolveOutcome =
  | { readonly kind: "upsert" }
  | { readonly kind: "delete" }
  | { readonly kind: "noop" }
  | { readonly kind: "preserved_conflict"; readonly needsFollowUpPush: boolean }
  | { readonly kind: "blocking_conflict"; readonly conflict: SyncConflict };

export interface InboundConflictContext {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly deviceId?: string;
  readonly clientFormatVersion?: number;
  readonly subkeys: VaultSubkeys;
  readonly vaultStorage: VaultStorage;
  readonly echoGuard: EchoGuard;
  readonly clock: Clock;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
}

export function clearJournalForFileOrPaths(
  state: MutableConflictPullState,
  fileId: string,
  paths: readonly string[],
): void {
  const pathSet = new Set(paths);
  state.pendingJournalEntries = state.pendingJournalEntries.filter(
    (entry) => entry.fileId !== fileId && !pathSet.has(entry.path),
  );
}

export function recordConflictEvent(
  state: MutableConflictPullState,
  event: PreservedConflictRecord,
): void {
  state.preservedConflictCount += 1;
  state.recentConflicts = appendPreservedConflict(state.recentConflicts, event);
  state.newlyPreservedConflicts.push(event);
}

export function setTrackedRemoteUpsert(params: {
  readonly state: MutableConflictPullState;
  readonly rawByNfc: Map<string, string>;
  readonly existing: TrackedFileState | undefined;
  readonly record: WireRevisionRecord;
  readonly meta: RevisionMetadataEnvelope;
}): void {
  const { state, rawByNfc, existing, record, meta } = params;
  if (existing && existing.path !== meta.normalizedPath) {
    delete state.filesByPath[existing.path];
    rawByNfc.delete(existing.path);
  }
  rawByNfc.set(meta.normalizedPath, meta.normalizedPath);
  state.filesByPath[meta.normalizedPath] = {
    path: meta.normalizedPath,
    fileId: record.fileId,
    fileRev: record.fileRev,
    plainSha256: meta.plainSha256,
    plainSize: meta.plainSize,
    blobId: record.blobId ?? "",
    cipherSha256: record.cipherSha256 ?? "",
    cipherSize: record.cipherSize ?? 0,
    blobFileId: meta.blobFileId ?? record.fileId,
    blobRev: meta.blobRev ?? record.fileRev,
    mtime: meta.mtime,
    ctime: meta.ctime,
  };
  state.fileRevsById[record.fileId] = record.fileRev;
}

export function collectDivergentLocalProbes(params: {
  readonly targetPath: string;
  readonly existing: TrackedFileState | undefined;
  readonly remotePlainSha256: string;
  readonly diskAtTarget: DiskFileProbe;
  readonly diskAtExisting: DiskFileProbe | null;
  readonly rawByNfc: ReadonlyMap<string, string>;
}): ReadonlyArray<{ readonly logicalPath: string; readonly probe: DiskFileProbe }> {
  const { targetPath, existing, remotePlainSha256, diskAtTarget, diskAtExisting, rawByNfc } =
    params;
  const out: Array<{ readonly logicalPath: string; readonly probe: DiskFileProbe }> = [];

  if (
    existing &&
    existing.path !== targetPath &&
    diskAtExisting?.exists &&
    diskAtExisting.sha256 !== existing.plainSha256 &&
    diskAtExisting.sha256 !== remotePlainSha256
  ) {
    out.push({ logicalPath: existing.path, probe: diskAtExisting });
  }

  const isCaseAliasOfCleanExisting =
    existing !== undefined &&
    existing.path !== targetPath &&
    !rawByNfc.has(targetPath) &&
    canonicalCaseKey(existing.path) === canonicalCaseKey(targetPath) &&
    diskAtTarget.sha256 === existing.plainSha256;

  const alreadyQueuedSameDiskFile = out.some(
    (item) => canonicalCaseKey(item.probe.diskPath) === canonicalCaseKey(diskAtTarget.diskPath),
  );

  if (
    diskAtTarget.exists &&
    diskAtTarget.sha256 !== remotePlainSha256 &&
    !isCaseAliasOfCleanExisting &&
    !alreadyQueuedSameDiskFile &&
    (existing?.path !== targetPath || diskAtTarget.sha256 !== existing.plainSha256)
  ) {
    out.push({ logicalPath: targetPath, probe: diskAtTarget });
  }
  return out;
}
