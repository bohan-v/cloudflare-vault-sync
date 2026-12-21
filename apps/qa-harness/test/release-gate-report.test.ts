import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  defaultRunCommand,
  parseReleaseGateCliArgs,
  runReleaseGate,
  verifyReleaseArtifactFilesOnDisk,
} from "../scripts/run-release-gate.mjs";
import {
  evaluateReleaseGateReport,
  formatReleaseGateMarkdown,
  parseLeftoverQaDockerContainers,
  parseLeftoverQaObsidianProcesses,
  parseVitestJsonReport,
  type ReleaseGateStageResult,
  writeReleaseGateReports,
} from "../src/index.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

const ALL_NINE_SUITES = [
  "smoke-gate-0.e2e.ts",
  "wave-2b-live-sync.e2e.ts",
  "wave-2b-attachments-integrity.e2e.ts",
  "wave-2b-filesystem-revocation.e2e.ts",
  "wave-3b-offline-conflicts.e2e.ts",
  "wave-3b-crash-faults.e2e.ts",
  "wave-3b-safety-recovery.e2e.ts",
  "wave-4b-multivault-checkout.e2e.ts",
  "wave-4b-upgrades-compaction.e2e.ts",
] as const;

const PORTABLE_FIVE_SUITES = new Set([
  "smoke-gate-0.e2e.ts",
  "wave-2b-live-sync.e2e.ts",
  "wave-2b-attachments-integrity.e2e.ts",
  "wave-2b-filesystem-revocation.e2e.ts",
  "wave-4b-multivault-checkout.e2e.ts",
]);

function makeFakeVitestJson(options: {
  readonly target: "local" | "staging";
  readonly failSuite?: string;
}): string {
  const testResults = ALL_NINE_SUITES.map((base) => {
    const isSkippedSuite = options.target === "staging" && !PORTABLE_FIVE_SUITES.has(base);
    const isFailed = options.failSuite === base;
    const assertions = isSkippedSuite
      ? [{ status: "skipped", title: "local-only test" }]
      : isFailed
        ? [{ status: "failed", title: "failed assertion" }]
        : base === "wave-2b-attachments-integrity.e2e.ts" && options.target === "staging"
          ? [
              { status: "passed", title: "binary sync" },
              { status: "passed", title: "wire zk" },
              { status: "skipped", title: "raw R2 tamper" },
            ]
          : [
              { status: "passed", title: "test 1" },
              { status: "passed", title: "test 2" },
            ];
    return {
      name: path.join(repoRoot, "apps/qa-harness/test/e2e", base),
      status: isFailed ? "failed" : "passed",
      startTime: 1_000,
      endTime: 3_500,
      assertionResults: assertions,
    };
  });
  return JSON.stringify({ success: !options.failSuite, testResults });
}

function makePassingStages(): readonly ReleaseGateStageResult[] {
  return [
    {
      id: "validate-pr",
      label: "Static & Unit/Miniflare Gate",
      status: "PASS",
      durationMs: 1200,
      details: "ok",
    },
    {
      id: "package-artifacts",
      label: "Release Artifact Integrity Gate",
      status: "PASS",
      durationMs: 800,
      details: "ok",
    },
    {
      id: "e2e-dual-obsidian",
      label: "Cross-Platform Dual-Obsidian E2E Gate",
      status: "PASS",
      durationMs: 9500,
      details: "ok",
    },
    {
      id: "post-run-hygiene",
      label: "Post-Run Hygiene & Safety Audit",
      status: "PASS",
      durationMs: 100,
      details: "ok",
    },
  ];
}

describe("release-gate-report & run-release-gate orchestrator", () => {
  it("parses leftover QA Docker containers and distinguishes QA Obsidian PIDs from personal Obsidian", () => {
    expect(parseLeftoverQaDockerContainers("\n  \n")).toEqual([]);
    expect(
      parseLeftoverQaDockerContainers(
        "ocs-qa-linux-abc123\nunrelated-postgres\nocs-qa-linux-def456\n",
      ),
    ).toEqual(["ocs-qa-linux-abc123", "ocs-qa-linux-def456"]);

    const psSample = [
      "  101 /sbin/launchd",
      " 4200 /Applications/Obsidian.app/Contents/MacOS/Obsidian",
      " 5310 /Applications/Obsidian.app/Contents/MacOS/Obsidian --user-data-dir=/tmp/ocs-qa-123/macos-user-data --ocs-qa-run=123",
      " 5399 node apps/qa-harness/scripts/run-release-gate.mjs",
    ].join("\n");

    const leftovers = parseLeftoverQaObsidianProcesses(psSample, 5399);
    expect(leftovers).toEqual([
      {
        pid: 5310,
        command:
          "/Applications/Obsidian.app/Contents/MacOS/Obsidian --user-data-dir=/tmp/ocs-qa-123/macos-user-data --ocs-qa-run=123",
      },
    ]);
  });

  it("evaluates all 6 Umbrella Release Gates for passing local, passing staging, and failing/incomplete runs", async () => {
    const outDir = await makeTempDir("ocs-gate-report-out-");
    const localSummary = parseVitestJsonReport(makeFakeVitestJson({ target: "local" }), repoRoot);
    expect(localSummary.totalSuites).toBe(9);
    expect(localSummary.passedSuites).toBe(9);
    expect(localSummary.skippedTests).toBe(0);

    const localPassReport = evaluateReleaseGateReport({
      gitSha: "2a32b5b16fbb950ce33b49249f3df8dbb67ea762",
      timestamp: "2026-04-20T08:00:00.000Z",
      target: "local",
      stages: makePassingStages(),
      e2eSummary: localSummary,
      hygiene: { leftoverContainers: [], leftoverObsidianProcesses: [], failureArtifactPaths: [] },
    });

    expect(localPassReport.overallAutomatedStatus).toBe("PASS");
    expect(localPassReport.releaseGates.map((g) => g.status)).toEqual([
      "PASS",
      "PASS",
      "PASS",
      "PASS",
      "PASS",
      "MANUAL_SIGN_OFF_REQUIRED",
    ]);
    expect(localPassReport.releaseGates[5]?.checklistPath).toBe("docs/qa-mobile-checklist.md");

    const { jsonPath, markdownPath } = await writeReleaseGateReports(localPassReport, outDir);
    const [writtenJson, writtenMd] = await Promise.all([
      readFile(jsonPath, "utf8"),
      readFile(markdownPath, "utf8"),
    ]);
    expect(JSON.parse(writtenJson)).toEqual(localPassReport);
    expect(writtenMd).toContain("Automated Gate Verdict:** **PASS**");
    expect(writtenMd).toContain("MANUAL_SIGN_OFF_REQUIRED");
    expect(writtenMd).toContain("docs/qa-mobile-checklist.md");

    // Passing staging report (5 portable suites pass, 4 loopback suites skipped)
    const stagingSummary = parseVitestJsonReport(
      makeFakeVitestJson({ target: "staging" }),
      repoRoot,
    );
    expect(stagingSummary.passedSuites).toBe(5);
    expect(stagingSummary.skippedSuites).toBe(4);
    const stagingPassReport = evaluateReleaseGateReport({
      gitSha: "2a32b5b16fbb950ce33b49249f3df8dbb67ea762",
      timestamp: "2026-04-20T08:05:00.000Z",
      target: "staging",
      stages: makePassingStages(),
      e2eSummary: stagingSummary,
      hygiene: { leftoverContainers: [], leftoverObsidianProcesses: [], failureArtifactPaths: [] },
    });
    expect(stagingPassReport.overallAutomatedStatus).toBe("PASS");

    // Failing report when a suite fails or hygiene finds a leaked container
    const failedSummary = parseVitestJsonReport(
      makeFakeVitestJson({ target: "local", failSuite: "wave-3b-crash-faults.e2e.ts" }),
      repoRoot,
    );
    const failedReport = evaluateReleaseGateReport({
      gitSha: "2a32b5b16fbb950ce33b49249f3df8dbb67ea762",
      timestamp: "2026-04-20T08:10:00.000Z",
      target: "local",
      stages: [
        makePassingStages()[0]!,
        makePassingStages()[1]!,
        {
          id: "e2e-dual-obsidian",
          label: "Cross-Platform Dual-Obsidian E2E Gate",
          status: "FAIL",
          durationMs: 4000,
          details: "1 failed",
          errorMessage: "Vitest exited with code 1",
        },
        makePassingStages()[3]!,
      ],
      e2eSummary: failedSummary,
      hygiene: {
        leftoverContainers: ["ocs-qa-linux-leaked"],
        leftoverObsidianProcesses: [],
        failureArtifactPaths: [".qa-runs/artifacts/wave-3b-sigkill-2026-04-20"],
      },
    });
    expect(failedReport.overallAutomatedStatus).toBe("FAIL");
    expect(failedReport.releaseGates[0]?.status).toBe("FAIL");
    expect(failedReport.releaseGates[2]?.status).toBe("FAIL");
    expect(formatReleaseGateMarkdown(failedReport)).toContain(
      ".qa-runs/artifacts/wave-3b-sigkill-2026-04-20",
    );
  });

  it("fails fast on missing staging credentials while still writing failure reports, and orchestrates all 4 stages", async () => {
    expect(parseReleaseGateCliArgs([])).toEqual({ requireStaging: false });
    expect(parseReleaseGateCliArgs(["--require-staging", "--report-dir", "/tmp/out"])).toEqual({
      requireStaging: true,
      reportDir: "/tmp/out",
    });

    // 1. Fast-fail when --require-staging (just qa-staging-gate) lacks QA_STAGING_URL / QA_BOOTSTRAP_ENROLLMENT_SECRET
    const failReportDir = await makeTempDir("ocs-gate-fastfail-");
    let commandInvocations = 0;
    const fastFailRes = await runReleaseGate({
      repoRoot,
      reportDir: failReportDir,
      requireStaging: true,
      inheritIo: false,
      gitSha: "deadbeef1234",
      env: {},
      runCommand: async () => {
        commandInvocations += 1;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      auditHygiene: async () => ({
        leftoverContainers: [],
        leftoverObsidianProcesses: [],
        failureArtifactPaths: [],
      }),
    });

    expect(fastFailRes.ok).toBe(false);
    expect(fastFailRes.exitCode).toBe(1);
    expect(fastFailRes.preflightError).toMatch(/QA_STAGING_URL is required/);
    expect(commandInvocations).toBe(0);
    expect(fastFailRes.report.overallAutomatedStatus).toBe("FAIL");
    expect(fastFailRes.report.target).toBe("staging");
    const fastFailDiskJson = JSON.parse(await readFile(fastFailRes.jsonPath, "utf8"));
    expect(fastFailDiskJson.overallAutomatedStatus).toBe("FAIL");

    // 2. Orchestrates all 4 ordered stages and defaults target to staging when QA_STAGING_URL is set
    const passReportDir = await makeTempDir("ocs-gate-pass-");
    const executedCommands: string[] = [];
    const orchestratedRes = await runReleaseGate({
      repoRoot,
      reportDir: passReportDir,
      inheritIo: false,
      gitSha: "2a32b5b16fbb950ce33b49249f3df8dbb67ea762",
      env: {
        QA_STAGING_URL: "https://obsidian-sync-worker-staging.example.workers.dev",
        QA_BOOTSTRAP_ENROLLMENT_SECRET: "staging-secret-ok",
      },
      runCommand: async (cmd, args) => {
        executedCommands.push(`${path.basename(cmd)} ${args.join(" ")}`);
        const outArg = args.find((a) => a.startsWith("--outputFile.json="));
        if (outArg) {
          const outPath = outArg.slice("--outputFile.json=".length);
          await mkdir(path.dirname(outPath), { recursive: true });
          await writeFile(outPath, makeFakeVitestJson({ target: "staging" }), "utf8");
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      verifyPackagedArtifacts: async () => ({
        pluginVersion: "0.1.0",
        workerVersion: "0.1.0",
        verifiedCount: 9,
      }),
      auditHygiene: async () => ({
        leftoverContainers: [],
        leftoverObsidianProcesses: [],
        failureArtifactPaths: [],
      }),
    });

    expect(orchestratedRes.ok).toBe(true);
    expect(orchestratedRes.exitCode).toBe(0);
    expect(orchestratedRes.report.target).toBe("staging");
    expect(orchestratedRes.report.overallAutomatedStatus).toBe("PASS");
    expect(executedCommands[0]).toBe("just validate-pr");
    expect(executedCommands[1]).toBe("just package-plugin");
    expect(executedCommands[2]).toBe("just package-worker");
    expect(executedCommands[3]).toContain(
      "vitest run --config apps/qa-harness/vitest.e2e.config.ts",
    );

    // 3. Regression: invoking run-release-gate.mjs through a symlink executes the CLI entry and never silently exits 0
    const symlinkDir = await makeTempDir("ocs-gate-symlink-");
    const symlinkScript = path.join(symlinkDir, "run-release-gate.mjs");
    const symlinkReportDir = path.join(symlinkDir, "report");
    await symlink(
      path.join(repoRoot, "apps/qa-harness/scripts/run-release-gate.mjs"),
      symlinkScript,
    );
    const cliRun = await defaultRunCommand(
      process.execPath,
      [symlinkScript, "--require-staging", "--report-dir", symlinkReportDir],
      {
        cwd: repoRoot,
        env: { ...process.env, QA_STAGING_URL: "", QA_BOOTSTRAP_ENROLLMENT_SECRET: "" },
        inheritIo: false,
      },
    );
    expect(cliRun.exitCode).toBe(1);
    expect(cliRun.stderr).toContain("QA_STAGING_URL is required");
    const symlinkReportJson = JSON.parse(
      await readFile(path.join(symlinkReportDir, "qa-release-gate-report.json"), "utf8"),
    );
    expect(symlinkReportJson.overallAutomatedStatus).toBe("FAIL");

    // 4. Verifies packaged plugin + worker release artifacts including cloudflare.example.config.ts
    const fakeRepo = await makeTempDir("ocs-gate-artifacts-");
    await mkdir(path.join(fakeRepo, "apps/worker"), { recursive: true });
    await mkdir(path.join(fakeRepo, "dist/release/cloudflare-vault-sync"), { recursive: true });
    await mkdir(path.join(fakeRepo, "dist/release/worker"), { recursive: true });
    await writeFile(path.join(fakeRepo, "manifest.json"), '{"version":"0.1.0"}', "utf8");
    await writeFile(path.join(fakeRepo, "apps/worker/package.json"), '{"version":"0.1.0"}', "utf8");
    for (const rel of [
      "dist/release/cloudflare-vault-sync/main.js",
      "dist/release/cloudflare-vault-sync/manifest.json",
      "dist/release/cloudflare-vault-sync/styles.css",
      "dist/release/cloudflare-vault-sync/versions.json",
      "dist/release/cloudflare-vault-sync-0.1.0.zip",
      "dist/release/worker/index.js",
      "dist/release/worker/DEPLOY.md",
      "dist/release/obsidian-sync-worker-0.1.0.zip",
    ]) {
      await writeFile(path.join(fakeRepo, rel), "non-empty", "utf8");
    }
    await expect(verifyReleaseArtifactFilesOnDisk(fakeRepo)).rejects.toThrow(
      /dist\/release\/worker\/cloudflare\.example\.config\.ts/,
    );
    await writeFile(
      path.join(fakeRepo, "dist/release/worker/cloudflare.example.config.ts"),
      "export default {};",
      "utf8",
    );
    await expect(verifyReleaseArtifactFilesOnDisk(fakeRepo)).resolves.toEqual({
      pluginVersion: "0.1.0",
      workerVersion: "0.1.0",
      verifiedCount: 9,
    });
  });
});
