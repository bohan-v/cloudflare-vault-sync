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
  loadReboundVaultState,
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
  resolveEffectiveClientFormatVersion,
} from "./sync-session.js";

export type { PairDeviceOptions, PluginSyncControllerOptions, SyncControllerDiagnostics };

export class PluginSyncController {
  private readonly opts: PluginSyncControllerOptions;
  private readonly stateStore: SyncStateStore;
  private readonly closeOwnedStore: () => void;
  private readonly telemetry = new SyncTelemetryTracker();
  private session: ActiveSyncSession | null = null;
  private boundVaultId: string | null = null;
  private activeVaultSetting: string | null = null;
  private reboundSeq = 0;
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
      this.teardownActiveSession();
      this.opts.onSyncError(probeError);
    } else if (action === "cleared") {
      this.opts.onSyncError(null);
    }
  }

  private async rebindCurrentVault(cleanUrl: string, cleanVault: string): Promise<boolean> {
    const seq = ++this.reboundSeq;
    this.activeVaultSetting = cleanVault;
    this.telemetry.enrolledDeviceId = null;
    this.boundVaultId = null;
    this.telemetry.resetVaultCounters();
    const rebound = await loadReboundVaultState({
      stateStore: this.stateStore,
      getSecretStore: this.opts.getSecretStore,
      serverUrl: cleanUrl,
      vaultId: cleanVault,
    });
    if (this.unloaded || seq !== this.reboundSeq || this.activeVaultSetting !== cleanVault) {
      return false;
    }
    if (rebound.savedSnapshot) this.telemetry.applySavedSnapshot(rebound.savedSnapshot);
    [this.telemetry.enrolledDeviceId, this.boundVaultId] = [
      rebound.enrolledDeviceId,
      rebound.boundVaultId,
    ];
    if (!this.unloaded) this.opts.onDiagnosticsChange?.();
    return rebound.boundVaultId !== null;
  }

  async initializeOnLoad(): Promise<boolean> {
    this.unloaded = false;
    const { serverUrl, vaultId } = this.opts.getSettings();
    const bound = await this.rebindCurrentVault(serverUrl.trim(), vaultId.trim());
    if (bound) {
      void this.opts
        .runHandshakeProbe()
        .then((ready) => (!ready || this.isHalted() ? undefined : this.syncNow()))
        .catch(() => undefined);
    }
    return bound;
  }

  async pairDevice(options: PairDeviceOptions): Promise<void> {
    const { serverUrl: rawUrl, vaultId: rawVault, deviceLabel } = this.opts.getSettings();
    const [serverUrl, vaultId] = [rawUrl.trim(), rawVault.trim()];
    if (!serverUrl || !vaultId) throw new Error("Configure serverUrl and vaultId before pairing");
    try {
      const enrolled = await enrollAndSaveVaultCredentials({
        ...options,
        ...(this.opts.transport ? { transport: this.opts.transport } : {}),
        store: this.opts.getSecretStore(),
        serverUrl,
        vaultId,
        deviceLabel,
      });
      this.teardownActiveSession();
      if (await resetStateStoreOnVaultChange(this.stateStore, vaultId, this.boundVaultId)) {
        this.telemetry.resetVaultCounters();
      }
      this.reboundSeq += 1;
      [this.boundVaultId, this.activeVaultSetting] = [vaultId, vaultId];
      [this.telemetry.enrolledDeviceId, this.telemetry.syncState] = [enrolled.deviceId, "idle"];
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

  async handleSettingsUpdated(): Promise<void> {
    const { serverUrl, vaultId, selectiveCheckout } = this.opts.getSettings();
    const [cleanUrl, cleanVault] = [serverUrl.trim(), vaultId.trim()];
    const fmt = resolveEffectiveClientFormatVersion(this.opts) ?? 1;
    const keyMismatch =
      !this.session?.key.startsWith(`${cleanUrl}|${cleanVault}|`) ||
      !this.session.key.endsWith(`|v${fmt}`);
    if (this.session && keyMismatch) {
      this.teardownActiveSession();
    } else if (this.session) {
      this.session.engine.configureSelectiveCheckout(
        selectiveCheckout ?? { includedPrefixes: [], excludedPrefixes: [] },
      );
    }
    const reqFmt = this.telemetry.requiredClientFormatVersion;
    if (this.telemetry.syncState === "upgrade_required" && reqFmt !== null && fmt >= reqFmt) {
      this.telemetry.clearUpgradeRequiredIfCompatible();
      this.opts.onSyncError(null);
    }
    if (this.activeVaultSetting !== cleanVault) {
      this.teardownActiveSession();
      this.closeOwnedStore();
      this.telemetry.syncState = "idle";
      this.opts.onSyncError(null);
      await this.rebindCurrentVault(cleanUrl, cleanVault);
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
      ...settings,
      getSecretStore: this.opts.getSecretStore,
    });
    if (!target) return null;
    if (target.creds.deviceId !== null) this.telemetry.enrolledDeviceId = target.creds.deviceId;
    this.boundVaultId = target.cleanVault;
    this.activeVaultSetting = target.cleanVault;
    const fmt = resolveEffectiveClientFormatVersion(this.opts);
    const desiredKey = buildSyncSessionKey(
      target.cleanUrl,
      target.cleanVault,
      target.creds.deviceToken,
      fmt,
    );
    return this.session?.key === desiredKey
      ? this.session
      : this.activateSession(target.cleanUrl, target.cleanVault, target.creds);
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
    if (!this.unloaded) this.opts.onDiagnosticsChange?.();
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
    if (isRevoked || isUpgradeRequired) this.teardownActiveSession();
    this.opts.onSyncError(message);
    if (isUpgradeRequired && !this.unloaded) {
      void this.opts.runHandshakeProbe().catch(() => undefined);
    }
  }

  private teardownActiveSession(): void {
    const current = this.session;
    this.session = null;
    this.telemetry.wsConnected = false;
    this.telemetry.pendingBulkApproval = false;
    disposeSyncSession(current, false);
  }
}
