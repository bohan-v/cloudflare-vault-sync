import type { PreservedConflictRecord } from "./conflict/conflict-namer.js";
import { sha256Hex } from "./crypto/hash.js";
import { deriveVaultSubkeys, type VaultMasterKey, type VaultSubkeys } from "./crypto/keys.js";
import { replayCommittingJournalEntries } from "./journal/journal-coordinator.js";
import { enqueueLocalMutationsToJournal } from "./journal/journal-enqueue.js";
import { validateVaultPath } from "./path-policy.js";
import type {
  Clock,
  HttpTransport,
  SyncStateSnapshot,
  SyncStateStore,
  VaultStorage,
} from "./ports.js";
import { EchoGuard, InMemorySyncStateStore } from "./revision-metadata.js";
import {
  assertValidBulkDeleteThreshold,
  type BulkDeletePauseInfo,
  type BulkDeleteThreshold,
  DEFAULT_BULK_DELETE_THRESHOLD,
} from "./safety/bulk-delete-guard.js";
import { executeInboundPull, type PullSummary, type SyncConflict } from "./sync-pull.js";
import { executeOutboundPush, type PushSummary } from "./sync-push.js";

export type { SyncConflict };

export interface SyncEngineOptions {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly deviceId?: string;
  readonly vaultMasterKey: VaultMasterKey;
  readonly vaultStorage: VaultStorage;
  readonly stateStore?: SyncStateStore;
  readonly echoGuard?: EchoGuard;
  readonly clock?: Clock;
  readonly bulkDeleteThreshold?: BulkDeleteThreshold;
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
  readonly replayedCommits: number;
  readonly conflicts: readonly SyncConflict[];
  readonly preservedConflicts: readonly PreservedConflictRecord[];
  readonly preservedConflictCount: number;
  readonly journalDepth: number;
  readonly bulkDeletePaused: BulkDeletePauseInfo | null;
  readonly lastSyncedSeq: number;
  readonly trackedFileCount: number;
}

export class SyncEngine {
  private readonly options: SyncEngineOptions;
  private readonly stateStore: SyncStateStore;
  private readonly echoGuard: EchoGuard;
  private readonly clock: Clock;
  private readonly pendingRenames = new Map<string, string>();
  private bulkDeleteThreshold: BulkDeleteThreshold;
  private inboundBulkApproved = false;
  private outboundBulkApproved = false;
  private subkeysPromise: Promise<VaultSubkeys> | null = null;

  constructor(options: SyncEngineOptions) {
    this.options = options;
    this.stateStore = options.stateStore ?? new InMemorySyncStateStore();
    this.clock = options.clock ?? { now: () => Date.now() };
    this.echoGuard = options.echoGuard ?? new EchoGuard({ clock: this.clock });
    this.bulkDeleteThreshold = options.bulkDeleteThreshold
      ? assertValidBulkDeleteThreshold(options.bulkDeleteThreshold)
      : DEFAULT_BULK_DELETE_THRESHOLD;
  }

  private getSubkeys(): Promise<VaultSubkeys> {
    if (!this.subkeysPromise) {
      this.subkeysPromise = deriveVaultSubkeys(this.options.vaultMasterKey);
    }
    return this.subkeysPromise;
  }

  configureBulkDeleteThreshold(threshold: BulkDeleteThreshold): void {
    this.bulkDeleteThreshold = assertValidBulkDeleteThreshold(threshold);
  }

  getBulkDeleteThreshold(): BulkDeleteThreshold {
    return { ...this.bulkDeleteThreshold };
  }

  approvePendingBulkDelete(): void {
    this.inboundBulkApproved = true;
    this.outboundBulkApproved = true;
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
      if (stat === null) return null;
      const bytes = await this.options.vaultStorage.readBinary(normalized);
      return sha256Hex(bytes);
    });
  }

  async getStateSnapshot(): Promise<SyncStateSnapshot> {
    return this.stateStore.load();
  }

  async pullChanges(signal?: AbortSignal): Promise<PullSummary> {
    const subkeys = await this.getSubkeys();
    const approveInbound = this.inboundBulkApproved;
    const summary = await executeInboundPull({
      serverUrl: this.options.serverUrl,
      vaultId: this.options.vaultId,
      deviceToken: this.options.deviceToken,
      ...(this.options.deviceId !== undefined ? { deviceId: this.options.deviceId } : {}),
      subkeys,
      vaultStorage: this.options.vaultStorage,
      stateStore: this.stateStore,
      echoGuard: this.echoGuard,
      clock: this.clock,
      bulkDeleteThreshold: this.bulkDeleteThreshold,
      approveInboundBulkDelete: approveInbound,
      ...(this.options.transport ? { transport: this.options.transport } : {}),
      ...(signal ? { signal } : {}),
      ...(this.options.customConfigDir !== undefined
        ? { customConfigDir: this.options.customConfigDir }
        : {}),
    });
    if (approveInbound && summary.bulkDeletePaused === null) {
      this.inboundBulkApproved = false;
    }
    return summary;
  }

  async pushChanges(
    signal?: AbortSignal,
    blockedNormalizedPaths?: ReadonlySet<string>,
  ): Promise<PushSummary> {
    const subkeys = await this.getSubkeys();
    const approveOutbound = this.outboundBulkApproved;
    const summary = await executeOutboundPush({
      serverUrl: this.options.serverUrl,
      vaultId: this.options.vaultId,
      deviceToken: this.options.deviceToken,
      subkeys,
      vaultStorage: this.options.vaultStorage,
      stateStore: this.stateStore,
      clock: this.clock,
      pendingRenames: this.pendingRenames,
      bulkDeleteThreshold: this.bulkDeleteThreshold,
      approveOutboundBulkDelete: approveOutbound,
      ...(blockedNormalizedPaths ? { blockedNormalizedPaths } : {}),
      ...(this.options.transport ? { transport: this.options.transport } : {}),
      ...(signal ? { signal } : {}),
      ...(this.options.customConfigDir !== undefined
        ? { customConfigDir: this.options.customConfigDir }
        : {}),
    });
    if (approveOutbound && summary.bulkDeletePaused === null) {
      this.outboundBulkApproved = false;
    }
    return summary;
  }

  private async runPrePullJournalReplay(signal?: AbortSignal) {
    const subkeys = await this.getSubkeys();
    return replayCommittingJournalEntries({
      stateStore: this.stateStore,
      vaultStorage: this.options.vaultStorage,
      endpoint: {
        serverUrl: this.options.serverUrl,
        vaultId: this.options.vaultId,
        deviceToken: this.options.deviceToken,
        subkeys,
        ...(this.options.transport ? { transport: this.options.transport } : {}),
        ...(signal ? { signal } : {}),
      },
    });
  }

  async syncOnce(signal?: AbortSignal): Promise<SyncCycleResult> {
    await enqueueLocalMutationsToJournal({
      vaultId: this.options.vaultId,
      vaultStorage: this.options.vaultStorage,
      stateStore: this.stateStore,
      pendingRenames: this.pendingRenames,
      clock: this.clock,
      ...(this.options.customConfigDir !== undefined
        ? { customConfigDir: this.options.customConfigDir }
        : {}),
    });
    const replayed = await this.runPrePullJournalReplay(signal);
    const pull1 = await this.pullChanges(signal);
    const blockedPaths = new Set<string>(pull1.conflicts.map((c) => c.path.normalize("NFC")));
    for (const [oldPath, newPath] of this.pendingRenames.entries()) {
      if (blockedPaths.has(oldPath)) blockedPaths.add(newPath);
    }
    const push1 = await this.pushChanges(signal, blockedPaths);
    const pull2 = push1.needsCatchUpPull ? await this.pullChanges(signal) : null;
    const push2 = pull2?.needsFollowUpPush ? await this.pushChanges(signal) : null;

    const finalState = await this.stateStore.load();
    return {
      pulledUpserts: pull1.appliedUpserts + (pull2?.appliedUpserts ?? 0),
      pulledDeletes: pull1.appliedDeletes + (pull2?.appliedDeletes ?? 0),
      pushedUpserts: replayed.pushedUpserts + push1.pushedUpserts + (push2?.pushedUpserts ?? 0),
      pushedDeletes: replayed.pushedDeletes + push1.pushedDeletes + (push2?.pushedDeletes ?? 0),
      uploadedBlobs: push1.uploadedBlobs + (push2?.uploadedBlobs ?? 0),
      deduplicatedBlobs: push1.deduplicatedBlobs + (push2?.deduplicatedBlobs ?? 0),
      replayedCommits:
        replayed.replayedCount + push1.replayedCommits + (push2?.replayedCommits ?? 0),
      conflicts: [...pull1.conflicts, ...push1.conflicts, ...(pull2?.conflicts ?? [])],
      preservedConflicts: [...pull1.preservedConflicts, ...(pull2?.preservedConflicts ?? [])],
      preservedConflictCount: finalState.preservedConflictCount ?? 0,
      journalDepth: (finalState.pendingJournalEntries ?? []).length,
      bulkDeletePaused:
        pull2?.bulkDeletePaused ??
        push2?.bulkDeletePaused ??
        push1.bulkDeletePaused ??
        pull1.bulkDeletePaused,
      lastSyncedSeq: finalState.lastSyncedSeq,
      trackedFileCount: Object.keys(finalState.filesByPath).length,
    };
  }
}
