import { errorResponse } from "./http-response.js";

const STATIC_ALLOWED_ORIGINS = new Set(["app://obsidian.md", "capacitor://localhost"]);
const LOOPBACK_ORIGIN_RE = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::([1-9]\d{0,4}))?$/;

const ALLOWED_METHODS = "GET, HEAD, POST, PUT, DELETE, OPTIONS";
const ALLOWED_HEADERS =
  "content-type, authorization, x-cipher-sha256, idempotency-key, x-ocs-client-format-version";
const EXPOSED_HEADERS = "x-cipher-sha256";
const MAX_AGE_SECONDS = "86400";

export function isAllowedCorsOrigin(origin: string): boolean {
  if (STATIC_ALLOWED_ORIGINS.has(origin)) {
    return true;
  }
  const match = LOOPBACK_ORIGIN_RE.exec(origin);
  if (!match) {
    return false;
  }
  const portText = match[1];
  if (portText === undefined) {
    return true;
  }
  const port = Number(portText);
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

function appendVaryOrigin(headers: Headers): void {
  const existing = headers.get("vary");
  if (!existing) {
    headers.set("vary", "Origin");
    return;
  }
  const tokens = existing.split(",").map((part) => part.trim().toLowerCase());
  if (!tokens.includes("origin")) {
    headers.set("vary", `${existing}, Origin`);
  }
}

export function handleCorsPreflight(request: Request): Response | null {
  if (request.method !== "OPTIONS") {
    return null;
  }
  const origin = request.headers.get("origin");
  if (origin === null) {
    return new Response(null, {
      status: 204,
      headers: {
        allow: ALLOWED_METHODS,
        vary: "Origin",
      },
    });
  }
  if (!isAllowedCorsOrigin(origin)) {
    const denied = errorResponse("unauthorized", "Origin is not permitted by CORS policy", 403);
    return withCorsHeaders(request, denied);
  }
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": ALLOWED_METHODS,
      "access-control-allow-headers": ALLOWED_HEADERS,
      "access-control-expose-headers": EXPOSED_HEADERS,
      "access-control-max-age": MAX_AGE_SECONDS,
      vary: "Origin",
    },
  });
}

export function withCorsHeaders(request: Request, response: Response): Response {
  if (response.status === 101) {
    return response;
  }
  const headers = new Headers(response.headers);
  appendVaryOrigin(headers);
  const origin = request.headers.get("origin");
  if (origin !== null && isAllowedCorsOrigin(origin)) {
    headers.set("access-control-allow-origin", origin);
    headers.set("access-control-expose-headers", EXPOSED_HEADERS);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
