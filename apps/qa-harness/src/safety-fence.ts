import { randomUUID } from "node:crypto";
import { lstat, mkdir, readlink, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectDescendantPids,
  type ExecCommandResult,
  execCommand,
  forceKillPids,
  isProcessAlive,
} from "./process-exec.js";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const MAX_SYMLINK_DEPTH = 16;

export class SafetyFenceViolationError extends Error {
  readonly violatingPath: string;

  constructor(message: string, violatingPath: string) {
    super(message);
    this.name = "SafetyFenceViolationError";
    this.violatingPath = violatingPath;
  }
}

export interface SafetyFenceContext {
  readonly homeDir?: string;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}

export interface QaRunRoot {
  readonly repoRoot: string;
  readonly qaRunsDir: string;
  readonly runId: string;
  readonly runDir: string;
}

export interface CreateQaRunRootOptions extends SafetyFenceContext {
  readonly repoRoot?: string;
  readonly runId?: string;
}

export interface AssertSafeQaPathOptions extends SafetyFenceContext {
  readonly runDir: string;
  readonly allowRunRoot?: boolean;
}

export interface AuditMacosOpenFilesOptions extends SafetyFenceContext {
  readonly pid: number;
  readonly listChildPids?: (rootPid: number) => Promise<number[]>;
  readonly runLsof?: (pids: readonly number[]) => Promise<ExecCommandResult>;
  readonly killPids?: (pids: readonly number[]) => void;
  readonly checkAlive?: (pid: number) => boolean;
}

async function resolveExistingRealpathOrNull(targetPath: string): Promise<string | null> {
  try {
    return await realpath(targetPath);
  } catch {
    return null;
  }
}

export async function canonicalizeTargetPath(rawPath: string, depth = 0): Promise<string> {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new SafetyFenceViolationError("Symlink resolution depth exceeded", rawPath);
  }
  const resolved = path.resolve(rawPath);
  const directReal = await resolveExistingRealpathOrNull(resolved);
  if (directReal !== null) {
    return directReal;
  }

  const parsed = path.parse(resolved);
  const relativePart = path.relative(parsed.root, resolved);
  const segments = relativePart.split(path.sep).filter((seg) => seg.length > 0);
  let current = await canonicalizeExistingRoot(parsed.root);

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg === undefined) {
      continue;
    }
    const nextPath = path.join(current, seg);
    const stat = await lstatOrNull(nextPath);
    if (!stat) {
      return path.join(current, ...segments.slice(i));
    }
    if (stat.isSymbolicLink()) {
      const linkTarget = await readlink(nextPath);
      const targetAbs = path.resolve(current, linkTarget);
      const remaining = segments.slice(i + 1);
      const joined = remaining.length > 0 ? path.join(targetAbs, ...remaining) : targetAbs;
      return canonicalizeTargetPath(joined, depth + 1);
    }
    current = (await resolveExistingRealpathOrNull(nextPath)) ?? nextPath;
  }
  return current;
}

async function canonicalizeExistingRoot(rootPath: string): Promise<string> {
  return (await resolveExistingRealpathOrNull(rootPath)) ?? rootPath;
}

async function lstatOrNull(targetPath: string) {
  try {
    return await lstat(targetPath);
  } catch {
    return null;
  }
}

const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

function normalizeForFsCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return CASE_INSENSITIVE_FS ? resolved.toLowerCase() : resolved;
}

export function pathsOverlap(pathA: string, pathB: string): boolean {
  const normA = normalizeForFsCompare(pathA);
  const normB = normalizeForFsCompare(pathB);
  if (normA === normB) {
    return true;
  }
  return isStrictSubpath(normA, normB) || isStrictSubpath(normB, normA);
}

export function isStrictSubpath(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(normalizeForFsCompare(parentDir), normalizeForFsCompare(candidatePath));
  return (
    rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  );
}

export async function collectForbiddenPersonalPaths(
  context: SafetyFenceContext = {},
): Promise<string[]> {
  const home = path.resolve(context.homeDir ?? os.homedir());
  const hostEnv = context.hostEnv ?? process.env;
  const baseCandidates = [
    path.join(home, "Documents"),
    path.join(home, "Library", "Application Support", "obsidian"),
    path.join(home, ".config", "obsidian"),
  ];
  const rawVaultEnv = hostEnv.OBSIDIAN_VAULT_PATH?.trim();
  if (rawVaultEnv && rawVaultEnv.length > 0) {
    baseCandidates.push(path.resolve(context.cwd ?? process.cwd(), rawVaultEnv));
  }

  const forbidden = new Set<string>();
  for (const candidate of baseCandidates) {
    forbidden.add(path.resolve(candidate));
    forbidden.add(await canonicalizeTargetPath(candidate));
  }
  return [...forbidden];
}

export async function assertPathDisjointFromPersonalPaths(
  canonicalPath: string,
  context: SafetyFenceContext = {},
): Promise<void> {
  const forbiddenList = await collectForbiddenPersonalPaths(context);
  for (const forbidden of forbiddenList) {
    if (pathsOverlap(canonicalPath, forbidden)) {
      throw new SafetyFenceViolationError(
        `Safety fence violation: QA path "${canonicalPath}" overlaps forbidden personal path "${forbidden}"`,
        canonicalPath,
      );
    }
  }
}

export async function assertSafeQaPath(
  candidatePath: string,
  options: AssertSafeQaPathOptions,
): Promise<string> {
  const canonicalRunDir = await canonicalizeTargetPath(options.runDir);
  await assertPathDisjointFromPersonalPaths(canonicalRunDir, options);

  const canonicalCandidate = await canonicalizeTargetPath(candidatePath);
  const insideRunRoot =
    (options.allowRunRoot === true &&
      normalizeForFsCompare(canonicalCandidate) === normalizeForFsCompare(canonicalRunDir)) ||
    isStrictSubpath(canonicalRunDir, canonicalCandidate);

  if (!insideRunRoot) {
    throw new SafetyFenceViolationError(
      `Safety fence violation: QA path "${canonicalCandidate}" escapes designated QA run root "${canonicalRunDir}"`,
      canonicalCandidate,
    );
  }

  await assertPathDisjointFromPersonalPaths(canonicalCandidate, options);
  return canonicalCandidate;
}

export async function createQaRunRoot(options: CreateQaRunRootOptions = {}): Promise<QaRunRoot> {
  const repoRoot = await canonicalizeTargetPath(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const qaRunsCandidate = path.join(repoRoot, ".qa-runs");
  await assertPathDisjointFromPersonalPaths(qaRunsCandidate, options);
  await mkdir(qaRunsCandidate, { recursive: true });
  const qaRunsDir = await canonicalizeTargetPath(qaRunsCandidate);
  await assertPathDisjointFromPersonalPaths(qaRunsDir, options);

  const rawRunId = options.runId?.trim() || randomUUID();
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(rawRunId)) {
    throw new SafetyFenceViolationError(`Invalid QA run identifier "${rawRunId}"`, rawRunId);
  }
  const runDirCandidate = path.join(qaRunsDir, `run-${rawRunId}`);
  await mkdir(runDirCandidate, { recursive: true, mode: 0o755 });
  const runDir = await canonicalizeTargetPath(runDirCandidate);
  if (!isStrictSubpath(qaRunsDir, runDir)) {
    throw new SafetyFenceViolationError(
      `QA run directory "${runDir}" escaped ".qa-runs" root "${qaRunsDir}"`,
      runDir,
    );
  }
  await assertPathDisjointFromPersonalPaths(runDir, options);
  return { repoRoot, qaRunsDir, runId: rawRunId, runDir };
}

export function createSanitizedQaEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key.toUpperCase() === "OBSIDIAN_VAULT_PATH" || value === undefined) {
      continue;
    }
    clean[key] = value;
  }
  clean.OCS_QA_MODE = "1";
  return clean;
}

export function parseLsofPaths(lsofOutput: string): string[] {
  const paths: string[] = [];
  for (const rawLine of lsofOutput.split(/\r?\n/)) {
    if (rawLine.startsWith("n/")) {
      paths.push(rawLine.slice(1));
    }
  }
  return paths;
}

function isPathWithinOrEqual(baseDir: string, targetPath: string): boolean {
  const normBase = normalizeForFsCompare(baseDir);
  const normTarget = normalizeForFsCompare(targetPath);
  return normBase === normTarget || isStrictSubpath(normBase, normTarget);
}

export async function auditMacosProcessOpenFiles(
  options: AuditMacosOpenFilesOptions,
): Promise<readonly string[]> {
  const listChildren = options.listChildPids ?? collectDescendantPids;
  const killAll = options.killPids ?? forceKillPids;
  const checkAlive = options.checkAlive ?? isProcessAlive;
  const runLsof =
    options.runLsof ??
    ((pids: readonly number[]) =>
      execCommand("/usr/sbin/lsof", ["-Fn", "-p", pids.join(",")], { timeoutMs: 15_000 }));

  const descendants = await listChildren(options.pid);
  const allPids = [options.pid, ...descendants];
  const lsofRes = await runLsof(allPids);
  const openPaths = parseLsofPaths(lsofRes.stdout);

  if (openPaths.length === 0 && checkAlive(options.pid)) {
    killAll([...descendants, options.pid]);
    throw new SafetyFenceViolationError(
      `lsof open-FD audit returned zero file descriptors for live PID ${options.pid} (exit ${lsofRes.exitCode})`,
      String(options.pid),
    );
  }

  const forbiddenList = await collectForbiddenPersonalPaths(options);
  for (const openPath of openPaths) {
    const canonicalOpen = await canonicalizeTargetPath(openPath);
    for (const forbidden of forbiddenList) {
      if (
        isPathWithinOrEqual(forbidden, openPath) ||
        isPathWithinOrEqual(forbidden, canonicalOpen)
      ) {
        killAll([...descendants, options.pid]);
        throw new SafetyFenceViolationError(
          `Safety fence lsof violation: PID tree [${allPids.join(",")}] opened personal path "${openPath}"`,
          openPath,
        );
      }
    }
  }
  return openPaths;
}
