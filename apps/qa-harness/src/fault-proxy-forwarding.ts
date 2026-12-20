import type http from "node:http";
import net from "node:net";
import tls from "node:tls";
import { createErrorEnvelope, PROTOCOL_ERROR_CODES, type ProtocolErrorCode } from "@ocs/protocol";
import type { FaultHttpStatus, InjectHttpFailureRuleOptions } from "./fault-proxy-types.js";
import type { PeerKind } from "./peer-types.js";

const HOP_BY_HOP_REQ_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "keep-alive",
]);
const SKIPPED_RES_HEADERS = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "keep-alive",
  "transfer-encoding",
]);
const PROTOCOL_CODE_SET = new Set<string>(PROTOCOL_ERROR_CODES);

export interface PeerProxyRuntime {
  offline: boolean;
  readonly sockets: Set<net.Socket>;
}

export function matchesRequestFilter(
  req: { readonly peer: PeerKind; readonly method: string; readonly path: string },
  filter: {
    readonly peer?: PeerKind;
    readonly method?: string;
    readonly pathPattern: string | RegExp;
  },
): boolean {
  if (filter.peer !== undefined && filter.peer !== req.peer) return false;
  if (filter.method !== undefined) {
    if (filter.method.toUpperCase() !== req.method) return false;
  } else if (req.method === "OPTIONS") {
    return false;
  }
  return typeof filter.pathPattern === "string"
    ? req.path.includes(filter.pathPattern)
    : filter.pathPattern.test(req.path);
}

export function trackSocket(runtime: PeerProxyRuntime, socket: net.Socket): void {
  socket.setMaxListeners(0);
  socket.setNoDelay(true);
  socket.on("error", () => undefined);
  if (runtime.offline) {
    socket.destroy();
    return;
  }
  runtime.sockets.add(socket);
  socket.once("close", () => {
    runtime.sockets.delete(socket);
  });
}

export function readIncomingBody(req: http.IncomingMessage): Promise<Buffer<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    req.once("end", () => {
      const merged = Buffer.concat(chunks);
      const out = Buffer.allocUnsafe(merged.byteLength);
      merged.copy(out);
      resolve(out);
    });
    req.once("error", reject);
  });
}

export function sendInjectedFailureResponse(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  rule: InjectHttpFailureRuleOptions & { readonly status: FaultHttpStatus },
): void {
  const rawCode = rule.errorCode ?? (rule.status === 429 ? "rate_limited" : "internal_error");
  const wireCode: ProtocolErrorCode = PROTOCOL_CODE_SET.has(rawCode)
    ? (rawCode as ProtocolErrorCode)
    : "internal_error";
  const retryable = rule.status === 429 || rule.status >= 500;
  const detailMsg = rule.message ?? `Injected HTTP ${rule.status} fault (${rawCode})`;
  const message = detailMsg.includes(rawCode) ? detailMsg : `[${rawCode}] ${detailMsg}`;
  const payload = Buffer.from(JSON.stringify(createErrorEnvelope(wireCode, message, retryable)));
  const origin = req.headers.origin;
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(payload.byteLength),
    vary: "Origin",
  };
  if (typeof origin === "string" && origin.length > 0) {
    headers["access-control-allow-origin"] = origin;
  }
  res.writeHead(rule.status, headers);
  res.end(payload);
}

export function extractIdempotencyHeader(req: http.IncomingMessage): string | null {
  const val = req.headers["idempotency-key"];
  return typeof val === "string" && val.length > 0 ? val : null;
}

function buildUpstreamHeaders(req: http.IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(req.headers)) {
    if (val === undefined || HOP_BY_HOP_REQ_HEADERS.has(key.toLowerCase())) continue;
    out[key] = Array.isArray(val) ? val.join(", ") : val;
  }
  return out;
}

function parseUpstreamJsonOutcome(
  contentType: string | null,
  resBuf: Buffer,
): { readonly replayed: boolean; readonly isConflictOutcome: boolean } {
  if (!contentType?.toLowerCase().includes("application/json")) {
    return { replayed: false, isConflictOutcome: false };
  }
  try {
    const parsed: unknown = JSON.parse(resBuf.toString("utf8"));
    if (typeof parsed !== "object" || parsed === null) {
      return { replayed: false, isConflictOutcome: false };
    }
    const rec = parsed as { replayed?: unknown; outcome?: unknown };
    return {
      replayed: rec.replayed === true,
      isConflictOutcome: rec.outcome === "conflict",
    };
  } catch {
    return { replayed: false, isConflictOutcome: false };
  }
}

export async function forwardHttpToUpstream(params: {
  readonly upstreamBaseUrl: URL;
  readonly req: http.IncomingMessage;
  readonly res: http.ServerResponse;
  readonly body: Buffer<ArrayBuffer>;
  readonly shouldDropCommittedResponse: () => boolean;
}): Promise<{
  readonly status: number;
  readonly upstreamReplayed: boolean;
  readonly dropped: boolean;
}> {
  const { upstreamBaseUrl, req, res, body, shouldDropCommittedResponse } = params;
  const method = (req.method ?? "GET").toUpperCase();
  const targetUrl = new URL(req.url ?? "/", upstreamBaseUrl);
  const sendBody = method !== "GET" && method !== "HEAD" && body.byteLength > 0;
  const upstreamRes = await fetch(targetUrl, {
    method,
    headers: buildUpstreamHeaders(req),
    ...(sendBody ? { body } : {}),
  });
  const resBuf = Buffer.from(await upstreamRes.arrayBuffer());
  const { replayed, isConflictOutcome } = parseUpstreamJsonOutcome(
    upstreamRes.headers.get("content-type"),
    resBuf,
  );
  const upstreamCommitted = upstreamRes.ok && !isConflictOutcome;

  if (upstreamCommitted && shouldDropCommittedResponse()) {
    req.socket.destroy();
    return { status: upstreamRes.status, upstreamReplayed: replayed, dropped: true };
  }

  const outHeaders: Record<string, string> = { "content-length": String(resBuf.byteLength) };
  upstreamRes.headers.forEach((value, key) => {
    if (!SKIPPED_RES_HEADERS.has(key.toLowerCase())) outHeaders[key] = value;
  });
  res.writeHead(upstreamRes.status, outHeaders);
  res.end(resBuf);
  return { status: upstreamRes.status, upstreamReplayed: replayed, dropped: false };
}

function connectUpstreamRawSocket(upstreamUrl: URL): net.Socket {
  const isTls = upstreamUrl.protocol === "https:";
  const port = upstreamUrl.port ? Number(upstreamUrl.port) : isTls ? 443 : 80;
  return isTls
    ? tls.connect({
        host: upstreamUrl.hostname,
        port,
        servername: upstreamUrl.hostname,
        ALPNProtocols: ["http/1.1"],
      })
    : net.connect({ host: upstreamUrl.hostname, port });
}

interface HoldGateBundle<TRule> {
  readonly rule: TRule & {
    released: boolean;
    heldCount: number;
    readonly gatePromise: Promise<void>;
    readonly notifyHeld: () => void;
    readonly openGate: () => void;
  };
  readonly gate: {
    waitUntilHeld(timeoutMs?: number): Promise<void>;
    release(): void;
    getHeldCount(): number;
  };
}

export function createHoldGateRule<
  TRule extends {
    readonly peer?: PeerKind;
    readonly method?: string;
    readonly pathPattern: string | RegExp;
  },
>(options: TRule): HoldGateBundle<TRule> {
  let markHeld: () => void = () => undefined;
  let openGate: () => void = () => undefined;
  const heldPromise = new Promise<void>((resolve) => {
    markHeld = resolve;
  });
  const gatePromise = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  const rule = {
    ...options,
    released: false,
    heldCount: 0,
    gatePromise,
    notifyHeld: () => markHeld(),
    openGate: () => {
      rule.released = true;
      openGate();
    },
  };
  return {
    rule,
    gate: {
      waitUntilHeld(timeoutMs = 15_000): Promise<void> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Timed out after ${timeoutMs}ms waiting for held request`)),
            timeoutMs,
          );
        });
        return Promise.race([heldPromise, timeout]).finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        });
      },
      release: () => rule.openGate(),
      getHeldCount: () => rule.heldCount,
    },
  };
}

export function forwardWsUpgrade(params: {
  readonly runtime: PeerProxyRuntime;
  readonly upstreamUrl: URL;
  readonly req: http.IncomingMessage;
  readonly clientSocket: net.Socket;
  readonly head: Buffer;
}): void {
  const { runtime, upstreamUrl, req, clientSocket, head } = params;
  trackSocket(runtime, clientSocket);
  if (runtime.offline) return;

  const upstreamSocket = connectUpstreamRawSocket(upstreamUrl);
  trackSocket(runtime, upstreamSocket);
  const cleanupBoth = () => {
    clientSocket.destroy();
    upstreamSocket.destroy();
  };
  clientSocket.once("close", cleanupBoth);
  upstreamSocket.once("close", cleanupBoth);

  upstreamSocket.once("connect", () => {
    if (runtime.offline || clientSocket.destroyed) {
      cleanupBoth();
      return;
    }
    const lines = [`${req.method ?? "GET"} ${req.url ?? "/"} HTTP/${req.httpVersion}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i];
      const val = req.rawHeaders[i + 1] ?? "";
      if (!name) continue;
      lines.push(name.toLowerCase() === "host" ? `Host: ${upstreamUrl.host}` : `${name}: ${val}`);
    }
    lines.push("", "");
    upstreamSocket.write(lines.join("\r\n"));
    if (head.byteLength > 0) upstreamSocket.write(head);
    upstreamSocket.pipe(clientSocket);
    clientSocket.pipe(upstreamSocket);
  });
}
