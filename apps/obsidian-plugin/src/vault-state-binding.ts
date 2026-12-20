import {
  createEmptySyncStateSnapshot,
  migrateSyncStateSnapshot,
  type SyncStateSnapshot,
  type SyncStateStore,
} from "@ocs/sync-core";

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
