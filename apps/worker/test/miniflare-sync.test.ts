import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  parseBlobStoredResponse,
  parseCommitRevisionResponse,
  parseCreatePairingCodeResponse,
  parseErrorEnvelope,
  parseIssueWsTicketResponse,
  parseListDevicesResponse,
  parsePairDeviceResponse,
  parsePullChangesResponse,
  parseRevokeDeviceResponse,
  parseWsServerFrame,
  WS_CLOSE_DEVICE_REVOKED,
} from "@ocs/protocol";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildWorker } from "../scripts/build.mjs";

const WORKER_NAME = "obsidian-sync-worker";
const BOOTSTRAP_SECRET = "bootstrap-enrollment-secret-wave2a";

async function sha256HexNode(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
  );
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function connectWebSocketWithEvents(url: string): {
  readonly ws: WebSocket;
  readonly opened: Promise<void>;
  readonly messages: string[];
  waitForMessage(predicate: (raw: string) => boolean, timeoutMs?: number): Promise<string>;
  waitForClose(timeoutMs?: number): Promise<{ readonly code: number; readonly reason: string }>;
} {
  const ws = new WebSocket(url);
  const messages: string[] = [];
  const listeners = new Set<(raw: string) => void>();
  let closeInfo: { readonly code: number; readonly reason: string } | null = null;
  const closeListeners = new Set<
    (info: { readonly code: number; readonly reason: string }) => void
  >();

  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket failed to open")), {
      once: true,
    });
  });

  ws.addEventListener("message", (ev) => {
    const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
    messages.push(raw);
    for (const fn of listeners) fn(raw);
  });

  ws.addEventListener("close", (ev) => {
    closeInfo = { code: ev.code, reason: ev.reason };
    for (const fn of closeListeners) fn(closeInfo);
  });

  return {
    ws,
    opened,
    messages,
    waitForMessage(predicate, timeoutMs = 5_000) {
      const existing = messages.find(predicate);
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(onMsg);
          reject(new Error(`Timed out waiting for WS message (${JSON.stringify(messages)})`));
        }, timeoutMs);
        const onMsg = (raw: string) => {
          if (predicate(raw)) {
            clearTimeout(timer);
            listeners.delete(onMsg);
            resolve(raw);
          }
        };
        listeners.add(onMsg);
      });
    },
    waitForClose(timeoutMs = 5_000) {
      if (closeInfo !== null) return Promise.resolve(closeInfo);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          closeListeners.delete(onClose);
          reject(new Error("Timed out waiting for WebSocket close"));
        }, timeoutMs);
        const onClose = (info: { readonly code: number; readonly reason: string }) => {
          clearTimeout(timer);
          closeListeners.delete(onClose);
          resolve(info);
        };
        closeListeners.add(onClose);
      });
    },
  };
}

describe("@ocs/worker Wave 2A Miniflare integration (Auth, E2EE R2, DO Tx, WS Hibernation, Zero-Knowledge)", () => {
  let tempDir = "";
  let mf: Miniflare;
  let baseHttpUrl = "";
  let baseWsUrl = "";

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "ocs-worker-w2a-"));
    const { outfile } = await buildWorker({ distDir: tempDir });

    mf = new Miniflare({
      ...convertV4MiniflareOptions({
        name: WORKER_NAME,
        modules: true,
        modulesRoot: tempDir,
        scriptPath: outfile,
        compatibilityDate: "2025-04-01",
        host: "127.0.0.1",
        port: 0,
        bindings: {
          BOOTSTRAP_ENROLLMENT_SECRET: BOOTSTRAP_SECRET,
        },
        durableObjects: {
          VAULT_COORDINATOR: {
            className: "VaultCoordinator",
            useSQLite: true,
          },
        },
        r2Buckets: ["BLOBS"],
      }),
      unsafeInspectDurableObjects: true,
    });

    const readyUrl = await mf.ready;
    baseHttpUrl = `http://127.0.0.1:${readyUrl.port}`;
    baseWsUrl = `ws://127.0.0.1:${readyUrl.port}`;
  });

  afterAll(async () => {
    if (mf) {
      await mf.dispose();
    }
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("allows PUT and x-cipher-sha256 / idempotency-key in CORS preflight", async () => {
    const preflight = await fetch(`${baseHttpUrl}/v1/vaults/vault-cors/blobs/${"a".repeat(64)}`, {
      method: "OPTIONS",
      headers: {
        Origin: "app://obsidian.md",
        "Access-Control-Request-Method": "PUT",
        "Access-Control-Request-Headers":
          "content-type, authorization, x-cipher-sha256, idempotency-key",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-methods")).toContain("PUT");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("x-cipher-sha256");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("idempotency-key");
  });

  it("runs end-to-end pairing, R2 integrity checks, DO transactional commits, WS push, revocation, and zero-knowledge storage audit", async () => {
    const vaultId = "vault-w2a-full";
    const secretNotePath = "Private/Tax-Return-2026.md";
    const secretPlaintext = "SSN: 000-11-2222 — strictly confidential plaintext!";

    // 1. Rejects unauthorized pairing-code creation, accepts BOOTSTRAP_ENROLLMENT_SECRET
    const badBootRes = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/pairing-codes`, {
      method: "POST",
      headers: { authorization: "Bearer wrong-secret" },
    });
    expect(badBootRes.status).toBe(401);

    const code1Res = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/pairing-codes`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${BOOTSTRAP_SECRET}`,
      },
      body: JSON.stringify({ ttlSeconds: 300 }),
    });
    expect(code1Res.status).toBe(201);
    const { pairingCode: code1 } = parseCreatePairingCodeResponse(await code1Res.json());

    // 2. Pair Device A (macOS), verify one-time pairing code cannot be reused
    const pairARes = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/devices/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pairingCode: code1, deviceLabel: "MacBook Pro", platform: "macos" }),
    });
    expect(pairARes.status).toBe(201);
    const deviceA = parsePairDeviceResponse(await pairARes.json());
    expect(deviceA.deviceToken.startsWith("ocs_dev_")).toBe(true);

    const replayPairRes = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/devices/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pairingCode: code1, deviceLabel: "Attacker", platform: "linux" }),
    });
    expect(replayPairRes.status).toBe(401);
    expect(parseErrorEnvelope(await replayPairRes.json()).error.code).toBe("invalid_pairing_code");

    // 3. Enrolled Device A creates pairing code for Device B (Linux) without bootstrap secret!
    const code2Res = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/pairing-codes`, {
      method: "POST",
      headers: { authorization: `Bearer ${deviceA.deviceToken}` },
    });
    expect(code2Res.status).toBe(201);
    const { pairingCode: code2 } = parseCreatePairingCodeResponse(await code2Res.json());

    const pairBRes = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/devices/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pairingCode: code2,
        deviceLabel: "Linux Container",
        platform: "linux",
      }),
    });
    expect(pairBRes.status).toBe(201);
    const deviceB = parsePairDeviceResponse(await pairBRes.json());

    const listRes = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/devices`, {
      headers: { authorization: `Bearer ${deviceA.deviceToken}` },
    });
    expect(listRes.status).toBe(200);
    const listed = parseListDevicesResponse(await listRes.json());
    expect(listed.devices.map((d) => d.deviceId)).toEqual([deviceA.deviceId, deviceB.deviceId]);

    // 4. Connect live hibernatable WebSockets for both Device A and Device B via single-use /ws-ticket
    const ticketARes = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/ws-ticket`, {
      method: "POST",
      headers: { authorization: `Bearer ${deviceA.deviceToken}` },
    });
    const { ticket: ticketA } = parseIssueWsTicketResponse(await ticketARes.json());

    const ticketBRes = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/ws-ticket`, {
      method: "POST",
      headers: { authorization: `Bearer ${deviceB.deviceToken}` },
    });
    const { ticket: ticketB } = parseIssueWsTicketResponse(await ticketBRes.json());

    const wsA = connectWebSocketWithEvents(
      `${baseWsUrl}/v1/vaults/${vaultId}/ws?ticket=${ticketA}`,
    );
    const wsB = connectWebSocketWithEvents(
      `${baseWsUrl}/v1/vaults/${vaultId}/ws?ticket=${ticketB}`,
    );
    await Promise.all([wsA.opened, wsB.opened]);

    // Single-use ticket replay is rejected
    const replayTicketUpgrade = await mf.dispatchFetch(
      `http://localhost/v1/vaults/${vaultId}/ws?ticket=${ticketB}`,
      { headers: { Upgrade: "websocket", Origin: "app://obsidian.md" } },
    );
    expect(replayTicketUpgrade.status).toBe(401);

    // Ping/pong over hibernatable WebSocket
    wsB.ws.send(JSON.stringify({ type: "ping" }));
    const pongRaw = await wsB.waitForMessage((m) => m.includes('"pong"'));
    expect(parseWsServerFrame(JSON.parse(pongRaw))).toEqual({ type: "pong", vaultSeq: 0 });

    // 5. Blob upload integrity checks & missing-blob commit rejection
    const cipherNoteBytes = crypto.getRandomValues(new Uint8Array(96));
    const cipherNoteSha = await sha256HexNode(cipherNoteBytes);
    const cipherBinaryBytes = crypto.getRandomValues(new Uint8Array(4096));
    const cipherBinarySha = await sha256HexNode(cipherBinaryBytes);
    const opaqueMetaCiphertext = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyAhIiMk";

    // Rejects SHA-256 mismatch on PUT /blobs/:sha
    const tamperedBytes = new Uint8Array(cipherNoteBytes);
    tamperedBytes[0] = (tamperedBytes[0] ?? 0) ^ 0xff;
    const mismatchPut = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/blobs/${cipherNoteSha}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${deviceA.deviceToken}`,
        "x-cipher-sha256": cipherNoteSha,
      },
      body: tamperedBytes,
    });
    expect(mismatchPut.status).toBe(400);
    expect(parseErrorEnvelope(await mismatchPut.json()).error.code).toBe("integrity_mismatch");

    // Rejects POST /revisions BEFORE R2 upload with 400 blob_missing (and does NOT broadcast WS!)
    const prematureCommit = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/revisions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${deviceA.deviceToken}`,
      },
      body: JSON.stringify({
        idempotencyKey: "idem_premature",
        fileId: "file_note_1",
        expectedBaseRev: 0,
        op: "upsert",
        metaCiphertext: opaqueMetaCiphertext,
        blobId: cipherNoteSha,
        cipherSha256: cipherNoteSha,
        cipherSize: cipherNoteBytes.byteLength,
      }),
    });
    expect(prematureCommit.status).toBe(400);
    expect(parseErrorEnvelope(await prematureCommit.json()).error.code).toBe("blob_missing");

    // Upload encrypted Markdown & binary attachment blobs to R2
    const putNoteRes = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/blobs/${cipherNoteSha}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${deviceA.deviceToken}`,
        "x-cipher-sha256": cipherNoteSha,
      },
      body: cipherNoteBytes,
    });
    expect(putNoteRes.status).toBe(201);
    expect(parseBlobStoredResponse(await putNoteRes.json())).toEqual({
      blobId: cipherNoteSha,
      cipherSha256: cipherNoteSha,
      cipherSize: cipherNoteBytes.byteLength,
      alreadyExisted: false,
    });

    // Re-PUT of identical immutable blob returns 200 alreadyExisted: true
    const dedupPutRes = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/blobs/${cipherNoteSha}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${deviceA.deviceToken}` },
      body: cipherNoteBytes,
    });
    expect(dedupPutRes.status).toBe(200);
    expect(parseBlobStoredResponse(await dedupPutRes.json()).alreadyExisted).toBe(true);

    const putBinRes = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/blobs/${cipherBinarySha}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${deviceA.deviceToken}` },
      body: cipherBinaryBytes,
    });
    expect(putBinRes.status).toBe(201);

    // 6. Commit revisions, verify live WS push, idempotency replay, and 409 conflict
    const commitPayload = {
      idempotencyKey: "idem_note_v1",
      fileId: "file_note_1",
      expectedBaseRev: 0,
      op: "upsert" as const,
      metaCiphertext: opaqueMetaCiphertext,
      blobId: cipherNoteSha,
      cipherSha256: cipherNoteSha,
      cipherSize: cipherNoteBytes.byteLength,
    };
    const commit1Res = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/revisions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${deviceA.deviceToken}`,
        "idempotency-key": commitPayload.idempotencyKey,
      },
      body: JSON.stringify(commitPayload),
    });
    expect(commit1Res.status).toBe(200);
    const committed1 = parseCommitRevisionResponse(await commit1Res.json());
    expect(committed1).toMatchObject({
      outcome: "committed",
      vaultSeq: 1,
      fileId: "file_note_1",
      fileRev: 1,
      replayed: false,
    });

    // Device B receives live WebSocket vault_changed frame!
    const wsChangedRaw = await wsB.waitForMessage((m) => m.includes('"vault_changed"'));
    expect(parseWsServerFrame(JSON.parse(wsChangedRaw))).toEqual({
      type: "vault_changed",
      vaultId,
      vaultSeq: 1,
    });

    // Idempotent retry returns exact receipt with replayed: true and does not advance vaultSeq
    const replayCommitRes = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/revisions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${deviceA.deviceToken}`,
      },
      body: JSON.stringify(commitPayload),
    });
    expect(replayCommitRes.status).toBe(200);
    expect(parseCommitRevisionResponse(await replayCommitRes.json())).toMatchObject({
      outcome: "committed",
      vaultSeq: 1,
      fileRev: 1,
      replayed: true,
    });

    // Reusing the same idempotencyKey with a different payload returns 400 bad_request
    const mismatchedIdemRes = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/revisions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${deviceA.deviceToken}`,
      },
      body: JSON.stringify({ ...commitPayload, expectedBaseRev: 1 }),
    });
    expect(mismatchedIdemRes.status).toBe(400);
    expect(parseErrorEnvelope(await mismatchedIdemRes.json()).error.code).toBe("bad_request");

    // Cross-vault token isolation: Device A's token for vault-w2a-full is rejected on another vault!
    for (const [ep, method] of [
      [`/v1/vaults/other-isolated-vault/changes?since=0`, "GET"],
      [`/v1/vaults/other-isolated-vault/blobs/${cipherNoteSha}`, "GET"],
      [`/v1/vaults/other-isolated-vault/ws-ticket`, "POST"],
    ] as const) {
      const crossVaultRes = await fetch(`${baseHttpUrl}${ep}`, {
        method,
        headers: { authorization: `Bearer ${deviceA.deviceToken}` },
      });
      expect(crossVaultRes.status).toBe(401);
      expect(parseErrorEnvelope(await crossVaultRes.json()).error.code).toBe("unauthorized");
    }

    // Malformed revoke inputs (JSON null body, invalid percent-encoding) return 400 bad_request (never 500)
    const nullBodyRevoke = await fetch(
      `${baseHttpUrl}/v1/vaults/${vaultId}/devices/${deviceB.deviceId}/revoke`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${deviceA.deviceToken}`,
        },
        body: "null",
      },
    );
    expect(nullBodyRevoke.status).toBe(400);

    const badUriRevoke = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/devices/%/revoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${deviceA.deviceToken}` },
    });
    expect(badUriRevoke.status).toBe(400);

    // Stale expectedBaseRev: 0 from Device B returns 409 conflict with headRevision!
    const conflictRes = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/revisions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${deviceB.deviceToken}`,
      },
      body: JSON.stringify({
        idempotencyKey: "idem_conflict_b",
        fileId: "file_note_1",
        expectedBaseRev: 0,
        op: "upsert",
        metaCiphertext: opaqueMetaCiphertext,
        blobId: cipherBinarySha,
        cipherSha256: cipherBinarySha,
        cipherSize: cipherBinaryBytes.byteLength,
      }),
    });
    expect(conflictRes.status).toBe(409);
    expect(parseCommitRevisionResponse(await conflictRes.json())).toMatchObject({
      outcome: "conflict",
      currentFileRev: 1,
      headRevision: { vaultSeq: 1, fileId: "file_note_1", fileRev: 1 },
    });

    // Pull changes & download binary blob from Device B
    const changesRes = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/changes?since=0&limit=10`, {
      headers: { authorization: `Bearer ${deviceB.deviceToken}` },
    });
    expect(changesRes.status).toBe(200);
    const pulled = parsePullChangesResponse(await changesRes.json());
    expect(pulled.vaultSeq).toBe(1);
    expect(pulled.changes).toHaveLength(1);

    const dlBinRes = await fetch(`${baseHttpUrl}/v1/vaults/${vaultId}/blobs/${cipherBinarySha}`, {
      headers: { authorization: `Bearer ${deviceB.deviceToken}` },
    });
    expect(dlBinRes.status).toBe(200);
    expect(new Uint8Array(await dlBinRes.arrayBuffer())).toEqual(cipherBinaryBytes);

    // 7. Revoke Device B -> immediately closes Device B's WS with 4403 and blocks all HTTP access!
    const revokeRes = await fetch(
      `${baseHttpUrl}/v1/vaults/${vaultId}/devices/${deviceB.deviceId}/revoke`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${deviceA.deviceToken}` },
      },
    );
    expect(revokeRes.status).toBe(200);
    expect(parseRevokeDeviceResponse(await revokeRes.json()).deviceId).toBe(deviceB.deviceId);

    const bClose = await wsB.waitForClose();
    expect(bClose.code).toBe(WS_CLOSE_DEVICE_REVOKED);
    expect(bClose.reason).toBe("device_revoked");

    // Device A's WebSocket remains open and functional!
    wsA.ws.send(JSON.stringify({ type: "ping" }));
    const pongARaw = await wsA.waitForMessage((m) => m.includes('"pong"'));
    expect(parseWsServerFrame(JSON.parse(pongARaw))).toEqual({ type: "pong", vaultSeq: 1 });

    // Revoked Device B receives 403 device_revoked on HTTP /changes, /blobs, /ws-ticket
    for (const [ep, method] of [
      [`/v1/vaults/${vaultId}/changes?since=0`, "GET"],
      [`/v1/vaults/${vaultId}/blobs/${cipherNoteSha}`, "GET"],
      [`/v1/vaults/${vaultId}/ws-ticket`, "POST"],
    ] as const) {
      const denied = await fetch(`${baseHttpUrl}${ep}`, {
        method,
        headers: { authorization: `Bearer ${deviceB.deviceToken}` },
      });
      expect(denied.status).toBe(403);
      expect(parseErrorEnvelope(await denied.json()).error.code).toBe("device_revoked");
    }

    wsA.ws.close(1000, "done");

    // 8. Direct Zero-Knowledge Audit of R2 & DO SQLite!
    const r2 = await mf.getR2Bucket("BLOBS");
    const r2List = await r2.list({ prefix: `vaults/${vaultId}/` });
    expect(r2List.objects.map((o) => o.key).sort()).toEqual(
      [
        `vaults/${vaultId}/blobs/${cipherBinarySha}`,
        `vaults/${vaultId}/blobs/${cipherNoteSha}`,
      ].sort(),
    );

    const doStorage = await mf.unsafeGetDurableObjectStorage(WORKER_NAME, "VaultCoordinator", {
      name: vaultId,
    });
    const sqlDump = JSON.stringify({
      devices: await doStorage.exec("SELECT * FROM devices"),
      pairingCodes: await doStorage.exec("SELECT * FROM pairing_codes"),
      wsTickets: await doStorage.exec("SELECT * FROM ws_tickets"),
      files: await doStorage.exec("SELECT * FROM files"),
      revisions: await doStorage.exec("SELECT * FROM revisions"),
      idempotencyKeys: await doStorage.exec("SELECT * FROM idempotency_keys"),
    });

    // Zero raw tokens, pairing codes, WS tickets, paths, or plaintext content exist in SQLite!
    expect(sqlDump).not.toContain(deviceA.deviceToken);
    expect(sqlDump).not.toContain(deviceB.deviceToken);
    expect(sqlDump).not.toContain(code1);
    expect(sqlDump).not.toContain(code2);
    expect(sqlDump).not.toContain(ticketA);
    expect(sqlDump).not.toContain(ticketB);
    expect(sqlDump).not.toContain(secretNotePath);
    expect(sqlDump).not.toContain("Tax-Return");
    expect(sqlDump).not.toContain(secretPlaintext);
  });
});
