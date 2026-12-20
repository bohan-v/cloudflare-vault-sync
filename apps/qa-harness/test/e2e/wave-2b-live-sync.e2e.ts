import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  doesHostVaultFileExist,
  DualObsidianQaCluster,
  ensureLinuxObsidianImage,
  enrollAndPairClusterPeers,
  listHostVaultFiles,
  normalizeStagingServerUrl,
  readHostVaultText,
  resolveQaTarget,
  waitForHostVaultFileAbsent,
  waitForHostVaultFileBytes,
  writeHostVaultFile,
  writeLinuxContainerVaultFile,
} from "../../src/index.js";

describe("Wave 2B — Bidirectional & Near-Real-Time Live Sync (macOS APFS ↔ Linux Docker)", () => {
  let cluster: DualObsidianQaCluster | null = null;

  beforeAll(async () => {
    const target = resolveQaTarget(process.env.QA_TARGET);
    if (target === "staging") {
      normalizeStagingServerUrl(process.env.QA_STAGING_URL);
    }
    await ensureLinuxObsidianImage();
    cluster = await DualObsidianQaCluster.start({
      target,
      vaultId: `vault-w2b-live-${randomUUID().slice(0, 12)}`,
    });
  });

  afterAll(async () => {
    if (cluster) {
      await cluster.close();
      cluster = null;
    }
  });

  it("pushes live Markdown creates, edits, renames, and deletes bidirectionally via watcher + debounce + hibernated WS without manual syncNow()", async () => {
    if (!cluster) throw new Error("Cluster failed to start");

    await cluster.runSuite("wave-2b-live-sync", async (activeCluster) => {
      const { macosPeer, linuxDockerPeer, backend } = activeCluster;
      const session = await enrollAndPairClusterPeers({
        backend,
        macosPeer,
        linuxDockerPeer,
      });

      expect(session.macosDiagnostics.wsConnected).toBe(true);
      expect(session.macosDiagnostics.syncState).toBe("idle");
      expect(session.linuxDiagnostics.wsConnected).toBe(true);
      expect(session.linuxDiagnostics.syncState).toBe("idle");

      // 1a. macOS app.vault create/modify -> automatic live push to Linux WITHOUT manual syncNow()
      const macAppNoteV1 = "# Live Note from macOS app.vault\nInitial body v1\n";
      await macosPeer.vaultCreateModify("Notes/LiveFromMac.md", macAppNoteV1);
      // Excluded local metadata files must never cross peers
      await writeHostVaultFile(macosPeer.vaultDir, ".DS_Store", "macos-finder-metadata");
      await writeHostVaultFile(
        macosPeer.vaultDir,
        ".obsidian/workspace-local-test.json",
        '{"localOnly":true}',
      );

      await waitForHostVaultFileBytes(
        linuxDockerPeer.vaultDir,
        "Notes/LiveFromMac.md",
        macAppNoteV1,
        { timeoutMs: 20_000 },
      );

      // 1b. Standalone external disk write on macOS APFS (no app.vault call) -> watcher + live WS push to Linux!
      const macDiskNoteV1 = "# External APFS File\nDetected by macOS FSEvents watcher v1\n";
      await writeHostVaultFile(macosPeer.vaultDir, "Notes/ExternalMacDisk.md", macDiskNoteV1);
      await waitForHostVaultFileBytes(
        linuxDockerPeer.vaultDir,
        "Notes/ExternalMacDisk.md",
        macDiskNoteV1,
        { timeoutMs: 20_000 },
      );

      expect(await doesHostVaultFileExist(linuxDockerPeer.vaultDir, ".DS_Store")).toBe(false);
      expect(
        await doesHostVaultFileExist(
          linuxDockerPeer.vaultDir,
          ".obsidian/workspace-local-test.json",
        ),
      ).toBe(false);

      // 1c. Modify note on macOS without syncNow() -> arrives live on Linux
      const macAppNoteV2 = "# Live Note from macOS app.vault\nUpdated live body v2\n";
      await macosPeer.vaultCreateModify("Notes/LiveFromMac.md", macAppNoteV2);
      await waitForHostVaultFileBytes(
        linuxDockerPeer.vaultDir,
        "Notes/LiveFromMac.md",
        macAppNoteV2,
        { timeoutMs: 20_000 },
      );

      // 2a. Standalone external disk write inside Linux container (no app.vault call) -> inotify + live WS push to macOS!
      const linuxDiskNote = "# External Linux Disk Note\nDetected by Linux inotify watcher\n";
      await writeLinuxContainerVaultFile(linuxDockerPeer, "Linux/Ephemeral.md", linuxDiskNote);
      await writeLinuxContainerVaultFile(linuxDockerPeer, ".DS_Store", "linux-ignored-ds-store");
      await waitForHostVaultFileBytes(macosPeer.vaultDir, "Linux/Ephemeral.md", linuxDiskNote, {
        timeoutMs: 20_000,
      });
      expect(await readHostVaultText(macosPeer.vaultDir, ".DS_Store")).toBe(
        "macos-finder-metadata",
      );

      // 2b. Linux -> macOS live edit, rename/move, and delete via app.vault WITHOUT manual syncNow()
      const linuxEditedDiskNote = "# External APFS File\nEdited on Linux Docker peer v2\n";
      await linuxDockerPeer.vaultCreateModify("Notes/ExternalMacDisk.md", linuxEditedDiskNote);
      await linuxDockerPeer.vaultRename("Notes/LiveFromMac.md", "Archive/MovedByLinux.md");
      await linuxDockerPeer.vaultDelete("Linux/Ephemeral.md");

      await waitForHostVaultFileBytes(
        macosPeer.vaultDir,
        "Notes/ExternalMacDisk.md",
        linuxEditedDiskNote,
        { timeoutMs: 20_000 },
      );
      await waitForHostVaultFileBytes(macosPeer.vaultDir, "Archive/MovedByLinux.md", macAppNoteV2, {
        timeoutMs: 20_000,
      });
      await waitForHostVaultFileAbsent(macosPeer.vaultDir, "Notes/LiveFromMac.md", {
        timeoutMs: 20_000,
      });
      await waitForHostVaultFileAbsent(macosPeer.vaultDir, "Linux/Ephemeral.md", {
        timeoutMs: 20_000,
      });

      const [finalMac, finalLinux] = await Promise.all([
        macosPeer.waitForDiagnostics((d) => d.trackedFileCount === 2 && d.syncState === "idle", {
          label: "final macOS trackedFileCount===2",
        }),
        linuxDockerPeer.waitForDiagnostics(
          (d) => d.trackedFileCount === 2 && d.syncState === "idle",
          { label: "final Linux trackedFileCount===2" },
        ),
      ]);
      expect(finalMac.lastSyncedSeq).toBe(finalLinux.lastSyncedSeq);
      expect(await listHostVaultFiles(macosPeer.vaultDir)).toEqual([
        "Archive/MovedByLinux.md",
        "Notes/ExternalMacDisk.md",
      ]);
      expect(await listHostVaultFiles(linuxDockerPeer.vaultDir)).toEqual([
        "Archive/MovedByLinux.md",
        "Notes/ExternalMacDisk.md",
      ]);
    });
  });
});
