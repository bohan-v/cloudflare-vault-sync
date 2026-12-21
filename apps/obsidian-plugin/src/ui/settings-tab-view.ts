import { normalizeSelectiveCheckoutPolicy, type SelectiveCheckoutPolicy } from "@ocs/sync-core";
import { Notice, Setting } from "obsidian";
import type { PluginDiagnosticsSnapshot } from "../diagnostics.js";
import type { SettingsHost } from "../settings.js";
import { sanitizeErrorGuidance } from "./status-presenter.js";

export function parseCheckoutPrefixInput(raw: string): string[] {
  return raw
    .split(/[\r\n,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function formatCheckoutPrefixInput(prefixes: readonly string[] | undefined): string {
  return prefixes && prefixes.length > 0 ? prefixes.join(", ") : "";
}

function formatProbeFeedback(snapshot: PluginDiagnosticsSnapshot): string {
  if (snapshot.connectionState === "ready") {
    return `Connected to sync server (protocol v${snapshot.protocolVersion}).`;
  }
  if (snapshot.connectionState === "unconfigured") {
    return "Configure a server URL before verifying connection.";
  }
  return snapshot.lastError
    ? `Sync connection ${snapshot.connectionState}: ${sanitizeErrorGuidance(snapshot.lastError)}`
    : `Sync connection ${snapshot.connectionState}.`;
}

interface TextSettingDescriptor {
  readonly name: string;
  readonly desc: string;
  readonly placeholder: string;
  readonly value: string;
  readonly onSave: (value: string) => Promise<void> | void;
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

function addMultilineOrTextSetting(
  containerEl: HTMLElement,
  descriptor: TextSettingDescriptor,
): void {
  const row = new Setting(containerEl).setName(descriptor.name).setDesc(descriptor.desc);
  if (typeof row.addTextArea === "function") {
    row.addTextArea((area) => {
      area
        .setPlaceholder(descriptor.placeholder)
        .setValue(descriptor.value)
        .onChange(async (value) => {
          await descriptor.onSave(value);
        });
    });
    return;
  }
  row.addText((text) => {
    text
      .setPlaceholder(descriptor.placeholder)
      .setValue(descriptor.value)
      .onChange(async (value) => {
        await descriptor.onSave(value);
      });
  });
}

async function persistSelectiveCheckoutEdit(
  host: SettingsHost,
  nextRaw: SelectiveCheckoutPolicy,
): Promise<boolean> {
  let normalized: SelectiveCheckoutPolicy;
  try {
    normalized = normalizeSelectiveCheckoutPolicy(nextRaw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Invalid folder prefix";
    new Notice(`Invalid selective checkout folder prefix: ${sanitizeErrorGuidance(msg)}`);
    return false;
  }
  if (typeof host.updateSelectiveCheckout === "function") {
    await host.updateSelectiveCheckout(normalized);
  } else {
    await host.updateSettings({ selectiveCheckout: normalized });
  }
  return true;
}

function renderConnectionAndModalActions(containerEl: HTMLElement, host: SettingsHost): void {
  new Setting(containerEl)
    .setName("Verify connection")
    .setDesc("Run capability and format handshake against the configured server.")
    .addButton((button) => {
      button.setButtonText("Verify connection").onClick(async () => {
        button.setDisabled(true);
        try {
          const snapshot = await host.probeConnection();
          new Notice(formatProbeFeedback(snapshot));
        } finally {
          button.setDisabled(false);
        }
      });
    });

  new Setting(containerEl)
    .setName("Pair device")
    .setDesc("Enroll this device with a one-time pairing code and 256-bit Vault Master Key.")
    .addButton((button) => {
      button.setButtonText("Pair device…").onClick(() => {
        host.openDevicePairingModal?.();
      });
    });

  new Setting(containerEl)
    .setName("Sync status and recovery")
    .setDesc("Inspect live sync queue, WebSocket state, conflicts, and bulk-delete gates.")
    .addButton((button) => {
      button.setButtonText("Open inspector").onClick(() => {
        host.openSyncInspector?.();
      });
    });
}

function renderSelectiveCheckoutSection(containerEl: HTMLElement, host: SettingsHost): void {
  const checkout = host.getSettings().selectiveCheckout;
  let draftIncluded = formatCheckoutPrefixInput(checkout?.includedPrefixes);
  let draftExcluded = formatCheckoutPrefixInput(checkout?.excludedPrefixes);

  addMultilineOrTextSetting(containerEl, {
    name: "Included folders",
    desc: "Optional comma- or newline-separated folder prefixes to sync on this device (leave blank for all folders).",
    placeholder: "Projects, Notes/Daily",
    value: draftIncluded,
    onSave: (rawIncluded) => {
      draftIncluded = rawIncluded;
    },
  });

  addMultilineOrTextSetting(containerEl, {
    name: "Excluded folders",
    desc: "Optional comma- or newline-separated folder prefixes to skip downloading on this device.",
    placeholder: "Archive, Attachments/Raw",
    value: draftExcluded,
    onSave: (rawExcluded) => {
      draftExcluded = rawExcluded;
    },
  });

  new Setting(containerEl)
    .setName("Apply selective checkout")
    .setDesc("Save included/excluded folder prefixes and reconcile local checkout.")
    .addButton((button) => {
      button.setButtonText("Apply selective checkout").onClick(async () => {
        button.setDisabled(true);
        try {
          const saved = await persistSelectiveCheckoutEdit(host, {
            includedPrefixes: parseCheckoutPrefixInput(draftIncluded),
            excludedPrefixes: parseCheckoutPrefixInput(draftExcluded),
          });
          if (saved) {
            new Notice("Updated selective checkout folder filter.");
          }
        } finally {
          button.setDisabled(false);
        }
      });
    });
}

export function renderPluginSettingsTab(containerEl: HTMLElement, host: SettingsHost): void {
  if (typeof (containerEl as { empty?: () => void }).empty === "function") {
    containerEl.empty();
  } else {
    containerEl.textContent = "";
  }

  const current = host.getSettings();
  addTextSetting(containerEl, {
    name: "Server URL",
    desc: "HTTPS (or local HTTP) base URL of your Cloudflare Worker.",
    placeholder: "https://sync.example.com",
    value: current.serverUrl,
    onSave: (serverUrl) => host.updateSettings({ serverUrl }),
  });
  addTextSetting(containerEl, {
    name: "Vault ID",
    desc: "Logical vault identifier routed to its isolated Durable Object.",
    placeholder: "vault-main",
    value: current.vaultId,
    onSave: (vaultId) => host.updateSettings({ vaultId }),
  });
  addTextSetting(containerEl, {
    name: "Device label",
    desc: "Human-readable label identifying this device.",
    placeholder: "MacBook Pro",
    value: current.deviceLabel,
    onSave: (deviceLabel) => host.updateSettings({ deviceLabel }),
  });

  renderConnectionAndModalActions(containerEl, host);
  new Setting(containerEl).setName("Selective checkout").setHeading();
  renderSelectiveCheckoutSection(containerEl, host);
}
