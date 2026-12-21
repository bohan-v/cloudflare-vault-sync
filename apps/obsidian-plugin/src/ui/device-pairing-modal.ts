import { decodeVaultMasterKey, encodeVaultMasterKey, generateVaultMasterKey } from "@ocs/sync-core";
import { type App, Modal, Notice, Setting } from "obsidian";
import type { PluginDiagnosticsSnapshot } from "../diagnostics.js";
import type { PairDeviceOptions } from "../secret-keys.js";
import type { ObsidianCloudSyncSettings } from "../settings.js";
import { sanitizeErrorGuidance } from "./status-presenter.js";

export interface DevicePairingHost {
  getSettings(): ObsidianCloudSyncSettings;
  pairDevice(options: PairDeviceOptions): Promise<PluginDiagnosticsSnapshot>;
}

function clearElement(el: HTMLElement): void {
  const maybeObsidian = el as unknown as { empty?: () => void };
  if (typeof maybeObsidian.empty === "function") {
    maybeObsidian.empty();
  } else {
    el.textContent = "";
  }
}

function addClassIfSupported(el: HTMLElement | undefined, cls: string): void {
  const maybeObsidian = el as unknown as { addClass?: (c: string) => void } | undefined;
  if (maybeObsidian && typeof maybeObsidian.addClass === "function") {
    maybeObsidian.addClass(cls);
  }
}

async function copyTextToClipboard(value: string): Promise<boolean> {
  const nav = (
    globalThis as {
      navigator?: { clipboard?: { writeText?: (text: string) => Promise<void> } };
    }
  ).navigator;
  if (!nav?.clipboard || typeof nav.clipboard.writeText !== "function") {
    return false;
  }
  try {
    await nav.clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}

export class DevicePairingModal extends Modal {
  private readonly host: DevicePairingHost;
  private readonly onPaired: (() => void) | undefined;
  private pairingCode = "";
  private vaultMasterKeyBase64Url = "";
  private generatedFreshKey = false;
  private completedGeneratedVmk: string | null = null;
  private errorMessage: string | null = null;
  private submitting = false;
  private isOpenFlag = false;

  constructor(app: App, host: DevicePairingHost, onPaired?: () => void) {
    super(app);
    this.host = host;
    this.onPaired = onPaired;
  }

  getGeneratedVaultMasterKey(): string | null {
    return (
      this.completedGeneratedVmk ?? (this.generatedFreshKey ? this.vaultMasterKeyBase64Url : null)
    );
  }

  override onOpen(): void {
    this.isOpenFlag = true;
    if (typeof this.setTitle === "function") {
      this.setTitle("Pair device with sync server");
    } else if (this.titleEl) {
      this.titleEl.textContent = "Pair device with sync server";
    }
    addClassIfSupported(this.modalEl, "ocs-modal");
    addClassIfSupported(this.contentEl, "ocs-pairing-modal");
    this.render();
  }

  override onClose(): void {
    this.isOpenFlag = false;
    clearElement(this.contentEl);
  }

  render(): void {
    clearElement(this.contentEl);
    if (this.completedGeneratedVmk !== null) {
      this.renderGeneratedKeyCompletion(this.completedGeneratedVmk);
      return;
    }
    this.renderTargetHeader();
    this.renderCredentialInputs();
    this.renderFeedbackBanners();
    this.renderSubmitControls();
  }

  private renderTargetHeader(): void {
    const settings = this.host.getSettings();
    const server = settings.serverUrl.trim() || "unconfigured";
    const vault = settings.vaultId.trim() || "unconfigured";
    const row = new Setting(this.contentEl)
      .setName("Target vault")
      .setDesc(`Server: ${server} · Vault ID: ${vault}`);
    if (typeof row.setClass === "function") {
      row.setClass("ocs-pairing-target");
    }
  }

  private renderCredentialInputs(): void {
    new Setting(this.contentEl)
      .setName("One-time pairing code")
      .setDesc("Short-lived pairing token minted on your Worker (ocs_pair_…).")
      .addText((text) => {
        text
          .setPlaceholder("ocs_pair_…")
          .setValue(this.pairingCode)
          .onChange((value) => {
            this.pairingCode = value;
            this.errorMessage = null;
          });
      });

    new Setting(this.contentEl)
      .setName("Vault Master Key (256-bit base64url)")
      .setDesc(
        "Paste your existing 43-character Vault Master Key to join an existing vault, or generate a fresh key for initial vault enrollment.",
      )
      .addText((text) => {
        text
          .setPlaceholder("Paste existing key or generate fresh key")
          .setValue(this.vaultMasterKeyBase64Url)
          .onChange((value) => {
            this.vaultMasterKeyBase64Url = value;
            this.generatedFreshKey = false;
            this.errorMessage = null;
          });
      });

    new Setting(this.contentEl)
      .setName("Initial vault key")
      .setDesc("Generate a random 256-bit Vault Master Key locally (never sent to the server).")
      .addButton((button) => {
        button
          .setButtonText("Generate fresh key")
          .setDisabled(this.submitting)
          .onClick(() => {
            this.vaultMasterKeyBase64Url = encodeVaultMasterKey(generateVaultMasterKey());
            this.generatedFreshKey = true;
            this.errorMessage = null;
            this.render();
          });
      });
  }

  private renderFeedbackBanners(): void {
    if (this.generatedFreshKey && this.vaultMasterKeyBase64Url.length > 0) {
      const keyRow = new Setting(this.contentEl)
        .setName("Save your generated Vault Master Key")
        .setDesc(
          `Store "${this.vaultMasterKeyBase64Url}" in your password manager. You will need it to pair additional devices; the server cannot recover it.`,
        );
      if (typeof keyRow.setClass === "function") {
        keyRow.setClass("ocs-vmk-callout");
      }
      keyRow.addButton((btn) => {
        btn.setButtonText("Copy key").onClick(async () => {
          const copied = await copyTextToClipboard(this.vaultMasterKeyBase64Url);
          new Notice(
            copied ? "Vault Master Key copied to clipboard." : this.vaultMasterKeyBase64Url,
          );
        });
      });
    }

    if (this.errorMessage !== null) {
      const errRow = new Setting(this.contentEl)
        .setName("Pairing error")
        .setDesc(this.errorMessage);
      if (typeof errRow.setClass === "function") {
        errRow.setClass("ocs-error-banner");
      }
    }
  }

  private renderSubmitControls(): void {
    const submitRow = new Setting(this.contentEl)
      .setName("Complete enrollment")
      .setDesc("Exchanges the one-time pairing code and saves E2EE credentials in OS Keychain.");
    submitRow.addButton((button) => {
      if (typeof button.setCta === "function") {
        button.setCta();
      }
      button
        .setButtonText(this.submitting ? "Pairing…" : "Pair device")
        .setDisabled(this.submitting)
        .onClick(async () => {
          await this.handlePairSubmit();
        });
    });
  }

  private renderGeneratedKeyCompletion(freshVmk: string): void {
    const doneBanner = new Setting(this.contentEl)
      .setName("Device paired — save your Vault Master Key")
      .setDesc(
        `Vault Master Key: ${freshVmk} — Save this 43-character key in your password manager before closing so you can pair mobile and secondary devices.`,
      );
    if (typeof doneBanner.setClass === "function") {
      doneBanner.setClass("ocs-vmk-callout");
    }
    doneBanner.addButton((btn) => {
      btn.setButtonText("Copy key").onClick(async () => {
        const copied = await copyTextToClipboard(freshVmk);
        new Notice(copied ? "Vault Master Key copied to clipboard." : freshVmk);
      });
    });
    doneBanner.addButton((btn) => {
      if (typeof btn.setCta === "function") {
        btn.setCta();
      }
      btn.setButtonText("Done").onClick(() => {
        this.close();
      });
    });
  }

  private async handlePairSubmit(): Promise<void> {
    if (this.submitting) return;
    const settings = this.host.getSettings();
    if (!settings.serverUrl.trim() || !settings.vaultId.trim()) {
      this.errorMessage =
        "Set your Cloudflare Worker URL and Vault ID in plugin settings before pairing.";
      this.render();
      return;
    }
    const cleanCode = this.pairingCode.trim();
    if (cleanCode.length === 0) {
      this.errorMessage = "Enter a one-time pairing code (ocs_pair_…) to pair this device.";
      this.render();
      return;
    }
    const cleanVmk = this.vaultMasterKeyBase64Url.trim();
    if (cleanVmk.length > 0) {
      try {
        decodeVaultMasterKey(cleanVmk);
      } catch (err) {
        this.errorMessage = sanitizeErrorGuidance(
          err instanceof Error ? err.message : "Invalid base64url Vault Master Key.",
        );
        this.render();
        return;
      }
    }

    await this.executePairRequest(cleanCode, cleanVmk);
  }

  private async executePairRequest(cleanCode: string, cleanVmk: string): Promise<void> {
    const autoGeneratedVmk =
      cleanVmk.length > 0 ? null : encodeVaultMasterKey(generateVaultMasterKey());
    const effectiveVmk = autoGeneratedVmk ?? cleanVmk;
    const needsKeyConfirmation = autoGeneratedVmk !== null || this.generatedFreshKey;

    this.submitting = true;
    this.errorMessage = null;
    this.render();
    try {
      await this.host.pairDevice({
        pairingCode: cleanCode,
        vaultMasterKeyBase64Url: effectiveVmk,
      });
      this.submitting = false;
      this.onPaired?.();
      if (needsKeyConfirmation) {
        this.vaultMasterKeyBase64Url = effectiveVmk;
        this.completedGeneratedVmk = effectiveVmk;
        new Notice("Device paired. Save your generated Vault Master Key before closing.");
        if (this.isOpenFlag) this.render();
        return;
      }
      new Notice("Device paired and E2EE sync enabled.");
      if (this.isOpenFlag) this.close();
    } catch (err) {
      this.submitting = false;
      this.errorMessage = sanitizeErrorGuidance(err instanceof Error ? err.message : String(err));
      if (this.isOpenFlag) this.render();
    }
  }
}
