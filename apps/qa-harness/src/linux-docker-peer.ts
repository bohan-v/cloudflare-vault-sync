import path from "node:path";
import { connectObsidianCdpBridge, type ObsidianCdpBridge } from "./cdp-bridge.js";
import {
  DEFAULT_OBSIDIAN_LINUX_VERSION,
  doesDockerContainerExist,
  type EnsureLinuxImageOptions,
  ensureLinuxObsidianImage,
  isDockerContainerRunning,
  LINUX_OBSIDIAN_IMAGE_REPO,
} from "./linux-docker-image.js";
import type { ObsidianPeerHandle } from "./peer-types.js";
import {
  allocateLoopbackPort,
  execCommand,
  registerEmergencyCleanup,
  removeDockerContainerSync,
} from "./process-exec.js";
import type { SafetyFenceContext } from "./safety-fence.js";
import { seedObsidianPeerEnvironment } from "./vault-seed.js";

export {
  DEFAULT_OBSIDIAN_LINUX_VERSION,
  doesDockerContainerExist,
  type EnsureLinuxImageOptions,
  ensureLinuxObsidianImage,
  isDockerContainerRunning,
  LINUX_OBSIDIAN_IMAGE_REPO,
};

export interface StartLinuxDockerPeerOptions extends SafetyFenceContext {
  readonly runId: string;
  readonly runDir: string;
  readonly vaultId: string;
  readonly serverUrl: string;
  readonly deviceLabel?: string;
  readonly qaSecrets?: Record<string, string>;
  readonly obsidianVersion?: string;
  readonly repoRoot?: string;
  readonly pluginDistDir?: string;
  readonly startupTimeoutMs?: number;
}

export interface LinuxDockerObsidianPeer extends ObsidianPeerHandle {
  readonly kind: "linux-docker";
  readonly containerName: string;
  readonly imageTag: string;
}

function sanitizeContainerSuffix(runId: string): string {
  const cleaned = runId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 32) || "peer";
}

async function readDockerContainerLogs(containerName: string): Promise<{
  readonly stdout: string;
  readonly stderr: string;
}> {
  const res = await execCommand("docker", ["logs", containerName], { timeoutMs: 10_000 });
  return { stdout: res.stdout, stderr: res.stderr };
}

async function removeDockerContainer(containerName: string): Promise<void> {
  await execCommand("docker", ["rm", "-f", containerName], { timeoutMs: 20_000 }).catch(
    () => undefined,
  );
}

async function runLinuxObsidianContainer(params: {
  readonly containerName: string;
  readonly imageTag: string;
  readonly cdpPort: number;
  readonly userDataDir: string;
  readonly vaultDir: string;
}): Promise<() => void> {
  await removeDockerContainer(params.containerName);
  const unregisterCleanup = registerEmergencyCleanup(`linux-peer:${params.containerName}`, () => {
    removeDockerContainerSync(params.containerName);
  });
  const runRes = await execCommand(
    "docker",
    [
      "run",
      "-d",
      "--name",
      params.containerName,
      "--shm-size=1g",
      "--add-host=host.docker.internal:host-gateway",
      "-p",
      `127.0.0.1:${params.cdpPort}:9222`,
      "-v",
      `${params.userDataDir}:/qa/user-data`,
      "-v",
      `${params.vaultDir}:/qa/vault`,
      params.imageTag,
    ],
    { timeoutMs: 30_000 },
  );
  if (runRes.exitCode !== 0) {
    await removeDockerContainer(params.containerName);
    unregisterCleanup();
    throw new Error(
      `Failed to start Docker container "${params.containerName}": ${runRes.stderr || runRes.stdout}`,
    );
  }
  return unregisterCleanup;
}

function createLinuxPeerHandle(params: {
  readonly containerName: string;
  readonly imageTag: string;
  readonly deviceLabel: string;
  readonly cdpPort: number;
  readonly userDataDir: string;
  readonly vaultDir: string;
  readonly bridge: ObsidianCdpBridge;
  readonly unregisterCleanup: () => void;
}): LinuxDockerObsidianPeer {
  let closed = false;
  let cachedLogs: { readonly stdout: string; readonly stderr: string } | null = null;
  const fetchLogs = async () => cachedLogs ?? readDockerContainerLogs(params.containerName);

  return {
    kind: "linux-docker",
    containerName: params.containerName,
    imageTag: params.imageTag,
    deviceLabel: params.deviceLabel,
    cdpPort: params.cdpPort,
    userDataDir: params.userDataDir,
    vaultDir: params.vaultDir,
    getDiagnostics: () => params.bridge.getDiagnostics(),
    probeConnection: () => params.bridge.probeConnection(),
    captureScreenshot: (filePath) => params.bridge.captureScreenshot(filePath),
    getStdout: async () => (await fetchLogs()).stdout,
    getStderr: async () => (await fetchLogs()).stderr,
    getConsoleLogs: () => params.bridge.getConsoleLogs(),
    isRunning: () => isDockerContainerRunning(params.containerName),
    async close(): Promise<void> {
      if (closed) {
        return;
      }
      closed = true;
      try {
        await params.bridge.close();
        cachedLogs = await readDockerContainerLogs(params.containerName).catch(() => ({
          stdout: "",
          stderr: "",
        }));
      } finally {
        await removeDockerContainer(params.containerName);
        params.unregisterCleanup();
      }
    },
  };
}

async function seedLinuxPeerDirectories(options: StartLinuxDockerPeerOptions, deviceLabel: string) {
  return seedObsidianPeerEnvironment({
    runDir: options.runDir,
    userDataDir: path.join(options.runDir, "linux-user-data"),
    vaultDir: path.join(options.runDir, "linux-vault"),
    obsidianVaultPath: "/qa/vault",
    vaultId: options.vaultId,
    deviceLabel,
    serverUrl: options.serverUrl,
    containerWritable: true,
    ...(options.qaSecrets ? { qaSecrets: options.qaSecrets } : {}),
    ...(options.hostEnv ? { hostEnv: options.hostEnv } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.repoRoot ? { repoRoot: options.repoRoot } : {}),
    ...(options.pluginDistDir ? { pluginDistDir: options.pluginDistDir } : {}),
  });
}

async function connectLinuxPeerBridge(
  containerName: string,
  cdpPort: number,
  deviceLabel: string,
  startupTimeoutMs?: number,
): Promise<ObsidianCdpBridge> {
  return connectObsidianCdpBridge({
    cdpPort,
    peerLabel: deviceLabel,
    ...(startupTimeoutMs !== undefined ? { timeoutMs: startupTimeoutMs } : {}),
    isPeerAlive: () => isDockerContainerRunning(containerName),
    getFailureContext: async () => {
      const logs = await readDockerContainerLogs(containerName);
      return `docker stderr:\n${logs.stderr}\ndocker stdout:\n${logs.stdout}`;
    },
  });
}

export async function startLinuxDockerObsidianPeer(
  options: StartLinuxDockerPeerOptions,
): Promise<LinuxDockerObsidianPeer> {
  const imageTag = await ensureLinuxObsidianImage({
    ...(options.obsidianVersion ? { obsidianVersion: options.obsidianVersion } : {}),
    ...(options.repoRoot ? { repoRoot: options.repoRoot } : {}),
    ...(options.hostEnv ? { env: options.hostEnv } : {}),
  });

  const deviceLabel = options.deviceLabel ?? "QA Linux Docker Obsidian";
  const seeded = await seedLinuxPeerDirectories(options, deviceLabel);
  const cdpPort = await allocateLoopbackPort();
  const containerName = `ocs-qa-linux-${sanitizeContainerSuffix(options.runId)}`;
  const unregisterCleanup = await runLinuxObsidianContainer({
    containerName,
    imageTag,
    cdpPort,
    userDataDir: seeded.userDataDir,
    vaultDir: seeded.vaultDir,
  });

  let bridge: ObsidianCdpBridge | null = null;
  try {
    bridge = await connectLinuxPeerBridge(
      containerName,
      cdpPort,
      deviceLabel,
      options.startupTimeoutMs,
    );
    return createLinuxPeerHandle({
      containerName,
      imageTag,
      deviceLabel,
      cdpPort,
      userDataDir: seeded.userDataDir,
      vaultDir: seeded.vaultDir,
      bridge,
      unregisterCleanup,
    });
  } catch (err) {
    if (bridge) {
      await bridge.close();
    }
    await removeDockerContainer(containerName);
    unregisterCleanup();
    throw err;
  }
}
