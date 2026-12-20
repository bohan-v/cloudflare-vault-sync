import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  crashAndRestartMacosPeer,
  doesDockerContainerExist,
  doesHostVaultFileExist,
  DualObsidianQaCluster,
  ensureLinuxObsidianImage,
  enrollAndPairClusterPeers,
  inspectVaultWireChanges,
  isProcessAlive,
  normalizeStagingServerUrl,
  readQaPeerSecret,
  restartLinuxDockerPeerOnExistingProfile,
  resolveQaTarget,
  sha256HexOfBytes,
  sigkillLinuxDockerPeer,
  waitForHostVaultFileAbsent,
  waitForHostVaultFileBytes,
} from "../../src/index.js";

function buildPayloadBytes(seed: number, length: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  let x = seed >>> 0;
  for (let i = 0; i < length; i += 1) {
    x = (Math.imul(x, 1_103_515_245) + 12_345) >>> 0;
    out[i] = (x >>> 16) & 0xff;
  }
  return out;
}

describe.skipIf(resolveQaTarget(process.env.QA_TARGET) === "staging")(
  "Wave 3B — R2/Quota Fault Injection, Post-Commit Drop Idempotency & SIGKILL Crash Recovery",
  () => {
    let cluster: DualObsidianQaCluster | null = null;
    let linuxDeviceId = "";
    let macosDeviceId = "";

    beforeAll(async () => {
      const target = resolveQaTarget(process.env.QA_TARGET);
      if (target === "staging") {
        normalizeStagingServerUrl(process.env.QA_STAGING_URL);
      }
      await ensureLinuxObsidianImage();
      cluster = await DualObsidianQaCluster.start({
        target,
        enableFaultProxy: true,
        vaultId: `vault-w3b-crash-${randomUUID().slice(0, 12)}`,
      });
    });

    afterAll(async () => {
      if (cluster) {
        await cluster.close();
        cluster = null;
      }
    });

    it("recovers from injected 507/500/429 blob upload faults and replays post-commit socket drops idempotently with zero duplicate revisions", async () => {
      if (!cluster?.faultProxy) throw new Error("Cluster with faultProxy failed to start");

      await cluster.runSuite("wave-3b-faults-and-idempotency", async (activeCluster) => {
        const { macosPeer, linuxDockerPeer, backend, faultProxy } = activeCluster;
        if (!faultProxy) throw new Error("Missing faultProxy");

        const session = await enrollAndPairClusterPeers({
          backend,
          macosPeer,
          linuxDockerPeer,
        });
        macosDeviceId = session.macosDeviceId;
        linuxDeviceId = session.linuxDeviceId;

        // Queue 507 (quota), 500 (internal), and 429 (rate limit) on PUT .../blobs/...
        const quotaRule = faultProxy.injectHttpFailure({
          peer: "macos",
          method: "PUT",
          pathPattern: "/blobs/",
          status: 507,
          errorCode: "storage_quota_exceeded",
          remainingCount: 1,
        });
        const serverRule = faultProxy.injectHttpFailure({
          peer: "macos",
          method: "PUT",
          pathPattern: "/blobs/",
          status: 500,
          errorCode: "internal_error",
          remainingCount: 1,
        });
        const rateLimitRule = faultProxy.injectHttpFailure({
          peer: "macos",
          method: "PUT",
          pathPattern: "/blobs/",
          status: 429,
          errorCode: "rate_limited",
          remainingCount: 1,
        });

        const binAttachment = buildPayloadBytes(0x7788, 3_584);
        await macosPeer.vaultCreateModify("Faults/QuotaAndRetry.md", "# Fault test v1\n");
        await macosPeer.vaultCreateModify("Faults/attachment.bin", binAttachment);

        const err507 = await macosPeer.syncNow();
        expect(err507.syncState).toBe("error");
        expect(err507.lastError).toMatch(/storage_quota_exceeded/i);
        expect(err507.journalDepth).toBeGreaterThanOrEqual(2);
        expect(quotaRule.getTriggeredCount()).toBe(1);

        const err500 = await macosPeer.syncNow();
        expect(err500.syncState).toBe("error");
        expect(err500.journalDepth).toBeGreaterThanOrEqual(2);
        expect(serverRule.getTriggeredCount()).toBe(1);

        const err429 = await macosPeer.syncNow();
        expect(err429.syncState).toBe("error");
        expect(err429.lastError).toMatch(/rate_limited/i);
        expect(err429.journalDepth).toBeGreaterThanOrEqual(2);
        expect(rateLimitRule.getTriggeredCount()).toBe(1);

        // 4th attempt succeeds cleanly and converges to Linux!
        const recovered = await macosPeer.syncNow();
        expect(recovered.syncState).toBe("idle");
        expect(recovered.journalDepth).toBe(0);
        expect(recovered.trackedFileCount).toBe(2);

        await waitForHostVaultFileBytes(
          linuxDockerPeer.vaultDir,
          "Faults/attachment.bin",
          binAttachment,
        );
        await linuxDockerPeer.waitForDiagnostics(
          (d) => d.trackedFileCount === 2 && d.syncState === "idle",
          { label: "Linux pulled 2 files after blob fault recovery" },
        );

        // Inject post-commit socket drop on POST .../revisions -> verify replayed: true & zero duplicate revisions!
        faultProxy.clearRecordedRequests();
        const dropRule = faultProxy.dropResponseAfterUpstreamCommit({
          peer: "macos",
          method: "POST",
          pathPattern: "/revisions",
          remainingCount: 1,
        });

        const updatedV2 = "# Fault test v2 — committed upstream before socket drop!\n";
        await macosPeer.vaultCreateModify("Faults/QuotaAndRetry.md", updatedV2);

        const droppedDiag = await macosPeer.syncNow();
        expect(dropRule.getTriggeredCount()).toBe(1);
        if (droppedDiag.syncState !== "idle" || droppedDiag.journalDepth > 0) {
          expect(droppedDiag.syncState).toBe("offline");
          expect(droppedDiag.journalDepth).toBe(1);
          const replayedDiag = await macosPeer.syncNow();
          expect(replayedDiag.syncState).toBe("idle");
          expect(replayedDiag.journalDepth).toBe(0);
        } else {
          expect(droppedDiag.journalDepth).toBe(0);
        }

        const revisionPosts = faultProxy
          .getRecordedRequests()
          .filter(
            (r) => r.peer === "macos" && r.method === "POST" && r.path.endsWith("/revisions"),
          );
        expect(revisionPosts).toHaveLength(2);
        expect(revisionPosts[0]?.action).toBe("dropped_after_commit");
        expect(revisionPosts[0]?.idempotencyKey).toBeTruthy();
        expect(revisionPosts[1]?.action).toBe("forwarded");
        expect(revisionPosts[1]?.idempotencyKey).toBe(revisionPosts[0]?.idempotencyKey);
        expect(revisionPosts[1]?.upstreamReplayed).toBe(true);

        // Confirm wire /changes has exact 3 revisions (2 initial creates + 1 update — ZERO duplicates!)
        const macToken = await readQaPeerSecret(macosPeer, "ocs-device-token");
        expect(macToken).toMatch(/^ocs_dev_/);
        const wireChanges = await inspectVaultWireChanges({
          serverUrl: backend.macosServerUrl,
          vaultId: session.vaultId,
          deviceToken: macToken ?? "",
        });
        expect(wireChanges.changes).toHaveLength(3);

        await waitForHostVaultFileBytes(
          linuxDockerPeer.vaultDir,
          "Faults/QuotaAndRetry.md",
          updatedV2,
        );
      });
    });

    it("recovers pending IndexedDB journal across mid-sync SIGKILL on Linux Docker Obsidian and persists macOS crash-restart with lsof audit", async () => {
      if (!cluster?.faultProxy) throw new Error("Cluster with faultProxy failed to start");

      await cluster.runSuite("wave-3b-sigkill-crash-recovery", async (activeCluster) => {
        const { backend, faultProxy } = activeCluster;
        if (!faultProxy) throw new Error("Missing faultProxy");

        const originalLinux = activeCluster.linuxDockerPeer;
        const originalLinuxContainer = originalLinux.containerName;

        // Hold outbound POST /revisions from Linux so we can deliver SIGKILL mid-sync while journalDepth > 0!
        const holdGate = faultProxy.holdRequestsMatching({
          peer: "linux-docker",
          method: "POST",
          pathPattern: "/revisions",
        });

        const crashNoteBody = "# Linux note created right before mid-sync SIGKILL\n";
        const crashBinBytes = buildPayloadBytes(0x99aa, 4_096);
        await originalLinux.vaultCreateModify("Crash/LinuxSurvivedSigkill.md", crashNoteBody);
        await originalLinux.vaultCreateModify("Crash/linux-midflight.bin", crashBinBytes);
        await originalLinux.vaultDelete("Faults/attachment.bin");

        const inflightSync = originalLinux.syncNow().catch(() => null);
        await holdGate.waitUntilHeld();

        const midFlightDiag = await originalLinux.getDiagnostics();
        expect(midFlightDiag.journalDepth).toBeGreaterThanOrEqual(2);

        // Deliver hard SIGKILL to Linux Docker Obsidian container mid-flight!
        await sigkillLinuxDockerPeer(originalLinux);
        expect(await doesDockerContainerExist(originalLinuxContainer)).toBe(false);

        // Keep Linux offline briefly while releasing holdGate -> verify killed peer NEVER committed upstream!
        faultProxy.setPeerOffline("linux-docker", true);
        holdGate.release();
        await inflightSync;

        expect(
          await doesHostVaultFileExist(
            activeCluster.macosPeer.vaultDir,
            "Crash/LinuxSurvivedSigkill.md",
          ),
        ).toBe(false);
        expect(
          await doesHostVaultFileExist(activeCluster.macosPeer.vaultDir, "Faults/attachment.bin"),
        ).toBe(true);

        // Relaunch Linux Docker Obsidian on the exact same host-fenced userDataDir + vaultDir while offline
        const restartedLinux = await restartLinuxDockerPeerOnExistingProfile({
          previousPeer: originalLinux,
          runDir: activeCluster.runRoot.runDir,
          cluster: activeCluster,
        });

        const bootDiag = await restartedLinux.waitForDiagnostics(
          (d) => d.enrolledDeviceId === linuxDeviceId && d.journalDepth >= 2,
          {
            label: "restarted Linux loaded persisted Chromium IndexedDB journal",
            timeoutMs: 20_000,
          },
        );
        expect(bootDiag.journalDepth).toBeGreaterThanOrEqual(2);
        expect(bootDiag.lastSyncedSeq).toBeGreaterThanOrEqual(3);

        // Re-enable Linux network -> automatic IndexedDB journal replay converges all creates + deletes to macOS!
        faultProxy.setPeerOffline("linux-docker", false);

        const linuxReplayed = await restartedLinux.waitForDiagnostics(
          (d) =>
            d.wsConnected &&
            d.syncState === "idle" &&
            d.journalDepth === 0 &&
            d.trackedFileCount === 3,
          { label: "restarted Linux drained IndexedDB journal to idle", timeoutMs: 30_000 },
        );
        expect(linuxReplayed.journalDepth).toBe(0);

        const macBinOnMac = await waitForHostVaultFileBytes(
          activeCluster.macosPeer.vaultDir,
          "Crash/linux-midflight.bin",
          crashBinBytes,
        );
        expect(await sha256HexOfBytes(macBinOnMac)).toBe(await sha256HexOfBytes(crashBinBytes));
        await waitForHostVaultFileBytes(
          activeCluster.macosPeer.vaultDir,
          "Crash/LinuxSurvivedSigkill.md",
          crashNoteBody,
        );
        await waitForHostVaultFileAbsent(activeCluster.macosPeer.vaultDir, "Faults/attachment.bin");

        // Also verify SIGKILL crash & restart persistence on the fenced macOS Obsidian peer (re-running lsof audit!)
        const originalMac = activeCluster.macosPeer;
        const originalMacPid = originalMac.pid;
        const restartedMac = await crashAndRestartMacosPeer({
          previousPeer: originalMac,
          runDir: activeCluster.runRoot.runDir,
          cluster: activeCluster,
        });
        expect(isProcessAlive(originalMacPid)).toBe(false);
        expect(restartedMac.pid).not.toBe(originalMacPid);

        const macReadyAfterRestart = await restartedMac.waitForDiagnostics(
          (d) =>
            d.enrolledDeviceId === macosDeviceId &&
            d.wsConnected &&
            d.syncState === "idle" &&
            d.trackedFileCount === 3,
          { label: "restarted macOS Obsidian restored IndexedDB & WS session", timeoutMs: 25_000 },
        );
        expect(macReadyAfterRestart.lastSyncedSeq).toBe(linuxReplayed.lastSyncedSeq);

        const postRestartMacNote = "# Synced from macOS after SIGKILL restart\n";
        await restartedMac.vaultCreateModify("Crash/MacPostRestart.md", postRestartMacNote);
        const macFinal = await restartedMac.syncNow();
        expect(macFinal.syncState).toBe("idle");
        expect(macFinal.trackedFileCount).toBe(4);

        await waitForHostVaultFileBytes(
          restartedLinux.vaultDir,
          "Crash/MacPostRestart.md",
          postRestartMacNote,
        );
        expect(backend.target).toBeDefined();
      });
    });
  },
);
