import {
  type Clock,
  type DecryptedRevisionEntry,
  exportEncryptedBackup,
  type HttpTransport,
  listDeletedFiles,
  listFileRevisions,
  type RestoreRevisionResult,
  restoreEncryptedBackup,
  restoreRevision,
  type SecretStore,
  type SyncStateStore,
  type VaultStorage,
  validateVaultPath,
} from "@ocs/sync-core";
import type { App } from "obsidian";
import type { PluginDiagnosticsSnapshot } from "./diagnostics.js";
import { readStoredSyncCredentials, readStoredVaultMasterKey } from "./secret-keys.js";
import type { ObsidianCloudSyncSettings } from "./settings.js";
import { resolveEffectiveClientFormatVersion, resolvePluginVaultStorage } from "./sync-session.js";

export interface PluginRestoreRevisionOptions {
  readonly fileId: string;
  readonly fileRev: number;
  readonly targetPath?: string;
}

export interface PluginRestoreRevisionOutcome extends RestoreRevisionResult {
  readonly diagnostics: PluginDiagnosticsSnapshot;
}

export interface PluginBackupPassphraseOptions {
  readonly passphrase?: string;
}

export interface PluginRecoveryServiceOptions {
  readonly app: App;
  readonly getSettings: () => ObsidianCloudSyncSettings;
  readonly getSecretStore: () => SecretStore;
  readonly getStateStore: () => SyncStateStore;
  readonly syncNow: () => Promise<PluginDiagnosticsSnapshot>;
  readonly getDiagnostics: () => PluginDiagnosticsSnapshot;
  readonly onLocalFilesRestored: () => void;
  readonly clientFormatVersion?: number;
  readonly vaultStorage?: VaultStorage;
  readonly transport?: HttpTransport;
  readonly clock?: Clock;
}

interface ActiveHistoryCredentials {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly vaultMasterKey: Uint8Array<ArrayBuffer>;
}

export class PluginRecoveryService {
  private readonly opts: PluginRecoveryServiceOptions;

  constructor(options: PluginRecoveryServiceOptions) {
    this.opts = options;
  }

  private async requireHistoryCredentials(): Promise<ActiveHistoryCredentials> {
    const settings = this.opts.getSettings();
    const serverUrl = settings.serverUrl.trim();
    const vaultId = settings.vaultId.trim();
    if (serverUrl.length === 0 || vaultId.length === 0) {
      throw new Error("Configure serverUrl and vaultId before querying revision history");
    }
    const creds = await readStoredSyncCredentials(this.opts.getSecretStore(), vaultId);
    if (!creds) {
      throw new Error("Device is not paired with sync credentials");
    }
    return {
      serverUrl,
      vaultId,
      deviceToken: creds.deviceToken,
      vaultMasterKey: creds.vaultMasterKey,
    };
  }

  async listFileHistory(rawPath: string): Promise<readonly DecryptedRevisionEntry[]> {
    const creds = await this.requireHistoryCredentials();
    const { customConfigDir } = resolvePluginVaultStorage(this.opts.app, this.opts.vaultStorage);
    const checked = validateVaultPath(rawPath, { customConfigDir });
    if (!checked.valid || checked.excluded) {
      throw new Error(`Invalid vault path "${rawPath}"`);
    }
    const state = await this.opts.getStateStore().load();
    let fileId = state.filesByPath[checked.normalizedPath]?.fileId;
    if (!fileId) {
      const deleted = await this.listDeletedFiles();
      fileId = deleted.find((d) => d.normalizedPath === checked.normalizedPath)?.fileId;
    }
    if (!fileId) {
      return [];
    }
    const clientFormatVersion = resolveEffectiveClientFormatVersion(this.opts);
    return listFileRevisions({
      ...creds,
      fileId,
      ...(clientFormatVersion !== undefined ? { clientFormatVersion } : {}),
      ...(this.opts.transport ? { transport: this.opts.transport } : {}),
    });
  }

  async listDeletedFiles(options?: {
    readonly retentionDays?: number;
  }): Promise<readonly DecryptedRevisionEntry[]> {
    const creds = await this.requireHistoryCredentials();
    const clientFormatVersion = resolveEffectiveClientFormatVersion(this.opts);
    return listDeletedFiles({
      ...creds,
      ...(options?.retentionDays !== undefined ? { retentionDays: options.retentionDays } : {}),
      ...(clientFormatVersion !== undefined ? { clientFormatVersion } : {}),
      ...(this.opts.transport ? { transport: this.opts.transport } : {}),
    });
  }

  async restoreRevision(
    options: PluginRestoreRevisionOptions,
  ): Promise<PluginRestoreRevisionOutcome> {
    const creds = await this.requireHistoryCredentials();
    const { vaultStorage, customConfigDir } = resolvePluginVaultStorage(
      this.opts.app,
      this.opts.vaultStorage,
    );
    const clientFormatVersion = resolveEffectiveClientFormatVersion(this.opts);
    const restored = await restoreRevision({
      ...creds,
      vaultStorage,
      stateStore: this.opts.getStateStore(),
      customConfigDir,
      fileId: options.fileId,
      fileRev: options.fileRev,
      ...(options.targetPath !== undefined ? { targetPath: options.targetPath } : {}),
      ...(clientFormatVersion !== undefined ? { clientFormatVersion } : {}),
      ...(this.opts.clock ? { clock: this.opts.clock } : {}),
      ...(this.opts.transport ? { transport: this.opts.transport } : {}),
    });
    const diagnostics = await this.opts.syncNow();
    return {
      ...restored,
      diagnostics,
    };
  }

  async exportBackupArchive(
    options?: PluginBackupPassphraseOptions,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const settings = this.opts.getSettings();
    const vaultId = settings.vaultId.trim() || "local-vault";
    const { vaultStorage, customConfigDir } = resolvePluginVaultStorage(
      this.opts.app,
      this.opts.vaultStorage,
    );
    const storedVmk = await readStoredVaultMasterKey(
      this.opts.getSecretStore(),
      settings.vaultId.trim() || undefined,
    ).catch(() => null);

    return exportEncryptedBackup({
      vaultId,
      vaultStorage,
      customConfigDir,
      ...(storedVmk ? { vaultMasterKey: storedVmk } : {}),
      ...(options?.passphrase !== undefined ? { passphrase: options.passphrase } : {}),
      ...(this.opts.clock ? { clock: this.opts.clock } : {}),
    });
  }

  async restoreBackupArchive(
    archiveBytes: Uint8Array,
    options?: PluginBackupPassphraseOptions,
  ): Promise<{ readonly restoredFiles: number }> {
    const settings = this.opts.getSettings();
    const { vaultStorage } = resolvePluginVaultStorage(this.opts.app, this.opts.vaultStorage);
    const storedVmk = await readStoredVaultMasterKey(
      this.opts.getSecretStore(),
      settings.vaultId.trim() || undefined,
    ).catch(() => null);

    const res = await restoreEncryptedBackup({
      archiveBytes,
      vaultStorage,
      ...(storedVmk ? { vaultMasterKey: storedVmk } : {}),
      ...(options?.passphrase !== undefined ? { passphrase: options.passphrase } : {}),
    });
    this.opts.onLocalFilesRestored();
    return { restoredFiles: res.restoredFiles };
  }
}
