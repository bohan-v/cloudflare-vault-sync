import path from "node:path";
import { fileURLToPath } from "node:url";
import { execCommand } from "./process-exec.js";
import { canonicalizeTargetPath } from "./safety-fence.js";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const MISSING_CONTAINER_RE = /no such (?:container|object)/i;
const SUPPORTED_DOCKER_ARCHS = new Set(["aarch64", "arm64"]);

export const DEFAULT_OBSIDIAN_LINUX_VERSION = "1.15.1";
export const LINUX_OBSIDIAN_IMAGE_REPO = "ocs-obsidian-qa-linux";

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
  if (res.exitCode === 0) {
    return true;
  }
  if (MISSING_CONTAINER_RE.test(res.stderr) || MISSING_CONTAINER_RE.test(res.stdout)) {
    return false;
  }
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
  if (res.exitCode === 0) {
    return res.stdout.trim() === "true";
  }
  if (MISSING_CONTAINER_RE.test(res.stderr) || MISSING_CONTAINER_RE.test(res.stdout)) {
    return false;
  }
  throw new Error(
    `docker inspect running check failed for "${containerName}": ${res.stderr || res.stdout}`,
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
    if (inspect.exitCode === 0) {
      return imageTag;
    }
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
