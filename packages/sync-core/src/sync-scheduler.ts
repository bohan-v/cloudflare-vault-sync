import type { Clock } from "./ports.js";

export const DEFAULT_LOCAL_DEBOUNCE_MS = 3_000 as const;
export const DEFAULT_MAX_CONTINUOUS_EDIT_CAP_MS = 30_000 as const;
export const DEFAULT_RECONCILE_INTERVAL_MS = 300_000 as const;

export interface SchedulerTimerHandle {
  unref?(): void;
}

export interface SchedulerTimerHost {
  setTimeout(cb: () => void, ms: number): SchedulerTimerHandle;
  clearTimeout(handle: SchedulerTimerHandle): void;
  setInterval(cb: () => void, ms: number): SchedulerTimerHandle;
  clearInterval(handle: SchedulerTimerHandle): void;
}

const defaultTimerHost: SchedulerTimerHost = {
  setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms) as unknown as SchedulerTimerHandle,
  clearTimeout: (handle) =>
    globalThis.clearTimeout(handle as unknown as ReturnType<typeof setTimeout>),
  setInterval: (cb, ms) => globalThis.setInterval(cb, ms) as unknown as SchedulerTimerHandle,
  clearInterval: (handle) =>
    globalThis.clearInterval(handle as unknown as ReturnType<typeof setInterval>),
};

export interface SyncSchedulerOptions {
  readonly runSync: () => Promise<void>;
  readonly getLastSyncedSeq: () => number;
  readonly onBackgroundError?: (error: unknown) => void;
  readonly retryDelayForError?: (error: unknown, attempt: number) => number | null;
  readonly localDebounceMs?: number;
  readonly maxContinuousEditCapMs?: number;
  readonly reconcileIntervalMs?: number;
  readonly clock?: Clock;
  readonly timers?: SchedulerTimerHost;
}

export class SyncScheduler {
  private readonly runSyncFn: () => Promise<void>;
  private readonly getLastSyncedSeq: () => number;
  private readonly onBackgroundError: ((error: unknown) => void) | undefined;
  private readonly retryDelayForError:
    | ((error: unknown, attempt: number) => number | null)
    | undefined;
  private readonly localDebounceMs: number;
  private readonly maxCapMs: number;
  private readonly reconcileIntervalMs: number;
  private readonly clock: Clock;
  private readonly timers: SchedulerTimerHost;

  private started = false;
  private stopped = false;
  private aborted = false;
  private debounceHandle: SchedulerTimerHandle | null = null;
  private retryHandle: SchedulerTimerHandle | null = null;
  private reconcileHandle: SchedulerTimerHandle | null = null;
  private firstBufferedMutationAt: number | null = null;
  private consecutiveFailures = 0;
  private activeDrainPromise: Promise<void> | null = null;
  private followUpPending = false;
  private lastRunError: unknown = null;

  constructor(options: SyncSchedulerOptions) {
    this.runSyncFn = options.runSync;
    this.getLastSyncedSeq = options.getLastSyncedSeq;
    this.onBackgroundError = options.onBackgroundError;
    this.retryDelayForError = options.retryDelayForError;
    this.localDebounceMs = options.localDebounceMs ?? DEFAULT_LOCAL_DEBOUNCE_MS;
    this.maxCapMs = options.maxContinuousEditCapMs ?? DEFAULT_MAX_CONTINUOUS_EDIT_CAP_MS;
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS;
    this.clock = options.clock ?? { now: () => Date.now() };
    this.timers = options.timers ?? defaultTimerHost;
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    const handle = this.timers.setInterval(() => {
      this.triggerBackgroundRun();
    }, this.reconcileIntervalMs);
    handle.unref?.();
    this.reconcileHandle = handle;
  }

  stop(): void {
    this.stopped = true;
    this.aborted = true;
    this.started = false;
    this.clearPendingDebounce();
    this.clearRetryTimer();
    if (this.reconcileHandle !== null) {
      this.timers.clearInterval(this.reconcileHandle);
      this.reconcileHandle = null;
    }
    this.followUpPending = false;
  }

  async flushAndStop(): Promise<void> {
    const shouldFlush = this.debounceHandle !== null || this.followUpPending;
    this.stopped = true;
    this.started = false;
    this.clearPendingDebounce();
    this.clearRetryTimer();
    if (this.reconcileHandle !== null) {
      this.timers.clearInterval(this.reconcileHandle);
      this.reconcileHandle = null;
    }
    if (!shouldFlush) {
      this.followUpPending = false;
      if (this.activeDrainPromise !== null) {
        await this.activeDrainPromise;
      }
      return;
    }
    await this.ensureDrainRunning();
  }

  isSyncInFlight(): boolean {
    return this.activeDrainPromise !== null;
  }

  hasPendingLocalMutation(): boolean {
    return this.debounceHandle !== null;
  }

  notifyLocalMutation(): void {
    if (this.stopped) return;
    this.clearRetryTimer();
    const now = this.clock.now();
    if (this.firstBufferedMutationAt === null) {
      this.firstBufferedMutationAt = now;
    }
    if (this.debounceHandle !== null) {
      this.timers.clearTimeout(this.debounceHandle);
      this.debounceHandle = null;
    }
    const maxDeadline = this.firstBufferedMutationAt + this.maxCapMs;
    const delayMs = Math.max(0, Math.min(this.localDebounceMs, maxDeadline - now));
    const handle = this.timers.setTimeout(() => {
      this.debounceHandle = null;
      this.firstBufferedMutationAt = null;
      this.triggerBackgroundRun();
    }, delayMs);
    handle.unref?.();
    this.debounceHandle = handle;
  }

  notifyRemoteVaultChanged(remoteVaultSeq: number): void {
    if (this.stopped) return;
    if (remoteVaultSeq <= this.getLastSyncedSeq()) return;
    this.clearPendingDebounce();
    this.clearRetryTimer();
    this.triggerBackgroundRun();
  }

  async flushNow(): Promise<void> {
    this.clearPendingDebounce();
    this.clearRetryTimer();
    const drain = this.ensureDrainRunning();
    await drain;
    if (this.lastRunError !== null) {
      const err = this.lastRunError;
      this.lastRunError = null;
      throw err;
    }
  }

  private clearPendingDebounce(): void {
    if (this.debounceHandle !== null) {
      this.timers.clearTimeout(this.debounceHandle);
      this.debounceHandle = null;
    }
    this.firstBufferedMutationAt = null;
  }

  private clearRetryTimer(): void {
    if (this.retryHandle !== null) {
      this.timers.clearTimeout(this.retryHandle);
      this.retryHandle = null;
    }
  }

  private scheduleRetryIfApplicable(err: unknown): void {
    if (this.stopped || !this.retryDelayForError || this.retryHandle !== null) {
      return;
    }
    const delayMs = this.retryDelayForError(err, this.consecutiveFailures - 1);
    if (delayMs === null || delayMs < 0) return;
    const handle = this.timers.setTimeout(() => {
      this.retryHandle = null;
      this.triggerBackgroundRun();
    }, delayMs);
    handle.unref?.();
    this.retryHandle = handle;
  }

  private triggerBackgroundRun(): void {
    if (this.stopped) return;
    void this.ensureDrainRunning();
  }

  private ensureDrainRunning(): Promise<void> {
    if (this.activeDrainPromise !== null) {
      this.followUpPending = true;
      return this.activeDrainPromise;
    }
    const drain = this.runDrainLoop();
    this.activeDrainPromise = drain;
    return drain;
  }

  private async runDrainLoop(): Promise<void> {
    this.lastRunError = null;
    try {
      do {
        this.followUpPending = false;
        try {
          await this.runSyncFn();
          this.consecutiveFailures = 0;
          this.lastRunError = null;
        } catch (err) {
          this.consecutiveFailures += 1;
          this.lastRunError = err;
          this.onBackgroundError?.(err);
          this.scheduleRetryIfApplicable(err);
          break;
        }
      } while (this.followUpPending && !this.aborted);
    } finally {
      this.activeDrainPromise = null;
    }
  }
}
