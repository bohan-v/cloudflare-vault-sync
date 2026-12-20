import {
  type Clock,
  type HttpTransport,
  InMemorySyncStateStore,
  type SchedulerTimerHost,
  type SecretStore,
  SyncApiError,
  type SyncEngine,
  type SyncStateStore,
  type VaultStorage,
} from "@ocs/sync-core";
import type { App } from "obsidian";
import type { SyncState } from "./diagnostics.js";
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

export interface PairDeviceOptions {
  readonly pairingCode: string;
  readonly vaultMasterKeyBase64Url?: string;
}

export interface SyncControllerDiagnostics {
  readonly enrolledDeviceId: string | null;
  readonly syncState: SyncState;
  readonly lastSyncedSeq: number;
  readonly trackedFileCount: number;
  readonly wsConnected: boolean;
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
  private session: ActiveSyncSession | null = null;
  private boundVaultId: string | null = null;
  private enrolledDeviceId: string | null = null;
  private syncState: SyncState = "idle";
  private lastSyncedSeq = 0;
  private trackedFileCount = 0;
  private wsConnected = false;
  private unloaded = false;

  constructor(options: PluginSyncControllerOptions) {
    this.opts = options;
    this.stateStore = options.syncStateStore ?? new InMemorySyncStateStore();
  }

  getSnapshot(): SyncControllerDiagnostics {
    return {
      enrolledDeviceId: this.enrolledDeviceId,
      syncState: this.syncState,
      lastSyncedSeq: this.lastSyncedSeq,
      trackedFileCount: this.trackedFileCount,
      wsConnected: this.wsConnected,
    };
  }

  async initializeOnLoad(): Promise<boolean> {
    this.unloaded = false;
    const { serverUrl, vaultId } = this.opts.getSettings();
    const cleanUrl = serverUrl.trim();
    const cleanVault = vaultId.trim();
    const saved = await this.stateStore.load();
    const matchesSavedVault =
      saved.vaultId === undefined || (cleanVault.length > 0 && saved.vaultId === cleanVault);
    this.lastSyncedSeq = matchesSavedVault ? saved.lastSyncedSeq : 0;
    this.trackedFileCount = matchesSavedVault ? Object.keys(saved.filesByPath).length : 0;

    let store: SecretStore;
    try {
      store = this.opts.getSecretStore();
      this.enrolledDeviceId = await readStoredDeviceId(
        store,
        cleanVault.length > 0 ? cleanVault : undefined,
      );
    } catch {
      return false;
    }

    if (cleanUrl.length === 0 || cleanVault.length === 0) return false;
    const creds = await readStoredSyncCredentials(store, cleanVault);
    if (!creds) return false;
    if (creds.deviceId !== null) this.enrolledDeviceId = creds.deviceId;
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
      await this.resetVaultStateIfChanged(vaultId);
      this.enrolledDeviceId = enrolled.deviceId;
      this.syncState = "idle";
      this.opts.onSyncError(null);
      this.activateSession(serverUrl, vaultId, enrolled.deviceToken, enrolled.vaultMasterKey);
      await this.opts.runHandshakeProbe();
      await this.syncNow();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Device pairing failed";
      if (this.session === null) {
        this.syncState = err instanceof SyncApiError && err.isRevoked ? "revoked" : "error";
      }
      this.opts.onSyncError(msg);
      throw err;
    }
  }

  async syncNow(): Promise<void> {
    if (this.unloaded || this.syncState === "revoked") return;
    const active = await this.ensureSessionReady();
    if (!active) return;
    try {
      await active.scheduler.flushNow();
    } catch (err) {
      this.applySyncFailure(err);
    }
  }

  handleSettingsUpdated(): void {
    const { serverUrl, vaultId } = this.opts.getSettings();
    const cleanUrl = serverUrl.trim();
    const cleanVault = vaultId.trim();
    if (this.session && !this.session.key.startsWith(`${cleanUrl}|${cleanVault}|`)) {
      this.teardownActiveSession();
    }
    if (this.boundVaultId !== null && this.boundVaultId !== cleanVault) {
      this.enrolledDeviceId = null;
      this.lastSyncedSeq = 0;
      this.trackedFileCount = 0;
      this.syncState = "idle";
      this.opts.onSyncError(null);
    }
  }

  private async resetVaultStateIfChanged(vaultId: string): Promise<void> {
    if (await resetStateStoreOnVaultChange(this.stateStore, vaultId, this.boundVaultId)) {
      this.lastSyncedSeq = 0;
      this.trackedFileCount = 0;
    }
    this.boundVaultId = vaultId;
  }

  shutdown(): void {
    this.unloaded = true;
    const current = this.session;
    this.session = null;
    this.wsConnected = false;
    disposeSyncSession(current, true);
  }

  private async ensureSessionReady(): Promise<ActiveSyncSession | null> {
    const { serverUrl, vaultId } = this.opts.getSettings();
    const cleanUrl = serverUrl.trim();
    const cleanVault = vaultId.trim();
    if (cleanUrl.length === 0 || cleanVault.length === 0) return null;
    const creds = await readStoredSyncCredentials(this.opts.getSecretStore(), cleanVault).catch(
      () => null,
    );
    if (!creds) return null;
    if (creds.deviceId !== null) this.enrolledDeviceId = creds.deviceId;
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
    const scopedStore = createVaultScopedStateStore(
      this.stateStore,
      vaultId,
      () => created !== null && this.session === created,
    );
    created = createActiveSyncSession({
      ...this.opts,
      serverUrl,
      vaultId,
      deviceToken,
      vaultMasterKey,
      stateStore: scopedStore,
      runEngineCycle: (engine) => this.executeEngineCycle(engine),
      getLastSyncedSeq: () => this.lastSyncedSeq,
      onBackgroundError: (err) => this.applySyncFailure(err),
      onWsConnectionChange: (connected) => {
        this.wsConnected = connected;
      },
      onRevoked: (reason) => {
        this.syncState = "revoked";
        this.opts.onSyncError(reason);
        this.teardownActiveSession();
      },
    });
    this.session = created;
    return created;
  }

  private isRevoked(): boolean {
    return this.syncState === "revoked";
  }

  private async executeEngineCycle(engine: SyncEngine): Promise<void> {
    if (this.isRevoked() || (this.session !== null && this.session.engine !== engine)) return;
    if (!this.unloaded) this.syncState = "syncing";
    const result = await engine.syncOnce();
    if (this.isRevoked() || (this.session !== null && this.session.engine !== engine)) return;
    this.lastSyncedSeq = result.lastSyncedSeq;
    this.trackedFileCount = result.trackedFileCount;
    if (this.unloaded) return;
    if (result.conflicts.length > 0) {
      this.syncState = "conflict";
      this.opts.onSyncError(result.conflicts[0]?.message ?? "Sync conflict detected");
      return;
    }
    this.syncState = "idle";
    this.opts.onSyncError(null);
  }

  private applySyncFailure(err: unknown): void {
    const msg = err instanceof Error ? err.message : "Sync failed";
    if (err instanceof SyncApiError && err.isRevoked) {
      this.syncState = "revoked";
      this.opts.onSyncError(msg);
      this.teardownActiveSession();
      return;
    }
    this.syncState =
      err instanceof SyncApiError && err.status === undefined && err.retryable
        ? "offline"
        : "error";
    this.opts.onSyncError(msg);
  }

  private teardownActiveSession(): void {
    const current = this.session;
    this.session = null;
    this.wsConnected = false;
    disposeSyncSession(current, false);
  }
}
