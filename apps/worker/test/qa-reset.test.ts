import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CAPABILITIES,
  parseCreatePairingCodeResponse,
  parseErrorEnvelope,
  parseHandshakeResponse,
  parseIssueWsTicketResponse,
  parsePairDeviceResponse,
  parsePullChangesResponse,
  WS_CLOSE_DEVICE_REVOKED,
} from "@ocs/protocol";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildWorker } from "../scripts/build.mjs";
import type { QaVaultResetResponse } from "../src/index.js";

const WORKER_NAME = "obsidian-sync-worker";
const BOOTSTRAP_SECRET = "staging-qa-reset-bootstrap-secret";

async function sha256HexNode(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
  );
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function connectTestWebSocket(url: string): {
  readonly ws: WebSocket;
  readonly opened: Promise<void>;
  readonly firstMessage: Promise<string>;
  readonly closed: Promise<{ readonly code: number; readonly reason: string }>;
} {
  const ws = new WebSocket(url);
  let resolveFirstMsg: (msg: string) => void = () => undefined;
  const firstMessage = new Promise<string>((resolve) => {
    resolveFirstMsg = resolve;
  });
  ws.addEventListener("message", (ev) => {
    resolveFirstMsg(typeof ev.data === "string" ? ev.data : String(ev.data));
  });
  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WS failed to open")), { once: true });
  });
  const closed = new Promise<{ readonly code: number; readonly reason: string }>(
    (resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for WS close")), 2_000);
      ws.addEventListener(
        "close",
        (ev) => {
          clearTimeout(timer);
          resolve({ code: ev.code, reason: ev.reason });
        },
        { once: true },
      );
    },
  );
  return { ws, opened, firstMessage, closed };
}

async function enrollTestDevice(baseUrl: string, vaultId: string): Promise<string> {
  const codeRes = await fetch(`${baseUrl}/v1/vaults/${vaultId}/pairing-codes`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${BOOTSTRAP_SECRET}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ ttlSeconds: 300 }),
  });
  expect(codeRes.status).toBe(201);
  const { pairingCode } = parseCreatePairingCodeResponse(await codeRes.json());

  const pairRes = await fetch(`${baseUrl}/v1/vaults/${vaultId}/devices/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      pairingCode,
      deviceLabel: "QA Reset Test Device",
      platform: "macos",
    }),
  });
  expect(pairRes.status).toBe(201);
  return parsePairDeviceResponse(await pairRes.json()).deviceToken;
}

describe("DELETE /v1/vaults/:vaultId/qa-reset (production guard & staging teardown)", () => {
  let tempDir = "";
  let prodMf: Miniflare;
  let prodFalseMf: Miniflare;
  let stagingMf: Miniflare;
  let stagingBaseUrl = "";

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "ocs-worker-qa-reset-"));
    const { outfile } = await buildWorker({ distDir: tempDir });

    const createInstance = (bindings: Record<string, string>, listenPort = false) =>
      new Miniflare({
        ...convertV4MiniflareOptions({
          name: WORKER_NAME,
          modules: true,
          modulesRoot: tempDir,
          scriptPath: outfile,
          compatibilityDate: "2025-04-01",
          ...(listenPort ? { host: "127.0.0.1", port: 0 } : {}),
          bindings,
          durableObjects: {
            VAULT_COORDINATOR: { className: "VaultCoordinator", useSQLite: true },
          },
          r2Buckets: ["BLOBS"],
        }),
      });

    prodMf = createInstance({ BOOTSTRAP_ENROLLMENT_SECRET: BOOTSTRAP_SECRET });
    prodFalseMf = createInstance({
      BOOTSTRAP_ENROLLMENT_SECRET: BOOTSTRAP_SECRET,
      ALLOW_QA_VAULT_RESET: "false",
    });
    stagingMf = createInstance(
      {
        BOOTSTRAP_ENROLLMENT_SECRET: BOOTSTRAP_SECRET,
        ALLOW_QA_VAULT_RESET: "true",
      },
      true,
    );

    const [, , stagingUrl] = await Promise.all([prodMf.ready, prodFalseMf.ready, stagingMf.ready]);
    stagingBaseUrl = `http://127.0.0.1:${stagingUrl.port}`;
  });

  afterAll(async () => {
    await Promise.allSettled([prodMf?.dispose(), prodFalseMf?.dispose(), stagingMf?.dispose()]);
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("structurally rejects qa-reset with 404 not_found when ALLOW_QA_VAULT_RESET is unset or false", async () => {
    const prodBucket = await prodMf.getR2Bucket("BLOBS");
    await prodBucket.put("vaults/vault-prod/blobs/keep-me", new Uint8Array([1, 2, 3]));

    for (const mf of [prodMf, prodFalseMf]) {
      const res = await mf.dispatchFetch("http://localhost/v1/vaults/vault-prod/qa-reset", {
        method: "DELETE",
        headers: {
          Origin: "app://obsidian.md",
          authorization: `Bearer ${BOOTSTRAP_SECRET}`,
        },
      });
      expect(res.status).toBe(404);
      expect(res.headers.get("access-control-allow-origin")).toBe("app://obsidian.md");
      expect(parseErrorEnvelope(await res.json()).error.code).toBe("not_found");
    }

    const preserved = await prodBucket.head("vaults/vault-prod/blobs/keep-me");
    expect(preserved?.size).toBe(3);
  });

  it("enforces DELETE method and BOOTSTRAP_ENROLLMENT_SECRET authorization in staging mode", async () => {
    const vaultId = "vault-staging-auth-check";
    const deviceToken = await enrollTestDevice(stagingBaseUrl, vaultId);

    const postRes = await fetch(`${stagingBaseUrl}/v1/vaults/${vaultId}/qa-reset`, {
      method: "POST",
      headers: { authorization: `Bearer ${BOOTSTRAP_SECRET}` },
    });
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get("allow")).toContain("DELETE");

    const missingAuth = await fetch(`${stagingBaseUrl}/v1/vaults/${vaultId}/qa-reset`, {
      method: "DELETE",
    });
    expect(missingAuth.status).toBe(401);

    const wrongSecret = await fetch(`${stagingBaseUrl}/v1/vaults/${vaultId}/qa-reset`, {
      method: "DELETE",
      headers: { authorization: "Bearer wrong-bootstrap-secret" },
    });
    expect(wrongSecret.status).toBe(401);

    const deviceForbidden = await fetch(`${stagingBaseUrl}/v1/vaults/${vaultId}/qa-reset`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    expect(deviceForbidden.status).toBe(403);
    expect(parseErrorEnvelope(await deviceForbidden.json()).error.code).toBe("unauthorized");

    // Clean up auth-check vault
    const cleanRes = await fetch(`${stagingBaseUrl}/v1/vaults/${vaultId}/qa-reset`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${BOOTSTRAP_SECRET}` },
    });
    expect(cleanRes.status).toBe(200);
  });

  it("deletes all R2 vault blobs, closes hibernated WebSockets, wipes DO SQLite, and allows clean vault re-initialization", async () => {
    const vaultId = "vault-staging-wipe-target";
    const siblingVaultId = "vault-staging-sibling-untouched";
    const deviceToken = await enrollTestDevice(stagingBaseUrl, vaultId);

    // Upload encrypted blob + commit revision + raise minClientFormatVersion to 2
    const cipherBytes = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2]);
    const cipherSha = await sha256HexNode(cipherBytes);
    const putBlobRes = await fetch(`${stagingBaseUrl}/v1/vaults/${vaultId}/blobs/${cipherSha}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${deviceToken}`,
        "content-type": "application/octet-stream",
        "x-cipher-sha256": cipherSha,
      },
      body: cipherBytes,
    });
    expect(putBlobRes.status).toBe(201);

    // Seed extra R2 objects under the target vault prefix AND under a sibling vault prefix
    const bucket = await stagingMf.getR2Bucket("BLOBS");
    await bucket.put(`vaults/${vaultId}/blobs/${"b".repeat(64)}`, new Uint8Array([10, 20]));
    await bucket.put(`vaults/${vaultId}/blobs/${"c".repeat(64)}`, new Uint8Array([30, 40]));
    await bucket.put(`vaults/${siblingVaultId}/blobs/${"f".repeat(64)}`, new Uint8Array([99]));

    const commitRes = await fetch(`${stagingBaseUrl}/v1/vaults/${vaultId}/revisions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${deviceToken}`,
        "content-type": "application/json",
        "idempotency-key": "idem-qa-reset-1",
      },
      body: JSON.stringify({
        idempotencyKey: "idem-qa-reset-1",
        fileId: "file_reset_1",
        expectedBaseRev: 0,
        op: "upsert",
        metaCiphertext: "dGVzdC1tZXRhLWNpcGhlcnRleHQ",
        blobId: cipherSha,
        cipherSha256: cipherSha,
        cipherSize: cipherBytes.byteLength,
      }),
    });
    expect(commitRes.status).toBe(200);

    const fmtRes = await fetch(`${stagingBaseUrl}/v1/vaults/${vaultId}/format-requirement`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${BOOTSTRAP_SECRET}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ minClientFormatVersion: 2 }),
    });
    expect(fmtRes.status).toBe(200);

    // Open an active hibernated WebSocket on the vault
    const ticketRes = await fetch(`${stagingBaseUrl}/v1/vaults/${vaultId}/ws-ticket`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${deviceToken}`,
        "x-ocs-client-format-version": "2",
      },
    });
    expect(ticketRes.status).toBe(200);
    const { ticket } = parseIssueWsTicketResponse(await ticketRes.json());

    const wsUrl = `${stagingBaseUrl.replace("http://", "ws://")}/v1/vaults/${vaultId}/ws?ticket=${encodeURIComponent(ticket)}&cfv=2`;
    const testWs = connectTestWebSocket(wsUrl);
    await testWs.opened;
    testWs.ws.send(JSON.stringify({ type: "ping" }));
    await testWs.firstMessage;

    // Execute DELETE /v1/vaults/:vaultId/qa-reset
    const resetRes = await fetch(`${stagingBaseUrl}/v1/vaults/${vaultId}/qa-reset`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${BOOTSTRAP_SECRET}` },
    });
    expect(resetRes.status).toBe(200);
    const resetPayload = (await resetRes.json()) as QaVaultResetResponse;
    expect(resetPayload).toEqual({
      reset: true,
      vaultId,
      deletedBlobs: 3,
    });

    // 1. Active WebSocket was immediately closed with 4403
    const closeInfo = await testWs.closed;
    expect(closeInfo.code).toBe(WS_CLOSE_DEVICE_REVOKED);

    // 2. Target vault R2 prefix is 100% empty while sibling vault blob is untouched
    const targetListed = await bucket.list({ prefix: `vaults/${vaultId}/blobs/` });
    expect(targetListed.objects).toHaveLength(0);
    const siblingListed = await bucket.list({ prefix: `vaults/${siblingVaultId}/blobs/` });
    expect(siblingListed.objects).toHaveLength(1);

    // 3. Prior device token is completely wiped from DO SQLite (401)
    const oldTokenRes = await fetch(`${stagingBaseUrl}/v1/vaults/${vaultId}/changes?since=0`, {
      headers: {
        authorization: `Bearer ${deviceToken}`,
        "x-ocs-client-format-version": "2",
      },
    });
    expect(oldTokenRes.status).toBe(401);

    // 4. Re-using the exact same vaultId without DO eviction works cleanly from fresh state (minClientFormatVersion = 1, seq = 0)
    const hsRes = await fetch(`${stagingBaseUrl}/v1/handshake`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientPluginVersion: "0.1.0",
        supportedProtocolRange: { min: 1, max: 1 },
        clientFormatVersion: 1,
        capabilities: CAPABILITIES,
        vaultId,
      }),
    });
    expect(hsRes.status).toBe(200);
    expect(parseHandshakeResponse(await hsRes.json())).toMatchObject({
      compatible: true,
      minClientFormatVersion: 1,
      vaultReady: true,
    });

    const freshToken = await enrollTestDevice(stagingBaseUrl, vaultId);
    const freshChangesRes = await fetch(`${stagingBaseUrl}/v1/vaults/${vaultId}/changes?since=0`, {
      headers: { authorization: `Bearer ${freshToken}` },
    });
    expect(freshChangesRes.status).toBe(200);
    expect(parsePullChangesResponse(await freshChangesRes.json())).toMatchObject({
      changes: [],
      vaultSeq: 0,
    });

    // 5. Regression: external ?phase=close-ws query parameter cannot bypass DO SQLite wipe
    const phaseQueryResetRes = await fetch(
      `${stagingBaseUrl}/v1/vaults/${vaultId}/qa-reset?phase=close-ws`,
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${BOOTSTRAP_SECRET}` },
      },
    );
    expect(phaseQueryResetRes.status).toBe(200);
    const afterPhaseQueryRes = await fetch(
      `${stagingBaseUrl}/v1/vaults/${vaultId}/changes?since=0`,
      {
        headers: { authorization: `Bearer ${freshToken}` },
      },
    );
    expect(afterPhaseQueryRes.status).toBe(401);
  });
});
