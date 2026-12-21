import {
  getSyncRuntimeMetadata,
  normalizeSelectiveCheckoutPolicy,
  type SecretStore,
  type SyncRuntimeMetadata,
} from "@ocs/sync-core";
import { type App, Plugin, type PluginManifest } from "obsidian";
import type { ConnectionProbeCoordinator } from "./connection-probe.js";
import { buildPluginDiagnosticsSnapshot } from "./diagnostics.js";
import {
  openPluginDevicePairingModal,
  openPluginSyncInspector,
  registerCloudSyncCommands,
} from "./plugin-commands.js";
import {
  type BulkDeleteThreshold,
  createPluginCoordinators,
  type DecryptedRevisionEntry,
  type DevicePairingModal,
  type ObsidianCloudSyncPluginOptions,
  type ObsidianCloudSyncSettings,
  type ObsidianCloudSyncSettingsPatch,
  type PairDeviceOptions,
  type PluginBackupPassphraseOptions,
  type PluginDiagnosticsSnapshot,
  type PluginRestoreRevisionOptions,
  type PluginRestoreRevisionOutcome,
  type SecretBackendKind,
  type SelectiveCheckoutPolicy,
  type SyncInspectorModal,
  SyncStatusBar,
  type UpdateSelectiveCheckoutOptions,
} from "./plugin-wiring.js";
import type { PluginRecoveryService } from "./recovery-service.js";
import { createPluginSecretStore, type ObsidianSecretStorageLike } from "./secret-store.js";
import {
  applySettingsPatch,
  clonePublicSettings,
  DEFAULT_SETTINGS,
  normalizeSettings,
  ObsidianCloudSyncSettingTab,
  serializeSettingsForSave,
} from "./settings.js";
import type { PluginSyncController } from "./sync-controller.js";

export const PLUGIN_ID = "cloudflare-vault-sync";
export * from "./plugin-wiring.js";

export default class ObsidianCloudSyncPlugin extends Plugin {
  private readonly probeCoordinator: ConnectionProbeCoordinator;
  private readonly syncController: PluginSyncController;
  private readonly recoveryService: PluginRecoveryService;
  private readonly diagnosticsListeners = new Set<() => void>();
  private runtimeMetadata: SyncRuntimeMetadata | null = null;
  private currentSettings: ObsidianCloudSyncSettings = { ...DEFAULT_SETTINGS };
  private secretStore: SecretStore | null = null;
  private secretBackend: SecretBackendKind = "obsidian-keychain";
  private statusBar: SyncStatusBar = new SyncStatusBar(null);
  private syncError: string | null = null;
  private settingsChain: Promise<void> = Promise.resolve();
  private unloaded = false;

  constructor(app: App, manifest: PluginManifest, options: ObsidianCloudSyncPluginOptions = {}) {
    super(app, manifest);
    const coordinators = createPluginCoordinators({
      app,
      manifest,
      options,
      getSettings: () => this.currentSettings,
      getSecretStore: () => this.getSecretStore(),
      setSyncError: (msg) => {
        this.syncError = msg;
      },
      notifyDiagnosticsChanged: () => this.notifyDiagnosticsChanged(),
      probeConnection: () => this.probeConnection(),
      syncNow: () => this.syncNow(),
      getDiagnostics: () => this.getDiagnostics(),
    });
    this.probeCoordinator = coordinators.probeCoordinator;
    this.syncController = coordinators.syncController;
    this.recoveryService = coordinators.recoveryService;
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

    this.statusBar.dispose();
    const statusEl = typeof this.addStatusBarItem === "function" ? this.addStatusBarItem() : null;
    this.statusBar = new SyncStatusBar(statusEl, {
      onOpenInspector: () => this.openSyncInspector(),
    });
    this.notifyDiagnosticsChanged();
    if (typeof this.addSettingTab === "function") {
      this.addSettingTab(new ObsidianCloudSyncSettingTab(this.app, this, this));
    }
    registerCloudSyncCommands(this, this);
    const autoStarted = await this.syncController.initializeOnLoad();
    if (!autoStarted && this.currentSettings.serverUrl.trim().length > 0) {
      void this.probeConnection();
    }
  }

  override onunload(): void {
    this.unloaded = true;
    this.statusBar.dispose();
    this.diagnosticsListeners.clear();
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
  subscribeDiagnostics(listener: () => void): () => void {
    this.diagnosticsListeners.add(listener);
    return () => void this.diagnosticsListeners.delete(listener);
  }
  openSyncInspector(): SyncInspectorModal {
    return openPluginSyncInspector(this.app, this);
  }
  openDevicePairingModal(onPaired?: () => void): DevicePairingModal {
    return openPluginDevicePairingModal(this.app, this, onPaired);
  }
  private enqueueSettingsWork<T>(work: () => Promise<T>): Promise<T> {
    const next = this.settingsChain.then(work, work);
    this.settingsChain = next.catch(() => undefined).then(() => undefined);
    return next;
  }

  updateSettings(patch: ObsidianCloudSyncSettingsPatch): Promise<void> {
    this.currentSettings = applySettingsPatch(this.currentSettings, patch);
    this.notifyDiagnosticsChanged();
    return this.enqueueSettingsWork(async () => {
      await this.persistCurrentSettings();
      await this.syncController.handleSettingsUpdated();
      this.notifyDiagnosticsChanged();
    });
  }

  updateSelectiveCheckout(
    policy: SelectiveCheckoutPolicy,
    options?: UpdateSelectiveCheckoutOptions,
  ): Promise<PluginDiagnosticsSnapshot> {
    const normalized = normalizeSelectiveCheckoutPolicy(policy);
    this.currentSettings = applySettingsPatch(this.currentSettings, {
      selectiveCheckout: normalized,
    });
    this.notifyDiagnosticsChanged();
    return this.enqueueSettingsWork(async () => {
      await this.persistCurrentSettings();
      await this.syncController.applySelectiveCheckout(normalized, options);
      this.notifyDiagnosticsChanged();
      return this.getDiagnostics();
    });
  }

  getDiagnostics(): PluginDiagnosticsSnapshot {
    const checkout = this.currentSettings.selectiveCheckout;
    return buildPluginDiagnosticsSnapshot({
      pluginId: this.manifest.id || PLUGIN_ID,
      pluginVersion: this.manifest.version,
      serverUrl: this.currentSettings.serverUrl,
      vaultId: this.currentSettings.vaultId,
      secretBackend: this.secretBackend,
      ...(checkout !== undefined ? { selectiveCheckout: checkout } : {}),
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

  private notifyDiagnosticsChanged(): void {
    if (this.unloaded) return;
    this.statusBar.updateDiagnostics(this.getDiagnostics());
    for (const listener of this.diagnosticsListeners) listener();
  }
  private async persistCurrentSettings(): Promise<void> {
    if (typeof this.saveData === "function")
      await this.saveData(serializeSettingsForSave(this.currentSettings));
  }

  private configureSecretStore(): void {
    const appWithSecrets = this.app as { secretStorage?: ObsidianSecretStorageLike } | undefined;
    const configured = createPluginSecretStore({
      qaMode: this.currentSettings.qaMode === true,
      getObsidianSecretStorage: () => appWithSecrets?.secretStorage,
      readSettings: () => this.currentSettings,
      writeQaSecrets: async (qaSecrets) => {
        this.currentSettings = { ...this.currentSettings, qaSecrets };
        await this.persistCurrentSettings();
      },
    });
    this.secretBackend = configured.backend;
    this.secretStore = configured.store;
  }
}
