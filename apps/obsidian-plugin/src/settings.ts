import { type App, Notice, type Plugin, PluginSettingTab, Setting } from "obsidian";
import type { PluginDiagnosticsSnapshot } from "./diagnostics.js";

export interface ObsidianCloudSyncSettings {
  serverUrl: string;
  vaultId: string;
  deviceLabel: string;
  qaMode?: boolean;
  qaSecrets?: Record<string, string>;
}

export const DEFAULT_SETTINGS: Readonly<ObsidianCloudSyncSettings> = Object.freeze({
  serverUrl: "",
  vaultId: "",
  deviceLabel: "",
});

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function sanitizeQaSecrets(raw: unknown): Record<string, string> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const clean: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!FORBIDDEN_KEYS.has(key) && typeof val === "string") {
      clean[key] = val;
    }
  }
  return clean;
}

export function normalizeSettings(raw: unknown): ObsidianCloudSyncSettings {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ...DEFAULT_SETTINGS };
  }
  const rec = raw as {
    serverUrl?: unknown;
    vaultId?: unknown;
    deviceLabel?: unknown;
    qaMode?: unknown;
    qaSecrets?: unknown;
  };
  const qaMode = rec.qaMode === true;
  const qaSecrets = qaMode ? sanitizeQaSecrets(rec.qaSecrets) : undefined;

  return {
    serverUrl: typeof rec.serverUrl === "string" ? rec.serverUrl : "",
    vaultId: typeof rec.vaultId === "string" ? rec.vaultId : "",
    deviceLabel: typeof rec.deviceLabel === "string" ? rec.deviceLabel : "",
    ...(qaMode ? { qaMode: true } : {}),
    ...(qaSecrets !== undefined ? { qaSecrets } : {}),
  };
}

export function serializeSettingsForSave(
  settings: ObsidianCloudSyncSettings,
): ObsidianCloudSyncSettings {
  const base: ObsidianCloudSyncSettings = {
    serverUrl: settings.serverUrl,
    vaultId: settings.vaultId,
    deviceLabel: settings.deviceLabel,
  };
  if (settings.qaMode === true) {
    base.qaMode = true;
    if (settings.qaSecrets !== undefined) {
      base.qaSecrets = { ...settings.qaSecrets };
    }
  }
  return base;
}

export interface SettingsHost {
  getSettings(): ObsidianCloudSyncSettings;
  updateSettings(
    patch: Partial<Pick<ObsidianCloudSyncSettings, "serverUrl" | "vaultId" | "deviceLabel">>,
  ): Promise<void>;
  probeConnection(): Promise<PluginDiagnosticsSnapshot>;
}

function formatProbeFeedback(snapshot: PluginDiagnosticsSnapshot): string {
  if (snapshot.connectionState === "ready") {
    return `Connected to sync server (protocol v${snapshot.protocolVersion}).`;
  }
  if (snapshot.connectionState === "unconfigured") {
    return "Configure a Server URL before verifying connection.";
  }
  return snapshot.lastError
    ? `Sync connection ${snapshot.connectionState}: ${snapshot.lastError}`
    : `Sync connection ${snapshot.connectionState}.`;
}

interface TextSettingDescriptor {
  readonly name: string;
  readonly desc: string;
  readonly placeholder: string;
  readonly value: string;
  readonly onSave: (value: string) => Promise<void>;
}

function addTextSetting(containerEl: HTMLElement, descriptor: TextSettingDescriptor): void {
  new Setting(containerEl)
    .setName(descriptor.name)
    .setDesc(descriptor.desc)
    .addText((text) => {
      text
        .setPlaceholder(descriptor.placeholder)
        .setValue(descriptor.value)
        .onChange(async (value) => {
          await descriptor.onSave(value);
        });
    });
}

export class ObsidianCloudSyncSettingTab extends PluginSettingTab {
  private readonly host: SettingsHost;

  constructor(app: App, plugin: Plugin, host: SettingsHost) {
    super(app, plugin);
    this.host = host;
  }

  override display(): void {
    const { containerEl } = this;
    if (typeof (containerEl as { empty?: () => void }).empty === "function") {
      containerEl.empty();
    } else {
      containerEl.textContent = "";
    }

    const current = this.host.getSettings();
    addTextSetting(containerEl, {
      name: "Server URL",
      desc: "HTTPS (or local HTTP) base URL of your Obsidian Cloud Sync Worker.",
      placeholder: "https://sync.example.com",
      value: current.serverUrl,
      onSave: (serverUrl) => this.host.updateSettings({ serverUrl }),
    });
    addTextSetting(containerEl, {
      name: "Vault ID",
      desc: "Logical vault identifier routed to its isolated Durable Object.",
      placeholder: "vault-main",
      value: current.vaultId,
      onSave: (vaultId) => this.host.updateSettings({ vaultId }),
    });
    addTextSetting(containerEl, {
      name: "Device label",
      desc: "Human-readable label identifying this device.",
      placeholder: "MacBook Pro",
      value: current.deviceLabel,
      onSave: (deviceLabel) => this.host.updateSettings({ deviceLabel }),
    });

    new Setting(containerEl)
      .setName("Verify connection")
      .setDesc("Run capability and format handshake against the configured server.")
      .addButton((button) => {
        button.setButtonText("Verify connection").onClick(async () => {
          button.setDisabled(true);
          try {
            const snapshot = await this.host.probeConnection();
            new Notice(formatProbeFeedback(snapshot));
          } finally {
            button.setDisabled(false);
          }
        });
      });
  }
}
