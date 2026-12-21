import "fake-indexeddb/auto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createPairingCode,
  encodeVaultMasterKey,
  generateVaultMasterKey,
  toArrayBufferBytes,
  updateVaultFormatRequirement,
  utf8Encode,
} from "@ocs/sync-core";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import type { App, DataAdapter, ListedFiles, PluginManifest, Stat, Vault } from "obsidian";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildWorker } from "../../worker/scripts/build.mjs";
import manifest from "../manifest.json" with { type: "json" };
import ObsidianCloudSyncPlugin, {
  deriveVaultScopedSecretKeys,
  type WebSocketFactory,
} from "../src/main.js";
import type { Plugin as ShimPlugin } from "./shims/obsidian.js";

const WORKER_NAME = "obsidian-sync-worker";
const BOOTSTRAP_SECRET = "plugin-wave4b-reg-secret";
const pluginManifest = manifest as unknown as PluginManifest;

const noopWsFactory: WebSocketFactory = () => ({
  addEventListener: () => undefined,
  send: () => undefined,
  close: () => undefined,
});

function createInMemoryVaultApp(basePath: string) {
  const files = new Map<string, { bytes: ArrayBuffer; mtime: number; ctime: number }>();
  const folders = new Set<string>([""]);
  const putText = (filePath: string, text: string) => {
    const parts = filePath.split("/");
    let cur = "";
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur = cur ? `${cur}/${parts[i]}` : (parts[i] ?? "");
      if (cur) folders.add(cur);
    }
    const bytes = toArrayBufferBytes(utf8Encode(text));
    const now = Date.now();
    files.set(filePath, {
      bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      mtime: now,
      ctime: now,
    });
  };
  const adapter = {
    getBasePath: () => basePath,
    exists: async (p: string) => files.has(p) || folders.has(p),
    stat: async (p: string): Promise<Stat | null> => {
      const f = files.get(p);
      if (f) return { type: "file", ctime: f.ctime, mtime: f.mtime, size: f.bytes.byteLength };
      return folders.has(p) ? { type: "folder", ctime: 1, mtime: 1, size: 0 } : null;
    },
    list: async (dir: string): Promise<ListedFiles> => {
      const clean = dir.replace(/^\/+|\/+$/g, "");
      const prefix = clean ? `${clean}/` : "";
      return {
        files: [...files.keys()].filter(
          (k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"),
        ),
        folders: [...folders].filter(
          (d) => d !== "" && d.startsWith(prefix) && !d.slice(prefix.length).includes("/"),
        ),
      };
    },
    readBinary: async (p: string) => {
      const f = files.get(p);
      if (!f) throw new Error(`ENOENT: ${p}`);
      return f.bytes.slice(0);
    },
    writeBinary: async (p: string, data: ArrayBuffer) => {
      const now = Date.now();
      files.set(p, { bytes: data.slice(0), mtime: now, ctime: now });
    },
    mkdir: async (p: string) => {
      folders.add(p.replace(/^\/+|\/+$/g, ""));
    },
    remove: async (p: string) => {
      files.delete(p);
    },
    rename: async (oldP: string, newP: string) => {
      const ex = files.get(oldP);
      if (!ex) throw new Error(`ENOENT: ${oldP}`);
      files.delete(oldP);
      files.set(newP, ex);
    },
  } as unknown as DataAdapter;
  const vault = {
    configDir: ".obsidian",
    adapter,
    on: () => ({}),
    offref: () => undefined,
  } as unknown as Vault;
  return { app: { vault } as App, files, putText };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

describe("cloudflare-vault-sync Wave 4B regressions (live WS 4426 format version, qaClientFormatVersion & paired vault switching)", () => {
  let tempDir = "";
  let mf: Miniflare;
  let serverUrl = "";

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "ocs-plugin-w4b-"));
    const { outfile } = await buildWorker({ distDir: tempDir });
    mf = new Miniflare({
      ...convertV4MiniflareOptions({
        name: WORKER_NAME,
        modules: true,
        modulesRoot: tempDir,
        scriptPath: outfile,
        compatibilityDate: "2025-04-01",
        host: "127.0.0.1",
        port: 0,
        bindings: { BOOTSTRAP_ENROLLMENT_SECRET: BOOTSTRAP_SECRET },
        durableObjects: {
          VAULT_COORDINATOR: { className: "VaultCoordinator", useSQLite: true },
        },
        r2Buckets: ["BLOBS"],
      }),
    });
    const mfUrl = await mf.ready;
    serverUrl = `http://127.0.0.1:${mfUrl.port}`;
  });

  afterAll(async () => {
    if (mf) await mf.dispose();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  it("propagates requiredClientFormatVersion=2 over live WS 4426 close, honors qaClientFormatVersion in qaMode only, and switches back to paired vaults without re-pairing", async () => {
    // 1. Non-qaMode ignores qaClientFormatVersion
    const prodEnv = createInMemoryVaultApp("/qa/prod-ignore-fmt");
    const prodPlugin = new ObsidianCloudSyncPlugin(prodEnv.app, pluginManifest);
    (prodPlugin as unknown as ShimPlugin).seedPersistedData({
      serverUrl: "",
      vaultId: "vault-prod",
      deviceLabel: "Prod",
      qaClientFormatVersion: 99,
    });
    await prodPlugin.onload();
    expect(prodPlugin.getSettings().qaClientFormatVersion).toBeUndefined();
    prodPlugin.onunload();

    // 2. Pair vault-alpha and vault-beta on same plugin, switch back via updateSettings({ vaultId })
    const env = createInMemoryVaultApp("/qa/live-ws-upgrade-and-switch");
    env.putText("Alpha.md", "# Alpha note");
    const plugin = new ObsidianCloudSyncPlugin(env.app, pluginManifest);
    (plugin as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId: "vault-switch-alpha",
      deviceLabel: "Live WS Peer",
      qaMode: true,
    });
    await plugin.onload();

    const { pairingCode: codeAlpha } = await createPairingCode({
      serverUrl,
      vaultId: "vault-switch-alpha",
      authToken: BOOTSTRAP_SECRET,
    });
    const alphaPaired = await plugin.pairDevice({
      pairingCode: codeAlpha,
      vaultMasterKeyBase64Url: encodeVaultMasterKey(generateVaultMasterKey()),
    });
    const alphaDeviceId = alphaPaired.enrolledDeviceId;
    expect(alphaDeviceId).toBeTruthy();

    await plugin.updateSettings({ vaultId: "vault-switch-beta" });
    expect(plugin.getDiagnostics().enrolledDeviceId).toBeNull();
    env.files.clear();
    env.putText("Beta.md", "# Beta note");

    const { pairingCode: codeBeta } = await createPairingCode({
      serverUrl,
      vaultId: "vault-switch-beta",
      authToken: BOOTSTRAP_SECRET,
    });
    const betaPaired = await plugin.pairDevice({
      pairingCode: codeBeta,
      vaultMasterKeyBase64Url: encodeVaultMasterKey(generateVaultMasterKey()),
    });
    expect(betaPaired.enrolledDeviceId).not.toBe(alphaDeviceId);

    // Concurrent overlapping updateSettings() calls serialize cleanly so the last-issued vaultId wins!
    await Promise.all([
      plugin.updateSettings({ vaultId: "vault-unpaired-intermediate" }),
      plugin.updateSettings({ vaultId: "vault-switch-alpha" }),
    ]);
    expect(plugin.getDiagnostics().vaultId).toBe("vault-switch-alpha");
    expect(plugin.getDiagnostics().enrolledDeviceId).toBe(alphaDeviceId);
    expect(plugin.getDiagnostics().trackedFileCount).toBe(1);

    // Activate live WebSocket on vault-switch-alpha and enact minClientFormatVersion = 2!
    env.files.clear();
    env.putText("Alpha.md", "# Alpha note");
    await plugin.syncNow();
    await waitForCondition(() => plugin.getDiagnostics().wsConnected === true);

    await updateVaultFormatRequirement({
      serverUrl,
      vaultId: "vault-switch-alpha",
      authToken: BOOTSTRAP_SECRET,
      minClientFormatVersion: 2,
    });

    await waitForCondition(
      () =>
        plugin.getDiagnostics().syncState === "upgrade_required" &&
        plugin.getDiagnostics().requiredClientFormatVersion === 2 &&
        plugin.getDiagnostics().connectionState === "incompatible" &&
        plugin.getDiagnostics().wsConnected === false,
    );

    // Upgrade via qaClientFormatVersion: 2 in qaMode -> clears upgrade_required & resumes sync!
    await plugin.updateSettings({
      qaClientFormatVersion: 2,
      selectiveCheckout: { includedPrefixes: ["Projects"], excludedPrefixes: [] },
    });
    expect(plugin.getDiagnostics().selectiveCheckout).toEqual({
      includedPrefixes: ["Projects"],
      excludedPrefixes: [],
    });
    const probed = await plugin.probeConnection();
    expect(probed.connectionState).toBe("ready");
    const resumed = await plugin.syncNow();
    expect(resumed.syncState).toBe("idle");
    expect(resumed.requiredClientFormatVersion).toBeNull();

    // Clearing selectiveCheckout via updateSettings({ selectiveCheckout: { includedPrefixes: [], excludedPrefixes: [] } })
    // updates both diagnostics AND the live engine's policy!
    await plugin.updateSettings({
      selectiveCheckout: { includedPrefixes: [], excludedPrefixes: [] },
    });
    expect(plugin.getDiagnostics().selectiveCheckout).toBeUndefined();
    env.putText(
      "UnrestrictedRootNote.md",
      "# Synced after clearing selectiveCheckout via updateSettings",
    );
    const afterClearCheckout = await plugin.syncNow();
    expect(afterClearCheckout.syncState).toBe("idle");
    expect(afterClearCheckout.trackedFileCount).toBe(2);

    const scopedKeys = await deriveVaultScopedSecretKeys("vault-switch-alpha");
    const savedToken = (await plugin.getSecretStore().getSecret(scopedKeys.deviceToken))!;
    const savedDeviceId = (await plugin.getSecretStore().getSecret(scopedKeys.deviceId))!;
    const savedVmk = (await plugin.getSecretStore().getSecret(scopedKeys.vaultMasterKey))!;
    plugin.onunload();

    // Deterministically verify HTTP 426 inside syncNow() (with noopWsFactory so WS cannot race!)
    // refreshes connectionState to incompatible while preserving OfflineEditBefore426.md in journal!
    const httpOnlyPlugin = new ObsidianCloudSyncPlugin(env.app, pluginManifest, {
      webSocketFactory: noopWsFactory,
    });
    (httpOnlyPlugin as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId: "vault-switch-alpha",
      deviceLabel: "HTTP-Only Peer",
      qaMode: true,
      qaClientFormatVersion: 2,
      qaSecrets: {
        [scopedKeys.deviceToken]: savedToken,
        [scopedKeys.deviceId]: savedDeviceId,
        [scopedKeys.vaultMasterKey]: savedVmk,
      },
    });
    await httpOnlyPlugin.onload();
    await httpOnlyPlugin.probeConnection();
    expect(httpOnlyPlugin.getDiagnostics().connectionState).toBe("ready");

    await updateVaultFormatRequirement({
      serverUrl,
      vaultId: "vault-switch-alpha",
      authToken: BOOTSTRAP_SECRET,
      minClientFormatVersion: 3,
      clientFormatVersion: 3,
    });
    env.putText("OfflineEditBefore426.md", "# Trigger HTTP 426 on syncNow");
    const http426Diag = await httpOnlyPlugin.syncNow();
    expect(http426Diag.syncState).toBe("upgrade_required");
    expect(http426Diag.requiredClientFormatVersion).toBe(3);
    expect(http426Diag.journalDepth).toBe(1);
    await waitForCondition(
      () => httpOnlyPlugin.getDiagnostics().connectionState === "incompatible",
    );

    await httpOnlyPlugin.updateSettings({ qaClientFormatVersion: 3 });
    await httpOnlyPlugin.probeConnection();
    const afterHttp426Resume = await httpOnlyPlugin.syncNow();
    expect(afterHttp426Resume.syncState).toBe("idle");
    expect(afterHttp426Resume.journalDepth).toBe(0);
    expect(afterHttp426Resume.trackedFileCount).toBe(3);

    httpOnlyPlugin.onunload();
  });
});
