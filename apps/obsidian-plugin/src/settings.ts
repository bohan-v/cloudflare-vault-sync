import { normalizeSelectiveCheckoutPolicy, type SelectiveCheckoutPolicy } from "@ocs/sync-core";
import { type App, Notice, type Plugin, PluginSettingTab, Setting } from "obsidian";
import type { PluginDiagnosticsSnapshot } from "./diagnostics.js";

export interface ObsidianCloudSyncSettings {
  serverUrl: string;
  vaultId: string;
  deviceLabel: string;
  selectiveCheckout?: SelectiveCheckoutPolicy;
  qaMode?: boolean;
  qaSecrets?: Record<string, string>;
  qaClientFormatVersion?: number;
}

export type ObsidianCloudSyncSettingsPatch = Partial<
  Pick<
    ObsidianCloudSyncSettings,
    "serverUrl" | "vaultId" | "deviceLabel" | "selectiveCheckout" | "qaClientFormatVersion"
  >
>;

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

function sanitizeSelectiveCheckout(raw: unknown): SelectiveCheckoutPolicy | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as { includedPrefixes?: unknown; excludedPrefixes?: unknown };
  const included = Array.isArray(rec.includedPrefixes)
    ? rec.includedPrefixes.filter((item): item is string => typeof item === "string")
    : undefined;
  const excluded = Array.isArray(rec.excludedPrefixes)
    ? rec.excludedPrefixes.filter((item): item is string => typeof item === "string")
    : undefined;
  try {
    const normalized = normalizeSelectiveCheckoutPolicy({
      ...(included ? { includedPrefixes: included } : {}),
      ...(excluded ? { excludedPrefixes: excluded } : {}),
    });
    if (normalized.includedPrefixes.length === 0 && normalized.excludedPrefixes.length === 0) {
      return undefined;
    }
    return normalized;
  } catch {
    return undefined;
  }
}

function cloneSelectiveCheckout(
  policy: SelectiveCheckoutPolicy | undefined,
): SelectiveCheckoutPolicy | undefined {
  if (!policy) return undefined;
  const normalized = normalizeSelectiveCheckoutPolicy(policy);
  if (normalized.includedPrefixes.length === 0 && normalized.excludedPrefixes.length === 0) {
    return undefined;
  }
  return {
    includedPrefixes: [...normalized.includedPrefixes],
    excludedPrefixes: [...normalized.excludedPrefixes],
  };
}

function sanitizeQaClientFormatVersion(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1 ? raw : undefined;
}

export function normalizeSettings(raw: unknown): ObsidianCloudSyncSettings {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ...DEFAULT_SETTINGS };
  }
  const rec = raw as {
    serverUrl?: unknown;
    vaultId?: unknown;
    deviceLabel?: unknown;
    selectiveCheckout?: unknown;
    qaMode?: unknown;
    qaSecrets?: unknown;
    qaClientFormatVersion?: unknown;
  };
  const qaMode = rec.qaMode === true;
  const qaSecrets = qaMode ? sanitizeQaSecrets(rec.qaSecrets) : undefined;
  const qaFormat = qaMode ? sanitizeQaClientFormatVersion(rec.qaClientFormatVersion) : undefined;
  const selectiveCheckout = sanitizeSelectiveCheckout(rec.selectiveCheckout);

  return {
    serverUrl: typeof rec.serverUrl === "string" ? rec.serverUrl : "",
    vaultId: typeof rec.vaultId === "string" ? rec.vaultId : "",
    deviceLabel: typeof rec.deviceLabel === "string" ? rec.deviceLabel : "",
    ...(selectiveCheckout !== undefined ? { selectiveCheckout } : {}),
    ...(qaMode ? { qaMode: true } : {}),
    ...(qaSecrets !== undefined ? { qaSecrets } : {}),
    ...(qaFormat !== undefined ? { qaClientFormatVersion: qaFormat } : {}),
  };
}

export function serializeSettingsForSave(
  settings: ObsidianCloudSyncSettings,
): ObsidianCloudSyncSettings {
  const selectiveCheckout = cloneSelectiveCheckout(settings.selectiveCheckout);
  const base: ObsidianCloudSyncSettings = {
    serverUrl: settings.serverUrl,
    vaultId: settings.vaultId,
    deviceLabel: settings.deviceLabel,
    ...(selectiveCheckout !== undefined ? { selectiveCheckout } : {}),
  };
  if (settings.qaMode === true) {
    base.qaMode = true;
    if (settings.qaSecrets !== undefined) {
      base.qaSecrets = { ...settings.qaSecrets };
    }
    const qaFormat = sanitizeQaClientFormatVersion(settings.qaClientFormatVersion);
    if (qaFormat !== undefined) {
      base.qaClientFormatVersion = qaFormat;
    }
  }
  return base;
}

export function clonePublicSettings(
  settings: ObsidianCloudSyncSettings,
): ObsidianCloudSyncSettings {
  return serializeSettingsForSave(settings);
}

export function applySettingsPatch(
  current: ObsidianCloudSyncSettings,
  patch: ObsidianCloudSyncSettingsPatch,
): ObsidianCloudSyncSettings {
  const nextCheckout =
    patch.selectiveCheckout !== undefined
      ? cloneSelectiveCheckout(patch.selectiveCheckout)
      : current.selectiveCheckout;
  const nextQaFormat =
    current.qaMode === true && patch.qaClientFormatVersion !== undefined
      ? sanitizeQaClientFormatVersion(patch.qaClientFormatVersion)
      : current.qaClientFormatVersion;
  const { selectiveCheckout: _dropCheckout, qaClientFormatVersion: _dropFmt, ...rest } = current;
  return {
    ...rest,
    ...(patch.serverUrl !== undefined ? { serverUrl: patch.serverUrl } : {}),
    ...(patch.vaultId !== undefined ? { vaultId: patch.vaultId } : {}),
    ...(patch.deviceLabel !== undefined ? { deviceLabel: patch.deviceLabel } : {}),
    ...(nextCheckout !== undefined ? { selectiveCheckout: nextCheckout } : {}),
    ...(current.qaMode === true && nextQaFormat !== undefined
      ? { qaClientFormatVersion: nextQaFormat }
      : {}),
  };
}

export interface SettingsHost {
  getSettings(): ObsidianCloudSyncSettings;
  updateSettings(patch: ObsidianCloudSyncSettingsPatch): Promise<void>;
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
