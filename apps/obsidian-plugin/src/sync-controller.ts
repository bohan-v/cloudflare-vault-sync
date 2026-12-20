import type { HandshakeResponse } from "@ocs/protocol";
import {
  type BulkDeleteThreshold,
  classifySyncError,
  type SelectiveCheckoutPolicy,
  type SyncEngine,
  type SyncStateStore,
  type UpdateSelectiveCheckoutOptions,
} from "@ocs/sync-core";
import { type SyncControllerDiagnostics, SyncTelemetryTracker } from "./diagnostics.js";
import { createDefaultPluginStateStore } from "./idb-state-store.js";
import {
  enrollAndSaveVaultCredentials,
  loadInitialVaultCredentials,
  type PairDeviceOptions,
  readReadySessionTarget,
  type StoredSyncCredentials,
} from "./secret-keys.js";
import {
  type ActiveSyncSession,
  bindManagedSyncSession,
  buildSyncSessionKey,
  disposeSyncSession,
  type PluginSyncControllerOptions,
  resetStateStoreOnVaultChange,
} from "./sync-session.js";

export type { PairDeviceOptions, PluginSyncControllerOptions, SyncControllerDiagnostics };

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
  notifyLocalFilesRestored(): void {
    this.session?.scheduler.notifyLocalMutation();
  }

  private isHalted(): boolean {
    const s = this.telemetry.syncState;
    return this.unloaded || s === "revoked" || s === "upgrade_required";
  }

  configureBulkDeleteThreshold(threshold: BulkDeleteThreshold): void {
    this.session?.engine.configureBulkDeleteThreshold(
      this.telemetry.setBulkDeleteThreshold(threshold),
    );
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

  handleHandshakeEvaluated(handshake: HandshakeResponse | null, probeError: string | null): void {
    const action = this.telemetry.evaluateHandshake(handshake);
    if (action === "upgrade_required") {
      this.opts.onSyncError(probeError);
      this.teardownActiveSession();
    } else if (action === "cleared") {
      this.opts.onSyncError(null);
    }
  }

  async initializeOnLoad(): Promise<boolean> {
    this.unloaded = false;
    const cleanUrl = this.opts.getSettings().serverUrl.trim();
    const cleanVault = this.opts.getSettings().vaultId.trim();
    const saved = await this.stateStore.load();
    if (saved.vaultId === undefined || (cleanVault.length > 0 && saved.vaultId === cleanVault)) {
      this.telemetry.applySavedSnapshot(saved);
    } else {
      this.telemetry.resetVaultCounters();
    }
    const loaded = await loadInitialVaultCredentials({
      getSecretStore: this.opts.getSecretStore,
      serverUrl: cleanUrl,
      vaultId: cleanVault,
    });
    if (!loaded) return false;
    this.telemetry.enrolledDeviceId = loaded.enrolledDeviceId;
    if (!loaded.creds) return false;
    this.boundVaultId = cleanVault;
    void this.startInitialProbeAndSync();
    return true;
  }

  private async startInitialProbeAndSync(): Promise<void> {
    await this.opts.runHandshakeProbe();
    if (this.isHalted()) return;
    await this.syncNow();
  }

  async pairDevice(options: PairDeviceOptions): Promise<void> {
    const { serverUrl: rawUrl, vaultId: rawVault, deviceLabel } = this.opts.getSettings();
    const [serverUrl, vaultId] = [rawUrl.trim(), rawVault.trim()];
    if (!serverUrl || !vaultId) {
      throw new Error("Configure both serverUrl and vaultId before pairing a device");
    }
    try {
      const enrolled = await enrollAndSaveVaultCredentials({
        ...options,
        store: this.opts.getSecretStore(),
        serverUrl,
        vaultId,
        deviceLabel,
        ...(this.opts.transport ? { transport: this.opts.transport } : {}),
      });
      this.teardownActiveSession();
      if (await resetStateStoreOnVaultChange(this.stateStore, vaultId, this.boundVaultId)) {
        this.telemetry.resetVaultCounters();
      }
      this.boundVaultId = vaultId;
      this.telemetry.enrolledDeviceId = enrolled.deviceId;
      this.telemetry.syncState = "idle";
      this.telemetry.requiredClientFormatVersion = null;
      this.opts.onSyncError(null);
      await this.opts.runHandshakeProbe();
      if (this.isHalted()) return;
      this.activateSession(serverUrl, vaultId, enrolled);
      await this.syncNow();
    } catch (err) {
      if (this.session === null) this.telemetry.applyError(err);
      this.opts.onSyncError(classifySyncError(err).message);
      throw err;
    }
  }

  private async runGuarded(action: (active: ActiveSyncSession) => Promise<void>): Promise<void> {
    if (this.isHalted()) return;
    const active = await this.ensureSessionReady();
    if (!active) return;
    try {
      await action(active);
    } catch (err) {
      this.applySyncFailure(err);
    }
  }

  applySelectiveCheckout(
    policy: SelectiveCheckoutPolicy,
    options?: UpdateSelectiveCheckoutOptions,
  ): Promise<void> {
    return this.runGuarded(async (active) => {
      const summary = await active.engine.reconcileSelectiveCheckout(policy, options);
      if (summary.needsFollowUpPush) await active.scheduler.flushNow();
    });
  }

  syncNow(): Promise<void> {
    return this.runGuarded((active) => active.scheduler.flushNow());
  }

  handleSettingsUpdated(): void {
    const { serverUrl, vaultId, selectiveCheckout } = this.opts.getSettings();
    const [cleanUrl, cleanVault] = [serverUrl.trim(), vaultId.trim()];
    if (this.session && !this.session.key.startsWith(`${cleanUrl}|${cleanVault}|`)) {
      this.teardownActiveSession();
    } else if (this.session && selectiveCheckout !== undefined) {
      this.session.engine.configureSelectiveCheckout(selectiveCheckout);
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
    this.teardownActiveSession();
    this.closeOwnedStore();
  }

  private async ensureSessionReady(): Promise<ActiveSyncSession | null> {
    const settings = this.opts.getSettings();
    const target = await readReadySessionTarget({
      getSecretStore: this.opts.getSecretStore,
      serverUrl: settings.serverUrl,
      vaultId: settings.vaultId,
    });
    if (!target) return null;
    if (target.creds.deviceId !== null) this.telemetry.enrolledDeviceId = target.creds.deviceId;
    this.boundVaultId = target.cleanVault;
    const desiredKey = buildSyncSessionKey(
      target.cleanUrl,
      target.cleanVault,
      target.creds.deviceToken,
      this.opts.clientFormatVersion,
    );
    if (this.session?.key === desiredKey) return this.session;
    return this.activateSession(target.cleanUrl, target.cleanVault, target.creds);
  }

  private activateSession(
    serverUrl: string,
    vaultId: string,
    creds: StoredSyncCredentials,
  ): ActiveSyncSession {
    this.teardownActiveSession();
    const selectiveCheckout = this.opts.getSettings().selectiveCheckout;
    this.session = bindManagedSyncSession({
      baseOpts: this.opts,
      baseStateStore: this.stateStore,
      telemetry: this.telemetry,
      serverUrl,
      vaultId,
      deviceToken: creds.deviceToken,
      ...(selectiveCheckout ? { selectiveCheckout } : {}),
      vaultMasterKey: creds.vaultMasterKey,
      isCurrentSession: (cand) => this.session === cand,
      isUnloaded: () => this.unloaded,
      runEngineCycle: (engine) => this.executeEngineCycle(engine),
      onSyncFailure: (err) => this.applySyncFailure(err),
      onTeardown: () => this.teardownActiveSession(),
    });
    return this.session;
  }

  private async executeEngineCycle(engine: SyncEngine): Promise<void> {
    const isStale = () => this.isHalted() || this.session?.engine !== engine;
    if (isStale()) return;
    this.telemetry.syncState = "syncing";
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
    const { message, isRevoked, isUpgradeRequired } = this.telemetry.applyError(err);
    this.opts.onSyncError(message);
    if (isRevoked || isUpgradeRequired) this.teardownActiveSession();
  }

  private teardownActiveSession(): void {
    const current = this.session;
    this.session = null;
    this.telemetry.wsConnected = false;
    this.telemetry.pendingBulkApproval = false;
    disposeSyncSession(current, false);
  }
}
