import { type HandshakeResponse, PROTOCOL_VERSION } from "@ocs/protocol";
import {
  getSyncRuntimeMetadata,
  type HttpTransport,
  negotiateHandshake,
  type SecretStore,
  type SyncRuntimeMetadata,
} from "@ocs/sync-core";
import { type App, Plugin, type PluginManifest } from "obsidian";
import {
  type ConnectionState,
  cloneDiagnosticsSnapshot,
  type PluginDiagnosticsSnapshot,
  type SecretBackendKind,
} from "./diagnostics.js";
import { createPluginSecretStore, type ObsidianSecretStorageLike } from "./secret-store.js";
import {
  DEFAULT_SETTINGS,
  normalizeSettings,
  type ObsidianCloudSyncSettings,
  ObsidianCloudSyncSettingTab,
  serializeSettingsForSave,
} from "./settings.js";
import { SyncStatusBar } from "./status-bar.js";

export const PLUGIN_ID = "obsidian-cloud-sync";

export type {
  ConnectionState,
  ObsidianCloudSyncSettings,
  PluginDiagnosticsSnapshot,
  SecretBackendKind,
};

export interface ObsidianCloudSyncPluginOptions {
  readonly transport?: HttpTransport;
}

function formatIncompatibleReason(response: HandshakeResponse): string {
  if (response.compatible) {
    return "";
  }
  if (response.reason === "client_upgrade_required") {
    return `Plugin upgrade required (minimum client format v${response.minClientFormatVersion}).`;
  }
  return `Server protocol range v${response.supportedProtocolRange.min}..v${response.supportedProtocolRange.max} is incompatible with client protocol v${PROTOCOL_VERSION}.`;
}

export default class ObsidianCloudSyncPlugin extends Plugin {
  private readonly transport: HttpTransport | undefined;
  private runtimeMetadata: SyncRuntimeMetadata | null = null;
  private currentSettings: ObsidianCloudSyncSettings = { ...DEFAULT_SETTINGS };
  private secretStore: SecretStore | null = null;
  private secretBackend: SecretBackendKind = "obsidian-keychain";
  private statusBar: SyncStatusBar = new SyncStatusBar(null);
  private connectionState: ConnectionState = "unconfigured";
  private lastHandshake: HandshakeResponse | null = null;
  private lastError: string | null = null;
  private probeSeq = 0;
  private activeProbeController: AbortController | null = null;
  private unloaded = false;

  constructor(app: App, manifest: PluginManifest, options: ObsidianCloudSyncPluginOptions = {}) {
    super(app, manifest);
    this.transport = options.transport;
  }

  override async onload(): Promise<void> {
    this.unloaded = false;
    this.runtimeMetadata = getSyncRuntimeMetadata();
    await this.reloadConfiguration();
    if (this.unloaded) {
      return;
    }

    const barEl = typeof this.addStatusBarItem === "function" ? this.addStatusBarItem() : null;
    this.statusBar = new SyncStatusBar(barEl);
    this.statusBar.update(this.connectionState, this.lastError);

    if (typeof this.addSettingTab === "function") {
      this.addSettingTab(new ObsidianCloudSyncSettingTab(this.app, this, this));
    }
    if (typeof this.addCommand === "function") {
      this.addCommand({
        id: "verify-connection",
        name: "Verify sync server connection",
        callback: () => {
          void this.probeConnection();
        },
      });
    }

    if (this.currentSettings.serverUrl.trim().length > 0) {
      void this.probeConnection();
    }
  }

  override onunload(): void {
    this.unloaded = true;
    this.probeSeq += 1;
    this.activeProbeController?.abort();
    this.activeProbeController = null;
    this.runtimeMetadata = null;
    this.secretStore = null;
  }

  getRuntimeMetadata(): SyncRuntimeMetadata | null {
    return this.runtimeMetadata;
  }

  getSecretStore(): SecretStore {
    if (!this.secretStore) {
      this.configureSecretStore();
    }
    if (!this.secretStore) {
      throw new Error("SecretStore failed to initialize");
    }
    return this.secretStore;
  }

  getSettings(): ObsidianCloudSyncSettings {
    return {
      serverUrl: this.currentSettings.serverUrl,
      vaultId: this.currentSettings.vaultId,
      deviceLabel: this.currentSettings.deviceLabel,
      ...(this.currentSettings.qaMode === true ? { qaMode: true } : {}),
      ...(this.currentSettings.qaMode === true && this.currentSettings.qaSecrets
        ? { qaSecrets: { ...this.currentSettings.qaSecrets } }
        : {}),
    };
  }

  async updateSettings(
    patch: Partial<Pick<ObsidianCloudSyncSettings, "serverUrl" | "vaultId" | "deviceLabel">>,
  ): Promise<void> {
    this.currentSettings = {
      ...this.currentSettings,
      ...(patch.serverUrl !== undefined ? { serverUrl: patch.serverUrl } : {}),
      ...(patch.vaultId !== undefined ? { vaultId: patch.vaultId } : {}),
      ...(patch.deviceLabel !== undefined ? { deviceLabel: patch.deviceLabel } : {}),
    };
    await this.persistCurrentSettings();
  }

  getDiagnostics(): PluginDiagnosticsSnapshot {
    return cloneDiagnosticsSnapshot({
      pluginId: this.manifest.id || PLUGIN_ID,
      pluginVersion: this.manifest.version,
      protocolVersion: PROTOCOL_VERSION,
      connectionState: this.connectionState,
      serverUrl: this.currentSettings.serverUrl.trim(),
      vaultId: this.currentSettings.vaultId.trim(),
      secretBackend: this.secretBackend,
      lastHandshake: this.lastHandshake,
      lastError: this.lastError,
    });
  }

  async probeConnection(): Promise<PluginDiagnosticsSnapshot> {
    const seq = ++this.probeSeq;
    this.activeProbeController?.abort();
    this.activeProbeController = null;

    const serverUrl = this.currentSettings.serverUrl.trim();
    const vaultId = this.currentSettings.vaultId.trim();
    if (serverUrl.length === 0) {
      this.applyConnectionOutcome("unconfigured", null, null);
      return this.getDiagnostics();
    }

    const controller = new AbortController();
    this.activeProbeController = controller;
    this.applyConnectionOutcome("probing", this.lastHandshake, null);

    const result = await negotiateHandshake({
      serverUrl,
      clientPluginVersion: this.manifest.version,
      ...(vaultId.length > 0 ? { vaultId } : {}),
      ...(this.transport ? { transport: this.transport } : {}),
      signal: controller.signal,
    });

    if (this.unloaded || seq !== this.probeSeq) {
      return this.getDiagnostics();
    }
    this.activeProbeController = null;

    if (result.status === "compatible") {
      this.applyConnectionOutcome("ready", result.response, null);
    } else if (result.status === "incompatible") {
      this.applyConnectionOutcome(
        "incompatible",
        result.response,
        formatIncompatibleReason(result.response),
      );
    } else {
      this.applyConnectionOutcome("error", null, result.message);
    }
    return this.getDiagnostics();
  }

  private applyConnectionOutcome(
    state: ConnectionState,
    handshake: HandshakeResponse | null,
    errorMessage: string | null,
  ): void {
    this.connectionState = state;
    this.lastHandshake = handshake;
    this.lastError = errorMessage;
    this.statusBar.update(state, errorMessage);
  }

  private async reloadConfiguration(): Promise<void> {
    const raw = typeof this.loadData === "function" ? await this.loadData() : undefined;
    this.currentSettings = normalizeSettings(raw);
    this.configureSecretStore();
  }

  private configureSecretStore(): void {
    const configured = createPluginSecretStore({
      qaMode: this.currentSettings.qaMode === true,
      getObsidianSecretStorage: () =>
        (this.app as { secretStorage?: ObsidianSecretStorageLike } | undefined)?.secretStorage,
      readSettings: () => this.currentSettings,
      writeQaSecrets: async (nextSecrets) => {
        this.currentSettings = {
          ...this.currentSettings,
          qaSecrets: nextSecrets,
        };
        await this.persistCurrentSettings();
      },
    });
    this.secretBackend = configured.backend;
    this.secretStore = configured.store;
  }

  private async persistCurrentSettings(): Promise<void> {
    if (typeof this.saveData === "function") {
      await this.saveData(serializeSettingsForSave(this.currentSettings));
    }
  }
}
