import {
  type Clock,
  decodeVaultMasterKey,
  generateVaultMasterKey,
  type HttpTransport,
  InMemorySyncStateStore,
  pairDevice,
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
  detectObsidianPlatform,
  readStoredDeviceId,
  readStoredSyncCredentials,
  saveStoredSyncCredentials,
} from "./secret-keys.js";
import type { ObsidianCloudSyncSettings } from "./settings.js";
import { type ActiveSyncSession, createActiveSyncSession } from "./sync-session.js";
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
    const saved = await this.stateStore.load();
    this.lastSyncedSeq = saved.lastSyncedSeq;
    this.trackedFileCount = Object.keys(saved.filesByPath).length;

    let store: SecretStore;
    try {
      store = this.opts.getSecretStore();
      this.enrolledDeviceId = await readStoredDeviceId(store);
    } catch {
      return false;
    }

    const { serverUrl, vaultId } = this.opts.getSettings();
    if (serverUrl.trim().length === 0 || vaultId.trim().length === 0) return false;
    const creds = await readStoredSyncCredentials(store);
    if (!creds) return false;
    if (creds.deviceId !== null) this.enrolledDeviceId = creds.deviceId;

    this.activateSession(serverUrl.trim(), vaultId.trim(), creds.deviceToken, creds.vaultMasterKey);
    void (async () => {
      await this.opts.runHandshakeProbe();
      await this.syncNow();
    })();
    return true;
  }

  async pairDevice(options: PairDeviceOptions): Promise<void> {
    const settings = this.opts.getSettings();
    const serverUrl = settings.serverUrl.trim();
    const vaultId = settings.vaultId.trim();
    if (serverUrl.length === 0 || vaultId.length === 0) {
      throw new Error("Configure both serverUrl and vaultId before pairing a device");
    }
    const vmk =
      options.vaultMasterKeyBase64Url !== undefined
        ? decodeVaultMasterKey(options.vaultMasterKeyBase64Url)
        : generateVaultMasterKey();

    try {
      const paired = await pairDevice({
        serverUrl,
        vaultId,
        pairingCode: options.pairingCode.trim(),
        deviceLabel: settings.deviceLabel.trim() || "Obsidian Device",
        platform: detectObsidianPlatform(),
        ...(this.opts.transport ? { transport: this.opts.transport } : {}),
      });
      await saveStoredSyncCredentials(this.opts.getSecretStore(), {
        deviceToken: paired.deviceToken,
        deviceId: paired.deviceId,
        vaultMasterKey: vmk,
      });
      this.enrolledDeviceId = paired.deviceId;
      this.syncState = "idle";
      this.opts.onSyncError(null);
      this.activateSession(serverUrl, vaultId, paired.deviceToken, vmk);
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

  shutdown(): void {
    this.unloaded = true;
    const current = this.session;
    this.session = null;
    this.wsConnected = false;
    if (!current) return;
    current.detachListeners();
    current.wsClient.close();
    void current.scheduler.flushAndStop().catch(() => undefined);
  }

  private async ensureSessionReady(): Promise<ActiveSyncSession | null> {
    const { serverUrl, vaultId } = this.opts.getSettings();
    const cleanUrl = serverUrl.trim();
    const cleanVault = vaultId.trim();
    if (cleanUrl.length === 0 || cleanVault.length === 0) return null;
    const creds = await readStoredSyncCredentials(this.opts.getSecretStore()).catch(() => null);
    if (!creds) return null;
    if (creds.deviceId !== null) this.enrolledDeviceId = creds.deviceId;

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
    const session = createActiveSyncSession({
      app: this.opts.app,
      serverUrl,
      vaultId,
      deviceToken,
      vaultMasterKey,
      stateStore: this.stateStore,
      ...(this.opts.vaultStorage ? { vaultStorage: this.opts.vaultStorage } : {}),
      ...(this.opts.transport ? { transport: this.opts.transport } : {}),
      ...(this.opts.webSocketFactory ? { webSocketFactory: this.opts.webSocketFactory } : {}),
      ...(this.opts.timers ? { timers: this.opts.timers } : {}),
      ...(this.opts.clock ? { clock: this.opts.clock } : {}),
      runEngineCycle: (engine) => this.executeEngineCycle(engine),
      getLastSyncedSeq: () => this.lastSyncedSeq,
      onBackgroundError: (err) => this.applySyncFailure(err),
      onWsConnectionChange: (connected) => {
        this.wsConnected = connected;
      },
      onRevoked: (reason) => this.markRevoked(reason),
    });
    this.session = session;
    return session;
  }

  private isRevoked(): boolean {
    return this.syncState === "revoked";
  }

  private async executeEngineCycle(engine: SyncEngine): Promise<void> {
    if (this.isRevoked()) return;
    if (this.session !== null && this.session.engine !== engine) return;
    if (!this.unloaded) {
      this.syncState = "syncing";
    }
    const result = await engine.syncOnce();
    if (this.isRevoked() || (this.session !== null && this.session.engine !== engine)) {
      return;
    }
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
    if (err instanceof SyncApiError) {
      if (err.isRevoked) {
        this.markRevoked(msg);
        return;
      }
      if (err.status === undefined && err.retryable) {
        this.syncState = "offline";
        this.opts.onSyncError(msg);
        return;
      }
    }
    this.syncState = "error";
    this.opts.onSyncError(msg);
  }

  private markRevoked(reason: string): void {
    this.syncState = "revoked";
    this.opts.onSyncError(reason);
    this.teardownActiveSession();
  }

  private teardownActiveSession(): void {
    const current = this.session;
    this.session = null;
    this.wsConnected = false;
    if (!current) return;
    current.detachListeners();
    current.wsClient.close();
    current.scheduler.stop();
  }
}
