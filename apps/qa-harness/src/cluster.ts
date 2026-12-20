import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { collectFailureArtifacts, type FailureArtifactBundle } from "./artifacts.js";
import {
  normalizeStagingServerUrl,
  type QaBackendTarget,
  type QaTarget,
  resolveQaTarget,
  startQaBackendTarget,
} from "./backend-target.js";
import { type QaFaultProxy, startFaultProxy } from "./fault-proxy.js";
import {
  ensureLinuxObsidianImage,
  type LinuxDockerObsidianPeer,
  type LinuxVaultStorageMode,
  startLinuxDockerObsidianPeer,
} from "./linux-docker-peer.js";
import { type MacosObsidianPeer, startMacosObsidianPeer } from "./macos-peer.js";
import { createQaRunRoot, type QaRunRoot } from "./safety-fence.js";
import { registerStagingVault, trackActivePeerVaults } from "./staging-cleanup.js";

export interface StartDualObsidianClusterOptions {
  readonly target?: QaTarget | string;
  readonly runRoot?: QaRunRoot;
  readonly backend?: QaBackendTarget;
  readonly pluginDistDir?: string;
  readonly vaultId?: string;
  readonly qaSecrets?: Record<string, string>;
  readonly linuxVaultMode?: LinuxVaultStorageMode;
  readonly enableFaultProxy?: boolean;
  readonly bootstrapEnrollmentSecret?: string;
  readonly allowInsecureLocalHttp?: boolean;
  readonly repoRoot?: string;
  readonly stagingUrl?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly startupTimeoutMs?: number;
}

interface ClusterParts {
  readonly runRoot: QaRunRoot;
  readonly ownsRunRoot: boolean;
  readonly vaultId: string;
  readonly backend: QaBackendTarget;
  readonly ownsBackend: boolean;
  readonly faultProxy: QaFaultProxy | null;
  readonly macosPeer: MacosObsidianPeer;
  readonly linuxDockerPeer: LinuxDockerObsidianPeer;
}

function buildCommonPeerStartOptions(params: {
  readonly runRoot: QaRunRoot;
  readonly vaultId: string;
  readonly serverUrl: string;
  readonly options: StartDualObsidianClusterOptions;
}) {
  const { runRoot, vaultId, serverUrl, options } = params;
  return {
    runId: runRoot.runId,
    runDir: runRoot.runDir,
    repoRoot: runRoot.repoRoot,
    vaultId,
    serverUrl,
    qaSecrets: options.qaSecrets ?? { "device-bootstrap-token": "qa-smoke-secret" },
    ...(options.pluginDistDir ? { pluginDistDir: options.pluginDistDir } : {}),
    ...(options.env ? { hostEnv: options.env } : {}),
    ...(options.startupTimeoutMs !== undefined
      ? { startupTimeoutMs: options.startupTimeoutMs }
      : {}),
  };
}

async function launchPeersWithRollback(params: {
  readonly runRoot: QaRunRoot;
  readonly vaultId: string;
  readonly backend: QaBackendTarget;
  readonly faultProxy: QaFaultProxy | null;
  readonly options: StartDualObsidianClusterOptions;
}): Promise<{
  readonly macosPeer: MacosObsidianPeer;
  readonly linuxDockerPeer: LinuxDockerObsidianPeer;
}> {
  const { runRoot, vaultId, backend, faultProxy, options } = params;
  const macosServerUrl = faultProxy ? faultProxy.macosServerUrl : backend.macosServerUrl;
  const linuxServerUrl = faultProxy
    ? faultProxy.linuxDockerServerUrl
    : backend.linuxDockerServerUrl;
  const [macosRes, linuxRes] = await Promise.allSettled([
    startMacosObsidianPeer(
      buildCommonPeerStartOptions({ runRoot, vaultId, serverUrl: macosServerUrl, options }),
    ),
    startLinuxDockerObsidianPeer({
      ...buildCommonPeerStartOptions({ runRoot, vaultId, serverUrl: linuxServerUrl, options }),
      ...(options.linuxVaultMode ? { linuxVaultMode: options.linuxVaultMode } : {}),
    }),
  ]);
  if (macosRes.status === "fulfilled" && linuxRes.status === "fulfilled") {
    return { macosPeer: macosRes.value, linuxDockerPeer: linuxRes.value };
  }
  if (macosRes.status === "fulfilled") await macosRes.value.close().catch(() => undefined);
  if (linuxRes.status === "fulfilled") await linuxRes.value.close().catch(() => undefined);
  throw macosRes.status === "rejected"
    ? macosRes.reason
    : (linuxRes as PromiseRejectedResult).reason;
}

async function startClusterBackendAndProxy(
  runRoot: QaRunRoot,
  resolvedTarget: QaTarget,
  vaultId: string,
  options: StartDualObsidianClusterOptions,
): Promise<{ readonly backend: QaBackendTarget; readonly faultProxy: QaFaultProxy | null }> {
  const { stagingUrl, allowInsecureLocalHttp, bootstrapEnrollmentSecret, env } = options;
  const backend =
    options.backend ??
    (await startQaBackendTarget({
      workDir: runRoot.runDir,
      repoRoot: runRoot.repoRoot,
      target: resolvedTarget,
      initialVaultIds: [vaultId],
      ...(stagingUrl !== undefined ? { stagingUrl } : {}),
      ...(allowInsecureLocalHttp !== undefined ? { allowInsecureLocalHttp } : {}),
      ...(bootstrapEnrollmentSecret !== undefined ? { bootstrapEnrollmentSecret } : {}),
      ...(env ? { env } : {}),
    }));
  registerStagingVault(backend, vaultId);
  if (options.enableFaultProxy !== true) return { backend, faultProxy: null };
  try {
    return { backend, faultProxy: await startFaultProxy({ upstreamUrl: backend.macosServerUrl }) };
  } catch (err) {
    if (!options.backend) await backend.close().catch(() => undefined);
    throw err;
  }
}

async function prepareClusterTargetAndImage(
  options: StartDualObsidianClusterOptions,
): Promise<QaTarget> {
  const { stagingUrl, allowInsecureLocalHttp, repoRoot, env = process.env } = options;
  const resolvedTarget = resolveQaTarget(options.target ?? env.QA_TARGET);
  if (resolvedTarget === "staging") {
    normalizeStagingServerUrl(stagingUrl ?? env.QA_STAGING_URL, {
      ...(allowInsecureLocalHttp !== undefined ? { allowInsecureLocalHttp } : {}),
    });
  }
  await ensureLinuxObsidianImage({ ...(repoRoot ? { repoRoot } : {}), env });
  return resolvedTarget;
}

export class DualObsidianQaCluster {
  readonly runRoot: QaRunRoot;
  readonly vaultId: string;
  readonly backend: QaBackendTarget;
  readonly faultProxy: QaFaultProxy | null;
  private readonly ownsRunRoot: boolean;
  private readonly ownsBackend: boolean;
  private activeMacosPeer: MacosObsidianPeer;
  private activeLinuxDockerPeer: LinuxDockerObsidianPeer;
  private lastFailureArtifacts: FailureArtifactBundle | null = null;
  private closingPromise: Promise<void> | null = null;
  private closed = false;

  private constructor(parts: ClusterParts) {
    this.runRoot = parts.runRoot;
    this.ownsRunRoot = parts.ownsRunRoot;
    this.vaultId = parts.vaultId;
    this.backend = parts.backend;
    this.ownsBackend = parts.ownsBackend;
    this.faultProxy = parts.faultProxy;
    this.activeMacosPeer = parts.macosPeer;
    this.activeLinuxDockerPeer = parts.linuxDockerPeer;
  }

  get macosPeer(): MacosObsidianPeer {
    return this.activeMacosPeer;
  }

  get linuxDockerPeer(): LinuxDockerObsidianPeer {
    return this.activeLinuxDockerPeer;
  }

  replaceMacosPeer(nextPeer: MacosObsidianPeer): void {
    this.activeMacosPeer = nextPeer;
  }

  replaceLinuxDockerPeer(nextPeer: LinuxDockerObsidianPeer): void {
    this.activeLinuxDockerPeer = nextPeer;
  }

  static async start(
    options: StartDualObsidianClusterOptions = {},
  ): Promise<DualObsidianQaCluster> {
    const resolvedTarget = await prepareClusterTargetAndImage(options);
    const [ownsRunRoot, ownsBackend] = [
      options.runRoot === undefined,
      options.backend === undefined,
    ];
    const runRoot =
      options.runRoot ??
      (await createQaRunRoot({
        ...(options.repoRoot ? { repoRoot: options.repoRoot } : {}),
        ...(options.env ? { hostEnv: options.env } : {}),
      }));
    const vaultId = options.vaultId ?? `vault-qa-${randomUUID().slice(0, 12)}`;
    let started: { backend: QaBackendTarget; faultProxy: QaFaultProxy | null } | null = null;

    try {
      started = await startClusterBackendAndProxy(runRoot, resolvedTarget, vaultId, options);
      const peers = await launchPeersWithRollback({
        runRoot,
        vaultId,
        backend: started.backend,
        faultProxy: started.faultProxy,
        options,
      });
      return new DualObsidianQaCluster({
        runRoot,
        ownsRunRoot,
        vaultId,
        backend: started.backend,
        ownsBackend,
        faultProxy: started.faultProxy,
        ...peers,
      });
    } catch (err) {
      if (started?.faultProxy) await started.faultProxy.close().catch(() => undefined);
      if (ownsBackend && started?.backend) await started.backend.close().catch(() => undefined);
      if (ownsRunRoot)
        await rm(runRoot.runDir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
  }

  getLastFailureArtifacts(): FailureArtifactBundle | null {
    return this.lastFailureArtifacts;
  }

  async captureFailureArtifacts(suiteName: string, error: unknown): Promise<FailureArtifactBundle> {
    const bundle = await collectFailureArtifacts({
      suiteName,
      error,
      target: this.backend.target,
      vaultId: this.vaultId,
      peers: [this.macosPeer, this.linuxDockerPeer],
      repoRoot: this.runRoot.repoRoot,
    });
    this.lastFailureArtifacts = bundle;
    return bundle;
  }

  async runSuite<T>(
    suiteName: string,
    fn: (cluster: DualObsidianQaCluster) => Promise<T>,
  ): Promise<T> {
    try {
      return await fn(this);
    } catch (err) {
      await this.captureFailureArtifacts(suiteName, err).catch(() => undefined);
      throw err;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    if (this.closingPromise) return this.closingPromise;
    this.closingPromise = this.performClose().finally(() => {
      this.closingPromise = null;
    });
    return this.closingPromise;
  }

  private async performClose(): Promise<void> {
    await trackActivePeerVaults(this.backend, [this.macosPeer, this.linuxDockerPeer]);
    if (this.faultProxy) await this.faultProxy.close().catch(() => undefined);
    const [macosClose, linuxClose] = await Promise.allSettled([
      this.macosPeer.close(),
      this.linuxDockerPeer.close(),
    ]);
    const catchErr = (p: Promise<unknown>) =>
      p.then(
        () => null,
        (e: unknown) => e,
      );
    const backendClose = this.ownsBackend ? await catchErr(this.backend.close()) : null;
    const rmErr = this.ownsRunRoot
      ? await catchErr(rm(this.runRoot.runDir, { recursive: true, force: true }))
      : null;

    if (macosClose.status === "rejected") throw macosClose.reason;
    if (linuxClose.status === "rejected") throw linuxClose.reason;
    if (backendClose !== null) throw backendClose;
    if (rmErr !== null) throw rmErr;
    this.closed = true;
  }
}
