import {
  type CheckoutReconcileSummary,
  ensureUnselectedTrackedDemoted,
  reconcileCheckoutSelection,
} from "./checkout/checkout-reconciler.js";
import {
  type NormalizedSelectiveCheckoutPolicy,
  normalizeSelectiveCheckoutPolicy,
  type SelectiveCheckoutPolicy,
  type UpdateSelectiveCheckoutOptions,
} from "./checkout/selective-checkout.js";
import { sha256Hex } from "./crypto/hash.js";
import { deriveVaultSubkeys, type VaultSubkeys } from "./crypto/keys.js";
import { SyncApiError } from "./enrollment-client.js";
import { replayCommittingJournalEntries } from "./journal/journal-coordinator.js";
import { enqueueLocalMutationsToJournal } from "./journal/journal-enqueue.js";
import {
  buildSyncCycleResult,
  type SyncCycleResult,
  type SyncEngineOptions,
} from "./journal/journal-types.js";
import { migrateSyncStateSnapshot } from "./migrations/state-migrations.js";
import {
  createUpgradeRequiredApiError,
  resolveClientFormatVersion,
} from "./migrations/upgrade-guard.js";
import { validateVaultPath } from "./path-policy.js";
import type { Clock, SyncStateSnapshot, SyncStateStore } from "./ports.js";
import { EchoGuard, InMemorySyncStateStore } from "./revision-metadata.js";
import {
  assertValidBulkDeleteThreshold,
  type BulkDeleteThreshold,
  DEFAULT_BULK_DELETE_THRESHOLD,
} from "./safety/bulk-delete-guard.js";
import { executeInboundPull, type PullSummary, type SyncConflict } from "./sync-pull.js";
import { executeOutboundPush, type PushSummary } from "./sync-push.js";

export type { SyncConflict, SyncCycleResult, SyncEngineOptions };

export class SyncEngine {
  private readonly options: SyncEngineOptions;
  private readonly stateStore: SyncStateStore;
  private readonly echoGuard: EchoGuard;
  private readonly clock: Clock;
  private readonly clientFormatVersion: number;
  private readonly pendingRenames = new Map<string, string>();
  private selectiveCheckout: NormalizedSelectiveCheckoutPolicy;
  private bulkDeleteThreshold: BulkDeleteThreshold;
  private upgradeRequiredVersion: number | null = null;
  private inboundBulkApproved = false;
  private outboundBulkApproved = false;
  private subkeysPromise: Promise<VaultSubkeys> | null = null;
  private opChain: Promise<void> = Promise.resolve();

  constructor(options: SyncEngineOptions) {
    this.options = options;
    this.stateStore = options.stateStore ?? new InMemorySyncStateStore();
    this.clock = options.clock ?? { now: () => Date.now() };
    this.echoGuard = options.echoGuard ?? new EchoGuard({ clock: this.clock });
    this.clientFormatVersion = resolveClientFormatVersion(options.clientFormatVersion);
    this.selectiveCheckout = normalizeSelectiveCheckoutPolicy(options.selectiveCheckout);
    this.bulkDeleteThreshold = options.bulkDeleteThreshold
      ? assertValidBulkDeleteThreshold(options.bulkDeleteThreshold)
      : DEFAULT_BULK_DELETE_THRESHOLD;
  }

  private getSubkeys(): Promise<VaultSubkeys> {
    if (!this.subkeysPromise) this.subkeysPromise = deriveVaultSubkeys(this.options.vaultMasterKey);
    return this.subkeysPromise;
  }

  private guardAndCapture<T>(run: () => Promise<T>): Promise<T> {
    if (this.upgradeRequiredVersion !== null) {
      return Promise.reject(
        createUpgradeRequiredApiError(this.clientFormatVersion, this.upgradeRequiredVersion),
      );
    }
    return run().catch((err: unknown) => {
      if (err instanceof SyncApiError && err.isUpgradeRequired) {
        this.upgradeRequiredVersion = err.minClientFormatVersion ?? this.clientFormatVersion + 1;
      }
      throw err;
    });
  }

  private runExclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(run, run);
    this.opChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  getClientFormatVersion(): number {
    return this.clientFormatVersion;
  }
  isUpgradeRequiredPaused(): boolean {
    return this.upgradeRequiredVersion !== null;
  }
  getRequiredClientFormatVersion(): number | null {
    return this.upgradeRequiredVersion;
  }

  getSelectiveCheckoutPolicy(): NormalizedSelectiveCheckoutPolicy {
    return {
      includedPrefixes: [...this.selectiveCheckout.includedPrefixes],
      excludedPrefixes: [...this.selectiveCheckout.excludedPrefixes],
    };
  }

  configureSelectiveCheckout(policy: SelectiveCheckoutPolicy): NormalizedSelectiveCheckoutPolicy {
    this.selectiveCheckout = normalizeSelectiveCheckoutPolicy(policy);
    return this.getSelectiveCheckoutPolicy();
  }

  reconcileSelectiveCheckout(
    policy: SelectiveCheckoutPolicy,
    options?: UpdateSelectiveCheckoutOptions,
    signal?: AbortSignal,
  ): Promise<CheckoutReconcileSummary> {
    const normalized = normalizeSelectiveCheckoutPolicy(policy);
    return this.runExclusive(() => {
      this.selectiveCheckout = normalized;
      return this.guardAndCapture(async () =>
        reconcileCheckoutSelection({
          ...this.options,
          clientFormatVersion: this.clientFormatVersion,
          subkeys: await this.getSubkeys(),
          stateStore: this.stateStore,
          echoGuard: this.echoGuard,
          clock: this.clock,
          policy: this.selectiveCheckout,
          ...(options ? { options } : {}),
          ...(signal ? { signal } : {}),
        }),
      );
    });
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
      return sha256Hex(await this.options.vaultStorage.readBinary(normalized));
    });
  }

  async getStateSnapshot(): Promise<SyncStateSnapshot> {
    return migrateSyncStateSnapshot(await this.stateStore.load(), this.options.vaultId);
  }

  private pullChangesUnlocked(signal?: AbortSignal): Promise<PullSummary> {
    return this.guardAndCapture(async () => {
      const approveInbound = this.inboundBulkApproved;
      const summary = await executeInboundPull({
        ...this.options,
        clientFormatVersion: this.clientFormatVersion,
        subkeys: await this.getSubkeys(),
        stateStore: this.stateStore,
        echoGuard: this.echoGuard,
        clock: this.clock,
        bulkDeleteThreshold: this.bulkDeleteThreshold,
        approveInboundBulkDelete: approveInbound,
        selectiveCheckout: this.selectiveCheckout,
        ...(signal ? { signal } : {}),
      });
      if (approveInbound && summary.bulkDeletePaused === null) this.inboundBulkApproved = false;
      return summary;
    });
  }

  pullChanges(signal?: AbortSignal): Promise<PullSummary> {
    return this.runExclusive(() => this.pullChangesUnlocked(signal));
  }

  private pushChangesUnlocked(
    signal?: AbortSignal,
    blockedNormalizedPaths?: ReadonlySet<string>,
  ): Promise<PushSummary> {
    return this.guardAndCapture(async () => {
      const approveOutbound = this.outboundBulkApproved;
      const summary = await executeOutboundPush({
        ...this.options,
        clientFormatVersion: this.clientFormatVersion,
        subkeys: await this.getSubkeys(),
        stateStore: this.stateStore,
        clock: this.clock,
        pendingRenames: this.pendingRenames,
        bulkDeleteThreshold: this.bulkDeleteThreshold,
        approveOutboundBulkDelete: approveOutbound,
        selectiveCheckout: this.selectiveCheckout,
        ...(blockedNormalizedPaths ? { blockedNormalizedPaths } : {}),
        ...(signal ? { signal } : {}),
      });
      if (approveOutbound && summary.bulkDeletePaused === null) this.outboundBulkApproved = false;
      return summary;
    });
  }

  pushChanges(
    signal?: AbortSignal,
    blockedNormalizedPaths?: ReadonlySet<string>,
  ): Promise<PushSummary> {
    return this.runExclusive(() => this.pushChangesUnlocked(signal, blockedNormalizedPaths));
  }

  private runPrePullJournalReplay(signal?: AbortSignal) {
    return this.guardAndCapture(async () =>
      replayCommittingJournalEntries({
        stateStore: this.stateStore,
        vaultStorage: this.options.vaultStorage,
        endpoint: {
          serverUrl: this.options.serverUrl,
          vaultId: this.options.vaultId,
          deviceToken: this.options.deviceToken,
          clientFormatVersion: this.clientFormatVersion,
          subkeys: await this.getSubkeys(),
          ...(this.options.transport ? { transport: this.options.transport } : {}),
          ...(signal ? { signal } : {}),
        },
      }),
    );
  }

  syncOnce(signal?: AbortSignal): Promise<SyncCycleResult> {
    return this.runExclusive(() => this.syncOnceUnlocked(signal));
  }

  private async syncOnceUnlocked(signal?: AbortSignal): Promise<SyncCycleResult> {
    if (this.upgradeRequiredVersion !== null) {
      throw createUpgradeRequiredApiError(this.clientFormatVersion, this.upgradeRequiredVersion);
    }
    await ensureUnselectedTrackedDemoted({
      ...this.options,
      getSubkeys: () => this.getSubkeys(),
      stateStore: this.stateStore,
      echoGuard: this.echoGuard,
      clock: this.clock,
      policy: this.selectiveCheckout,
    });
    await enqueueLocalMutationsToJournal({
      ...this.options,
      stateStore: this.stateStore,
      pendingRenames: this.pendingRenames,
      clock: this.clock,
      selectiveCheckout: this.selectiveCheckout,
    });
    const replayed = await this.runPrePullJournalReplay(signal);
    const pull1 = await this.pullChangesUnlocked(signal);
    const blockedPaths = new Set<string>(pull1.conflicts.map((c) => c.path.normalize("NFC")));
    for (const [oldPath, newPath] of this.pendingRenames.entries()) {
      if (blockedPaths.has(oldPath)) blockedPaths.add(newPath);
    }
    const push1 = await this.pushChangesUnlocked(signal, blockedPaths);
    const pull2 = push1.needsCatchUpPull ? await this.pullChangesUnlocked(signal) : null;
    const push2 = pull2?.needsFollowUpPush ? await this.pushChangesUnlocked(signal) : null;
    const finalState = migrateSyncStateSnapshot(await this.stateStore.load(), this.options.vaultId);
    return buildSyncCycleResult({ replayed, pull1, push1, pull2, push2, finalState });
  }
}
