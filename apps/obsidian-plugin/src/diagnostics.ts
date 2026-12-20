import { type HandshakeResponse, PROTOCOL_VERSION, type ProtocolVersion } from "@ocs/protocol";
import {
  assertValidBulkDeleteThreshold,
  type BulkDeleteThreshold,
  classifySyncError,
  DEFAULT_BULK_DELETE_THRESHOLD,
  hasSelectiveCheckoutRestrictions,
  normalizeSelectiveCheckoutPolicy,
  type SelectiveCheckoutPolicy,
  type SyncCycleResult,
  type SyncStateSnapshot,
} from "@ocs/sync-core";

export type ConnectionState = "unconfigured" | "probing" | "ready" | "incompatible" | "error";

export type SyncState =
  | "idle"
  | "syncing"
  | "offline"
  | "revoked"
  | "upgrade_required"
  | "conflict"
  | "bulk_delete_paused"
  | "error";

export type SecretBackendKind = "obsidian-keychain" | "qa-profile";

export interface SyncControllerDiagnostics {
  readonly enrolledDeviceId: string | null;
  readonly syncState: SyncState;
  readonly requiredClientFormatVersion: number | null;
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
  readonly selectiveCheckout?: SelectiveCheckoutPolicy;
  readonly lastHandshake: HandshakeResponse | null;
  readonly lastError: string | null;
}

export class SyncTelemetryTracker {
  enrolledDeviceId: string | null = null;
  syncState: SyncState = "idle";
  requiredClientFormatVersion: number | null = null;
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
    this.requiredClientFormatVersion = null;
    this.pendingBulkApproval = false;
  }

  enterUpgradeRequired(minVersion: number | null): void {
    this.syncState = "upgrade_required";
    if (minVersion !== null) {
      this.requiredClientFormatVersion = minVersion;
    }
  }

  clearUpgradeRequiredIfCompatible(): boolean {
    if (this.syncState !== "upgrade_required") {
      return false;
    }
    this.syncState = "idle";
    this.requiredClientFormatVersion = null;
    return true;
  }

  evaluateHandshake(handshake: HandshakeResponse | null): "upgrade_required" | "cleared" | "noop" {
    if (!handshake) return "noop";
    if (!handshake.compatible && handshake.reason === "client_upgrade_required") {
      this.enterUpgradeRequired(handshake.minClientFormatVersion);
      return "upgrade_required";
    }
    return handshake.compatible && this.clearUpgradeRequiredIfCompatible() ? "cleared" : "noop";
  }

  applyCycleResult(result: SyncCycleResult): string | null {
    this.lastSyncedSeq = result.lastSyncedSeq;
    this.trackedFileCount = result.trackedFileCount;
    this.journalDepth = result.journalDepth;
    this.preservedConflictCount = result.preservedConflictCount;
    this.pendingBulkDeleteCount = result.bulkDeletePaused?.count ?? 0;
    this.requiredClientFormatVersion = null;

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

  applyError(err: unknown): {
    readonly message: string;
    readonly isRevoked: boolean;
    readonly isUpgradeRequired: boolean;
  } {
    const classified = classifySyncError(err);
    if (classified.category === "revoked") {
      this.syncState = "revoked";
      return { message: classified.message, isRevoked: true, isUpgradeRequired: false };
    }
    if (classified.category === "upgrade_required") {
      this.enterUpgradeRequired(classified.requiredClientFormatVersion ?? null);
      return { message: classified.message, isRevoked: false, isUpgradeRequired: true };
    }
    this.syncState = classified.isOffline ? "offline" : "error";
    return { message: classified.message, isRevoked: false, isUpgradeRequired: false };
  }

  toSnapshot(): SyncControllerDiagnostics {
    return {
      enrolledDeviceId: this.enrolledDeviceId,
      syncState: this.syncState,
      requiredClientFormatVersion: this.requiredClientFormatVersion,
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

function freezeSelectiveCheckout(
  policy: SelectiveCheckoutPolicy | undefined,
): SelectiveCheckoutPolicy | undefined {
  if (!policy || !hasSelectiveCheckoutRestrictions(policy)) return undefined;
  const normalized = normalizeSelectiveCheckoutPolicy(policy);
  return Object.freeze({
    includedPrefixes: Object.freeze([...normalized.includedPrefixes]),
    excludedPrefixes: Object.freeze([...normalized.excludedPrefixes]),
  });
}

export function cloneDiagnosticsSnapshot(
  snapshot: PluginDiagnosticsSnapshot,
): PluginDiagnosticsSnapshot {
  const frozenCheckout = freezeSelectiveCheckout(snapshot.selectiveCheckout);
  const { selectiveCheckout: _dropCheckout, ...rest } = snapshot;
  return Object.freeze({
    ...rest,
    ...(frozenCheckout !== undefined ? { selectiveCheckout: frozenCheckout } : {}),
    lastHandshake: snapshot.lastHandshake === null ? null : freezeHandshake(snapshot.lastHandshake),
  });
}

export function buildPluginDiagnosticsSnapshot(params: {
  readonly pluginId: string;
  readonly pluginVersion: string;
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly secretBackend: SecretBackendKind;
  readonly selectiveCheckout?: SelectiveCheckoutPolicy;
  readonly syncError: string | null;
  readonly probe: {
    readonly connectionState: ConnectionState;
    readonly lastHandshake: HandshakeResponse | null;
    readonly probeError: string | null;
  };
  readonly controller: SyncControllerDiagnostics;
}): PluginDiagnosticsSnapshot {
  return cloneDiagnosticsSnapshot({
    pluginId: params.pluginId,
    pluginVersion: params.pluginVersion,
    protocolVersion: PROTOCOL_VERSION,
    connectionState: params.probe.connectionState,
    serverUrl: params.serverUrl.trim(),
    vaultId: params.vaultId.trim(),
    secretBackend: params.secretBackend,
    ...(params.selectiveCheckout !== undefined
      ? { selectiveCheckout: params.selectiveCheckout }
      : {}),
    lastHandshake: params.probe.lastHandshake,
    lastError: params.syncError ?? params.probe.probeError,
    ...params.controller,
  });
}
