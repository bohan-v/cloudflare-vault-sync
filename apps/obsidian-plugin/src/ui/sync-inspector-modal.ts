import { type App, Modal, Notice, Setting } from "obsidian";
import type { PluginDiagnosticsSnapshot } from "../diagnostics.js";
import { presentSyncStatus, sanitizeErrorGuidance } from "./status-presenter.js";

export interface SyncInspectorHost {
  getDiagnostics(): PluginDiagnosticsSnapshot;
  syncNow(): Promise<PluginDiagnosticsSnapshot>;
  approvePendingBulkDelete(): Promise<PluginDiagnosticsSnapshot>;
  openDevicePairingModal(onPaired?: () => void): void;
  subscribeDiagnostics?(listener: () => void): () => void;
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

function addReadonlyMetricRow(containerEl: HTMLElement, name: string, desc: string): void {
  const row = new Setting(containerEl).setName(name).setDesc(desc);
  if (typeof row.setClass === "function") {
    row.setClass("ocs-inspector-metric");
  }
}

function renderDiagnosticsRows(containerEl: HTMLElement, snap: PluginDiagnosticsSnapshot): void {
  const presentation = presentSyncStatus(snap);
  const banner = new Setting(containerEl)
    .setName(presentation.label)
    .setDesc(presentation.guidance);
  if (typeof banner.setClass === "function") {
    banner.setClass(`ocs-status-banner ocs-tone-${presentation.tone}`);
  }

  addReadonlyMetricRow(
    containerEl,
    "Sync & connection state",
    `syncState: ${snap.syncState} · connectionState: ${snap.connectionState}`,
  );
  addReadonlyMetricRow(
    containerEl,
    "Vault & device",
    `Vault: ${snap.vaultId || "unconfigured"} · Device: ${snap.enrolledDeviceId ?? "unpaired"}`,
  );
  addReadonlyMetricRow(
    containerEl,
    "Live transport & sequence",
    `WebSocket: ${snap.wsConnected ? "connected" : "disconnected"} · Last synced seq: ${snap.lastSyncedSeq}`,
  );
  addReadonlyMetricRow(
    containerEl,
    "Tracked files & journal queue",
    `Tracked files: ${snap.trackedFileCount} · Queued ops: ${snap.journalDepth}`,
  );
  addReadonlyMetricRow(
    containerEl,
    "Conflicts & bulk-delete safety",
    `Preserved conflicts: ${snap.preservedConflictCount} · Pending bulk deletes: ${snap.pendingBulkDeleteCount}`,
  );

  if (snap.selectiveCheckout) {
    const inc = snap.selectiveCheckout.includedPrefixes?.join(", ") || "all";
    const exc = snap.selectiveCheckout.excludedPrefixes?.join(", ") || "none";
    addReadonlyMetricRow(containerEl, "Selective checkout", `Included: ${inc} · Excluded: ${exc}`);
  }
}

export class SyncInspectorModal extends Modal {
  private readonly host: SyncInspectorHost;
  private unsubscribe: (() => void) | null = null;
  private isOpenFlag = false;
  private actionInFlight = false;

  constructor(app: App, host: SyncInspectorHost) {
    super(app);
    this.host = host;
  }

  override onOpen(): void {
    this.isOpenFlag = true;
    if (typeof this.setTitle === "function") {
      this.setTitle("Cloud Sync Status & Recovery Inspector");
    } else if (this.titleEl) {
      this.titleEl.textContent = "Cloud Sync Status & Recovery Inspector";
    }
    addClassIfSupported(this.modalEl, "ocs-modal");
    addClassIfSupported(this.contentEl, "ocs-inspector-modal");

    this.unsubscribe?.();
    this.unsubscribe =
      this.host.subscribeDiagnostics?.(() => {
        if (this.isOpenFlag && !this.actionInFlight) {
          this.render();
        }
      }) ?? null;

    this.render();
  }

  override onClose(): void {
    this.isOpenFlag = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    clearElement(this.contentEl);
  }

  render(): void {
    clearElement(this.contentEl);
    const snap = this.host.getDiagnostics();
    renderDiagnosticsRows(this.contentEl, snap);
    this.renderBulkDeleteApprovalRow(snap);
    this.renderActionButtons(snap);
  }

  private renderBulkDeleteApprovalRow(snap: PluginDiagnosticsSnapshot): void {
    if (snap.pendingBulkDeleteCount <= 0) {
      return;
    }
    const gate = new Setting(this.contentEl)
      .setName(`Approve bulk delete (${snap.pendingBulkDeleteCount} files)`)
      .setDesc(
        "Destructive sync operations exceeded your safety threshold and were paused. Approve only if you intended this mass deletion.",
      );
    if (typeof gate.setClass === "function") {
      gate.setClass("ocs-bulk-delete-gate");
    }
    gate.addButton((button) => {
      if (typeof button.setWarning === "function") {
        button.setWarning();
      }
      button
        .setButtonText("Approve pending bulk delete")
        .setDisabled(this.actionInFlight)
        .onClick(async () => {
          await this.runInspectorAction(async () => {
            const next = await this.host.approvePendingBulkDelete();
            new Notice(`Bulk delete approved (${presentSyncStatus(next).badgeText}).`);
          });
        });
    });
  }

  private renderActionButtons(snap: PluginDiagnosticsSnapshot): void {
    const actions = new Setting(this.contentEl)
      .setName("Quick actions")
      .setDesc("Trigger an immediate sync cycle or enroll this device with a pairing code.");
    if (typeof actions.setClass === "function") {
      actions.setClass("ocs-inspector-actions");
    }

    const canSync =
      !this.actionInFlight &&
      snap.serverUrl.trim().length > 0 &&
      snap.vaultId.trim().length > 0 &&
      snap.enrolledDeviceId !== null;

    actions.addButton((button) => {
      if (typeof button.setCta === "function" && canSync) {
        button.setCta();
      }
      button
        .setButtonText("Sync now")
        .setDisabled(!canSync)
        .onClick(async () => {
          await this.runInspectorAction(async () => {
            const next = await this.host.syncNow();
            new Notice(presentSyncStatus(next).label);
          });
        });
    });

    actions.addButton((button) => {
      button
        .setButtonText("Pair device…")
        .setDisabled(this.actionInFlight)
        .onClick(() => {
          this.host.openDevicePairingModal(() => {
            if (this.isOpenFlag) {
              this.render();
            }
          });
        });
    });
  }

  private async runInspectorAction(fn: () => Promise<void>): Promise<void> {
    if (this.actionInFlight) {
      return;
    }
    this.actionInFlight = true;
    this.render();
    try {
      await fn();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      new Notice(`Cloud Sync action failed: ${sanitizeErrorGuidance(msg)}`);
    } finally {
      this.actionInFlight = false;
      if (this.isOpenFlag) {
        this.render();
      }
    }
  }
}
