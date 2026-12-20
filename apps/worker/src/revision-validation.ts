import { type CommitRevisionRequest, safeParseCommitRevisionRequest } from "@ocs/protocol";
import { errorResponse } from "./http-response.js";
import type { WorkerEnv } from "./index.js";
import { readBoundedUtf8Body } from "./request-body.js";
import { r2BlobObjectKey } from "./vault-schema.js";

const MAX_COMMIT_BODY_BYTES = 65_536;

export type ParsedCommitRequestResult =
  | { readonly ok: true; readonly req: CommitRevisionRequest }
  | { readonly ok: false; readonly response: Response };

export function computeRequestFingerprint(req: CommitRevisionRequest): string {
  return JSON.stringify([
    req.fileId,
    req.expectedBaseRev,
    req.op,
    req.metaCiphertext,
    req.blobId,
    req.cipherSha256,
    req.cipherSize,
  ]);
}

export async function verifyUpsertBlobInR2(
  env: WorkerEnv,
  vaultId: string,
  req: CommitRevisionRequest,
): Promise<Response | null> {
  if (req.op !== "upsert") {
    return null;
  }
  if (req.blobId === null || req.cipherSha256 === null || req.cipherSize === null) {
    return errorResponse("bad_request", "Upsert revision requires blob metadata", 400);
  }
  if (req.blobId !== req.cipherSha256) {
    return errorResponse("bad_request", "blobId must equal cipherSha256", 400);
  }
  const head = await env.BLOBS.head(r2BlobObjectKey(vaultId, req.blobId));
  if (!head) {
    return errorResponse(
      "blob_missing",
      "Referenced encrypted blob is not durably stored in R2",
      400,
    );
  }
  const storedSha = head.customMetadata?.cipherSha256;
  if (head.size !== req.cipherSize || (storedSha !== undefined && storedSha !== req.cipherSha256)) {
    return errorResponse(
      "integrity_mismatch",
      "R2 blob metadata does not match commit request",
      400,
    );
  }
  return null;
}

export async function parseCommitRequestFromHttp(
  request: Request,
): Promise<ParsedCommitRequestResult> {
  let rawText: string | null;
  try {
    rawText = await readBoundedUtf8Body(request, MAX_COMMIT_BODY_BYTES);
  } catch {
    return { ok: false, response: errorResponse("bad_request", "Invalid UTF-8 commit body", 400) };
  }
  if (rawText === null) {
    return { ok: false, response: errorResponse("bad_request", "Commit body exceeds limit", 400) };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return { ok: false, response: errorResponse("bad_request", "Malformed JSON commit body", 400) };
  }
  const validated = safeParseCommitRevisionRequest(parsedJson);
  if (!validated.success) {
    return {
      ok: false,
      response: errorResponse("bad_request", `Invalid commit request: ${validated.message}`, 400),
    };
  }
  const headerIdem = request.headers.get("idempotency-key")?.trim();
  if (headerIdem && headerIdem !== validated.value.idempotencyKey) {
    return {
      ok: false,
      response: errorResponse("bad_request", "idempotency-key header does not match body", 400),
    };
  }
  return { ok: true, req: validated.value };
}
