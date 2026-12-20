import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_HANDSHAKE_CAPABILITIES, PROTOCOL_VERSION } from "@ocs/protocol";
import { decodeVaultMasterKey, listDevices, pairDevice } from "@ocs/sync-core";
import { afterEach, describe, expect, it } from "vitest";
import {
  enrollAndPairClusterPeers,
  generateSharedVaultMasterKeyBase64Url,
  mintVaultPairingCode,
  type ObsidianPeerHandle,
  type PeerDiagnosticsSnapshot,
  parseDiagnosticsPayload,
  QaStagingConfigError,
  readQaPeerSecret,
  resolveBootstrapEnrollmentSecret,
  revokeVaultDevice,
  SYNC_PLUGIN_ID,
  startQaBackendTarget,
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

function createFakeEnrollingPeer(
  kind: "macos" | "linux-docker",
  vaultDir: string,
  serverUrl: string,
  initialVaultId: string,
): ObsidianPeerHandle {
  let vaultId = initialVaultId;
  let enrolledDeviceId: string | null = null;
  let wsConnected = false;

  const currentDiag = (): PeerDiagnosticsSnapshot => ({
    pluginId: SYNC_PLUGIN_ID,
    pluginVersion: "0.1.0",
    protocolVersion: PROTOCOL_VERSION,
    connectionState: "ready",
    serverUrl,
    vaultId,
    secretBackend: "qa-profile",
    lastHandshake: {
      compatible: true,
      negotiatedProtocolVersion: PROTOCOL_VERSION,
      serverCapabilities: [...DEFAULT_HANDSHAKE_CAPABILITIES],
      minClientFormatVersion: 1,
      vaultReady: true,
    },
    lastError: null,
    enrolledDeviceId,
    syncState: "idle",
    requiredClientFormatVersion: null,
    lastSyncedSeq: 0,
    trackedFileCount: 0,
    wsConnected,
    journalDepth: 0,
    preservedConflictCount: 0,
    pendingBulkDeleteCount: 0,
  });

  return {
    kind,
    deviceLabel: `${kind}-fake`,
    cdpPort: 9500,
    userDataDir: `${vaultDir}-user`,
    vaultDir,
    getDiagnostics: async () => currentDiag(),
    probeConnection: async () => currentDiag(),
    pairDevice: async ({ pairingCode, vaultMasterKeyBase64Url }) => {
      const paired = await pairDevice({
        serverUrl,
        vaultId,
        pairingCode,
        deviceLabel: `${kind}-fake`,
        platform: kind === "macos" ? "macos" : "linux",
      });
      enrolledDeviceId = paired.deviceId;
      wsConnected = true;
      const pluginDir = path.join(vaultDir, ".obsidian", "plugins", SYNC_PLUGIN_ID);
      await mkdir(pluginDir, { recursive: true });
      await writeFile(
        path.join(pluginDir, "data.json"),
        JSON.stringify({
          serverUrl,
          vaultId,
          deviceLabel: `${kind}-fake`,
          qaMode: true,
          qaSecrets: {
            "ocs-device-token": paired.deviceToken,
            "ocs-device-id": paired.deviceId,
            "ocs-vault-master-key": vaultMasterKeyBase64Url ?? "",
          },
        }),
        "utf8",
      );
      return currentDiag();
    },
    syncNow: async () => currentDiag(),
    updateSettings: async (patch) => {
      if (patch.vaultId !== undefined) vaultId = patch.vaultId;
      return currentDiag();
    },
    updateSelectiveCheckout: async () => currentDiag(),
    disableSyncPlugin: async () => undefined,
    enableSyncPlugin: async () => currentDiag(),
    reloadPlugin: async () => currentDiag(),
    readIndexedDbState: async () => null,
    waitForDiagnostics: async (pred) => {
      const d = currentDiag();
      if (!pred(d)) throw new Error("Predicate did not match");
      return d;
    },
    configureBulkDeleteThreshold: async () => currentDiag(),
    approvePendingBulkDelete: async () => currentDiag(),
    listFileHistory: async () => [],
    listDeletedFiles: async () => [],
    restoreRevision: async () => ({
      fileId: "file_fake",
      restoredFromRev: 1,
      targetPath: "Fake.md",
      plainSha256: "0".repeat(64),
      plainSize: 0,
      diagnostics: currentDiag(),
    }),
    exportBackupArchive: async () => new Uint8Array(0),
    restoreBackupArchive: async () => ({ restoredFiles: 0 }),
    vaultCreateModify: async () => undefined,
    vaultRename: async () => undefined,
    vaultDelete: async () => undefined,
    vaultListFiles: async () => [],
    vaultReadBinary: async () => new Uint8Array(0),
    captureScreenshot: async () => undefined,
    getStdout: async () => "",
    getStderr: async () => "",
    getConsoleLogs: () => [],
    isRunning: async () => true,
    close: async () => undefined,
  };
}

describe("enrollment-driver & cdp-sync-actions", () => {
  it("validates Wave 2A/2B PeerDiagnosticsSnapshot payloads and rejects malformed snapshots", () => {
    const valid = parseDiagnosticsPayload({
      pluginId: SYNC_PLUGIN_ID,
      pluginVersion: "0.1.0",
      protocolVersion: PROTOCOL_VERSION,
      connectionState: "ready",
      serverUrl: "http://127.0.0.1:8787",
      vaultId: "vault-unit",
      secretBackend: "qa-profile",
      lastHandshake: null,
      lastError: null,
      enrolledDeviceId: "dev_abc123",
      syncState: "idle",
      lastSyncedSeq: 4,
      trackedFileCount: 3,
      wsConnected: true,
      journalDepth: 1,
      preservedConflictCount: 2,
      pendingBulkDeleteCount: 0,
    });
    expect(valid.enrolledDeviceId).toBe("dev_abc123");
    expect(valid.syncState).toBe("idle");
    expect(valid.lastSyncedSeq).toBe(4);
    expect(valid.trackedFileCount).toBe(3);
    expect(valid.wsConnected).toBe(true);
    expect(valid.journalDepth).toBe(1);
    expect(valid.preservedConflictCount).toBe(2);
    expect(valid.pendingBulkDeleteCount).toBe(0);

    const paused = parseDiagnosticsPayload({
      ...valid,
      syncState: "bulk_delete_paused",
      pendingBulkDeleteCount: 12,
    });
    expect(paused.syncState).toBe("bulk_delete_paused");
    expect(paused.pendingBulkDeleteCount).toBe(12);
    expect(paused.requiredClientFormatVersion).toBeNull();

    const upgradePaused = parseDiagnosticsPayload({
      ...valid,
      connectionState: "incompatible",
      syncState: "upgrade_required",
      requiredClientFormatVersion: 2,
      wsConnected: false,
    });
    expect(upgradePaused.syncState).toBe("upgrade_required");
    expect(upgradePaused.requiredClientFormatVersion).toBe(2);

    expect(() =>
      parseDiagnosticsPayload({
        ...valid,
        requiredClientFormatVersion: 0,
      }),
    ).toThrow(/Malformed plugin diagnostics snapshot/);

    expect(() =>
      parseDiagnosticsPayload({
        ...valid,
        syncState: "unknown_state",
      }),
    ).toThrow(/Malformed plugin diagnostics snapshot/);
  });

  it("mints pairing codes, pairs cluster peers with a shared 256-bit VMK, reads qaSecrets, and revokes devices", async () => {
    const workDir = await makeTempDir("ocs-enroll-driver-");
    const macVault = path.join(workDir, "mac-vault");
    const linuxVault = path.join(workDir, "linux-vault");
    await mkdir(macVault, { recursive: true });
    await mkdir(linuxVault, { recursive: true });

    const vmkEncoded = generateSharedVaultMasterKeyBase64Url();
    expect(decodeVaultMasterKey(vmkEncoded).byteLength).toBe(32);

    const backend = await startQaBackendTarget({ target: "local", workDir });
    try {
      const secret = resolveBootstrapEnrollmentSecret(backend, {});
      expect(secret.length).toBeGreaterThan(10);

      const macosPeer = createFakeEnrollingPeer(
        "macos",
        macVault,
        backend.macosServerUrl,
        "vault-init",
      );
      const linuxPeer = createFakeEnrollingPeer(
        "linux-docker",
        linuxVault,
        backend.macosServerUrl,
        "vault-init",
      );

      // Before data.json exists, readQaPeerSecret returns null instead of throwing ENOENT
      expect(await readQaPeerSecret(macosPeer, "ocs-device-token")).toBeNull();

      const session = await enrollAndPairClusterPeers({
        backend,
        macosPeer,
        linuxDockerPeer: linuxPeer,
        vaultId: "vault-enrolled-unit",
        vaultMasterKeyBase64Url: vmkEncoded,
      });

      expect(session.vaultId).toBe("vault-enrolled-unit");
      expect(session.macosDeviceId).toMatch(/^dev_/);
      expect(session.linuxDeviceId).toMatch(/^dev_/);
      expect(session.macosDeviceId).not.toBe(session.linuxDeviceId);

      const macToken = await readQaPeerSecret(macosPeer, "ocs-device-token");
      expect(macToken).toMatch(/^ocs_dev_/);

      // Extra one-time code minting + device revocation
      const extraCode = await mintVaultPairingCode({
        serverUrl: backend.macosServerUrl,
        vaultId: session.vaultId,
        authToken: secret,
        ttlSeconds: 120,
      });
      expect(extraCode.pairingCode).toMatch(/^ocs_pair_/);

      const revoked = await revokeVaultDevice({
        serverUrl: backend.macosServerUrl,
        vaultId: session.vaultId,
        authToken: secret,
        targetDeviceId: session.linuxDeviceId,
      });
      expect(revoked.deviceId).toBe(session.linuxDeviceId);

      const devices = await listDevices({
        serverUrl: backend.macosServerUrl,
        vaultId: session.vaultId,
        deviceToken: macToken ?? "",
      });
      const linuxRecord = devices.devices.find((d) => d.deviceId === session.linuxDeviceId);
      expect(linuxRecord?.revokedAt).not.toBeNull();

      // Missing staging secret throws QaStagingConfigError
      expect(() =>
        resolveBootstrapEnrollmentSecret(
          {
            ...backend,
            target: "staging",
            bootstrapEnrollmentSecret: null,
          },
          {},
        ),
      ).toThrow(QaStagingConfigError);
    } finally {
      await backend.close();
    }
  });
});
