import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import {
  CLIENT_FORMAT_VERSION_HEADER,
  parsePullChangesResponse,
  parseRunRetentionGcResponse,
} from "@ocs/protocol";
import { SYNC_STATE_SCHEMA_VERSION, updateVaultFormatRequirement } from "@ocs/sync-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildCompatBundleSuite,
  type CompatBundleSuite,
  createQaRunRoot,
  doesHostVaultFileExist,
  DualObsidianQaCluster,
  ensureLinuxObsidianImage,
  enrollAndPairClusterPeers,
  hotSwapPeerPluginBundle,
  listHostVaultFiles,
  normalizeStagingServerUrl,
  type PersistentLocalBackend,
  type QaRunRoot,
  readHostVaultBytes,
  readHostVaultText,
  readQaPeerSecret,
  resolveBootstrapEnrollmentSecret,
  resolveQaTarget,
  sha256HexOfBytes,
  startPersistentLocalBackend,
  waitForHostVaultFileBytes,
} from "../../src/index.js";

function makeDeterministicBytes(seed: number, length: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i += 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    out[i] = (state >>> 8) & 0xff;
  }
  return out;
}

async function assertExactVaultParity(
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
  "Wave 4B — Mixed-Version Rolling Upgrade, Server Rollback, SafePauseUpgradeRequired & Compaction Catch-Up",
  () => {
    let runRoot: QaRunRoot | null = null;
    let compatBundles: CompatBundleSuite | null = null;
    let persistentBackend: PersistentLocalBackend | null = null;
    let cluster: DualObsidianQaCluster | null = null;

    beforeAll(async () => {
      const target = resolveQaTarget(process.env.QA_TARGET);
      if (target === "staging") {
        normalizeStagingServerUrl(process.env.QA_STAGING_URL);
      }
      await ensureLinuxObsidianImage();
      runRoot = await createQaRunRoot();
      try {
        compatBundles = await buildCompatBundleSuite({
          workDir: path.join(runRoot.runDir, "compat-bundles"),
          repoRoot: runRoot.repoRoot,
        });
        if (target === "local") {
          persistentBackend = await startPersistentLocalBackend({
            workDir: runRoot.runDir,
            runDir: runRoot.runDir,
            repoRoot: runRoot.repoRoot,
            initialVersion: "vN-1",
            workerBundles: {
              workerVnMinus1: compatBundles.workerVnMinus1,
              workerVn: compatBundles.workerVn,
            },
          });
        }
        cluster = await DualObsidianQaCluster.start({
          target,
          runRoot,
          ...(persistentBackend ? { backend: persistentBackend } : {}),
          pluginDistDir: compatBundles.pluginVnMinus1.distDir,
          enableFaultProxy: true,
          vaultId: `vault-w4b-upgrade-${randomUUID().slice(0, 10)}`,
        });
      } catch (err) {
        if (persistentBackend) await persistentBackend.close().catch(() => undefined);
        await rm(runRoot.runDir, { recursive: true, force: true }).catch(() => undefined);
        throw err;
      }
    });

    afterAll(async () => {
      try {
        if (cluster) {
          await cluster.close();
          cluster = null;
        }
      } finally {
        try {
          if (persistentBackend) {
            await persistentBackend.close();
            persistentBackend = null;
          }
        } finally {
          if (runRoot) {
            await rm(runRoot.runDir, { recursive: true, force: true }).catch(() => undefined);
            runRoot = null;
          }
        }
      }
    });

    async function ensureClusterUpgradedAndEnrolled(activeCluster: DualObsidianQaCluster) {
      if (persistentBackend && persistentBackend.getActiveWorkerVersion() !== "vN") {
        await persistentBackend.restartWithWorkerBundle("vN");
      }
      if (compatBundles && runRoot) {
        for (const peer of [activeCluster.macosPeer, activeCluster.linuxDockerPeer]) {
          if ((await peer.getDiagnostics()).pluginVersion !== "0.2.0") {
            await hotSwapPeerPluginBundle({
              peer,
              pluginDistDir: compatBundles.pluginVn.distDir,
              runDir: runRoot.runDir,
            });
          }
        }
      }
      const [macDiag, linuxDiag] = await Promise.all([
        activeCluster.macosPeer.getDiagnostics(),
        activeCluster.linuxDockerPeer.getDiagnostics(),
      ]);
      if (!macDiag.enrolledDeviceId || !linuxDiag.enrolledDeviceId) {
        await enrollAndPairClusterPeers({
          backend: activeCluster.backend,
          macosPeer: activeCluster.macosPeer,
          linuxDockerPeer: activeCluster.linuxDockerPeer,
        });
      }
    }

    it("executes vN-1 -> vN rolling upgrade, mixed-version sync, vN -> vN-1 server rollback, and non-destructive IndexedDB + SQLite migrations", async () => {
      if (!cluster?.faultProxy || !compatBundles || !runRoot) {
        throw new Error("Upgrade cluster failed to initialize");
      }
      const bundles = compatBundles;
      const activeRunRoot = runRoot;

      await cluster.runSuite("wave-4b-rolling-upgrade-and-rollback", async (activeCluster) => {
        const { macosPeer, linuxDockerPeer, backend, vaultId } = activeCluster;

        // 1. Both peers start on Plugin vN-1 (0.1.0); local backend starts on Server vN-1 (SQLite v1)
        const [macInitDiag, linuxInitDiag] = await Promise.all([
          macosPeer.getDiagnostics(),
          linuxDockerPeer.getDiagnostics(),
        ]);
        expect(macInitDiag.pluginVersion).toBe("0.1.0");
        expect(linuxInitDiag.pluginVersion).toBe("0.1.0");

        const session = await enrollAndPairClusterPeers({
          backend,
          macosPeer,
          linuxDockerPeer,
        });

        if (persistentBackend) {
          const sqlV1 = await persistentBackend.inspectVaultSqlSchema(vaultId);
          expect(sqlV1.schemaVersion).toBe(1);
          expect(sqlV1.hasCompactedThroughSeqColumn).toBe(false);
          expect(sqlV1.appliedMigrationVersions).toEqual([]);
        }

        const genesisV1 = "# Genesis v1 — written on vN-1 client & vN-1 server\n";
        const initialBin = makeDeterministicBytes(0x4b01, 3_072);
        await macosPeer.vaultCreateModify("Upgrade/Genesis.md", genesisV1);
        await macosPeer.vaultCreateModify("Upgrade/attachment.bin", initialBin);
        const macV1Synced = await macosPeer.syncNow();
        expect(macV1Synced.syncState).toBe("idle");
        expect(macV1Synced.trackedFileCount).toBe(2);

        await waitForHostVaultFileBytes(
          linuxDockerPeer.vaultDir,
          "Upgrade/attachment.bin",
          initialBin,
        );
        await linuxDockerPeer.waitForDiagnostics(
          (d) => d.trackedFileCount === 2 && d.syncState === "idle",
          { label: "Linux vN-1 synced initial 2 files" },
        );

        // Confirm macOS & Linux persisted genuine v1 IndexedDB state (no stateSchemaVersion / deferredRemoteRecords)
        const macIdbBeforeUpgrade = await macosPeer.readIndexedDbState(vaultId);
        expect(macIdbBeforeUpgrade).not.toBeNull();
        expect(macIdbBeforeUpgrade?.stateSchemaVersion).toBeUndefined();
        expect(macIdbBeforeUpgrade?.deferredRemoteRecords).toBeUndefined();
        expect(macIdbBeforeUpgrade?.lastSyncedSeq).toBe(2);

        // 2. Upgrade Server vN-1 -> Server vN in-place on persisted DO SQLite + R2, and hot-upgrade macOS to Plugin vN (0.2.0)!
        const fixedPort = persistentBackend?.port ?? null;
        if (persistentBackend) {
          await persistentBackend.restartWithWorkerBundle("vN");
          expect(persistentBackend.port).toBe(fixedPort);
          expect(persistentBackend.getActiveWorkerVersion()).toBe("vN");
        }

        const macAfterHotSwap = await hotSwapPeerPluginBundle({
          peer: macosPeer,
          pluginDistDir: bundles.pluginVn.distDir,
          runDir: activeRunRoot.runDir,
        });
        expect(macAfterHotSwap.pluginVersion).toBe("0.2.0");
        expect((await linuxDockerPeer.getDiagnostics()).pluginVersion).toBe("0.1.0");

        const [macReadyVn, linuxProbedVnMinus1] = await Promise.all([
          macosPeer.waitForDiagnostics(
            (d) =>
              d.pluginVersion === "0.2.0" &&
              d.enrolledDeviceId === session.macosDeviceId &&
              d.syncState === "idle" &&
              d.wsConnected,
            { label: "macOS Plugin vN active after hot-swap", timeoutMs: 25_000 },
          ),
          linuxDockerPeer.probeConnection(),
        ]);
        expect(linuxProbedVnMinus1.connectionState).toBe("ready");
        const macProbedVn = await macosPeer.probeConnection();
        expect(macProbedVn.connectionState).toBe("ready");
        if (macProbedVn.lastHandshake?.compatible) {
          expect(macProbedVn.lastHandshake.serverCapabilities).toContain("selective-checkout-v1");
        }
        expect(macReadyVn.trackedFileCount).toBe(2);

        if (persistentBackend) {
          const sqlV2 = await persistentBackend.inspectVaultSqlSchema(vaultId);
          expect(sqlV2.schemaVersion).toBe(2);
          expect(sqlV2.hasCompactedThroughSeqColumn).toBe(true);
          expect(sqlV2.appliedMigrationVersions).toEqual([1, 2]);
          expect(sqlV2.lastVaultSeq).toBeGreaterThanOrEqual(2);
        }

        // 3. Verify live bidirectional sync between macOS (Plugin vN) <-> Linux (Plugin vN-1)
        const genesisV2FromVnMac = "# Genesis v2 — updated by macOS Plugin vN (0.2.0)\n";
        const noteFromVnMinus1Linux =
          "# Legacy Linux note — pushed from Plugin vN-1 (0.1.0) to Server vN\n";
        await macosPeer.vaultCreateModify("Upgrade/Genesis.md", genesisV2FromVnMac);
        await macosPeer.syncNow();

        await linuxDockerPeer.vaultCreateModify(
          "Upgrade/FromLinuxVnMinus1.md",
          noteFromVnMinus1Linux,
        );
        await linuxDockerPeer.syncNow();
        await macosPeer.syncNow();
        await linuxDockerPeer.syncNow();

        await Promise.all([
          waitForHostVaultFileBytes(
            linuxDockerPeer.vaultDir,
            "Upgrade/Genesis.md",
            genesisV2FromVnMac,
          ),
          waitForHostVaultFileBytes(
            macosPeer.vaultDir,
            "Upgrade/FromLinuxVnMinus1.md",
            noteFromVnMinus1Linux,
          ),
        ]);

        // Confirm macOS's Chromium IndexedDB record migrated non-destructively to stateSchemaVersion: 2!
        const macIdbAfterUpgrade = await macosPeer.readIndexedDbState(vaultId);
        expect(macIdbAfterUpgrade?.stateSchemaVersion).toBe(SYNC_STATE_SCHEMA_VERSION);
        expect(macIdbAfterUpgrade?.deferredRemoteRecords).toEqual({});

        // 4. Roll Server vN back to Server vN-1 on the same persisted storage (within minClientFormatVersion === 1),
        //    verify bidirectional sync continues with zero data loss, then return to Server vN & upgrade Linux to Plugin vN!
        if (persistentBackend) {
          await persistentBackend.restartWithWorkerBundle("vN-1");
          expect(persistentBackend.port).toBe(fixedPort);
          expect(persistentBackend.getActiveWorkerVersion()).toBe("vN-1");
        }

        const rollbackMacBody = "# Synced during Server vN -> vN-1 rollback window from macOS\n";
        const rollbackLinuxBody = "# Synced during Server vN -> vN-1 rollback window from Linux\n";
        await macosPeer.vaultCreateModify("Upgrade/RollbackMac.md", rollbackMacBody);
        await macosPeer.syncNow();
        await linuxDockerPeer.vaultCreateModify("Upgrade/RollbackLinux.md", rollbackLinuxBody);
        await linuxDockerPeer.syncNow();
        await macosPeer.syncNow();
        await linuxDockerPeer.syncNow();

        await assertExactVaultParity(macosPeer.vaultDir, linuxDockerPeer.vaultDir);
        expect(await readHostVaultText(linuxDockerPeer.vaultDir, "Upgrade/RollbackMac.md")).toBe(
          rollbackMacBody,
        );
        expect(await readHostVaultText(macosPeer.vaultDir, "Upgrade/RollbackLinux.md")).toBe(
          rollbackLinuxBody,
        );

        // Return backend to Server vN and hot-upgrade Linux Docker Obsidian to Plugin vN (0.2.0)
        if (persistentBackend) {
          await persistentBackend.restartWithWorkerBundle("vN");
          expect(persistentBackend.getActiveWorkerVersion()).toBe("vN");
        }

        const linuxAfterHotSwap = await hotSwapPeerPluginBundle({
          peer: linuxDockerPeer,
          pluginDistDir: bundles.pluginVn.distDir,
          runDir: activeRunRoot.runDir,
        });
        expect(linuxAfterHotSwap.pluginVersion).toBe("0.2.0");

        await linuxDockerPeer.syncNow();
        await linuxDockerPeer.waitForDiagnostics(
          (d) => d.pluginVersion === "0.2.0" && d.syncState === "idle" && d.trackedFileCount === 5,
          {
            label: "Linux upgraded to Plugin vN (0.2.0) with all 5 files intact",
            timeoutMs: 25_000,
          },
        );
        const linuxIdbAfterUpgrade = await linuxDockerPeer.readIndexedDbState(vaultId);
        expect(linuxIdbAfterUpgrade?.stateSchemaVersion).toBe(SYNC_STATE_SCHEMA_VERSION);
      });
    });

    it("halts outdated clients in SafePauseUpgradeRequired (HTTP 426 & WS 4426), preserves SafeLocalEdit.md + IndexedDB journal untouched, and resumes after format upgrade", async () => {
      if (!cluster?.faultProxy) throw new Error("Upgrade cluster failed to initialize");

      await cluster.runSuite("wave-4b-safe-pause-upgrade-required", async (activeCluster) => {
        await ensureClusterUpgradedAndEnrolled(activeCluster);
        const { macosPeer, linuxDockerPeer, backend, faultProxy, vaultId } = activeCluster;
        if (!faultProxy) throw new Error("Missing faultProxy");
        const bootstrapSecret = resolveBootstrapEnrollmentSecret(backend);

        // Prepare macOS at qaClientFormatVersion = 2 while Linux remains on clientFormatVersion = 1
        await macosPeer.updateSettings({ qaClientFormatVersion: 2 });

        // 1. Isolate Linux (format v1) offline so it queues uncommitted SafeLocalEdit.md in IndexedDB journal
        faultProxy.setPeerOffline("linux-docker", true);
        await linuxDockerPeer.waitForDiagnostics((d) => !d.wsConnected, {
          label: "Linux offline before SafeLocalEdit.md",
        });

        const safeLocalBody =
          "# SafeLocalEdit — uncommitted local edit preserved untouched across SafePauseUpgradeRequired!\n";
        await linuxDockerPeer.vaultCreateModify("SafeLocalEdit.md", safeLocalBody);
        const linuxOfflineWithJournal = await linuxDockerPeer.syncNow();
        expect(linuxOfflineWithJournal.syncState).toBe("offline");
        expect(linuxOfflineWithJournal.journalDepth).toBe(1);

        // Enact POST /v1/vaults/:vaultId/format-requirement ({ minClientFormatVersion: 2 }) via bootstrap admin auth
        const fmtUpdated = await updateVaultFormatRequirement({
          serverUrl: backend.macosServerUrl,
          vaultId,
          authToken: bootstrapSecret,
          minClientFormatVersion: 2,
        });
        expect(fmtUpdated.minClientFormatVersion).toBe(2);

        // Reconnect Linux -> hits 426 client_upgrade_required, halts in upgrade_required, preserves file & IDB journal!
        faultProxy.setPeerOffline("linux-docker", false);
        const linuxPaused = await linuxDockerPeer.syncNow();
        const linuxConfirmedPaused = await linuxDockerPeer.waitForDiagnostics(
          (d) =>
            d.syncState === "upgrade_required" &&
            d.requiredClientFormatVersion === 2 &&
            !d.wsConnected &&
            d.connectionState === "incompatible",
          { label: "Linux entered SafePauseUpgradeRequired (requiredClientFormatVersion=2)" },
        );
        expect(linuxPaused.journalDepth).toBe(1);
        expect(linuxConfirmedPaused.journalDepth).toBe(1);
        expect(await readHostVaultText(linuxDockerPeer.vaultDir, "SafeLocalEdit.md")).toBe(
          safeLocalBody,
        );
        expect(await doesHostVaultFileExist(macosPeer.vaultDir, "SafeLocalEdit.md")).toBe(false);

        const pausedIdb = await linuxDockerPeer.readIndexedDbState(vaultId);
        const pendingEntries = (pausedIdb?.pendingJournalEntries ?? []) as Array<{ path?: string }>;
        expect(pendingEntries).toHaveLength(1);
        expect(pendingEntries[0]?.path).toBe("SafeLocalEdit.md");

        // Reload Linux STILL on format v1 -> startup handshake keeps SafePauseUpgradeRequired & preserves journal!
        await linuxDockerPeer.reloadPlugin();
        const afterReloadStillV1 = await linuxDockerPeer.waitForDiagnostics(
          (d) =>
            d.syncState === "upgrade_required" &&
            d.requiredClientFormatVersion === 2 &&
            d.journalDepth === 1,
          { label: "Linux startup handshake held SafePauseUpgradeRequired on v1" },
        );
        expect(afterReloadStillV1.wsConnected).toBe(false);
        expect(await readHostVaultText(linuxDockerPeer.vaultDir, "SafeLocalEdit.md")).toBe(
          safeLocalBody,
        );

        // 2. Upgrade Linux to clientFormatVersion = 2 -> SafeLocalEdit.md replays and syncs cleanly to macOS!
        await linuxDockerPeer.updateSettings({ qaClientFormatVersion: 2 });
        const linuxProbedV2 = await linuxDockerPeer.probeConnection();
        expect(linuxProbedV2.connectionState).toBe("ready");
        const linuxResumed = await linuxDockerPeer.syncNow();
        expect(linuxResumed.syncState).toBe("idle");
        expect(linuxResumed.requiredClientFormatVersion).toBeNull();
        expect(linuxResumed.journalDepth).toBe(0);

        await macosPeer.syncNow();
        await waitForHostVaultFileBytes(macosPeer.vaultDir, "SafeLocalEdit.md", safeLocalBody);

        // 3. Also verify active WebSocket immediate 4426 close mid-session when raising minClientFormatVersion 2 -> 3!
        await linuxDockerPeer.waitForDiagnostics((d) => d.wsConnected && d.syncState === "idle", {
          label: "Linux WS connected at format v2",
        });
        await macosPeer.updateSettings({ qaClientFormatVersion: 3 });
        await macosPeer.syncNow();
        await updateVaultFormatRequirement({
          serverUrl: backend.macosServerUrl,
          vaultId,
          authToken: bootstrapSecret,
          minClientFormatVersion: 3,
        });

        await linuxDockerPeer.waitForDiagnostics(
          (d) =>
            d.syncState === "upgrade_required" &&
            d.requiredClientFormatVersion === 3 &&
            !d.wsConnected &&
            d.connectionState === "incompatible",
          { label: "Linux live WebSocket closed with 4426 into upgrade_required (v3)" },
        );

        await linuxDockerPeer.updateSettings({ qaClientFormatVersion: 3 });
        await linuxDockerPeer.probeConnection();
        const linuxAtV3 = await linuxDockerPeer.syncNow();
        expect(linuxAtV3.syncState).toBe("idle");
        await Promise.all([
          macosPeer.waitForDiagnostics((d) => d.wsConnected && d.syncState === "idle", {
            label: "macOS WS connected at format v3",
          }),
          linuxDockerPeer.waitForDiagnostics((d) => d.wsConnected && d.syncState === "idle", {
            label: "Linux WS connected at format v3",
          }),
        ]);
      });
    });

    it("reconciles a long-offline peer across history compaction (compactedThroughSeq > lastSyncedSeq) via lossless head_snapshot catch-up", async () => {
      if (!cluster?.faultProxy) throw new Error("Upgrade cluster failed to initialize");

      await cluster.runSuite("wave-4b-long-offline-compaction-catchup", async (activeCluster) => {
        await ensureClusterUpgradedAndEnrolled(activeCluster);
        const { macosPeer, linuxDockerPeer, backend, faultProxy, vaultId } = activeCluster;
        if (!faultProxy) throw new Error("Missing faultProxy");
        const bootstrapSecret = resolveBootstrapEnrollmentSecret(backend);

        // Seed baseline files before isolating Linux offline
        await macosPeer.vaultCreateModify("Compaction/MultiRev.md", "# MultiRev v1\n");
        await macosPeer.vaultCreateModify(
          "Compaction/PurgedTombstone.md",
          "# Will purge while offline\n",
        );
        await macosPeer.vaultCreateModify("Compaction/RecentDelete.md", "# Will delete recently\n");
        await macosPeer.syncNow();
        await linuxDockerPeer.syncNow();

        const linuxBaseline = await linuxDockerPeer.waitForDiagnostics(
          (d) => d.syncState === "idle" && d.journalDepth === 0,
          { label: "Linux baseline synced before long offline window" },
        );
        const staleLastSyncedSeq = linuxBaseline.lastSyncedSeq;

        // 1. Isolate Linux offline and queue both an offline edit and a brand-new offline note
        faultProxy.setPeerOffline("linux-docker", true);
        await linuxDockerPeer.waitForDiagnostics((d) => !d.wsConnected, {
          label: "Linux isolated for long-offline compaction test",
        });

        const offlineEditedSafeBody =
          "# SafeLocalEdit v2 — edited offline on stale Linux across compaction!\n";
        const offlineNewLinuxBody = "# OfflineNewNote — created offline on stale Linux!\n";
        await linuxDockerPeer.vaultCreateModify("SafeLocalEdit.md", offlineEditedSafeBody);
        await linuxDockerPeer.vaultCreateModify("Compaction/OfflineNew.md", offlineNewLinuxBody);
        const staleOfflineDiag = await linuxDockerPeer.syncNow();
        expect(staleOfflineDiag.syncState).toBe("offline");
        expect(staleOfflineDiag.lastSyncedSeq).toBe(staleLastSyncedSeq);
        expect(staleOfflineDiag.journalDepth).toBe(2);

        // 2. While Linux is offline, commit multiple revisions + deletions on online macOS
        await macosPeer.vaultDelete("Compaction/PurgedTombstone.md");
        await macosPeer.syncNow();

        await macosPeer.vaultCreateModify("Compaction/MultiRev.md", "# MultiRev v2 superseded\n");
        await macosPeer.syncNow();

        await macosPeer.vaultCreateModify("Compaction/MultiRev.md", "# MultiRev v3 superseded\n");
        const macAtV3 = await macosPeer.syncNow();

        const multiRevFinalHead = "# MultiRev v4 — authoritative head after history compaction!\n";
        await macosPeer.vaultCreateModify("Compaction/MultiRev.md", multiRevFinalHead);
        await macosPeer.syncNow();

        // Backdate revisions <= macAtV3.lastSyncedSeq (> 30 days ago) so retentionDays: 30 compacts them!
        if (persistentBackend) {
          await persistentBackend.backdateVaultRevisions(vaultId, {
            maxVaultSeq: macAtV3.lastSyncedSeq,
            daysAgo: 45,
          });
        }

        // Also commit a recent tombstone (< 30 days old) on macOS
        await macosPeer.vaultDelete("Compaction/RecentDelete.md");
        await macosPeer.syncNow();

        // 3. Run POST /v1/vaults/:vaultId/maintenance/gc ({ compactSupersededRevisions: true, retentionDays: 30 })
        const retentionDays = persistentBackend ? 30 : 0;
        const gcRes = await fetch(
          `${backend.macosServerUrl}/v1/vaults/${encodeURIComponent(vaultId)}/maintenance/gc`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${bootstrapSecret}`,
            },
            body: JSON.stringify({ compactSupersededRevisions: true, retentionDays }),
          },
        );
        expect(gcRes.status).toBe(200);
        const gcBody = parseRunRetentionGcResponse(await gcRes.json());
        expect(gcBody.purgedRevisionCount).toBeGreaterThanOrEqual(3);
        expect(gcBody.compactedThroughSeq).toBeDefined();
        expect(gcBody.compactedThroughSeq ?? 0).toBeGreaterThan(staleLastSyncedSeq);

        // Verify server serves reconcileMode === "head_snapshot" for since=staleLastSyncedSeq
        const linuxToken = await readQaPeerSecret(linuxDockerPeer, "ocs-device-token", vaultId);
        const snapCheckRes = await fetch(
          `${backend.macosServerUrl}/v1/vaults/${encodeURIComponent(vaultId)}/changes?since=${staleLastSyncedSeq}`,
          {
            headers: {
              authorization: `Bearer ${linuxToken}`,
              [CLIENT_FORMAT_VERSION_HEADER]: "3",
            },
          },
        );
        expect(snapCheckRes.status).toBe(200);
        const snapCheck = parsePullChangesResponse(await snapCheckRes.json());
        expect(snapCheck.reconcileMode).toBe("head_snapshot");

        // 4. Reconnect stale Linux peer -> lossless head_snapshot catch-up + journal push converges both OSes!
        faultProxy.setPeerOffline("linux-docker", false);
        await linuxDockerPeer.syncNow();
        await macosPeer.syncNow();
        await linuxDockerPeer.syncNow();

        const [macConverged, linuxConverged] = await Promise.all([
          macosPeer.waitForDiagnostics((d) => d.syncState === "idle" && d.journalDepth === 0, {
            label: "macOS converged after compaction catch-up",
            timeoutMs: 30_000,
          }),
          linuxDockerPeer.waitForDiagnostics(
            (d) => d.syncState === "idle" && d.journalDepth === 0,
            {
              label: "Linux converged via head_snapshot after compaction",
              timeoutMs: 30_000,
            },
          ),
        ]);
        expect(linuxConverged.lastSyncedSeq).toBe(macConverged.lastSyncedSeq);
        expect(linuxConverged.trackedFileCount).toBe(macConverged.trackedFileCount);

        const finalFiles = await assertExactVaultParity(
          macosPeer.vaultDir,
          linuxDockerPeer.vaultDir,
        );
        expect(finalFiles).not.toContain("Compaction/PurgedTombstone.md");
        expect(finalFiles).not.toContain("Compaction/RecentDelete.md");
        expect(finalFiles).toContain("Compaction/OfflineNew.md");
        expect(await readHostVaultText(linuxDockerPeer.vaultDir, "Compaction/MultiRev.md")).toBe(
          multiRevFinalHead,
        );
        expect(await readHostVaultText(macosPeer.vaultDir, "SafeLocalEdit.md")).toBe(
          offlineEditedSafeBody,
        );
        expect(await readHostVaultText(macosPeer.vaultDir, "Compaction/OfflineNew.md")).toBe(
          offlineNewLinuxBody,
        );
      });
    });
  },
);
