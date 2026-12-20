import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { QaTarget } from "./backend-target.js";
import type { ObsidianPeerHandle, PeerDiagnosticsSnapshot, PeerKind } from "./peer-types.js";
import {
  assertPathDisjointFromPersonalPaths,
  canonicalizeTargetPath,
  isStrictSubpath,
  type SafetyFenceContext,
  SafetyFenceViolationError,
} from "./safety-fence.js";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export interface CollectFailureArtifactsOptions extends SafetyFenceContext {
  readonly suiteName: string;
  readonly error: unknown;
  readonly target: QaTarget;
  readonly vaultId: string;
  readonly peers: readonly ObsidianPeerHandle[];
  readonly repoRoot?: string;
  readonly now?: Date;
}

export interface PeerArtifactSummary {
  readonly kind: PeerKind;
  readonly deviceLabel: string;
  readonly stdoutFile: string;
  readonly stderrFile: string;
  readonly consoleFile: string;
  readonly diagnosticsFile: string | null;
  readonly screenshotFile: string | null;
  readonly warnings: readonly string[];
}

export interface FailureArtifactBundle {
  readonly artifactDir: string;
  readonly summaryPath: string;
  readonly files: readonly string[];
  readonly peers: readonly PeerArtifactSummary[];
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 64) || "qa-suite";
}

function formatArtifactTimestamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

function formatFailureReason(error: unknown): {
  readonly message: string;
  readonly stack: string | null;
} {
  if (error instanceof Error) {
    return {
      message: error.message,
      stack: error.stack ?? null,
    };
  }
  return {
    message: String(error),
    stack: null,
  };
}

async function writePeerLogArtifacts(
  peer: ObsidianPeerHandle,
  artifactDir: string,
  writtenFiles: string[],
  warnings: string[],
): Promise<{
  readonly stdoutFile: string;
  readonly stderrFile: string;
  readonly consoleFile: string;
}> {
  const prefix = peer.kind;
  const stdoutFile = `${prefix}-stdout.log`;
  const stderrFile = `${prefix}-stderr.log`;
  const consoleFile = `${prefix}-cdp-console.log`;

  const stdoutText = await peer.getStdout().catch((err: unknown) => {
    warnings.push(`stdout capture failed: ${err instanceof Error ? err.message : String(err)}`);
    return "";
  });
  const stderrText = await peer.getStderr().catch((err: unknown) => {
    warnings.push(`stderr capture failed: ${err instanceof Error ? err.message : String(err)}`);
    return "";
  });

  await writeFile(path.join(artifactDir, stdoutFile), stdoutText, "utf8");
  writtenFiles.push(stdoutFile);
  await writeFile(path.join(artifactDir, stderrFile), stderrText, "utf8");
  writtenFiles.push(stderrFile);
  await writeFile(
    path.join(artifactDir, consoleFile),
    `${peer.getConsoleLogs().join("\n")}\n`,
    "utf8",
  );
  writtenFiles.push(consoleFile);

  return { stdoutFile, stderrFile, consoleFile };
}

async function captureSinglePeerArtifacts(
  peer: ObsidianPeerHandle,
  artifactDir: string,
  writtenFiles: string[],
): Promise<PeerArtifactSummary> {
  const prefix = peer.kind;
  const warnings: string[] = [];
  const logs = await writePeerLogArtifacts(peer, artifactDir, writtenFiles, warnings);

  let diagnosticsFile: string | null = null;
  try {
    const diag: PeerDiagnosticsSnapshot = await peer.getDiagnostics();
    diagnosticsFile = `${prefix}-diagnostics.json`;
    await writeFile(
      path.join(artifactDir, diagnosticsFile),
      `${JSON.stringify(diag, null, 2)}\n`,
      "utf8",
    );
    writtenFiles.push(diagnosticsFile);
  } catch (err) {
    warnings.push(
      `diagnostics capture failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let screenshotFile: string | null = null;
  try {
    screenshotFile = `${prefix}-screenshot.png`;
    await peer.captureScreenshot(path.join(artifactDir, screenshotFile));
    writtenFiles.push(screenshotFile);
  } catch (err) {
    screenshotFile = null;
    warnings.push(`screenshot capture failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    kind: peer.kind,
    deviceLabel: peer.deviceLabel,
    ...logs,
    diagnosticsFile,
    screenshotFile,
    warnings,
  };
}

async function prepareSafeArtifactDirectory(
  options: CollectFailureArtifactsOptions,
  folderName: string,
): Promise<string> {
  const repoRoot = await canonicalizeTargetPath(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const artifactsRootCandidate = path.join(repoRoot, ".qa-runs", "artifacts");
  await assertPathDisjointFromPersonalPaths(artifactsRootCandidate, options);
  await mkdir(artifactsRootCandidate, { recursive: true });
  const artifactsRoot = await canonicalizeTargetPath(artifactsRootCandidate);
  await assertPathDisjointFromPersonalPaths(artifactsRoot, options);

  const candidateDir = path.join(artifactsRoot, folderName);
  await assertPathDisjointFromPersonalPaths(candidateDir, options);
  await mkdir(candidateDir, { recursive: true });
  const artifactDir = await canonicalizeTargetPath(candidateDir);
  if (!isStrictSubpath(artifactsRoot, artifactDir)) {
    throw new SafetyFenceViolationError(
      `Artifact directory "${artifactDir}" escaped "${artifactsRoot}"`,
      artifactDir,
    );
  }
  await assertPathDisjointFromPersonalPaths(artifactDir, options);
  return artifactDir;
}

export async function collectFailureArtifacts(
  options: CollectFailureArtifactsOptions,
): Promise<FailureArtifactBundle> {
  const now = options.now ?? new Date();
  const folderName = `${sanitizeSlug(options.suiteName)}-${formatArtifactTimestamp(now)}`;
  const artifactDir = await prepareSafeArtifactDirectory(options, folderName);

  const writtenFiles: string[] = [];
  const peerSummaries: PeerArtifactSummary[] = [];
  for (const peer of options.peers) {
    peerSummaries.push(await captureSinglePeerArtifacts(peer, artifactDir, writtenFiles));
  }

  const failure = formatFailureReason(options.error);
  const summaryPath = path.join(artifactDir, "summary.json");
  const summaryPayload = {
    suiteName: options.suiteName,
    timestamp: now.toISOString(),
    target: options.target,
    vaultId: options.vaultId,
    error: failure,
    peers: peerSummaries,
  };
  await writeFile(summaryPath, `${JSON.stringify(summaryPayload, null, 2)}\n`, "utf8");
  writtenFiles.push("summary.json");

  return {
    artifactDir,
    summaryPath,
    files: writtenFiles,
    peers: peerSummaries,
  };
}
