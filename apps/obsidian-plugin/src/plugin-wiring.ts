import type {
  BulkDeleteThreshold,
  DecryptedRevisionEntry,
  SecretStore,
  SelectiveCheckoutPolicy,
  UpdateSelectiveCheckoutOptions,
} from "@ocs/sync-core";
import type { App, PluginManifest } from "obsidian";
import { ConnectionProbeCoordinator } from "./connection-probe.js";
import type {
  ConnectionState,
  PluginDiagnosticsSnapshot,
  SecretBackendKind,
  SyncState,
} from "./diagnostics.js";
import {
  type PluginBackupPassphraseOptions,
  PluginRecoveryService,
  type PluginRestoreRevisionOptions,
  type PluginRestoreRevisionOutcome,
} from "./recovery-service.js";
import type { ObsidianCloudSyncSettings, ObsidianCloudSyncSettingsPatch } from "./settings.js";
import {
  type PairDeviceOptions,
  PluginSyncController,
  type PluginSyncControllerOptions,
} from "./sync-controller.js";
import type { WebSocketFactory } from "./ws-live-client.js";

export * from "./idb-state-store.js";
export * from "./secret-keys.js";
export * from "./status-bar.js";
export * from "./ui/device-pairing-modal.js";
export * from "./ui/status-presenter.js";
export * from "./ui/sync-inspector-modal.js";
export type {
  BulkDeleteThreshold,
  ConnectionState,
  DecryptedRevisionEntry,
  ObsidianCloudSyncSettings,
  ObsidianCloudSyncSettingsPatch,
  PairDeviceOptions,
  PluginBackupPassphraseOptions,
  PluginDiagnosticsSnapshot,
  PluginRestoreRevisionOptions,
  PluginRestoreRevisionOutcome,
  SecretBackendKind,
  SelectiveCheckoutPolicy,
  SyncState,
  UpdateSelectiveCheckoutOptions,
  WebSocketFactory,
};

export type ObsidianCloudSyncPluginOptions = Partial<
  Omit<
    PluginSyncControllerOptions,
    | "app"
    | "getSettings"
    | "getSecretStore"
    | "onSyncError"
    | "onDiagnosticsChange"
    | "runHandshakeProbe"
  >
>;

export interface PluginCoordinatorHost {
  readonly app: App;
  readonly manifest: PluginManifest;
  readonly options: ObsidianCloudSyncPluginOptions;
  readonly getSettings: () => ObsidianCloudSyncSettings;
  readonly getSecretStore: () => SecretStore;
  readonly setSyncError: (message: string | null) => void;
  readonly notifyDiagnosticsChanged: () => void;
  readonly probeConnection: () => Promise<PluginDiagnosticsSnapshot>;
  readonly syncNow: () => Promise<PluginDiagnosticsSnapshot>;
  readonly getDiagnostics: () => PluginDiagnosticsSnapshot;
}

export interface PluginCoordinators {
  readonly probeCoordinator: ConnectionProbeCoordinator;
  readonly syncController: PluginSyncController;
  readonly recoveryService: PluginRecoveryService;
}

function buildProbeCoordinator(
  host: PluginCoordinatorHost,
  getSyncController: () => PluginSyncController | null,
): ConnectionProbeCoordinator {
  return new ConnectionProbeCoordinator({
    clientPluginVersion: host.manifest.version,
    getClientFormatVersion: () => {
      const settings = host.getSettings();
      return (
        host.options.clientFormatVersion ??
        (settings.qaMode === true ? settings.qaClientFormatVersion : undefined)
      );
    },
    ...host.options,
    onStateUpdated: (state, probeErr, handshake) => {
      if (state === "ready" || state === "incompatible") {
        getSyncController()?.handleHandshakeEvaluated(handshake, probeErr);
      }
      host.notifyDiagnosticsChanged();
    },
  });
}

export function createPluginCoordinators(host: PluginCoordinatorHost): PluginCoordinators {
  let syncControllerRef: PluginSyncController | null = null;
  const probeCoordinator = buildProbeCoordinator(host, () => syncControllerRef);
  const syncController = new PluginSyncController({
    app: host.app,
    getSettings: host.getSettings,
    getSecretStore: host.getSecretStore,
    onSyncError: (msg) => {
      host.setSyncError(msg);
      host.notifyDiagnosticsChanged();
    },
    onDiagnosticsChange: host.notifyDiagnosticsChanged,
    runHandshakeProbe: async () => {
      const cur = probeCoordinator.getState().connectionState;
      if (cur === "probing" || cur === "incompatible") return false;
      return (await host.probeConnection()).connectionState !== "probing";
    },
    ...host.options,
  });
  syncControllerRef = syncController;

  const recoveryService = new PluginRecoveryService({
    app: host.app,
    getSettings: host.getSettings,
    getSecretStore: host.getSecretStore,
    getStateStore: () => syncController.getStateStore(),
    syncNow: host.syncNow,
    getDiagnostics: host.getDiagnostics,
    onLocalFilesRestored: () => syncController.notifyLocalFilesRestored(),
    ...host.options,
  });
  return { probeCoordinator, syncController, recoveryService };
}
