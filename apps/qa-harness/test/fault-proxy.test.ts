import { createHash } from "node:crypto";
import http from "node:http";
import type net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { type QaFaultProxy, startFaultProxy } from "../src/index.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

interface ToyUpstreamServer {
  readonly url: string;
  readonly committedKeys: Map<string, number>;
  blobHits: number;
  close(): Promise<void>;
}

function startToyUpstream(): Promise<ToyUpstreamServer> {
  const committedKeys = new Map<string, number>();
  let seq = 0;
  let blobHits = 0;
  const sockets = new Set<net.Socket>();

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
    const method = req.method ?? "GET";
    const urlPath = req.url ?? "/";
    const origin = req.headers.origin;

    if (method === "OPTIONS") {
      res.writeHead(204, {
        ...(origin ? { "access-control-allow-origin": origin } : {}),
        "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
        "access-control-allow-headers": "content-type, authorization, idempotency-key",
      });
      res.end();
      return;
    }

    if (urlPath.includes("/blobs/") && method === "PUT") {
      blobHits += 1;
      res.writeHead(201, {
        "content-type": "application/json",
        ...(origin ? { "access-control-allow-origin": origin } : {}),
      });
      res.end(JSON.stringify({ stored: true, size: Buffer.concat(chunks).byteLength }));
      return;
    }

    if (urlPath.endsWith("/revisions") && method === "POST") {
      const parsedBody = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
        forceConflict?: boolean;
      };
      if (parsedBody.forceConflict === true) {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ outcome: "conflict", headRevision: { fileRev: 2 } }));
        return;
      }
      const idem = String(req.headers["idempotency-key"] ?? "");
      const prior = committedKeys.get(idem);
      if (prior !== undefined) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ outcome: "committed", vaultSeq: prior, replayed: true }));
        return;
      }
      seq += 1;
      committedKeys.set(idem, seq);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ outcome: "committed", vaultSeq: seq, replayed: false }));
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", committedCount: committedKeys.size }));
  });

  server.on("connection", (s) => {
    sockets.add(s);
    s.once("close", () => sockets.delete(s));
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(key + WS_GUID)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Missing upstream address"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        committedKeys,
        get blobHits() {
          return blobHits;
        },
        set blobHits(v: number) {
          blobHits = v;
        },
        close: async () => {
          for (const s of sockets) s.destroy();
          await new Promise<void>((r) => server.close(() => r()));
        },
      });
    });
  });
}

describe("fault-proxy", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function bootFixture(): Promise<{ upstream: ToyUpstreamServer; proxy: QaFaultProxy }> {
    const upstream = await startToyUpstream();
    cleanups.push(() => upstream.close());
    const proxy = await startFaultProxy({ upstreamUrl: upstream.url });
    cleanups.push(() => proxy.close());
    return { upstream, proxy };
  }

  it("cuts HTTP & active WebSocket connections per-peer independently and recovers on reconnect", async () => {
    const { proxy } = await bootFixture();
    expect(proxy.macosPort).not.toBe(proxy.linuxPort);

    // Open WebSocket on macOS proxy port while online
    const ws = new WebSocket(`ws://127.0.0.1:${proxy.macosPort}/v1/vaults/v1/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("WS failed to open")), { once: true });
    });

    const wsClosed = new Promise<void>((resolve) => {
      ws.addEventListener("close", () => resolve(), { once: true });
    });

    // Cut ONLY macOS offline -> WS immediately closes & macOS HTTP fails, while Linux stays online!
    proxy.setPeerOffline("macos", true);
    expect(proxy.isPeerOffline("macos")).toBe(true);
    expect(proxy.isPeerOffline("linux-docker")).toBe(false);
    await wsClosed;

    await expect(fetch(`${proxy.macosServerUrl}/health`)).rejects.toThrow();
    const linuxRes = await fetch(`${proxy.linuxLoopbackUrl}/health`);
    expect(linuxRes.status).toBe(200);

    // Restore macOS -> HTTP succeeds again!
    proxy.setPeerOffline("macos", false);
    const macRecovered = await fetch(`${proxy.macosServerUrl}/health`);
    expect(macRecovered.status).toBe(200);
  });

  it("injects deterministic 507/500/429 HTTP faults with CORS headers without burning counts on OPTIONS", async () => {
    const { upstream, proxy } = await bootFixture();
    const rule = proxy.injectHttpFailure({
      peer: "macos",
      method: "PUT",
      pathPattern: "/blobs/",
      status: 507,
      errorCode: "storage_quota_exceeded",
      remainingCount: 2,
    });

    // CORS preflight OPTIONS passes through without decrementing remainingCount
    const preflight = await fetch(`${proxy.macosServerUrl}/v1/vaults/v1/blobs/abc`, {
      method: "OPTIONS",
      headers: { origin: "app://obsidian.md" },
    });
    expect(preflight.status).toBe(204);
    expect(rule.getTriggeredCount()).toBe(0);

    // Linux peer is unaffected by macOS-scoped rule
    const linuxPut = await fetch(`${proxy.linuxLoopbackUrl}/v1/vaults/v1/blobs/abc`, {
      method: "PUT",
      body: new Uint8Array([1, 2, 3]),
    });
    expect(linuxPut.status).toBe(201);
    expect(upstream.blobHits).toBe(1);

    // First 2 macOS PUTs receive 507 + CORS header + errorCode in envelope
    for (let i = 0; i < 2; i += 1) {
      const faulted = await fetch(`${proxy.macosServerUrl}/v1/vaults/v1/blobs/abc`, {
        method: "PUT",
        headers: { origin: "app://obsidian.md" },
        body: new Uint8Array([4, 5, 6]),
      });
      expect(faulted.status).toBe(507);
      expect(faulted.headers.get("access-control-allow-origin")).toBe("app://obsidian.md");
      const json = (await faulted.json()) as { error: { message: string; retryable: boolean } };
      expect(json.error.message).toContain("storage_quota_exceeded");
      expect(json.error.retryable).toBe(true);
    }
    expect(rule.getTriggeredCount()).toBe(2);
    expect(upstream.blobHits).toBe(1);

    // 3rd macOS PUT succeeds cleanly against upstream
    const thirdPut = await fetch(`${proxy.macosServerUrl}/v1/vaults/v1/blobs/abc`, {
      method: "PUT",
      body: new Uint8Array([7, 8, 9]),
    });
    expect(thirdPut.status).toBe(201);
    expect(upstream.blobHits).toBe(2);
  });

  it("drops client socket after upstream commit and observes idempotent replay on retry", async () => {
    const { upstream, proxy } = await bootFixture();
    const dropRule = proxy.dropResponseAfterUpstreamCommit({
      peer: "linux-docker",
      pathPattern: "/revisions",
      remainingCount: 1,
    });

    // Non-commit conflict response (409 outcome=conflict) passes through and does NOT burn dropRule!
    const conflictRes = await fetch(`${proxy.linuxLoopbackUrl}/v1/vaults/v1/revisions`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "idem_conflict" },
      body: JSON.stringify({ forceConflict: true }),
    });
    expect(conflictRes.status).toBe(409);
    expect(dropRule.getTriggeredCount()).toBe(0);

    await expect(
      fetch(`${proxy.linuxLoopbackUrl}/v1/vaults/v1/revisions`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem_drop_1" },
        body: JSON.stringify({ op: "upsert" }),
      }),
    ).rejects.toThrow();

    // Upstream ALREADY committed seq=1 even though client socket was dropped!
    expect(dropRule.getTriggeredCount()).toBe(1);
    expect(upstream.committedKeys.get("idem_drop_1")).toBe(1);

    // Retry with same idempotency-key succeeds with replayed: true and zero duplicate seq!
    const retryRes = await fetch(`${proxy.linuxLoopbackUrl}/v1/vaults/v1/revisions`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "idem_drop_1" },
      body: JSON.stringify({ op: "upsert" }),
    });
    expect(retryRes.status).toBe(200);
    const body = (await retryRes.json()) as { vaultSeq: number; replayed: boolean };
    expect(body).toEqual({ outcome: "committed", vaultSeq: 1, replayed: true });
    expect(upstream.committedKeys.size).toBe(1);

    const records = proxy.getRecordedRequests();
    expect(records.map((r) => ({ action: r.action, replayed: r.upstreamReplayed }))).toEqual([
      { action: "forwarded", replayed: false },
      { action: "dropped_after_commit", replayed: false },
      { action: "forwarded", replayed: true },
    ]);
  });

  it("holds matching requests until release() and skips upstream forwarding if client aborts while held", async () => {
    const { upstream, proxy } = await bootFixture();

    // 1. Live hold + release -> forwards to upstream
    const gate1 = proxy.holdRequestsMatching({ peer: "macos", pathPattern: "/revisions" });
    let resolved1 = false;
    const inflight1 = fetch(`${proxy.macosServerUrl}/v1/vaults/v1/revisions`, {
      method: "POST",
      headers: { "idempotency-key": "idem_hold_live" },
      body: "{}",
    }).then((r) => {
      resolved1 = true;
      return r;
    });

    await gate1.waitUntilHeld();
    expect(gate1.getHeldCount()).toBe(1);
    expect(resolved1).toBe(false);
    expect(upstream.committedKeys.has("idem_hold_live")).toBe(false);

    gate1.release();
    const res1 = await inflight1;
    expect(res1.status).toBe(200);
    expect(upstream.committedKeys.get("idem_hold_live")).toBe(1);

    // 2. Client killed/aborted while held -> does NOT forward to upstream after release()!
    const gate2 = proxy.holdRequestsMatching({ peer: "linux-docker", pathPattern: "/revisions" });
    const ac = new AbortController();
    const inflight2 = fetch(`${proxy.linuxLoopbackUrl}/v1/vaults/v1/revisions`, {
      method: "POST",
      headers: { "idempotency-key": "idem_hold_killed" },
      body: "{}",
      signal: ac.signal,
    }).catch(() => null);

    await gate2.waitUntilHeld();
    ac.abort();
    await inflight2;
    await new Promise((r) => setTimeout(r, 25));

    gate2.release();
    await new Promise((r) => setTimeout(r, 25));
    expect(upstream.committedKeys.has("idem_hold_killed")).toBe(false);
  });
});
