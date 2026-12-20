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
import {
  ensureLinuxObsidianImage,
  type LinuxDockerObsidianPeer,
  type LinuxVaultStorageMode,
  startLinuxDockerObsidianPeer,
} from "./linux-docker-peer.js";
import { type MacosObsidianPeer, startMacosObsidianPeer } from "./macos-peer.js";
import { createQaRunRoot, type QaRunRoot } from "./safety-fence.js";

export interface StartDualObsidianClusterOptions {
  readonly target?: QaTarget | string;
  readonly vaultId?: string;
  readonly qaSecrets?: Record<string, string>;
  readonly linuxVaultMode?: LinuxVaultStorageMode;
  readonly bootstrapEnrollmentSecret?: string;
  readonly repoRoot?: string;
  readonly stagingUrl?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly startupTimeoutMs?: number;
}

interface ClusterParts {
  readonly runRoot: QaRunRoot;
  readonly vaultId: string;
  readonly backend: QaBackendTarget;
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
  readonly options: StartDualObsidianClusterOptions;
}): Promise<{
  readonly macosPeer: MacosObsidianPeer;
  readonly linuxDockerPeer: LinuxDockerObsidianPeer;
}> {
  const { runRoot, vaultId, backend, options } = params;
  const [macosRes, linuxRes] = await Promise.allSettled([
    startMacosObsidianPeer(
      buildCommonPeerStartOptions({
        runRoot,
        vaultId,
        serverUrl: backend.macosServerUrl,
        options,
      }),
    ),
    startLinuxDockerObsidianPeer({
      ...buildCommonPeerStartOptions({
        runRoot,
        vaultId,
        serverUrl: backend.linuxDockerServerUrl,
        options,
      }),
      ...(options.linuxVaultMode ? { linuxVaultMode: options.linuxVaultMode } : {}),
    }),
  ]);

  if (macosRes.status === "fulfilled" && linuxRes.status === "fulfilled") {
    return { macosPeer: macosRes.value, linuxDockerPeer: linuxRes.value };
  }
  if (macosRes.status === "fulfilled") {
    await macosRes.value.close().catch(() => undefined);
  }
  if (linuxRes.status === "fulfilled") {
    await linuxRes.value.close().catch(() => undefined);
  }
  throw macosRes.status === "rejected"
    ? macosRes.reason
    : (linuxRes as PromiseRejectedResult).reason;
}

export class DualObsidianQaCluster {
  readonly runRoot: QaRunRoot;
  readonly vaultId: string;
  readonly backend: QaBackendTarget;
  readonly macosPeer: MacosObsidianPeer;
  readonly linuxDockerPeer: LinuxDockerObsidianPeer;
  private lastFailureArtifacts: FailureArtifactBundle | null = null;
  private closingPromise: Promise<void> | null = null;
  private closed = false;

  private constructor(parts: ClusterParts) {
    this.runRoot = parts.runRoot;
    this.vaultId = parts.vaultId;
    this.backend = parts.backend;
    this.macosPeer = parts.macosPeer;
    this.linuxDockerPeer = parts.linuxDockerPeer;
  }

  static async start(
    options: StartDualObsidianClusterOptions = {},
  ): Promise<DualObsidianQaCluster> {
    const env = options.env ?? process.env;
    const resolvedTarget = resolveQaTarget(options.target ?? env.QA_TARGET);
    if (resolvedTarget === "staging") {
      normalizeStagingServerUrl(options.stagingUrl ?? env.QA_STAGING_URL);
    }
    await ensureLinuxObsidianImage({
      ...(options.repoRoot ? { repoRoot: options.repoRoot } : {}),
      env,
    });

    const runRoot = await createQaRunRoot({
      ...(options.repoRoot ? { repoRoot: options.repoRoot } : {}),
      ...(options.env ? { hostEnv: options.env } : {}),
    });
    const vaultId = options.vaultId ?? `vault-qa-${randomUUID().slice(0, 12)}`;
    let backend: QaBackendTarget | null = null;

    try {
      backend = await startQaBackendTarget({
        workDir: runRoot.runDir,
        repoRoot: runRoot.repoRoot,
        target: resolvedTarget,
        ...(options.stagingUrl !== undefined ? { stagingUrl: options.stagingUrl } : {}),
        ...(options.bootstrapEnrollmentSecret !== undefined
          ? { bootstrapEnrollmentSecret: options.bootstrapEnrollmentSecret }
          : {}),
        ...(options.env ? { env: options.env } : {}),
      });
      const peers = await launchPeersWithRollback({ runRoot, vaultId, backend, options });
      return new DualObsidianQaCluster({
        runRoot,
        vaultId,
        backend,
        macosPeer: peers.macosPeer,
        linuxDockerPeer: peers.linuxDockerPeer,
      });
    } catch (err) {
      if (backend) {
        await backend.close().catch(() => undefined);
      }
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
    if (this.closed) {
      return;
    }
    if (this.closingPromise) {
      return this.closingPromise;
    }
    this.closingPromise = this.performClose().finally(() => {
      this.closingPromise = null;
    });
    return this.closingPromise;
  }

  private async performClose(): Promise<void> {
    const [macosClose, linuxClose] = await Promise.allSettled([
      this.macosPeer.close(),
      this.linuxDockerPeer.close(),
    ]);
    const backendClose = await this.backend.close().then(
      () => null,
      (err: unknown) => err,
    );
    const rmErr = await rm(this.runRoot.runDir, { recursive: true, force: true }).then(
      () => null,
      (err: unknown) => err,
    );

    if (macosClose.status === "rejected") throw macosClose.reason;
    if (linuxClose.status === "rejected") throw linuxClose.reason;
    if (backendClose !== null) throw backendClose;
    if (rmErr !== null) throw rmErr;
    this.closed = true;
  }
}
