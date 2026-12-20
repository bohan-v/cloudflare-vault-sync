import type { CommitRevisionRequest, CommitRevisionResponse } from "@ocs/protocol";
import { encryptBlob, packAeadEnvelope } from "./crypto/aead.js";
import { encodeBase64Url } from "./crypto/bytes.js";
import { sha256Hex } from "./crypto/hash.js";
import type { VaultSubkeys } from "./crypto/keys.js";
import { SyncApiError } from "./enrollment-client.js";
import type { HttpTransport, TrackedFileState } from "./ports.js";
import { EMPTY_PLAIN_SHA256, encryptRevisionMetadata } from "./revision-metadata.js";
import { commitRevision, uploadEncryptedBlob } from "./sync-api-client.js";
import type { LocalCandidate } from "./sync-push-scan.js";

export interface ResolvedBlobRef {
  readonly blobId: string;
  readonly cipherSha256: string;
  readonly cipherSize: number;
  readonly blobFileId: string;
  readonly blobRev: number;
  readonly deduplicated: boolean;
}

export interface BlobTransferEndpoint {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly clientFormatVersion?: number;
  readonly subkeys: VaultSubkeys;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
}

export function generateOpaqueSyncId(prefix: string): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return `${prefix}_${encodeBase64Url(bytes)}`;
}

export function findDeduplicatedBlob(
  plainSha256: string,
  knownEntries: readonly TrackedFileState[],
): ResolvedBlobRef | null {
  for (const entry of knownEntries) {
    if (entry.plainSha256 === plainSha256 && entry.blobId.length > 0) {
      return {
        blobId: entry.blobId,
        cipherSha256: entry.cipherSha256,
        cipherSize: entry.cipherSize,
        blobFileId: entry.blobFileId,
        blobRev: entry.blobRev,
        deduplicated: true,
      };
    }
  }
  return null;
}

export async function encryptAndUploadFreshBlob(params: {
  readonly endpoint: BlobTransferEndpoint;
  readonly candidate: LocalCandidate;
  readonly fileId: string;
  readonly nextRev: number;
}): Promise<ResolvedBlobRef> {
  const { endpoint, candidate, fileId, nextRev } = params;
  const encrypted = await encryptBlob(endpoint.subkeys.contentKey, candidate.bytes, {
    vaultId: endpoint.vaultId,
    fileId,
    rev: nextRev,
    plainSha256: candidate.plainSha256,
  });
  const packed = packAeadEnvelope(encrypted);
  const cipherSha256 = await sha256Hex(packed);
  const stored = await uploadEncryptedBlob({
    serverUrl: endpoint.serverUrl,
    vaultId: endpoint.vaultId,
    deviceToken: endpoint.deviceToken,
    cipherBytes: packed,
    cipherSha256,
    ...(endpoint.clientFormatVersion !== undefined
      ? { clientFormatVersion: endpoint.clientFormatVersion }
      : {}),
    ...(endpoint.transport ? { transport: endpoint.transport } : {}),
    ...(endpoint.signal ? { signal: endpoint.signal } : {}),
  });
  return {
    blobId: stored.blobId,
    cipherSha256: stored.cipherSha256,
    cipherSize: stored.cipherSize,
    blobFileId: fileId,
    blobRev: nextRev,
    deduplicated: false,
  };
}

async function buildUpsertCommitRequest(params: {
  readonly endpoint: BlobTransferEndpoint;
  readonly candidate: LocalCandidate;
  readonly fileId: string;
  readonly expectedBaseRev: number;
  readonly ref: ResolvedBlobRef;
}): Promise<CommitRevisionRequest> {
  const { endpoint, candidate, fileId, expectedBaseRev, ref } = params;
  const nextRev = expectedBaseRev + 1;
  const metaCiphertext = await encryptRevisionMetadata(
    endpoint.subkeys.metadataKey,
    {
      normalizedPath: candidate.normalizedPath,
      mtime: candidate.mtime,
      ctime: candidate.ctime,
      plainSize: candidate.bytes.byteLength,
      plainSha256: candidate.plainSha256,
      deleted: false,
      cipherSha256: ref.cipherSha256,
      blobFileId: ref.blobFileId,
      blobRev: ref.blobRev,
    },
    { vaultId: endpoint.vaultId, fileId, rev: nextRev },
  );
  return {
    idempotencyKey: generateOpaqueSyncId("idem"),
    fileId,
    expectedBaseRev,
    op: "upsert",
    metaCiphertext,
    blobId: ref.blobId,
    cipherSha256: ref.cipherSha256,
    cipherSize: ref.cipherSize,
  };
}

async function postUpsertForRef(params: {
  readonly endpoint: BlobTransferEndpoint;
  readonly candidate: LocalCandidate;
  readonly fileId: string;
  readonly expectedBaseRev: number;
  readonly ref: ResolvedBlobRef;
}): Promise<CommitRevisionResponse> {
  const { endpoint } = params;
  const request = await buildUpsertCommitRequest(params);
  return commitRevision({
    serverUrl: endpoint.serverUrl,
    vaultId: endpoint.vaultId,
    deviceToken: endpoint.deviceToken,
    request,
    ...(endpoint.clientFormatVersion !== undefined
      ? { clientFormatVersion: endpoint.clientFormatVersion }
      : {}),
    ...(endpoint.transport ? { transport: endpoint.transport } : {}),
    ...(endpoint.signal ? { signal: endpoint.signal } : {}),
  });
}

export async function resolveAndSendUpsert(params: {
  readonly endpoint: BlobTransferEndpoint;
  readonly candidate: LocalCandidate;
  readonly fileId: string;
  readonly expectedBaseRev: number;
  readonly dedupPool: readonly TrackedFileState[];
}): Promise<{ readonly outcome: CommitRevisionResponse; readonly finalRef: ResolvedBlobRef }> {
  const { endpoint, candidate, fileId, expectedBaseRev, dedupPool } = params;
  const initialRef =
    findDeduplicatedBlob(candidate.plainSha256, dedupPool) ??
    (await encryptAndUploadFreshBlob({
      endpoint,
      candidate,
      fileId,
      nextRev: expectedBaseRev + 1,
    }));

  try {
    const outcome = await postUpsertForRef({
      endpoint,
      candidate,
      fileId,
      expectedBaseRev,
      ref: initialRef,
    });
    return { outcome, finalRef: initialRef };
  } catch (err) {
    if (!initialRef.deduplicated || !(err instanceof SyncApiError) || err.code !== "blob_missing") {
      throw err;
    }
    const freshRef = await encryptAndUploadFreshBlob({
      endpoint,
      candidate,
      fileId,
      nextRev: expectedBaseRev + 1,
    });
    const outcome = await postUpsertForRef({
      endpoint,
      candidate,
      fileId,
      expectedBaseRev,
      ref: freshRef,
    });
    return { outcome, finalRef: freshRef };
  }
}

export async function buildDeleteCommitRequest(params: {
  readonly endpoint: BlobTransferEndpoint;
  readonly missing: TrackedFileState;
  readonly deletedAtMs: number;
}): Promise<CommitRevisionRequest> {
  const { endpoint, missing, deletedAtMs } = params;
  const metaCiphertext = await encryptRevisionMetadata(
    endpoint.subkeys.metadataKey,
    {
      normalizedPath: missing.path,
      mtime: deletedAtMs,
      ctime: missing.ctime,
      plainSize: 0,
      plainSha256: EMPTY_PLAIN_SHA256,
      deleted: true,
    },
    { vaultId: endpoint.vaultId, fileId: missing.fileId, rev: missing.fileRev + 1 },
  );
  return {
    idempotencyKey: generateOpaqueSyncId("idem"),
    fileId: missing.fileId,
    expectedBaseRev: missing.fileRev,
    op: "delete",
    metaCiphertext,
    blobId: null,
    cipherSha256: null,
    cipherSize: null,
  };
}
