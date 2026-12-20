import type { HandshakeResponse, ProtocolVersion } from "@ocs/protocol";
import type {
  BulkDeleteThreshold,
  DecryptedRevisionEntry,
  RestoreRevisionResult,
  SelectiveCheckoutPolicy,
  UpdateSelectiveCheckoutOptions,
} from "@ocs/sync-core";

export type PeerKind = "macos" | "linux-docker";

export type PeerConnectionState = "unconfigured" | "probing" | "ready" | "incompatible" | "error";

export type PeerSyncState =
  | "idle"
  | "syncing"
  | "offline"
  | "revoked"
  | "upgrade_required"
  | "conflict"
  | "bulk_delete_paused"
  | "error";

export type PeerSecretBackendKind = "obsidian-keychain" | "qa-profile";

export interface PeerDiagnosticsSnapshot {
  readonly pluginId: string;
  readonly pluginVersion: string;
  readonly protocolVersion: ProtocolVersion;
  readonly connectionState: PeerConnectionState;
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly secretBackend: PeerSecretBackendKind;
  readonly selectiveCheckout?: SelectiveCheckoutPolicy;
  readonly lastHandshake: HandshakeResponse | null;
  readonly lastError: string | null;
  readonly enrolledDeviceId: string | null;
  readonly syncState: PeerSyncState;
  readonly requiredClientFormatVersion: number | null;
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
  readonly selectiveCheckout?: SelectiveCheckoutPolicy;
  readonly qaClientFormatVersion?: number;
}

export interface WaitForDiagnosticsOptions {
  readonly label?: string;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
}

export interface RestorePeerRevisionOptions {
  readonly fileId: string;
  readonly fileRev: number;
  readonly targetPath?: string;
}

export interface RestorePeerRevisionOutcome extends RestoreRevisionResult {
  readonly diagnostics: PeerDiagnosticsSnapshot;
}

export interface PeerBackupPassphraseOptions {
  readonly passphrase?: string;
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
  updateSelectiveCheckout(
    policy: SelectiveCheckoutPolicy,
    options?: UpdateSelectiveCheckoutOptions,
  ): Promise<PeerDiagnosticsSnapshot>;
  disableSyncPlugin(): Promise<void>;
  enableSyncPlugin(): Promise<PeerDiagnosticsSnapshot>;
  reloadPlugin(): Promise<PeerDiagnosticsSnapshot>;
  readIndexedDbState(vaultId?: string): Promise<Record<string, unknown> | null>;
  waitForDiagnostics(
    predicate: (diag: PeerDiagnosticsSnapshot) => boolean,
    options?: WaitForDiagnosticsOptions,
  ): Promise<PeerDiagnosticsSnapshot>;
  configureBulkDeleteThreshold(threshold: BulkDeleteThreshold): Promise<PeerDiagnosticsSnapshot>;
  approvePendingBulkDelete(): Promise<PeerDiagnosticsSnapshot>;
  listFileHistory(vaultPath: string): Promise<readonly DecryptedRevisionEntry[]>;
  listDeletedFiles(): Promise<readonly DecryptedRevisionEntry[]>;
  restoreRevision(options: RestorePeerRevisionOptions): Promise<RestorePeerRevisionOutcome>;
  exportBackupArchive(options?: PeerBackupPassphraseOptions): Promise<Uint8Array<ArrayBuffer>>;
  restoreBackupArchive(
    archiveBytes: Uint8Array,
    options?: PeerBackupPassphraseOptions,
  ): Promise<{ readonly restoredFiles: number }>;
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
