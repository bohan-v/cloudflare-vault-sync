import {
  type BulkDeleteThreshold,
  type Clock,
  classifySyncError,
  type HttpTransport,
  type SchedulerTimerHost,
  type SecretStore,
  type SyncEngine,
  type SyncStateStore,
  type VaultStorage,
} from "@ocs/sync-core";
import type { App } from "obsidian";
import { type SyncControllerDiagnostics, SyncTelemetryTracker } from "./diagnostics.js";
import { createDefaultPluginStateStore } from "./idb-state-store.js";
import {
  readStoredDeviceId,
  readStoredSyncCredentials,
  requestPairingTokensForDevice,
  saveStoredSyncCredentials,
} from "./secret-keys.js";
import type { ObsidianCloudSyncSettings } from "./settings.js";
import {
  type ActiveSyncSession,
  createActiveSyncSession,
  createVaultScopedStateStore,
  disposeSyncSession,
  resetStateStoreOnVaultChange,
} from "./sync-session.js";
import type { WebSocketFactory } from "./ws-live-client.js";

export type { SyncControllerDiagnostics };

export interface PairDeviceOptions {
  readonly pairingCode: string;
  readonly vaultMasterKeyBase64Url?: string;
}

export interface PluginSyncControllerOptions {
  readonly app: App;
  readonly getSettings: () => ObsidianCloudSyncSettings;
  readonly getSecretStore: () => SecretStore;
  readonly onSyncError: (message: string | null) => void;
  readonly runHandshakeProbe: () => Promise<void>;
  readonly transport?: HttpTransport;
  readonly webSocketFactory?: WebSocketFactory;
  readonly vaultStorage?: VaultStorage;
  readonly syncStateStore?: SyncStateStore;
  readonly timers?: SchedulerTimerHost;
  readonly clock?: Clock;
}

export class PluginSyncController {
  private readonly opts: PluginSyncControllerOptions;
  private readonly stateStore: SyncStateStore;
  private readonly closeOwnedStore: () => void;
  private readonly telemetry = new SyncTelemetryTracker();
  private session: ActiveSyncSession | null = null;
  private boundVaultId: string | null = null;
  private unloaded = false;

  constructor(options: PluginSyncControllerOptions) {
    this.opts = options;
    const storeBinding = createDefaultPluginStateStore({
      app: options.app,
      getVaultId: () => this.opts.getSettings().vaultId,
      ...(options.syncStateStore ? { override: options.syncStateStore } : {}),
    });
    this.stateStore = storeBinding.stateStore;
    this.closeOwnedStore = storeBinding.close;
  }

  getStateStore(): SyncStateStore {
    return this.stateStore;
  }

  getSnapshot(): SyncControllerDiagnostics {
    return this.telemetry.toSnapshot();
  }

  configureBulkDeleteThreshold(threshold: BulkDeleteThreshold): void {
    const validated = this.telemetry.setBulkDeleteThreshold(threshold);
    this.session?.engine.configureBulkDeleteThreshold(validated);
  }

  async approvePendingBulkDelete(): Promise<void> {
    this.telemetry.pendingBulkApproval = true;
    this.session?.engine.approvePendingBulkDelete();
    try {
      await this.syncNow();
    } finally {
      this.telemetry.pendingBulkApproval = false;
    }
  }

  notifyLocalFilesRestored(): void {
    this.session?.scheduler.notifyLocalMutation();
  }

  async initializeOnLoad(): Promise<boolean> {
    this.unloaded = false;
    const cleanUrl = this.opts.getSettings().serverUrl.trim();
    const cleanVault = this.opts.getSettings().vaultId.trim();
    const saved = await this.stateStore.load();
    const matchesVault =
      saved.vaultId === undefined || (cleanVault.length > 0 && saved.vaultId === cleanVault);
    if (matchesVault) this.telemetry.applySavedSnapshot(saved);
    else this.telemetry.resetVaultCounters();

    let store: SecretStore;
    try {
      store = this.opts.getSecretStore();
      this.telemetry.enrolledDeviceId = await readStoredDeviceId(
        store,
        cleanVault.length > 0 ? cleanVault : undefined,
      );
    } catch {
      return false;
    }

    if (cleanUrl.length === 0 || cleanVault.length === 0) return false;
    const creds = await readStoredSyncCredentials(store, cleanVault);
    if (!creds) return false;
    if (creds.deviceId !== null) this.telemetry.enrolledDeviceId = creds.deviceId;
    this.boundVaultId = cleanVault;
    this.activateSession(cleanUrl, cleanVault, creds.deviceToken, creds.vaultMasterKey);
    void this.opts.runHandshakeProbe().then(() => this.syncNow());
    return true;
  }

  async pairDevice(options: PairDeviceOptions): Promise<void> {
    const settings = this.opts.getSettings();
    const serverUrl = settings.serverUrl.trim();
    const vaultId = settings.vaultId.trim();
    if (serverUrl.length === 0 || vaultId.length === 0) {
      throw new Error("Configure both serverUrl and vaultId before pairing a device");
    }
    try {
      const enrolled = await requestPairingTokensForDevice({
        serverUrl,
        vaultId,
        pairingCode: options.pairingCode,
        deviceLabel: settings.deviceLabel,
        ...(options.vaultMasterKeyBase64Url !== undefined
          ? { vaultMasterKeyBase64Url: options.vaultMasterKeyBase64Url }
          : {}),
        ...(this.opts.transport ? { transport: this.opts.transport } : {}),
      });
      this.teardownActiveSession();
      await saveStoredSyncCredentials(this.opts.getSecretStore(), { ...enrolled, vaultId });
      if (await resetStateStoreOnVaultChange(this.stateStore, vaultId, this.boundVaultId)) {
        this.telemetry.resetVaultCounters();
      }
      this.boundVaultId = vaultId;
      this.telemetry.enrolledDeviceId = enrolled.deviceId;
      this.telemetry.syncState = "idle";
      this.opts.onSyncError(null);
      this.activateSession(serverUrl, vaultId, enrolled.deviceToken, enrolled.vaultMasterKey);
      await this.opts.runHandshakeProbe();
      await this.syncNow();
    } catch (err) {
      const classified = classifySyncError(err);
      if (this.session === null) {
        this.telemetry.syncState = classified.category === "revoked" ? "revoked" : "error";
      }
      this.opts.onSyncError(classified.message);
      throw err;
    }
  }

  async syncNow(): Promise<void> {
    if (this.unloaded || this.telemetry.syncState === "revoked") return;
    const active = await this.ensureSessionReady();
    if (!active) return;
    try {
      await active.scheduler.flushNow();
    } catch (err) {
      this.applySyncFailure(err);
    }
  }

  handleSettingsUpdated(): void {
    const cleanUrl = this.opts.getSettings().serverUrl.trim();
    const cleanVault = this.opts.getSettings().vaultId.trim();
    if (this.session && !this.session.key.startsWith(`${cleanUrl}|${cleanVault}|`)) {
      this.teardownActiveSession();
    }
    if (this.boundVaultId !== null && this.boundVaultId !== cleanVault) {
      this.closeOwnedStore();
      this.telemetry.enrolledDeviceId = null;
      this.telemetry.resetVaultCounters();
      this.telemetry.syncState = "idle";
      this.opts.onSyncError(null);
    }
  }

  shutdown(): void {
    this.unloaded = true;
    this.telemetry.pendingBulkApproval = false;
    const current = this.session;
    this.session = null;
    this.telemetry.wsConnected = false;
    disposeSyncSession(current, false);
    this.closeOwnedStore();
  }

  private async ensureSessionReady(): Promise<ActiveSyncSession | null> {
    const cleanUrl = this.opts.getSettings().serverUrl.trim();
    const cleanVault = this.opts.getSettings().vaultId.trim();
    if (cleanUrl.length === 0 || cleanVault.length === 0) return null;
    const creds = await readStoredSyncCredentials(this.opts.getSecretStore(), cleanVault).catch(
      () => null,
    );
    if (!creds) return null;
    if (creds.deviceId !== null) this.telemetry.enrolledDeviceId = creds.deviceId;
    this.boundVaultId = cleanVault;

    const desiredKey = `${cleanUrl}|${cleanVault}|${creds.deviceToken}`;
    if (this.session && this.session.key === desiredKey) return this.session;
    return this.activateSession(cleanUrl, cleanVault, creds.deviceToken, creds.vaultMasterKey);
  }

  private activateSession(
    serverUrl: string,
    vaultId: string,
    deviceToken: string,
    vaultMasterKey: Uint8Array<ArrayBuffer>,
  ): ActiveSyncSession {
    this.teardownActiveSession();
    let created: ActiveSyncSession | null = null;
    const scopedStore = createVaultScopedStateStore({
      baseStore: this.stateStore,
      vaultId,
      isSessionActive: () => created !== null && this.session === created,
      onStateSaved: (snap) => this.telemetry.applySavedSnapshot(snap),
    });
    const deviceId = this.telemetry.enrolledDeviceId;
    created = createActiveSyncSession({
      ...this.opts,
      serverUrl,
      vaultId,
      deviceToken,
      ...(deviceId !== null ? { deviceId } : {}),
      vaultMasterKey,
      stateStore: scopedStore,
      bulkDeleteThreshold: this.telemetry.bulkDeleteThreshold,
      runEngineCycle: (engine) => this.executeEngineCycle(engine),
      getLastSyncedSeq: () => this.telemetry.lastSyncedSeq,
      onBackgroundError: (err) => this.applySyncFailure(err),
      onWsConnectionChange: (connected) => {
        this.telemetry.wsConnected = connected;
        if (connected && this.telemetry.syncState === "offline" && !this.unloaded) {
          void created?.scheduler.flushNow().catch(() => undefined);
        }
      },
      onRevoked: (reason) => {
        this.telemetry.syncState = "revoked";
        this.opts.onSyncError(reason);
        this.teardownActiveSession();
      },
    });
    if (this.telemetry.pendingBulkApproval) created.engine.approvePendingBulkDelete();
    this.session = created;
    return created;
  }

  private async executeEngineCycle(engine: SyncEngine): Promise<void> {
    const isStale = () =>
      this.unloaded ||
      this.telemetry.syncState === "revoked" ||
      this.session === null ||
      this.session.engine !== engine;
    if (isStale()) return;
    if (!this.unloaded) this.telemetry.syncState = "syncing";
    if (this.telemetry.pendingBulkApproval) {
      engine.approvePendingBulkDelete();
      this.telemetry.pendingBulkApproval = false;
    }
    const result = await engine.syncOnce();
    if (isStale()) return;
    const errMessage = this.telemetry.applyCycleResult(result);
    if (!this.unloaded) this.opts.onSyncError(errMessage);
  }

  private applySyncFailure(err: unknown): void {
    const { message, isRevoked } = this.telemetry.applyError(err);
    this.opts.onSyncError(message);
    if (isRevoked) this.teardownActiveSession();
  }

  private teardownActiveSession(): void {
    const current = this.session;
    this.session = null;
    this.telemetry.wsConnected = false;
    this.telemetry.pendingBulkApproval = false;
    disposeSyncSession(current, false);
  }
}
