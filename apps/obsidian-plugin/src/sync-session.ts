import {
  type Clock,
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
  readonly vaultMasterKey: Uint8Array<ArrayBuffer>;
  readonly stateStore: SyncStateStore;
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

function resolveDefaultVaultStorage(vault: App["vault"] | undefined): VaultStorage {
  if (vault?.adapter) {
    return new ObsidianVaultStorageAdapter(vault);
  }
  return {
    listFiles: async () => [],
    stat: async () => null,
    readBinary: async () => new Uint8Array(0),
    writeBinary: async () => undefined,
    remove: async () => undefined,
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

export function createVaultScopedStateStore(
  baseStore: SyncStateStore,
  vaultId: string,
  isSessionActive: () => boolean,
): SyncStateStore {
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
        };
      }
      return { ...snap, vaultId };
    },
    async save(next: SyncStateSnapshot): Promise<void> {
      if (!isSessionActive()) {
        return;
      }
      await baseStore.save({ ...next, vaultId });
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

export function createActiveSyncSession(opts: CreateSyncSessionOptions): ActiveSyncSession {
  const vault = (opts.app as { vault?: App["vault"] } | undefined)?.vault;
  const vaultStorage = opts.vaultStorage ?? resolveDefaultVaultStorage(vault);
  const customConfigDir = vault?.configDir || ".obsidian";

  const engine = new SyncEngine({
    serverUrl: opts.serverUrl,
    vaultId: opts.vaultId,
    deviceToken: opts.deviceToken,
    vaultMasterKey: opts.vaultMasterKey,
    vaultStorage,
    stateStore: opts.stateStore,
    customConfigDir,
    ...(opts.transport ? { transport: opts.transport } : {}),
    ...(opts.clock ? { clock: opts.clock } : {}),
  });
  const scheduler = new SyncScheduler({
    runSync: () => opts.runEngineCycle(engine),
    getLastSyncedSeq: opts.getLastSyncedSeq,
    onBackgroundError: opts.onBackgroundError,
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
