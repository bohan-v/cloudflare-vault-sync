import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DualObsidianQaCluster,
  ensureLinuxObsidianImage,
  enrollAndPairClusterPeers,
  listHostVaultFiles,
  normalizeStagingServerUrl,
  readHostVaultBytes,
  readHostVaultText,
  resolveQaTarget,
  sha256HexOfBytes,
} from "../../src/index.js";

function makeDeterministicBinary(seed: number, length: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i += 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    out[i] = state & 0xff;
  }
  return out;
}

async function assertExactCrossPeerVaultParity(
  macosVaultDir: string,
  linuxVaultDir: string,
): Promise<readonly string[]> {
  const [macFiles, linuxFiles] = await Promise.all([
    listHostVaultFiles(macosVaultDir),
    listHostVaultFiles(linuxVaultDir),
  ]);
  expect(macFiles).toEqual(linuxFiles);
  for (const relPath of macFiles) {
    const [macBytes, linuxBytes] = await Promise.all([
      readHostVaultBytes(macosVaultDir, relPath),
      readHostVaultBytes(linuxVaultDir, relPath),
    ]);
    expect(macBytes.byteLength).toBe(linuxBytes.byteLength);
    expect(await sha256HexOfBytes(macBytes)).toBe(await sha256HexOfBytes(linuxBytes));
  }
  return macFiles;
}

describe.skipIf(resolveQaTarget(process.env.QA_TARGET) === "staging")(
  "Wave 3B — Offline Editing, Automatic Catch-Up & Concurrent Conflict Preservation",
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
        vaultId: `vault-w3b-offline-${randomUUID().slice(0, 12)}`,
      });
    });

    afterAll(async () => {
      if (cluster) {
        await cluster.close();
        cluster = null;
      }
    });

    it("queues Markdown & binary creates/edits/renames in IndexedDB while offline and automatically catches up on reconnect", async () => {
      if (!cluster?.faultProxy) throw new Error("Cluster with faultProxy failed to start");

      await cluster.runSuite("wave-3b-offline-catchup", async (activeCluster) => {
        const { macosPeer, linuxDockerPeer, backend, faultProxy } = activeCluster;
        if (!faultProxy) throw new Error("Missing faultProxy");

        await enrollAndPairClusterPeers({ backend, macosPeer, linuxDockerPeer });

        const baseAttachment = makeDeterministicBinary(0x1001, 2_048);
        await macosPeer.vaultCreateModify("Shared/Roadmap.md", "# Roadmap v1\n");
        await macosPeer.vaultCreateModify("Shared/Legacy.md", "# Legacy v1\n");
        await macosPeer.vaultCreateModify("Shared/LinuxNote.md", "# LinuxNote v1\n");
        await macosPeer.vaultCreateModify("Shared/LinuxMoveMe.md", "# LinuxMoveMe v1\n");
        await macosPeer.vaultCreateModify("Shared/Spec.md", "# Spec v1 baseline\n");
        await macosPeer.vaultCreateModify("Shared/Same.md", "# Same v1 baseline\n");
        await macosPeer.vaultCreateModify("Shared/KeepAlive.md", "# KeepAlive v1 baseline\n");
        await macosPeer.vaultCreateModify("Assets/base.bin", baseAttachment);

        const macInitial = await macosPeer.syncNow();
        expect(macInitial.syncState).toBe("idle");
        expect(macInitial.trackedFileCount).toBe(8);

        await linuxDockerPeer.waitForDiagnostics(
          (d) =>
            d.lastSyncedSeq >= macInitial.lastSyncedSeq &&
            d.trackedFileCount === 8 &&
            d.syncState === "idle",
          { label: "Linux synced 8 baseline files" },
        );

        // Cut network on BOTH macOS and Linux via faultProxy
        faultProxy.setPeerOffline("macos", true);
        faultProxy.setPeerOffline("linux-docker", true);
        await Promise.all([
          macosPeer.waitForDiagnostics((d) => !d.wsConnected, { label: "macOS WS cut" }),
          linuxDockerPeer.waitForDiagnostics((d) => !d.wsConnected, { label: "Linux WS cut" }),
        ]);

        // Create, modify, and rename Markdown notes & binary attachments on BOTH OSes while offline
        const macOfflinePng = makeDeterministicBinary(0x2002, 4_096);
        const linuxOfflineBin = makeDeterministicBinary(0x3003, 3_072);

        await macosPeer.vaultCreateModify("Offline/MacCreated.md", "# Created offline on macOS\n");
        await macosPeer.vaultCreateModify("Shared/Roadmap.md", "# Roadmap v2 edited offline\n");
        await macosPeer.vaultRename("Shared/Legacy.md", "Offline/MacRenamed.md");
        await macosPeer.vaultCreateModify("Assets/mac-offline.png", macOfflinePng);

        await linuxDockerPeer.vaultCreateModify(
          "Offline/LinuxCreated.md",
          "# Created offline on Linux\n",
        );
        await linuxDockerPeer.vaultCreateModify(
          "Shared/LinuxNote.md",
          "# LinuxNote v2 edited offline on Linux\n",
        );
        await linuxDockerPeer.vaultRename("Shared/LinuxMoveMe.md", "Offline/LinuxRenamed.md");
        await linuxDockerPeer.vaultCreateModify("Assets/linux-offline.bin", linuxOfflineBin);

        const [macOfflineDiag, linuxOfflineDiag] = await Promise.all([
          macosPeer.syncNow(),
          linuxDockerPeer.syncNow(),
        ]);
        expect(macOfflineDiag.syncState).toBe("offline");
        expect(macOfflineDiag.journalDepth).toBeGreaterThan(0);
        expect(linuxOfflineDiag.syncState).toBe("offline");
        expect(linuxOfflineDiag.journalDepth).toBeGreaterThan(0);

        // Restore network WITHOUT calling syncNow() -> verify automatic scheduler + WS catch-up!
        faultProxy.setPeerOffline("macos", false);
        faultProxy.setPeerOffline("linux-docker", false);

        // 8 baseline + 2 new macOS files + 2 new Linux files (modifies/renames keep count) = 12 total files
        const [macCaughtUp, linuxCaughtUp] = await Promise.all([
          macosPeer.waitForDiagnostics(
            (d) =>
              d.wsConnected &&
              d.syncState === "idle" &&
              d.journalDepth === 0 &&
              d.trackedFileCount === 12,
            { label: "macOS automatic offline catch-up", timeoutMs: 30_000 },
          ),
          linuxDockerPeer.waitForDiagnostics(
            (d) =>
              d.wsConnected &&
              d.syncState === "idle" &&
              d.journalDepth === 0 &&
              d.trackedFileCount === 12,
            { label: "Linux automatic offline catch-up", timeoutMs: 30_000 },
          ),
        ]);
        expect(macCaughtUp.lastSyncedSeq).toBe(linuxCaughtUp.lastSyncedSeq);

        const convergedFiles = await assertExactCrossPeerVaultParity(
          macosPeer.vaultDir,
          linuxDockerPeer.vaultDir,
        );
        expect(convergedFiles).toContain("Offline/MacCreated.md");
        expect(convergedFiles).toContain("Offline/MacRenamed.md");
        expect(convergedFiles).toContain("Offline/LinuxCreated.md");
        expect(convergedFiles).toContain("Offline/LinuxRenamed.md");
        expect(convergedFiles).not.toContain("Shared/Legacy.md");
        expect(convergedFiles).not.toContain("Shared/LinuxMoveMe.md");
        expect(await readHostVaultText(macosPeer.vaultDir, "Shared/LinuxNote.md")).toBe(
          "# LinuxNote v2 edited offline on Linux\n",
        );
      });
    });

    it("preserves concurrent divergent Markdown & binary edits, fast-forwards identical edits without noise, and protects edited files against concurrent delete", async () => {
      if (!cluster?.faultProxy) throw new Error("Cluster with faultProxy failed to start");

      await cluster.runSuite("wave-3b-concurrent-conflicts", async (activeCluster) => {
        const { macosPeer, linuxDockerPeer, faultProxy } = activeCluster;
        if (!faultProxy) throw new Error("Missing faultProxy");

        faultProxy.setPeerOffline("macos", true);
        faultProxy.setPeerOffline("linux-docker", true);
        await Promise.all([
          macosPeer.waitForDiagnostics((d) => !d.wsConnected, { label: "macOS isolated" }),
          linuxDockerPeer.waitForDiagnostics((d) => !d.wsConnected, { label: "Linux isolated" }),
        ]);

        const macSpecV2 = "# Spec — macOS divergent branch content\n";
        const linuxSpecV2 = "# Spec — Linux divergent branch content\n";
        const identicalSameV2 =
          "# Same — byte-identical edit made offline on both macOS and Linux\n";
        const keepAliveMacEdit =
          "# KeepAlive — edited on macOS while concurrently deleted on Linux\n";
        const macBinV2 = makeDeterministicBinary(0xaaaa_1111, 2_560);
        const linuxBinV2 = makeDeterministicBinary(0xbbbb_2222, 2_560);

        // Apply concurrent isolated edits on macOS and Linux
        await macosPeer.vaultCreateModify("Shared/Spec.md", macSpecV2);
        await macosPeer.vaultCreateModify("Assets/base.bin", macBinV2);
        await macosPeer.vaultCreateModify("Shared/Same.md", identicalSameV2);
        await macosPeer.vaultCreateModify("Shared/KeepAlive.md", keepAliveMacEdit);

        await linuxDockerPeer.vaultCreateModify("Shared/Spec.md", linuxSpecV2);
        await linuxDockerPeer.vaultCreateModify("Assets/base.bin", linuxBinV2);
        await linuxDockerPeer.vaultCreateModify("Shared/Same.md", identicalSameV2);
        await linuxDockerPeer.vaultDelete("Shared/KeepAlive.md");

        const [macIsoDiag, linuxIsoDiag] = await Promise.all([
          macosPeer.syncNow(),
          linuxDockerPeer.syncNow(),
        ]);
        expect(macIsoDiag.syncState).toBe("offline");
        expect(linuxIsoDiag.syncState).toBe("offline");

        // Reconnect both peers and converge
        faultProxy.setPeerOffline("macos", false);
        faultProxy.setPeerOffline("linux-docker", false);

        await macosPeer.syncNow();
        await linuxDockerPeer.syncNow();
        await macosPeer.syncNow();

        // Expected total files: 12 prior + 1 Spec conflict copy + 1 base.bin conflict copy = 14!
        const [macFinal, linuxFinal] = await Promise.all([
          macosPeer.waitForDiagnostics(
            (d) =>
              d.syncState === "idle" &&
              d.journalDepth === 0 &&
              d.trackedFileCount === 14 &&
              d.wsConnected,
            { label: "macOS converged 14 files after conflict preservation", timeoutMs: 30_000 },
          ),
          linuxDockerPeer.waitForDiagnostics(
            (d) =>
              d.syncState === "idle" &&
              d.journalDepth === 0 &&
              d.trackedFileCount === 14 &&
              d.wsConnected,
            { label: "Linux converged 14 files after conflict preservation", timeoutMs: 30_000 },
          ),
        ]);
        expect(macFinal.lastSyncedSeq).toBe(linuxFinal.lastSyncedSeq);
        expect(
          macFinal.preservedConflictCount + linuxFinal.preservedConflictCount,
        ).toBeGreaterThanOrEqual(3);

        const allFiles = await assertExactCrossPeerVaultParity(
          macosPeer.vaultDir,
          linuxDockerPeer.vaultDir,
        );

        // 1. Identical concurrent edit fast-forwarded with ZERO conflict copies
        expect(allFiles.filter((p) => p.startsWith("Shared/Same (Conflict "))).toEqual([]);
        expect(await readHostVaultText(macosPeer.vaultDir, "Shared/Same.md")).toBe(identicalSameV2);

        // 2. Concurrent divergent Markdown edit preserved BOTH versions across BOTH OSes
        const specConflictFiles = allFiles.filter((p) => p.startsWith("Shared/Spec (Conflict "));
        expect(specConflictFiles).toHaveLength(1);
        const specConflictPath = specConflictFiles[0]!;
        expect(specConflictPath).toMatch(
          /^Shared\/Spec \(Conflict \d{4}-\d{2}-\d{2} \d{6} [A-Za-z0-9-]+\)\.md$/,
        );
        const specVersionsOnMac = new Set([
          await readHostVaultText(macosPeer.vaultDir, "Shared/Spec.md"),
          await readHostVaultText(macosPeer.vaultDir, specConflictPath),
        ]);
        expect(specVersionsOnMac).toEqual(new Set([macSpecV2, linuxSpecV2]));

        // 3. Concurrent divergent binary attachment edit preserved BOTH versions across BOTH OSes
        const binConflictFiles = allFiles.filter((p) => p.startsWith("Assets/base (Conflict "));
        expect(binConflictFiles).toHaveLength(1);
        const binConflictPath = binConflictFiles[0]!;
        const [expectedMacBinSha, expectedLinuxBinSha] = await Promise.all([
          sha256HexOfBytes(macBinV2),
          sha256HexOfBytes(linuxBinV2),
        ]);
        const actualBinShas = new Set([
          await sha256HexOfBytes(await readHostVaultBytes(macosPeer.vaultDir, "Assets/base.bin")),
          await sha256HexOfBytes(await readHostVaultBytes(macosPeer.vaultDir, binConflictPath)),
        ]);
        expect(actualBinShas).toEqual(new Set([expectedMacBinSha, expectedLinuxBinSha]));

        // 4. Modify-vs-delete preserved edited content without silent loss
        expect(await readHostVaultText(macosPeer.vaultDir, "Shared/KeepAlive.md")).toBe(
          keepAliveMacEdit,
        );
        expect(await readHostVaultText(linuxDockerPeer.vaultDir, "Shared/KeepAlive.md")).toBe(
          keepAliveMacEdit,
        );
      });
    });
  },
);
