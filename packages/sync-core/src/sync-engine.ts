import { sha256Hex } from "./crypto/hash.js";
import { deriveVaultSubkeys, type VaultMasterKey, type VaultSubkeys } from "./crypto/keys.js";
import { validateVaultPath } from "./path-policy.js";
import type {
  Clock,
  HttpTransport,
  SyncStateSnapshot,
  SyncStateStore,
  VaultStorage,
} from "./ports.js";
import { EchoGuard, InMemorySyncStateStore } from "./revision-metadata.js";
import { executeInboundPull, type SyncConflict } from "./sync-pull.js";
import { executeOutboundPush } from "./sync-push.js";

export type { SyncConflict };

export interface SyncEngineOptions {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly vaultMasterKey: VaultMasterKey;
  readonly vaultStorage: VaultStorage;
  readonly stateStore?: SyncStateStore;
  readonly echoGuard?: EchoGuard;
  readonly clock?: Clock;
  readonly transport?: HttpTransport;
  readonly customConfigDir?: string;
}

export interface SyncCycleResult {
  readonly pulledUpserts: number;
  readonly pulledDeletes: number;
  readonly pushedUpserts: number;
  readonly pushedDeletes: number;
  readonly uploadedBlobs: number;
  readonly deduplicatedBlobs: number;
  readonly conflicts: readonly SyncConflict[];
  readonly lastSyncedSeq: number;
  readonly trackedFileCount: number;
}

export class SyncEngine {
  private readonly options: SyncEngineOptions;
  private readonly stateStore: SyncStateStore;
  private readonly echoGuard: EchoGuard;
  private readonly clock: Clock;
  private readonly pendingRenames = new Map<string, string>();
  private subkeysPromise: Promise<VaultSubkeys> | null = null;

  constructor(options: SyncEngineOptions) {
    this.options = options;
    this.stateStore = options.stateStore ?? new InMemorySyncStateStore();
    this.clock = options.clock ?? { now: () => Date.now() };
    this.echoGuard = options.echoGuard ?? new EchoGuard({ clock: this.clock });
  }

  private getSubkeys(): Promise<VaultSubkeys> {
    if (!this.subkeysPromise) {
      this.subkeysPromise = deriveVaultSubkeys(this.options.vaultMasterKey);
    }
    return this.subkeysPromise;
  }

  recordLocalRename(oldRawPath: string, newRawPath: string): void {
    const oldCheck = validateVaultPath(oldRawPath);
    const newCheck = validateVaultPath(newRawPath);
    if (oldCheck.valid && !oldCheck.excluded && newCheck.valid && !newCheck.excluded) {
      this.pendingRenames.set(oldCheck.normalizedPath, newCheck.normalizedPath);
    }
  }

  async isSuppressedLocalEvent(rawPath: string): Promise<boolean> {
    return this.echoGuard.isSuppressedMutation(rawPath, async () => {
      const normalized = rawPath.normalize("NFC");
      const stat = await this.options.vaultStorage.stat(normalized);
      if (stat === null) {
        return null;
      }
      const bytes = await this.options.vaultStorage.readBinary(normalized);
      return sha256Hex(bytes);
    });
  }

  async getStateSnapshot(): Promise<SyncStateSnapshot> {
    return this.stateStore.load();
  }

  async pullChanges(signal?: AbortSignal): Promise<{
    readonly appliedUpserts: number;
    readonly appliedDeletes: number;
    readonly conflicts: readonly SyncConflict[];
    readonly lastSyncedSeq: number;
  }> {
    const subkeys = await this.getSubkeys();
    return executeInboundPull({
      serverUrl: this.options.serverUrl,
      vaultId: this.options.vaultId,
      deviceToken: this.options.deviceToken,
      subkeys,
      vaultStorage: this.options.vaultStorage,
      stateStore: this.stateStore,
      echoGuard: this.echoGuard,
      ...(this.options.transport ? { transport: this.options.transport } : {}),
      ...(signal ? { signal } : {}),
      ...(this.options.customConfigDir !== undefined
        ? { customConfigDir: this.options.customConfigDir }
        : {}),
    });
  }

  async pushChanges(
    signal?: AbortSignal,
    blockedNormalizedPaths?: ReadonlySet<string>,
  ): Promise<{
    readonly pushedUpserts: number;
    readonly pushedDeletes: number;
    readonly uploadedBlobs: number;
    readonly deduplicatedBlobs: number;
    readonly conflicts: readonly SyncConflict[];
    readonly needsCatchUpPull: boolean;
  }> {
    const subkeys = await this.getSubkeys();
    return executeOutboundPush({
      serverUrl: this.options.serverUrl,
      vaultId: this.options.vaultId,
      deviceToken: this.options.deviceToken,
      subkeys,
      vaultStorage: this.options.vaultStorage,
      stateStore: this.stateStore,
      clock: this.clock,
      pendingRenames: this.pendingRenames,
      ...(blockedNormalizedPaths ? { blockedNormalizedPaths } : {}),
      ...(this.options.transport ? { transport: this.options.transport } : {}),
      ...(signal ? { signal } : {}),
      ...(this.options.customConfigDir !== undefined
        ? { customConfigDir: this.options.customConfigDir }
        : {}),
    });
  }

  async syncOnce(signal?: AbortSignal): Promise<SyncCycleResult> {
    const pull1 = await this.pullChanges(signal);
    const blockedPaths = new Set<string>(pull1.conflicts.map((c) => c.path.normalize("NFC")));
    for (const [oldPath, newPath] of this.pendingRenames.entries()) {
      if (blockedPaths.has(oldPath)) {
        blockedPaths.add(newPath);
      }
    }
    const push = await this.pushChanges(signal, blockedPaths);
    let pulledUpserts = pull1.appliedUpserts;
    let pulledDeletes = pull1.appliedDeletes;
    const conflicts: SyncConflict[] = [...pull1.conflicts, ...push.conflicts];

    if (push.needsCatchUpPull) {
      const pull2 = await this.pullChanges(signal);
      pulledUpserts += pull2.appliedUpserts;
      pulledDeletes += pull2.appliedDeletes;
      conflicts.push(...pull2.conflicts);
    }

    const finalState = await this.stateStore.load();
    return {
      pulledUpserts,
      pulledDeletes,
      pushedUpserts: push.pushedUpserts,
      pushedDeletes: push.pushedDeletes,
      uploadedBlobs: push.uploadedBlobs,
      deduplicatedBlobs: push.deduplicatedBlobs,
      conflicts,
      lastSyncedSeq: finalState.lastSyncedSeq,
      trackedFileCount: Object.keys(finalState.filesByPath).length,
    };
  }
}
