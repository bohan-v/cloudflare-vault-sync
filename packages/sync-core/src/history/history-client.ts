import {
  type ListDeletedFilesResponse,
  type ListFileRevisionsResponse,
  MAX_HISTORY_REVISIONS_LIMIT,
  parseListDeletedFilesResponse,
  parseListFileRevisionsResponse,
  parseRunRetentionGcResponse,
  type RevisionOp,
  type RunRetentionGcResponse,
  type WireRevisionRecord,
} from "@ocs/protocol";
import { deriveVaultSubkeys, type VaultMasterKey, type VaultSubkeys } from "../crypto/keys.js";
import { requestValidatedJson } from "../enrollment-client.js";
import { buildClientFormatHeaders } from "../migrations/upgrade-guard.js";
import type { HttpTransport } from "../ports.js";
import { decryptRevisionMetadata, type RevisionMetadataEnvelope } from "../revision-metadata.js";
import { resolveServerHttpUrl } from "../server-url.js";
import { fetchAndVerifyRemotePlaintext } from "../sync-pull-inspection.js";

export {
  type RestoreRevisionOptions,
  type RestoreRevisionResult,
  restoreRevision,
} from "./history-restore.js";

export interface DecryptedRevisionEntry {
  readonly vaultSeq: number;
  readonly fileId: string;
  readonly fileRev: number;
  readonly parentRev: number;
  readonly op: RevisionOp;
  readonly normalizedPath: string;
  readonly plainSha256: string;
  readonly plainSize: number;
  readonly mtime: number;
  readonly ctime: number;
  readonly committedByDeviceId: string;
  readonly committedAt: string;
  readonly blobId: string | null;
  readonly cipherSha256: string | null;
  readonly cipherSize: number | null;
  readonly blobFileId: string;
  readonly blobRev: number;
}

export interface HistoryEndpointAuth {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly clientFormatVersion?: number;
  readonly vaultMasterKey?: VaultMasterKey;
  readonly subkeys?: VaultSubkeys;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
}

export async function resolveSubkeys(auth: HistoryEndpointAuth): Promise<VaultSubkeys> {
  if (auth.subkeys) return auth.subkeys;
  if (auth.vaultMasterKey) return deriveVaultSubkeys(auth.vaultMasterKey);
  throw new Error("Either subkeys or vaultMasterKey is required for zero-knowledge history access");
}

export async function decryptWireRevision(
  vaultId: string,
  subkeys: VaultSubkeys,
  rec: WireRevisionRecord,
): Promise<{ readonly entry: DecryptedRevisionEntry; readonly meta: RevisionMetadataEnvelope }> {
  const meta = await decryptRevisionMetadata(subkeys.metadataKey, rec.metaCiphertext, {
    vaultId,
    fileId: rec.fileId,
    rev: rec.fileRev,
  });
  if (meta.deleted !== (rec.op === "delete")) {
    throw new Error("RevisionMetadataEnvelope deleted flag contradicts wire op");
  }
  return {
    meta,
    entry: {
      ...rec,
      normalizedPath: meta.normalizedPath,
      plainSha256: meta.plainSha256,
      plainSize: meta.plainSize,
      mtime: meta.mtime,
      ctime: meta.ctime,
      blobFileId: meta.blobFileId ?? rec.fileId,
      blobRev: meta.blobRev ?? rec.fileRev,
    },
  };
}

export async function fetchWireFileRevisions(
  auth: HistoryEndpointAuth,
  fileId: string,
  limit: number = MAX_HISTORY_REVISIONS_LIMIT,
): Promise<ListFileRevisionsResponse> {
  const url = resolveServerHttpUrl(
    auth.serverUrl,
    `/v1/vaults/${encodeURIComponent(auth.vaultId)}/files/${encodeURIComponent(fileId)}/revisions`,
    { limit: String(limit) },
  );
  return requestValidatedJson({
    url,
    method: "GET",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${auth.deviceToken}`,
      ...buildClientFormatHeaders(auth.clientFormatVersion),
    },
    ...(auth.signal ? { signal: auth.signal } : {}),
    ...(auth.transport ? { transport: auth.transport } : {}),
    label: "listFileRevisions",
    parse: parseListFileRevisionsResponse,
  });
}

export interface ListFileRevisionsClientOptions extends HistoryEndpointAuth {
  readonly fileId: string;
  readonly limit?: number;
}

export async function listFileRevisions(
  options: ListFileRevisionsClientOptions,
): Promise<readonly DecryptedRevisionEntry[]> {
  const [subkeys, wire] = await Promise.all([
    resolveSubkeys(options),
    fetchWireFileRevisions(options, options.fileId, options.limit),
  ]);
  const decrypted = await Promise.all(
    wire.revisions.map((rec) => decryptWireRevision(options.vaultId, subkeys, rec)),
  );
  return decrypted.map((d) => d.entry).sort((a, b) => b.fileRev - a.fileRev);
}

export interface ListDeletedFilesClientOptions extends HistoryEndpointAuth {
  readonly retentionDays?: number;
}

export async function listDeletedFiles(
  options: ListDeletedFilesClientOptions,
): Promise<readonly DecryptedRevisionEntry[]> {
  const subkeys = await resolveSubkeys(options);
  const url = resolveServerHttpUrl(
    options.serverUrl,
    `/v1/vaults/${encodeURIComponent(options.vaultId)}/deleted`,
    options.retentionDays !== undefined
      ? { retentionDays: String(options.retentionDays) }
      : undefined,
  );
  const wire: ListDeletedFilesResponse = await requestValidatedJson({
    url,
    method: "GET",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${options.deviceToken}`,
      ...buildClientFormatHeaders(options.clientFormatVersion),
    },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.transport ? { transport: options.transport } : {}),
    label: "listDeletedFiles",
    parse: parseListDeletedFilesResponse,
  });
  const decrypted = await Promise.all(
    wire.deletedFiles.map((rec) => decryptWireRevision(options.vaultId, subkeys, rec)),
  );
  return decrypted.map((d) => d.entry).sort((a, b) => b.vaultSeq - a.vaultSeq);
}

export interface ReadRevisionBytesOptions extends HistoryEndpointAuth {
  readonly fileId: string;
  readonly fileRev: number;
  readonly wireRecord?: WireRevisionRecord;
}

export async function readRevisionBytes(
  options: ReadRevisionBytesOptions,
): Promise<Uint8Array<ArrayBuffer>> {
  const subkeys = await resolveSubkeys(options);
  const record =
    options.wireRecord ??
    (await fetchWireFileRevisions(options, options.fileId)).revisions.find(
      (r) => r.fileRev === options.fileRev,
    );
  if (!record) throw new Error(`Revision ${options.fileId}@${options.fileRev} not found`);
  if (record.op === "delete") {
    throw new Error(`Revision ${options.fileId}@${options.fileRev} is a delete tombstone`);
  }
  const { meta } = await decryptWireRevision(options.vaultId, subkeys, record);
  return fetchAndVerifyRemotePlaintext({ ...options, subkeys, record, meta });
}

export interface RunRetentionGcClientOptions {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly authToken: string;
  readonly retentionDays?: number;
  readonly compactSupersededRevisions?: boolean;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
}

export async function runRetentionGc(
  options: RunRetentionGcClientOptions,
): Promise<RunRetentionGcResponse> {
  const url = resolveServerHttpUrl(
    options.serverUrl,
    `/v1/vaults/${encodeURIComponent(options.vaultId)}/maintenance/gc`,
  );
  const bodyObj = {
    ...(options.retentionDays !== undefined ? { retentionDays: options.retentionDays } : {}),
    ...(options.compactSupersededRevisions !== undefined
      ? { compactSupersededRevisions: options.compactSupersededRevisions }
      : {}),
  };
  return requestValidatedJson({
    url,
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${options.authToken}`,
    },
    body: JSON.stringify(bodyObj),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.transport ? { transport: options.transport } : {}),
    label: "runRetentionGc",
    parse: parseRunRetentionGcResponse,
  });
}
