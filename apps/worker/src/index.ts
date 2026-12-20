import { DurableObject } from "cloudflare:workers";
import { PROTOCOL_VERSION, type ProtocolVersion } from "@ocs/protocol";

export interface WorkerEnv {
  readonly VAULT_COORDINATOR: DurableObjectNamespace<VaultCoordinator>;
  readonly BLOBS: R2Bucket;
}

export interface HealthPayload {
  readonly status: "ok";
  readonly service: "worker" | "vault-coordinator";
  readonly protocolVersion: ProtocolVersion;
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function handleHealthRequest(request: Request, service: HealthPayload["service"]): Response | null {
  const url = new URL(request.url);
  if (url.pathname !== "/health") {
    return null;
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse({ error: "method_not_allowed" }, 405, { allow: "GET, HEAD" });
  }
  if (request.method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }
  const payload: HealthPayload = {
    status: "ok",
    service,
    protocolVersion: PROTOCOL_VERSION,
  };
  return jsonResponse(payload, 200);
}

export class VaultCoordinator extends DurableObject<WorkerEnv> {
  override async fetch(request: Request): Promise<Response> {
    const health = handleHealthRequest(request, "vault-coordinator");
    if (health !== null) {
      return health;
    }
    return jsonResponse({ error: "not_found" }, 404);
  }
}

const worker: ExportedHandler<WorkerEnv> = {
  async fetch(request: Request): Promise<Response> {
    const health = handleHealthRequest(request, "worker");
    if (health !== null) {
      return health;
    }
    return jsonResponse({ error: "not_found" }, 404);
  },
};

export default worker;
