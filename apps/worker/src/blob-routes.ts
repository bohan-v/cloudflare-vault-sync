import {
  type BlobStoredResponse,
  CLIENT_FORMAT_VERSION_HEADER,
  MAX_BLOB_CIPHER_BYTES,
} from "@ocs/protocol";
import { errorResponse, jsonResponse } from "./http-response.js";
import type { WorkerEnv } from "./index.js";
import { readBoundedBinaryBody, sha256HexBytes } from "./request-body.js";
import { r2BlobObjectKey } from "./vault-schema.js";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

async function verifyDeviceViaCoordinator(
  request: Request,
  env: WorkerEnv,
  vaultId: string,
): Promise<Response | null> {
  const authHeader = request.headers.get("authorization");
  if (!authHeader) {
    return errorResponse("unauthorized", "Missing authorization bearer token", 401);
  }
  const formatHeader = request.headers.get(CLIENT_FORMAT_VERSION_HEADER);
  const headers: Record<string, string> = { authorization: authHeader };
  if (formatHeader !== null) {
    headers[CLIENT_FORMAT_VERSION_HEADER] = formatHeader;
  }
  const stub = env.VAULT_COORDINATOR.get(env.VAULT_COORDINATOR.idFromName(vaultId));
  const authRes = await stub.fetch("https://do.internal/v1/internal/auth-device", {
    method: "POST",
    headers,
  });
  return authRes.ok ? null : authRes;
}

type VerifiedCipherBody =
  | { readonly ok: true; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly ok: false; readonly response: Response };

async function readVerifiedCiphertextBody(
  request: Request,
  cipherSha256: string,
): Promise<VerifiedCipherBody> {
  const headerSha = request.headers.get("x-cipher-sha256")?.trim().toLowerCase();
  if (headerSha !== undefined && headerSha !== cipherSha256) {
    return {
      ok: false,
      response: errorResponse("integrity_mismatch", "x-cipher-sha256 header mismatch", 400),
    };
  }
  const bodyResult = await readBoundedBinaryBody(request, MAX_BLOB_CIPHER_BYTES);
  if (!bodyResult.ok) {
    const response =
      bodyResult.reason === "too_large"
        ? errorResponse(
            "payload_too_large",
            `Encrypted blob exceeds ${MAX_BLOB_CIPHER_BYTES} bytes`,
            413,
          )
        : errorResponse("bad_request", "Failed to read binary blob body", 400);
    return { ok: false, response };
  }
  if (bodyResult.bytes.byteLength === 0) {
    return {
      ok: false,
      response: errorResponse("bad_request", "Encrypted blob body must not be empty", 400),
    };
  }
  if ((await sha256HexBytes(bodyResult.bytes)) !== cipherSha256) {
    return {
      ok: false,
      response: errorResponse("integrity_mismatch", "Ciphertext SHA-256 digest mismatch", 400),
    };
  }
  return { ok: true, bytes: bodyResult.bytes };
}

export async function handleBlobPut(
  request: Request,
  env: WorkerEnv,
  vaultId: string,
  cipherSha256: string,
): Promise<Response> {
  if (!SHA256_HEX_RE.test(cipherSha256)) {
    return errorResponse("bad_request", "Blob path digest must be a 64-char SHA-256 hex", 400);
  }
  const authErr = await verifyDeviceViaCoordinator(request, env, vaultId);
  if (authErr !== null) {
    return authErr;
  }

  const verified = await readVerifiedCiphertextBody(request, cipherSha256);
  if (!verified.ok) {
    return verified.response;
  }

  const bytes = verified.bytes;
  const r2Key = r2BlobObjectKey(vaultId, cipherSha256);
  const existing = await env.BLOBS.head(r2Key);
  if (existing !== null && existing.size === bytes.byteLength) {
    const payload: BlobStoredResponse = {
      blobId: cipherSha256,
      cipherSha256,
      cipherSize: bytes.byteLength,
      alreadyExisted: true,
    };
    return jsonResponse(payload, 200);
  }

  await env.BLOBS.put(r2Key, bytes, {
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: {
      cipherSha256,
      cipherSize: String(bytes.byteLength),
    },
  });

  const payload: BlobStoredResponse = {
    blobId: cipherSha256,
    cipherSha256,
    cipherSize: bytes.byteLength,
    alreadyExisted: false,
  };
  return jsonResponse(payload, 201);
}

export async function handleBlobGet(
  request: Request,
  env: WorkerEnv,
  vaultId: string,
  blobId: string,
): Promise<Response> {
  if (!SHA256_HEX_RE.test(blobId)) {
    return errorResponse("bad_request", "blobId must be a 64-char SHA-256 hex digest", 400);
  }
  const authErr = await verifyDeviceViaCoordinator(request, env, vaultId);
  if (authErr !== null) {
    return authErr;
  }

  const obj = await env.BLOBS.get(r2BlobObjectKey(vaultId, blobId));
  if (!obj) {
    return errorResponse("not_found", "Encrypted blob not found", 404);
  }

  return new Response(obj.body, {
    status: 200,
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(obj.size),
      "x-cipher-sha256": blobId,
      "cache-control": "private, immutable, max-age=31536000",
    },
  });
}
