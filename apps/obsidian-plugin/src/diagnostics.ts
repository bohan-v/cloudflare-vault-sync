import type { HandshakeResponse, ProtocolVersion } from "@ocs/protocol";
import {
  assertValidBulkDeleteThreshold,
  type BulkDeleteThreshold,
  classifySyncError,
  DEFAULT_BULK_DELETE_THRESHOLD,
  type SyncCycleResult,
  type SyncStateSnapshot,
} from "@ocs/sync-core";

export type ConnectionState = "unconfigured" | "probing" | "ready" | "incompatible" | "error";

export type SyncState =
  "idle" | "syncing" | "offline" | "revoked" | "conflict" | "bulk_delete_paused" | "error";

export type SecretBackendKind = "obsidian-keychain" | "qa-profile";

export interface SyncControllerDiagnostics {
  readonly enrolledDeviceId: string | null;
  readonly syncState: SyncState;
  readonly lastSyncedSeq: number;
  readonly trackedFileCount: number;
  readonly wsConnected: boolean;
  readonly journalDepth: number;
  readonly preservedConflictCount: number;
  readonly pendingBulkDeleteCount: number;
}

export interface PluginDiagnosticsSnapshot extends SyncControllerDiagnostics {
  readonly pluginId: string;
  readonly pluginVersion: string;
  readonly protocolVersion: ProtocolVersion;
  readonly connectionState: ConnectionState;
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly secretBackend: SecretBackendKind;
  readonly lastHandshake: HandshakeResponse | null;
  readonly lastError: string | null;
}

export class SyncTelemetryTracker {
  enrolledDeviceId: string | null = null;
  syncState: SyncState = "idle";
  lastSyncedSeq = 0;
  trackedFileCount = 0;
  journalDepth = 0;
  preservedConflictCount = 0;
  pendingBulkDeleteCount = 0;
  wsConnected = false;
  bulkDeleteThreshold: BulkDeleteThreshold = DEFAULT_BULK_DELETE_THRESHOLD;
  pendingBulkApproval = false;

  setBulkDeleteThreshold(threshold: BulkDeleteThreshold): BulkDeleteThreshold {
    const validated = assertValidBulkDeleteThreshold(threshold);
    this.bulkDeleteThreshold = validated;
    return validated;
  }

  applySavedSnapshot(snap: SyncStateSnapshot): void {
    this.lastSyncedSeq = snap.lastSyncedSeq;
    this.trackedFileCount = Object.keys(snap.filesByPath).length;
    this.journalDepth = (snap.pendingJournalEntries ?? []).length;
    this.preservedConflictCount = snap.preservedConflictCount ?? 0;
  }

  resetVaultCounters(): void {
    this.lastSyncedSeq = 0;
    this.trackedFileCount = 0;
    this.journalDepth = 0;
    this.preservedConflictCount = 0;
    this.pendingBulkDeleteCount = 0;
    this.pendingBulkApproval = false;
  }

  applyCycleResult(result: SyncCycleResult): string | null {
    this.lastSyncedSeq = result.lastSyncedSeq;
    this.trackedFileCount = result.trackedFileCount;
    this.journalDepth = result.journalDepth;
    this.preservedConflictCount = result.preservedConflictCount;
    this.pendingBulkDeleteCount = result.bulkDeletePaused?.count ?? 0;

    if (result.conflicts.length > 0) {
      this.syncState = "conflict";
      return result.conflicts[0]?.message ?? "Sync conflict detected";
    }
    if (result.bulkDeletePaused !== null) {
      const p = result.bulkDeletePaused;
      this.syncState = "bulk_delete_paused";
      return `Paused ${p.direction} bulk delete of ${p.count} files; explicit approval required.`;
    }
    this.syncState = "idle";
    return null;
  }

  applyError(err: unknown): { readonly message: string; readonly isRevoked: boolean } {
    const classified = classifySyncError(err);
    if (classified.category === "revoked") {
      this.syncState = "revoked";
      return { message: classified.message, isRevoked: true };
    }
    this.syncState = classified.isOffline ? "offline" : "error";
    return { message: classified.message, isRevoked: false };
  }

  toSnapshot(): SyncControllerDiagnostics {
    return {
      enrolledDeviceId: this.enrolledDeviceId,
      syncState: this.syncState,
      lastSyncedSeq: this.lastSyncedSeq,
      trackedFileCount: this.trackedFileCount,
      wsConnected: this.wsConnected,
      journalDepth: this.journalDepth,
      preservedConflictCount: this.preservedConflictCount,
      pendingBulkDeleteCount: this.pendingBulkDeleteCount,
    };
  }
}

function freezeHandshake(handshake: HandshakeResponse): HandshakeResponse {
  if (handshake.compatible) {
    return Object.freeze({
      ...handshake,
      serverCapabilities: Object.freeze([...handshake.serverCapabilities]),
    });
  }
  return Object.freeze({
    ...handshake,
    supportedProtocolRange: Object.freeze({ ...handshake.supportedProtocolRange }),
  });
}

export function cloneDiagnosticsSnapshot(
  snapshot: PluginDiagnosticsSnapshot,
): PluginDiagnosticsSnapshot {
  return Object.freeze({
    ...snapshot,
    lastHandshake: snapshot.lastHandshake === null ? null : freezeHandshake(snapshot.lastHandshake),
  });
}
