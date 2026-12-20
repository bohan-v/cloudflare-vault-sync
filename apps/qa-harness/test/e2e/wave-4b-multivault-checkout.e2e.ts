import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  clearHostVaultUserFiles,
  doesHostVaultFileExist,
  DualObsidianQaCluster,
  ensureLinuxObsidianImage,
  enrollAndPairClusterPeers,
  generateSharedVaultMasterKeyBase64Url,
  inspectVaultWireChanges,
  listHostVaultFiles,
  mintVaultPairingCode,
  normalizeStagingServerUrl,
  readHostVaultText,
  readQaPeerSecret,
  resolveBootstrapEnrollmentSecret,
  resolveQaTarget,
  waitForHostVaultFileAbsent,
  waitForHostVaultFileBytes,
  writeHostVaultFile,
} from "../../src/index.js";

describe("Wave 4B — Multi-Vault Secret Isolation & Per-Device Selective Checkout", () => {
  let cluster: DualObsidianQaCluster | null = null;

  beforeAll(async () => {
    const target = resolveQaTarget(process.env.QA_TARGET);
    if (target === "staging") {
      normalizeStagingServerUrl(process.env.QA_STAGING_URL);
    }
    await ensureLinuxObsidianImage();
    cluster = await DualObsidianQaCluster.start({
      target,
      enableFaultProxy: true,
      vaultId: `vault-w4b-alpha-${randomUUID().slice(0, 10)}`,
    });
  });

  afterAll(async () => {
    if (cluster) {
      await cluster.close();
      cluster = null;
    }
  });

  it("isolates vault-alpha and vault-beta credentials & ciphertext streams, switches vaults without re-pairing, and rejects cross-vault tokens", async () => {
    if (!cluster?.faultProxy) throw new Error("Cluster with faultProxy failed to start");

    await cluster.runSuite("wave-4b-multivault-isolation", async (activeCluster) => {
      const { macosPeer, linuxDockerPeer, backend } = activeCluster;
      const vaultAlphaId = activeCluster.vaultId;
      const vaultBetaId = `vault-w4b-beta-${randomUUID().slice(0, 10)}`;
      const vmkAlpha = generateSharedVaultMasterKeyBase64Url();
      const vmkBeta = generateSharedVaultMasterKeyBase64Url();
      expect(vmkAlpha).not.toBe(vmkBeta);

      // 1. Pair vault-alpha across macOS and Linux and sync initial alpha note
      const alphaSession = await enrollAndPairClusterPeers({
        backend,
        macosPeer,
        linuxDockerPeer,
        vaultId: vaultAlphaId,
        vaultMasterKeyBase64Url: vmkAlpha,
      });

      const alphaDesignBody = "# Alpha Vault Architecture — strictly isolated to vault-alpha\n";
      await macosPeer.vaultCreateModify("Alpha/Design.md", alphaDesignBody);
      const macAlphaSynced = await macosPeer.syncNow();
      expect(macAlphaSynced.syncState).toBe("idle");
      expect(macAlphaSynced.trackedFileCount).toBe(1);

      await waitForHostVaultFileBytes(linuxDockerPeer.vaultDir, "Alpha/Design.md", alphaDesignBody);
      await linuxDockerPeer.waitForDiagnostics(
        (d) => d.trackedFileCount === 1 && d.syncState === "idle",
        { label: "Linux synced Alpha/Design.md" },
      );

      // 2. Switch BOTH peers to vault-beta, clear working trees, and pair vault-beta with distinct VMK
      const [macUnpairedBeta, linuxUnpairedBeta] = await Promise.all([
        macosPeer.updateSettings({ vaultId: vaultBetaId }),
        linuxDockerPeer.updateSettings({ vaultId: vaultBetaId }),
      ]);
      expect(macUnpairedBeta.enrolledDeviceId).toBeNull();
      expect(linuxUnpairedBeta.enrolledDeviceId).toBeNull();
      expect(macUnpairedBeta.wsConnected).toBe(false);

      await Promise.all([
        clearHostVaultUserFiles(macosPeer.vaultDir),
        clearHostVaultUserFiles(linuxDockerPeer.vaultDir),
      ]);

      const betaSession = await enrollAndPairClusterPeers({
        backend,
        macosPeer,
        linuxDockerPeer,
        vaultId: vaultBetaId,
        vaultMasterKeyBase64Url: vmkBeta,
      });
      expect(betaSession.macosDeviceId).not.toBe(alphaSession.macosDeviceId);
      expect(betaSession.linuxDeviceId).not.toBe(alphaSession.linuxDeviceId);

      const betaPlanBody = "# Beta Vault Plan — strictly isolated to vault-beta\n";
      await linuxDockerPeer.vaultCreateModify("Beta/Plan.md", betaPlanBody);
      await linuxDockerPeer.syncNow();
      await waitForHostVaultFileBytes(macosPeer.vaultDir, "Beta/Plan.md", betaPlanBody);
      await macosPeer.waitForDiagnostics(
        (d) => d.trackedFileCount === 1 && d.syncState === "idle",
        { label: "macOS synced Beta/Plan.md" },
      );

      // Verify both vault-scoped token & VMK pairs coexist simultaneously in qaSecrets without overwriting
      const [macAlphaToken, macBetaToken, macAlphaVmk, macBetaVmk] = await Promise.all([
        readQaPeerSecret(macosPeer, "ocs-device-token", vaultAlphaId),
        readQaPeerSecret(macosPeer, "ocs-device-token", vaultBetaId),
        readQaPeerSecret(macosPeer, "ocs-vault-master-key", vaultAlphaId),
        readQaPeerSecret(macosPeer, "ocs-vault-master-key", vaultBetaId),
      ]);
      expect(macAlphaToken).toMatch(/^ocs_dev_/);
      expect(macBetaToken).toMatch(/^ocs_dev_/);
      expect(macAlphaToken).not.toBe(macBetaToken);
      expect(macAlphaVmk).toBe(vmkAlpha);
      expect(macBetaVmk).toBe(vmkBeta);

      // 3. Presenting vault-alpha's device token against vault-beta endpoints is rejected (401/403)
      for (const [subpath, method] of [
        ["/changes?since=0", "GET"],
        ["/revisions", "POST"],
        ["/ws-ticket", "POST"],
        [`/blobs/${"a".repeat(64)}`, "GET"],
      ] as const) {
        const crossRes = await fetch(
          `${backend.macosServerUrl}/v1/vaults/${encodeURIComponent(vaultBetaId)}${subpath}`,
          {
            method,
            headers: { authorization: `Bearer ${macAlphaToken}` },
          },
        );
        expect([401, 403]).toContain(crossRes.status);
      }

      // 4. Switch macOS & Linux back to vault-alpha via updateSettings({ vaultId }) WITHOUT re-pairing!
      await Promise.all([
        clearHostVaultUserFiles(macosPeer.vaultDir),
        clearHostVaultUserFiles(linuxDockerPeer.vaultDir),
      ]);
      await Promise.all([
        writeHostVaultFile(macosPeer.vaultDir, "Alpha/Design.md", alphaDesignBody),
        writeHostVaultFile(linuxDockerPeer.vaultDir, "Alpha/Design.md", alphaDesignBody),
      ]);

      const [macBackOnAlpha, linuxBackOnAlpha] = await Promise.all([
        macosPeer.updateSettings({ vaultId: vaultAlphaId }),
        linuxDockerPeer.updateSettings({ vaultId: vaultAlphaId }),
      ]);
      expect(macBackOnAlpha.enrolledDeviceId).toBe(alphaSession.macosDeviceId);
      expect(linuxBackOnAlpha.enrolledDeviceId).toBe(alphaSession.linuxDeviceId);
      expect(macBackOnAlpha.trackedFileCount).toBe(1);

      // Sync a new note on vault-alpha after switching back (zero re-pairing!)
      const resumedAlphaBody = "# Alpha follow-up synced after vault switch without re-pairing\n";
      await macosPeer.vaultCreateModify("Alpha/Resumed.md", resumedAlphaBody);
      const macResumedDiag = await macosPeer.syncNow();
      expect(macResumedDiag.syncState).toBe("idle");
      expect(macResumedDiag.trackedFileCount).toBe(2);

      await linuxDockerPeer.syncNow();
      await waitForHostVaultFileBytes(
        linuxDockerPeer.vaultDir,
        "Alpha/Resumed.md",
        resumedAlphaBody,
      );

      // Switch macOS to vault-beta once more to confirm bidirectional switching remains clean
      await clearHostVaultUserFiles(macosPeer.vaultDir);
      await writeHostVaultFile(macosPeer.vaultDir, "Beta/Plan.md", betaPlanBody);
      const macBackOnBeta = await macosPeer.updateSettings({ vaultId: vaultBetaId });
      expect(macBackOnBeta.enrolledDeviceId).toBe(betaSession.macosDeviceId);
      const macBetaDiag = await macosPeer.syncNow();
      expect(macBetaDiag.syncState).toBe("idle");
      expect(macBetaDiag.trackedFileCount).toBe(1);
      expect(await listHostVaultFiles(macosPeer.vaultDir)).toEqual(["Beta/Plan.md"]);

      // Confirm server-side wire streams never cross-contaminated
      const [alphaWire, betaWire] = await Promise.all([
        inspectVaultWireChanges({
          serverUrl: backend.macosServerUrl,
          vaultId: vaultAlphaId,
          deviceToken: macAlphaToken ?? "",
        }),
        inspectVaultWireChanges({
          serverUrl: backend.macosServerUrl,
          vaultId: vaultBetaId,
          deviceToken: macBetaToken ?? "",
        }),
      ]);
      expect(alphaWire.changes).toHaveLength(2);
      expect(betaWire.changes).toHaveLength(1);
    });
  });

  it("enforces per-device selective checkout, prefix-boundary isolation, non-deletion of unselected files, boundary moves, and deferred widening", async () => {
    if (!cluster?.faultProxy) throw new Error("Cluster with faultProxy failed to start");

    await cluster.runSuite("wave-4b-selective-checkout", async (activeCluster) => {
      const { macosPeer, linuxDockerPeer, backend, faultProxy } = activeCluster;
      if (!faultProxy) throw new Error("Missing faultProxy");

      const checkoutVaultId = `vault-w4b-checkout-${randomUUID().slice(0, 10)}`;
      const sharedVmk = generateSharedVaultMasterKeyBase64Url();
      const bootstrapSecret = resolveBootstrapEnrollmentSecret(backend);

      await Promise.all([
        clearHostVaultUserFiles(macosPeer.vaultDir),
        clearHostVaultUserFiles(linuxDockerPeer.vaultDir),
      ]);

      // 1. Pair macOS with full unrestricted checkout and seed all 4 vault paths
      await macosPeer.updateSettings({
        vaultId: checkoutVaultId,
        selectiveCheckout: { includedPrefixes: [], excludedPrefixes: [] },
      });
      const macPairCode = await mintVaultPairingCode({
        serverUrl: backend.macosServerUrl,
        vaultId: checkoutVaultId,
        authToken: bootstrapSecret,
      });
      await macosPeer.pairDevice({
        pairingCode: macPairCode.pairingCode,
        vaultMasterKeyBase64Url: sharedVmk,
      });

      const roadmapV1 = "# Roadmap v1 — selected under Projects\n";
      const secretCreds = "SECRET_TOKEN=excluded-under-Projects-Secret\n";
      const legacyArchive = "# Legacy — prefix-boundary trap under ProjectsArchive\n";
      const dailyJournal = "# Daily Journal — unselected under Journal\n";

      await macosPeer.vaultCreateModify("Projects/Roadmap.md", roadmapV1);
      await macosPeer.vaultCreateModify("Projects/Secret/Creds.md", secretCreds);
      await macosPeer.vaultCreateModify("ProjectsArchive/Legacy.md", legacyArchive);
      await macosPeer.vaultCreateModify("Journal/Daily.md", dailyJournal);

      const macSeeded = await macosPeer.syncNow();
      expect(macSeeded.syncState).toBe("idle");
      expect(macSeeded.trackedFileCount).toBe(4);

      // 2. Configure Linux with Projects/** minus Projects/Secret/** BEFORE pairing so we can verify ZERO R2 blob downloads for unselected files!
      await linuxDockerPeer.updateSettings({ vaultId: checkoutVaultId });
      const configuredLinux = await linuxDockerPeer.updateSelectiveCheckout({
        includedPrefixes: ["Projects"],
        excludedPrefixes: ["Projects/Secret"],
      });
      expect(configuredLinux.selectiveCheckout).toEqual({
        includedPrefixes: ["Projects"],
        excludedPrefixes: ["Projects/Secret"],
      });

      faultProxy.clearRecordedRequests();
      const linuxPairCode = await mintVaultPairingCode({
        serverUrl: backend.macosServerUrl,
        vaultId: checkoutVaultId,
        authToken: bootstrapSecret,
      });
      const linuxPaired = await linuxDockerPeer.pairDevice({
        pairingCode: linuxPairCode.pairingCode,
        vaultMasterKeyBase64Url: sharedVmk,
      });
      expect(linuxPaired.syncState).toBe("idle");
      expect(linuxPaired.trackedFileCount).toBe(1);

      // Assert Linux materialized ONLY Projects/Roadmap.md and issued EXACTLY 1 R2 blob GET!
      expect(await listHostVaultFiles(linuxDockerPeer.vaultDir)).toEqual(["Projects/Roadmap.md"]);
      expect(await readHostVaultText(linuxDockerPeer.vaultDir, "Projects/Roadmap.md")).toBe(
        roadmapV1,
      );
      expect(
        await doesHostVaultFileExist(linuxDockerPeer.vaultDir, "Projects/Secret/Creds.md"),
      ).toBe(false);
      expect(
        await doesHostVaultFileExist(linuxDockerPeer.vaultDir, "ProjectsArchive/Legacy.md"),
      ).toBe(false);
      expect(await doesHostVaultFileExist(linuxDockerPeer.vaultDir, "Journal/Daily.md")).toBe(
        false,
      );

      const linuxBlobGets = faultProxy
        .getRecordedRequests()
        .filter(
          (r) => r.peer === "linux-docker" && r.method === "GET" && r.path.includes("/blobs/"),
        );
      expect(linuxBlobGets).toHaveLength(1);

      // 3. Edit Projects/Roadmap.md on Linux -> syncs to macOS while all unselected files stay 100% intact on macOS & server!
      const roadmapV2 = "# Roadmap v2 — edited on selective Linux peer\n";
      await linuxDockerPeer.vaultCreateModify("Projects/Roadmap.md", roadmapV2);
      const linuxEdited = await linuxDockerPeer.syncNow();
      expect(linuxEdited.syncState).toBe("idle");

      await waitForHostVaultFileBytes(macosPeer.vaultDir, "Projects/Roadmap.md", roadmapV2);
      await macosPeer.waitForDiagnostics(
        (d) => d.trackedFileCount === 4 && d.syncState === "idle",
        { label: "macOS preserved all 4 files after selective Linux edit" },
      );
      expect(await listHostVaultFiles(macosPeer.vaultDir)).toEqual([
        "Journal/Daily.md",
        "Projects/Roadmap.md",
        "Projects/Secret/Creds.md",
        "ProjectsArchive/Legacy.md",
      ]);

      const macCheckoutToken = await readQaPeerSecret(
        macosPeer,
        "ocs-device-token",
        checkoutVaultId,
      );
      const wireAfterLinuxEdit = await inspectVaultWireChanges({
        serverUrl: backend.macosServerUrl,
        vaultId: checkoutVaultId,
        deviceToken: macCheckoutToken ?? "",
      });
      expect(wireAfterLinuxEdit.changes.some((c) => c.op === "delete")).toBe(false);

      // 4. Boundary moves on macOS:
      //    Journal/Daily.md -> Projects/Daily.md (moves INTO Linux's checkout)
      //    Projects/Roadmap.md -> Journal/Roadmap.md (moves OUT OF Linux's checkout)
      await macosPeer.vaultRename("Journal/Daily.md", "Projects/Daily.md");
      await macosPeer.vaultRename("Projects/Roadmap.md", "Journal/Roadmap.md");
      const macMoved = await macosPeer.syncNow();
      expect(macMoved.syncState).toBe("idle");
      expect(macMoved.trackedFileCount).toBe(4);

      await linuxDockerPeer.syncNow();
      await waitForHostVaultFileBytes(linuxDockerPeer.vaultDir, "Projects/Daily.md", dailyJournal);
      await waitForHostVaultFileAbsent(linuxDockerPeer.vaultDir, "Projects/Roadmap.md");
      expect(await listHostVaultFiles(linuxDockerPeer.vaultDir)).toEqual(["Projects/Daily.md"]);

      // Confirm Journal/Roadmap.md was NOT deleted on macOS or the server!
      expect(await readHostVaultText(macosPeer.vaultDir, "Journal/Roadmap.md")).toBe(roadmapV2);

      // 5. Widen Linux checkout to include Journal -> Journal/Roadmap.md materializes immediately from deferredRemoteRecords!
      const widenedDiag = await linuxDockerPeer.updateSelectiveCheckout({
        includedPrefixes: ["Projects", "Journal"],
        excludedPrefixes: ["Projects/Secret"],
      });
      expect(widenedDiag.syncState).toBe("idle");
      expect(widenedDiag.trackedFileCount).toBe(2);
      expect(widenedDiag.selectiveCheckout).toEqual({
        includedPrefixes: ["Journal", "Projects"],
        excludedPrefixes: ["Projects/Secret"],
      });

      expect(await listHostVaultFiles(linuxDockerPeer.vaultDir)).toEqual([
        "Journal/Roadmap.md",
        "Projects/Daily.md",
      ]);
      expect(await readHostVaultText(linuxDockerPeer.vaultDir, "Journal/Roadmap.md")).toBe(
        roadmapV2,
      );
      expect(
        await doesHostVaultFileExist(linuxDockerPeer.vaultDir, "Projects/Secret/Creds.md"),
      ).toBe(false);
      expect(
        await doesHostVaultFileExist(linuxDockerPeer.vaultDir, "ProjectsArchive/Legacy.md"),
      ).toBe(false);
    });
  });
});
