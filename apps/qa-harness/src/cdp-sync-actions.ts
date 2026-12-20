import { PROTOCOL_VERSION, safeParseHandshakeResponse } from "@ocs/protocol";
import type { SelectiveCheckoutPolicy, UpdateSelectiveCheckoutOptions } from "@ocs/sync-core";
import type { Page } from "playwright-core";
import type {
  PairPeerDeviceOptions,
  PeerConnectionState,
  PeerDiagnosticsSnapshot,
  PeerSecretBackendKind,
  PeerSyncState,
  UpdatePeerSettingsPatch,
  WaitForDiagnosticsOptions,
} from "./peer-types.js";
import { sleepMs } from "./process-exec.js";

export const SYNC_PLUGIN_ID = "obsidian-cloud-sync";

const VALID_CONNECTION_STATES = new Set<PeerConnectionState>([
  "unconfigured",
  "probing",
  "ready",
  "incompatible",
  "error",
]);
const VALID_SYNC_STATES = new Set<PeerSyncState>([
  "idle",
  "syncing",
  "offline",
  "revoked",
  "upgrade_required",
  "conflict",
  "bulk_delete_paused",
  "error",
]);
const VALID_SECRET_BACKENDS = new Set<PeerSecretBackendKind>(["obsidian-keychain", "qa-profile"]);

interface RendererSyncPluginInstance {
  getDiagnostics(): unknown;
  probeConnection(): Promise<unknown>;
  pairDevice(options: PairPeerDeviceOptions): Promise<unknown>;
  syncNow(): Promise<unknown>;
  updateSettings(patch: UpdatePeerSettingsPatch): Promise<void>;
  updateSelectiveCheckout(
    policy: SelectiveCheckoutPolicy,
    options?: UpdateSelectiveCheckoutOptions,
  ): Promise<unknown>;
}

interface RendererWindowWithPlugin {
  app?: {
    plugins?: {
      plugins: Record<string, RendererSyncPluginInstance | undefined>;
    };
  };
}

export interface ObsidianCdpSyncActions {
  getDiagnostics(): Promise<PeerDiagnosticsSnapshot>;
  probeConnection(): Promise<PeerDiagnosticsSnapshot>;
  pairDevice(options: PairPeerDeviceOptions): Promise<PeerDiagnosticsSnapshot>;
  syncNow(): Promise<PeerDiagnosticsSnapshot>;
  updateSettings(patch: UpdatePeerSettingsPatch): Promise<PeerDiagnosticsSnapshot>;
  updateSelectiveCheckout(
    policy: SelectiveCheckoutPolicy,
    options?: UpdateSelectiveCheckoutOptions,
  ): Promise<PeerDiagnosticsSnapshot>;
  waitForDiagnostics(
    predicate: (diag: PeerDiagnosticsSnapshot) => boolean,
    options?: WaitForDiagnosticsOptions,
  ): Promise<PeerDiagnosticsSnapshot>;
}

function hasValidCoreFields(rec: Record<string, unknown>): boolean {
  const conn = rec.connectionState;
  const backend = rec.secretBackend;
  return (
    typeof rec.pluginId === "string" &&
    typeof rec.pluginVersion === "string" &&
    rec.protocolVersion === PROTOCOL_VERSION &&
    typeof conn === "string" &&
    VALID_CONNECTION_STATES.has(conn as PeerConnectionState) &&
    typeof rec.serverUrl === "string" &&
    typeof rec.vaultId === "string" &&
    typeof backend === "string" &&
    VALID_SECRET_BACKENDS.has(backend as PeerSecretBackendKind) &&
    (rec.lastError === null || typeof rec.lastError === "string")
  );
}

function isNonNegativeSafeInt(val: unknown): val is number {
  return typeof val === "number" && Number.isSafeInteger(val) && val >= 0;
}

function isValidRequiredFormat(val: unknown): val is number | null | undefined {
  return (
    val === null ||
    val === undefined ||
    (typeof val === "number" && Number.isSafeInteger(val) && val >= 1)
  );
}

function hasValidSyncFields(rec: Record<string, unknown>): boolean {
  const syncState = rec.syncState;
  return (
    (rec.enrolledDeviceId === null || typeof rec.enrolledDeviceId === "string") &&
    typeof syncState === "string" &&
    VALID_SYNC_STATES.has(syncState as PeerSyncState) &&
    isValidRequiredFormat(rec.requiredClientFormatVersion) &&
    isNonNegativeSafeInt(rec.lastSyncedSeq) &&
    isNonNegativeSafeInt(rec.trackedFileCount) &&
    typeof rec.wsConnected === "boolean" &&
    isNonNegativeSafeInt(rec.journalDepth) &&
    isNonNegativeSafeInt(rec.preservedConflictCount) &&
    isNonNegativeSafeInt(rec.pendingBulkDeleteCount)
  );
}

export function parseDiagnosticsPayload(raw: unknown): PeerDiagnosticsSnapshot {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Plugin diagnostics payload is not an object");
  }
  const rec = raw as Record<string, unknown>;
  if (!hasValidCoreFields(rec) || !hasValidSyncFields(rec)) {
    throw new Error(`Malformed plugin diagnostics snapshot: ${JSON.stringify(raw)}`);
  }

  let parsedHandshake = null;
  if (rec.lastHandshake !== null && rec.lastHandshake !== undefined) {
    const hs = safeParseHandshakeResponse(rec.lastHandshake);
    if (!hs.success) {
      throw new Error(`Invalid handshake in plugin diagnostics: ${hs.message}`);
    }
    parsedHandshake = hs.value;
  }

  return {
    pluginId: rec.pluginId as string,
    pluginVersion: rec.pluginVersion as string,
    protocolVersion: PROTOCOL_VERSION,
    connectionState: rec.connectionState as PeerConnectionState,
    serverUrl: rec.serverUrl as string,
    vaultId: rec.vaultId as string,
    secretBackend: rec.secretBackend as PeerSecretBackendKind,
    lastHandshake: parsedHandshake,
    lastError: rec.lastError as string | null,
    enrolledDeviceId: rec.enrolledDeviceId as string | null,
    syncState: rec.syncState as PeerSyncState,
    requiredClientFormatVersion:
      (rec.requiredClientFormatVersion as number | null | undefined) ?? null,
    lastSyncedSeq: rec.lastSyncedSeq as number,
    trackedFileCount: rec.trackedFileCount as number,
    wsConnected: rec.wsConnected as boolean,
    journalDepth: rec.journalDepth as number,
    preservedConflictCount: rec.preservedConflictCount as number,
    pendingBulkDeleteCount: rec.pendingBulkDeleteCount as number,
  };
}

async function evalPluginCall(
  page: Page,
  action: "getDiagnostics" | "probeConnection" | "syncNow",
): Promise<PeerDiagnosticsSnapshot> {
  const raw = await page.evaluate(
    async ({ id, method }) => {
      const win = globalThis as unknown as RendererWindowWithPlugin;
      const plugin = win.app?.plugins?.plugins[id];
      if (!plugin) throw new Error(`Plugin "${id}" is not loaded`);
      return await plugin[method]();
    },
    { id: SYNC_PLUGIN_ID, method: action },
  );
  return parseDiagnosticsPayload(raw);
}

async function pairPluginDeviceOnPage(
  page: Page,
  options: PairPeerDeviceOptions,
): Promise<PeerDiagnosticsSnapshot> {
  const raw = await page.evaluate(
    async ({ id, opts }) => {
      const win = globalThis as unknown as RendererWindowWithPlugin;
      const plugin = win.app?.plugins?.plugins[id];
      if (!plugin) throw new Error(`Plugin "${id}" is not loaded`);
      return await plugin.pairDevice(opts);
    },
    { id: SYNC_PLUGIN_ID, opts: options },
  );
  return parseDiagnosticsPayload(raw);
}

async function updatePluginSettingsOnPage(
  page: Page,
  patch: UpdatePeerSettingsPatch,
): Promise<PeerDiagnosticsSnapshot> {
  const raw = await page.evaluate(
    async ({ id, nextPatch }) => {
      const win = globalThis as unknown as RendererWindowWithPlugin;
      const plugin = win.app?.plugins?.plugins[id];
      if (!plugin) throw new Error(`Plugin "${id}" is not loaded`);
      await plugin.updateSettings(nextPatch);
      return plugin.getDiagnostics();
    },
    { id: SYNC_PLUGIN_ID, nextPatch: patch },
  );
  return parseDiagnosticsPayload(raw);
}

async function updateSelectiveCheckoutOnPage(
  page: Page,
  policy: SelectiveCheckoutPolicy,
  options?: UpdateSelectiveCheckoutOptions,
): Promise<PeerDiagnosticsSnapshot> {
  const raw = await page.evaluate(
    async ({ id, nextPolicy, nextOptions }) => {
      const win = globalThis as unknown as RendererWindowWithPlugin;
      const plugin = win.app?.plugins?.plugins[id];
      if (!plugin) throw new Error(`Plugin "${id}" is not loaded`);
      return await plugin.updateSelectiveCheckout(nextPolicy, nextOptions);
    },
    { id: SYNC_PLUGIN_ID, nextPolicy: policy, nextOptions: options },
  );
  return parseDiagnosticsPayload(raw);
}

async function pollForDiagnosticsPredicate(params: {
  readonly getDiagnostics: () => Promise<PeerDiagnosticsSnapshot>;
  readonly getConsoleLogs: () => readonly string[];
  readonly peerLabel: string;
  readonly predicate: (diag: PeerDiagnosticsSnapshot) => boolean;
  readonly options: WaitForDiagnosticsOptions;
}): Promise<PeerDiagnosticsSnapshot> {
  const { getDiagnostics, getConsoleLogs, peerLabel, predicate, options } = params;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const pollIntervalMs = options.pollIntervalMs ?? 100;
  const deadline = Date.now() + timeoutMs;
  let lastSnapshot: PeerDiagnosticsSnapshot | null = null;

  while (Date.now() < deadline) {
    lastSnapshot = await getDiagnostics();
    if (predicate(lastSnapshot)) return lastSnapshot;
    await sleepMs(pollIntervalMs);
  }
  lastSnapshot = await getDiagnostics().catch(() => lastSnapshot);
  const label = options.label ?? "diagnostics predicate";
  const consoleTail = getConsoleLogs().slice(-10).join("\n");
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${label} on "${peerLabel}".\n` +
      `Last diagnostics: ${JSON.stringify(lastSnapshot)}\nRecent console:\n${consoleTail}`,
  );
}

export function createCdpSyncActions(params: {
  readonly page: Page;
  readonly peerLabel: string;
  readonly getConsoleLogs: () => readonly string[];
}): ObsidianCdpSyncActions {
  const { page, peerLabel, getConsoleLogs } = params;
  const getDiagnostics = () => evalPluginCall(page, "getDiagnostics");
  return {
    getDiagnostics,
    probeConnection: () => evalPluginCall(page, "probeConnection"),
    pairDevice: (opts) => pairPluginDeviceOnPage(page, opts),
    syncNow: () => evalPluginCall(page, "syncNow"),
    updateSettings: (patch) => updatePluginSettingsOnPage(page, patch),
    updateSelectiveCheckout: (policy, options) =>
      updateSelectiveCheckoutOnPage(page, policy, options),
    waitForDiagnostics: (predicate, options = {}) =>
      pollForDiagnosticsPredicate({
        getDiagnostics,
        getConsoleLogs,
        peerLabel,
        predicate,
        options,
      }),
  };
}
