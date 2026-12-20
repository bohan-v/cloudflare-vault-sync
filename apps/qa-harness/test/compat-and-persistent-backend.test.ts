import { createHash } from "node:crypto";
import Module, { createRequire } from "node:module";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CLIENT_FORMAT_VERSION_HEADER,
  parseCommitRevisionResponse,
  parseCreatePairingCodeResponse,
  parseHandshakeResponse,
  parsePairDeviceResponse,
  parsePullChangesResponse,
  parseRunRetentionGcResponse,
  PROTOCOL_VERSION,
} from "@ocs/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildCompatBundleSuite,
  hotSwapPeerPluginBundle,
  type ObsidianPeerHandle,
  parseDiagnosticsPayload,
  SafetyFenceViolationError,
  SYNC_PLUGIN_ID,
  startPersistentLocalBackend,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function sha256HexNode(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("compat-bundle-builder & persistent-backend", () => {
  it("builds shallow-clone-safe vN-1 (0.1.0 / SQLite v1) and vN (0.2.0 / SQLite v2) bundles and preserves DO SQLite + R2 across in-place server upgrade and rollback", async () => {
    const workDir = await makeTempDir("ocs-qa-persist-test-");
    const suite = await buildCompatBundleSuite({ workDir });

    const manifestV1 = JSON.parse(await readFile(suite.pluginVnMinus1.manifestPath, "utf8")) as {
      version: string;
    };
    const manifestV2 = JSON.parse(await readFile(suite.pluginVn.manifestPath, "utf8")) as {
      version: string;
    };
    expect(manifestV1.version).toBe("0.1.0");
    expect(manifestV2.version).toBe("0.2.0");

    const v1BundleCode = await readFile(suite.pluginVnMinus1.mainJsPath, "utf8");
    const v2BundleCode = await readFile(suite.pluginVn.mainJsPath, "utf8");
    expect(v1BundleCode).not.toContain("selective-checkout-v1");
    expect(v2BundleCode).toContain("selective-checkout-v1");

    // Confirm both CJS plugin bundles actually load & export default Plugin constructor!
    const req = createRequire(import.meta.url);
    const modHook = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const originalLoad = modHook._load;
    const obsidianStub = {
      Plugin: class {},
      PluginSettingTab: class {},
      Modal: class {},
      Setting: class {},
      Notice: class {},
      Platform: { isMacOS: true },
    };
    modHook._load = (request, parent, isMain) =>
      request === "obsidian" ? obsidianStub : originalLoad.call(Module, request, parent, isMain);
    try {
      const loadedV1 = req(suite.pluginVnMinus1.mainJsPath) as { default?: unknown };
      const loadedV2 = req(suite.pluginVn.mainJsPath) as { default?: unknown };
      expect(typeof loadedV1.default).toBe("function");
      expect(typeof loadedV2.default).toBe("function");
    } finally {
      modHook._load = originalLoad;
    }

    const bootstrapSecret = "persist-unit-bootstrap-secret";
    const backend = await startPersistentLocalBackend({
      workDir,
      initialVersion: "vN-1",
      bootstrapEnrollmentSecret: bootstrapSecret,
      workerBundles: {
        workerVnMinus1: suite.workerVnMinus1,
        workerVn: suite.workerVn,
      },
    });

    try {
      const initialPort = backend.port;
      expect(initialPort).toBeGreaterThan(0);
      expect(backend.getActiveWorkerVersion()).toBe("vN-1");

      const vaultId = "vault-persist-upgrade-rollback";
      // 1. Handshake on Server vN-1 omits selective-checkout-v1 and initializes SQLite v1
      const hsV1Res = await fetch(`${backend.macosServerUrl}/v1/handshake`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clientPluginVersion: "0.1.0",
          supportedProtocolRange: { min: 1, max: 1 },
          clientFormatVersion: 1,
          capabilities: ["e2ee-v1", "whole-file-r2-v1", "ws-hibernation-v1"],
          vaultId,
        }),
      });
      expect(hsV1Res.status).toBe(200);
      const hsV1 = parseHandshakeResponse(await hsV1Res.json());
      expect(hsV1.compatible).toBe(true);
      if (hsV1.compatible) {
        expect(hsV1.serverCapabilities).not.toContain("selective-checkout-v1");
      }

      // Server vN-1 returns 404 on /format-requirement
      const fmt404 = await fetch(
        `${backend.macosServerUrl}/v1/vaults/${vaultId}/format-requirement`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${bootstrapSecret}`,
          },
          body: JSON.stringify({ minClientFormatVersion: 2 }),
        },
      );
      expect(fmt404.status).toBe(404);

      const schemaV1 = await backend.inspectVaultSqlSchema(vaultId);
      expect(schemaV1).toEqual({
        schemaVersion: 1,
        minClientFormatVersion: 1,
        lastVaultSeq: 0,
        hasCompactedThroughSeqColumn: false,
        compactedThroughSeq: null,
        appliedMigrationVersions: [],
      });

      // Pair device and commit revision + R2 blob on Server vN-1
      const pairCodeRes = await fetch(
        `${backend.macosServerUrl}/v1/vaults/${vaultId}/pairing-codes`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${bootstrapSecret}`,
          },
          body: JSON.stringify({ ttlSeconds: 300 }),
        },
      );
      const { pairingCode } = parseCreatePairingCodeResponse(await pairCodeRes.json());
      const pairRes = await fetch(`${backend.macosServerUrl}/v1/vaults/${vaultId}/devices/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pairingCode, deviceLabel: "Unit Mac", platform: "macos" }),
      });
      const { deviceToken } = parsePairDeviceResponse(await pairRes.json());

      const blob1 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      const sha1 = sha256HexNode(blob1);
      const put1 = await fetch(`${backend.macosServerUrl}/v1/vaults/${vaultId}/blobs/${sha1}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${deviceToken}`,
          "x-cipher-sha256": sha1,
        },
        body: blob1,
      });
      expect(put1.status).toBe(201);

      const commit1 = await fetch(`${backend.macosServerUrl}/v1/vaults/${vaultId}/revisions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${deviceToken}`,
        },
        body: JSON.stringify({
          idempotencyKey: "idem_persist_1",
          fileId: "file_persist_1",
          expectedBaseRev: 0,
          op: "upsert",
          metaCiphertext: "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA",
          blobId: sha1,
          cipherSha256: sha1,
          cipherSize: blob1.byteLength,
        }),
      });
      expect(commit1.status).toBe(200);
      expect(parseCommitRevisionResponse(await commit1.json())).toMatchObject({
        outcome: "committed",
        vaultSeq: 1,
      });

      // Server vN-1 /changes omits compactedThroughSeq & reconcileMode
      const rawChangesV1 = (await (
        await fetch(`${backend.macosServerUrl}/v1/vaults/${vaultId}/changes?since=0`, {
          headers: { authorization: `Bearer ${deviceToken}` },
        })
      ).json()) as Record<string, unknown>;
      expect(rawChangesV1.compactedThroughSeq).toBeUndefined();
      expect(rawChangesV1.reconcileMode).toBeUndefined();
      expect(parsePullChangesResponse(rawChangesV1).changes).toHaveLength(1);

      // 2. Upgrade in-place to Server vN on the exact same port!
      await backend.restartWithWorkerBundle("vN");
      expect(backend.port).toBe(initialPort);
      expect(backend.getActiveWorkerVersion()).toBe("vN");

      const hsV2Res = await fetch(`${backend.macosServerUrl}/v1/handshake`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clientPluginVersion: "0.2.0",
          supportedProtocolRange: { min: 1, max: 1 },
          clientFormatVersion: 1,
          capabilities: ["e2ee-v1", "whole-file-r2-v1", "ws-hibernation-v1"],
          vaultId,
        }),
      });
      const hsV2 = parseHandshakeResponse(await hsV2Res.json());
      expect(hsV2.compatible).toBe(true);
      if (hsV2.compatible) {
        expect(hsV2.serverCapabilities).toContain("selective-checkout-v1");
      }

      const schemaV2 = await backend.inspectVaultSqlSchema(vaultId);
      expect(schemaV2).toEqual({
        schemaVersion: 2,
        minClientFormatVersion: 1,
        lastVaultSeq: 1,
        hasCompactedThroughSeqColumn: true,
        compactedThroughSeq: 0,
        appliedMigrationVersions: [1, 2],
      });

      // Persisted R2 blob + DO revision survive server upgrade
      expect(await backend.inspector?.readVaultBlobBytes(vaultId, sha1)).toEqual(blob1);

      // 3. Roll back Server vN -> Server vN-1 on the exact same persisted directory & port!
      await backend.restartWithWorkerBundle("vN-1");
      expect(backend.port).toBe(initialPort);
      expect(backend.getActiveWorkerVersion()).toBe("vN-1");

      const blob2 = new Uint8Array([9, 10, 11, 12, 13, 14, 15, 16]);
      const sha2 = sha256HexNode(blob2);
      expect(
        (
          await fetch(`${backend.macosServerUrl}/v1/vaults/${vaultId}/blobs/${sha2}`, {
            method: "PUT",
            headers: { authorization: `Bearer ${deviceToken}`, "x-cipher-sha256": sha2 },
            body: blob2,
          })
        ).status,
      ).toBe(201);
      const commitRollback = await fetch(
        `${backend.macosServerUrl}/v1/vaults/${vaultId}/revisions`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${deviceToken}`,
          },
          body: JSON.stringify({
            idempotencyKey: "idem_persist_2",
            fileId: "file_persist_1",
            expectedBaseRev: 1,
            op: "upsert",
            metaCiphertext: "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA",
            blobId: sha2,
            cipherSha256: sha2,
            cipherSize: blob2.byteLength,
          }),
        },
      );
      expect(commitRollback.status).toBe(200);

      // 4. Return to Server vN, backdate rev 1 > 30 days, and run compaction GC!
      await backend.restartWithWorkerBundle("vN");
      await backend.backdateVaultRevisions(vaultId, { maxVaultSeq: 1, daysAgo: 45 });
      const gcRes = await fetch(`${backend.macosServerUrl}/v1/vaults/${vaultId}/maintenance/gc`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${deviceToken}`,
          [CLIENT_FORMAT_VERSION_HEADER]: "1",
        },
        body: JSON.stringify({ retentionDays: 30, compactSupersededRevisions: true }),
      });
      expect(gcRes.status).toBe(200);
      const gcBody = parseRunRetentionGcResponse(await gcRes.json());
      expect(gcBody.purgedRevisionCount).toBe(1);
      expect(gcBody.compactedThroughSeq).toBe(1);
    } finally {
      await backend.close();
    }
  });

  it("enforces personal-vault safety fence on persistent-backend + hotSwapPeerPluginBundle and parses selectiveCheckout in diagnostics", async () => {
    const fakeHome = await makeTempDir("ocs-fake-home-");
    const forbiddenDocs = path.join(fakeHome, "Documents", "unsafe-qa");
    await expect(
      startPersistentLocalBackend({
        workDir: forbiddenDocs,
        homeDir: fakeHome,
      }),
    ).rejects.toBeInstanceOf(SafetyFenceViolationError);

    const safeBundleDir = await makeTempDir("ocs-safe-bundle-");
    const suite = await buildCompatBundleSuite({ workDir: safeBundleDir });
    const fakePersonalPeer = {
      kind: "macos",
      vaultDir: forbiddenDocs,
    } as unknown as ObsidianPeerHandle;
    await expect(
      hotSwapPeerPluginBundle({
        peer: fakePersonalPeer,
        pluginDistDir: suite.pluginVn.distDir,
        runDir: safeBundleDir,
        homeDir: fakeHome,
      }),
    ).rejects.toBeInstanceOf(SafetyFenceViolationError);

    const parsed = parseDiagnosticsPayload({
      pluginId: SYNC_PLUGIN_ID,
      pluginVersion: "0.2.0",
      protocolVersion: PROTOCOL_VERSION,
      connectionState: "ready",
      serverUrl: "http://127.0.0.1:9999",
      vaultId: "vault-diag",
      secretBackend: "qa-profile",
      selectiveCheckout: {
        includedPrefixes: ["Projects"],
        excludedPrefixes: ["Projects/Secret"],
      },
      lastHandshake: null,
      lastError: null,
      enrolledDeviceId: "dev_1",
      syncState: "upgrade_required",
      requiredClientFormatVersion: 2,
      lastSyncedSeq: 4,
      trackedFileCount: 1,
      wsConnected: false,
      journalDepth: 1,
      preservedConflictCount: 0,
      pendingBulkDeleteCount: 0,
    });
    expect(parsed.syncState).toBe("upgrade_required");
    expect(parsed.requiredClientFormatVersion).toBe(2);
    expect(parsed.selectiveCheckout).toEqual({
      includedPrefixes: ["Projects"],
      excludedPrefixes: ["Projects/Secret"],
    });
  });
});
