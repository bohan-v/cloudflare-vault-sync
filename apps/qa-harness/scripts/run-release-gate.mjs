import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const cachedHarnessModules = new Map();

async function loadHarnessGateHelpers(repoRoot) {
  const existing = cachedHarnessModules.get(repoRoot);
  if (existing) {
    return existing;
  }
  const loadPromise = (async () => {
    const srcDir = path.join(repoRoot, "apps", "qa-harness", "src");
    const distDir = path.join(repoRoot, "apps", "qa-harness", "dist");
    await mkdir(distDir, { recursive: true });
    const outfile = path.join(
      distDir,
      `.gate-helpers-${process.pid}-${randomUUID().slice(0, 8)}.mjs`,
    );
    try {
      await build({
        stdin: {
          contents: `
            export * from "./release-gate-report.ts";
            export * from "./staging-cleanup.ts";
          `,
          resolveDir: srcDir,
          loader: "ts",
        },
        outfile,
        bundle: true,
        format: "esm",
        platform: "node",
        target: "node22",
        conditions: ["source"],
        external: ["miniflare", "playwright-core", "esbuild"],
        logLevel: "silent",
      });
      return await import(pathToFileURL(outfile).href);
    } finally {
      await rm(outfile, { force: true }).catch(() => undefined);
    }
  })();
  cachedHarnessModules.set(repoRoot, loadPromise);
  return loadPromise;
}

export function defaultRunCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const inheritIo = options.inheritIo === true;
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: inheritIo ? "inherit" : ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    if (!inheritIo) {
      child.stdout?.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
    }
    child.once("error", reject);
    child.once("close", (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

async function resolveCurrentGitSha(repoRoot, runCmd) {
  const res = await runCmd("git", ["rev-parse", "HEAD"], { cwd: repoRoot, inheritIo: false }).catch(
    () => ({ exitCode: 1, stdout: "", stderr: "" }),
  );
  return res.exitCode === 0 && res.stdout.trim().length > 0 ? res.stdout.trim() : "unknown";
}

async function listArtifactSubdirs(repoRoot) {
  const artifactsRoot = path.join(repoRoot, ".qa-runs", "artifacts");
  let entries;
  try {
    entries = await readdir(artifactsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => `.qa-runs/artifacts/${entry.name}`)
    .sort();
}

export async function verifyReleaseArtifactFilesOnDisk(repoRoot) {
  const [pluginManifestRaw, workerPkgRaw] = await Promise.all([
    readFile(path.join(repoRoot, "manifest.json"), "utf8"),
    readFile(path.join(repoRoot, "apps", "worker", "package.json"), "utf8"),
  ]);
  const pluginVersion = JSON.parse(pluginManifestRaw).version;
  const workerVersion = JSON.parse(workerPkgRaw).version;
  const requiredRelPaths = [
    "dist/release/cloudflare-vault-sync/main.js",
    "dist/release/cloudflare-vault-sync/manifest.json",
    "dist/release/cloudflare-vault-sync/styles.css",
    "dist/release/cloudflare-vault-sync/versions.json",
    `dist/release/cloudflare-vault-sync-${pluginVersion}.zip`,
    "dist/release/worker/index.js",
    "dist/release/worker/cloudflare.example.config.ts",
    "dist/release/worker/DEPLOY.md",
    `dist/release/obsidian-sync-worker-${workerVersion}.zip`,
  ];
  for (const relPath of requiredRelPaths) {
    const absPath = path.join(repoRoot, relPath);
    let info;
    try {
      info = await stat(absPath);
    } catch {
      throw new Error(`Missing expected release artifact "${relPath}"`);
    }
    if (!info.isFile() || info.size <= 0) {
      throw new Error(`Release artifact "${relPath}" is empty`);
    }
  }
  return { pluginVersion, workerVersion, verifiedCount: requiredRelPaths.length };
}

async function defaultAuditHygiene({ repoRoot, runCmd, helpers, preExistingArtifacts }) {
  const [dockerRes, psRes, postArtifacts] = await Promise.all([
    runCmd("docker", ["ps", "-a", "--filter", "name=ocs-qa", "--format", "{{.Names}}"], {
      cwd: repoRoot,
      inheritIo: false,
    }),
    runCmd("ps", ["-ax", "-o", "pid=,command="], { cwd: repoRoot, inheritIo: false }),
    listArtifactSubdirs(repoRoot),
  ]);
  if (dockerRes.exitCode !== 0) {
    throw new Error(`Docker hygiene check failed: ${dockerRes.stderr.trim() || dockerRes.stdout}`);
  }
  if (psRes.exitCode !== 0) {
    throw new Error(`Process hygiene check failed: ${psRes.stderr.trim() || psRes.stdout}`);
  }
  const leftoverContainers = helpers.parseLeftoverQaDockerContainers(dockerRes.stdout);
  const leftoverObsidianProcesses = helpers.parseLeftoverQaObsidianProcesses(
    psRes.stdout,
    process.pid,
  );
  const failureArtifactPaths = postArtifacts.filter((item) => !preExistingArtifacts.has(item));
  return { leftoverContainers, leftoverObsidianProcesses, failureArtifactPaths };
}

function createCleanUnitTestEnv(baseEnv) {
  const next = { ...baseEnv };
  delete next.QA_TARGET;
  return next;
}

async function runStageValidatePr({ repoRoot, env, runCmd, inheritIo }) {
  const start = Date.now();
  const res = await runCmd("just", ["validate-pr"], {
    cwd: repoRoot,
    env: createCleanUnitTestEnv(env),
    inheritIo,
  });
  const durationMs = Date.now() - start;
  if (res.exitCode !== 0) {
    return {
      id: "validate-pr",
      label: "Static & Unit/Miniflare Gate",
      status: "FAIL",
      durationMs,
      details: "just validate-pr failed",
      errorMessage: `Exited with code ${res.exitCode}`,
    };
  }
  return {
    id: "validate-pr",
    label: "Static & Unit/Miniflare Gate",
    status: "PASS",
    durationMs,
    details:
      "fmt-check, lint, typecheck, structure, build, and Vitest unit/Miniflare suites passed",
  };
}

async function runStagePackageArtifacts({ repoRoot, env, runCmd, verifyArtifacts, inheritIo }) {
  const start = Date.now();
  const pluginRes = await runCmd("just", ["package-plugin"], { cwd: repoRoot, env, inheritIo });
  if (pluginRes.exitCode !== 0) {
    return {
      id: "package-artifacts",
      label: "Release Artifact Integrity Gate",
      status: "FAIL",
      durationMs: Date.now() - start,
      details: "just package-plugin failed",
      errorMessage: `Exited with code ${pluginRes.exitCode}`,
    };
  }
  const workerRes = await runCmd("just", ["package-worker"], { cwd: repoRoot, env, inheritIo });
  if (workerRes.exitCode !== 0) {
    return {
      id: "package-artifacts",
      label: "Release Artifact Integrity Gate",
      status: "FAIL",
      durationMs: Date.now() - start,
      details: "just package-worker failed",
      errorMessage: `Exited with code ${workerRes.exitCode}`,
    };
  }
  try {
    const verified = await verifyArtifacts(repoRoot);
    return {
      id: "package-artifacts",
      label: "Release Artifact Integrity Gate",
      status: "PASS",
      durationMs: Date.now() - start,
      details: `Verified ${verified.verifiedCount} release artifacts (plugin v${verified.pluginVersion}, worker v${verified.workerVersion})`,
    };
  } catch (err) {
    return {
      id: "package-artifacts",
      label: "Release Artifact Integrity Gate",
      status: "FAIL",
      durationMs: Date.now() - start,
      details: "Release artifact verification failed",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

async function runStageDualObsidianE2e({ repoRoot, env, target, runCmd, helpers, inheritIo }) {
  const start = Date.now();
  const tempDir = await mkdtemp(path.join(tmpdir(), "ocs-e2e-json-"));
  const jsonOutPath = path.join(tempDir, `vitest-e2e-${randomUUID().slice(0, 8)}.json`);
  try {
    const vitestBin = path.join(repoRoot, "node_modules", ".bin", "vitest");
    const res = await runCmd(
      vitestBin,
      [
        "run",
        "--config",
        "apps/qa-harness/vitest.e2e.config.ts",
        "--reporter=default",
        "--reporter=json",
        `--outputFile.json=${jsonOutPath}`,
      ],
      { cwd: repoRoot, env: { ...env, QA_TARGET: target }, inheritIo },
    );
    const durationMs = Date.now() - start;
    const rawJson = await readFile(jsonOutPath, "utf8").catch(() => null);
    const e2eSummary = rawJson ? helpers.parseVitestJsonReport(rawJson, repoRoot) : null;
    const ok =
      res.exitCode === 0 &&
      e2eSummary !== null &&
      e2eSummary.failedTests === 0 &&
      e2eSummary.passedTests > 0;
    return {
      stage: {
        id: "e2e-dual-obsidian",
        label: "Cross-Platform Dual-Obsidian E2E Gate",
        status: ok ? "PASS" : "FAIL",
        durationMs,
        details: e2eSummary
          ? `QA_TARGET=${target}: ${e2eSummary.passedSuites}/${e2eSummary.totalSuites} suites passed, ${e2eSummary.passedTests}/${e2eSummary.totalTests} tests passed (${e2eSummary.skippedTests} skipped)`
          : `QA_TARGET=${target}: Vitest E2E exited without JSON report`,
        ...(ok ? {} : { errorMessage: `Vitest exited with code ${res.exitCode}` }),
      },
      e2eSummary,
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function runStageHygieneAudit({ repoRoot, runCmd, helpers, preExistingArtifacts, auditFn }) {
  const start = Date.now();
  try {
    const hygiene = await auditFn({ repoRoot, runCmd, helpers, preExistingArtifacts });
    const clean =
      hygiene.leftoverContainers.length === 0 && hygiene.leftoverObsidianProcesses.length === 0;
    const leakDesc = clean
      ? ""
      : `Leftover containers=[${hygiene.leftoverContainers.join(", ")}], Obsidian PIDs=[${hygiene.leftoverObsidianProcesses.map((p) => p.pid).join(", ")}]`;
    return {
      stage: {
        id: "post-run-hygiene",
        label: "Post-Run Hygiene & Safety Audit",
        status: clean ? "PASS" : "FAIL",
        durationMs: Date.now() - start,
        details: clean
          ? "0 leftover ocs-qa Docker containers, 0 leftover ocs-qa Obsidian processes"
          : "Detected leaked QA runtime processes or containers",
        ...(clean ? {} : { errorMessage: leakDesc }),
      },
      hygiene,
    };
  } catch (err) {
    return {
      stage: {
        id: "post-run-hygiene",
        label: "Post-Run Hygiene & Safety Audit",
        status: "FAIL",
        durationMs: Date.now() - start,
        details: "Hygiene inspection command failed",
        errorMessage: err instanceof Error ? err.message : String(err),
      },
      hygiene: { leftoverContainers: [], leftoverObsidianProcesses: [], failureArtifactPaths: [] },
    };
  }
}

function buildSkippedStage(id, label, reason) {
  return { id, label, status: "SKIPPED", durationMs: 0, details: reason };
}

export async function runReleaseGate(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? defaultRepoRoot);
  const reportDir = path.resolve(options.reportDir ?? path.join(repoRoot, "dist", "release"));
  const env = options.env ?? process.env;
  const runCmd = options.runCommand ?? defaultRunCommand;
  const inheritIo = options.inheritIo ?? true;
  const verifyArtifacts = options.verifyPackagedArtifacts ?? verifyReleaseArtifactFilesOnDisk;
  const auditFn = options.auditHygiene ?? defaultAuditHygiene;
  const helpers = await loadHarnessGateHelpers(repoRoot);

  const preExistingArtifacts = new Set(await listArtifactSubdirs(repoRoot));
  const gitSha = options.gitSha ?? (await resolveCurrentGitSha(repoRoot, runCmd));
  const timestamp = (options.now ?? new Date()).toISOString();

  let target = options.requireStaging ? "staging" : "local";
  let preflightError = null;
  try {
    target = helpers.resolveReleaseGateTarget({
      rawTarget: env.QA_TARGET,
      stagingUrl: env.QA_STAGING_URL,
      requireStaging: options.requireStaging === true,
    });
    if (target === "staging") {
      helpers.validateStagingGateCredentials(env, {
        allowInsecureLocalHttp: options.allowInsecureLocalHttp === true,
      });
    }
  } catch (err) {
    preflightError = err instanceof Error ? err.message : String(err);
  }

  const stages = [];
  let e2eSummary = null;

  if (preflightError !== null) {
    stages.push({
      id: "validate-pr",
      label: "Static & Unit/Miniflare Gate",
      status: "FAIL",
      durationMs: 0,
      details: "Release-gate preflight configuration check failed",
      errorMessage: preflightError,
    });
    stages.push(
      buildSkippedStage(
        "package-artifacts",
        "Release Artifact Integrity Gate",
        "Skipped due to preflight failure",
      ),
    );
    stages.push(
      buildSkippedStage(
        "e2e-dual-obsidian",
        "Cross-Platform Dual-Obsidian E2E Gate",
        "Skipped due to preflight failure",
      ),
    );
  } else {
    const s1 = await runStageValidatePr({ repoRoot, env, runCmd, inheritIo });
    stages.push(s1);
    if (s1.status !== "PASS") {
      stages.push(
        buildSkippedStage(
          "package-artifacts",
          "Release Artifact Integrity Gate",
          "Skipped due to validate-pr failure",
        ),
      );
      stages.push(
        buildSkippedStage(
          "e2e-dual-obsidian",
          "Cross-Platform Dual-Obsidian E2E Gate",
          "Skipped due to validate-pr failure",
        ),
      );
    } else {
      const s2 = await runStagePackageArtifacts({
        repoRoot,
        env,
        runCmd,
        verifyArtifacts,
        inheritIo,
      });
      stages.push(s2);
      if (s2.status !== "PASS") {
        stages.push(
          buildSkippedStage(
            "e2e-dual-obsidian",
            "Cross-Platform Dual-Obsidian E2E Gate",
            "Skipped due to package-artifacts failure",
          ),
        );
      } else {
        const s3 = await runStageDualObsidianE2e({
          repoRoot,
          env,
          target,
          runCmd,
          helpers,
          inheritIo,
        });
        stages.push(s3.stage);
        e2eSummary = s3.e2eSummary;
      }
    }
  }

  const { stage: s4, hygiene } = await runStageHygieneAudit({
    repoRoot,
    runCmd,
    helpers,
    preExistingArtifacts,
    auditFn,
  });
  stages.push(s4);

  const report = helpers.evaluateReleaseGateReport({
    gitSha,
    timestamp,
    target,
    stages,
    e2eSummary,
    hygiene,
  });
  const { jsonPath, markdownPath } = await helpers.writeReleaseGateReports(report, reportDir);
  const ok = report.overallAutomatedStatus === "PASS" && preflightError === null;
  return {
    ok,
    exitCode: ok ? 0 : 1,
    preflightError,
    report,
    jsonPath,
    markdownPath,
  };
}

export function parseReleaseGateCliArgs(argv) {
  const opts = { requireStaging: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--require-staging") {
      opts.requireStaging = true;
    } else if (arg === "--report-dir") {
      const val = argv[i + 1];
      if (!val) throw new Error("Missing value for --report-dir");
      opts.reportDir = val;
      i += 1;
    } else {
      throw new Error(`Unknown CLI argument "${arg}"`);
    }
  }
  return opts;
}

function isExecutedAsCliEntry() {
  if (!process.argv[1]) return false;
  try {
    const resolvedEntry = pathToFileURL(realpathSync(process.argv[1])).href;
    const resolvedMeta = pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href;
    return resolvedEntry === resolvedMeta;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isExecutedAsCliEntry()) {
  const cliOpts = parseReleaseGateCliArgs(process.argv.slice(2));
  const result = await runReleaseGate(cliOpts);
  const relJson = path.relative(defaultRepoRoot, result.jsonPath);
  const relMd = path.relative(defaultRepoRoot, result.markdownPath);
  if (result.preflightError) {
    console.error(`[qa-release-gate] Preflight error: ${result.preflightError}`);
  }
  console.log(
    `[qa-release-gate] Verdict: ${result.report.overallAutomatedStatus} (target=${result.report.target}, sha=${result.report.gitSha.slice(0, 12)})`,
  );
  console.log(`[qa-release-gate] Reports written: ${relJson}, ${relMd}`);
  if (!result.ok) {
    process.exit(result.exitCode);
  }
}
