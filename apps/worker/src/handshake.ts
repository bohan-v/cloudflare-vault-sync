import {
  evaluateHandshake,
  MIN_CLIENT_FORMAT_VERSION,
  safeParseHandshakeRequest,
} from "@ocs/protocol";
import { errorResponse, jsonResponse } from "./http-response.js";
import type { WorkerEnv } from "./index.js";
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

export async function handleHandshakeRequest(request: Request, env: WorkerEnv): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse("method_not_allowed", "Only POST is allowed on /v1/handshake", 405, {
      headers: { allow: "POST, OPTIONS" },
    });
  }

  let rawText: string | null;
  try {
    rawText = await readBoundedUtf8Body(request, MAX_HANDSHAKE_BODY_BYTES);
  } catch {
    return errorResponse("bad_request", "Invalid UTF-8 in handshake request body", 400);
  }
  if (rawText === null) {
    return errorResponse("bad_request", "Handshake request body exceeds size limit", 400);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return errorResponse("bad_request", "Malformed JSON in handshake request body", 400);
  }

  const validation = safeParseHandshakeRequest(parsedJson);
  if (!validation.success) {
    return errorResponse("bad_request", `Invalid handshake request: ${validation.message}`, 400);
  }

  const handshakeReq = validation.value;
  let effectiveMinFormat: number = MIN_CLIENT_FORMAT_VERSION;
  let vaultReady: boolean | undefined;

  if (handshakeReq.vaultId !== undefined) {
    const vaultCheck = await queryVaultReadiness(handshakeReq.vaultId, env);
    if (!vaultCheck.ok) {
      return vaultCheck.response;
    }
    effectiveMinFormat = Math.max(effectiveMinFormat, vaultCheck.status.minClientFormatVersion);
    vaultReady = vaultCheck.status.vaultReady;
  }

  const outcome = evaluateHandshake(handshakeReq, {
    minClientFormatVersion: effectiveMinFormat,
    ...(vaultReady !== undefined ? { vaultReady } : {}),
  });
  return jsonResponse(outcome, 200);
}
