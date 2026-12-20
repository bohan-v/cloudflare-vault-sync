import type { ConnectionState, PluginDiagnosticsSnapshot } from "../diagnostics.js";

export type StatusBadgeTone = "muted" | "accent" | "success" | "warning" | "error";

export type StatusPresentationKind =
  | "unconfigured"
  | "probing"
  | "unpaired"
  | "syncing"
  | "synced"
  | "conflict"
  | "offline"
  | "bulk_delete_paused"
  | "revoked"
  | "upgrade_required"
  | "error";

export interface SyncStatusPresentation {
  readonly kind: StatusPresentationKind;
  readonly label: string;
  readonly badgeText: string;
  readonly tone: StatusBadgeTone;
  readonly guidance: string;
  readonly connectionState: ConnectionState;
}

const MAX_SANITIZED_ERROR_CHARS = 220;

export function sanitizeErrorGuidance(
  rawError: string | null | undefined,
  fallback = "Verify your Worker URL, network connection, and device credentials in Cloud Sync settings.",
): string {
  if (typeof rawError !== "string") {
    return fallback;
  }
  let cleaned = "";
  for (let i = 0; i < rawError.length; i += 1) {
    const code = rawError.charCodeAt(i);
    cleaned += (code >= 0 && code <= 31) || code === 127 ? " " : rawError[i];
  }
  cleaned = cleaned
    .replace(/\bocs_dev_[A-Za-z0-9_-]+\b/g, "ocs_dev_[redacted]")
    .replace(/\bocs_pair_[A-Za-z0-9_-]+\b/g, "ocs_pair_[redacted]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) {
    return fallback;
  }
  if (cleaned.length > MAX_SANITIZED_ERROR_CHARS) {
    return `${cleaned.slice(0, MAX_SANITIZED_ERROR_CHARS - 1).trimEnd()}…`;
  }
  return cleaned;
}

function buildStatus(
  kind: StatusPresentationKind,
  badgeText: string,
  tone: StatusBadgeTone,
  guidance: string,
  connectionState: ConnectionState,
): SyncStatusPresentation {
  return { kind, label: `Cloud Sync: ${badgeText}`, badgeText, tone, guidance, connectionState };
}

function resolveRequiredFormatVersion(snapshot: PluginDiagnosticsSnapshot): number | null {
  if (snapshot.requiredClientFormatVersion !== null) {
    return snapshot.requiredClientFormatVersion;
  }
  const hs = snapshot.lastHandshake;
  return hs && !hs.compatible && hs.reason === "client_upgrade_required"
    ? hs.minClientFormatVersion
    : null;
}

function presentUpgradeRequired(snapshot: PluginDiagnosticsSnapshot): SyncStatusPresentation {
  const version = resolveRequiredFormatVersion(snapshot);
  const badgeText = version !== null ? `Upgrade required (v${version})` : "Upgrade required";
  const guidance =
    version !== null
      ? `Local files and queued edits are preserved safely. Update Obsidian Cloud Sync to format v${version}+ to resume syncing.`
      : "Local files and queued edits are preserved safely. Update Obsidian Cloud Sync to a compatible version to resume syncing.";
  return buildStatus("upgrade_required", badgeText, "warning", guidance, snapshot.connectionState);
}

function presentHaltedOrPausedCondition(
  snapshot: PluginDiagnosticsSnapshot,
): SyncStatusPresentation | null {
  const { syncState, connectionState } = snapshot;
  if (syncState === "revoked") {
    return buildStatus(
      "revoked",
      "Device revoked",
      "error",
      "This device's token was revoked. Mint a new pairing code to re-enroll.",
      connectionState,
    );
  }
  if (syncState === "upgrade_required" || connectionState === "incompatible") {
    return presentUpgradeRequired(snapshot);
  }
  if (syncState === "bulk_delete_paused") {
    return buildStatus(
      "bulk_delete_paused",
      `Bulk delete paused (${snapshot.pendingBulkDeleteCount})`,
      "warning",
      "Mass deletion paused for safety. Review and approve in the Cloud Sync Inspector.",
      connectionState,
    );
  }
  return null;
}

function presentTransientSyncCondition(
  snapshot: PluginDiagnosticsSnapshot,
): SyncStatusPresentation | null {
  const { syncState, connectionState } = snapshot;
  if (syncState === "offline") {
    return buildStatus(
      "offline",
      `Offline (${snapshot.journalDepth} queued)`,
      "warning",
      "Changes are safely journaled locally and will sync automatically when online.",
      connectionState,
    );
  }
  if (syncState === "syncing") {
    return buildStatus(
      "syncing",
      "Syncing…",
      "accent",
      "Encrypting and synchronizing vault changes…",
      connectionState,
    );
  }
  if (syncState === "conflict") {
    return buildStatus(
      "conflict",
      "Conflict",
      "warning",
      sanitizeErrorGuidance(
        snapshot.lastError,
        "Resolve the vault path or naming conflict to resume syncing.",
      ),
      connectionState,
    );
  }
  return null;
}

function presentSyncedIdle(snapshot: PluginDiagnosticsSnapshot): SyncStatusPresentation {
  const conflicts = snapshot.preservedConflictCount;
  if (conflicts > 0) {
    const suffix = `${conflicts} conflict${conflicts === 1 ? "" : "s"}`;
    return buildStatus(
      "synced",
      `Synced (${suffix})`,
      "warning",
      `${conflicts} divergent edit${conflicts === 1 ? " was" : "s were"} preserved as conflict copies. Review and merge them in your vault.`,
      snapshot.connectionState,
    );
  }
  return buildStatus(
    "synced",
    "Synced",
    "success",
    "Vault is end-to-end encrypted and up to date.",
    snapshot.connectionState,
  );
}

export function presentSyncStatus(snapshot: PluginDiagnosticsSnapshot): SyncStatusPresentation {
  const haltedOrTransient =
    presentHaltedOrPausedCondition(snapshot) ?? presentTransientSyncCondition(snapshot);
  if (haltedOrTransient !== null) {
    return haltedOrTransient;
  }

  const { connectionState } = snapshot;
  if (snapshot.syncState === "error" || connectionState === "error") {
    return buildStatus(
      "error",
      "Error",
      "error",
      sanitizeErrorGuidance(snapshot.lastError),
      connectionState,
    );
  }
  if (connectionState === "probing") {
    return buildStatus(
      "probing",
      "Connecting…",
      "accent",
      "Verifying sync server connection and protocol compatibility…",
      connectionState,
    );
  }

  const isConfigured = snapshot.serverUrl.trim().length > 0 && snapshot.vaultId.trim().length > 0;
  const isPaired =
    snapshot.enrolledDeviceId !== null && snapshot.enrolledDeviceId.trim().length > 0;
  if (!isConfigured || (connectionState === "unconfigured" && !isPaired)) {
    return buildStatus(
      "unconfigured",
      "Unconfigured",
      "muted",
      "Set your Cloudflare Worker URL and Vault ID in plugin settings.",
      connectionState,
    );
  }
  if (!isPaired) {
    return buildStatus(
      "unpaired",
      "Ready (Unpaired)",
      "muted",
      "Pair this device with a one-time pairing code to enable E2EE sync.",
      connectionState,
    );
  }
  return presentSyncedIdle(snapshot);
}
