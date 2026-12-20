import type { QaTarget } from "./backend-target.js";

export interface QaVaultResetResult {
  readonly reset: true;
  readonly vaultId: string;
  readonly deletedBlobs: number;
}

export interface ResetStagingQaVaultOptions {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly bootstrapEnrollmentSecret: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface CreateStagingCleanupTrackerOptions {
  readonly serverUrl: string;
  readonly bootstrapEnrollmentSecret: string | null;
  readonly initialVaultIds?: readonly string[];
  readonly fetchImpl?: typeof fetch;
}

export interface StagingVaultCleanupTracker {
  trackVaultId(vaultId: string): void;
  getTrackedVaultIds(): readonly string[];
  cleanupAll(): Promise<readonly QaVaultResetResult[]>;
}

export interface ResolveReleaseGateTargetOptions {
  readonly rawTarget?: string;
  readonly stagingUrl?: string;
  readonly requireStaging?: boolean;
}

export type ReleaseGateStageId =
  "validate-pr" | "package-artifacts" | "e2e-dual-obsidian" | "post-run-hygiene";

export type ReleaseGateStageStatus = "PASS" | "FAIL" | "SKIPPED";
export type UmbrellaReleaseGateStatus = "PASS" | "FAIL" | "MANUAL_SIGN_OFF_REQUIRED";

export interface ReleaseGateStageResult {
  readonly id: ReleaseGateStageId;
  readonly label: string;
  readonly status: ReleaseGateStageStatus;
  readonly durationMs: number;
  readonly details: string;
  readonly errorMessage?: string;
}

export interface E2eSuiteSummary {
  readonly file: string;
  readonly status: ReleaseGateStageStatus;
  readonly passedTests: number;
  readonly failedTests: number;
  readonly skippedTests: number;
  readonly durationMs: number;
}

export interface VitestJsonReportSummary {
  readonly totalSuites: number;
  readonly passedSuites: number;
  readonly failedSuites: number;
  readonly skippedSuites: number;
  readonly totalTests: number;
  readonly passedTests: number;
  readonly failedTests: number;
  readonly skippedTests: number;
  readonly suites: readonly E2eSuiteSummary[];
}

export interface LeftoverQaProcess {
  readonly pid: number;
  readonly command: string;
}

export interface HygieneAuditResult {
  readonly leftoverContainers: readonly string[];
  readonly leftoverObsidianProcesses: readonly LeftoverQaProcess[];
  readonly failureArtifactPaths: readonly string[];
}

export interface UmbrellaReleaseGateEntry {
  readonly gateNumber: 1 | 2 | 3 | 4 | 5 | 6;
  readonly title: string;
  readonly status: UmbrellaReleaseGateStatus;
  readonly evidence: string;
  readonly checklistPath?: string;
}

export interface QaReleaseGateReport {
  readonly schemaVersion: 1;
  readonly umbrellaTaskId: "task_01ma7xxtac8vy5bt0yg67qk1c1";
  readonly gitSha: string;
  readonly timestamp: string;
  readonly target: QaTarget;
  readonly overallAutomatedStatus: "PASS" | "FAIL";
  readonly stages: readonly ReleaseGateStageResult[];
  readonly e2eSummary: VitestJsonReportSummary | null;
  readonly hygiene: HygieneAuditResult;
  readonly releaseGates: readonly UmbrellaReleaseGateEntry[];
}

export interface EvaluateReleaseGateInput {
  readonly gitSha: string;
  readonly timestamp: string;
  readonly target: QaTarget;
  readonly stages: readonly ReleaseGateStageResult[];
  readonly e2eSummary: VitestJsonReportSummary | null;
  readonly hygiene: HygieneAuditResult;
}

export const PORTABLE_E2E_SUITES = [
  "smoke-gate-0.e2e.ts",
  "wave-2b-live-sync.e2e.ts",
  "wave-2b-attachments-integrity.e2e.ts",
  "wave-2b-filesystem-revocation.e2e.ts",
  "wave-4b-multivault-checkout.e2e.ts",
] as const;

export const LOCAL_ONLY_E2E_SUITES = [
  "wave-3b-offline-conflicts.e2e.ts",
  "wave-3b-crash-faults.e2e.ts",
  "wave-3b-safety-recovery.e2e.ts",
  "wave-4b-upgrades-compaction.e2e.ts",
] as const;

export const ALL_E2E_SUITES = [...PORTABLE_E2E_SUITES, ...LOCAL_ONLY_E2E_SUITES] as const;
export const MOBILE_CHECKLIST_REL_PATH = "docs/qa-mobile-checklist.md";

export const AUTOMATED_UMBRELLA_GATE_SPECS = [
  { gateNumber: 1, title: "All mandatory automated tests pass" },
  {
    gateNumber: 2,
    title: "No known critical data integrity or security defects",
    evidence:
      "AEAD/SHA-256 tamper rejection, ZK wire/R2 audits, multi-vault isolation, clean bundles",
  },
  {
    gateNumber: 3,
    title: "No silent loss of acknowledged changes",
    evidence:
      "IndexedDB journal durability, post-commit idempotency, SIGKILL recovery, conflict preservation",
  },
  {
    gateNumber: 4,
    title: "Cross-platform synchronization passes",
    evidence:
      "Dual-Obsidian macOS APFS + Linux Docker (arm64 Xvfb & ext4) live sync, binaries & NFD/NFC",
  },
  {
    gateNumber: 5,
    title: "Backward compatibility is verified",
    evidence:
      "vN-1 <-> vN rolling upgrade, server rollback, SafePauseUpgradeRequired & compaction catch-up",
  },
] as const;
