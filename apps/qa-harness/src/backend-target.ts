import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION, type ProtocolVersion } from "@ocs/protocol";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import {
  createLocalBackendInspector,
  DEFAULT_LOCAL_BOOTSTRAP_SECRET,
  type LocalBackendInspector,
} from "./backend-storage-inspector.js";
import { createStagingBackendHandle } from "./staging-cleanup.js";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const WORKER_NAME = "obsidian-sync-worker";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export const QA_TARGETS = ["local", "staging"] as const;
export type QaTarget = (typeof QA_TARGETS)[number];

export interface QaHarnessConfig {
  readonly target: QaTarget;
  readonly protocolVersion: ProtocolVersion;
}

export class QaStagingConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QaStagingConfigError";
  }
}

export interface QaBackendTarget {
  readonly target: QaTarget;
  readonly macosServerUrl: string;
  readonly linuxDockerServerUrl: string;
  readonly port: number | null;
  readonly bootstrapEnrollmentSecret: string | null;
  readonly inspector: LocalBackendInspector | null;
  checkHealth(): Promise<void>;
  close(): Promise<void>;
}

export interface StartQaBackendOptions {
  readonly target?: QaTarget | string;
  readonly workDir: string;
  readonly repoRoot?: string;
  readonly stagingUrl?: string;
  readonly bootstrapEnrollmentSecret?: string;
  readonly allowInsecureLocalHttp?: boolean;
  readonly localAllowQaVaultReset?: boolean;
  readonly initialVaultIds?: readonly string[];
  readonly localBindHost?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly verifyHealthOnStart?: boolean;
  readonly cleanupHook?: () => Promise<void> | void;
}

export function resolveQaTarget(rawTarget?: string): QaTarget {
  const normalized = rawTarget?.trim();
  if (!normalized || normalized === "local") return "local";
  if (normalized === "staging") return "staging";
  throw new RangeError(
    `Unsupported QA_TARGET "${normalized}". Expected one of: ${QA_TARGETS.join(", ")}.`,
  );
}

export function createQaHarnessConfig(rawTarget?: string): QaHarnessConfig {
  return { target: resolveQaTarget(rawTarget), protocolVersion: PROTOCOL_VERSION };
}

export function normalizeStagingServerUrl(
  rawStagingUrl?: string,
  options: { readonly allowInsecureLocalHttp?: boolean } = {},
): string {
  const trimmed = rawStagingUrl?.trim() ?? "";
  if (trimmed.length === 0) {
    throw new QaStagingConfigError(
      "QA_STAGING_URL is required when QA_TARGET=staging (for example: QA_STAGING_URL=https://obsidian-sync-worker-staging.<subdomain>.workers.dev).",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new QaStagingConfigError(`Invalid QA_STAGING_URL "${trimmed}": must be a valid URL.`);
  }
  const isPermittedLocalHttp =
    options.allowInsecureLocalHttp === true &&
    parsed.protocol === "http:" &&
    LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (parsed.protocol !== "https:" && !isPermittedLocalHttp) {
    throw new QaStagingConfigError(
      `Invalid QA_STAGING_URL "${trimmed}": staging target requires https://.`,
    );
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new QaStagingConfigError("QA_STAGING_URL must not embed credentials.");
  }
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString().replace(/\/+$/, "");
}

export async function verifyWorkerHealthEndpoint(baseUrl: string): Promise<void> {
  const healthUrl = `${baseUrl.replace(/\/+$/, "")}/health`;
  const res = await fetch(healthUrl, {
    method: "GET",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Backend health check failed at ${healthUrl} (HTTP ${res.status})`);
  }
  const payload: unknown = await res.json();
  if (typeof payload !== "object" || payload === null) {
    throw new Error(`Backend health check returned non-object payload at ${healthUrl}`);
  }
  const rec = payload as { status?: unknown; protocolVersion?: unknown };
  if (rec.status !== "ok" || rec.protocolVersion !== PROTOCOL_VERSION) {
    throw new Error(`Backend health payload mismatch at ${healthUrl}: ${JSON.stringify(payload)}`);
  }
}

async function bundleWorkerForLocalQa(
  repoRoot: string,
  workDir: string,
): Promise<{ readonly distDir: string; readonly outfile: string }> {
  const distDir = path.join(workDir, "worker-dist");
  const outfile = path.join(distDir, "index.js");
  await mkdir(distDir, { recursive: true });
  await build({
    entryPoints: [path.join(repoRoot, "apps", "worker", "src", "index.ts")],
    outfile,
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    external: ["cloudflare:*"],
    conditions: ["source"],
    logLevel: "silent",
  });
  return { distDir, outfile };
}

function createLocalBackendHandle(params: {
  readonly mf: Miniflare;
  readonly port: number;
  readonly bootstrapEnrollmentSecret: string;
  readonly cleanupHook?: () => Promise<void> | void;
}): QaBackendTarget {
  const { mf, port, bootstrapEnrollmentSecret, cleanupHook } = params;
  const macosServerUrl = `http://127.0.0.1:${port}`;
  const linuxDockerServerUrl = `http://host.docker.internal:${port}`;
  const inspector = createLocalBackendInspector(mf);
  let closed = false;
  return {
    target: "local",
    macosServerUrl,
    linuxDockerServerUrl,
    port,
    bootstrapEnrollmentSecret,
    inspector,
    checkHealth: () => verifyWorkerHealthEndpoint(macosServerUrl),
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      try {
        if (cleanupHook) await cleanupHook();
      } finally {
        await mf.dispose();
      }
    },
  };
}

function createLocalMiniflareInstance(params: {
  readonly distDir: string;
  readonly outfile: string;
  readonly host: string;
  readonly bootstrapSecret: string;
  readonly allowQaVaultReset?: boolean;
}): Miniflare {
  return new Miniflare({
    ...convertV4MiniflareOptions({
      name: WORKER_NAME,
      modules: true,
      modulesRoot: params.distDir,
      scriptPath: params.outfile,
      compatibilityDate: "2025-04-01",
      host: params.host,
      port: 0,
      bindings: {
        BOOTSTRAP_ENROLLMENT_SECRET: params.bootstrapSecret,
        ...(params.allowQaVaultReset === true ? { ALLOW_QA_VAULT_RESET: "true" } : {}),
      },
      durableObjects: {
        VAULT_COORDINATOR: { className: "VaultCoordinator", useSQLite: true },
      },
      r2Buckets: ["BLOBS"],
    }),
  });
}

async function startLocalBackendTarget(options: StartQaBackendOptions): Promise<QaBackendTarget> {
  const env = options.env ?? process.env;
  const bootstrapSecret =
    options.bootstrapEnrollmentSecret?.trim() ||
    env.QA_BOOTSTRAP_ENROLLMENT_SECRET?.trim() ||
    DEFAULT_LOCAL_BOOTSTRAP_SECRET;
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const { distDir, outfile } = await bundleWorkerForLocalQa(repoRoot, options.workDir);
  const mf = createLocalMiniflareInstance({
    distDir,
    outfile,
    host: options.localBindHost ?? "127.0.0.1",
    bootstrapSecret,
    ...(options.localAllowQaVaultReset !== undefined
      ? { allowQaVaultReset: options.localAllowQaVaultReset }
      : {}),
  });

  try {
    const readyUrl = await mf.ready;
    const port = Number(readyUrl.port);
    if (!Number.isInteger(port) || port <= 0) {
      throw new Error(`Miniflare resolved invalid listening port "${readyUrl.port}"`);
    }
    const handle = createLocalBackendHandle({
      mf,
      port,
      bootstrapEnrollmentSecret: bootstrapSecret,
      ...(options.cleanupHook ? { cleanupHook: options.cleanupHook } : {}),
    });
    if (options.verifyHealthOnStart !== false) {
      await handle.checkHealth();
    }
    return handle;
  } catch (err) {
    await mf.dispose().catch(() => undefined);
    throw err;
  }
}

async function startStagingBackendTarget(options: StartQaBackendOptions): Promise<QaBackendTarget> {
  const env = options.env ?? process.env;
  const serverUrl = normalizeStagingServerUrl(options.stagingUrl ?? env.QA_STAGING_URL, {
    ...(options.allowInsecureLocalHttp !== undefined
      ? { allowInsecureLocalHttp: options.allowInsecureLocalHttp }
      : {}),
  });
  const bootstrapSecret =
    options.bootstrapEnrollmentSecret?.trim() || env.QA_BOOTSTRAP_ENROLLMENT_SECRET?.trim() || null;
  if (options.verifyHealthOnStart !== false) {
    await verifyWorkerHealthEndpoint(serverUrl);
  }
  return createStagingBackendHandle({
    serverUrl,
    bootstrapSecret,
    ...(options.initialVaultIds ? { initialVaultIds: options.initialVaultIds } : {}),
    ...(options.cleanupHook ? { cleanupHook: options.cleanupHook } : {}),
  });
}

export async function startQaBackendTarget(
  options: StartQaBackendOptions,
): Promise<QaBackendTarget> {
  const env = options.env ?? process.env;
  const target = resolveQaTarget(options.target ?? env.QA_TARGET);
  if (target === "staging") {
    return startStagingBackendTarget(options);
  }
  return startLocalBackendTarget(options);
}
