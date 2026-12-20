import { type ChildProcess, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import { connectObsidianCdpBridge, type ObsidianCdpBridge } from "./cdp-bridge.js";
import type { ObsidianPeerHandle } from "./peer-types.js";
import {
  allocateLoopbackPort,
  BoundedTextLog,
  collectDescendantPids,
  forceKillPids,
  isProcessAlive,
  registerEmergencyCleanup,
  sleepMs,
} from "./process-exec.js";
import {
  auditMacosProcessOpenFiles,
  createSanitizedQaEnv,
  type SafetyFenceContext,
  SafetyFenceViolationError,
} from "./safety-fence.js";
import { seedObsidianPeerEnvironment } from "./vault-seed.js";

export const DEFAULT_MACOS_OBSIDIAN_BINARY = "/Applications/Obsidian.app/Contents/MacOS/Obsidian";
const BANNED_LAUNCHERS = new Set(["open", "osascript"]);

export interface StartMacosObsidianPeerOptions extends SafetyFenceContext {
  readonly runId: string;
  readonly runDir: string;
  readonly vaultId: string;
  readonly serverUrl: string;
  readonly deviceLabel?: string;
  readonly qaSecrets?: Record<string, string>;
  readonly obsidianBinaryPath?: string;
  readonly repoRoot?: string;
  readonly pluginDistDir?: string;
  readonly startupTimeoutMs?: number;
}

export interface MacosObsidianPeer extends ObsidianPeerHandle {
  readonly kind: "macos";
  readonly pid: number;
}

export function assertDirectObsidianLaunch(binaryPath: string, args: readonly string[]): void {
  const base = path.basename(binaryPath).toLowerCase();
  if (BANNED_LAUNCHERS.has(base)) {
    throw new SafetyFenceViolationError(
      `Forbidden macOS launcher "${binaryPath}": QA must spawn Obsidian binary directly`,
      binaryPath,
    );
  }
  for (const arg of args) {
    if (arg.toLowerCase().includes("obsidian://")) {
      throw new SafetyFenceViolationError(`Forbidden obsidian:// URI argument "${arg}"`, arg);
    }
  }
}

function buildMacosObsidianArgs(userDataDir: string, cdpPort: number, runId: string): string[] {
  return [
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${cdpPort}`,
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    `--ocs-qa-run=${runId}`,
  ];
}

async function terminateProcessTree(
  child: ChildProcess,
  pid: number,
  unregisterCleanup: () => void,
): Promise<void> {
  try {
    const descendantsBefore = await collectDescendantPids(pid).catch(() => [] as number[]);
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
      });
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore ESRCH.
      }
      await Promise.race([exited, sleepMs(4_000)]);
    }
    const descendantsAfter = await collectDescendantPids(pid).catch(() => [] as number[]);
    forceKillPids([...descendantsAfter, ...descendantsBefore, pid]);
    for (let i = 0; i < 20 && isProcessAlive(pid); i += 1) {
      await sleepMs(50);
    }
  } finally {
    unregisterCleanup();
  }
}

export async function spawnMacosObsidianProcess(
  binaryPath: string,
  args: readonly string[],
  hostEnv: NodeJS.ProcessEnv,
): Promise<{
  readonly child: ChildProcess;
  readonly pid: number;
  readonly stdoutLog: BoundedTextLog;
  readonly stderrLog: BoundedTextLog;
  readonly unregisterCleanup: () => void;
}> {
  assertDirectObsidianLaunch(binaryPath, args);
  const sanitizedEnv = createSanitizedQaEnv(hostEnv);
  const stdoutLog = new BoundedTextLog();
  const stderrLog = new BoundedTextLog();
  const child = spawn(binaryPath, [...args], {
    env: sanitizedEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.on("error", (err) => {
    stderrLog.append(`[spawn-error] ${err.message}\n`);
  });
  child.stdout?.on("data", (chunk: Buffer) => stdoutLog.append(chunk));
  child.stderr?.on("data", (chunk: Buffer) => stderrLog.append(chunk));

  await new Promise<void>((resolve, reject) => {
    child.once("spawn", () => resolve());
    child.once("error", (err) =>
      reject(new Error(`Failed to spawn macOS Obsidian at "${binaryPath}": ${err.message}`)),
    );
  });

  if (child.pid === undefined) {
    throw new Error(`Failed to spawn macOS Obsidian binary at "${binaryPath}"`);
  }
  const pid = child.pid;
  const unregisterCleanup = registerEmergencyCleanup(`macos-peer:${pid}`, () => {
    forceKillPids([pid]);
  });
  return { child, pid, stdoutLog, stderrLog, unregisterCleanup };
}

function createMacosPeerHandle(params: {
  readonly pid: number;
  readonly deviceLabel: string;
  readonly cdpPort: number;
  readonly userDataDir: string;
  readonly vaultDir: string;
  readonly bridge: ObsidianCdpBridge;
  readonly child: ChildProcess;
  readonly stdoutLog: BoundedTextLog;
  readonly stderrLog: BoundedTextLog;
  readonly unregisterCleanup: () => void;
}): MacosObsidianPeer {
  let closed = false;
  return {
    kind: "macos",
    pid: params.pid,
    deviceLabel: params.deviceLabel,
    cdpPort: params.cdpPort,
    userDataDir: params.userDataDir,
    vaultDir: params.vaultDir,
    getDiagnostics: () => params.bridge.getDiagnostics(),
    probeConnection: () => params.bridge.probeConnection(),
    captureScreenshot: (filePath) => params.bridge.captureScreenshot(filePath),
    getStdout: async () => params.stdoutLog.read(),
    getStderr: async () => params.stderrLog.read(),
    getConsoleLogs: () => params.bridge.getConsoleLogs(),
    isRunning: async () =>
      params.child.exitCode === null &&
      params.child.signalCode === null &&
      isProcessAlive(params.pid),
    async close(): Promise<void> {
      if (closed) {
        return;
      }
      closed = true;
      try {
        await params.bridge.close();
      } finally {
        await terminateProcessTree(params.child, params.pid, params.unregisterCleanup);
      }
    },
  };
}

async function seedMacosPeerDirectories(
  options: StartMacosObsidianPeerOptions,
  deviceLabel: string,
  hostEnv: NodeJS.ProcessEnv,
) {
  return seedObsidianPeerEnvironment({
    runDir: options.runDir,
    userDataDir: path.join(options.runDir, "macos-user-data"),
    vaultDir: path.join(options.runDir, "macos-vault"),
    vaultId: options.vaultId,
    deviceLabel,
    serverUrl: options.serverUrl,
    hostEnv,
    ...(options.qaSecrets ? { qaSecrets: options.qaSecrets } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.repoRoot ? { repoRoot: options.repoRoot } : {}),
    ...(options.pluginDistDir ? { pluginDistDir: options.pluginDistDir } : {}),
  });
}

function buildAuditContext(
  pid: number,
  hostEnv: NodeJS.ProcessEnv,
  options: StartMacosObsidianPeerOptions,
) {
  return {
    pid,
    hostEnv,
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
  };
}

type SpawnedMacosProcess = Awaited<ReturnType<typeof spawnMacosObsidianProcess>>;

async function connectMacosPeerBridge(
  cdpPort: number,
  deviceLabel: string,
  spawned: SpawnedMacosProcess,
  startupTimeoutMs?: number,
): Promise<ObsidianCdpBridge> {
  return connectObsidianCdpBridge({
    cdpPort,
    peerLabel: deviceLabel,
    ...(startupTimeoutMs !== undefined ? { timeoutMs: startupTimeoutMs } : {}),
    isPeerAlive: async () => spawned.child.exitCode === null && isProcessAlive(spawned.pid),
    getFailureContext: async () =>
      `stderr:\n${spawned.stderrLog.read()}\nstdout:\n${spawned.stdoutLog.read()}`,
  });
}

export async function startMacosObsidianPeer(
  options: StartMacosObsidianPeerOptions,
): Promise<MacosObsidianPeer> {
  if (process.platform !== "darwin") {
    throw new Error(`macOS Obsidian peer requires darwin platform (current: ${process.platform})`);
  }
  const binaryPath = options.obsidianBinaryPath ?? DEFAULT_MACOS_OBSIDIAN_BINARY;
  await access(binaryPath, constants.X_OK);

  const deviceLabel = options.deviceLabel ?? "QA macOS Obsidian";
  const hostEnv = options.hostEnv ?? process.env;
  const seeded = await seedMacosPeerDirectories(options, deviceLabel, hostEnv);
  const cdpPort = await allocateLoopbackPort();
  const args = buildMacosObsidianArgs(seeded.userDataDir, cdpPort, options.runId);
  const spawned = await spawnMacosObsidianProcess(binaryPath, args, hostEnv);
  const auditOpts = buildAuditContext(spawned.pid, hostEnv, options);

  let bridge: ObsidianCdpBridge | null = null;
  try {
    await auditMacosProcessOpenFiles(auditOpts);
    bridge = await connectMacosPeerBridge(cdpPort, deviceLabel, spawned, options.startupTimeoutMs);
    await auditMacosProcessOpenFiles(auditOpts);
    return createMacosPeerHandle({
      ...spawned,
      deviceLabel,
      cdpPort,
      userDataDir: seeded.userDataDir,
      vaultDir: seeded.vaultDir,
      bridge,
    });
  } catch (err) {
    if (bridge) {
      await bridge.close();
    }
    await terminateProcessTree(spawned.child, spawned.pid, spawned.unregisterCleanup);
    throw err;
  }
}
