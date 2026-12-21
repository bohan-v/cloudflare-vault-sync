import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { commitRevision, pairDevice, uploadEncryptedBlob } from "@ocs/sync-core";
import { afterEach, describe, expect, it } from "vitest";
import {
  createStagingCleanupTracker,
  getAttachedStagingCleanupTracker,
  inspectVaultWireChanges,
  isLocalBackendTarget,
  isStagingBackendTarget,
  mintVaultPairingCode,
  QaStagingConfigError,
  registerStagingVault,
  resetStagingQaVault,
  resolveReleaseGateTarget,
  sha256HexOfBytes,
  startQaBackendTarget,
  validateStagingGateCredentials,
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
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("staging-cleanup & QA_TARGET=staging end-to-end teardown", () => {
  it("resolves target portability helpers and enforces staging gate credential requirements", () => {
    expect(isLocalBackendTarget()).toBe(true);
    expect(isLocalBackendTarget("local")).toBe(true);
    expect(isLocalBackendTarget("staging")).toBe(false);

    expect(isStagingBackendTarget()).toBe(false);
    expect(isStagingBackendTarget("staging")).toBe(true);

    // Target resolution precedence
    expect(resolveReleaseGateTarget({})).toBe("local");
    expect(
      resolveReleaseGateTarget({
        stagingUrl: "https://obsidian-sync-worker-staging.example.workers.dev",
      }),
    ).toBe("staging");
    expect(
      resolveReleaseGateTarget({
        rawTarget: "local",
        stagingUrl: "https://obsidian-sync-worker-staging.example.workers.dev",
      }),
    ).toBe("local");
    expect(resolveReleaseGateTarget({ requireStaging: true })).toBe("staging");
    expect(() => resolveReleaseGateTarget({ rawTarget: "local", requireStaging: true })).toThrow(
      QaStagingConfigError,
    );

    // Staging credential validation
    expect(() => validateStagingGateCredentials({})).toThrow(/QA_STAGING_URL is required/);
    expect(() =>
      validateStagingGateCredentials({
        QA_STAGING_URL: "https://obsidian-sync-worker-staging.example.workers.dev",
      }),
    ).toThrow(/QA_BOOTSTRAP_ENROLLMENT_SECRET is required/);

    expect(
      validateStagingGateCredentials({
        QA_STAGING_URL: "https://obsidian-sync-worker-staging.example.workers.dev/",
        QA_BOOTSTRAP_ENROLLMENT_SECRET: "  staging-secret-xyz  ",
      }),
    ).toEqual({
      stagingUrl: "https://obsidian-sync-worker-staging.example.workers.dev",
      bootstrapEnrollmentSecret: "staging-secret-xyz",
    });
  });

  it("handles tracker no-op without secret and validates resetStagingQaVault error paths", async () => {
    let fetchCount = 0;
    const noSecretTracker = createStagingCleanupTracker({
      serverUrl: "https://staging.example.com",
      bootstrapEnrollmentSecret: null,
      initialVaultIds: ["vault-a"],
      fetchImpl: async () => {
        fetchCount += 1;
        return new Response("{}", { status: 200 });
      },
    });
    expect(noSecretTracker.getTrackedVaultIds()).toEqual(["vault-a"]);
    expect(await noSecretTracker.cleanupAll()).toEqual([]);
    expect(fetchCount).toBe(0);

    await expect(
      resetStagingQaVault({
        serverUrl: "https://staging.example.com",
        vaultId: "   ",
        bootstrapEnrollmentSecret: "sec",
      }),
    ).rejects.toThrow(/non-empty vaultId/);

    await expect(
      resetStagingQaVault({
        serverUrl: "https://staging.example.com",
        vaultId: "vault-a",
        bootstrapEnrollmentSecret: "   ",
      }),
    ).rejects.toThrow(QaStagingConfigError);

    await expect(
      resetStagingQaVault({
        serverUrl: "https://staging.example.com",
        vaultId: "vault-a",
        bootstrapEnrollmentSecret: "sec",
        fetchImpl: async () => new Response('{"error":"boom"}', { status: 500 }),
      }),
    ).rejects.toThrow(/HTTP 500/);

    // Regression: transient failure on one vault retains only un-wiped vaults and succeeds on retry
    let failVaultBOnce = true;
    const retryableTracker = createStagingCleanupTracker({
      serverUrl: "https://staging.example.com",
      bootstrapEnrollmentSecret: "sec",
      initialVaultIds: ["vault-a", "vault-b"],
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("vault-b") && failVaultBOnce) {
          failVaultBOnce = false;
          return new Response('{"error":"transient"}', { status: 503 });
        }
        const vaultId = url.includes("vault-a") ? "vault-a" : "vault-b";
        return new Response(JSON.stringify({ reset: true, vaultId, deletedBlobs: 1 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    await expect(retryableTracker.cleanupAll()).rejects.toThrow(/HTTP 503/);
    expect(retryableTracker.getTrackedVaultIds()).toEqual(["vault-b"]);
    const retried = await retryableTracker.cleanupAll();
    expect(retried).toEqual([{ reset: true, vaultId: "vault-b", deletedBlobs: 1 }]);
    expect(retryableTracker.getTrackedVaultIds()).toEqual([]);
  });

  it("runs QA_TARGET=staging against simulated Miniflare staging Worker (ALLOW_QA_VAULT_RESET=true) and wipes all tracked vaults on close()", async () => {
    const serverWorkDir = await makeTempDir("ocs-sim-staging-srv-");
    const clientWorkDir = await makeTempDir("ocs-sim-staging-cli-");
    const stagingSecret = "simulated-cloudflare-staging-secret-5b";

    // Spin up real workerd + SQLite DO + R2 configured like cloudflare.config.ts --mode staging (ALLOW_QA_VAULT_RESET: "true")
    const simulatedStagingServer = await startQaBackendTarget({
      target: "local",
      workDir: serverWorkDir,
      bootstrapEnrollmentSecret: stagingSecret,
      localAllowQaVaultReset: true,
    });

    try {
      const vaultAlpha = "vault-stg-e2e-alpha";
      const vaultBeta = "vault-stg-e2e-beta";
      const vaultUntouched = "vault-stg-untouched";
      let hookRan = false;

      // Seed an unrelated vault on the shared staging server that MUST remain untouched
      const untouchedCode = await mintVaultPairingCode({
        serverUrl: simulatedStagingServer.macosServerUrl,
        vaultId: vaultUntouched,
        authToken: stagingSecret,
      });
      const untouchedPaired = await pairDevice({
        serverUrl: simulatedStagingServer.macosServerUrl,
        vaultId: vaultUntouched,
        pairingCode: untouchedCode.pairingCode,
        deviceLabel: "Shared Staging Other Tenant",
        platform: "macos",
      });
      const untouchedBytes = new Uint8Array([42, 43, 44, 45]);
      const untouchedSha = await sha256HexOfBytes(untouchedBytes);
      await uploadEncryptedBlob({
        serverUrl: simulatedStagingServer.macosServerUrl,
        vaultId: vaultUntouched,
        deviceToken: untouchedPaired.deviceToken,
        cipherBytes: untouchedBytes,
        cipherSha256: untouchedSha,
      });

      // Connect QA_TARGET=staging backend target against the simulated staging URL
      const stagingTarget = await startQaBackendTarget({
        target: "staging",
        workDir: clientWorkDir,
        allowInsecureLocalHttp: true,
        initialVaultIds: [vaultAlpha],
        env: {
          QA_TARGET: "staging",
          QA_STAGING_URL: simulatedStagingServer.macosServerUrl,
          QA_BOOTSTRAP_ENROLLMENT_SECRET: stagingSecret,
        },
        cleanupHook: () => {
          hookRan = true;
        },
      });

      expect(stagingTarget.target).toBe("staging");
      expect(stagingTarget.inspector).toBeNull();
      await stagingTarget.checkHealth();

      // Enroll & commit encrypted data on vaultAlpha (initial) AND vaultBeta (auto-tracked via mintVaultPairingCode!)
      const tokensByVault = new Map<string, string>();
      for (const [idx, vaultId] of [vaultAlpha, vaultBeta].entries()) {
        const { pairingCode } = await mintVaultPairingCode({
          serverUrl: stagingTarget.macosServerUrl,
          vaultId,
          authToken: stagingSecret,
        });
        const paired = await pairDevice({
          serverUrl: stagingTarget.macosServerUrl,
          vaultId,
          pairingCode,
          deviceLabel: `Staging Peer ${idx + 1}`,
          platform: "linux",
        });
        tokensByVault.set(vaultId, paired.deviceToken);

        const payload = new Uint8Array([100 + idx, 101 + idx, 102 + idx, 103 + idx]);
        const sha = await sha256HexOfBytes(payload);
        await uploadEncryptedBlob({
          serverUrl: stagingTarget.macosServerUrl,
          vaultId,
          deviceToken: paired.deviceToken,
          cipherBytes: payload,
          cipherSha256: sha,
        });
        const committed = await commitRevision({
          serverUrl: stagingTarget.macosServerUrl,
          vaultId,
          deviceToken: paired.deviceToken,
          request: {
            idempotencyKey: `idem-stg-${vaultId}`,
            fileId: `file_${vaultId}`,
            expectedBaseRev: 0,
            op: "upsert",
            metaCiphertext: "c3RhZ2luZy1jaXBoZXJ0ZXh0",
            blobId: sha,
            cipherSha256: sha,
            cipherSize: payload.byteLength,
          },
        });
        expect(committed.outcome).toBe("committed");
      }

      // Register an empty vault as well to prove idempotent reset when 0 blobs exist
      registerStagingVault(stagingTarget, "vault-stg-empty");
      const tracker = getAttachedStagingCleanupTracker(stagingTarget);
      expect(tracker?.getTrackedVaultIds()).toEqual([vaultAlpha, vaultBeta, "vault-stg-empty"]);

      // Confirm blobs & revisions exist on staging server BEFORE stagingTarget.close()
      const inspector = simulatedStagingServer.inspector;
      if (!inspector) throw new Error("Expected inspector on simulated staging server");
      expect(await inspector.listVaultBlobs(vaultAlpha)).toHaveLength(1);
      expect(await inspector.listVaultBlobs(vaultBeta)).toHaveLength(1);
      const alphaWireBefore = await inspectVaultWireChanges({
        serverUrl: stagingTarget.macosServerUrl,
        vaultId: vaultAlpha,
        deviceToken: tokensByVault.get(vaultAlpha) ?? "",
      });
      expect(alphaWireBefore.changes).toHaveLength(1);

      // Closing stagingTarget automatically invokes DELETE /v1/vaults/:vaultId/qa-reset for all tracked vaults!
      await stagingTarget.close();
      expect(hookRan).toBe(true);

      // Verify zero residual R2 ciphertext or DO credentials remain for vaultAlpha & vaultBeta
      expect(await inspector.listVaultBlobs(vaultAlpha)).toHaveLength(0);
      expect(await inspector.listVaultBlobs(vaultBeta)).toHaveLength(0);

      for (const vaultId of [vaultAlpha, vaultBeta]) {
        const res = await fetch(
          `${simulatedStagingServer.macosServerUrl}/v1/vaults/${vaultId}/changes?since=0`,
          {
            headers: { authorization: `Bearer ${tokensByVault.get(vaultId)}` },
          },
        );
        expect(res.status).toBe(401);
      }

      // Verify unrelated shared-staging vault was completely untouched
      expect(await inspector.listVaultBlobs(vaultUntouched)).toHaveLength(1);
    } finally {
      await simulatedStagingServer.close();
    }
  });
});
