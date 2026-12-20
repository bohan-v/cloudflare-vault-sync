import path from "node:path";
import { utf8Encode } from "@ocs/sync-core";
import {
  bindPeerBridgeMethods,
  connectObsidianCdpBridge,
  type ObsidianCdpBridge,
} from "./cdp-bridge.js";
import {
  DEFAULT_OBSIDIAN_LINUX_VERSION,
  doesDockerContainerExist,
  type EnsureLinuxImageOptions,
  ensureLinuxObsidianImage,
  isDockerContainerRunning,
  LINUX_OBSIDIAN_IMAGE_REPO,
  type LinuxVaultStorageMode,
  readDockerContainerLogs,
  removeDockerContainer,
  runLinuxObsidianContainer,
} from "./linux-docker-image.js";
import type { ObsidianPeerHandle } from "./peer-types.js";
import { allocateLoopbackPort, type ExecCommandResult, execCommand } from "./process-exec.js";
import type { SafetyFenceContext } from "./safety-fence.js";
import { isExcludedRelativePath, parseContainedRelativeSegments } from "./vault-fs-assertions.js";
import { seedObsidianPeerEnvironment } from "./vault-seed.js";

export {
  DEFAULT_OBSIDIAN_LINUX_VERSION,
  doesDockerContainerExist,
  type EnsureLinuxImageOptions,
  ensureLinuxObsidianImage,
  isDockerContainerRunning,
  LINUX_OBSIDIAN_IMAGE_REPO,
  type LinuxVaultStorageMode,
};

export interface StartLinuxDockerPeerOptions extends SafetyFenceContext {
  readonly runId: string;
  readonly runDir: string;
  readonly vaultId: string;
  readonly serverUrl: string;
  readonly deviceLabel?: string;
  readonly qaSecrets?: Record<string, string>;
  readonly linuxVaultMode?: LinuxVaultStorageMode;
  readonly obsidianVersion?: string;
  readonly repoRoot?: string;
  readonly pluginDistDir?: string;
  readonly startupTimeoutMs?: number;
}

export interface LinuxDockerObsidianPeer extends ObsidianPeerHandle {
  readonly kind: "linux-docker";
  readonly containerName: string;
  readonly imageTag: string;
  readonly linuxVaultMode: LinuxVaultStorageMode;
  execInContainer(args: readonly string[], timeoutMs?: number): Promise<ExecCommandResult>;
}

function sanitizeContainerSuffix(runId: string): string {
  const cleaned = runId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 32) || "peer";
}

export function createLinuxPeerHandle(params: {
  readonly containerName: string;
  readonly imageTag: string;
  readonly linuxVaultMode: LinuxVaultStorageMode;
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
    linuxVaultMode: params.linuxVaultMode,
    deviceLabel: params.deviceLabel,
    cdpPort: params.cdpPort,
    userDataDir: params.userDataDir,
    vaultDir: params.vaultDir,
    ...bindPeerBridgeMethods(params.bridge),
    execInContainer: (args, timeoutMs = 15_000) =>
      execCommand("docker", ["exec", params.containerName, ...args], { timeoutMs }),
    getStdout: async () => (await fetchLogs()).stdout,
    getStderr: async () => (await fetchLogs()).stderr,
    isRunning: () => isDockerContainerRunning(params.containerName),
    async close(): Promise<void> {
      if (closed) return;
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
  const linuxVaultMode = options.linuxVaultMode ?? "host-bind";
  const seeded = await seedLinuxPeerDirectories(options, deviceLabel);
  const cdpPort = await allocateLoopbackPort();
  const containerName = `ocs-qa-linux-${sanitizeContainerSuffix(options.runId)}`;
  const unregisterCleanup = await runLinuxObsidianContainer({
    containerName,
    imageTag,
    cdpPort,
    userDataDir: seeded.userDataDir,
    vaultDir: seeded.vaultDir,
    linuxVaultMode,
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
      linuxVaultMode,
      deviceLabel,
      cdpPort,
      userDataDir: seeded.userDataDir,
      vaultDir: seeded.vaultDir,
      bridge,
      unregisterCleanup,
    });
  } catch (err) {
    if (bridge) await bridge.close();
    await removeDockerContainer(containerName);
    unregisterCleanup();
    throw err;
  }
}

export async function writeLinuxContainerVaultFile(
  peer: LinuxDockerObsidianPeer,
  relativePath: string,
  content: string | Uint8Array,
): Promise<void> {
  parseContainedRelativeSegments(relativePath);
  const target = `/qa/vault/${relativePath}`;
  const raw = typeof content === "string" ? utf8Encode(content) : content;
  const res = await execCommand(
    "docker",
    [
      "exec",
      "-i",
      "-e",
      `OCS_TARGET=${target}`,
      peer.containerName,
      "sh",
      "-c",
      'mkdir -p "$(dirname "$OCS_TARGET")" && cat > "$OCS_TARGET"',
    ],
    { timeoutMs: 30_000, stdinBytes: raw },
  );
  if (res.exitCode !== 0) {
    throw new Error(`Failed writing container file "${target}": ${res.stderr || res.stdout}`);
  }
}

export async function readLinuxContainerVaultText(
  peer: LinuxDockerObsidianPeer,
  relativePath: string,
): Promise<string> {
  parseContainedRelativeSegments(relativePath);
  const target = `/qa/vault/${relativePath}`;
  const res = await peer.execInContainer(["cat", target]);
  if (res.exitCode !== 0) {
    throw new Error(`Failed reading container file "${target}": ${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

export async function removeLinuxContainerVaultFile(
  peer: LinuxDockerObsidianPeer,
  relativePath: string,
): Promise<void> {
  parseContainedRelativeSegments(relativePath);
  const target = `/qa/vault/${relativePath}`;
  const res = await peer.execInContainer(["rm", "-f", target]);
  if (res.exitCode !== 0) {
    throw new Error(`Failed removing container file "${target}": ${res.stderr || res.stdout}`);
  }
}

export async function listLinuxContainerVaultFiles(
  peer: LinuxDockerObsidianPeer,
): Promise<readonly string[]> {
  const res = await peer.execInContainer(["find", "/qa/vault", "-type", "f", "-print0"]);
  if (res.exitCode !== 0) {
    throw new Error(`Failed listing container /qa/vault files: ${res.stderr || res.stdout}`);
  }
  const prefix = "/qa/vault/";
  return res.stdout
    .split("\0")
    .filter((entry) => entry.startsWith(prefix))
    .map((entry) => entry.slice(prefix.length))
    .filter((rel) => !isExcludedRelativePath(rel, false))
    .sort();
}
