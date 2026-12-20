import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  parseCommitRevisionResponse,
  parseCreatePairingCodeResponse,
  parseErrorEnvelope,
  parseListDeletedFilesResponse,
  parseListFileRevisionsResponse,
  parsePairDeviceResponse,
  parseRevokeDeviceResponse,
  parseRunRetentionGcResponse,
} from "@ocs/protocol";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildWorker } from "../scripts/build.mjs";

const WORKER_NAME = "obsidian-sync-worker";
const BOOTSTRAP_SECRET = "worker-w3a-history-gc-secret";
const SAMPLE_META = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyAhIiMk";

async function sha256HexNode(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
  );
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function uploadBlobAndCommit(params: {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly fileId: string;
  readonly expectedBaseRev: number;
  readonly idempotencyKey: string;
  readonly bytes: Uint8Array;
}): Promise<{ readonly blobId: string; readonly fileRev: number; readonly vaultSeq: number }> {
  const sha = await sha256HexNode(params.bytes);
  const putRes = await fetch(`${params.serverUrl}/v1/vaults/${params.vaultId}/blobs/${sha}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${params.deviceToken}`, "x-cipher-sha256": sha },
    body: params.bytes,
  });
  expect([200, 201]).toContain(putRes.status);

  const commitRes = await fetch(`${params.serverUrl}/v1/vaults/${params.vaultId}/revisions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${params.deviceToken}`,
      "idempotency-key": params.idempotencyKey,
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
  const parsed = parseCommitRevisionResponse(await commitRes.json());
  if (parsed.outcome !== "committed") throw new Error("Expected committed");
  return { blobId: sha, fileRev: parsed.fileRev, vaultSeq: parsed.vaultSeq };
}

async function commitTombstone(params: {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly fileId: string;
  readonly expectedBaseRev: number;
  readonly idempotencyKey: string;
}): Promise<void> {
  const res = await fetch(`${params.serverUrl}/v1/vaults/${params.vaultId}/revisions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${params.deviceToken}`,
      "idempotency-key": params.idempotencyKey,
    },
    body: JSON.stringify({
      idempotencyKey: params.idempotencyKey,
      fileId: params.fileId,
      expectedBaseRev: params.expectedBaseRev,
      op: "delete",
      metaCiphertext: SAMPLE_META,
      blobId: null,
      cipherSha256: null,
      cipherSize: null,
    }),
  });
  expect(res.status).toBe(200);
}

describe("@ocs/worker Wave 3A revision history, soft-delete listing & R2 retention GC (Miniflare)", () => {
  let tempDir = "";
  let mf: Miniflare;
  let serverUrl = "";

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "ocs-worker-w3a-"));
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
    const readyUrl = await mf.ready;
    serverUrl = `http://127.0.0.1:${readyUrl.port}`;
  });

  afterAll(async () => {
    if (mf) await mf.dispose();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  it("serves newest-first revision history, soft-deleted index, auth checks, and purges only expired unreferenced blobs in GC", async () => {
    const vaultId = "vault-w3a-gc";

    const codeRes = await fetch(`${serverUrl}/v1/vaults/${vaultId}/pairing-codes`, {
      method: "POST",
      headers: { authorization: `Bearer ${BOOTSTRAP_SECRET}` },
    });
    const { pairingCode } = parseCreatePairingCodeResponse(await codeRes.json());
    const pairRes = await fetch(`${serverUrl}/v1/vaults/${vaultId}/devices/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pairingCode, deviceLabel: "Mac Peer", platform: "macos" }),
    });
    const device = parsePairDeviceResponse(await pairRes.json());

    // Pair a second device to verify revoked-device rejection on history/deleted/gc routes
    const code2Res = await fetch(`${serverUrl}/v1/vaults/${vaultId}/pairing-codes`, {
      method: "POST",
      headers: { authorization: `Bearer ${device.deviceToken}` },
    });
    const { pairingCode: code2 } = parseCreatePairingCodeResponse(await code2Res.json());
    const pair2Res = await fetch(`${serverUrl}/v1/vaults/${vaultId}/devices/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pairingCode: code2, deviceLabel: "Revoked Peer", platform: "linux" }),
    });
    const device2 = parsePairDeviceResponse(await pair2Res.json());

    const sharedBytes = crypto.getRandomValues(new Uint8Array(64));

    // 1. file_live_old: untouched for 90 days (shares deduplicated blob with file_expired_shared) -> MUST survive GC!
    const liveOld = await uploadBlobAndCommit({
      serverUrl,
      vaultId,
      deviceToken: device.deviceToken,
      fileId: "file_live_old",
      expectedBaseRev: 0,
      idempotencyKey: "idem_live_old_1",
      bytes: sharedBytes,
    });

    // 2. file_recent_del: created 60d ago, soft-deleted 5d ago -> MUST survive GC & stay recoverable!
    const recentDel = await uploadBlobAndCommit({
      serverUrl,
      vaultId,
      deviceToken: device.deviceToken,
      fileId: "file_recent_del",
      expectedBaseRev: 0,
      idempotencyKey: "idem_recent_del_1",
      bytes: crypto.getRandomValues(new Uint8Array(72)),
    });
    await commitTombstone({
      serverUrl,
      vaultId,
      deviceToken: device.deviceToken,
      fileId: "file_recent_del",
      expectedBaseRev: 1,
      idempotencyKey: "idem_recent_del_2",
    });

    // 3. file_expired_del: created 50d ago, soft-deleted 45d ago -> MUST be purged by GC!
    const expiredDel = await uploadBlobAndCommit({
      serverUrl,
      vaultId,
      deviceToken: device.deviceToken,
      fileId: "file_expired_del",
      expectedBaseRev: 0,
      idempotencyKey: "idem_expired_del_1",
      bytes: crypto.getRandomValues(new Uint8Array(80)),
    });
    await commitTombstone({
      serverUrl,
      vaultId,
      deviceToken: device.deviceToken,
      fileId: "file_expired_del",
      expectedBaseRev: 1,
      idempotencyKey: "idem_expired_del_2",
    });

    // 4. file_expired_shared: expired deleted file referencing sharedBytes -> sharedBytes MUST survive because file_live_old references it!
    await uploadBlobAndCommit({
      serverUrl,
      vaultId,
      deviceToken: device.deviceToken,
      fileId: "file_expired_shared",
      expectedBaseRev: 0,
      idempotencyKey: "idem_exp_shared_1",
      bytes: sharedBytes,
    });
    await commitTombstone({
      serverUrl,
      vaultId,
      deviceToken: device.deviceToken,
      fileId: "file_expired_shared",
      expectedBaseRev: 1,
      idempotencyKey: "idem_exp_shared_2",
    });

    // 5. file_versioned: 3 revisions (rev 1 expired 40d ago -> historical rev 1 blob purged while rev 2 & head rev 3 survive!)
    const ver1 = await uploadBlobAndCommit({
      serverUrl,
      vaultId,
      deviceToken: device.deviceToken,
      fileId: "file_versioned",
      expectedBaseRev: 0,
      idempotencyKey: "idem_ver_1",
      bytes: crypto.getRandomValues(new Uint8Array(88)),
    });
    const ver2 = await uploadBlobAndCommit({
      serverUrl,
      vaultId,
      deviceToken: device.deviceToken,
      fileId: "file_versioned",
      expectedBaseRev: 1,
      idempotencyKey: "idem_ver_2",
      bytes: crypto.getRandomValues(new Uint8Array(92)),
    });
    const ver3 = await uploadBlobAndCommit({
      serverUrl,
      vaultId,
      deviceToken: device.deviceToken,
      fileId: "file_versioned",
      expectedBaseRev: 2,
      idempotencyKey: "idem_ver_3",
      bytes: crypto.getRandomValues(new Uint8Array(96)),
    });

    // 6. Orphan uncommitted blob in R2 -> MUST be purged!
    const orphanBytes = crypto.getRandomValues(new Uint8Array(60));
    const orphanSha = await sha256HexNode(orphanBytes);
    const orphanPut = await fetch(`${serverUrl}/v1/vaults/${vaultId}/blobs/${orphanSha}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${device.deviceToken}` },
      body: orphanBytes,
    });
    expect(orphanPut.status).toBe(201);

    // Verify GET /files/:fileId/revisions returns newest-first [3, 2, 1]
    const histRes = await fetch(
      `${serverUrl}/v1/vaults/${vaultId}/files/file_versioned/revisions`,
      { headers: { authorization: `Bearer ${device.deviceToken}` } },
    );
    expect(histRes.status).toBe(200);
    const parsedHist = parseListFileRevisionsResponse(await histRes.json());
    expect(parsedHist.revisions.map((r) => r.fileRev)).toEqual([3, 2, 1]);

    // Revoke device2 -> verify 403 device_revoked on /revisions, /deleted, /maintenance/gc
    const revRes = await fetch(
      `${serverUrl}/v1/vaults/${vaultId}/devices/${device2.deviceId}/revoke`,
      { method: "POST", headers: { authorization: `Bearer ${device.deviceToken}` } },
    );
    expect(parseRevokeDeviceResponse(await revRes.json()).deviceId).toBe(device2.deviceId);
    for (const [ep, method] of [
      [`/v1/vaults/${vaultId}/files/file_versioned/revisions`, "GET"],
      [`/v1/vaults/${vaultId}/deleted`, "GET"],
      [`/v1/vaults/${vaultId}/maintenance/gc`, "POST"],
    ] as const) {
      const denied = await fetch(`${serverUrl}${ep}`, {
        method,
        headers: { authorization: `Bearer ${device2.deviceToken}` },
      });
      expect(denied.status).toBe(403);
      expect(parseErrorEnvelope(await denied.json()).error.code).toBe("device_revoked");
    }

    // Backdate SQLite revision timestamps to test 30-day retention window
    const doStorage = await mf.unsafeGetDurableObjectStorage(WORKER_NAME, "VaultCoordinator", {
      name: vaultId,
    });
    const daysAgoIso = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    await doStorage.exec(
      `UPDATE revisions SET committed_at = '${daysAgoIso(90)}' WHERE file_id = 'file_live_old'`,
    );
    await doStorage.exec(
      `UPDATE revisions SET committed_at = '${daysAgoIso(60)}' WHERE file_id = 'file_recent_del' AND file_rev = 1`,
    );
    await doStorage.exec(
      `UPDATE revisions SET committed_at = '${daysAgoIso(5)}' WHERE file_id = 'file_recent_del' AND file_rev = 2`,
    );
    await doStorage.exec(
      `UPDATE revisions SET committed_at = '${daysAgoIso(50)}' WHERE file_id = 'file_expired_del' AND file_rev = 1`,
    );
    await doStorage.exec(
      `UPDATE revisions SET committed_at = '${daysAgoIso(45)}' WHERE file_id = 'file_expired_del' AND file_rev = 2`,
    );
    await doStorage.exec(
      `UPDATE revisions SET committed_at = '${daysAgoIso(50)}' WHERE file_id = 'file_expired_shared'`,
    );
    await doStorage.exec(
      `UPDATE revisions SET committed_at = '${daysAgoIso(40)}' WHERE file_id = 'file_versioned' AND file_rev = 1`,
    );

    // GET /deleted lists only file_recent_del (5d old <= 30d window)
    const deletedRes = await fetch(`${serverUrl}/v1/vaults/${vaultId}/deleted?retentionDays=30`, {
      headers: { authorization: `Bearer ${device.deviceToken}` },
    });
    expect(deletedRes.status).toBe(200);
    const parsedDeleted = parseListDeletedFilesResponse(await deletedRes.json());
    expect(parsedDeleted.deletedFiles.map((d) => d.fileId)).toEqual(["file_recent_del"]);

    // POST /maintenance/gc with 30-day retention
    const gcRes = await fetch(`${serverUrl}/v1/vaults/${vaultId}/maintenance/gc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${device.deviceToken}`,
      },
      body: JSON.stringify({ retentionDays: 30 }),
    });
    expect(gcRes.status).toBe(200);
    const gcPayload = parseRunRetentionGcResponse(await gcRes.json());
    // Purged revisions: file_expired_del (2) + file_expired_shared (2) + file_versioned@1 (1) = 5
    expect(gcPayload.purgedRevisionCount).toBe(5);
    // Purged blobs: expiredDel.blobId + ver1.blobId + orphanSha = 3 (liveOld/sharedBytes, recentDel, ver2, ver3 survive!)
    expect(gcPayload.purgedBlobCount).toBe(3);

    const r2 = await mf.getR2Bucket("BLOBS");
    const survivingKeys = (await r2.list({ prefix: `vaults/${vaultId}/blobs/` })).objects.map(
      (o) => o.key,
    );
    expect(survivingKeys).toContain(`vaults/${vaultId}/blobs/${liveOld.blobId}`);
    expect(survivingKeys).toContain(`vaults/${vaultId}/blobs/${recentDel.blobId}`);
    expect(survivingKeys).toContain(`vaults/${vaultId}/blobs/${ver2.blobId}`);
    expect(survivingKeys).toContain(`vaults/${vaultId}/blobs/${ver3.blobId}`);
    expect(survivingKeys).not.toContain(`vaults/${vaultId}/blobs/${expiredDel.blobId}`);
    expect(survivingKeys).not.toContain(`vaults/${vaultId}/blobs/${ver1.blobId}`);
    expect(survivingKeys).not.toContain(`vaults/${vaultId}/blobs/${orphanSha}`);
  });
});
