import {
  type BlobStoredResponse,
  type CommitRevisionRequest,
  type CommitRevisionResponse,
  type IssueWsTicketResponse,
  type PullChangesResponse,
  parseBlobStoredResponse,
  parseCommitRevisionResponse,
  parseIssueWsTicketResponse,
  parsePullChangesResponse,
} from "@ocs/protocol";
import { toArrayBufferBytes } from "./crypto/bytes.js";
import {
  requestValidatedJson,
  SyncApiError,
  throwSyncApiResponseError,
} from "./enrollment-client.js";
import { buildClientFormatHeaders } from "./migrations/upgrade-guard.js";
import type { HttpTransport } from "./ports.js";
import { resolveServerHttpUrl } from "./server-url.js";

function getDefaultTransport(transport?: HttpTransport): HttpTransport {
  return transport ?? (globalThis.fetch.bind(globalThis) as unknown as HttpTransport);
}

export interface UploadEncryptedBlobOptions {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly cipherBytes: Uint8Array;
  readonly cipherSha256: string;
  readonly clientFormatVersion?: number;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
}

export async function uploadEncryptedBlob(
  options: UploadEncryptedBlobOptions,
): Promise<BlobStoredResponse> {
  const url = resolveServerHttpUrl(
    options.serverUrl,
    `/v1/vaults/${encodeURIComponent(options.vaultId)}/blobs/${encodeURIComponent(options.cipherSha256)}`,
  );
  const transport = getDefaultTransport(options.transport);
  let res: Awaited<ReturnType<HttpTransport>>;
  try {
    res = await transport(url, {
      method: "PUT",
      headers: {
        "content-type": "application/octet-stream",
        accept: "application/json",
        authorization: `Bearer ${options.deviceToken}`,
        "x-cipher-sha256": options.cipherSha256,
        ...buildClientFormatHeaders(options.clientFormatVersion),
      },
      body: toArrayBufferBytes(options.cipherBytes),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    if (err instanceof SyncApiError) {
      throw err;
    }
    const isAbort = err instanceof DOMException && err.name === "AbortError";
    throw new SyncApiError({
      message: err instanceof Error ? err.message : "Blob upload network failure",
      retryable: !isAbort,
    });
  }

  const rawText = await res.text();
  if (!res.ok) {
    return throwSyncApiResponseError(res.status, rawText, "uploadEncryptedBlob");
  }
  return parseBlobStoredResponse(JSON.parse(rawText));
}

export interface DownloadEncryptedBlobOptions {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly blobId: string;
  readonly clientFormatVersion?: number;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
}

export async function downloadEncryptedBlob(
  options: DownloadEncryptedBlobOptions,
): Promise<Uint8Array<ArrayBuffer>> {
  const url = resolveServerHttpUrl(
    options.serverUrl,
    `/v1/vaults/${encodeURIComponent(options.vaultId)}/blobs/${encodeURIComponent(options.blobId)}`,
  );
  const transport = getDefaultTransport(options.transport);
  let res: Awaited<ReturnType<HttpTransport>>;
  try {
    res = await transport(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${options.deviceToken}`,
        ...buildClientFormatHeaders(options.clientFormatVersion),
      },
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    if (err instanceof SyncApiError) {
      throw err;
    }
    const isAbort = err instanceof DOMException && err.name === "AbortError";
    throw new SyncApiError({
      message: err instanceof Error ? err.message : "Blob download network failure",
      retryable: !isAbort,
    });
  }

  if (!res.ok) {
    const rawText = await res.text();
    return throwSyncApiResponseError(res.status, rawText, "downloadEncryptedBlob");
  }
  if (typeof res.arrayBuffer !== "function") {
    throw new SyncApiError({
      message: "HttpTransportResponse does not implement arrayBuffer() for binary downloads",
      retryable: false,
      status: res.status,
    });
  }
  const buf = await res.arrayBuffer();
  return new Uint8Array(buf);
}

export interface CommitRevisionClientOptions {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly request: CommitRevisionRequest;
  readonly clientFormatVersion?: number;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
}

export async function commitRevision(
  options: CommitRevisionClientOptions,
): Promise<CommitRevisionResponse> {
  const url = resolveServerHttpUrl(
    options.serverUrl,
    `/v1/vaults/${encodeURIComponent(options.vaultId)}/revisions`,
  );
  const transport = getDefaultTransport(options.transport);
  let res: Awaited<ReturnType<HttpTransport>>;
  try {
    res = await transport(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${options.deviceToken}`,
        "idempotency-key": options.request.idempotencyKey,
        ...buildClientFormatHeaders(options.clientFormatVersion),
      },
      body: JSON.stringify(options.request),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    if (err instanceof SyncApiError) {
      throw err;
    }
    const isAbort = err instanceof DOMException && err.name === "AbortError";
    throw new SyncApiError({
      message: err instanceof Error ? err.message : "Commit revision network failure",
      retryable: !isAbort,
    });
  }

  const rawText = await res.text();
  if (res.status === 200 || res.status === 409) {
    return parseCommitRevisionResponse(JSON.parse(rawText));
  }
  return throwSyncApiResponseError(res.status, rawText, "commitRevision");
}

export interface PullChangesClientOptions {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly since: number;
  readonly limit?: number;
  readonly snapshotAfter?: number;
  readonly clientFormatVersion?: number;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
}

export async function pullChanges(options: PullChangesClientOptions): Promise<PullChangesResponse> {
  const query: Record<string, string> = { since: String(options.since) };
  if (options.limit !== undefined) {
    query.limit = String(options.limit);
  }
  if (options.snapshotAfter !== undefined) {
    query.snapshotAfter = String(options.snapshotAfter);
  }
  const url = resolveServerHttpUrl(
    options.serverUrl,
    `/v1/vaults/${encodeURIComponent(options.vaultId)}/changes`,
    query,
  );
  return requestValidatedJson({
    url,
    method: "GET",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${options.deviceToken}`,
      ...buildClientFormatHeaders(options.clientFormatVersion),
    },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.transport ? { transport: options.transport } : {}),
    label: "pullChanges",
    parse: parsePullChangesResponse,
  });
}

export interface IssueWsTicketClientOptions {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly clientFormatVersion?: number;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
}

export async function issueWsTicket(
  options: IssueWsTicketClientOptions,
): Promise<IssueWsTicketResponse> {
  const url = resolveServerHttpUrl(
    options.serverUrl,
    `/v1/vaults/${encodeURIComponent(options.vaultId)}/ws-ticket`,
  );
  return requestValidatedJson({
    url,
    method: "POST",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${options.deviceToken}`,
      ...buildClientFormatHeaders(options.clientFormatVersion),
    },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.transport ? { transport: options.transport } : {}),
    label: "issueWsTicket",
    parse: parseIssueWsTicketResponse,
  });
}
