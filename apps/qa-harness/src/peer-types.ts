import type { HandshakeResponse, ProtocolVersion } from "@ocs/protocol";

export type PeerKind = "macos" | "linux-docker";

export type PeerConnectionState = "unconfigured" | "probing" | "ready" | "incompatible" | "error";

export type PeerSyncState =
  "idle" | "syncing" | "offline" | "revoked" | "conflict" | "bulk_delete_paused" | "error";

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
  readonly enrolledDeviceId: string | null;
  readonly syncState: PeerSyncState;
  readonly lastSyncedSeq: number;
  readonly trackedFileCount: number;
  readonly wsConnected: boolean;
  readonly journalDepth: number;
  readonly preservedConflictCount: number;
  readonly pendingBulkDeleteCount: number;
}

export interface PairPeerDeviceOptions {
  readonly pairingCode: string;
  readonly vaultMasterKeyBase64Url?: string;
}

export interface UpdatePeerSettingsPatch {
  readonly serverUrl?: string;
  readonly vaultId?: string;
  readonly deviceLabel?: string;
}

export interface WaitForDiagnosticsOptions {
  readonly label?: string;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
}

export interface ObsidianPeerHandle {
  readonly kind: PeerKind;
  readonly deviceLabel: string;
  readonly cdpPort: number;
  readonly userDataDir: string;
  readonly vaultDir: string;
  getDiagnostics(): Promise<PeerDiagnosticsSnapshot>;
  probeConnection(): Promise<PeerDiagnosticsSnapshot>;
  pairDevice(options: PairPeerDeviceOptions): Promise<PeerDiagnosticsSnapshot>;
  syncNow(): Promise<PeerDiagnosticsSnapshot>;
  updateSettings(patch: UpdatePeerSettingsPatch): Promise<PeerDiagnosticsSnapshot>;
  waitForDiagnostics(
    predicate: (diag: PeerDiagnosticsSnapshot) => boolean,
    options?: WaitForDiagnosticsOptions,
  ): Promise<PeerDiagnosticsSnapshot>;
  vaultCreateModify(vaultPath: string, content: string | Uint8Array): Promise<void>;
  vaultRename(oldPath: string, newPath: string): Promise<void>;
  vaultDelete(vaultPath: string): Promise<void>;
  vaultListFiles(): Promise<readonly string[]>;
  vaultReadBinary(vaultPath: string): Promise<Uint8Array<ArrayBuffer>>;
  captureScreenshot(filePath: string): Promise<void>;
  getStdout(): Promise<string>;
  getStderr(): Promise<string>;
  getConsoleLogs(): readonly string[];
  isRunning(): Promise<boolean>;
  close(): Promise<void>;
}
