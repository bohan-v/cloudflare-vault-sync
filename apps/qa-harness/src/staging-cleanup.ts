import {
  normalizeStagingServerUrl,
  type QaBackendTarget,
  QaStagingConfigError,
  type QaTarget,
  resolveQaTarget,
  verifyWorkerHealthEndpoint,
} from "./backend-target.js";
import type { ObsidianPeerHandle } from "./peer-types.js";
import type * as GateTypes from "./release-gate-types.js";

export type {
  CreateStagingCleanupTrackerOptions,
  QaVaultResetResult,
  ResetStagingQaVaultOptions,
  ResolveReleaseGateTargetOptions,
  StagingVaultCleanupTracker,
} from "./release-gate-types.js";

const trackersByBackend = new WeakMap<QaBackendTarget, GateTypes.StagingVaultCleanupTracker>();
const activeTrackersByServerUrl = new Map<string, Set<GateTypes.StagingVaultCleanupTracker>>();

function normalizeUrlKey(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, "");
}

export function isLocalBackendTarget(rawTarget?: string): boolean {
  return resolveQaTarget(rawTarget) === "local";
}

export function isStagingBackendTarget(rawTarget?: string): boolean {
  return resolveQaTarget(rawTarget) === "staging";
}

export function resolveReleaseGateTarget(
  options: GateTypes.ResolveReleaseGateTargetOptions = {},
): QaTarget {
  const trimmedTarget = options.rawTarget?.trim() ?? "";
  if (options.requireStaging === true) {
    if (trimmedTarget.length > 0 && resolveQaTarget(trimmedTarget) !== "staging") {
      throw new QaStagingConfigError(
        `qa-staging-gate requires QA_TARGET=staging (received "${trimmedTarget}").`,
      );
    }
    return "staging";
  }
  if (trimmedTarget.length > 0) return resolveQaTarget(trimmedTarget);
  return (options.stagingUrl?.trim() ?? "").length > 0 ? "staging" : "local";
}

export function validateStagingGateCredentials(
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly allowInsecureLocalHttp?: boolean } = {},
): { readonly stagingUrl: string; readonly bootstrapEnrollmentSecret: string } {
  const stagingUrl = normalizeStagingServerUrl(env.QA_STAGING_URL, options);
  const bootstrapEnrollmentSecret = env.QA_BOOTSTRAP_ENROLLMENT_SECRET?.trim() ?? "";
  if (bootstrapEnrollmentSecret.length === 0) {
    throw new QaStagingConfigError(
      "QA_BOOTSTRAP_ENROLLMENT_SECRET is required for staging release gates (pairs QA devices and authorizes post-run qa-reset cleanup).",
    );
  }
  return { stagingUrl, bootstrapEnrollmentSecret };
}

function parseVaultResetPayload(raw: unknown, resetUrl: string): GateTypes.QaVaultResetResult {
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`Staging vault reset returned non-object payload at ${resetUrl}`);
  }
  const rec = raw as { reset?: unknown; vaultId?: unknown; deletedBlobs?: unknown };
  if (
    rec.reset !== true ||
    typeof rec.vaultId !== "string" ||
    typeof rec.deletedBlobs !== "number" ||
    !Number.isSafeInteger(rec.deletedBlobs) ||
    rec.deletedBlobs < 0
  ) {
    throw new Error(
      `Staging vault reset returned unexpected payload at ${resetUrl}: ${JSON.stringify(raw)}`,
    );
  }
  return { reset: true, vaultId: rec.vaultId, deletedBlobs: rec.deletedBlobs };
}

export async function resetStagingQaVault(
  options: GateTypes.ResetStagingQaVaultOptions,
): Promise<GateTypes.QaVaultResetResult> {
  const [vaultId, secret] = [options.vaultId.trim(), options.bootstrapEnrollmentSecret.trim()];
  if (vaultId.length === 0) throw new Error("resetStagingQaVault requires a non-empty vaultId");
  if (secret.length === 0) {
    throw new QaStagingConfigError(
      "resetStagingQaVault requires a non-empty bootstrapEnrollmentSecret",
    );
  }
  const fetchFn = options.fetchImpl ?? fetch;
  const resetUrl = `${normalizeUrlKey(options.serverUrl)}/v1/vaults/${encodeURIComponent(vaultId)}/qa-reset`;
  const response = await fetchFn(resetUrl, {
    method: "DELETE",
    headers: { authorization: `Bearer ${secret}`, accept: "application/json" },
    signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
  });
  if (!response.ok) {
    const bodyText = await response.text().catch(() => "");
    throw new Error(
      `Staging vault reset failed at ${resetUrl} (HTTP ${response.status}): ${bodyText.slice(0, 300)}`,
    );
  }
  return parseVaultResetPayload(await response.json(), resetUrl);
}

function detachTrackerFromServerUrlIndex(
  urlKey: string,
  tracker: GateTypes.StagingVaultCleanupTracker,
): void {
  const bucket = activeTrackersByServerUrl.get(urlKey);
  if (!bucket) return;
  bucket.delete(tracker);
  if (bucket.size === 0) activeTrackersByServerUrl.delete(urlKey);
}

async function executeTrackedVaultResets(params: {
  readonly serverUrl: string;
  readonly secret: string;
  readonly trackedVaults: Set<string>;
  readonly fetchImpl?: typeof fetch;
}): Promise<readonly GateTypes.QaVaultResetResult[]> {
  const vaultIds = [...params.trackedVaults];
  const settled = await Promise.allSettled(
    vaultIds.map((vaultId) =>
      resetStagingQaVault({
        serverUrl: params.serverUrl,
        vaultId,
        bootstrapEnrollmentSecret: params.secret,
        ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
      }),
    ),
  );
  const results: GateTypes.QaVaultResetResult[] = [];
  let firstError: unknown = null;
  for (let i = 0; i < settled.length; i += 1) {
    const item = settled[i];
    const vaultId = vaultIds[i];
    if (item?.status === "fulfilled") {
      if (vaultId !== undefined) params.trackedVaults.delete(vaultId);
      results.push(item.value);
    } else if (item && firstError === null) {
      firstError = item.reason;
    }
  }
  if (firstError !== null) throw firstError;
  return results;
}

export function createStagingCleanupTracker(
  options: GateTypes.CreateStagingCleanupTrackerOptions,
): GateTypes.StagingVaultCleanupTracker {
  const urlKey = normalizeUrlKey(options.serverUrl);
  const secret = options.bootstrapEnrollmentSecret?.trim() || null;
  const trackedVaults = new Set<string>();
  for (const id of options.initialVaultIds ?? []) {
    if (id.trim().length > 0) trackedVaults.add(id.trim());
  }
  let detached = false;
  const detachOnce = () => {
    if (!detached) {
      detached = true;
      detachTrackerFromServerUrlIndex(urlKey, tracker);
    }
  };
  const tracker: GateTypes.StagingVaultCleanupTracker = {
    trackVaultId(vaultId: string): void {
      if (vaultId.trim().length > 0) trackedVaults.add(vaultId.trim());
    },
    getTrackedVaultIds: () => [...trackedVaults],
    async cleanupAll(): Promise<readonly GateTypes.QaVaultResetResult[]> {
      if (secret === null || trackedVaults.size === 0) {
        detachOnce();
        return [];
      }
      const results = await executeTrackedVaultResets({
        serverUrl: urlKey,
        secret,
        trackedVaults,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
      if (trackedVaults.size === 0) detachOnce();
      return results;
    },
  };
  return tracker;
}

export function attachStagingCleanupTracker(
  backend: QaBackendTarget,
  tracker: GateTypes.StagingVaultCleanupTracker,
): void {
  trackersByBackend.set(backend, tracker);
  const urlKey = normalizeUrlKey(backend.macosServerUrl);
  const existing = activeTrackersByServerUrl.get(urlKey);
  if (existing) {
    existing.add(tracker);
  } else {
    activeTrackersByServerUrl.set(urlKey, new Set([tracker]));
  }
}

export function getAttachedStagingCleanupTracker(
  backend: QaBackendTarget,
): GateTypes.StagingVaultCleanupTracker | null {
  return trackersByBackend.get(backend) ?? null;
}

export function registerStagingVault(target: QaBackendTarget | string, vaultId: string): void {
  const cleanVaultId = vaultId.trim();
  if (cleanVaultId.length === 0) return;
  if (typeof target !== "string") {
    trackersByBackend.get(target)?.trackVaultId(cleanVaultId);
    return;
  }
  const bucket = activeTrackersByServerUrl.get(normalizeUrlKey(target));
  if (!bucket) return;
  for (const tracker of bucket) {
    tracker.trackVaultId(cleanVaultId);
  }
}

export async function trackActivePeerVaults(
  backend: QaBackendTarget,
  peers: readonly ObsidianPeerHandle[],
): Promise<void> {
  const snapshots = await Promise.all(peers.map((peer) => peer.getDiagnostics().catch(() => null)));
  for (const snap of snapshots) {
    if (snap) registerStagingVault(backend, snap.vaultId);
  }
}

async function runStagingCloseSequence(
  tracker: GateTypes.StagingVaultCleanupTracker,
  runHookOnce: () => Promise<void>,
): Promise<void> {
  let resetErr: unknown = null;
  let hookErr: unknown = null;
  try {
    await tracker.cleanupAll();
  } catch (err) {
    resetErr = err;
  }
  try {
    await runHookOnce();
  } catch (err) {
    hookErr = err;
  }
  if (resetErr !== null && hookErr !== null) {
    throw new AggregateError(
      [resetErr, hookErr],
      "Staging vault reset and cleanupHook both failed",
    );
  }
  if (resetErr !== null) throw resetErr;
  if (hookErr !== null) throw hookErr;
}

export function createStagingBackendHandle(params: {
  readonly serverUrl: string;
  readonly bootstrapSecret: string | null;
  readonly initialVaultIds?: readonly string[];
  readonly cleanupHook?: () => Promise<void> | void;
}): QaBackendTarget {
  const tracker = createStagingCleanupTracker({
    serverUrl: params.serverUrl,
    bootstrapEnrollmentSecret: params.bootstrapSecret,
    ...(params.initialVaultIds ? { initialVaultIds: params.initialVaultIds } : {}),
  });
  let [closed, hookRan] = [false, false];
  const runHookOnce = async () => {
    if (!hookRan && params.cleanupHook) {
      hookRan = true;
      await params.cleanupHook();
    }
  };
  const handle: QaBackendTarget = {
    target: "staging",
    macosServerUrl: params.serverUrl,
    linuxDockerServerUrl: params.serverUrl,
    port: null,
    bootstrapEnrollmentSecret: params.bootstrapSecret,
    inspector: null,
    checkHealth: () => verifyWorkerHealthEndpoint(params.serverUrl),
    async close(): Promise<void> {
      if (closed) return;
      await runStagingCloseSequence(tracker, runHookOnce);
      closed = true;
    },
  };
  attachStagingCleanupTracker(handle, tracker);
  return handle;
}
