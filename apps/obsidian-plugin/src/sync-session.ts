import {
  type BulkDeleteThreshold,
  type Clock,
  classifySyncError,
  computeRetryDelayMs,
  createEmptySyncStateSnapshot,
  type HttpTransport,
  migrateSyncStateSnapshot,
  type SchedulerTimerHost,
  type SecretStore,
  type SelectiveCheckoutPolicy,
  SyncEngine,
  SyncScheduler,
  type SyncStateSnapshot,
  type SyncStateStore,
  type VaultStorage,
} from "@ocs/sync-core";
import type { App } from "obsidian";
import type { SyncTelemetryTracker } from "./diagnostics.js";
import type { ObsidianCloudSyncSettings } from "./settings.js";
import {
  attachVaultMutationListeners,
  resolvePluginVaultStorage,
} from "./vault-storage-adapter.js";
import { type WebSocketFactory, WsLiveClient } from "./ws-live-client.js";

export { resolvePluginVaultStorage };

export interface PluginSyncControllerOptions {
  readonly app: App;
  readonly getSettings: () => ObsidianCloudSyncSettings;
  readonly getSecretStore: () => SecretStore;
  readonly onSyncError: (message: string | null) => void;
  readonly runHandshakeProbe: () => Promise<boolean>;
  readonly clientFormatVersion?: number;
  readonly transport?: HttpTransport;
  readonly webSocketFactory?: WebSocketFactory;
  readonly vaultStorage?: VaultStorage;
  readonly syncStateStore?: SyncStateStore;
  readonly timers?: SchedulerTimerHost;
  readonly clock?: Clock;
}

export interface ActiveSyncSession {
  readonly key: string;
  readonly engine: SyncEngine;
  readonly scheduler: SyncScheduler;
  readonly wsClient: WsLiveClient;
  readonly detachListeners: () => void;
}

export interface CreateSyncSessionOptions {
  readonly app: App;
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly deviceId?: string;
  readonly clientFormatVersion?: number;
  readonly selectiveCheckout?: SelectiveCheckoutPolicy;
  readonly vaultMasterKey: Uint8Array<ArrayBuffer>;
  readonly stateStore: SyncStateStore;
  readonly bulkDeleteThreshold?: BulkDeleteThreshold;
  readonly vaultStorage?: VaultStorage;
  readonly transport?: HttpTransport;
  readonly webSocketFactory?: WebSocketFactory;
  readonly timers?: SchedulerTimerHost;
  readonly clock?: Clock;
  readonly runEngineCycle: (engine: SyncEngine) => Promise<void>;
  readonly getLastSyncedSeq: () => number;
  readonly onBackgroundError: (err: unknown) => void;
  readonly onWsConnectionChange: (connected: boolean) => void;
  readonly onRevoked: (reason: string) => void;
  readonly onUpgradeRequired: (minVersion: number | null, reason: string) => void;
}

function attachVisibilityFlushListener(onHidden: () => void): () => void {
  const doc = (globalThis as { document?: Document }).document;
  if (!doc || typeof doc.addEventListener !== "function") {
    return () => undefined;
  }
  const handler = () => {
    if (doc.visibilityState === "hidden") onHidden();
  };
  doc.addEventListener("visibilitychange", handler);
  return () => doc.removeEventListener("visibilitychange", handler);
}

function wireSessionListeners(params: {
  readonly vault: App["vault"] | undefined;
  readonly customConfigDir: string;
  readonly engine: SyncEngine;
  readonly scheduler: SyncScheduler;
}): () => void {
  const { vault, customConfigDir, engine, scheduler } = params;
  const detachVault = attachVaultMutationListeners(vault, {
    customConfigDir,
    onFileMutated: (filePath) => {
      void engine.isSuppressedLocalEvent(filePath).then((suppressed) => {
        if (!suppressed) scheduler.notifyLocalMutation();
      });
    },
    onFileRenamed: (oldPath, newPath) => {
      engine.recordLocalRename(oldPath, newPath);
      scheduler.notifyLocalMutation();
    },
  });
  const detachVisibility = attachVisibilityFlushListener(() => {
    void scheduler.flushNow().catch(() => undefined);
  });
  return () => {
    detachVault();
    detachVisibility();
  };
}

export function createVaultScopedStateStore(params: {
  readonly baseStore: SyncStateStore;
  readonly vaultId: string;
  readonly isSessionActive: () => boolean;
  readonly onStateSaved?: (snapshot: SyncStateSnapshot) => void;
}): SyncStateStore {
  const { baseStore, vaultId, isSessionActive, onStateSaved } = params;
  return {
    async load(): Promise<SyncStateSnapshot> {
      const snap = await baseStore.load();
      if (snap.vaultId !== undefined && snap.vaultId !== vaultId) {
        return createEmptySyncStateSnapshot(vaultId);
      }
      return migrateSyncStateSnapshot(snap, vaultId);
    },
    async save(next: SyncStateSnapshot): Promise<void> {
      if (!isSessionActive()) return;
      const tagged = migrateSyncStateSnapshot({ ...next, vaultId }, vaultId);
      await baseStore.save(tagged);
      onStateSaved?.(tagged);
    },
  };
}

export async function resetStateStoreOnVaultChange(
  baseStore: SyncStateStore,
  nextVaultId: string,
  previousBoundVaultId: string | null,
): Promise<boolean> {
  const prev = await baseStore.load();
  const mismatch =
    (prev.vaultId !== undefined && prev.vaultId !== nextVaultId) ||
    (previousBoundVaultId !== null && previousBoundVaultId !== nextVaultId);
  if (mismatch) {
    await baseStore.save(createEmptySyncStateSnapshot(nextVaultId));
  }
  return mismatch;
}

export function disposeSyncSession(
  session: ActiveSyncSession | null,
  flushBeforeStop = false,
): void {
  if (!session) return;
  session.detachListeners();
  session.wsClient.close();
  if (flushBeforeStop) {
    void session.scheduler.flushAndStop().catch(() => undefined);
  } else {
    session.scheduler.stop();
  }
}

function defaultRetryDelay(err: unknown, attempt: number): number | null {
  const classified = classifySyncError(err);
  return classified.retryable ? computeRetryDelayMs(attempt) : null;
}

export function resolveEffectiveClientFormatVersion(
  opts: Pick<PluginSyncControllerOptions, "clientFormatVersion" | "getSettings">,
): number | undefined {
  if (opts.clientFormatVersion !== undefined) return opts.clientFormatVersion;
  const settings = opts.getSettings();
  return settings.qaMode === true ? settings.qaClientFormatVersion : undefined;
}

export function buildSyncSessionKey(
  serverUrl: string,
  vaultId: string,
  deviceToken: string,
  clientFormatVersion?: number,
): string {
  return `${serverUrl}|${vaultId}|${deviceToken}|v${clientFormatVersion ?? 1}`;
}

export function createActiveSyncSession(opts: CreateSyncSessionOptions): ActiveSyncSession {
  const vault = (opts.app as { vault?: App["vault"] } | undefined)?.vault;
  const { vaultStorage, customConfigDir } = resolvePluginVaultStorage(opts.app, opts.vaultStorage);
  const engine = new SyncEngine({
    ...opts,
    vaultStorage,
    customConfigDir,
  });
  const scheduler = new SyncScheduler({
    runSync: () => opts.runEngineCycle(engine),
    getLastSyncedSeq: opts.getLastSyncedSeq,
    onBackgroundError: opts.onBackgroundError,
    retryDelayForError: defaultRetryDelay,
    ...(opts.timers ? { timers: opts.timers } : {}),
    ...(opts.clock ? { clock: opts.clock } : {}),
  });
  const wsClient = new WsLiveClient({
    ...opts,
    onConnectionChange: opts.onWsConnectionChange,
    onVaultChanged: (seq) => scheduler.notifyRemoteVaultChanged(seq),
  });
  const detachListeners = wireSessionListeners({ vault, customConfigDir, engine, scheduler });
  scheduler.start();
  wsClient.start();
  return {
    key: buildSyncSessionKey(
      opts.serverUrl,
      opts.vaultId,
      opts.deviceToken,
      opts.clientFormatVersion,
    ),
    engine,
    scheduler,
    wsClient,
    detachListeners,
  };
}

export interface BindManagedSyncSessionParams {
  readonly baseOpts: PluginSyncControllerOptions;
  readonly baseStateStore: SyncStateStore;
  readonly telemetry: SyncTelemetryTracker;
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly selectiveCheckout?: SelectiveCheckoutPolicy;
  readonly vaultMasterKey: Uint8Array<ArrayBuffer>;
  readonly isCurrentSession: (candidate: ActiveSyncSession) => boolean;
  readonly isUnloaded: () => boolean;
  readonly runEngineCycle: (engine: SyncEngine) => Promise<void>;
  readonly onSyncFailure: (err: unknown) => void;
  readonly onTeardown: () => void;
}

export function bindManagedSyncSession(params: BindManagedSyncSessionParams): ActiveSyncSession {
  const { telemetry } = params;
  let created: ActiveSyncSession | null = null;
  const scopedStore = createVaultScopedStateStore({
    baseStore: params.baseStateStore,
    vaultId: params.vaultId,
    isSessionActive: () => created !== null && params.isCurrentSession(created),
    onStateSaved: (snap) => telemetry.applySavedSnapshot(snap),
  });
  const deviceId = telemetry.enrolledDeviceId;
  const clientFormatVersion = resolveEffectiveClientFormatVersion(params.baseOpts);
  created = createActiveSyncSession({
    ...params.baseOpts,
    ...(clientFormatVersion !== undefined ? { clientFormatVersion } : {}),
    serverUrl: params.serverUrl,
    vaultId: params.vaultId,
    deviceToken: params.deviceToken,
    ...(deviceId !== null ? { deviceId } : {}),
    ...(params.selectiveCheckout ? { selectiveCheckout: params.selectiveCheckout } : {}),
    vaultMasterKey: params.vaultMasterKey,
    stateStore: scopedStore,
    bulkDeleteThreshold: telemetry.bulkDeleteThreshold,
    runEngineCycle: params.runEngineCycle,
    getLastSyncedSeq: () => telemetry.lastSyncedSeq,
    onBackgroundError: params.onSyncFailure,
    onWsConnectionChange: (connected) => {
      telemetry.wsConnected = connected;
      if (connected && telemetry.syncState === "offline" && !params.isUnloaded()) {
        void created?.scheduler.flushNow().catch(() => undefined);
      }
    },
    onRevoked: (reason) => {
      telemetry.syncState = "revoked";
      params.baseOpts.onSyncError(reason);
      params.onTeardown();
    },
    onUpgradeRequired: (minVersion, reason) => {
      telemetry.enterUpgradeRequired(minVersion);
      params.baseOpts.onSyncError(reason);
      params.onTeardown();
      if (!params.isUnloaded()) {
        void params.baseOpts.runHandshakeProbe().catch(() => undefined);
      }
    },
  });
  if (telemetry.pendingBulkApproval) created.engine.approvePendingBulkDelete();
  return created;
}
