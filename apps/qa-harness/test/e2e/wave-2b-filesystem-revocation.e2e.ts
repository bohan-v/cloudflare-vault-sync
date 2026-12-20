import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  doesHostVaultFileExist,
  DualObsidianQaCluster,
  ensureLinuxObsidianImage,
  enrollAndPairClusterPeers,
  listHostVaultFiles,
  listLinuxContainerVaultFiles,
  normalizeStagingServerUrl,
  readHostVaultText,
  readLinuxContainerVaultText,
  removeLinuxContainerVaultFile,
  resolveQaTarget,
  revokeVaultDevice,
  waitForHostVaultFileBytes,
  writeHostVaultFile,
  writeLinuxContainerVaultFile,
} from "../../src/index.js";

describe("Wave 2B — APFS NFD ↔ Linux ext4 NFC Compatibility, Case-Collision Safety & Mid-Session Revocation", () => {
  let cluster: DualObsidianQaCluster | null = null;

  beforeAll(async () => {
    const target = resolveQaTarget(process.env.QA_TARGET);
    if (target === "staging") {
      normalizeStagingServerUrl(process.env.QA_STAGING_URL);
    }
    await ensureLinuxObsidianImage();
    // Run Linux Obsidian against native container ext4 so case-sensitivity & byte-exact NFC/NFD are 100% genuine!
    cluster = await DualObsidianQaCluster.start({
      target,
      linuxVaultMode: "container-ext4",
      vaultId: `vault-w2b-fs-rev-${randomUUID().slice(0, 12)}`,
    });
  });

  afterAll(async () => {
    if (cluster) {
      await cluster.close();
      cluster = null;
    }
  });

  it("converges APFS NFD ↔ Linux ext4 NFC/CJK/emoji paths without ghosts, blocks ext4 case-collisions & illegal paths, and enforces mid-session device revocation", async () => {
    if (!cluster) throw new Error("Cluster failed to start");

    await cluster.runSuite("wave-2b-filesystem-and-revocation", async (activeCluster) => {
      const { macosPeer, linuxDockerPeer, backend } = activeCluster;
      expect(linuxDockerPeer.linuxVaultMode).toBe("container-ext4");

      const session = await enrollAndPairClusterPeers({
        backend,
        macosPeer,
        linuxDockerPeer,
      });

      // 1. APFS NFD ↔ Linux ext4 NFC, CJK, emoji, and spaces
      const nfdCafeRel = "Notes/Café-Résumé-Naïve.md".normalize("NFD");
      const nfcCafeRel = nfdCafeRel.normalize("NFC");
      expect(nfdCafeRel).not.toBe(nfcCafeRel);

      const cjkRel = "日本語/仕様書.md";
      const emojiRel = "🚀 Roadmap 2027.md";

      await writeHostVaultFile(
        macosPeer.vaultDir,
        nfdCafeRel,
        "# Café v1 written as NFD on APFS\n",
      );
      await macosPeer.vaultCreateModify(cjkRel, "# 仕様書 v1\nゼロ知識暗号化同期\n");
      await macosPeer.vaultCreateModify(emojiRel, "# 🚀 Roadmap 2027\nCross-platform parity\n");

      const macUnicodePush = await macosPeer.syncNow();
      expect(macUnicodePush.syncState).toBe("idle");
      expect(macUnicodePush.trackedFileCount).toBe(3);

      await linuxDockerPeer.waitForDiagnostics(
        (d) =>
          d.lastSyncedSeq >= macUnicodePush.lastSyncedSeq &&
          d.trackedFileCount === 3 &&
          d.syncState === "idle",
        { label: "Linux ext4 pulled 3 Unicode files" },
      );

      const linuxExt4Files = await listLinuxContainerVaultFiles(linuxDockerPeer);
      expect(linuxExt4Files).toEqual([nfcCafeRel, emojiRel, cjkRel].sort());
      for (const relPath of linuxExt4Files) {
        expect(relPath).toBe(relPath.normalize("NFC"));
      }
      expect(await readLinuxContainerVaultText(linuxDockerPeer, nfcCafeRel)).toBe(
        "# Café v1 written as NFD on APFS\n",
      );
      expect(await readLinuxContainerVaultText(linuxDockerPeer, cjkRel)).toBe(
        "# 仕様書 v1\nゼロ知識暗号化同期\n",
      );

      // Modify NFC note on Linux ext4 and sync back to macOS APFS -> zero duplicate NFD/NFC ghost files!
      const updatedCafeV2 = "# Café v2 edited as NFC on Linux ext4\n";
      await linuxDockerPeer.vaultCreateModify(nfcCafeRel, updatedCafeV2);
      const linuxUnicodePush = await linuxDockerPeer.syncNow();
      expect(linuxUnicodePush.syncState).toBe("idle");
      expect(linuxUnicodePush.trackedFileCount).toBe(3);

      await waitForHostVaultFileBytes(macosPeer.vaultDir, nfcCafeRel, updatedCafeV2);
      const macAfterRoundTrip = await macosPeer.waitForDiagnostics(
        (d) =>
          d.lastSyncedSeq >= linuxUnicodePush.lastSyncedSeq &&
          d.trackedFileCount === 3 &&
          d.syncState === "idle",
        { label: "macOS converged after NFC round-trip" },
      );
      expect(macAfterRoundTrip.trackedFileCount).toBe(3);
      expect(await listHostVaultFiles(macosPeer.vaultDir)).toHaveLength(3);
      expect(await macosPeer.vaultListFiles()).toHaveLength(3);

      // 2. Case-collision & illegal path safety on real case-sensitive Linux ext4
      await macosPeer.vaultCreateModify("Docs/Readme.md", "# Canonical Docs Readme\n");
      const macDocsPush = await macosPeer.syncNow();
      expect(macDocsPush.trackedFileCount).toBe(4);
      await linuxDockerPeer.waitForDiagnostics(
        (d) => d.trackedFileCount === 4 && d.syncState === "idle",
        { label: "Linux synced Docs/Readme.md" },
      );

      // Create colliding Docs/readme.md + illegal Windows/mobile path on real Linux ext4!
      await writeLinuxContainerVaultFile(
        linuxDockerPeer,
        "Docs/readme.md",
        "# Colliding lowercase readme on Linux ext4\n",
      );
      await writeLinuxContainerVaultFile(
        linuxDockerPeer,
        "Docs/Bad?Name:Windows.md",
        "Illegal characters on Windows/mobile\n",
      );

      const ext4WithCollisions = await listLinuxContainerVaultFiles(linuxDockerPeer);
      expect(ext4WithCollisions).toContain("Docs/Readme.md");
      expect(ext4WithCollisions).toContain("Docs/readme.md");
      expect(ext4WithCollisions).toContain("Docs/Bad?Name:Windows.md");

      const linuxCollisionDiag = await linuxDockerPeer.syncNow();
      expect(linuxCollisionDiag.syncState).toBe("conflict");
      expect(linuxCollisionDiag.lastError).toBeTruthy();

      // macOS APFS file is NEVER overwritten by the colliding Linux file!
      const macVerifySafe = await macosPeer.syncNow();
      expect(macVerifySafe.syncState).toBe("idle");
      expect(macVerifySafe.trackedFileCount).toBe(4);
      expect(await readHostVaultText(macosPeer.vaultDir, "Docs/Readme.md")).toBe(
        "# Canonical Docs Readme\n",
      );

      // Clean up offending files on Linux ext4 -> Linux recovers to idle cleanly
      await removeLinuxContainerVaultFile(linuxDockerPeer, "Docs/readme.md");
      await removeLinuxContainerVaultFile(linuxDockerPeer, "Docs/Bad?Name:Windows.md");
      const linuxRecoveredDiag = await linuxDockerPeer.syncNow();
      expect(linuxRecoveredDiag.syncState).toBe("idle");
      expect(linuxRecoveredDiag.lastError).toBeNull();

      // 3. Mid-session device revocation
      await Promise.all([
        macosPeer.waitForDiagnostics((d) => d.wsConnected && d.syncState === "idle"),
        linuxDockerPeer.waitForDiagnostics((d) => d.wsConnected && d.syncState === "idle"),
      ]);
      const blobsBeforeRevoke = backend.inspector
        ? (await backend.inspector.listVaultBlobs(session.vaultId)).length
        : null;

      await revokeVaultDevice({
        serverUrl: backend.macosServerUrl,
        vaultId: session.vaultId,
        authToken: session.bootstrapSecret,
        targetDeviceId: session.linuxDeviceId,
      });

      const linuxRevokedDiag = await linuxDockerPeer.waitForDiagnostics(
        (d) => d.syncState === "revoked" && !d.wsConnected,
        { label: "Linux peer revoked & WebSocket closed" },
      );
      expect(linuxRevokedDiag.syncState).toBe("revoked");
      expect(linuxRevokedDiag.wsConnected).toBe(false);

      // Subsequent Linux edit is rejected without uploading to R2 or reaching macOS
      await linuxDockerPeer.vaultCreateModify(
        "Notes/PostRevokeRejected.md",
        "Must never upload after device_revoked\n",
      );
      const linuxAfterEdit = await linuxDockerPeer.syncNow();
      expect(linuxAfterEdit.syncState).toBe("revoked");
      expect(linuxAfterEdit.wsConnected).toBe(false);

      if (backend.inspector && blobsBeforeRevoke !== null) {
        const blobsAfterRevokeEdit = await backend.inspector.listVaultBlobs(session.vaultId);
        expect(blobsAfterRevokeEdit).toHaveLength(blobsBeforeRevoke);
      }

      // macOS remains healthy, connected, and uncorrupted
      await macosPeer.vaultCreateModify("Notes/PostRevokeMacHealthy.md", "# macOS still active\n");
      const macPostRevoke = await macosPeer.syncNow();
      expect(macPostRevoke.syncState).toBe("idle");
      expect(macPostRevoke.wsConnected).toBe(true);
      expect(macPostRevoke.trackedFileCount).toBe(5);
      expect(await doesHostVaultFileExist(macosPeer.vaultDir, "Notes/PostRevokeRejected.md")).toBe(
        false,
      );
      expect(await readLinuxContainerVaultText(linuxDockerPeer, "Docs/Readme.md")).toBe(
        "# Canonical Docs Readme\n",
      );
    });
  });
});
