import { mkdir } from "node:fs/promises";
import path from "node:path";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import {
  createLocalBackendInspector,
  DEFAULT_LOCAL_BOOTSTRAP_SECRET,
  type LocalBackendInspector,
} from "./backend-storage-inspector.js";
import { type QaBackendTarget, verifyWorkerHealthEndpoint } from "./backend-target.js";
import {
  type BuiltWorkerCompatBundle,
  buildCompatWorkerBundle,
  type CompatVersionTag,
} from "./compat-bundle-builder.js";
import { sleepMs } from "./process-exec.js";
import { assertSafeQaPath, type SafetyFenceContext } from "./safety-fence.js";

const WORKER_NAME = "obsidian-sync-worker";

export interface VaultSqlSchemaInspection {
  readonly schemaVersion: number;
  readonly minClientFormatVersion: number;
  readonly lastVaultSeq: number;
  readonly hasCompactedThroughSeqColumn: boolean;
  readonly compactedThroughSeq: number | null;
  readonly appliedMigrationVersions: readonly number[];
}

export interface PersistentLocalBackend extends QaBackendTarget {
  readonly target: "local";
  readonly port: number;
  readonly storageDir: string;
  getActiveWorkerVersion(): CompatVersionTag;
  restartWithWorkerBundle(versionTag: CompatVersionTag): Promise<void>;
  inspectVaultSqlSchema(vaultId: string): Promise<VaultSqlSchemaInspection>;
  backdateVaultRevisions(
    vaultId: string,
    options: { readonly maxVaultSeq: number; readonly daysAgo: number },
  ): Promise<void>;
}

export interface StartPersistentBackendOptions extends SafetyFenceContext {
  readonly workDir: string;
  readonly runDir?: string;
  readonly initialVersion?: CompatVersionTag;
  readonly repoRoot?: string;
  readonly bootstrapEnrollmentSecret?: string;
  readonly localBindHost?: string;
  readonly port?: number;
  readonly workerBundles?: {
    readonly workerVnMinus1: BuiltWorkerCompatBundle;
    readonly workerVn: BuiltWorkerCompatBundle;
  };
}

interface PersistedMiniflareParams {
  readonly bundle: BuiltWorkerCompatBundle;
  readonly storageDir: string;
  readonly host: string;
  readonly port: number;
  readonly bootstrapSecret: string;
}

function createPersistedMiniflare(params: PersistedMiniflareParams): Miniflare {
  return new Miniflare({
    ...convertV4MiniflareOptions({
      name: WORKER_NAME,
      modules: true,
      modulesRoot: params.bundle.distDir,
      scriptPath: params.bundle.outfile,
      compatibilityDate: "2025-04-01",
      host: params.host,
      port: params.port,
      resourcePersistencePath: params.storageDir,
      unsafeInspectDurableObjects: true,
      bindings: { BOOTSTRAP_ENROLLMENT_SECRET: params.bootstrapSecret },
      durableObjects: {
        VAULT_COORDINATOR: { className: "VaultCoordinator", useSQLite: true },
      },
      r2Buckets: ["BLOBS"],
    }),
  });
}

async function startMiniflareWithPortRetry(
  params: PersistedMiniflareParams,
): Promise<{ readonly mf: Miniflare; readonly port: number }> {
  let lastErr: unknown = null;
  const maxAttempts = params.port > 0 ? 15 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const mf = createPersistedMiniflare(params);
    try {
      const readyUrl = await mf.ready;
      const boundPort = Number(readyUrl.port);
      if (!Number.isInteger(boundPort) || boundPort <= 0) {
        throw new Error(`Miniflare resolved invalid port "${readyUrl.port}"`);
      }
      return { mf, port: boundPort };
    } catch (err) {
      lastErr = err;
      await mf.dispose().catch(() => undefined);
      if (attempt < maxAttempts) await sleepMs(100);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("Failed starting persisted Miniflare");
}

function createDynamicInspector(getActiveMf: () => Miniflare): LocalBackendInspector {
  const current = () => createLocalBackendInspector(getActiveMf());
  return {
    listVaultBlobs: (vaultId) => current().listVaultBlobs(vaultId),
    readVaultBlobBytes: (vaultId, blobId) => current().readVaultBlobBytes(vaultId, blobId),
    overwriteVaultBlobBytes: (vaultId, blobId, bytes) =>
      current().overwriteVaultBlobBytes(vaultId, blobId, bytes),
    corruptSingleByteInVaultBlob: (vaultId, blobId, byteOffset) =>
      current().corruptSingleByteInVaultBlob(vaultId, blobId, byteOffset),
  };
}

async function queryVaultSqlSchema(
  mf: Miniflare,
  vaultId: string,
): Promise<VaultSqlSchemaInspection> {
  const storage = await mf.unsafeGetDurableObjectStorage(WORKER_NAME, "VaultCoordinator", {
    name: vaultId,
  });
  const cols = await storage.exec<{ name: string }>("PRAGMA table_info(vault_meta)");
  const hasCompacted = cols.some((c) => c.name === "compacted_through_seq");
  const selectCols = hasCompacted
    ? "schema_version, min_client_format_version, last_vault_seq, compacted_through_seq"
    : "schema_version, min_client_format_version, last_vault_seq";
  const [meta] = await storage.exec<Record<string, number>>(
    `SELECT ${selectCols} FROM vault_meta WHERE id = 1`,
  );
  if (!meta) throw new Error(`Vault "${vaultId}" is missing vault_meta row`);
  const migTables = await storage.exec<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
  );
  const migRows =
    migTables.length > 0
      ? await storage.exec<{ version: number }>(
          "SELECT version FROM schema_migrations ORDER BY version ASC",
        )
      : [];
  return {
    schemaVersion: Number(meta.schema_version),
    minClientFormatVersion: Number(meta.min_client_format_version),
    lastVaultSeq: Number(meta.last_vault_seq),
    hasCompactedThroughSeqColumn: hasCompacted,
    compactedThroughSeq: hasCompacted ? Number(meta.compacted_through_seq ?? 0) : null,
    appliedMigrationVersions: migRows.map((r) => Number(r.version)),
  };
}

async function applyRevisionBackdating(
  mf: Miniflare,
  vaultId: string,
  options: { readonly maxVaultSeq: number; readonly daysAgo: number },
): Promise<void> {
  if (
    !Number.isSafeInteger(options.maxVaultSeq) ||
    options.maxVaultSeq < 0 ||
    !Number.isFinite(options.daysAgo) ||
    options.daysAgo < 0
  ) {
    throw new RangeError(`Invalid backdate options: ${JSON.stringify(options)}`);
  }
  const storage = await mf.unsafeGetDurableObjectStorage(WORKER_NAME, "VaultCoordinator", {
    name: vaultId,
  });
  const cutoffIso = new Date(Date.now() - options.daysAgo * 86_400_000).toISOString();
  await storage.exec(
    `UPDATE revisions SET committed_at = '${cutoffIso}' WHERE vault_seq <= ${options.maxVaultSeq}`,
  );
}

async function resolveWorkerBundles(options: StartPersistentBackendOptions) {
  if (options.workerBundles) return options.workerBundles;
  const rootOpt = options.repoRoot ? { repoRoot: options.repoRoot } : {};
  const workersRoot = path.join(options.workDir, "compat-workers");
  const [workerVnMinus1, workerVn] = await Promise.all([
    buildCompatWorkerBundle({ versionTag: "vN-1", outDir: `${workersRoot}/vn-1`, ...rootOpt }),
    buildCompatWorkerBundle({ versionTag: "vN", outDir: `${workersRoot}/vn`, ...rootOpt }),
  ]);
  return { workerVnMinus1, workerVn };
}

interface BackendHandleParams {
  readonly port: number;
  readonly storageDir: string;
  readonly host: string;
  readonly bootstrapSecret: string;
  readonly initialVersion: CompatVersionTag;
  readonly initialMf: Miniflare;
  readonly selectBundle: (tag: CompatVersionTag) => BuiltWorkerCompatBundle;
}

function buildPersistentBackendHandle(params: BackendHandleParams): PersistentLocalBackend {
  let activeMf: Miniflare | null = params.initialMf;
  let activeVersion = params.initialVersion;
  let closed = false;
  const macosServerUrl = `http://127.0.0.1:${params.port}`;
  const requireActiveMf = (): Miniflare => {
    if (!activeMf) throw new Error("PersistentLocalBackend has no active Miniflare instance");
    return activeMf;
  };
  const disposeCurrent = async () => {
    if (!activeMf) return;
    const prev = activeMf;
    activeMf = null;
    await prev.dispose();
  };

  return {
    target: "local",
    macosServerUrl,
    linuxDockerServerUrl: `http://host.docker.internal:${params.port}`,
    port: params.port,
    storageDir: params.storageDir,
    bootstrapEnrollmentSecret: params.bootstrapSecret,
    inspector: createDynamicInspector(requireActiveMf),
    getActiveWorkerVersion: () => activeVersion,
    checkHealth: () => verifyWorkerHealthEndpoint(macosServerUrl),
    async restartWithWorkerBundle(versionTag: CompatVersionTag): Promise<void> {
      if (closed) throw new Error("PersistentLocalBackend is already closed");
      await disposeCurrent();
      const restarted = await startMiniflareWithPortRetry({
        bundle: params.selectBundle(versionTag),
        storageDir: params.storageDir,
        host: params.host,
        port: params.port,
        bootstrapSecret: params.bootstrapSecret,
      });
      activeMf = restarted.mf;
      activeVersion = versionTag;
      await verifyWorkerHealthEndpoint(macosServerUrl);
    },
    inspectVaultSqlSchema: (vaultId) => queryVaultSqlSchema(requireActiveMf(), vaultId),
    backdateVaultRevisions: (vaultId, opts) =>
      applyRevisionBackdating(requireActiveMf(), vaultId, opts),
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await disposeCurrent();
    },
  };
}

export async function startPersistentLocalBackend(
  options: StartPersistentBackendOptions,
): Promise<PersistentLocalBackend> {
  const fenceOpts = { ...options, runDir: options.runDir ?? options.workDir };
  const storageCandidate = path.join(options.workDir, "miniflare-storage");
  await assertSafeQaPath(storageCandidate, fenceOpts);
  await mkdir(storageCandidate, { recursive: true });
  const storageDir = await assertSafeQaPath(storageCandidate, fenceOpts);

  const bundles = await resolveWorkerBundles(options);
  const bootstrapSecret =
    options.bootstrapEnrollmentSecret?.trim() || DEFAULT_LOCAL_BOOTSTRAP_SECRET;
  const host = options.localBindHost ?? "127.0.0.1";
  const initialVersion: CompatVersionTag = options.initialVersion ?? "vN-1";
  const selectBundle = (tag: CompatVersionTag) =>
    tag === "vN-1" ? bundles.workerVnMinus1 : bundles.workerVn;

  const initial = await startMiniflareWithPortRetry({
    bundle: selectBundle(initialVersion),
    storageDir,
    host,
    port: options.port ?? 0,
    bootstrapSecret,
  });
  try {
    await verifyWorkerHealthEndpoint(`http://127.0.0.1:${initial.port}`);
  } catch (err) {
    await initial.mf.dispose().catch(() => undefined);
    throw err;
  }
  return buildPersistentBackendHandle({
    port: initial.port,
    storageDir,
    host,
    bootstrapSecret,
    initialVersion,
    initialMf: initial.mf,
    selectBundle,
  });
}
