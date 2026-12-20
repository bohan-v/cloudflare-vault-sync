import type { QaReleaseGateReport } from "../src/release-gate-report.js";

export interface RunCommandOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly inheritIo?: boolean;
}

export interface RunCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface VerifiedArtifactsSummary {
  readonly pluginVersion: string;
  readonly workerVersion: string;
  readonly verifiedCount: number;
}

export interface AuditHygieneContext {
  readonly repoRoot: string;
  readonly runCmd: (
    command: string,
    args: readonly string[],
    options?: RunCommandOptions,
  ) => Promise<RunCommandResult>;
  readonly helpers: Record<string, unknown>;
  readonly preExistingArtifacts: ReadonlySet<string>;
}

export interface RunReleaseGateOptions {
  readonly repoRoot?: string;
  readonly reportDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly requireStaging?: boolean;
  readonly allowInsecureLocalHttp?: boolean;
  readonly inheritIo?: boolean;
  readonly gitSha?: string;
  readonly now?: Date;
  readonly runCommand?: (
    command: string,
    args: readonly string[],
    options?: RunCommandOptions,
  ) => Promise<RunCommandResult>;
  readonly verifyPackagedArtifacts?: (repoRoot: string) => Promise<VerifiedArtifactsSummary>;
  readonly auditHygiene?: (ctx: AuditHygieneContext) => Promise<{
    readonly leftoverContainers: readonly string[];
    readonly leftoverObsidianProcesses: ReadonlyArray<{
      readonly pid: number;
      readonly command: string;
    }>;
    readonly failureArtifactPaths: readonly string[];
  }>;
}

export interface RunReleaseGateResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly preflightError: string | null;
  readonly report: QaReleaseGateReport;
  readonly jsonPath: string;
  readonly markdownPath: string;
}

export function defaultRunCommand(
  command: string,
  args: readonly string[],
  options?: RunCommandOptions,
): Promise<RunCommandResult>;

export function verifyReleaseArtifactFilesOnDisk(
  repoRoot: string,
): Promise<VerifiedArtifactsSummary>;

export function parseReleaseGateCliArgs(argv: readonly string[]): {
  readonly requireStaging: boolean;
  readonly reportDir?: string;
};

export function runReleaseGate(options?: RunReleaseGateOptions): Promise<RunReleaseGateResult>;
