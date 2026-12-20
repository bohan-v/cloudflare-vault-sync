import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, rm } from "node:fs/promises";
import path from "node:path";
import { connectObsidianCdpBridge, type ObsidianCdpBridge } from "./cdp-bridge.js";
import type { DualObsidianQaCluster } from "./cluster.js";
import {
  doesDockerContainerExist,
  isDockerContainerRunning,
  readDockerContainerLogs,
  removeDockerContainer,
  runLinuxObsidianContainer,
} from "./linux-docker-image.js";
import { createLinuxPeerHandle, type LinuxDockerObsidianPeer } from "./linux-docker-peer.js";
import {
  buildMacosObsidianArgs,
  createMacosPeerHandle,
  DEFAULT_MACOS_OBSIDIAN_BINARY,
  type MacosObsidianPeer,
  spawnMacosObsidianProcess,
  terminateProcessTree,
} from "./macos-peer.js";
import {
  allocateLoopbackPort,
  collectDescendantPids,
  execCommand,
  forceKillPids,
  isProcessAlive,
  sleepMs,
} from "./process-exec.js";
import {
  assertSafeQaPath,
  auditMacosProcessOpenFiles,
  type SafetyFenceContext,
} from "./safety-fence.js";

const CHROMIUM_SINGLETON_FILES = ["SingletonLock", "SingletonCookie", "SingletonSocket"] as const;

export interface RestartLinuxPeerOptions extends SafetyFenceContext {
  readonly previousPeer: LinuxDockerObsidianPeer;
  readonly runDir: string;
  readonly cluster?: DualObsidianQaCluster;
  readonly startupTimeoutMs?: number;
}

export interface RestartMacosPeerOptions extends SafetyFenceContext {
  readonly previousPeer: MacosObsidianPeer;
  readonly runDir: string;
  readonly cluster?: DualObsidianQaCluster;
  readonly obsidianBinaryPath?: string;
  readonly startupTimeoutMs?: number;
}

async function prepareExistingProfileDirs(
  previousPeer: {
    readonly userDataDir: string;
    readonly vaultDir: string;
    readonly close?: () => Promise<void>;
  },
  options: { readonly runDir: string } & SafetyFenceContext,
): Promise<{ readonly userDataDir: string; readonly vaultDir: string }> {
  const userDataDir = await assertSafeQaPath(previousPeer.userDataDir, options);
  const vaultDir = await assertSafeQaPath(previousPeer.vaultDir, options);
  if (typeof previousPeer.close === "function") {
    await previousPeer.close().catch(() => undefined);
  }
  for (const name of CHROMIUM_SINGLETON_FILES) {
    await rm(path.join(userDataDir, name), { force: true });
  }
  return { userDataDir, vaultDir };
}

export async function sigkillLinuxDockerPeer(peer: LinuxDockerObsidianPeer): Promise<void> {
  await execCommand("docker", ["kill", "--signal=KILL", peer.containerName], {
    timeoutMs: 15_000,
  }).catch(() => undefined);
  await removeDockerContainer(peer.containerName);
  await peer.close().catch(() => undefined);
}

async function connectRestartedLinuxBridge(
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

async function assertLinuxRestartPreconditions(previousPeer: LinuxDockerObsidianPeer) {
  if (previousPeer.linuxVaultMode !== "host-bind") {
    throw new Error(
      `Linux peer crash-restart requires linuxVaultMode="host-bind"; got "${previousPeer.linuxVaultMode}"`,
    );
  }
  if (await doesDockerContainerExist(previousPeer.containerName)) {
    throw new Error(
      `Previous container "${previousPeer.containerName}" still exists before restart`,
    );
  }
}

export async function restartLinuxDockerPeerOnExistingProfile(
  options: RestartLinuxPeerOptions,
): Promise<LinuxDockerObsidianPeer> {
  const { previousPeer } = options;
  await assertLinuxRestartPreconditions(previousPeer);
  const { userDataDir, vaultDir } = await prepareExistingProfileDirs(previousPeer, options);
  const cdpPort = await allocateLoopbackPort();
  const containerName = `ocs-qa-linux-restart-${randomUUID().slice(0, 12)}`;
  const unregisterCleanup = await runLinuxObsidianContainer({
    containerName,
    imageTag: previousPeer.imageTag,
    cdpPort,
    userDataDir,
    vaultDir,
    linuxVaultMode: "host-bind",
  });

  let bridge: ObsidianCdpBridge | null = null;
  try {
    bridge = await connectRestartedLinuxBridge(
      containerName,
      cdpPort,
      previousPeer.deviceLabel,
      options.startupTimeoutMs,
    );
    const restarted = createLinuxPeerHandle({
      containerName,
      imageTag: previousPeer.imageTag,
      linuxVaultMode: "host-bind",
      deviceLabel: previousPeer.deviceLabel,
      cdpPort,
      userDataDir,
      vaultDir,
      bridge,
      unregisterCleanup,
    });
    options.cluster?.replaceLinuxDockerPeer(restarted);
    return restarted;
  } catch (err) {
    if (bridge) await bridge.close();
    await removeDockerContainer(containerName);
    unregisterCleanup();
    throw err;
  }
}

export async function crashAndRestartLinuxDockerPeer(
  options: RestartLinuxPeerOptions,
): Promise<LinuxDockerObsidianPeer> {
  await sigkillLinuxDockerPeer(options.previousPeer);
  return restartLinuxDockerPeerOnExistingProfile(options);
}

export async function sigkillMacosPeer(peer: MacosObsidianPeer): Promise<void> {
  const descendants = await collectDescendantPids(peer.pid).catch(() => [] as number[]);
  forceKillPids([...descendants, peer.pid]);
  for (let i = 0; i < 40 && isProcessAlive(peer.pid); i += 1) {
    await sleepMs(50);
  }
  await peer.close().catch(() => undefined);
}

type SpawnedMacos = Awaited<ReturnType<typeof spawnMacosObsidianProcess>>;

async function auditAndConnectRestartedMacos(
  spawned: SpawnedMacos,
  cdpPort: number,
  options: RestartMacosPeerOptions,
): Promise<ObsidianCdpBridge> {
  const hostEnv = options.hostEnv ?? process.env;
  const auditOpts = {
    pid: spawned.pid,
    hostEnv,
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
  };
  await auditMacosProcessOpenFiles(auditOpts);
  const bridge = await connectObsidianCdpBridge({
    cdpPort,
    peerLabel: options.previousPeer.deviceLabel,
    ...(options.startupTimeoutMs !== undefined ? { timeoutMs: options.startupTimeoutMs } : {}),
    isPeerAlive: async () => spawned.child.exitCode === null && isProcessAlive(spawned.pid),
    getFailureContext: async () =>
      `stderr:\n${spawned.stderrLog.read()}\nstdout:\n${spawned.stdoutLog.read()}`,
  });
  await auditMacosProcessOpenFiles(auditOpts);
  return bridge;
}

export async function restartMacosPeerOnExistingProfile(
  options: RestartMacosPeerOptions,
): Promise<MacosObsidianPeer> {
  const { previousPeer } = options;
  if (isProcessAlive(previousPeer.pid)) {
    throw new Error(`Previous macOS Obsidian PID ${previousPeer.pid} is still alive`);
  }
  const binaryPath = options.obsidianBinaryPath ?? DEFAULT_MACOS_OBSIDIAN_BINARY;
  await access(binaryPath, constants.X_OK);
  const { userDataDir, vaultDir } = await prepareExistingProfileDirs(previousPeer, options);

  const cdpPort = await allocateLoopbackPort();
  const args = buildMacosObsidianArgs(userDataDir, cdpPort, `restart-${randomUUID().slice(0, 8)}`);
  const spawned = await spawnMacosObsidianProcess(binaryPath, args, options.hostEnv ?? process.env);

  let bridge: ObsidianCdpBridge | null = null;
  try {
    bridge = await auditAndConnectRestartedMacos(spawned, cdpPort, options);
    const restarted = createMacosPeerHandle({
      ...spawned,
      deviceLabel: previousPeer.deviceLabel,
      cdpPort,
      userDataDir,
      vaultDir,
      bridge,
    });
    options.cluster?.replaceMacosPeer(restarted);
    return restarted;
  } catch (err) {
    if (bridge) await bridge.close();
    await terminateProcessTree(spawned.child, spawned.pid, spawned.unregisterCleanup);
    throw err;
  }
}

export async function crashAndRestartMacosPeer(
  options: RestartMacosPeerOptions,
): Promise<MacosObsidianPeer> {
  await sigkillMacosPeer(options.previousPeer);
  return restartMacosPeerOnExistingProfile(options);
}
