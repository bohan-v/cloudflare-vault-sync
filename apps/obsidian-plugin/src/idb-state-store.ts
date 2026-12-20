import {
  InMemorySyncStateStore,
  type SyncStateSnapshot,
  type SyncStateStore,
} from "@ocs/sync-core";
import { type IDBPDatabase, openDB } from "idb";
import type { App } from "obsidian";

export const IDB_DB_PREFIX = "ocs-vault-state-v1" as const;
const IDB_STORE_NAME = "sync_state" as const;
const IDB_SCHEMA_VERSION = 1 as const;

const ephemeralAppKeys = new WeakMap<object, string>();
let nextEphemeralAppSeq = 1;

export function isIndexedDbAvailable(): boolean {
  const idbGlobal = (globalThis as { indexedDB?: IDBFactory | null }).indexedDB;
  return Boolean(idbGlobal && typeof idbGlobal.open === "function");
}

export function resolveObsidianVaultBaseKey(app: App | undefined): string {
  if (!app || typeof app !== "object") {
    return "default-vault";
  }
  const vault = (app as { vault?: App["vault"] }).vault;
  const adapter = vault?.adapter as { getBasePath?: () => string; basePath?: string } | undefined;
  const basePath =
    typeof adapter?.getBasePath === "function"
      ? adapter.getBasePath()
      : typeof adapter?.basePath === "string"
        ? adapter.basePath
        : "";
  const maybeAppId = (app as { appId?: unknown }).appId;
  const appId = typeof maybeAppId === "string" ? maybeAppId : "";
  const vaultName =
    typeof (vault as { getName?: () => string } | undefined)?.getName === "function"
      ? (vault as { getName: () => string }).getName()
      : "";

  const parts = [basePath.trim(), appId.trim(), vaultName.trim()].filter((p) => p.length > 0);
  if (parts.length > 0) {
    return parts.join("::");
  }

  const existing = ephemeralAppKeys.get(app);
  if (existing) {
    return existing;
  }
  const assigned = `ephemeral-app-${nextEphemeralAppSeq++}`;
  ephemeralAppKeys.set(app, assigned);
  return assigned;
}

export function buildVaultStateDbName(vaultBaseKey: string, vaultId: string): string {
  return `${IDB_DB_PREFIX}:${encodeURIComponent(vaultBaseKey)}:${encodeURIComponent(vaultId)}`;
}

function emptySnapshot(vaultId?: string): SyncStateSnapshot {
  return {
    ...(vaultId !== undefined && vaultId.length > 0 ? { vaultId } : {}),
    lastSyncedSeq: 0,
    filesByPath: {},
    fileRevsById: {},
    pendingRemoteRecords: {},
    pendingJournalEntries: [],
    preservedConflictCount: 0,
    recentConflicts: [],
  };
}

function cloneSnapshot(snapshot: SyncStateSnapshot, fallbackVaultId: string): SyncStateSnapshot {
  return {
    vaultId: snapshot.vaultId ?? fallbackVaultId,
    lastSyncedSeq: snapshot.lastSyncedSeq,
    filesByPath: { ...snapshot.filesByPath },
    fileRevsById: { ...snapshot.fileRevsById },
    pendingRemoteRecords: { ...(snapshot.pendingRemoteRecords ?? {}) },
    pendingJournalEntries: (snapshot.pendingJournalEntries ?? []).map((e) => ({ ...e })),
    preservedConflictCount: snapshot.preservedConflictCount ?? 0,
    recentConflicts: (snapshot.recentConflicts ?? []).map((c) => ({ ...c })),
    pausedInboundDeleteIds: [...(snapshot.pausedInboundDeleteIds ?? [])],
    outboundBulkDeletePaused: snapshot.outboundBulkDeletePaused ?? false,
  };
}

export interface IndexedDbSyncStateStoreOptions {
  readonly vaultBaseKey: string;
  readonly vaultId?: string;
  readonly getVaultId?: () => string;
}

export class IndexedDbSyncStateStore implements SyncStateStore {
  private readonly vaultBaseKey: string;
  private readonly readVaultId: () => string;
  private activeDbName: string | null = null;
  private activeDbPromise: Promise<IDBPDatabase> | null = null;

  constructor(options: IndexedDbSyncStateStoreOptions) {
    const cleanBase = options.vaultBaseKey.trim();
    if (cleanBase.length === 0) {
      throw new RangeError("vaultBaseKey must be a non-empty string");
    }
    this.vaultBaseKey = cleanBase;
    this.readVaultId = options.getVaultId ?? (() => options.vaultId ?? "");
  }

  private currentVaultId(): string {
    return this.readVaultId().trim();
  }

  private recordKey(vaultId: string): string {
    return `${this.vaultBaseKey}::${vaultId}`;
  }

  private async getDatabase(vaultId: string): Promise<IDBPDatabase> {
    const dbName = buildVaultStateDbName(this.vaultBaseKey, vaultId);
    if (this.activeDbPromise !== null && this.activeDbName === dbName) {
      return this.activeDbPromise;
    }
    this.close();
    const opening = openDB(dbName, IDB_SCHEMA_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(IDB_STORE_NAME)) {
          db.createObjectStore(IDB_STORE_NAME);
        }
      },
      blocking(_currentVersion, _blockedVersion, event) {
        const target = event.target as IDBDatabase | null;
        target?.close();
      },
    });
    this.activeDbName = dbName;
    this.activeDbPromise = opening;
    try {
      return await opening;
    } catch (err) {
      if (this.activeDbPromise === opening) {
        this.activeDbPromise = null;
        this.activeDbName = null;
      }
      throw err;
    }
  }

  async load(): Promise<SyncStateSnapshot> {
    const vaultId = this.currentVaultId();
    if (vaultId.length === 0) {
      return emptySnapshot();
    }
    const db = await this.getDatabase(vaultId);
    const raw = (await db.get(IDB_STORE_NAME, this.recordKey(vaultId))) as
      | SyncStateSnapshot
      | undefined;
    if (!raw || typeof raw !== "object") {
      return emptySnapshot(vaultId);
    }
    return cloneSnapshot(raw, vaultId);
  }

  async save(snapshot: SyncStateSnapshot): Promise<void> {
    const vaultId = (snapshot.vaultId ?? this.currentVaultId()).trim();
    if (vaultId.length === 0) {
      return;
    }
    const db = await this.getDatabase(vaultId);
    const tx = db.transaction(IDB_STORE_NAME, "readwrite", { durability: "strict" });
    await Promise.all([
      tx.store.put(cloneSnapshot(snapshot, vaultId), this.recordKey(vaultId)),
      tx.done,
    ]);
  }

  close(): void {
    const pending = this.activeDbPromise;
    this.activeDbPromise = null;
    this.activeDbName = null;
    if (pending !== null) {
      void pending
        .then((db) => {
          db.close();
        })
        .catch(() => undefined);
    }
  }
}

export function createDefaultPluginStateStore(params: {
  readonly app: App;
  readonly getVaultId: () => string;
  readonly override?: SyncStateStore;
}): { readonly stateStore: SyncStateStore; readonly close: () => void } {
  if (params.override) {
    return { stateStore: params.override, close: () => undefined };
  }
  if (isIndexedDbAvailable()) {
    const idb = new IndexedDbSyncStateStore({
      vaultBaseKey: resolveObsidianVaultBaseKey(params.app),
      getVaultId: params.getVaultId,
    });
    return { stateStore: idb, close: () => idb.close() };
  }
  return { stateStore: new InMemorySyncStateStore(), close: () => undefined };
}
