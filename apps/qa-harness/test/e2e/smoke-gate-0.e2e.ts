import { access, readFile, rm } from "node:fs/promises";
import { PROTOCOL_VERSION } from "@ocs/protocol";
import { beforeAll, describe, expect, it } from "vitest";
import {
  doesDockerContainerExist,
  DualObsidianQaCluster,
  ensureLinuxObsidianImage,
  isProcessAlive,
  normalizeStagingServerUrl,
  resolveQaTarget,
} from "../../src/index.js";

describe("Smoke Gate #0 — Dual-Obsidian macOS + Linux Docker E2E", () => {
  beforeAll(async () => {
    const target = resolveQaTarget(process.env.QA_TARGET);
    if (target === "staging") {
      normalizeStagingServerUrl(process.env.QA_STAGING_URL);
    }
    await ensureLinuxObsidianImage();
  });

  it("boots macOS + Linux Docker Obsidian, verifies qa-profile + /v1/handshake readiness, captures failure artifacts, and tears down cleanly", async () => {
    const target = resolveQaTarget(process.env.QA_TARGET);
    const cluster = await DualObsidianQaCluster.start({ target });

    const macosPid = cluster.macosPeer.pid;
    const linuxContainerName = cluster.linuxDockerPeer.containerName;
    const ephemeralRunDir = cluster.runRoot.runDir;
    let capturedArtifactDir = "";

    try {
      await cluster.runSuite("smoke-gate-0", async () => {
        expect(macosPid).toBeGreaterThan(0);
        expect(isProcessAlive(macosPid)).toBe(true);
        expect(await doesDockerContainerExist(linuxContainerName)).toBe(true);

        const [macosDiag, linuxDiag] = await Promise.all([
          cluster.macosPeer.probeConnection(),
          cluster.linuxDockerPeer.probeConnection(),
        ]);

        for (const diag of [macosDiag, linuxDiag]) {
          expect(diag.pluginId).toBe("cloudflare-vault-sync");
          expect(diag.protocolVersion).toBe(PROTOCOL_VERSION);
          expect(diag.vaultId).toBe(cluster.vaultId);
          expect(diag.secretBackend).toBe("qa-profile");
          expect(diag.connectionState).toBe("ready");
          expect(diag.lastError).toBeNull();
          expect(diag.lastHandshake).toMatchObject({
            compatible: true,
            negotiatedProtocolVersion: PROTOCOL_VERSION,
            vaultReady: true,
          });
        }
      });

      // Verify live failure artifact capture when an assertion inside runSuite fails
      let caughtSimulatedFailure = false;
      try {
        await cluster.runSuite("smoke-gate-0-artifact-probe", async () => {
          throw new Error("Simulated assertion failure for artifact verification");
        });
      } catch (err) {
        caughtSimulatedFailure = true;
        expect(err).toBeInstanceOf(Error);
      }
      expect(caughtSimulatedFailure).toBe(true);

      const capturedBundle = cluster.getLastFailureArtifacts();
      expect(capturedBundle).not.toBeNull();
      if (capturedBundle) {
        capturedArtifactDir = capturedBundle.artifactDir;
        expect(capturedBundle.files).toEqual(
          expect.arrayContaining([
            "macos-stdout.log",
            "macos-stderr.log",
            "macos-diagnostics.json",
            "macos-screenshot.png",
            "linux-docker-stdout.log",
            "linux-docker-stderr.log",
            "linux-docker-diagnostics.json",
            "linux-docker-screenshot.png",
            "summary.json",
          ]),
        );
        const macosArtifactDiag = JSON.parse(
          await readFile(`${capturedBundle.artifactDir}/macos-diagnostics.json`, "utf8"),
        ) as { connectionState: string; secretBackend: string };
        expect(macosArtifactDiag).toMatchObject({
          connectionState: "ready",
          secretBackend: "qa-profile",
        });
      }
    } finally {
      await cluster.close();
      if (capturedArtifactDir) {
        await rm(capturedArtifactDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    // Verify clean teardown: macOS PID exited, Docker container removed, runDir deleted
    expect(isProcessAlive(macosPid)).toBe(false);
    expect(await doesDockerContainerExist(linuxContainerName)).toBe(false);
    await expect(access(ephemeralRunDir)).rejects.toThrow();
  });
});
