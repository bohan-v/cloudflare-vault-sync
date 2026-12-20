import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  execCommand,
  registerEmergencyCleanup,
  removeDockerContainerSync,
} from "./process-exec.js";
import { canonicalizeTargetPath } from "./safety-fence.js";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const MISSING_CONTAINER_RE = /no such (?:container|object)/i;
const SUPPORTED_DOCKER_ARCHS = new Set(["aarch64", "arm64"]);

export const DEFAULT_OBSIDIAN_LINUX_VERSION = "1.15.1";
export const LINUX_OBSIDIAN_IMAGE_REPO = "ocs-obsidian-qa-linux";

export type LinuxVaultStorageMode = "host-bind" | "container-ext4";

export interface EnsureLinuxImageOptions {
  readonly obsidianVersion?: string;
  readonly repoRoot?: string;
  readonly rebuild?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}

export async function doesDockerContainerExist(containerName: string): Promise<boolean> {
  const res = await execCommand("docker", ["inspect", "--type=container", containerName], {
    timeoutMs: 10_000,
  });
  if (res.exitCode === 0) return true;
  if (MISSING_CONTAINER_RE.test(res.stderr) || MISSING_CONTAINER_RE.test(res.stdout)) return false;
  throw new Error(
    `docker inspect failed for container "${containerName}": ${res.stderr || res.stdout}`,
  );
}

export async function isDockerContainerRunning(containerName: string): Promise<boolean> {
  const res = await execCommand(
    "docker",
    ["inspect", "--type=container", "-f", "{{.State.Running}}", containerName],
    { timeoutMs: 10_000 },
  );
  if (res.exitCode === 0) return res.stdout.trim() === "true";
  if (MISSING_CONTAINER_RE.test(res.stderr) || MISSING_CONTAINER_RE.test(res.stdout)) return false;
  throw new Error(
    `docker inspect running check failed for "${containerName}": ${res.stderr || res.stdout}`,
  );
}

export async function readDockerContainerLogs(containerName: string): Promise<{
  readonly stdout: string;
  readonly stderr: string;
}> {
  const res = await execCommand("docker", ["logs", containerName], { timeoutMs: 10_000 });
  return { stdout: res.stdout, stderr: res.stderr };
}

export async function removeDockerContainer(containerName: string): Promise<void> {
  await execCommand("docker", ["rm", "-f", containerName], { timeoutMs: 20_000 }).catch(
    () => undefined,
  );
}

async function assertSupportedDockerDaemonArch(): Promise<void> {
  const infoRes = await execCommand("docker", ["info", "--format", "{{.Architecture}}"], {
    timeoutMs: 15_000,
  });
  if (infoRes.exitCode !== 0) {
    throw new Error(`Docker daemon is unavailable: ${infoRes.stderr || infoRes.stdout}`);
  }
  const arch = infoRes.stdout.trim().toLowerCase();
  if (!SUPPORTED_DOCKER_ARCHS.has(arch)) {
    throw new Error(
      `Linux Docker Obsidian QA image requires an arm64/aarch64 Docker daemon; detected "${arch}".`,
    );
  }
}

export async function ensureLinuxObsidianImage(
  options: EnsureLinuxImageOptions = {},
): Promise<string> {
  await assertSupportedDockerDaemonArch();
  const version = options.obsidianVersion ?? DEFAULT_OBSIDIAN_LINUX_VERSION;
  const imageTag = `${LINUX_OBSIDIAN_IMAGE_REPO}:${version}`;
  const env = options.env ?? process.env;
  const forceRebuild = options.rebuild === true || env.QA_REBUILD_IMAGE === "1";

  if (!forceRebuild) {
    const inspect = await execCommand("docker", ["image", "inspect", imageTag], {
      timeoutMs: 15_000,
    });
    if (inspect.exitCode === 0) return imageTag;
  }

  const repoRoot = await canonicalizeTargetPath(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const dockerContextDir = path.join(repoRoot, "apps", "qa-harness", "docker");
  const buildRes = await execCommand(
    "docker",
    [
      "build",
      "--platform",
      "linux/arm64",
      "--build-arg",
      `OBSIDIAN_LINUX_VERSION=${version}`,
      "-t",
      imageTag,
      dockerContextDir,
    ],
    { timeoutMs: 600_000 },
  );
  if (buildRes.exitCode !== 0) {
    throw new Error(
      `Failed to build Linux QA Obsidian Docker image "${imageTag}":\n${buildRes.stderr}\n${buildRes.stdout}`,
    );
  }
  return imageTag;
}

async function createStoppedExt4Container(params: {
  readonly containerName: string;
  readonly imageTag: string;
  readonly cdpPort: number;
  readonly userDataDir: string;
}): Promise<void> {
  const createRes = await execCommand(
    "docker",
    [
      "create",
      "--name",
      params.containerName,
      "--shm-size=1g",
      "--add-host=host.docker.internal:host-gateway",
      "-p",
      `127.0.0.1:${params.cdpPort}:9222`,
      "-v",
      `${params.userDataDir}:/qa/user-data`,
      params.imageTag,
    ],
    { timeoutMs: 30_000 },
  );
  if (createRes.exitCode !== 0) {
    throw new Error(
      `Failed to create container "${params.containerName}": ${createRes.stderr || createRes.stdout}`,
    );
  }
}

async function startContainerExt4Vault(params: {
  readonly containerName: string;
  readonly imageTag: string;
  readonly cdpPort: number;
  readonly userDataDir: string;
  readonly vaultDir: string;
}): Promise<void> {
  await createStoppedExt4Container(params);
  const cpRes = await execCommand(
    "docker",
    ["cp", `${params.vaultDir}/.`, `${params.containerName}:/qa/vault`],
    { timeoutMs: 20_000 },
  );
  if (cpRes.exitCode !== 0) {
    throw new Error(
      `Failed to copy vault seed into "${params.containerName}": ${cpRes.stderr || cpRes.stdout}`,
    );
  }
  const startRes = await execCommand("docker", ["start", params.containerName], {
    timeoutMs: 20_000,
  });
  if (startRes.exitCode !== 0) {
    throw new Error(
      `Failed to start container "${params.containerName}": ${startRes.stderr || startRes.stdout}`,
    );
  }
  const chownRes = await execCommand(
    "docker",
    ["exec", "-u", "0", params.containerName, "chown", "-R", "qa:qa", "/qa/vault"],
    { timeoutMs: 10_000 },
  );
  if (chownRes.exitCode !== 0) {
    throw new Error(
      `Failed to chown /qa/vault in "${params.containerName}": ${chownRes.stderr || chownRes.stdout}`,
    );
  }
}

export async function runLinuxObsidianContainer(params: {
  readonly containerName: string;
  readonly imageTag: string;
  readonly cdpPort: number;
  readonly userDataDir: string;
  readonly vaultDir: string;
  readonly linuxVaultMode: LinuxVaultStorageMode;
}): Promise<() => void> {
  await removeDockerContainer(params.containerName);
  const unregisterCleanup = registerEmergencyCleanup(`linux-peer:${params.containerName}`, () => {
    removeDockerContainerSync(params.containerName);
  });

  try {
    if (params.linuxVaultMode === "container-ext4") {
      await startContainerExt4Vault(params);
      return unregisterCleanup;
    }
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
      throw new Error(
        `Failed to start Docker container "${params.containerName}": ${runRes.stderr || runRes.stdout}`,
      );
    }
    return unregisterCleanup;
  } catch (err) {
    await removeDockerContainer(params.containerName);
    unregisterCleanup();
    throw err;
  }
}
