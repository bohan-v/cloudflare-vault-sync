import {
  evaluateHandshake,
  MIN_CLIENT_FORMAT_VERSION,
  safeParseHandshakeRequest,
} from "@ocs/protocol";
import { errorResponse, jsonResponse } from "./http-response.js";
import { isValidVaultId, type WorkerEnv } from "./index.js";
import { readBoundedUtf8Body } from "./request-body.js";
import type { VaultStatusPayload } from "./vault-coordinator.js";

const MAX_HANDSHAKE_BODY_BYTES = 16_384;

function isVaultStatusPayload(value: unknown): value is VaultStatusPayload {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const rec = value as {
    vaultReady?: unknown;
    schemaVersion?: unknown;
    minClientFormatVersion?: unknown;
  };
  return (
    rec.vaultReady === true &&
    typeof rec.schemaVersion === "number" &&
    typeof rec.minClientFormatVersion === "number"
  );
}

async function queryVaultReadiness(
  vaultId: string,
  env: WorkerEnv,
): Promise<
  | { readonly ok: true; readonly status: VaultStatusPayload }
  | { readonly ok: false; readonly response: Response }
> {
  if (!env.VAULT_COORDINATOR || !env.BLOBS || typeof env.BLOBS.head !== "function") {
    return {
      ok: false,
      response: errorResponse(
        "internal_error",
        "Worker storage bindings (VAULT_COORDINATOR / BLOBS) are not configured",
        500,
      ),
    };
  }

  const doId = env.VAULT_COORDINATOR.idFromName(vaultId);
  const stub = env.VAULT_COORDINATOR.get(doId);
  const [, doRes] = await Promise.all([
    env.BLOBS.head(`vaults/${encodeURIComponent(vaultId)}/_meta/readiness`),
    stub.fetch("https://do.internal/v1/vault-status"),
  ]);

  if (!doRes.ok) {
    return {
      ok: false,
      response: errorResponse("internal_error", "VaultCoordinator status check failed", 502),
    };
  }
  const statusJson: unknown = await doRes.json();
  if (!isVaultStatusPayload(statusJson)) {
    return {
      ok: false,
      response: errorResponse("internal_error", "Invalid VaultCoordinator status payload", 502),
    };
  }
  return { ok: true, status: statusJson };
}

async function parseHandshakeJsonFromRequest(
  request: Request,
): Promise<
  | { readonly ok: true; readonly json: unknown }
  | { readonly ok: false; readonly response: Response }
> {
  let rawText: string | null;
  try {
    rawText = await readBoundedUtf8Body(request, MAX_HANDSHAKE_BODY_BYTES);
  } catch {
    return {
      ok: false,
      response: errorResponse("bad_request", "Invalid UTF-8 in handshake request body", 400),
    };
  }
  if (rawText === null) {
    return {
      ok: false,
      response: errorResponse("bad_request", "Handshake request body exceeds size limit", 400),
    };
  }
  try {
    return { ok: true, json: JSON.parse(rawText) };
  } catch {
    return {
      ok: false,
      response: errorResponse("bad_request", "Malformed JSON in handshake request body", 400),
    };
  }
}

export async function handleHandshakeRequest(request: Request, env: WorkerEnv): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse("method_not_allowed", "Only POST is allowed on /v1/handshake", 405, {
      headers: { allow: "POST, OPTIONS" },
    });
  }
  const body = await parseHandshakeJsonFromRequest(request);
  if (!body.ok) return body.response;

  const validation = safeParseHandshakeRequest(body.json);
  if (!validation.success) {
    return errorResponse("bad_request", `Invalid handshake request: ${validation.message}`, 400);
  }

  const handshakeReq = validation.value;
  let effectiveMinFormat: number = MIN_CLIENT_FORMAT_VERSION;
  let vaultReady: boolean | undefined;

  if (handshakeReq.vaultId !== undefined) {
    if (!isValidVaultId(handshakeReq.vaultId)) {
      return errorResponse("bad_request", "Invalid vaultId format", 400);
    }
    const vaultCheck = await queryVaultReadiness(handshakeReq.vaultId, env);
    if (!vaultCheck.ok) return vaultCheck.response;
    effectiveMinFormat = Math.max(effectiveMinFormat, vaultCheck.status.minClientFormatVersion);
    vaultReady = vaultCheck.status.vaultReady;
  }

  const outcome = evaluateHandshake(handshakeReq, {
    minClientFormatVersion: effectiveMinFormat,
    ...(vaultReady !== undefined ? { vaultReady } : {}),
  });
  return jsonResponse(outcome, 200);
}
