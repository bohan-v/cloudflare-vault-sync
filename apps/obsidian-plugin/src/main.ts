import { PROTOCOL_VERSION } from "@ocs/protocol";
import {
  type BulkDeleteThreshold,
  type DecryptedRevisionEntry,
  getSyncRuntimeMetadata,
  type SecretStore,
  type SyncRuntimeMetadata,
} from "@ocs/sync-core";
import { type App, Plugin, type PluginManifest } from "obsidian";
import { ConnectionProbeCoordinator } from "./connection-probe.js";
import {
  type ConnectionState,
  cloneDiagnosticsSnapshot,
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
import {
  SECRET_KEY_DEVICE_ID,
  SECRET_KEY_DEVICE_TOKEN,
  SECRET_KEY_VAULT_MASTER_KEY,
} from "./secret-keys.js";
import { createPluginSecretStore, type ObsidianSecretStorageLike } from "./secret-store.js";
import {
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

export { SECRET_KEY_DEVICE_ID, SECRET_KEY_DEVICE_TOKEN, SECRET_KEY_VAULT_MASTER_KEY };
export {
  buildVaultStateDbName,
  IDB_DB_PREFIX,
  IndexedDbSyncStateStore,
  type IndexedDbSyncStateStoreOptions,
  isIndexedDbAvailable,
  resolveObsidianVaultBaseKey,
} from "./idb-state-store.js";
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
  SyncState,
  WebSocketFactory,
};

export type ObsidianCloudSyncPluginOptions = Partial<
  Pick<
    PluginSyncControllerOptions,
    "transport" | "webSocketFactory" | "vaultStorage" | "syncStateStore" | "timers" | "clock"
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
      ...(options.transport ? { transport: options.transport } : {}),
      onStateUpdated: (state, probeErr) => {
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
      ...(options.vaultStorage ? { vaultStorage: options.vaultStorage } : {}),
      ...(options.transport ? { transport: options.transport } : {}),
      ...(options.clock ? { clock: options.clock } : {}),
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

    const barEl = typeof this.addStatusBarItem === "function" ? this.addStatusBarItem() : null;
    this.statusBar = new SyncStatusBar(barEl);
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

  getSecretStore(): SecretStore {
    if (!this.secretStore) this.configureSecretStore();
    if (!this.secretStore) throw new Error("SecretStore failed to initialize");
    return this.secretStore;
  }

  getSettings(): ObsidianCloudSyncSettings {
    const { serverUrl, vaultId, deviceLabel, qaMode, qaSecrets } = this.currentSettings;
    return {
      serverUrl,
      vaultId,
      deviceLabel,
      ...(qaMode === true
        ? { qaMode: true, ...(qaSecrets ? { qaSecrets: { ...qaSecrets } } : {}) }
        : {}),
    };
  }

  async updateSettings(
    patch: Partial<Pick<ObsidianCloudSyncSettings, "serverUrl" | "vaultId" | "deviceLabel">>,
  ): Promise<void> {
    this.currentSettings = {
      ...this.currentSettings,
      ...(patch.serverUrl !== undefined ? { serverUrl: patch.serverUrl } : {}),
      ...(patch.vaultId !== undefined ? { vaultId: patch.vaultId } : {}),
      ...(patch.deviceLabel !== undefined ? { deviceLabel: patch.deviceLabel } : {}),
    };
    if (typeof this.saveData === "function") {
      await this.saveData(serializeSettingsForSave(this.currentSettings));
    }
    this.syncController.handleSettingsUpdated();
  }

  getDiagnostics(): PluginDiagnosticsSnapshot {
    const probe = this.probeCoordinator.getState();
    return cloneDiagnosticsSnapshot({
      pluginId: this.manifest.id || PLUGIN_ID,
      pluginVersion: this.manifest.version,
      protocolVersion: PROTOCOL_VERSION,
      connectionState: probe.connectionState,
      serverUrl: this.currentSettings.serverUrl.trim(),
      vaultId: this.currentSettings.vaultId.trim(),
      secretBackend: this.secretBackend,
      lastHandshake: probe.lastHandshake,
      lastError: this.syncError ?? probe.probeError,
      ...this.syncController.getSnapshot(),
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

  private configureSecretStore(): void {
    const configured = createPluginSecretStore({
      qaMode: this.currentSettings.qaMode === true,
      getObsidianSecretStorage: () =>
        (this.app as { secretStorage?: ObsidianSecretStorageLike } | undefined)?.secretStorage,
      readSettings: () => this.currentSettings,
      writeQaSecrets: async (nextSecrets) => {
        this.currentSettings = { ...this.currentSettings, qaSecrets: nextSecrets };
        if (typeof this.saveData === "function") {
          await this.saveData(serializeSettingsForSave(this.currentSettings));
        }
      },
    });
    this.secretBackend = configured.backend;
    this.secretStore = configured.store;
  }
}
