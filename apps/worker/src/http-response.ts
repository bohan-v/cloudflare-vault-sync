import {
  createErrorEnvelope,
  PROTOCOL_VERSION,
  type ProtocolErrorCode,
  type ProtocolVersion,
} from "@ocs/protocol";

export interface HealthPayload {
  readonly status: "ok";
  readonly service: "worker" | "vault-coordinator";
  readonly protocolVersion: ProtocolVersion;
}

export function jsonResponse(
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

export function errorResponse(
  code: ProtocolErrorCode,
  message: string,
  status: number,
  options: { readonly retryable?: boolean; readonly headers?: Record<string, string> } = {},
): Response {
  return jsonResponse(
    createErrorEnvelope(code, message, options.retryable ?? status >= 500),
    status,
    options.headers,
  );
}

export function handleHealthRequest(
  request: Request,
  service: HealthPayload["service"],
): Response | null {
  const url = new URL(request.url);
  if (url.pathname !== "/health") {
    return null;
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return errorResponse("method_not_allowed", "Only GET and HEAD are allowed on /health", 405, {
      headers: { allow: "GET, HEAD" },
    });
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
