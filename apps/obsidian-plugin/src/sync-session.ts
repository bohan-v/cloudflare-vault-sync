import {
  type BulkDeleteThreshold,
  type Clock,
  classifySyncError,
  computeRetryDelayMs,
  type HttpTransport,
  type SchedulerTimerHost,
  SyncEngine,
  SyncScheduler,
  type SyncStateSnapshot,
  type SyncStateStore,
  type VaultStorage,
} from "@ocs/sync-core";
import type { App } from "obsidian";
import {
  attachVaultMutationListeners,
  ObsidianVaultStorageAdapter,
} from "./vault-storage-adapter.js";
import { type WebSocketFactory, WsLiveClient } from "./ws-live-client.js";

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

export function resolvePluginVaultStorage(
  app: App | undefined,
  override?: VaultStorage,
): { readonly vaultStorage: VaultStorage; readonly customConfigDir: string } {
  const vault = (app as { vault?: App["vault"] } | undefined)?.vault;
  const customConfigDir = vault?.configDir || ".obsidian";
  if (override) {
    return { vaultStorage: override, customConfigDir };
  }
  if (vault?.adapter) {
    return { vaultStorage: new ObsidianVaultStorageAdapter(vault), customConfigDir };
  }
  return {
    customConfigDir,
    vaultStorage: {
      listFiles: async () => [],
      stat: async () => null,
      readBinary: async () => new Uint8Array(0),
      writeBinary: async () => undefined,
      remove: async () => undefined,
    },
  };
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
        return {
          vaultId,
          lastSyncedSeq: 0,
          filesByPath: {},
          fileRevsById: {},
          pendingRemoteRecords: {},
          pendingJournalEntries: [],
          preservedConflictCount: 0,
          recentConflicts: [],
          pausedInboundDeleteIds: [],
          outboundBulkDeletePaused: false,
        };
      }
      return { ...snap, vaultId };
    },
    async save(next: SyncStateSnapshot): Promise<void> {
      if (!isSessionActive()) return;
      const tagged: SyncStateSnapshot = { ...next, vaultId };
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
    await baseStore.save({
      vaultId: nextVaultId,
      lastSyncedSeq: 0,
      filesByPath: {},
      fileRevsById: {},
      pendingRemoteRecords: {},
      pendingJournalEntries: [],
      preservedConflictCount: 0,
      recentConflicts: [],
    });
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

export function createActiveSyncSession(opts: CreateSyncSessionOptions): ActiveSyncSession {
  const vault = (opts.app as { vault?: App["vault"] } | undefined)?.vault;
  const { vaultStorage, customConfigDir } = resolvePluginVaultStorage(opts.app, opts.vaultStorage);
  const engine = new SyncEngine({
    serverUrl: opts.serverUrl,
    vaultId: opts.vaultId,
    deviceToken: opts.deviceToken,
    ...(opts.deviceId !== undefined ? { deviceId: opts.deviceId } : {}),
    vaultMasterKey: opts.vaultMasterKey,
    vaultStorage,
    stateStore: opts.stateStore,
    customConfigDir,
    ...(opts.bulkDeleteThreshold ? { bulkDeleteThreshold: opts.bulkDeleteThreshold } : {}),
    ...(opts.transport ? { transport: opts.transport } : {}),
    ...(opts.clock ? { clock: opts.clock } : {}),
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
    serverUrl: opts.serverUrl,
    vaultId: opts.vaultId,
    deviceToken: opts.deviceToken,
    ...(opts.transport ? { transport: opts.transport } : {}),
    ...(opts.webSocketFactory ? { webSocketFactory: opts.webSocketFactory } : {}),
    ...(opts.timers ? { timers: opts.timers } : {}),
    onVaultChanged: (seq) => scheduler.notifyRemoteVaultChanged(seq),
    onConnectionChange: opts.onWsConnectionChange,
    onRevoked: opts.onRevoked,
  });
  const detachListeners = wireSessionListeners({ vault, customConfigDir, engine, scheduler });
  scheduler.start();
  wsClient.start();
  return {
    key: `${opts.serverUrl}|${opts.vaultId}|${opts.deviceToken}`,
    engine,
    scheduler,
    wsClient,
    detachListeners,
  };
}
