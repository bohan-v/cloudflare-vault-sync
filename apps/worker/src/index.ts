import { handleCorsPreflight, withCorsHeaders } from "./cors.js";
import { handleHandshakeRequest } from "./handshake.js";
import { errorResponse, type HealthPayload, handleHealthRequest } from "./http-response.js";
import { VaultCoordinator, type VaultStatusPayload } from "./vault-coordinator.js";

export interface WorkerEnv {
  readonly VAULT_COORDINATOR: DurableObjectNamespace<VaultCoordinator>;
  readonly BLOBS: R2Bucket;
}

export { isAllowedCorsOrigin } from "./cors.js";
export type { HealthPayload, VaultStatusPayload };
export { VaultCoordinator };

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
