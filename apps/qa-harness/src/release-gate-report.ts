import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import * as GateTypes from "./release-gate-types.js";

export type * from "./release-gate-types.js";

const {
  ALL_E2E_SUITES,
  AUTOMATED_UMBRELLA_GATE_SPECS,
  LOCAL_ONLY_E2E_SUITES,
  MOBILE_CHECKLIST_REL_PATH,
  PORTABLE_E2E_SUITES,
} = GateTypes;

interface RawVitestFileResult {
  readonly name?: unknown;
  readonly status?: unknown;
  readonly startTime?: unknown;
  readonly endTime?: unknown;
  readonly assertionResults?: unknown;
}

function summarizeSingleVitestFile(
  raw: RawVitestFileResult,
  repoRoot?: string,
): GateTypes.E2eSuiteSummary {
  const rawName = typeof raw.name === "string" ? raw.name : "unknown.e2e.ts";
  const relName = repoRoot
    ? path.relative(repoRoot, rawName).split(path.sep).join("/")
    : path.posix.basename(rawName.replace(/\\/g, "/"));
  const assertions = Array.isArray(raw.assertionResults) ? raw.assertionResults : [];
  let [passedTests, failedTests, skippedTests] = [0, 0, 0];

  for (const item of assertions) {
    const st =
      typeof item === "object" && item !== null ? (item as { status?: unknown }).status : "";
    if (st === "passed") passedTests += 1;
    else if (st === "failed") failedTests += 1;
    else skippedTests += 1;
  }

  const fileFailed = raw.status === "failed" || failedTests > 0;
  const status: GateTypes.ReleaseGateStageStatus = fileFailed
    ? "FAIL"
    : passedTests === 0 && skippedTests > 0
      ? "SKIPPED"
      : passedTests > 0
        ? "PASS"
        : "FAIL";
  const durationMs =
    typeof raw.startTime === "number" && typeof raw.endTime === "number"
      ? Math.max(0, Math.round(raw.endTime - raw.startTime))
      : 0;
  return { file: relName, status, passedTests, failedTests, skippedTests, durationMs };
}

export function parseVitestJsonReport(
  rawJsonText: string,
  repoRoot?: string,
): GateTypes.VitestJsonReportSummary {
  const parsed: unknown = JSON.parse(rawJsonText);
  if (typeof parsed !== "object" || parsed === null)
    throw new Error("Vitest JSON report root must be an object");
  const rec = parsed as { testResults?: unknown };
  if (!Array.isArray(rec.testResults))
    throw new Error("Vitest JSON report is missing testResults array");
  const suites = rec.testResults.map((entry) =>
    summarizeSingleVitestFile((entry ?? {}) as RawVitestFileResult, repoRoot),
  );
  const countBy = (st: GateTypes.ReleaseGateStageStatus) =>
    suites.filter((s) => s.status === st).length;
  const sumField = (fn: (s: GateTypes.E2eSuiteSummary) => number) =>
    suites.reduce((sum, s) => sum + fn(s), 0);
  const [passedTests, failedTests, skippedTests] = [
    sumField((s) => s.passedTests),
    sumField((s) => s.failedTests),
    sumField((s) => s.skippedTests),
  ];
  return {
    totalSuites: suites.length,
    passedSuites: countBy("PASS"),
    failedSuites: countBy("FAIL"),
    skippedSuites: countBy("SKIPPED"),
    totalTests: passedTests + failedTests + skippedTests,
    passedTests,
    failedTests,
    skippedTests,
    suites,
  };
}

export function parseLeftoverQaDockerContainers(dockerPsOutput: string): readonly string[] {
  return dockerPsOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line.toLowerCase().includes("ocs-qa"));
}

export function parseLeftoverQaObsidianProcesses(
  psOutput: string,
  selfPid = process.pid,
): readonly GateTypes.LeftoverQaProcess[] {
  const matches: GateTypes.LeftoverQaProcess[] = [];
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(.+)$/.exec(rawLine);
    if (!m?.[1] || !m[2]) continue;
    const [pid, command] = [Number(m[1]), m[2].trim()];
    if (!Number.isInteger(pid) || pid <= 0 || pid === selfPid) continue;
    const lower = command.toLowerCase();
    const isObsidianBinary =
      lower.includes("obsidian.app/contents/macos/obsidian") ||
      /(?:^|\/)obsidian(?:\s|$)/.test(lower);
    const hasQaMarker =
      lower.includes("--ocs-qa-run=") || lower.includes("ocs-qa-") || lower.includes("/.qa-runs/");
    if (isObsidianBinary && hasQaMarker) matches.push({ pid, command });
  }
  return matches;
}

function didStagePass(
  stages: readonly GateTypes.ReleaseGateStageResult[],
  id: GateTypes.ReleaseGateStageId,
): boolean {
  return stages.some((stage) => stage.id === id && stage.status === "PASS");
}

function didSuitesPass(
  summary: GateTypes.VitestJsonReportSummary | null,
  requiredBasenames: readonly string[],
): boolean {
  if (!summary || summary.failedSuites > 0 || summary.failedTests > 0) return false;
  return requiredBasenames.every((base) =>
    summary.suites.some(
      (s) => path.posix.basename(s.file) === base && s.status === "PASS" && s.passedTests > 0,
    ),
  );
}

function computeUmbrellaGateFlags(input: GateTypes.EvaluateReleaseGateInput) {
  const { target, stages, e2eSummary, hygiene } = input;
  const [s1, s2, s3] = [
    didStagePass(stages, "validate-pr"),
    didStagePass(stages, "package-artifacts"),
    didStagePass(stages, "e2e-dual-obsidian"),
  ];
  const s4 =
    didStagePass(stages, "post-run-hygiene") &&
    hygiene.leftoverContainers.length === 0 &&
    hygiene.leftoverObsidianProcesses.length === 0;

  const expectedE2e = target === "local" ? ALL_E2E_SUITES : PORTABLE_E2E_SUITES;
  const localZeroSkipped = target !== "local" || e2eSummary?.skippedTests === 0;
  const gate3Suites =
    target === "local"
      ? LOCAL_ONLY_E2E_SUITES.slice(0, 3)
      : ["wave-2b-live-sync.e2e.ts", "wave-2b-attachments-integrity.e2e.ts"];
  const gate5Suites =
    target === "local" ? ["wave-4b-upgrades-compaction.e2e.ts"] : ["smoke-gate-0.e2e.ts"];

  return {
    s1,
    s2,
    s3,
    s4,
    gate1Ok: s1 && s2 && s3 && s4 && didSuitesPass(e2eSummary, expectedE2e) && localZeroSkipped,
    gate2Ok: s1 && s2 && didSuitesPass(e2eSummary, PORTABLE_E2E_SUITES.slice(2)),
    gate3Ok: s1 && didSuitesPass(e2eSummary, gate3Suites),
    gate4Ok: s3 && didSuitesPass(e2eSummary, PORTABLE_E2E_SUITES),
    gate5Ok: s1 && didSuitesPass(e2eSummary, gate5Suites),
  };
}

function buildUmbrellaGates(
  input: GateTypes.EvaluateReleaseGateInput,
): readonly GateTypes.UmbrellaReleaseGateEntry[] {
  const f = computeUmbrellaGateFlags(input);
  const [passed, total] = [input.e2eSummary?.passedTests ?? 0, input.e2eSummary?.totalTests ?? 0];
  const flagsByGate = [f.gate1Ok, f.gate2Ok, f.gate3Ok, f.gate4Ok, f.gate5Ok] as const;
  const gate1Evidence = `Stages validate-pr=${f.s1}, package=${f.s2}, e2e=${f.s3} (${passed}/${total} passed), hygiene=${f.s4}`;

  const automatedEntries: GateTypes.UmbrellaReleaseGateEntry[] = AUTOMATED_UMBRELLA_GATE_SPECS.map(
    (spec, idx) => ({
      gateNumber: spec.gateNumber,
      title: spec.title,
      status: flagsByGate[idx] ? "PASS" : "FAIL",
      evidence: "evidence" in spec ? spec.evidence : gate1Evidence,
    }),
  );

  return [
    ...automatedEntries,
    {
      gateNumber: 6,
      title: "Manual mobile validation for stable releases",
      status: "MANUAL_SIGN_OFF_REQUIRED",
      evidence: `Complete iOS & Android manual validation runbook (${MOBILE_CHECKLIST_REL_PATH}) before stable release`,
      checklistPath: MOBILE_CHECKLIST_REL_PATH,
    },
  ];
}

export function evaluateReleaseGateReport(
  input: GateTypes.EvaluateReleaseGateInput,
): GateTypes.QaReleaseGateReport {
  const releaseGates = buildUmbrellaGates(input);
  const allAutomatedStagesPassed =
    input.stages.length === 4 && input.stages.every((stage) => stage.status === "PASS");
  const allAutomatedGatesPassed = releaseGates
    .filter((gate) => gate.gateNumber <= 5)
    .every((gate) => gate.status === "PASS");

  return {
    schemaVersion: 1,
    umbrellaTaskId: "task_01ma7xxtac8vy5bt0yg67qk1c1",
    gitSha: input.gitSha,
    timestamp: input.timestamp,
    target: input.target,
    overallAutomatedStatus: allAutomatedStagesPassed && allAutomatedGatesPassed ? "PASS" : "FAIL",
    stages: [...input.stages],
    e2eSummary: input.e2eSummary,
    hygiene: input.hygiene,
    releaseGates,
  };
}

export function formatReleaseGateMarkdown(report: GateTypes.QaReleaseGateReport): string {
  const e2e = report.e2eSummary;
  const e2eCounts = e2e
    ? `${e2e.passedSuites}/${e2e.totalSuites} suites passed (${e2e.skippedSuites} skipped), ${e2e.passedTests}/${e2e.totalTests} tests passed (${e2e.failedTests} failed, ${e2e.skippedTests} skipped)`
    : "Not executed";
  const stageRows = report.stages.map(
    (s) =>
      `| \`${s.id}\` | ${s.label} | **${s.status}** | ${(s.durationMs / 1000).toFixed(1)}s | ${s.details}${s.errorMessage ? ` — ${s.errorMessage}` : ""} |`,
  );
  const gateRows = report.releaseGates.map((g) => {
    const statusText =
      g.status === "MANUAL_SIGN_OFF_REQUIRED" && g.checklistPath
        ? `**${g.status}** ([${g.checklistPath}](../../${g.checklistPath}))`
        : `**${g.status}**`;
    return `| ${g.gateNumber} | ${g.title} | ${statusText} | ${g.evidence} |`;
  });
  const artifactsLine =
    report.hygiene.failureArtifactPaths.length > 0
      ? report.hygiene.failureArtifactPaths.map((p) => `- \`${p}\``).join("\n")
      : "- None (clean run)";

  return [
    "# Cloudflare Vault Sync — QA Release-Gate Report",
    "",
    `- **Automated Gate Verdict:** **${report.overallAutomatedStatus}**`,
    `- **Target:** \`${report.target}\``,
    `- **Git SHA:** \`${report.gitSha}\``,
    `- **Timestamp:** \`${report.timestamp}\``,
    `- **Dual-Obsidian E2E Summary:** ${e2eCounts}`,
    `- **Post-Run Hygiene:** \`${report.hygiene.leftoverContainers.length}\` leftover \`ocs-qa\` containers, \`${report.hygiene.leftoverObsidianProcesses.length}\` leftover \`ocs-qa\` Obsidian processes`,
    "",
    "## Stage Execution Summary",
    "",
    "| Stage ID | Stage | Status | Duration | Details |",
    "| :--- | :--- | :--- | :--- | :--- |",
    ...stageRows,
    "",
    `## Release Readiness Gates (\`${report.umbrellaTaskId}\`)`,
    "",
    "| # | Release Gate | Status | Evidence |",
    "| :--- | :--- | :--- | :--- |",
    ...gateRows,
    "",
    "## Preserved Failure Artifacts",
    "",
    artifactsLine,
    "",
  ].join("\n");
}

export async function writeReleaseGateReports(
  report: GateTypes.QaReleaseGateReport,
  outDir: string,
): Promise<{ readonly jsonPath: string; readonly markdownPath: string }> {
  await mkdir(outDir, { recursive: true });
  const jsonPath = path.join(outDir, "qa-release-gate-report.json");
  const markdownPath = path.join(outDir, "qa-release-gate-report.md");
  await Promise.all([
    writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8"),
    writeFile(markdownPath, formatReleaseGateMarkdown(report), "utf8"),
  ]);
  return { jsonPath, markdownPath };
}
