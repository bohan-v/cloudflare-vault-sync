import {
  type BulkDeleteThreshold,
  type DecryptedRevisionEntry,
  getSyncRuntimeMetadata,
  normalizeSelectiveCheckoutPolicy,
  type SecretStore,
  type SelectiveCheckoutPolicy,
  type SyncRuntimeMetadata,
  type UpdateSelectiveCheckoutOptions,
} from "@ocs/sync-core";
import { type App, Plugin, type PluginManifest } from "obsidian";
import { ConnectionProbeCoordinator } from "./connection-probe.js";
import {
  buildPluginDiagnosticsSnapshot,
  type ConnectionState,
  type PluginDiagnosticsSnapshot,
  type SecretBackendKind,
  type SyncState,
} from "./diagnostics.js";
import {
  type PluginBackupPassphraseOptions,
  PluginRecoveryService,
  type PluginRestoreRevisionOptions,
  type PluginRestoreRevisionOutcome,
} from "./recovery-service.js";
import { createPluginSecretStore, type ObsidianSecretStorageLike } from "./secret-store.js";
import {
  applySettingsPatch,
  clonePublicSettings,
  DEFAULT_SETTINGS,
  normalizeSettings,
  type ObsidianCloudSyncSettings,
  ObsidianCloudSyncSettingTab,
  serializeSettingsForSave,
} from "./settings.js";
import { SyncStatusBar } from "./status-bar.js";
import {
  type PairDeviceOptions,
  PluginSyncController,
  type PluginSyncControllerOptions,
} from "./sync-controller.js";
import type { WebSocketFactory } from "./ws-live-client.js";

export const PLUGIN_ID = "obsidian-cloud-sync";

export * from "./idb-state-store.js";
export * from "./secret-keys.js";
export type {
  BulkDeleteThreshold,
  ConnectionState,
  DecryptedRevisionEntry,
  ObsidianCloudSyncSettings,
  PairDeviceOptions,
  PluginBackupPassphraseOptions,
  PluginDiagnosticsSnapshot,
  PluginRestoreRevisionOptions,
  PluginRestoreRevisionOutcome,
  SecretBackendKind,
  SelectiveCheckoutPolicy,
  SyncState,
  UpdateSelectiveCheckoutOptions,
  WebSocketFactory,
};

export type ObsidianCloudSyncPluginOptions = Partial<
  Pick<
    PluginSyncControllerOptions,
    | "clientFormatVersion"
    | "transport"
    | "webSocketFactory"
    | "vaultStorage"
    | "syncStateStore"
    | "timers"
    | "clock"
  >
>;

export default class ObsidianCloudSyncPlugin extends Plugin {
  private readonly probeCoordinator: ConnectionProbeCoordinator;
  private readonly syncController: PluginSyncController;
  private readonly recoveryService: PluginRecoveryService;
  private runtimeMetadata: SyncRuntimeMetadata | null = null;
  private currentSettings: ObsidianCloudSyncSettings = { ...DEFAULT_SETTINGS };
  private secretStore: SecretStore | null = null;
  private secretBackend: SecretBackendKind = "obsidian-keychain";
  private statusBar: SyncStatusBar = new SyncStatusBar(null);
  private syncError: string | null = null;
  private unloaded = false;

  constructor(app: App, manifest: PluginManifest, options: ObsidianCloudSyncPluginOptions = {}) {
    super(app, manifest);
    this.probeCoordinator = new ConnectionProbeCoordinator({
      clientPluginVersion: manifest.version,
      ...options,
      onStateUpdated: (state, probeErr, handshake) => {
        this.syncController.handleHandshakeEvaluated(handshake, probeErr);
        this.statusBar.update(state, this.syncError ?? probeErr);
      },
    });
    this.syncController = new PluginSyncController({
      app,
      getSettings: () => this.currentSettings,
      getSecretStore: () => this.getSecretStore(),
      onSyncError: (msg) => {
        this.syncError = msg;
        const { connectionState, probeError } = this.probeCoordinator.getState();
        this.statusBar.update(connectionState, this.syncError ?? probeError);
      },
      runHandshakeProbe: async () => {
        await this.probeConnection();
      },
      ...options,
    });
    this.recoveryService = new PluginRecoveryService({
      app,
      getSettings: () => this.currentSettings,
      getSecretStore: () => this.getSecretStore(),
      getStateStore: () => this.syncController.getStateStore(),
      syncNow: () => this.syncNow(),
      getDiagnostics: () => this.getDiagnostics(),
      onLocalFilesRestored: () => this.syncController.notifyLocalFilesRestored(),
      ...options,
    });
  }

  override async onload(): Promise<void> {
    this.unloaded = false;
    this.probeCoordinator.resetOnLoad();
    this.runtimeMetadata = getSyncRuntimeMetadata();
    this.currentSettings = normalizeSettings(
      typeof this.loadData === "function" ? await this.loadData() : undefined,
    );
    this.configureSecretStore();
    if (this.unloaded) return;

    this.statusBar = new SyncStatusBar(
      typeof this.addStatusBarItem === "function" ? this.addStatusBarItem() : null,
    );
    const { connectionState, probeError } = this.probeCoordinator.getState();
    this.statusBar.update(connectionState, this.syncError ?? probeError);
    if (typeof this.addSettingTab === "function") {
      this.addSettingTab(new ObsidianCloudSyncSettingTab(this.app, this, this));
    }
    this.registerPluginCommands();
    const autoStarted = await this.syncController.initializeOnLoad();
    if (!autoStarted && this.currentSettings.serverUrl.trim().length > 0) {
      void this.probeConnection();
    }
  }

  private registerPluginCommands(): void {
    if (typeof this.addCommand !== "function") return;
    this.addCommand({
      id: "verify-connection",
      name: "Verify sync server connection",
      callback: () => void this.probeConnection(),
    });
    this.addCommand({
      id: "sync-now",
      name: "Sync vault now",
      callback: () => void this.syncNow(),
    });
  }

  override onunload(): void {
    this.unloaded = true;
    this.probeCoordinator.stop();
    this.syncController.shutdown();
    this.runtimeMetadata = null;
    this.secretStore = null;
  }

  getRuntimeMetadata(): SyncRuntimeMetadata | null {
    return this.runtimeMetadata;
  }
  getSettings(): ObsidianCloudSyncSettings {
    return clonePublicSettings(this.currentSettings);
  }

  getSecretStore(): SecretStore {
    if (!this.secretStore) this.configureSecretStore();
    if (!this.secretStore) throw new Error("SecretStore failed to initialize");
    return this.secretStore;
  }

  async updateSettings(
    patch: Partial<
      Pick<ObsidianCloudSyncSettings, "serverUrl" | "vaultId" | "deviceLabel" | "selectiveCheckout">
    >,
  ): Promise<void> {
    this.currentSettings = applySettingsPatch(this.currentSettings, patch);
    await this.persistCurrentSettings();
    this.syncController.handleSettingsUpdated();
  }

  async updateSelectiveCheckout(
    policy: SelectiveCheckoutPolicy,
    options?: UpdateSelectiveCheckoutOptions,
  ): Promise<PluginDiagnosticsSnapshot> {
    const normalized = normalizeSelectiveCheckoutPolicy(policy);
    this.currentSettings = { ...this.currentSettings, selectiveCheckout: normalized };
    await this.persistCurrentSettings();
    await this.syncController.applySelectiveCheckout(normalized, options);
    return this.getDiagnostics();
  }

  getDiagnostics(): PluginDiagnosticsSnapshot {
    return buildPluginDiagnosticsSnapshot({
      pluginId: this.manifest.id || PLUGIN_ID,
      pluginVersion: this.manifest.version,
      serverUrl: this.currentSettings.serverUrl,
      vaultId: this.currentSettings.vaultId,
      secretBackend: this.secretBackend,
      syncError: this.syncError,
      probe: this.probeCoordinator.getState(),
      controller: this.syncController.getSnapshot(),
    });
  }

  async pairDevice(options: PairDeviceOptions): Promise<PluginDiagnosticsSnapshot> {
    await this.syncController.pairDevice(options);
    return this.getDiagnostics();
  }

  async syncNow(): Promise<PluginDiagnosticsSnapshot> {
    await this.syncController.syncNow();
    return this.getDiagnostics();
  }

  async probeConnection(): Promise<PluginDiagnosticsSnapshot> {
    await this.probeCoordinator.probe(this.currentSettings.serverUrl, this.currentSettings.vaultId);
    return this.getDiagnostics();
  }

  configureBulkDeleteThreshold(threshold: BulkDeleteThreshold): void {
    this.syncController.configureBulkDeleteThreshold(threshold);
  }

  async approvePendingBulkDelete(): Promise<PluginDiagnosticsSnapshot> {
    await this.syncController.approvePendingBulkDelete();
    return this.getDiagnostics();
  }

  listFileHistory(path: string): Promise<readonly DecryptedRevisionEntry[]> {
    return this.recoveryService.listFileHistory(path);
  }

  listDeletedFiles(): Promise<readonly DecryptedRevisionEntry[]> {
    return this.recoveryService.listDeletedFiles();
  }

  restoreRevision(options: PluginRestoreRevisionOptions): Promise<PluginRestoreRevisionOutcome> {
    return this.recoveryService.restoreRevision(options);
  }

  exportBackupArchive(options?: PluginBackupPassphraseOptions): Promise<Uint8Array<ArrayBuffer>> {
    return this.recoveryService.exportBackupArchive(options);
  }

  restoreBackupArchive(
    archiveBytes: Uint8Array,
    options?: PluginBackupPassphraseOptions,
  ): Promise<{ readonly restoredFiles: number }> {
    return this.recoveryService.restoreBackupArchive(archiveBytes, options);
  }

  private async persistCurrentSettings(): Promise<void> {
    if (typeof this.saveData === "function") {
      await this.saveData(serializeSettingsForSave(this.currentSettings));
    }
  }

  private configureSecretStore(): void {
    const configured = createPluginSecretStore({
      qaMode: this.currentSettings.qaMode === true,
      getObsidianSecretStorage: () =>
        (this.app as { secretStorage?: ObsidianSecretStorageLike } | undefined)?.secretStorage,
      readSettings: () => this.currentSettings,
      writeQaSecrets: async (nextSecrets) => {
        this.currentSettings = { ...this.currentSettings, qaSecrets: nextSecrets };
        await this.persistCurrentSettings();
      },
    });
    this.secretBackend = configured.backend;
    this.secretStore = configured.store;
  }
}
