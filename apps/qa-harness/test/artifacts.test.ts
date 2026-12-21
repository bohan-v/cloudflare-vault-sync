import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_HANDSHAKE_CAPABILITIES, PROTOCOL_VERSION } from "@ocs/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectFailureArtifacts,
  type ObsidianPeerHandle,
  type PeerDiagnosticsSnapshot,
  SafetyFenceViolationError,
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

function stubSyncVaultMethods(getDiag: () => Promise<PeerDiagnosticsSnapshot>) {
  return {
    pairDevice: () => getDiag(),
    syncNow: () => getDiag(),
    updateSettings: () => getDiag(),
    updateSelectiveCheckout: () => getDiag(),
    disableSyncPlugin: async () => undefined,
    enableSyncPlugin: () => getDiag(),
    reloadPlugin: () => getDiag(),
    readIndexedDbState: async () => null,
    waitForDiagnostics: () => getDiag(),
    configureBulkDeleteThreshold: () => getDiag(),
    approvePendingBulkDelete: () => getDiag(),
    listFileHistory: async () => [],
    listDeletedFiles: async () => [],
    restoreRevision: async () => ({
      fileId: "file_mock",
      restoredFromRev: 1,
      targetPath: "Mock.md",
      plainSha256: "0".repeat(64),
      plainSize: 0,
      diagnostics: await getDiag(),
    }),
    exportBackupArchive: async () => new Uint8Array(0),
    restoreBackupArchive: async () => ({ restoredFiles: 0 }),
    vaultCreateModify: async () => undefined,
    vaultRename: async () => undefined,
    vaultDelete: async () => undefined,
    vaultListFiles: async () => [] as readonly string[],
    vaultReadBinary: async () => new Uint8Array(0),
  };
}

function createHealthyMockPeer(): ObsidianPeerHandle {
  const diag: PeerDiagnosticsSnapshot = {
    pluginId: "cloudflare-vault-sync",
    pluginVersion: "0.1.0",
    protocolVersion: PROTOCOL_VERSION,
    connectionState: "ready",
    serverUrl: "http://127.0.0.1:8787",
    vaultId: "vault-artifacts",
    secretBackend: "qa-profile",
    lastHandshake: {
      compatible: true,
      negotiatedProtocolVersion: 1,
      serverCapabilities: [...DEFAULT_HANDSHAKE_CAPABILITIES],
      minClientFormatVersion: 1,
      vaultReady: true,
    },
    lastError: null,
    enrolledDeviceId: "dev_macos_mock",
    syncState: "idle",
    requiredClientFormatVersion: null,
    lastSyncedSeq: 2,
    trackedFileCount: 2,
    wsConnected: true,
    journalDepth: 0,
    preservedConflictCount: 0,
    pendingBulkDeleteCount: 0,
  };
  return {
    kind: "macos",
    deviceLabel: "Mock macOS Peer",
    cdpPort: 9333,
    userDataDir: "/tmp/qa/macos-user-data",
    vaultDir: "/tmp/qa/macos-vault",
    getDiagnostics: async () => diag,
    probeConnection: async () => diag,
    ...stubSyncVaultMethods(async () => diag),
    captureScreenshot: async (filePath) => {
      await writeFile(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    },
    getStdout: async () => "macos stdout line\n",
    getStderr: async () => "macos stderr line\n",
    getConsoleLogs: () => ["[info] vault loaded"],
    isRunning: async () => true,
    close: async () => undefined,
  };
}

function createCrashedMockPeer(): ObsidianPeerHandle {
  const rejectCdp = async (): Promise<PeerDiagnosticsSnapshot> => {
    throw new Error("CDP target closed");
  };
  return {
    kind: "linux-docker",
    deviceLabel: "Crashed Linux Peer",
    cdpPort: 9444,
    userDataDir: "/tmp/qa/linux-user-data",
    vaultDir: "/tmp/qa/linux-vault",
    getDiagnostics: rejectCdp,
    probeConnection: rejectCdp,
    ...stubSyncVaultMethods(rejectCdp),
    captureScreenshot: async () => {
      throw new Error("Renderer crashed");
    },
    getStdout: async () => "linux container boot\n",
    getStderr: async () => "fatal X11 error\n",
    getConsoleLogs: () => ["[pageerror] boom"],
    isRunning: async () => false,
    close: async () => undefined,
  };
}

describe("artifacts", () => {
  it("writes logs, diagnostics, screenshots, and warnings on failure without masking errors", async () => {
    const fakeRepo = await makeTempDir("ocs-artifacts-repo-");
    const fixedDate = new Date("2026-12-20T04:00:00.000Z");

    const bundle = await collectFailureArtifacts({
      suiteName: "Smoke Gate #0",
      error: new Error("Expected handshake compatible=true"),
      target: "local",
      vaultId: "vault-artifacts",
      peers: [createHealthyMockPeer(), createCrashedMockPeer()],
      repoRoot: fakeRepo,
      now: fixedDate,
    });

    expect(bundle.artifactDir).toContain(path.join(".qa-runs", "artifacts", "smoke-gate-0-"));
    expect(bundle.files).toEqual(
      expect.arrayContaining([
        "macos-stdout.log",
        "macos-stderr.log",
        "macos-cdp-console.log",
        "macos-diagnostics.json",
        "macos-screenshot.png",
        "linux-docker-stdout.log",
        "linux-docker-stderr.log",
        "linux-docker-cdp-console.log",
        "summary.json",
      ]),
    );

    const summary = JSON.parse(await readFile(bundle.summaryPath, "utf8")) as {
      suiteName: string;
      vaultId: string;
      error: { message: string };
      peers: Array<{ kind: string; warnings: string[]; diagnosticsFile: string | null }>;
    };
    expect(summary.suiteName).toBe("Smoke Gate #0");
    expect(summary.vaultId).toBe("vault-artifacts");
    expect(summary.error.message).toContain("Expected handshake compatible=true");
    expect(summary.peers[0]?.warnings).toEqual([]);
    expect(summary.peers[1]?.diagnosticsFile).toBeNull();
    expect(summary.peers[1]?.warnings).toHaveLength(2);

    // Rejects writing failure artifacts into personal $HOME/Documents paths
    const fakeHome = await makeTempDir("ocs-artifacts-home-");
    await expect(
      collectFailureArtifacts({
        suiteName: "Unsafe Suite",
        error: new Error("fail"),
        target: "local",
        vaultId: "vault-unsafe",
        peers: [],
        repoRoot: path.join(fakeHome, "Documents", "personal-repo"),
        homeDir: fakeHome,
        hostEnv: {},
      }),
    ).rejects.toThrow(SafetyFenceViolationError);
  });
});
