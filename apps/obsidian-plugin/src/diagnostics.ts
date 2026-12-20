import type { HandshakeResponse, ProtocolVersion } from "@ocs/protocol";

export type ConnectionState = "unconfigured" | "probing" | "ready" | "incompatible" | "error";

export type SyncState = "idle" | "syncing" | "offline" | "revoked" | "conflict" | "error";

export type SecretBackendKind = "obsidian-keychain" | "qa-profile";

export interface PluginDiagnosticsSnapshot {
  readonly pluginId: string;
  readonly pluginVersion: string;
  readonly protocolVersion: ProtocolVersion;
  readonly connectionState: ConnectionState;
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly secretBackend: SecretBackendKind;
  readonly lastHandshake: HandshakeResponse | null;
  readonly lastError: string | null;
  readonly enrolledDeviceId: string | null;
  readonly syncState: SyncState;
  readonly lastSyncedSeq: number;
  readonly trackedFileCount: number;
  readonly wsConnected: boolean;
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
