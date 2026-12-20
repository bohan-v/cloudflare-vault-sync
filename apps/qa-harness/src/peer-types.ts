import type { HandshakeResponse, ProtocolVersion } from "@ocs/protocol";

export type PeerKind = "macos" | "linux-docker";

export type PeerConnectionState = "unconfigured" | "probing" | "ready" | "incompatible" | "error";

export type PeerSecretBackendKind = "obsidian-keychain" | "qa-profile";

export interface PeerDiagnosticsSnapshot {
  readonly pluginId: string;
  readonly pluginVersion: string;
  readonly protocolVersion: ProtocolVersion;
  readonly connectionState: PeerConnectionState;
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly secretBackend: PeerSecretBackendKind;
  readonly lastHandshake: HandshakeResponse | null;
  readonly lastError: string | null;
}

export interface ObsidianPeerHandle {
  readonly kind: PeerKind;
  readonly deviceLabel: string;
  readonly cdpPort: number;
  readonly userDataDir: string;
  readonly vaultDir: string;
  getDiagnostics(): Promise<PeerDiagnosticsSnapshot>;
  probeConnection(): Promise<PeerDiagnosticsSnapshot>;
  captureScreenshot(filePath: string): Promise<void>;
  getStdout(): Promise<string>;
  getStderr(): Promise<string>;
  getConsoleLogs(): readonly string[];
  isRunning(): Promise<boolean>;
  close(): Promise<void>;
}
