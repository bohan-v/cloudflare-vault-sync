import type { PullChangesResponse, WireRevisionRecord } from "@ocs/protocol";
import { decodeBase64Url, pullChanges } from "@ocs/sync-core";
import type { Miniflare } from "miniflare";

export const DEFAULT_LOCAL_BOOTSTRAP_SECRET = "ocs-qa-local-bootstrap-enrollment-secret";

export interface InspectedR2BlobObject {
  readonly key: string;
  readonly blobId: string;
  readonly size: number;
  readonly customMetadata: Readonly<Record<string, string>>;
  readonly cipherBytes: Uint8Array<ArrayBuffer>;
}

export interface LocalBackendInspector {
  listVaultBlobs(vaultId: string): Promise<readonly InspectedR2BlobObject[]>;
  readVaultBlobBytes(vaultId: string, blobId: string): Promise<Uint8Array<ArrayBuffer> | null>;
  overwriteVaultBlobBytes(
    vaultId: string,
    blobId: string,
    tamperedBytes: Uint8Array,
  ): Promise<void>;
  corruptSingleByteInVaultBlob(
    vaultId: string,
    blobId: string,
    byteOffset?: number,
  ): Promise<Uint8Array<ArrayBuffer>>;
}

type MiniflareR2Bucket = Awaited<ReturnType<Miniflare["getR2Bucket"]>>;

const buildVaultBlobPrefix = (vaultId: string): string => `vaults/${vaultId}/blobs/`;
const buildVaultBlobKey = (vaultId: string, blobId: string): string =>
  `${buildVaultBlobPrefix(vaultId)}${blobId}`;

function copyToArrayBufferBytes(input: ArrayBuffer | Uint8Array): Uint8Array<ArrayBuffer> {
  const view = input instanceof Uint8Array ? input : new Uint8Array(input);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy;
}

async function listAllKeysWithPrefix(
  bucket: MiniflareR2Bucket,
  prefix: string,
): Promise<readonly string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  while (true) {
    const listed = await bucket.list({ prefix, ...(cursor !== undefined ? { cursor } : {}) });
    for (const item of listed.objects) {
      keys.push(item.key);
    }
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
  return keys.sort();
}

async function listVaultBlobsFromR2(
  mf: Miniflare,
  vaultId: string,
): Promise<readonly InspectedR2BlobObject[]> {
  const bucket = await mf.getR2Bucket("BLOBS");
  const prefix = buildVaultBlobPrefix(vaultId);
  const keys = await listAllKeysWithPrefix(bucket, prefix);
  const results: InspectedR2BlobObject[] = [];
  for (const key of keys) {
    const obj = await bucket.get(key);
    if (!obj) continue;
    results.push({
      key,
      blobId: key.slice(prefix.length),
      size: obj.size,
      customMetadata: { ...(obj.customMetadata ?? {}) },
      cipherBytes: copyToArrayBufferBytes(await obj.arrayBuffer()),
    });
  }
  return results;
}

async function readVaultBlobFromR2(
  mf: Miniflare,
  vaultId: string,
  blobId: string,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const bucket = await mf.getR2Bucket("BLOBS");
  const obj = await bucket.get(buildVaultBlobKey(vaultId, blobId));
  return obj ? copyToArrayBufferBytes(await obj.arrayBuffer()) : null;
}

async function overwriteVaultBlobInR2(
  mf: Miniflare,
  vaultId: string,
  blobId: string,
  tamperedBytes: Uint8Array,
): Promise<void> {
  const bucket = await mf.getR2Bucket("BLOBS");
  await bucket.put(buildVaultBlobKey(vaultId, blobId), copyToArrayBufferBytes(tamperedBytes), {
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: { cipherSha256: blobId, cipherSize: String(tamperedBytes.byteLength) },
  });
}

async function corruptVaultBlobInR2(
  mf: Miniflare,
  vaultId: string,
  blobId: string,
  byteOffset?: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const current = await readVaultBlobFromR2(mf, vaultId, blobId);
  if (!current || current.byteLength === 0) {
    throw new Error(`Cannot corrupt missing or empty R2 blob "${blobId}" in "${vaultId}"`);
  }
  const tampered = copyToArrayBufferBytes(current);
  const idx =
    byteOffset !== undefined
      ? Math.max(0, Math.min(tampered.byteLength - 1, byteOffset))
      : tampered.byteLength - 1;
  tampered[idx] = (tampered[idx] ?? 0) ^ 0xff;
  await overwriteVaultBlobInR2(mf, vaultId, blobId, tampered);
  return tampered;
}

export function createLocalBackendInspector(mf: Miniflare): LocalBackendInspector {
  return {
    listVaultBlobs: (vaultId) => listVaultBlobsFromR2(mf, vaultId),
    readVaultBlobBytes: (vaultId, blobId) => readVaultBlobFromR2(mf, vaultId, blobId),
    overwriteVaultBlobBytes: (vaultId, blobId, bytes) =>
      overwriteVaultBlobInR2(mf, vaultId, blobId, bytes),
    corruptSingleByteInVaultBlob: (vaultId, blobId, byteOffset) =>
      corruptVaultBlobInR2(mf, vaultId, blobId, byteOffset),
  };
}

export async function inspectVaultWireChanges(options: {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
}): Promise<PullChangesResponse> {
  const allChanges: WireRevisionRecord[] = [];
  let cursor = 0;
  let headVaultSeq = 0;

  while (true) {
    const page = await pullChanges({
      serverUrl: options.serverUrl,
      vaultId: options.vaultId,
      deviceToken: options.deviceToken,
      since: cursor,
    });
    headVaultSeq = Math.max(headVaultSeq, page.vaultSeq);
    for (const rec of page.changes) {
      allChanges.push(rec);
      cursor = Math.max(cursor, rec.vaultSeq);
    }
    if (!page.hasMore || page.changes.length === 0) break;
  }

  return { vaultSeq: headVaultSeq, changes: allChanges, hasMore: false };
}

export function findPlaintextLeakInBytes(
  haystack: Uint8Array,
  forbiddenSentinels: readonly string[],
): string | null {
  const buf = Buffer.from(haystack.buffer, haystack.byteOffset, haystack.byteLength);
  const lowerUtf8 = buf.toString("utf8").toLowerCase();
  const lowerUtf8Nfc = lowerUtf8.normalize("NFC");
  const lowerLatin1 = buf.toString("latin1").toLowerCase();
  for (const sentinel of forbiddenSentinels) {
    if (sentinel.length === 0) continue;
    if (buf.indexOf(Buffer.from(sentinel, "utf8")) !== -1) return sentinel;
    const lowerSentinel = sentinel.toLowerCase();
    if (lowerUtf8.includes(lowerSentinel)) return sentinel;
    if (lowerUtf8Nfc.includes(lowerSentinel.normalize("NFC"))) return sentinel;
    if (lowerLatin1.includes(lowerSentinel)) return sentinel;
  }
  return null;
}

export function assertZeroPlaintextLeaksInWireChanges(
  wireChanges: PullChangesResponse,
  forbiddenSentinels: readonly string[],
): void {
  const wireJsonBytes = Buffer.from(JSON.stringify(wireChanges), "utf8");
  const jsonLeak = findPlaintextLeakInBytes(wireJsonBytes, forbiddenSentinels);
  if (jsonLeak !== null) {
    throw new Error(`Zero-knowledge violation: plaintext "${jsonLeak}" leaked in /changes JSON`);
  }
  for (const rec of wireChanges.changes) {
    const metaLeak = findPlaintextLeakInBytes(
      decodeBase64Url(rec.metaCiphertext),
      forbiddenSentinels,
    );
    if (metaLeak !== null) {
      throw new Error(
        `Zero-knowledge violation: plaintext "${metaLeak}" leaked in metaCiphertext of ${rec.fileId}@${rec.fileRev}`,
      );
    }
  }
}

export function assertZeroPlaintextLeaksInR2Blobs(
  blobs: readonly InspectedR2BlobObject[],
  forbiddenSentinels: readonly string[],
): void {
  for (const blob of blobs) {
    const headerBytes = Buffer.from(
      JSON.stringify({ key: blob.key, customMetadata: blob.customMetadata }),
      "utf8",
    );
    const headerLeak = findPlaintextLeakInBytes(headerBytes, forbiddenSentinels);
    if (headerLeak !== null) {
      throw new Error(
        `Zero-knowledge violation: plaintext "${headerLeak}" leaked in R2 metadata for "${blob.key}"`,
      );
    }
    const bodyLeak = findPlaintextLeakInBytes(blob.cipherBytes, forbiddenSentinels);
    if (bodyLeak !== null) {
      throw new Error(
        `Zero-knowledge violation: plaintext "${bodyLeak}" leaked in R2 blob bytes "${blob.key}"`,
      );
    }
  }
}
