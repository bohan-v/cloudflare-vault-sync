import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CLIENT_FORMAT_VERSION_HEADER,
  parseClientUpgradeRequiredEnvelope,
  parseCommitRevisionResponse,
  parseCreatePairingCodeResponse,
  parseErrorEnvelope,
  parseIssueWsTicketResponse,
  parsePairDeviceResponse,
  parsePullChangesResponse,
  parseRunRetentionGcResponse,
  parseUpdateFormatRequirementResponse,
  WS_CLOSE_UPGRADE_REQUIRED,
} from "@ocs/protocol";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildWorker } from "../scripts/build.mjs";
import { VAULT_SCHEMA_VERSION } from "../src/vault-schema.js";

const WORKER_NAME = "obsidian-sync-worker";
const BOOTSTRAP_SECRET = "wave4a-miniflare-bootstrap-secret";
const SAMPLE_META = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA";

function sha256HexNode(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function enrollDevice(serverUrl: string, vaultId: string, label: string) {
  const codeRes = await fetch(`${serverUrl}/v1/vaults/${vaultId}/pairing-codes`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${BOOTSTRAP_SECRET}`,
    },
    body: JSON.stringify({ ttlSeconds: 300 }),
  });
  const { pairingCode } = parseCreatePairingCodeResponse(await codeRes.json());
  const pairRes = await fetch(`${serverUrl}/v1/vaults/${vaultId}/devices/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pairingCode, deviceLabel: label, platform: "macos" }),
  });
  return parsePairDeviceResponse(await pairRes.json());
}

async function uploadAndCommit(params: {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly fileId: string;
  readonly expectedBaseRev: number;
  readonly idempotencyKey: string;
  readonly bytes: Uint8Array;
  readonly clientFormatVersion?: number;
}) {
  const sha = sha256HexNode(params.bytes);
  const fmtHeader =
    params.clientFormatVersion !== undefined
      ? { [CLIENT_FORMAT_VERSION_HEADER]: String(params.clientFormatVersion) }
      : {};
  const putRes = await fetch(`${params.serverUrl}/v1/vaults/${params.vaultId}/blobs/${sha}`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${params.deviceToken}`,
      "x-cipher-sha256": sha,
      ...fmtHeader,
    },
    body: params.bytes,
  });
  expect([200, 201]).toContain(putRes.status);

  const commitRes = await fetch(`${params.serverUrl}/v1/vaults/${params.vaultId}/revisions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${params.deviceToken}`,
      ...fmtHeader,
    },
    body: JSON.stringify({
      idempotencyKey: params.idempotencyKey,
      fileId: params.fileId,
      expectedBaseRev: params.expectedBaseRev,
      op: "upsert",
      metaCiphertext: SAMPLE_META,
      blobId: sha,
      cipherSha256: sha,
      cipherSize: params.bytes.byteLength,
    }),
  });
  expect(commitRes.status).toBe(200);
  const committed = parseCommitRevisionResponse(await commitRes.json());
  if (committed.outcome !== "committed") throw new Error("Expected committed outcome");
  return { blobId: sha, vaultSeq: committed.vaultSeq, fileRev: committed.fileRev };
}

describe("@ocs/worker Wave 4A Miniflare integration (Multi-vault isolation, DO v1->v2 migrations, Compaction & Format 426)", () => {
  let tempDir = "";
  let mf: Miniflare;
  let serverUrl = "";

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "ocs-worker-w4a-"));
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
        bindings: { BOOTSTRAP_ENROLLMENT_SECRET: BOOTSTRAP_SECRET },
        durableObjects: {
          VAULT_COORDINATOR: { className: "VaultCoordinator", useSQLite: true },
        },
        r2Buckets: ["BLOBS"],
      }),
      unsafeInspectDurableObjects: true,
    });
    const mfUrl = await mf.ready;
    serverUrl = `http://127.0.0.1:${mfUrl.port}`;
  });

  afterAll(async () => {
    if (mf) await mf.dispose();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  it("enforces strict cross-vault token, WS-ticket, and R2 prefix isolation across VaultCoordinator DOs", async () => {
    const devA = await enrollDevice(serverUrl, "vault-iso-a", "Mac A");
    const devB = await enrollDevice(serverUrl, "vault-iso-b", "Mac B");

    const bytesA = crypto.getRandomValues(new Uint8Array(64));
    const upA = await uploadAndCommit({
      serverUrl,
      vaultId: "vault-iso-a",
      deviceToken: devA.deviceToken,
      fileId: "file_iso_1",
      expectedBaseRev: 0,
      idempotencyKey: "idem_iso_a1",
      bytes: bytesA,
    });

    // 1. Cross-vault deviceToken rejected on /changes, /blobs, /ws-ticket
    const crossChanges = await fetch(`${serverUrl}/v1/vaults/vault-iso-b/changes?since=0`, {
      headers: { authorization: `Bearer ${devA.deviceToken}` },
    });
    expect(crossChanges.status).toBe(401);

    const crossBlobGet = await fetch(`${serverUrl}/v1/vaults/vault-iso-b/blobs/${upA.blobId}`, {
      headers: { authorization: `Bearer ${devA.deviceToken}` },
    });
    expect(crossBlobGet.status).toBe(401);

    // 2. Even with valid vault-iso-b token, vault-iso-a's R2 blob is isolated under vaults/vault-iso-a/blobs/*
    const crossVaultBlobRead = await fetch(
      `${serverUrl}/v1/vaults/vault-iso-b/blobs/${upA.blobId}`,
      { headers: { authorization: `Bearer ${devB.deviceToken}` } },
    );
    expect(crossVaultBlobRead.status).toBe(404);

    const crossVaultCommit = await fetch(`${serverUrl}/v1/vaults/vault-iso-b/revisions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${devB.deviceToken}`,
      },
      body: JSON.stringify({
        idempotencyKey: "idem_cross_blob",
        fileId: "file_steal",
        expectedBaseRev: 0,
        op: "upsert",
        metaCiphertext: SAMPLE_META,
        blobId: upA.blobId,
        cipherSha256: upA.blobId,
        cipherSize: bytesA.byteLength,
      }),
    });
    expect(crossVaultCommit.status).toBe(400);
    expect(parseErrorEnvelope(await crossVaultCommit.json()).error.code).toBe("blob_missing");

    // 3. Cross-vault WS ticket minted for vault-iso-a is rejected by vault-iso-b
    const ticketRes = await fetch(`${serverUrl}/v1/vaults/vault-iso-a/ws-ticket`, {
      method: "POST",
      headers: { authorization: `Bearer ${devA.deviceToken}` },
    });
    const { ticket } = parseIssueWsTicketResponse(await ticketRes.json());
    const crossWsRes = await mf.dispatchFetch(
      `http://localhost/v1/vaults/vault-iso-b/ws?ticket=${encodeURIComponent(ticket)}`,
      { headers: { Upgrade: "websocket" } },
    );
    expect(crossWsRes.status).toBe(401);

    // 4. Dot-segment vaultIds rejected on both /v1/handshake and /v1/vaults/:id/*
    const dotVaultRes = await mf.dispatchFetch("http://localhost/v1/handshake", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientPluginVersion: "0.1.0",
        supportedProtocolRange: { min: 1, max: 1 },
        clientFormatVersion: 1,
        capabilities: [],
        vaultId: "..",
      }),
    });
    expect(dotVaultRes.status).toBe(400);
  });

  it("upgrades populated v1 VaultCoordinator SQLite tables non-destructively to v2 and resumes cleanly after interruption", async () => {
    const vaultId = "vault-legacy-v1-upgrade";
    const storageBefore = await mf.unsafeGetDurableObjectStorage(WORKER_NAME, "VaultCoordinator", {
      name: vaultId,
    });

    // Drop v2 schema if auto-initialized on inspect and recreate exact Wave 1A/3A v1 tables WITHOUT schema_migrations or compacted_through_seq!
    await storageBefore.exec("DROP TABLE IF EXISTS schema_migrations");
    await storageBefore.exec("DROP TABLE IF EXISTS vault_meta");
    await storageBefore.exec("DROP TABLE IF EXISTS devices");
    await storageBefore.exec("DROP TABLE IF EXISTS files");
    await storageBefore.exec("DROP TABLE IF EXISTS revisions");
    await storageBefore.exec("DROP INDEX IF EXISTS idx_revisions_file_id_rev");

    await storageBefore.exec(`CREATE TABLE vault_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      schema_version INTEGER NOT NULL,
      min_client_format_version INTEGER NOT NULL,
      last_vault_seq INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )`);
    await storageBefore.exec(
      "INSERT INTO vault_meta (id, schema_version, min_client_format_version, last_vault_seq, created_at) VALUES (1, 1, 1, 7, '2026-01-01T00:00:00.000Z')",
    );
    await storageBefore.exec(`CREATE TABLE devices (
      device_id TEXT PRIMARY KEY,
      device_label TEXT NOT NULL,
      platform TEXT NOT NULL,
      token_sha256 TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      revoked_at TEXT
    )`);
    const legacyToken = "ocs_dev_legacy_v1_device_token_123456";
    const legacyTokenSha = sha256HexNode(new TextEncoder().encode(legacyToken));
    await storageBefore.exec(
      `INSERT INTO devices (device_id, device_label, platform, token_sha256, created_at, revoked_at)
       VALUES ('dev_legacy_1', 'Legacy Mac', 'macos', '${legacyTokenSha}', '2026-01-01T00:00:00.000Z', NULL)`,
    );
    await storageBefore.exec(`CREATE TABLE files (
      file_id TEXT PRIMARY KEY,
      head_rev INTEGER NOT NULL,
      head_vault_seq INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    await storageBefore.exec(
      "INSERT INTO files (file_id, head_rev, head_vault_seq, updated_at) VALUES ('file_v1', 1, 7, '2026-01-01T00:00:00.000Z')",
    );
    await storageBefore.exec(`CREATE TABLE revisions (
      vault_seq INTEGER PRIMARY KEY,
      file_id TEXT NOT NULL,
      file_rev INTEGER NOT NULL,
      parent_rev INTEGER NOT NULL,
      op TEXT NOT NULL,
      meta_ciphertext TEXT NOT NULL,
      blob_id TEXT,
      cipher_sha256 TEXT,
      cipher_size INTEGER,
      committed_by_device_id TEXT NOT NULL,
      committed_at TEXT NOT NULL,
      UNIQUE (file_id, file_rev)
    )`);
    const sampleSha = "a".repeat(64);
    await storageBefore.exec(
      `INSERT INTO revisions VALUES (7, 'file_v1', 1, 0, 'upsert', '${SAMPLE_META}', '${sampleSha}', '${sampleSha}', 42, 'dev_legacy_1', '2026-01-01T00:00:00.000Z')`,
    );

    // Evict DO so constructor runs incremental v1 -> v2 migrations on wake!
    await mf.unsafeEvictDurableObject(WORKER_NAME, "VaultCoordinator", { name: vaultId });

    const changesRes = await fetch(`${serverUrl}/v1/vaults/${vaultId}/changes?since=0`, {
      headers: { authorization: `Bearer ${legacyToken}` },
    });
    expect(changesRes.status).toBe(200);
    const changes = parsePullChangesResponse(await changesRes.json());
    expect(changes.vaultSeq).toBe(7);
    expect(changes.compactedThroughSeq).toBe(0);
    expect(changes.reconcileMode).toBe("delta");
    expect(changes.changes).toHaveLength(1);
    expect(changes.changes[0]?.fileId).toBe("file_v1");

    const storageAfter = await mf.unsafeGetDurableObjectStorage(WORKER_NAME, "VaultCoordinator", {
      name: vaultId,
    });
    const metaRows = await storageAfter.exec<{
      schema_version: number;
      compacted_through_seq: number;
      created_at: string;
      last_vault_seq: number;
    }>(
      "SELECT schema_version, compacted_through_seq, created_at, last_vault_seq FROM vault_meta WHERE id = 1",
    );
    expect(metaRows[0]).toEqual({
      schema_version: VAULT_SCHEMA_VERSION,
      compacted_through_seq: 0,
      created_at: "2026-01-01T00:00:00.000Z",
      last_vault_seq: 7,
    });
    const migRows = await storageAfter.exec<{ version: number; name: string }>(
      "SELECT version, name FROM schema_migrations ORDER BY version ASC",
    );
    expect(migRows).toEqual([
      { version: 1, name: "001_baseline_schema" },
      { version: 2, name: "002_compaction_and_revision_index" },
    ]);

    // Simulate interrupted step 2 (delete migration row 2 while compacted_through_seq column already exists) -> evict -> resumes idempotently!
    await storageAfter.exec("DELETE FROM schema_migrations WHERE version = 2");
    await storageAfter.exec("UPDATE vault_meta SET schema_version = 1 WHERE id = 1");
    await mf.unsafeEvictDurableObject(WORKER_NAME, "VaultCoordinator", { name: vaultId });

    const resumedRes = await fetch(`${serverUrl}/v1/vaults/${vaultId}/changes?since=0`, {
      headers: { authorization: `Bearer ${legacyToken}` },
    });
    expect(resumedRes.status).toBe(200);
    const storageResumed = await mf.unsafeGetDurableObjectStorage(WORKER_NAME, "VaultCoordinator", {
      name: vaultId,
    });
    const resumedMigs = await storageResumed.exec<{ version: number }>(
      "SELECT version FROM schema_migrations ORDER BY version ASC",
    );
    expect(resumedMigs.map((r) => r.version)).toEqual([1, 2]);
  });

  it("compacts superseded revisions while retaining current heads and serves head_snapshot to stale offline clients", async () => {
    const vaultId = "vault-compaction-mf";
    const dev = await enrollDevice(serverUrl, vaultId, "Compaction Peer");

    // Create file_a (3 revisions), file_b (1 revision), file_recent_del (upsert + recent delete)
    const a1 = await uploadAndCommit({
      serverUrl,
      vaultId,
      deviceToken: dev.deviceToken,
      fileId: "file_a",
      expectedBaseRev: 0,
      idempotencyKey: "idem_ca1",
      bytes: crypto.getRandomValues(new Uint8Array(48)),
    });
    const b1 = await uploadAndCommit({
      serverUrl,
      vaultId,
      deviceToken: dev.deviceToken,
      fileId: "file_b",
      expectedBaseRev: 0,
      idempotencyKey: "idem_cb1",
      bytes: crypto.getRandomValues(new Uint8Array(48)),
    });
    const a2 = await uploadAndCommit({
      serverUrl,
      vaultId,
      deviceToken: dev.deviceToken,
      fileId: "file_a",
      expectedBaseRev: 1,
      idempotencyKey: "idem_ca2",
      bytes: crypto.getRandomValues(new Uint8Array(48)),
    });
    const a3 = await uploadAndCommit({
      serverUrl,
      vaultId,
      deviceToken: dev.deviceToken,
      fileId: "file_a",
      expectedBaseRev: 2,
      idempotencyKey: "idem_ca3",
      bytes: crypto.getRandomValues(new Uint8Array(48)),
    });
    const rdel1 = await uploadAndCommit({
      serverUrl,
      vaultId,
      deviceToken: dev.deviceToken,
      fileId: "file_recent_del",
      expectedBaseRev: 0,
      idempotencyKey: "idem_rdel1",
      bytes: crypto.getRandomValues(new Uint8Array(48)),
    });
    const delCommit = await fetch(`${serverUrl}/v1/vaults/${vaultId}/revisions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${dev.deviceToken}`,
      },
      body: JSON.stringify({
        idempotencyKey: "idem_rdel2",
        fileId: "file_recent_del",
        expectedBaseRev: 1,
        op: "delete",
        metaCiphertext: SAMPLE_META,
        blobId: null,
        cipherSha256: null,
        cipherSize: null,
      }),
    });
    expect(delCommit.status).toBe(200);

    // Backdate intermediate revisions (file_a@1, file_a@2, file_b@1, file_recent_del@1) to 45 days ago
    const doStorage = await mf.unsafeGetDurableObjectStorage(WORKER_NAME, "VaultCoordinator", {
      name: vaultId,
    });
    const oldIso = new Date(Date.now() - 45 * 86_400_000).toISOString();
    await doStorage.exec(`UPDATE revisions SET committed_at = '${oldIso}' WHERE vault_seq <= 5`);

    const gcRes = await fetch(`${serverUrl}/v1/vaults/${vaultId}/maintenance/gc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${dev.deviceToken}`,
      },
      body: JSON.stringify({ retentionDays: 30, compactSupersededRevisions: true }),
    });
    expect(gcRes.status).toBe(200);
    const gcBody = parseRunRetentionGcResponse(await gcRes.json());
    // Superseded file_a@1 and file_a@2 are purged (2 revisions + 2 blobs), while head rows file_b@1 (45d old),
    // file_a@3, file_recent_del@2 (recent tombstone), AND file_recent_del@1 (protected last upsert for undo-delete!) survive!
    expect(gcBody.purgedRevisionCount).toBe(2);
    expect(gcBody.purgedBlobCount).toBe(2);
    expect(gcBody.compactedThroughSeq).toBe(5);

    const r2 = await mf.getR2Bucket("BLOBS");
    const keys = (await r2.list({ prefix: `vaults/${vaultId}/blobs/` })).objects.map((o) => o.key);
    expect(keys).toContain(`vaults/${vaultId}/blobs/${b1.blobId}`);
    expect(keys).toContain(`vaults/${vaultId}/blobs/${a3.blobId}`);
    expect(keys).toContain(`vaults/${vaultId}/blobs/${rdel1.blobId}`);
    expect(keys).not.toContain(`vaults/${vaultId}/blobs/${a1.blobId}`);
    expect(keys).not.toContain(`vaults/${vaultId}/blobs/${a2.blobId}`);

    // Up-to-date client (since=5 >= compactedThroughSeq=5) gets delta mode
    const deltaRes = await fetch(`${serverUrl}/v1/vaults/${vaultId}/changes?since=5`, {
      headers: { authorization: `Bearer ${dev.deviceToken}` },
    });
    const deltaBody = parsePullChangesResponse(await deltaRes.json());
    expect(deltaBody.reconcileMode).toBe("delta");
    expect(deltaBody.compactedThroughSeq).toBe(5);
    expect(deltaBody.changes.map((c) => c.fileId)).toEqual(["file_recent_del"]);

    // Long-offline client (since=2 < compactedThroughSeq=5) gets head_snapshot across limit=2 pages!
    const snapPage1Res = await fetch(`${serverUrl}/v1/vaults/${vaultId}/changes?since=2&limit=2`, {
      headers: { authorization: `Bearer ${dev.deviceToken}` },
    });
    const snapPage1 = parsePullChangesResponse(await snapPage1Res.json());
    expect(snapPage1.reconcileMode).toBe("head_snapshot");
    expect(snapPage1.hasMore).toBe(true);
    expect(snapPage1.changes.map((c) => `${c.fileId}@${c.fileRev}`)).toEqual([
      "file_b@1",
      "file_a@3",
    ]);

    const afterSeq = snapPage1.changes.at(-1)!.vaultSeq;
    const snapPage2Res = await fetch(
      `${serverUrl}/v1/vaults/${vaultId}/changes?since=2&limit=2&snapshotAfter=${afterSeq}`,
      { headers: { authorization: `Bearer ${dev.deviceToken}` } },
    );
    const snapPage2 = parsePullChangesResponse(await snapPage2Res.json());
    expect(snapPage2.reconcileMode).toBe("head_snapshot");
    expect(snapPage2.hasMore).toBe(false);
    expect(snapPage2.changes.map((c) => `${c.fileId}@${c.fileRev}`)).toEqual(["file_recent_del@2"]);
  });

  it("enforces POST /format-requirement, CORS x-ocs-client-format-version, WS 4426 close, and HTTP 426 on outdated clients", async () => {
    // 1. CORS preflight permits x-ocs-client-format-version
    const preflight = await mf.dispatchFetch("http://localhost/v1/vaults/vault-fmt/changes", {
      method: "OPTIONS",
      headers: {
        Origin: "app://obsidian.md",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": `authorization, ${CLIENT_FORMAT_VERSION_HEADER}`,
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-headers")).toContain(
      CLIENT_FORMAT_VERSION_HEADER,
    );

    const vaultId = "vault-format-breaker";
    const dev = await enrollDevice(serverUrl, vaultId, "Format Peer");

    // Connect a v1 WebSocket over real ws:// before raising format requirement
    const ticket1Res = await fetch(`${serverUrl}/v1/vaults/${vaultId}/ws-ticket`, {
      method: "POST",
      headers: { authorization: `Bearer ${dev.deviceToken}` },
    });
    const { ticket: ticket1 } = parseIssueWsTicketResponse(await ticket1Res.json());
    const wsBaseUrl = serverUrl.replace(/^http/, "ws");
    const clientWs = new WebSocket(
      `${wsBaseUrl}/v1/vaults/${vaultId}/ws?ticket=${encodeURIComponent(ticket1)}&cfv=1`,
    );
    const pongPromise = new Promise<void>((resolve) => {
      clientWs.addEventListener("message", (ev) => {
        if (String(ev.data).includes('"pong"')) resolve();
      });
    });
    const closePromise = new Promise<{ code: number; reason: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WS close timed out")), 1500);
      clientWs.addEventListener("close", (ev) => {
        clearTimeout(timer);
        resolve({ code: ev.code, reason: ev.reason });
      });
    });
    await new Promise<void>((resolve, reject) => {
      clientWs.addEventListener("open", () => resolve(), { once: true });
      clientWs.addEventListener("error", () => reject(new Error("WS open failed")), { once: true });
    });
    clientWs.send(JSON.stringify({ type: "ping" }));
    await pongPromise;

    // A v1 device cannot brick the vault by raising minClientFormatVersion above its own format (v1 < v2)
    const selfLockAttempt = await fetch(`${serverUrl}/v1/vaults/${vaultId}/format-requirement`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${dev.deviceToken}`,
        [CLIENT_FORMAT_VERSION_HEADER]: "1",
      },
      body: JSON.stringify({ minClientFormatVersion: 2 }),
    });
    expect(selfLockAttempt.status).toBe(400);

    // An upgraded v2 device (or bootstrap admin) raises minClientFormatVersion to 2 -> active v1 WebSocket closes with 4426!
    const raiseRes = await fetch(`${serverUrl}/v1/vaults/${vaultId}/format-requirement`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${dev.deviceToken}`,
        [CLIENT_FORMAT_VERSION_HEADER]: "2",
      },
      body: JSON.stringify({ minClientFormatVersion: 2 }),
    });
    expect(raiseRes.status).toBe(200);
    expect(parseUpdateFormatRequirementResponse(await raiseRes.json())).toEqual({
      vaultId,
      minClientFormatVersion: 2,
      previousMinClientFormatVersion: 1,
    });
    const closedEvent = await closePromise;
    expect(closedEvent.code).toBe(WS_CLOSE_UPGRADE_REQUIRED);

    // Decreasing minClientFormatVersion (< 2) is rejected with 400
    const decreaseRes = await fetch(`${serverUrl}/v1/vaults/${vaultId}/format-requirement`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${BOOTSTRAP_SECRET}`,
      },
      body: JSON.stringify({ minClientFormatVersion: 1 }),
    });
    expect(decreaseRes.status).toBe(400);

    // Outdated v1 (and header-omitting) requests receive HTTP 426 client_upgrade_required across all data routes
    const sampleSha = "b".repeat(64);
    for (const [ep, method] of [
      [`/v1/vaults/${vaultId}/changes?since=0`, "GET"],
      [`/v1/vaults/${vaultId}/revisions`, "POST"],
      [`/v1/vaults/${vaultId}/ws-ticket`, "POST"],
      [`/v1/vaults/${vaultId}/blobs/${sampleSha}`, "GET"],
      [`/v1/vaults/${vaultId}/blobs/${sampleSha}`, "PUT"],
      [`/v1/vaults/${vaultId}/deleted`, "GET"],
      [`/v1/vaults/${vaultId}/files/file_1/revisions`, "GET"],
    ] as const) {
      const res = await fetch(`${serverUrl}${ep}`, {
        method,
        headers: { authorization: `Bearer ${dev.deviceToken}` },
        signal: AbortSignal.timeout(1500),
      });
      expect(res.status).toBe(426);
      const upgradeEnv = parseClientUpgradeRequiredEnvelope(await res.json());
      expect(upgradeEnv.minClientFormatVersion).toBe(2);
      expect(upgradeEnv.error.code).toBe("client_upgrade_required");
      expect(upgradeEnv.error.retryable).toBe(false);
    }

    // Upgraded v2 client succeeds on blob upload, commit, and changes!
    const v2Up = await uploadAndCommit({
      serverUrl,
      vaultId,
      deviceToken: dev.deviceToken,
      fileId: "file_v2_ok",
      expectedBaseRev: 0,
      idempotencyKey: "idem_v2_ok",
      bytes: crypto.getRandomValues(new Uint8Array(32)),
      clientFormatVersion: 2,
    });
    expect(v2Up.vaultSeq).toBe(1);
  });
});
