import type { App, Command } from "obsidian";
import type { PluginDiagnosticsSnapshot } from "./diagnostics.js";
import { DevicePairingModal, type DevicePairingHost } from "./ui/device-pairing-modal.js";
import { SyncInspectorModal, type SyncInspectorHost } from "./ui/sync-inspector-modal.js";

export interface PluginCommandRegistrar {
  addCommand?(command: Command): Command;
}

export interface PluginCommandsHost extends SyncInspectorHost, DevicePairingHost {
  probeConnection(): Promise<PluginDiagnosticsSnapshot>;
  openSyncInspector(): SyncInspectorModal;
  openDevicePairingModal(onPaired?: () => void): DevicePairingModal;
}

export function openPluginSyncInspector(app: App, host: SyncInspectorHost): SyncInspectorModal {
  const modal = new SyncInspectorModal(app, host);
  modal.open();
  return modal;
}

export function openPluginDevicePairingModal(
  app: App,
  host: DevicePairingHost,
  onPaired?: () => void,
): DevicePairingModal {
  const modal = new DevicePairingModal(app, host, onPaired);
  modal.open();
  return modal;
}

export function registerCloudSyncCommands(
  registrar: PluginCommandRegistrar,
  host: PluginCommandsHost,
): void {
  if (typeof registrar.addCommand !== "function") {
    return;
  }
  registrar.addCommand({
    id: "verify-connection",
    name: "Verify sync server connection",
    callback: () => void host.probeConnection(),
  });
  registrar.addCommand({
    id: "sync-now",
    name: "Sync vault now",
    callback: () => void host.syncNow(),
  });
  registrar.addCommand({
    id: "open-sync-inspector",
    name: "Open Cloud Sync status & recovery inspector",
    callback: () => {
      host.openSyncInspector();
    },
  });
  registrar.addCommand({
    id: "pair-device",
    name: "Pair device with sync server",
    callback: () => {
      host.openDevicePairingModal();
    },
  });
}
