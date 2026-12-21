import "fake-indexeddb/auto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PROTOCOL_VERSION } from "@ocs/protocol";
import {
  createPairingCode,
  encodeVaultMasterKey,
  generateVaultMasterKey,
  revokeDevice,
  toArrayBufferBytes,
  updateVaultFormatRequirement,
  utf8Decode,
  utf8Encode,
} from "@ocs/sync-core";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import type { App, DataAdapter, ListedFiles, PluginManifest, Stat, Vault } from "obsidian";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildWorker } from "../../worker/scripts/build.mjs";
import manifest from "../manifest.json" with { type: "json" };
import ObsidianCloudSyncPlugin, {
  DevicePairingModal,
  PLUGIN_ID,
  type PluginDiagnosticsSnapshot,
  presentSyncStatus,
  SyncInspectorModal,
  SyncStatusBar,
  sanitizeErrorGuidance,
  type WebSocketFactory,
} from "../src/main.js";
import { formatCheckoutPrefixInput, parseCheckoutPrefixInput } from "../src/settings.js";
import {
  type FakeContainerElement,
  Modal as ShimModal,
  Notice,
  type Plugin as ShimPlugin,
} from "./shims/obsidian.js";

const WORKER_NAME = "obsidian-sync-worker";
const BOOTSTRAP_SECRET = "wave5a-ux-bootstrap-secret";
const pluginManifest: PluginManifest = manifest;

const noopWsFactory: WebSocketFactory = () => ({
  addEventListener: () => undefined,
  send: () => undefined,
  close: () => undefined,
});

function baseDiagnostics(
  overrides: Partial<PluginDiagnosticsSnapshot> = {},
): PluginDiagnosticsSnapshot {
  return {
    pluginId: PLUGIN_ID,
    pluginVersion: "0.1.0",
    protocolVersion: PROTOCOL_VERSION,
    connectionState: "ready",
    serverUrl: "https://sync.example.com",
    vaultId: "vault-main",
    secretBackend: "obsidian-keychain",
    lastHandshake: null,
    lastError: null,
    enrolledDeviceId: "dev_abc123",
    syncState: "idle",
    requiredClientFormatVersion: null,
    lastSyncedSeq: 5,
    trackedFileCount: 12,
    wsConnected: true,
    journalDepth: 0,
    preservedConflictCount: 0,
    pendingBulkDeleteCount: 0,
    ...overrides,
  };
}

function createInMemoryVaultApp(basePath: string) {
  const files = new Map<string, { bytes: ArrayBuffer; mtime: number; ctime: number }>();
  const folders = new Set<string>([""]);
  const ensureDirs = (filePath: string) => {
    const parts = filePath.split("/");
    let cur = "";
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      if (!seg) continue;
      cur = cur ? `${cur}/${seg}` : seg;
      folders.add(cur);
    }
  };
  const putText = (filePath: string, text: string) => {
    ensureDirs(filePath);
    const bytes = toArrayBufferBytes(utf8Encode(text));
    const now = Date.now();
    files.set(filePath, {
      bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      mtime: now,
      ctime: files.get(filePath)?.ctime ?? now,
    });
  };
  const readText = (filePath: string): string | null => {
    const entry = files.get(filePath);
    return entry ? utf8Decode(new Uint8Array(entry.bytes)) : null;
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
    writeBinary: async (
      p: string,
      data: ArrayBuffer,
      opts?: { readonly mtime?: number; readonly ctime?: number },
    ) => {
      ensureDirs(p);
      const now = Date.now();
      files.set(p, {
        bytes: data.slice(0),
        mtime: opts?.mtime ?? now,
        ctime: opts?.ctime ?? files.get(p)?.ctime ?? now,
      });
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
      ensureDirs(newP);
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

  return { app: { vault } as App, files, putText, readText };
}

function isShimModalOpen(modal: unknown): boolean {
  return (modal as ShimModal).isOpen;
}

describe("Wave 5A UX — status presenter, status bar, modals, commands & selective-checkout settings", () => {
  let tempDir = "";
  let mf: Miniflare;
  let serverUrl = "";

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "ocs-plugin-w5a-"));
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

  beforeEach(() => {
    Notice.messages.length = 0;
    ShimModal.openModals.length = 0;
  });

  it("maps every diagnostics state to human-actionable labels, tones, and redacted remediation hints", () => {
    expect(
      presentSyncStatus(
        baseDiagnostics({ connectionState: "unconfigured", serverUrl: "", enrolledDeviceId: null }),
      ),
    ).toMatchObject({
      kind: "unconfigured",
      label: "Cloud Sync: Unconfigured",
      guidance: "Set your Cloudflare Worker URL and Vault ID in plugin settings.",
    });

    expect(
      presentSyncStatus(baseDiagnostics({ connectionState: "probing", enrolledDeviceId: null })),
    ).toMatchObject({
      kind: "probing",
      label: "Cloud Sync: Connecting…",
      tone: "accent",
    });

    expect(presentSyncStatus(baseDiagnostics({ enrolledDeviceId: null }))).toMatchObject({
      kind: "unpaired",
      label: "Cloud Sync: Ready (Unpaired)",
      guidance: "Pair this device with a one-time pairing code to enable E2EE sync.",
    });

    expect(presentSyncStatus(baseDiagnostics({ syncState: "syncing" }))).toMatchObject({
      kind: "syncing",
      label: "Cloud Sync: Syncing…",
      tone: "accent",
    });

    expect(presentSyncStatus(baseDiagnostics())).toMatchObject({
      kind: "synced",
      label: "Cloud Sync: Synced",
      tone: "success",
    });

    expect(presentSyncStatus(baseDiagnostics({ preservedConflictCount: 2 }))).toMatchObject({
      kind: "synced",
      label: "Cloud Sync: Synced (2 conflicts)",
      tone: "warning",
    });

    expect(
      presentSyncStatus(baseDiagnostics({ syncState: "offline", journalDepth: 4 })),
    ).toMatchObject({
      kind: "offline",
      label: "Cloud Sync: Offline (4 queued)",
      guidance: "Changes are safely journaled locally and will sync automatically when online.",
    });

    expect(
      presentSyncStatus(
        baseDiagnostics({ syncState: "bulk_delete_paused", pendingBulkDeleteCount: 12 }),
      ),
    ).toMatchObject({
      kind: "bulk_delete_paused",
      label: "Cloud Sync: Bulk delete paused (12)",
      guidance: "Mass deletion paused for safety. Review and approve in the sync inspector.",
    });

    expect(presentSyncStatus(baseDiagnostics({ syncState: "revoked" }))).toMatchObject({
      kind: "revoked",
      label: "Cloud Sync: Device revoked",
      guidance: "This device's token was revoked. Mint a new pairing code to re-enroll.",
    });

    expect(
      presentSyncStatus(
        baseDiagnostics({
          connectionState: "incompatible",
          syncState: "upgrade_required",
          requiredClientFormatVersion: 3,
        }),
      ),
    ).toMatchObject({
      kind: "upgrade_required",
      label: "Cloud Sync: Upgrade required (v3)",
      guidance:
        "Local files and queued edits are preserved safely. Update Cloudflare Vault Sync to format v3+ to resume syncing.",
    });

    const sanitized = sanitizeErrorGuidance(
      "HTTP 401 with token ocs_dev_secretTokenValue123456 and code ocs_pair_oneTimeSecret999\nBearer topSecretAdminKey",
    );
    expect(sanitized).not.toContain("secretTokenValue123456");
    expect(sanitized).not.toContain("oneTimeSecret999");
    expect(sanitized).not.toContain("topSecretAdminKey");
    expect(sanitized).toContain("ocs_dev_[redacted]");
    expect(sanitized).toContain("ocs_pair_[redacted]");
    expect(sanitized).toContain("Bearer [redacted]");

    expect(
      presentSyncStatus(
        baseDiagnostics({
          syncState: "error",
          lastError: "Request failed for ocs_dev_sensitiveTokenValue987654",
        }),
      ),
    ).toMatchObject({
      kind: "error",
      label: "Cloud Sync: Error",
      tone: "error",
      guidance: "Request failed for ocs_dev_[redacted]",
    });
  });

  it("registers all 4 commands, opens SyncInspectorModal on status-bar click, and cleans up listeners on unload", async () => {
    const env = createInMemoryVaultApp("/qa/w5a-commands");
    const plugin = new ObsidianCloudSyncPlugin(env.app, pluginManifest, {
      webSocketFactory: noopWsFactory,
    });
    const shim = plugin as unknown as ShimPlugin;
    await plugin.onload();

    expect(shim.registeredCommands.map((c) => c.id)).toEqual([
      "verify-connection",
      "sync-now",
      "open-sync-inspector",
      "pair-device",
    ]);
    expect(shim.registeredCommands.map((c) => c.name)).toEqual([
      "Verify server connection",
      "Sync vault now",
      "Open sync status and recovery inspector",
      "Pair device with sync server",
    ]);

    const statusBarEl = shim.statusBarElements[0];
    expect(statusBarEl?.textContent).toBe("Cloud Sync: Unconfigured");
    expect(statusBarEl?.attributes["data-ocs-state"]).toBe("unconfigured");
    expect(statusBarEl?.attributes["data-ocs-status"]).toBe("unconfigured");

    // Clicking the status bar opens SyncInspectorModal
    statusBarEl?.dispatchFakeEvent("click");
    expect(ShimModal.openModals).toHaveLength(1);
    expect(ShimModal.openModals[0]).toBeInstanceOf(SyncInspectorModal);
    expect(ShimModal.openModals[0]?.title).toBe("Sync status and recovery inspector");
    ShimModal.openModals[0]?.close();
    expect(ShimModal.openModals).toHaveLength(0);

    // Command callbacks also open SyncInspectorModal and DevicePairingModal
    const inspectorCmd = shim.registeredCommands.find((c) => c.id === "open-sync-inspector");
    inspectorCmd?.callback?.();
    expect(ShimModal.openModals[0]).toBeInstanceOf(SyncInspectorModal);
    ShimModal.openModals[0]?.close();

    const pairCmd = shim.registeredCommands.find((c) => c.id === "pair-device");
    pairCmd?.callback?.();
    expect(ShimModal.openModals[0]).toBeInstanceOf(DevicePairingModal);
    expect(ShimModal.openModals[0]?.title).toBe("Pair device with sync server");
    ShimModal.openModals[0]?.close();

    // Legacy update() signature remains backward compatible
    const standaloneBar = new SyncStatusBar(statusBarEl ?? null);
    standaloneBar.update("ready", "legacy check");
    expect(statusBarEl?.attributes["data-ocs-state"]).toBe("ready");
    expect(statusBarEl?.attributes.title).toBe("Cloud Sync: Ready — legacy check");

    // Unloading detaches status-bar click listener so post-unload clicks do not open modals
    plugin.onunload();
    statusBarEl?.dispatchFakeEvent("click");
    expect(ShimModal.openModals).toHaveLength(0);
  });

  it("pairs devices via DevicePairingModal (generated VMK, blank-VMK safeguard, existing VMK, and input validation)", async () => {
    const vaultId = "vault-w5a-pairing-modal";
    const envA = createInMemoryVaultApp("/qa/w5a-peer-a");
    envA.putText("Notes/Alpha.md", "# Alpha via DevicePairingModal");
    const pluginA = new ObsidianCloudSyncPlugin(envA.app, pluginManifest, {
      webSocketFactory: noopWsFactory,
    });
    const shimA = pluginA as unknown as ShimPlugin;
    shimA.seedPersistedData({
      serverUrl,
      vaultId,
      deviceLabel: "Mac Peer A",
      qaMode: true,
    });
    await pluginA.onload();
    await pluginA.probeConnection();
    expect(shimA.statusBarElements[0]?.textContent).toBe("Cloud Sync: Ready (Unpaired)");

    const { pairingCode: codeA } = await createPairingCode({
      serverUrl,
      vaultId,
      authToken: BOOTSTRAP_SECRET,
    });

    const modalA = pluginA.openDevicePairingModal();
    const contentA = modalA.contentEl as unknown as FakeContainerElement;

    // Validation: blank pairing code shows inline error without closing modal
    const submitBeforeCode = contentA.controls.find((c) => c.name === "Complete enrollment");
    await submitBeforeCode?.onButtonClick?.();
    expect(isShimModalOpen(modalA)).toBe(true);
    expect(contentA.controls.some((c) => c.name === "Pairing error")).toBe(true);

    // Validation: malformed VMK is rejected before redeeming one-time codeA!
    contentA.controls.find((c) => c.name === "One-time pairing code")?.onTextChange?.(codeA);
    contentA.controls
      .find((c) => c.name.startsWith("Vault Master Key"))
      ?.onTextChange?.("not-a-valid-43-char-vmk");
    await contentA.controls.find((c) => c.name === "Complete enrollment")?.onButtonClick?.();
    expect(isShimModalOpen(modalA)).toBe(true);
    expect(contentA.controls.some((c) => c.name === "Pairing error")).toBe(true);

    // Generate fresh 256-bit VMK via button: first test server-side failure (invalid pairing code)
    // and verify the "Pair device" button re-enables (not wedged in "Pairing…") so retry succeeds!
    contentA.controls.find((c) => c.name === "Initial vault key")?.onButtonClick?.();
    const generatedVmk = modalA.getGeneratedVaultMasterKey();
    expect(generatedVmk).toMatch(/^[A-Za-z0-9\-_]{43}$/);
    expect(contentA.controls.some((c) => c.name === "Save your generated Vault Master Key")).toBe(
      true,
    );

    contentA.controls
      .find((c) => c.name === "One-time pairing code")
      ?.onTextChange?.("ocs_pair_expired_or_invalid_code");
    await contentA.controls.find((c) => c.name === "Complete enrollment")?.onButtonClick?.();
    expect(isShimModalOpen(modalA)).toBe(true);
    expect(contentA.controls.some((c) => c.name === "Pairing error")).toBe(true);
    const retryEnrollCtrl = contentA.controls.find((c) => c.name === "Complete enrollment");
    expect(retryEnrollCtrl?.disabled).toBe(false);
    expect(retryEnrollCtrl?.buttonText).toBe("Pair device");

    // Fix pairing code to unredeemed codeA and submit -> shows "save your Vault Master Key" screen until Done!
    contentA.controls.find((c) => c.name === "One-time pairing code")?.onTextChange?.(codeA);
    await retryEnrollCtrl?.onButtonClick?.();
    expect(isShimModalOpen(modalA)).toBe(true);
    const completionRowA = contentA.controls.find(
      (c) => c.name === "Device paired — save your Vault Master Key",
    );
    expect(completionRowA).toBeDefined();
    completionRowA?.buttons.find((b) => b.buttonText === "Done")?.onClick?.();
    expect(isShimModalOpen(modalA)).toBe(false);
    expect(shimA.statusBarElements[0]?.textContent).toBe("Cloud Sync: Synced");
    expect(pluginA.getDiagnostics().trackedFileCount).toBe(1);

    // Pair Peer B via DevicePairingModal pasting the existing VMK from Peer A
    const { pairingCode: codeB } = await createPairingCode({
      serverUrl,
      vaultId,
      authToken: BOOTSTRAP_SECRET,
    });
    const envB = createInMemoryVaultApp("/qa/w5a-peer-b");
    const pluginB = new ObsidianCloudSyncPlugin(envB.app, pluginManifest, {
      webSocketFactory: noopWsFactory,
    });
    (pluginB as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId,
      deviceLabel: "iPhone Peer B",
      qaMode: true,
    });
    await pluginB.onload();

    const modalB = pluginB.openDevicePairingModal();
    const contentB = modalB.contentEl as unknown as FakeContainerElement;
    contentB.controls.find((c) => c.name === "One-time pairing code")?.onTextChange?.(codeB);
    contentB.controls
      .find((c) => c.name.startsWith("Vault Master Key"))
      ?.onTextChange?.(generatedVmk ?? "");
    await contentB.controls.find((c) => c.name === "Complete enrollment")?.onButtonClick?.();
    expect(isShimModalOpen(modalB)).toBe(false);
    expect(envB.readText("Notes/Alpha.md")).toBe("# Alpha via DevicePairingModal");

    // Blank VMK flow on fresh vault keeps modal open displaying generated VMK until Done is clicked
    const vaultBlankVmk = "vault-w5a-blank-vmk";
    const { pairingCode: codeBlank } = await createPairingCode({
      serverUrl,
      vaultId: vaultBlankVmk,
      authToken: BOOTSTRAP_SECRET,
    });
    const envC = createInMemoryVaultApp("/qa/w5a-peer-c");
    const pluginC = new ObsidianCloudSyncPlugin(envC.app, pluginManifest, {
      webSocketFactory: noopWsFactory,
    });
    (pluginC as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId: vaultBlankVmk,
      deviceLabel: "Auto VMK Peer",
      qaMode: true,
    });
    await pluginC.onload();
    const modalC = pluginC.openDevicePairingModal();
    const contentC = modalC.contentEl as unknown as FakeContainerElement;
    contentC.controls.find((c) => c.name === "One-time pairing code")?.onTextChange?.(codeBlank);
    await contentC.controls.find((c) => c.name === "Complete enrollment")?.onButtonClick?.();
    expect(isShimModalOpen(modalC)).toBe(true);
    expect(modalC.getGeneratedVaultMasterKey()).toMatch(/^[A-Za-z0-9\-_]{43}$/);
    const completionRow = contentC.controls.find(
      (c) => c.name === "Device paired — save your Vault Master Key",
    );
    expect(completionRow).toBeDefined();
    const doneBtn = completionRow?.buttons.find((b) => b.buttonText === "Done");
    doneBtn?.onClick?.();
    expect(isShimModalOpen(modalC)).toBe(false);

    pluginA.onunload();
    pluginB.onunload();
    pluginC.onunload();
  });

  it("drives live status bar transitions, SyncInspectorModal actions, bulk-delete approval gate, and selective-checkout settings", async () => {
    const vaultId = "vault-w5a-inspector-flow";
    const sharedVmk = encodeVaultMasterKey(generateVaultMasterKey());
    const env = createInMemoryVaultApp("/qa/w5a-inspector");
    env.putText("Keep.md", "# Keep");
    env.putText("Delete1.md", "# Del 1");
    env.putText("Delete2.md", "# Del 2");

    const plugin = new ObsidianCloudSyncPlugin(env.app, pluginManifest, {
      webSocketFactory: noopWsFactory,
    });
    const shim = plugin as unknown as ShimPlugin;
    shim.seedPersistedData({
      serverUrl,
      vaultId,
      deviceLabel: "Inspector Peer",
      qaMode: true,
    });
    await plugin.onload();

    const { pairingCode } = await createPairingCode({
      serverUrl,
      vaultId,
      authToken: BOOTSTRAP_SECRET,
    });
    await plugin.pairDevice({ pairingCode, vaultMasterKeyBase64Url: sharedVmk });
    const statusBarEl = shim.statusBarElements[0];
    expect(statusBarEl?.textContent).toBe("Cloud Sync: Synced");

    // Configure strict bulk-delete threshold (minFiles: 2, minFraction: 0.5) and delete 2 of 3 files
    plugin.configureBulkDeleteThreshold({ minFiles: 2, minFraction: 0.5 });
    env.files.delete("Delete1.md");
    env.files.delete("Delete2.md");

    const pausedDiag = await plugin.syncNow();
    expect(pausedDiag.syncState).toBe("bulk_delete_paused");
    expect(pausedDiag.pendingBulkDeleteCount).toBe(2);
    expect(statusBarEl?.textContent).toBe("Cloud Sync: Bulk delete paused (2)");
    expect(statusBarEl?.attributes["data-ocs-status"]).toBe("bulk_delete_paused");

    // Open SyncInspectorModal, verify live metrics & bulk-delete gate, and click Approve pending bulk delete!
    const inspector = plugin.openSyncInspector();
    const inspectorContainer = inspector.contentEl as unknown as FakeContainerElement;
    const allDescs = inspectorContainer.controls.map((c) => `${c.name}: ${c.desc}`).join("\n");
    expect(allDescs).toContain("syncState: bulk_delete_paused");
    expect(allDescs).toContain(`Vault: ${vaultId}`);
    expect(allDescs).toContain("Pending bulk deletes: 2");

    const approveRow = inspectorContainer.controls.find((c) =>
      c.name.startsWith("Approve bulk delete"),
    );
    expect(approveRow).toBeDefined();
    expect(approveRow?.buttons[0]?.isWarning).toBe(true);
    await approveRow?.onButtonClick?.();

    expect(plugin.getDiagnostics().syncState).toBe("idle");
    expect(plugin.getDiagnostics().pendingBulkDeleteCount).toBe(0);
    expect(plugin.getDiagnostics().trackedFileCount).toBe(1);
    expect(statusBarEl?.textContent).toBe("Cloud Sync: Synced");
    expect(
      inspectorContainer.controls.find((c) => c.name.startsWith("Approve bulk delete")),
    ).toBeUndefined();

    // Exercise Sync now button inside SyncInspectorModal
    env.putText("Keep.md", "# Updated via Inspector Sync now");
    const actionsRow = inspectorContainer.controls.find((c) => c.name === "Quick actions");
    const syncNowBtn = actionsRow?.buttons.find((b) => b.buttonText === "Sync now");
    await syncNowBtn?.onClick?.();
    expect(plugin.getDiagnostics().lastSyncedSeq).toBe(6);

    // Exercise SettingTab selective-checkout controls & modal buttons
    expect(parseCheckoutPrefixInput("Projects, Areas/Work\nArchive")).toEqual([
      "Projects",
      "Areas/Work",
      "Archive",
    ]);
    expect(formatCheckoutPrefixInput(["Notes", "Projects"])).toBe("Notes, Projects");

    const settingTab = shim.registeredSettingTabs[0];
    settingTab?.display();
    const settingsContainer = settingTab?.containerEl as unknown as FakeContainerElement;
    const includedCtrl = settingsContainer.controls.find((c) => c.name === "Included folders");
    const excludedCtrl = settingsContainer.controls.find((c) => c.name === "Excluded folders");
    const applyCheckoutCtrl = settingsContainer.controls.find(
      (c) => c.name === "Apply selective checkout",
    );

    // Typing drafts does not prematurely mutate policy mid-keystroke until Apply selective checkout is clicked
    await includedCtrl?.onTextChange?.("Projects, Notes/Daily\nJournal");
    await excludedCtrl?.onTextChange?.("Projects/Archive");
    expect(plugin.getDiagnostics().selectiveCheckout).toBeUndefined();

    await applyCheckoutCtrl?.onButtonClick?.();
    expect(plugin.getDiagnostics().selectiveCheckout).toEqual({
      includedPrefixes: ["Journal", "Notes/Daily", "Projects"],
      excludedPrefixes: ["Projects/Archive"],
    });

    // Invalid checkout prefix (.obsidian) surfaces Notice on Apply without corrupting saved policy
    Notice.messages.length = 0;
    await includedCtrl?.onTextChange?.(".obsidian");
    await applyCheckoutCtrl?.onButtonClick?.();
    expect(Notice.messages.at(-1)).toContain("Invalid selective checkout folder prefix");
    expect(plugin.getDiagnostics().selectiveCheckout).toEqual({
      includedPrefixes: ["Journal", "Notes/Daily", "Projects"],
      excludedPrefixes: ["Projects/Archive"],
    });

    // Upgrade-required & revocation status-bar transitions
    await updateVaultFormatRequirement({
      serverUrl,
      vaultId,
      authToken: BOOTSTRAP_SECRET,
      minClientFormatVersion: 2,
      clientFormatVersion: 2,
    });
    await plugin.probeConnection();
    expect(statusBarEl?.textContent).toBe("Cloud Sync: Upgrade required (v2)");
    expect(statusBarEl?.attributes["data-ocs-state"]).toBe("incompatible");

    await plugin.updateSettings({ qaClientFormatVersion: 2 });
    await plugin.probeConnection();
    expect(statusBarEl?.textContent).toBe("Cloud Sync: Synced");

    const deviceId = plugin.getDiagnostics().enrolledDeviceId ?? "";
    await revokeDevice({
      serverUrl,
      vaultId,
      authToken: BOOTSTRAP_SECRET,
      targetDeviceId: deviceId,
    });
    await plugin.syncNow();
    expect(statusBarEl?.textContent).toBe("Cloud Sync: Device revoked");
    expect(statusBarEl?.attributes["data-ocs-status"]).toBe("revoked");

    inspector.close();
    plugin.onunload();
  });
});
