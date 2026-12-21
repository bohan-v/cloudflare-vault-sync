import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_HANDSHAKE_CAPABILITIES, PROTOCOL_VERSION } from "@ocs/protocol";
import type { HttpTransport } from "@ocs/sync-core";
import type { App, PluginManifest } from "obsidian";
import { describe, expect, it } from "vitest";
import manifest from "../manifest.json" with { type: "json" };
import { buildPlugin } from "../scripts/build.mjs";
import ObsidianCloudSyncPlugin, { PLUGIN_ID } from "../src/main.js";
import { type FakeContainerElement, Notice, type Plugin as ShimPlugin } from "./shims/obsidian.js";

function createFakeKeychainApp(initial: Record<string, string> = {}): {
  readonly app: App;
  readonly secrets: Map<string, string>;
  getCalls: number;
  setCalls: number;
} {
  const secrets = new Map<string, string>(Object.entries(initial));
  const tracker = {
    secrets,
    getCalls: 0,
    setCalls: 0,
    app: {
      secretStorage: {
        getSecret(id: string): string | null {
          tracker.getCalls += 1;
          return secrets.get(id) ?? null;
        },
        setSecret(id: string, secret: string): void {
          tracker.setCalls += 1;
          secrets.set(id, secret);
        },
        listSecrets(): string[] {
          return [...secrets.keys()];
        },
      },
    } as unknown as App,
  };
  return tracker;
}

function jsonResponse(status: number, payload: unknown) {
  const text = JSON.stringify(payload);
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() {
      return payload;
    },
    async text() {
      return text;
    },
  };
}

describe("cloudflare-vault-sync plugin", () => {
  const pluginManifest: PluginManifest = manifest;

  it("declares mobile-safe Community Directory manifest with minAppVersion 1.11.4 for SecretStorage", () => {
    expect(manifest.id).toBe(PLUGIN_ID);
    expect(manifest.id).toBe("cloudflare-vault-sync");
    expect(manifest.name).toBe("Cloudflare Vault Sync");
    expect(manifest.authorUrl).toBe("https://github.com/bohan-v");
    expect(manifest.minAppVersion).toBe("1.11.4");
    expect(manifest.isDesktopOnly).toBe(false);
  });

  it("initializes lifecycle, status bar, verify-connection command, and unconfigured diagnostics", async () => {
    const { app } = createFakeKeychainApp();
    const plugin = new ObsidianCloudSyncPlugin(app, pluginManifest);
    const shim = plugin as unknown as ShimPlugin;

    expect(plugin.getRuntimeMetadata()).toBeNull();

    await plugin.onload();
    expect(plugin.getRuntimeMetadata()).toEqual({
      protocolVersion: PROTOCOL_VERSION,
    });
    expect(shim.registeredCommands.map((c) => c.id)).toContain("verify-connection");
    expect(shim.statusBarElements[0]?.attributes["data-ocs-state"]).toBe("unconfigured");

    expect(plugin.getDiagnostics()).toEqual({
      pluginId: PLUGIN_ID,
      pluginVersion: manifest.version,
      protocolVersion: PROTOCOL_VERSION,
      connectionState: "unconfigured",
      serverUrl: "",
      vaultId: "",
      secretBackend: "obsidian-keychain",
      lastHandshake: null,
      lastError: null,
      enrolledDeviceId: null,
      syncState: "idle",
      requiredClientFormatVersion: null,
      lastSyncedSeq: 0,
      trackedFileCount: 0,
      wsConnected: false,
      journalDepth: 0,
      preservedConflictCount: 0,
      pendingBulkDeleteCount: 0,
    });

    plugin.onunload();
    expect(plugin.getRuntimeMetadata()).toBeNull();
  });

  it("delegates production SecretStore to app.secretStorage and never writes secrets to data.json", async () => {
    const keychain = createFakeKeychainApp();
    const plugin = new ObsidianCloudSyncPlugin(keychain.app, pluginManifest);
    const shim = plugin as unknown as ShimPlugin;

    // Even if stale qaSecrets existed in data.json while qaMode !== true, they are ignored & stripped on save
    shim.seedPersistedData({
      serverUrl: "",
      vaultId: "vault-prod",
      deviceLabel: "iPhone",
      qaSecrets: { "leaked-key": "should-never-persist" },
    });

    await plugin.onload();
    expect(plugin.getDiagnostics().secretBackend).toBe("obsidian-keychain");

    const store = plugin.getSecretStore();
    await store.setSecret("ocs-device-token", "secret-val-123");
    expect(keychain.setCalls).toBe(1);
    expect(await store.getSecret("ocs-device-token")).toBe("secret-val-123");
    expect(shim.saveCalls).toHaveLength(0);

    await plugin.updateSettings({ deviceLabel: "iPhone 16" });
    expect(shim.saveCalls).toHaveLength(1);
    expect(shim.saveCalls[0]).toEqual({
      serverUrl: "",
      vaultId: "vault-prod",
      deviceLabel: "iPhone 16",
    });

    await store.deleteSecret("ocs-device-token");
    expect(await store.getSecret("ocs-device-token")).toBeNull();

    // Rejects invalid secret keys (uppercase/slashes) matching Obsidian 1.11.4 SecretStorage rules
    await expect(store.setSecret("Invalid/Key_Name", "x")).rejects.toThrow(RangeError);
  });

  it("uses QaProfileSecretStore in qaMode === true without touching OS Keychain", async () => {
    const keychain = createFakeKeychainApp();
    const plugin = new ObsidianCloudSyncPlugin(keychain.app, pluginManifest);
    const shim = plugin as unknown as ShimPlugin;

    shim.seedPersistedData({
      serverUrl: "",
      vaultId: "vault-qa",
      deviceLabel: "macOS QA Peer",
      qaMode: true,
      qaSecrets: { "ocs-vmk": "preseeded-master-key" },
    });

    await plugin.onload();
    expect(plugin.getDiagnostics().secretBackend).toBe("qa-profile");

    const store = plugin.getSecretStore();
    expect(await store.getSecret("ocs-vmk")).toBe("preseeded-master-key");
    await store.setSecret("ocs-device-token", "qa-token-xyz");
    expect(await store.getSecret("ocs-device-token")).toBe("qa-token-xyz");
    expect(keychain.getCalls).toBe(0);
    expect(keychain.setCalls).toBe(0);

    expect(shim.saveCalls.at(-1)).toEqual({
      serverUrl: "",
      vaultId: "vault-qa",
      deviceLabel: "macOS QA Peer",
      qaMode: true,
      qaSecrets: {
        "ocs-vmk": "preseeded-master-key",
        "ocs-device-token": "qa-token-xyz",
      },
    });

    await store.deleteSecret("ocs-device-token");
    expect(await store.getSecret("ocs-device-token")).toBeNull();
  });

  it("auto-probes on onload when serverUrl is configured and exposes SettingTab & deterministic probeConnection()", async () => {
    const keychain = createFakeKeychainApp();
    let mode: "ready" | "incompatible" | "network-error" = "network-error";

    const transport: HttpTransport = async () => {
      if (mode === "network-error") {
        throw new Error("ECONNREFUSED 127.0.0.1:8787");
      }
      if (mode === "incompatible") {
        return jsonResponse(200, {
          compatible: false,
          reason: "client_upgrade_required",
          supportedProtocolRange: { min: 1, max: 1 },
          minClientFormatVersion: 2,
        });
      }
      return jsonResponse(200, {
        compatible: true,
        negotiatedProtocolVersion: 1,
        serverCapabilities: DEFAULT_HANDSHAKE_CAPABILITIES,
        minClientFormatVersion: 1,
        vaultReady: true,
      });
    };

    const plugin = new ObsidianCloudSyncPlugin(keychain.app, pluginManifest, { transport });
    const shim = plugin as unknown as ShimPlugin;
    shim.seedPersistedData({
      serverUrl: "http://127.0.0.1:8787",
      vaultId: "vault-smoke",
      deviceLabel: "Linux Docker Peer",
      qaMode: true,
    });

    // Auto-probe fails cleanly without unhandled rejection
    await plugin.onload();
    // Wait a microtask turn for auto-probe to settle
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(plugin.getDiagnostics()).toMatchObject({
      connectionState: "error",
      lastError: "ECONNREFUSED 127.0.0.1:8787",
    });

    // Incompatible server response
    mode = "incompatible";
    const incompatibleSnap = await plugin.probeConnection();
    expect(incompatibleSnap.connectionState).toBe("incompatible");
    expect(incompatibleSnap.syncState).toBe("upgrade_required");
    expect(incompatibleSnap.requiredClientFormatVersion).toBe(2);
    expect(incompatibleSnap.lastHandshake).toEqual({
      compatible: false,
      reason: "client_upgrade_required",
      supportedProtocolRange: { min: 1, max: 1 },
      minClientFormatVersion: 2,
    });
    expect(incompatibleSnap.lastError).toContain("minimum client format v2");

    // Exercise PluginSettingTab controls & Verify connection button
    mode = "ready";
    Notice.messages.length = 0;
    const settingTab = shim.registeredSettingTabs[0];
    expect(settingTab).toBeDefined();
    settingTab?.display();
    const container = settingTab?.containerEl as unknown as FakeContainerElement;
    expect(container.controls.map((c) => c.name)).toEqual([
      "Server URL",
      "Vault ID",
      "Device label",
      "Verify connection",
      "Pair device",
      "Sync status and recovery",
      "Selective checkout",
      "Included folders",
      "Excluded folders",
      "Apply selective checkout",
    ]);
    expect(container.controls.find((c) => c.name === "Selective checkout")?.isHeading).toBe(true);

    await container.controls[0]?.onTextChange?.("http://127.0.0.1:8788/");
    await container.controls[1]?.onTextChange?.("vault-updated");
    await container.controls[2]?.onTextChange?.("macOS Peer");
    await container.controls[3]?.onButtonClick?.();

    const readySnap = plugin.getDiagnostics();
    expect(readySnap).toEqual({
      pluginId: PLUGIN_ID,
      pluginVersion: manifest.version,
      protocolVersion: PROTOCOL_VERSION,
      connectionState: "ready",
      serverUrl: "http://127.0.0.1:8788/",
      vaultId: "vault-updated",
      secretBackend: "qa-profile",
      lastHandshake: {
        compatible: true,
        negotiatedProtocolVersion: 1,
        serverCapabilities: [...DEFAULT_HANDSHAKE_CAPABILITIES],
        minClientFormatVersion: 1,
        vaultReady: true,
      },
      lastError: null,
      enrolledDeviceId: null,
      syncState: "idle",
      requiredClientFormatVersion: null,
      lastSyncedSeq: 0,
      trackedFileCount: 0,
      wsConnected: false,
      journalDepth: 0,
      preservedConflictCount: 0,
      pendingBulkDeleteCount: 0,
    });
    expect(Notice.messages.at(-1)).toContain("Connected to sync server");
    expect(shim.statusBarElements[0]?.attributes["data-ocs-state"]).toBe("ready");
  });

  it("aborts and ignores stale in-flight probes when a newer probeConnection() supersedes it", async () => {
    const { app } = createFakeKeychainApp();
    let callCount = 0;
    let resolveFirst: () => void = () => {};

    const transport: HttpTransport = async (_url, init) => {
      callCount += 1;
      if (callCount === 1) {
        return await new Promise((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
          resolveFirst = () => resolve(jsonResponse(500, { error: "late-failure" }));
        });
      }
      return jsonResponse(200, {
        compatible: true,
        negotiatedProtocolVersion: 1,
        serverCapabilities: DEFAULT_HANDSHAKE_CAPABILITIES,
        minClientFormatVersion: 1,
      });
    };

    const plugin = new ObsidianCloudSyncPlugin(app, pluginManifest, { transport });
    await plugin.updateSettings({ serverUrl: "http://127.0.0.1:8787" });

    const firstProbe = plugin.probeConnection();
    const secondProbe = plugin.probeConnection();
    resolveFirst();

    const [, secondSnap] = await Promise.all([firstProbe, secondProbe]);
    expect(secondSnap.connectionState).toBe("ready");
    expect(plugin.getDiagnostics().connectionState).toBe("ready");
  });

  it("bundles dist/main.js as a single CommonJS file with obsidian externalized and zero node:* imports", async () => {
    const tempDist = await mkdtemp(path.join(tmpdir(), "ocs-plugin-build-\n".trim()));
    try {
      const { outfile } = await buildPlugin({ distDir: tempDist });
      const bundleText = await readFile(outfile, "utf8");
      expect(bundleText).toContain('require("obsidian")');
      expect(bundleText).toContain("module.exports");
      expect(bundleText).not.toMatch(/require\(["']node:/);
      expect(bundleText).not.toMatch(/from\s+["']node:/);
      expect(bundleText).not.toMatch(/require\(["'](?:fs|path|crypto|os|buffer)["']\)/);
    } finally {
      await rm(tempDist, { recursive: true, force: true });
    }
  });
});
