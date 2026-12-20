import { describe, expect, it } from "vitest";
import {
  DEFAULT_LOCAL_DEBOUNCE_MS,
  DEFAULT_MAX_CONTINUOUS_EDIT_CAP_MS,
  DEFAULT_RECONCILE_INTERVAL_MS,
  type SchedulerTimerHandle,
  type SchedulerTimerHost,
  SyncScheduler,
} from "../src/index.js";

class FakeTimerClock {
  nowMs = 0;
  private nextId = 1;
  private readonly tasks = new Map<
    number,
    { dueAt: number; intervalMs: number | null; cb: () => void }
  >();

  readonly clock = { now: () => this.nowMs };

  readonly timers: SchedulerTimerHost = {
    setTimeout: (cb, ms) => {
      const id = this.nextId++;
      this.tasks.set(id, { dueAt: this.nowMs + ms, intervalMs: null, cb });
      return { id } as unknown as SchedulerTimerHandle;
    },
    clearTimeout: (handle) => {
      this.tasks.delete((handle as unknown as { id: number }).id);
    },
    setInterval: (cb, ms) => {
      const id = this.nextId++;
      this.tasks.set(id, { dueAt: this.nowMs + ms, intervalMs: ms, cb });
      return { id } as unknown as SchedulerTimerHandle;
    },
    clearInterval: (handle) => {
      this.tasks.delete((handle as unknown as { id: number }).id);
    },
  };

  advanceBy(deltaMs: number): void {
    const target = this.nowMs + deltaMs;
    while (true) {
      let earliestId: number | null = null;
      let earliestDue = Number.POSITIVE_INFINITY;
      for (const [id, task] of this.tasks.entries()) {
        if (task.dueAt <= target && task.dueAt < earliestDue) {
          earliestDue = task.dueAt;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const task = this.tasks.get(earliestId);
      if (!task) break;
      this.nowMs = task.dueAt;
      if (task.intervalMs !== null) {
        task.dueAt = this.nowMs + task.intervalMs;
      } else {
        this.tasks.delete(earliestId);
      }
      task.cb();
    }
    this.nowMs = target;
  }

  activeTimerCount(): number {
    return this.tasks.size;
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("@ocs/sync-core SyncScheduler", () => {
  it("debounces local mutations by 3s and enforces the 30s continuous-edit cap", async () => {
    const env = new FakeTimerClock();
    let runs = 0;
    const scheduler = new SyncScheduler({
      runSync: async () => {
        runs += 1;
      },
      getLastSyncedSeq: () => 0,
      clock: env.clock,
      timers: env.timers,
    });

    // Quiet 3s debounce
    scheduler.notifyLocalMutation();
    env.advanceBy(2_999);
    expect(runs).toBe(0);
    env.advanceBy(1);
    await flushMicrotasks();
    expect(runs).toBe(1);

    // Continuous edits every 2s fire at exact 30s cap
    for (let step = 0; step < 15; step += 1) {
      scheduler.notifyLocalMutation();
      env.advanceBy(2_000);
    }
    await flushMicrotasks();
    expect(env.nowMs).toBe(DEFAULT_LOCAL_DEBOUNCE_MS + DEFAULT_MAX_CONTINUOUS_EDIT_CAP_MS);
    expect(runs).toBe(2);
  });

  it("coalesces concurrent bursts to a single sync in flight + 1 follow-up run", async () => {
    const env = new FakeTimerClock();
    let startedRuns = 0;
    let releaseFirstRun: () => void = () => {};

    const scheduler = new SyncScheduler({
      runSync: () => {
        startedRuns += 1;
        if (startedRuns === 1) {
          return new Promise<void>((resolve) => {
            releaseFirstRun = resolve;
          });
        }
        return Promise.resolve();
      },
      getLastSyncedSeq: () => 0,
      clock: env.clock,
      timers: env.timers,
    });

    // Trigger first run via remote vaultSeq poke
    scheduler.notifyRemoteVaultChanged(5);
    expect(startedRuns).toBe(1);
    expect(scheduler.isSyncInFlight()).toBe(true);

    // 10 more remote pokes + flushNow while run #1 is in flight coalesce into exactly 1 follow-up
    for (let i = 6; i <= 15; i += 1) {
      scheduler.notifyRemoteVaultChanged(i);
    }
    const flushPromise = scheduler.flushNow();
    expect(startedRuns).toBe(1);

    releaseFirstRun();
    await flushPromise;
    expect(startedRuns).toBe(2);
    expect(scheduler.isSyncInFlight()).toBe(false);
  });

  it("triggers immediately on WS vault_changed > lastSyncedSeq, runs 5m reconciliation, and cleans up on stop()", async () => {
    const env = new FakeTimerClock();
    let lastSyncedSeq = 10;
    let runs = 0;

    const scheduler = new SyncScheduler({
      runSync: async () => {
        runs += 1;
      },
      getLastSyncedSeq: () => lastSyncedSeq,
      clock: env.clock,
      timers: env.timers,
    });

    scheduler.start();

    // Stale or already-seen vaultSeq is ignored
    scheduler.notifyRemoteVaultChanged(10);
    scheduler.notifyRemoteVaultChanged(8);
    await Promise.resolve();
    expect(runs).toBe(0);

    // Newer vaultSeq triggers immediately and cancels any pending local debounce
    scheduler.notifyLocalMutation();
    scheduler.notifyRemoteVaultChanged(11);
    lastSyncedSeq = 11;
    await flushMicrotasks();
    expect(runs).toBe(1);

    // 5-minute periodic reconciliation fires on schedule
    env.advanceBy(DEFAULT_RECONCILE_INTERVAL_MS);
    await flushMicrotasks();
    expect(runs).toBe(2);

    scheduler.stop();
    expect(env.activeTimerCount()).toBe(0);
  });
});
