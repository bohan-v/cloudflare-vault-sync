import { randomUUID } from "node:crypto";
import { BACKUP_ARCHIVE_MAGIC, utf8Decode, utf8Encode } from "@ocs/sync-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  clearHostVaultUserFiles,
  DualObsidianQaCluster,
  ensureLinuxObsidianImage,
  enrollAndPairClusterPeers,
  findPlaintextLeakInBytes,
  listHostVaultFiles,
  normalizeStagingServerUrl,
  readHostVaultBytes,
  readHostVaultText,
  resolveQaTarget,
  sha256HexOfBytes,
  waitForHostVaultFileBytes,
} from "../../src/index.js";

function makeDiagramBytes(length = 4_096): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  for (let i = 8; i < length; i += 1) {
    out[i] = (i * 37 + 19) & 0xff;
  }
  return out;
}

describe.skipIf(resolveQaTarget(process.env.QA_TARGET) === "staging")(
  "Wave 3B — Bulk-Delete Circuit Breaker, Version History Restore & Standalone Offline Backup",
  () => {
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
        vaultId: `vault-w3b-safety-${randomUUID().slice(0, 12)}`,
      });
    });

    afterAll(async () => {
      if (cluster) {
        await cluster.close();
        cluster = null;
      }
    });

    it("gates mass deletions via bulk_delete_paused until approved, lists soft-deleted files, and restores deleted notes across both peers", async () => {
      if (!cluster?.faultProxy) throw new Error("Cluster with faultProxy failed to start");

      await cluster.runSuite("wave-3b-bulk-delete-and-soft-restore", async (activeCluster) => {
        const { macosPeer, linuxDockerPeer, backend, faultProxy } = activeCluster;
        if (!faultProxy) throw new Error("Missing faultProxy");
        await enrollAndPairClusterPeers({ backend, macosPeer, linuxDockerPeer });

        for (let i = 1; i <= 5; i += 1) {
          await macosPeer.vaultCreateModify(
            `Guard/Note-${i}.md`,
            `# Guarded Note ${i}\nBody payload for note ${i}.\n`,
          );
        }
        const seeded = await macosPeer.syncNow();
        expect(seeded.syncState).toBe("idle");
        expect(seeded.trackedFileCount).toBe(5);

        await linuxDockerPeer.waitForDiagnostics(
          (d) => d.trackedFileCount === 5 && d.syncState === "idle",
          { label: "Linux pulled 5 guarded notes" },
        );

        // Configure bulk-delete threshold (minFiles: 3, minFraction: 0.5) on BOTH peers
        await Promise.all([
          linuxDockerPeer.configureBulkDeleteThreshold({ minFiles: 3, minFraction: 0.5 }),
          macosPeer.configureBulkDeleteThreshold({ minFiles: 3, minFraction: 0.5 }),
        ]);

        // Delete 4 of 5 notes on Linux and trigger sync -> outbound bulk-delete guard pauses Linux!
        for (let i = 1; i <= 4; i += 1) {
          await linuxDockerPeer.vaultDelete(`Guard/Note-${i}.md`);
        }
        const linuxPaused = await linuxDockerPeer.syncNow();
        expect(linuxPaused.syncState).toBe("bulk_delete_paused");
        expect(linuxPaused.pendingBulkDeleteCount).toBe(4);
        expect(await listHostVaultFiles(macosPeer.vaultDir)).toHaveLength(5);

        // Hold macOS offline while Linux approves its 4 deletes so macOS pulls the batch of 4 tombstones at once and trips INBOUND bulk-delete guard!
        faultProxy.setPeerOffline("macos", true);
        await macosPeer.waitForDiagnostics((d) => !d.wsConnected, {
          label: "macOS offline for batch pull",
        });

        const linuxApproved = await linuxDockerPeer.approvePendingBulkDelete();
        expect(linuxApproved.syncState).toBe("idle");
        expect(linuxApproved.pendingBulkDeleteCount).toBe(0);
        expect(linuxApproved.trackedFileCount).toBe(1);

        faultProxy.setPeerOffline("macos", false);
        const macInboundPaused = await macosPeer.syncNow();
        expect(macInboundPaused.syncState).toBe("bulk_delete_paused");
        expect(macInboundPaused.pendingBulkDeleteCount).toBe(4);
        // Verify macOS STILL has all 5 files untouched on disk prior to explicit approval!
        expect(await listHostVaultFiles(macosPeer.vaultDir)).toHaveLength(5);

        // Approve inbound bulk delete on macOS -> applies approved deletions cleanly
        const macApproved = await macosPeer.approvePendingBulkDelete();
        expect(macApproved.syncState).toBe("idle");
        expect(macApproved.pendingBulkDeleteCount).toBe(0);
        expect(macApproved.trackedFileCount).toBe(1);
        expect(await listHostVaultFiles(macosPeer.vaultDir)).toEqual(["Guard/Note-5.md"]);

        // Query soft-deleted files from macOS and restore Note-2.md across both peers!
        const deletedEntries = await macosPeer.listDeletedFiles();
        expect(deletedEntries.map((d) => d.normalizedPath).sort()).toEqual([
          "Guard/Note-1.md",
          "Guard/Note-2.md",
          "Guard/Note-3.md",
          "Guard/Note-4.md",
        ]);

        const note2Tombstone = deletedEntries.find((d) => d.normalizedPath === "Guard/Note-2.md");
        if (!note2Tombstone) throw new Error("Missing Guard/Note-2.md in listDeletedFiles()");

        const restoredOutcome = await macosPeer.restoreRevision({
          fileId: note2Tombstone.fileId,
          fileRev: note2Tombstone.fileRev,
        });
        expect(restoredOutcome.targetPath).toBe("Guard/Note-2.md");
        expect(restoredOutcome.diagnostics.syncState).toBe("idle");
        expect(restoredOutcome.diagnostics.trackedFileCount).toBe(2);

        const expectedNote2 = "# Guarded Note 2\nBody payload for note 2.\n";
        expect(await readHostVaultText(macosPeer.vaultDir, "Guard/Note-2.md")).toBe(expectedNote2);
        await waitForHostVaultFileBytes(linuxDockerPeer.vaultDir, "Guard/Note-2.md", expectedNote2);
        await linuxDockerPeer.waitForDiagnostics(
          (d) => d.trackedFileCount === 2 && d.syncState === "idle",
          { label: "Linux received restored soft-deleted Guard/Note-2.md" },
        );
      });
    });

    it("queries 3-revision decrypted history, restores v1 across peers, and restores a passphrase OCSBAK01 backup 100% offline while rejecting corruption", async () => {
      if (!cluster?.faultProxy) throw new Error("Cluster with faultProxy failed to start");

      await cluster.runSuite("wave-3b-history-and-offline-backup", async (activeCluster) => {
        const { macosPeer, linuxDockerPeer, faultProxy } = activeCluster;
        if (!faultProxy) throw new Error("Missing faultProxy");

        const baselineFiles = await listHostVaultFiles(macosPeer.vaultDir);
        const expectedTotalFiles = baselineFiles.length + 2;

        const v1Text = "# Architecture History v1 — original genesis specification\n";
        const v2Text = "# Architecture History v2 — interim revision\n";
        const v3Text = "# Architecture History v3 — latest head revision\n";
        const diagramBytes = makeDiagramBytes(4_096);

        await macosPeer.vaultCreateModify("History/Spec.md", v1Text);
        await macosPeer.vaultCreateModify("History/diagram.png", diagramBytes);
        await macosPeer.syncNow();

        await macosPeer.vaultCreateModify("History/Spec.md", v2Text);
        await macosPeer.syncNow();

        await macosPeer.vaultCreateModify("History/Spec.md", v3Text);
        await macosPeer.syncNow();

        const history = await macosPeer.listFileHistory("History/Spec.md");
        expect(history.map((e) => e.fileRev)).toEqual([3, 2, 1]);
        expect(
          history.every((e) => e.normalizedPath === "History/Spec.md" && e.op === "upsert"),
        ).toBe(true);
        const expectedHistoryShas = await Promise.all(
          [v3Text, v2Text, v1Text].map((t) => sha256HexOfBytes(utf8Encode(t))),
        );
        expect(history.map((e) => e.plainSha256)).toEqual(expectedHistoryShas);
        expect(history.map((e) => e.plainSize)).toEqual(
          [v3Text, v2Text, v1Text].map((t) => utf8Encode(t).byteLength),
        );

        // Restore v1 via restoreRevision() and verify v1 bytes propagate across BOTH peers!
        const specFileId = history[0]!.fileId;
        const rev1Restored = await macosPeer.restoreRevision({ fileId: specFileId, fileRev: 1 });
        expect(rev1Restored.restoredFromRev).toBe(1);
        expect(await readHostVaultText(macosPeer.vaultDir, "History/Spec.md")).toBe(v1Text);

        await waitForHostVaultFileBytes(linuxDockerPeer.vaultDir, "History/Spec.md", v1Text);
        await waitForHostVaultFileBytes(
          linuxDockerPeer.vaultDir,
          "History/diagram.png",
          diagramBytes,
        );
        await linuxDockerPeer.waitForDiagnostics(
          (d) =>
            d.lastSyncedSeq >= rev1Restored.diagnostics.lastSyncedSeq &&
            d.trackedFileCount === expectedTotalFiles &&
            d.syncState === "idle",
          { label: "Linux converged after v1 history restore" },
        );

        // Export passphrase-protected OCSBAK01 backup archive on macOS
        const passphrase = "ocs-wave3b-offline-passphrase-key";
        const archiveBytes = await macosPeer.exportBackupArchive({ passphrase });
        expect(utf8Decode(archiveBytes.subarray(0, 8))).toBe(BACKUP_ARCHIVE_MAGIC);
        expect(
          findPlaintextLeakInBytes(archiveBytes, [
            "History/Spec.md",
            "original genesis specification",
            "Guarded Note 2",
          ]),
        ).toBeNull();

        // Cut network on BOTH peers, switch Linux to a clean unpaired vaultId, and wipe Linux files!
        faultProxy.setPeerOffline("macos", true);
        faultProxy.setPeerOffline("linux-docker", true);
        await linuxDockerPeer.updateSettings({
          vaultId: `vault-offline-clean-${randomUUID().slice(0, 8)}`,
        });
        await clearHostVaultUserFiles(linuxDockerPeer.vaultDir);
        expect(await listHostVaultFiles(linuxDockerPeer.vaultDir)).toEqual([]);

        // 1-byte-corrupted archive MUST throw an integrity error without writing any files!
        const corruptedArchive = new Uint8Array(archiveBytes);
        const flipIdx = corruptedArchive.byteLength - 9;
        corruptedArchive[flipIdx] = (corruptedArchive[flipIdx] ?? 0) ^ 0xff;
        await expect(
          linuxDockerPeer.restoreBackupArchive(corruptedArchive, { passphrase }),
        ).rejects.toThrow();
        expect(await listHostVaultFiles(linuxDockerPeer.vaultDir)).toEqual([]);

        // Wrong passphrase MUST also reject without writing any files!
        await expect(
          linuxDockerPeer.restoreBackupArchive(archiveBytes, { passphrase: "wrong-passphrase" }),
        ).rejects.toThrow();
        expect(await listHostVaultFiles(linuxDockerPeer.vaultDir)).toEqual([]);

        // Restore valid archive WHILE COMPLETELY OFFLINE using only the passphrase!
        expect(faultProxy.isPeerOffline("linux-docker")).toBe(true);
        const restoreSummary = await linuxDockerPeer.restoreBackupArchive(archiveBytes, {
          passphrase,
        });
        expect(restoreSummary).toEqual({ restoredFiles: expectedTotalFiles });

        const macFiles = await listHostVaultFiles(macosPeer.vaultDir);
        const linuxFiles = await listHostVaultFiles(linuxDockerPeer.vaultDir);
        expect(linuxFiles).toEqual(macFiles);
        expect(linuxFiles).toEqual([
          "Guard/Note-2.md",
          "Guard/Note-5.md",
          "History/Spec.md",
          "History/diagram.png",
        ]);

        for (const relPath of macFiles) {
          const [macRaw, linuxRaw] = await Promise.all([
            readHostVaultBytes(macosPeer.vaultDir, relPath),
            readHostVaultBytes(linuxDockerPeer.vaultDir, relPath),
          ]);
          expect(await sha256HexOfBytes(linuxRaw)).toBe(await sha256HexOfBytes(macRaw));
        }
      });
    });
  },
);
