import type { WireRevisionRecord } from "@ocs/protocol";
import { decryptBlob } from "./crypto/aead.js";
import { sha256Hex } from "./crypto/hash.js";
import type { VaultSubkeys } from "./crypto/keys.js";
import {
  canonicalCaseKey,
  findCaseCollisionWithExisting,
  validateVaultPath,
} from "./path-policy.js";
import type { HttpTransport, TrackedFileState, VaultStorage } from "./ports.js";
import type { RevisionMetadataEnvelope } from "./revision-metadata.js";
import { downloadEncryptedBlob } from "./sync-api-client.js";

export interface SyncConflict {
  readonly path: string;
  readonly fileId?: string;
  readonly reason:
    | "remote_rev_conflict"
    | "divergent_local_edit"
    | "local_modified_vs_remote_delete"
    | "untracked_local_collision"
    | "case_collision"
    | "invalid_local_path";
  readonly message: string;
}

export interface DiskFileProbe {
  readonly exists: boolean;
  readonly sha256: string | null;
  readonly diskPath: string;
}

export function findTrackedByFileId(
  filesByPath: Readonly<Record<string, TrackedFileState>>,
  fileId: string,
): TrackedFileState | undefined {
  for (const entry of Object.values(filesByPath)) {
    if (entry.fileId === fileId) {
      return entry;
    }
  }
  return undefined;
}

export async function mapLocalRawPathsByNfc(
  vaultStorage: VaultStorage,
  customConfigDir?: string,
): Promise<Map<string, string>> {
  const rawPaths = await vaultStorage.listFiles();
  const byNfc = new Map<string, string>();
  for (const raw of rawPaths) {
    const validated = validateVaultPath(
      raw,
      customConfigDir !== undefined ? { customConfigDir } : undefined,
    );
    if (validated.valid && !validated.excluded && !byNfc.has(validated.normalizedPath)) {
      byNfc.set(validated.normalizedPath, raw);
    }
  }
  return byNfc;
}

export async function readDiskSha256ForNfcPath(
  vaultStorage: VaultStorage,
  normalizedPath: string,
  rawByNfc: ReadonlyMap<string, string>,
): Promise<DiskFileProbe> {
  const directStat = await vaultStorage.stat(normalizedPath);
  if (directStat !== null) {
    const bytes = await vaultStorage.readBinary(normalizedPath);
    return { exists: true, sha256: await sha256Hex(bytes), diskPath: normalizedPath };
  }
  const altRaw = rawByNfc.get(normalizedPath);
  if (altRaw && altRaw !== normalizedPath) {
    const altStat = await vaultStorage.stat(altRaw);
    if (altStat !== null) {
      const bytes = await vaultStorage.readBinary(altRaw);
      return { exists: true, sha256: await sha256Hex(bytes), diskPath: altRaw };
    }
  }
  return { exists: false, sha256: null, diskPath: normalizedPath };
}

export function checkInboundCollisions(params: {
  readonly targetPath: string;
  readonly record: WireRevisionRecord;
  readonly filesByPath: Readonly<Record<string, TrackedFileState>>;
  readonly rawByNfc: ReadonlyMap<string, string>;
}): SyncConflict | null {
  const { targetPath, record, filesByPath, rawByNfc } = params;
  const otherTrackedPaths = Object.values(filesByPath)
    .filter((entry) => entry.fileId !== record.fileId)
    .map((entry) => entry.path);
  const trackedCollision = findCaseCollisionWithExisting(targetPath, otherTrackedPaths);
  if (trackedCollision !== null) {
    return {
      path: targetPath,
      fileId: record.fileId,
      reason: "case_collision",
      message: `Remote path "${targetPath}" collides case-insensitively with "${trackedCollision}"`,
    };
  }
  const targetKey = canonicalCaseKey(targetPath);
  for (const nfcDiskPath of rawByNfc.keys()) {
    if (nfcDiskPath !== targetPath && canonicalCaseKey(nfcDiskPath) === targetKey) {
      const ownedBySameFile = filesByPath[nfcDiskPath]?.fileId === record.fileId;
      if (!ownedBySameFile) {
        return {
          path: targetPath,
          fileId: record.fileId,
          reason: "case_collision",
          message: `Remote path "${targetPath}" collides case-insensitively with local "${nfcDiskPath}"`,
        };
      }
    }
  }
  return null;
}

function checkTrackedOriginConflict(params: {
  readonly existing: TrackedFileState;
  readonly targetPath: string;
  readonly record: WireRevisionRecord;
  readonly remotePlainSha256: string;
  readonly diskAtTarget: DiskFileProbe;
  readonly diskAtExisting: DiskFileProbe;
}): SyncConflict | null {
  const { existing, targetPath, record, remotePlainSha256, diskAtTarget, diskAtExisting } = params;
  if (existing.path === targetPath) {
    if (!diskAtTarget.exists) {
      return {
        path: targetPath,
        fileId: record.fileId,
        reason: "divergent_local_edit",
        message: `Pending local deletion of "${targetPath}" conflicts with remote revision ${record.fileRev}`,
      };
    }
    if (diskAtTarget.sha256 !== existing.plainSha256 && diskAtTarget.sha256 !== remotePlainSha256) {
      return {
        path: targetPath,
        fileId: record.fileId,
        reason: "divergent_local_edit",
        message: `Local edits at "${targetPath}" diverge from remote revision ${record.fileRev}`,
      };
    }
    return null;
  }

  if (diskAtExisting.exists && diskAtExisting.sha256 !== existing.plainSha256) {
    return {
      path: existing.path,
      fileId: record.fileId,
      reason: "divergent_local_edit",
      message: `Local edits at "${existing.path}" conflict with remote move to "${targetPath}"`,
    };
  }
  if (
    !diskAtExisting.exists &&
    !(diskAtTarget.exists && diskAtTarget.sha256 === remotePlainSha256)
  ) {
    return {
      path: existing.path,
      fileId: record.fileId,
      reason: "divergent_local_edit",
      message: `Pending local deletion or move of "${existing.path}" conflicts with remote move to "${targetPath}"`,
    };
  }
  return null;
}

export function checkInboundLocalEditConflict(params: {
  readonly targetPath: string;
  readonly existing: TrackedFileState | undefined;
  readonly record: WireRevisionRecord;
  readonly remotePlainSha256: string;
  readonly diskAtTarget: DiskFileProbe;
  readonly diskAtExisting: DiskFileProbe | null;
  readonly filesByPath: Readonly<Record<string, TrackedFileState>>;
  readonly rawByNfc?: ReadonlyMap<string, string>;
}): SyncConflict | null {
  const { targetPath, existing, record, remotePlainSha256, diskAtTarget, diskAtExisting } = params;
  if (existing && diskAtExisting) {
    const originConflict = checkTrackedOriginConflict({
      existing,
      targetPath,
      record,
      remotePlainSha256,
      diskAtTarget,
      diskAtExisting,
    });
    if (originConflict !== null) return originConflict;
  }
  if (diskAtTarget.exists && diskAtTarget.sha256 !== remotePlainSha256) {
    const isCaseAliasOfCleanExisting =
      existing !== undefined &&
      existing.path !== targetPath &&
      !(params.rawByNfc?.has(targetPath) ?? false) &&
      canonicalCaseKey(existing.path) === canonicalCaseKey(targetPath) &&
      diskAtTarget.sha256 === existing.plainSha256;
    const trackedAtTarget = params.filesByPath[targetPath];
    if (
      !isCaseAliasOfCleanExisting &&
      (!trackedAtTarget || trackedAtTarget.fileId !== record.fileId)
    ) {
      return {
        path: targetPath,
        fileId: record.fileId,
        reason: "untracked_local_collision",
        message: `Local file at "${targetPath}" has uncommitted content differing from remote`,
      };
    }
  }
  return null;
}

export async function probeInboundUpsertSafety(params: {
  readonly vaultStorage: VaultStorage;
  readonly targetPath: string;
  readonly existing: TrackedFileState | undefined;
  readonly record: WireRevisionRecord;
  readonly remotePlainSha256: string;
  readonly filesByPath: Readonly<Record<string, TrackedFileState>>;
  readonly rawByNfc: ReadonlyMap<string, string>;
}): Promise<
  | { readonly ok: true; readonly diskAtTarget: DiskFileProbe }
  | { readonly ok: false; readonly conflict: SyncConflict }
> {
  const { vaultStorage, targetPath, existing, record, remotePlainSha256, filesByPath, rawByNfc } =
    params;
  const collision = checkInboundCollisions({ targetPath, record, filesByPath, rawByNfc });
  if (collision !== null) return { ok: false, conflict: collision };

  const diskAtTarget = await readDiskSha256ForNfcPath(vaultStorage, targetPath, rawByNfc);
  const diskAtExisting = !existing
    ? null
    : existing.path === targetPath
      ? diskAtTarget
      : await readDiskSha256ForNfcPath(vaultStorage, existing.path, rawByNfc);
  const editConflict = checkInboundLocalEditConflict({
    targetPath,
    existing,
    record,
    remotePlainSha256,
    diskAtTarget,
    diskAtExisting,
    filesByPath,
    rawByNfc,
  });
  return editConflict !== null ? { ok: false, conflict: editConflict } : { ok: true, diskAtTarget };
}

export async function fetchAndVerifyRemotePlaintext(params: {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly clientFormatVersion?: number;
  readonly subkeys: VaultSubkeys;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
  readonly record: WireRevisionRecord;
  readonly meta: RevisionMetadataEnvelope;
}): Promise<Uint8Array<ArrayBuffer>> {
  const { serverUrl, vaultId, deviceToken, subkeys, transport, signal, record, meta } = params;
  if (record.blobId === null || record.cipherSha256 === null || record.cipherSize === null) {
    throw new Error(`Upsert revision ${record.fileId}@${record.fileRev} missing blob fields`);
  }
  if (meta.cipherSha256 !== undefined && meta.cipherSha256 !== record.cipherSha256) {
    throw new Error("RevisionMetadataEnvelope cipherSha256 mismatch against WireRevisionRecord");
  }
  const cipherBytes = await downloadEncryptedBlob({
    serverUrl,
    vaultId,
    deviceToken,
    blobId: record.blobId,
    ...(params.clientFormatVersion !== undefined
      ? { clientFormatVersion: params.clientFormatVersion }
      : {}),
    ...(transport ? { transport } : {}),
    ...(signal ? { signal } : {}),
  });
  if (cipherBytes.byteLength !== record.cipherSize) {
    throw new Error("Downloaded encrypted blob byte length mismatch");
  }
  if ((await sha256Hex(cipherBytes)) !== record.cipherSha256) {
    throw new Error("Downloaded encrypted blob SHA-256 integrity mismatch");
  }
  const plaintext = await decryptBlob(subkeys.contentKey, cipherBytes, {
    vaultId,
    fileId: meta.blobFileId ?? record.fileId,
    rev: meta.blobRev ?? record.fileRev,
    plainSha256: meta.plainSha256,
  });
  if (plaintext.byteLength !== meta.plainSize) {
    throw new Error("Decrypted plaintext size mismatch against RevisionMetadataEnvelope");
  }
  return plaintext;
}
