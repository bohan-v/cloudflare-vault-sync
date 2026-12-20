import { handleBlobGet, handleBlobPut } from "./blob-routes.js";
import { handleCorsPreflight, withCorsHeaders } from "./cors.js";
import { handleHandshakeRequest } from "./handshake.js";
import { errorResponse, type HealthPayload, handleHealthRequest } from "./http-response.js";
import {
  handleQaVaultResetAtWorker,
  isQaVaultResetEnabled,
  type QaVaultResetResponse,
} from "./qa-reset-route.js";
import { VaultCoordinator, type VaultStatusPayload } from "./vault-coordinator.js";

export interface WorkerEnv {
  readonly VAULT_COORDINATOR: DurableObjectNamespace<VaultCoordinator>;
  readonly BLOBS: R2Bucket;
  readonly BOOTSTRAP_ENROLLMENT_SECRET?: string;
  readonly ALLOW_QA_VAULT_RESET?: string;
}

export { isAllowedCorsOrigin } from "./cors.js";
export type { HealthPayload, QaVaultResetResponse, VaultStatusPayload };
export { VaultCoordinator };

const VAULT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function isValidVaultId(vaultId: string): boolean {
  return VAULT_ID_RE.test(vaultId) && vaultId !== "." && vaultId !== "..";
}

function ensureStorageBindings(env: WorkerEnv): Response | null {
  if (!env.VAULT_COORDINATOR || !env.BLOBS) {
    return errorResponse(
      "internal_error",
      "Worker storage bindings (VAULT_COORDINATOR / BLOBS) are not configured",
      500,
    );
  }
  return null;
}

function routeBlobSubpath(
  request: Request,
  env: WorkerEnv,
  vaultId: string,
  rawBlobId: string,
): Promise<Response> | Response {
  let targetId: string;
  try {
    targetId = decodeURIComponent(rawBlobId);
  } catch {
    return errorResponse("bad_request", "Malformed blob identifier", 400);
  }
  if (request.method === "PUT") return handleBlobPut(request, env, vaultId, targetId);
  if (request.method === "GET") return handleBlobGet(request, env, vaultId, targetId);
  return errorResponse("method_not_allowed", "Only GET and PUT are allowed on /blobs/:id", 405, {
    headers: { allow: "GET, PUT, OPTIONS" },
  });
}

async function routeVaultScopedRequest(
  request: Request,
  env: WorkerEnv,
  rawVaultId: string,
  subpath: string,
): Promise<Response> {
  let vaultId: string;
  try {
    vaultId = decodeURIComponent(rawVaultId);
  } catch {
    return errorResponse("bad_request", "Malformed vaultId URI encoding", 400);
  }
  if (!isValidVaultId(vaultId)) return errorResponse("bad_request", "Invalid vaultId format", 400);
  if (subpath === "/qa-reset" && !isQaVaultResetEnabled(env)) {
    return errorResponse("not_found", "Route not found", 404);
  }

  const bindingErr = ensureStorageBindings(env);
  if (bindingErr !== null) return bindingErr;
  if (subpath === "/qa-reset") return handleQaVaultResetAtWorker(request, env, vaultId);

  const blobMatch = /^\/blobs\/([^/]+)$/.exec(subpath);
  if (blobMatch?.[1]) return routeBlobSubpath(request, env, vaultId, blobMatch[1]);

  const stub = env.VAULT_COORDINATOR.get(env.VAULT_COORDINATOR.idFromName(vaultId));
  return stub.fetch(request);
}

async function routeWorkerRequest(request: Request, env: WorkerEnv): Promise<Response> {
  const preflight = handleCorsPreflight(request);
  if (preflight !== null) {
    return preflight;
  }

  const health = handleHealthRequest(request, "worker");
  if (health !== null) {
    return withCorsHeaders(request, health);
  }

  const url = new URL(request.url);
  if (url.pathname === "/v1/handshake") {
    const response = await handleHandshakeRequest(request, env);
    return withCorsHeaders(request, response);
  }

  const vaultMatch = /^\/v1\/vaults\/([^/]+)(\/.*)$/.exec(url.pathname);
  if (vaultMatch?.[1] && vaultMatch[2]) {
    const response = await routeVaultScopedRequest(request, env, vaultMatch[1], vaultMatch[2]);
    return withCorsHeaders(request, response);
  }

  return withCorsHeaders(request, errorResponse("not_found", "Route not found", 404));
}

const worker: ExportedHandler<WorkerEnv> = {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    try {
      return await routeWorkerRequest(request, env);
    } catch {
      return withCorsHeaders(
        request,
        errorResponse("internal_error", "Internal server error", 500),
      );
    }
  },
};

export default worker;
