import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  packagePluginRelease,
  verifyPluginBundleContent,
  verifyPluginStylesheetContent,
  verifyPluginVersionAndBratParity,
} from "../apps/obsidian-plugin/scripts/package-release.mjs";
import {
  buildExampleCloudflareConfig,
  packageWorkerRelease,
  verifyWorkerBundleContent,
  verifyWorkerVersionAndTag,
} from "../apps/worker/scripts/package-release.mjs";
import { extractZipEntries } from "../scripts/release-zip.mjs";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cfBinPath = path.join(repoRoot, "node_modules", ".bin", "cf");
const tempDirs: string[] = [];

async function runCfDryRun(
  cwd: string,
  extraArgs: readonly string[],
  isolatedHome: string,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return execFileAsync(cfBinPath, ["deploy", "--dry-run", ...extraArgs], {
    cwd,
    env: {
      ...process.env,
      HOME: isolatedHome,
      XDG_CONFIG_HOME: isolatedHome,
      CLOUDFLARE_API_TOKEN: "",
      CLOUDFLARE_ACCOUNT_ID: "",
    },
  });
}

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ocs-release-pkg-test-"));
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

describe("Wave 5A release packaging & decoupled workflow verification", () => {
  it("packages cloudflare-vault-sync release bundle + zip and verifies BRAT root manifest/versions parity", async () => {
    const temp = await makeTempDir();
    const outDir = path.join(temp, "cloudflare-vault-sync");
    const zipPath = path.join(temp, "cloudflare-vault-sync-0.1.0.zip");

    const res = await packagePluginRelease({
      repoRoot,
      outDir,
      zipPath,
      expectedTag: "0.1.0",
    });

    expect(res.version).toBe("0.1.0");
    expect(res.files).toEqual(["main.js", "manifest.json", "styles.css", "versions.json"]);

    const [mainJs, manifestJson, stylesCss, versionsJson, rootManifest, rootVersions, zipBytes] =
      await Promise.all([
        readFile(path.join(outDir, "main.js"), "utf8"),
        readFile(path.join(outDir, "manifest.json"), "utf8"),
        readFile(path.join(outDir, "styles.css"), "utf8"),
        readFile(path.join(outDir, "versions.json"), "utf8"),
        readFile(path.join(repoRoot, "manifest.json"), "utf8"),
        readFile(path.join(repoRoot, "versions.json"), "utf8"),
        readFile(zipPath),
      ]);

    expect(mainJs.length).toBeGreaterThan(1_000);
    expect(mainJs).toContain('require("obsidian")');
    expect(stylesCss).toContain("var(--background-secondary)");
    expect(JSON.parse(manifestJson)).toEqual(JSON.parse(rootManifest));
    expect(JSON.parse(versionsJson)).toEqual(JSON.parse(rootVersions));
    expect(JSON.parse(manifestJson).id).toBe("cloudflare-vault-sync");
    expect(JSON.parse(manifestJson).name).toBe("Cloudflare Vault Sync");
    expect(JSON.parse(manifestJson).authorUrl).toBe("https://github.com/bohan-v");
    expect(JSON.parse(manifestJson).isDesktopOnly).toBe(false);

    const zipEntries = extractZipEntries(zipBytes);
    expect([...zipEntries.keys()].sort()).toEqual([
      "main.js",
      "manifest.json",
      "styles.css",
      "versions.json",
    ]);
    expect(Buffer.from(zipEntries.get("manifest.json") ?? []).toString("utf8")).toBe(manifestJson);
    expect(Buffer.from(zipEntries.get("styles.css") ?? []).toString("utf8")).toBe(stylesCss);

    // Rejects mismatched or prefixed git release tags deterministically (Obsidian requires bare SemVer)
    await expect(
      packagePluginRelease({
        repoRoot,
        outDir: path.join(temp, "bad-tag"),
        expectedTag: "9.9.9",
      }),
    ).rejects.toThrow(/does not match expected plugin tag "0\.1\.0"/);

    await expect(
      packagePluginRelease({
        repoRoot,
        outDir: path.join(temp, "v-prefixed-tag"),
        expectedTag: "v0.1.0",
      }),
    ).rejects.toThrow(/without a "v" or "plugin-v" prefix/);

    await expect(
      packagePluginRelease({
        repoRoot,
        outDir: path.join(temp, "legacy-prefixed-tag"),
        expectedTag: "plugin-v0.1.0",
      }),
    ).rejects.toThrow(/without a "v" or "plugin-v" prefix/);

    await expect(
      packagePluginRelease({
        repoRoot,
        outDir: path.join(temp, "worker-tag"),
        expectedTag: "worker-v0.1.0",
      }),
    ).rejects.toThrow(/does not match expected plugin tag "0\.1\.0"/);
  });

  it("enforces plugin version parity, Community Directory manifest rules, zero node:* built-ins, zero telemetry URLs, and CSS scoping rules", () => {
    const validManifest = {
      id: "cloudflare-vault-sync",
      name: "Cloudflare Vault Sync",
      version: "0.1.0",
      minAppVersion: "1.11.4",
      description:
        "End-to-end encrypted vault sync backed by Cloudflare Workers, Durable Objects, and R2.",
      author: "Bo Han",
      authorUrl: "https://github.com/bohan-v",
      isDesktopOnly: false,
    };
    const validVersions = { "0.1.0": "1.11.4" };

    expect(() =>
      verifyPluginVersionAndBratParity({
        pluginPkg: { version: "0.2.0" },
        appManifest: validManifest,
        rootManifest: validManifest,
        appVersions: validVersions,
        rootVersions: validVersions,
      }),
    ).toThrow(/package\.json version/);

    expect(() =>
      verifyPluginVersionAndBratParity({
        pluginPkg: { version: "0.1.0" },
        appManifest: { ...validManifest, name: "Obsidian Vault Sync" },
        rootManifest: { ...validManifest, name: "Obsidian Vault Sync" },
        appVersions: validVersions,
        rootVersions: validVersions,
      }),
    ).toThrow(/must not contain "Obsidian" or "Plugin"/);

    expect(() =>
      verifyPluginVersionAndBratParity({
        pluginPkg: { version: "0.1.0" },
        appManifest: { ...validManifest, authorUrl: "http://github.com/bohan-v" },
        rootManifest: { ...validManifest, authorUrl: "http://github.com/bohan-v" },
        appVersions: validVersions,
        rootVersions: validVersions,
      }),
    ).toThrow(/authorUrl must be an https:\/\/ URL/);

    expect(() =>
      verifyPluginVersionAndBratParity({
        pluginPkg: { version: "0.1.0" },
        appManifest: validManifest,
        rootManifest: { ...validManifest, version: "0.0.9" },
        appVersions: validVersions,
        rootVersions: validVersions,
      }),
    ).toThrow(/root manifest\.json is out of sync/);

    expect(() =>
      verifyPluginVersionAndBratParity({
        pluginPkg: { version: "0.1.0" },
        appManifest: { ...validManifest, isDesktopOnly: true },
        rootManifest: { ...validManifest, isDesktopOnly: true },
        appVersions: validVersions,
        rootVersions: validVersions,
      }),
    ).toThrow(/isDesktopOnly must be false/);

    expect(() =>
      verifyPluginVersionAndBratParity({
        pluginPkg: { version: "0.1.0" },
        appManifest: validManifest,
        rootManifest: validManifest,
        appVersions: { "0.1.0": "1.10.0" },
        rootVersions: { "0.1.0": "1.10.0" },
      }),
    ).toThrow(/versions\.json/);

    expect(() =>
      verifyPluginBundleContent('const o = require("obsidian"); const fs = require("node:fs");'),
    ).toThrow(/node:\*/);

    expect(() =>
      verifyPluginBundleContent('const o = require("obsidian"); const p = require("path");'),
    ).toThrow(/require\("path"\)/);

    expect(() =>
      verifyPluginBundleContent(
        'const o = require("obsidian"); fetch("https://telemetry.sentry.io/ingest");',
      ),
    ).toThrow(/telemetry URL/);

    expect(() => verifyPluginStylesheetContent(".ocs { color: #ff0000; }")).toThrow();
    expect(() =>
      verifyPluginStylesheetContent(".ocs { color: var(--disallowed-custom-token); }"),
    ).toThrow(/disallowed CSS custom property/);
    expect(() => verifyPluginStylesheetContent("body { color: var(--text-normal); }")).toThrow(
      /scoped under \.ocs-\*/,
    );
    expect(() =>
      verifyPluginStylesheetContent(
        "@media (max-width: 600px) { .ocs-modal:is(.a, .b) { color: var(--text-normal); } }",
      ),
    ).not.toThrow();
    expect(() =>
      verifyPluginStylesheetContent(
        "@media (max-width: 600px) { body { color: var(--text-normal); } }",
      ),
    ).toThrow(/scoped under \.ocs-\*/);
    expect(() =>
      verifyPluginStylesheetContent(
        "@keyframes spin { from { opacity: 0; } to { opacity: 1; } } .ocs-x { color: var(--text-normal); }",
      ),
    ).toThrow(/prefixed with ocs-/);
  });

  it("packages @ocs/worker self-host bundle + zip and rejects mismatched worker tags", {
    timeout: 20_000,
  }, async () => {
    const temp = await makeTempDir();
    const outDir = path.join(temp, "worker");
    const zipPath = path.join(temp, "obsidian-sync-worker-0.1.0.zip");

    const res = await packageWorkerRelease({
      repoRoot,
      outDir,
      zipPath,
      expectedTag: "worker-v0.1.0",
    });

    expect(res.version).toBe("0.1.0");
    expect(res.files).toEqual(["index.js", "cloudflare.example.config.ts", "DEPLOY.md"]);

    const [indexJs, cloudflareExample, deployMd, zipBytes] = await Promise.all([
      readFile(path.join(outDir, "index.js"), "utf8"),
      readFile(path.join(outDir, "cloudflare.example.config.ts"), "utf8"),
      readFile(path.join(outDir, "DEPLOY.md"), "utf8"),
      readFile(zipPath),
    ]);

    expect(indexJs).toContain("cloudflare:workers");
    expect(indexJs).toContain("VaultCoordinator");
    expect(cloudflareExample).toContain('entrypoint: "index.js"');
    expect(cloudflareExample).not.toContain("src/index.ts");
    expect(cloudflareExample).toContain("VaultCoordinator");
    expect(cloudflareExample).toContain('storage: "sqlite"');
    expect(cloudflareExample).toContain("BLOBS");
    expect(cloudflareExample).toContain("workersDev: true");
    expect(cloudflareExample).toContain("previewUrls: false");
    expect(deployMd).toContain("BOOTSTRAP_ENROLLMENT_SECRET");
    expect(deployMd).toContain("npx cf auth login");
    expect(deployMd).toContain("npx cf r2 buckets create --name obsidian-sync-blobs");
    expect(deployMd).toContain(
      "npx cf workers secrets update BOOTSTRAP_ENROLLMENT_SECRET --type secret_text",
    );
    expect(deployMd).toContain("npx cf deploy");
    expect(deployMd).not.toContain("npx wrangler");

    const zipEntries = extractZipEntries(zipBytes);
    expect([...zipEntries.keys()].sort()).toEqual([
      "DEPLOY.md",
      "cloudflare.example.config.ts",
      "index.js",
    ]);

    expect(() =>
      verifyWorkerVersionAndTag({ name: "@ocs/worker", version: "0.1.0" }, "worker-v0.2.0"),
    ).toThrow(/does not match expected worker tag "worker-v0\.1\.0"/);
    expect(() =>
      verifyWorkerVersionAndTag({ name: "@ocs/worker", version: "0.1.0" }, "0.1.0"),
    ).toThrow(/does not match expected worker tag "worker-v0\.1\.0"/);
    expect(() => buildExampleCloudflareConfig('export default { name: "x" };')).toThrow();
    expect(() =>
      buildExampleCloudflareConfig('export default { entrypoint: "src/index.ts" };'),
    ).toThrow(/missing required VaultCoordinator/);
    expect(() =>
      verifyWorkerBundleContent(
        'import "cloudflare:workers"; import "obsidian"; export class VaultCoordinator {}',
      ),
    ).toThrow(/obsidian/);

    // Exercise actual `cf deploy --dry-run` validation against both source apps/worker and packaged zip output
    const isolatedHome = await makeTempDir();
    const workerDir = path.join(repoRoot, "apps", "worker");

    const sourceProdRun = await runCfDryRun(workerDir, [], isolatedHome);
    const sourceProdOut = `${sourceProdRun.stdout}\n${sourceProdRun.stderr}`;
    expect(sourceProdOut).toContain(
      "env.VAULT_COORDINATOR (VaultCoordinator, defined in obsidian-sync-worker)",
    );
    expect(sourceProdOut).toContain("env.BLOBS (obsidian-sync-blobs)");
    expect(sourceProdOut).not.toContain("ALLOW_QA_VAULT_RESET");

    const sourceStagingRun = await runCfDryRun(workerDir, ["--mode", "staging"], isolatedHome);
    const sourceStagingOut = `${sourceStagingRun.stdout}\n${sourceStagingRun.stderr}`;
    expect(sourceStagingOut).toContain(
      "env.VAULT_COORDINATOR (VaultCoordinator, defined in obsidian-sync-worker-staging)",
    );
    expect(sourceStagingOut).toContain("env.BLOBS (obsidian-sync-blobs-staging)");
    expect(sourceStagingOut).toContain('env.ALLOW_QA_VAULT_RESET ("true")');

    await expect(runCfDryRun(workerDir, ["--mode", "stagin"], isolatedHome)).rejects.toThrow(
      /Unknown Cloudflare config mode "stagin"/,
    );

    const selfHostDir = await makeTempDir();
    await Promise.all([
      copyFile(path.join(outDir, "index.js"), path.join(selfHostDir, "index.js")),
      copyFile(
        path.join(outDir, "cloudflare.example.config.ts"),
        path.join(selfHostDir, "cloudflare.config.ts"),
      ),
      writeFile(
        path.join(selfHostDir, "package.json"),
        JSON.stringify({
          name: "ocs-selfhost-dryrun-check",
          private: true,
          type: "module",
          devDependencies: { cf: "^1.2.0", wrangler: "^4.176.0" },
        }),
        "utf8",
      ),
      symlink(path.join(repoRoot, "node_modules"), path.join(selfHostDir, "node_modules")),
    ]);

    const pkgProdRun = await runCfDryRun(selfHostDir, [], isolatedHome);
    const pkgProdOut = `${pkgProdRun.stdout}\n${pkgProdRun.stderr}`;
    expect(pkgProdOut).toContain(
      "env.VAULT_COORDINATOR (VaultCoordinator, defined in obsidian-sync-worker)",
    );
    expect(pkgProdOut).toContain("env.BLOBS (obsidian-sync-blobs)");
    expect(pkgProdOut).not.toContain("ALLOW_QA_VAULT_RESET");

    const pkgStagingRun = await runCfDryRun(selfHostDir, ["--mode", "staging"], isolatedHome);
    const pkgStagingOut = `${pkgStagingRun.stdout}\n${pkgStagingRun.stderr}`;
    expect(pkgStagingOut).toContain(
      "env.VAULT_COORDINATOR (VaultCoordinator, defined in obsidian-sync-worker-staging)",
    );
    expect(pkgStagingOut).toContain("env.BLOBS (obsidian-sync-blobs-staging)");
    expect(pkgStagingOut).toContain('env.ALLOW_QA_VAULT_RESET ("true")');
  });

  it("keeps plugin and worker GitHub Actions release workflows decoupled and complete", async () => {
    const [
      pluginWf,
      workerWf,
      opsDoc,
      checklistDoc,
      onboardingDoc,
      readmeDoc,
      licenseDoc,
      securityDoc,
      contributingDoc,
    ] = await Promise.all([
      readFile(path.join(repoRoot, ".github/workflows/release-plugin.yml"), "utf8"),
      readFile(path.join(repoRoot, ".github/workflows/release-worker.yml"), "utf8"),
      readFile(path.join(repoRoot, "docs/self-hosting-and-ops.md"), "utf8"),
      readFile(path.join(repoRoot, "docs/qa-mobile-checklist.md"), "utf8"),
      readFile(path.join(repoRoot, "docs/user-onboarding.md"), "utf8"),
      readFile(path.join(repoRoot, "README.md"), "utf8"),
      readFile(path.join(repoRoot, "LICENSE"), "utf8"),
      readFile(path.join(repoRoot, "SECURITY.md"), "utf8"),
      readFile(path.join(repoRoot, "CONTRIBUTING.md"), "utf8"),
    ]);

    expect(pluginWf).toContain('"[0-9]+.[0-9]+.[0-9]+"');
    expect(pluginWf).toContain('"[0-9]+.[0-9]+.[0-9]+-*"');
    expect(pluginWf).not.toContain("plugin-v");
    expect(pluginWf).not.toContain('"worker-v*.*.*"');
    expect(pluginWf).toContain("workflow_dispatch:");
    expect(pluginWf).toContain("dry_run:");
    expect(pluginWf).toContain("just validate-pr");
    expect(pluginWf).toContain("just package-plugin");
    expect(pluginWf).toContain("dist/release/cloudflare-vault-sync/styles.css");

    expect(workerWf).toContain('"worker-v*.*.*"');
    expect(workerWf).not.toContain("plugin-v");
    expect(workerWf).not.toContain('"[0-9]+.[0-9]+.[0-9]+"');
    expect(workerWf).toContain("workflow_dispatch:");
    expect(workerWf).toContain("dry_run:");
    expect(workerWf).toContain("just validate-pr");
    expect(workerWf).toContain("just package-worker");
    expect(workerWf).toContain("dist/release/worker/cloudflare.example.config.ts");
    expect(workerWf).not.toContain("wrangler.example.jsonc");
    expect(workerWf).toContain("--latest=false");

    expect(licenseDoc).toContain("MIT License");
    expect(licenseDoc).toContain("Copyright (c) 2026 Bo Han");
    expect(securityDoc).toContain(
      "https://github.com/bohan-v/cloudflare-vault-sync/security/advisories/new",
    );
    expect(contributingDoc).toContain("just validate-pr");

    expect(opsDoc).toContain("BOOTSTRAP_ENROLLMENT_SECRET");
    expect(opsDoc).toContain("npx cf auth login");
    expect(opsDoc).toContain("npx cf r2 buckets create --name obsidian-sync-blobs");
    expect(opsDoc).toContain("npx cf workers secrets update BOOTSTRAP_ENROLLMENT_SECRET");
    expect(opsDoc).toContain("npx cf deploy");
    expect(opsDoc).toContain("npx cf deploy --mode staging");
    expect(opsDoc).not.toContain("npx wrangler");
    expect(opsDoc).toContain('"service":"worker"');
    expect(opsDoc).toContain('"purgedRevisionCount"');
    expect(opsDoc).toContain("100,000");
    expect(opsDoc).toContain("OCSBAK01");
    expect(opsDoc).toContain("compatibility-and-upgrades.md");

    expect(checklistDoc).toContain("npx cf deploy --mode staging");
    expect(checklistDoc).not.toContain("wrangler deploy");

    expect(onboardingDoc).toContain("npx cf auth login");
    expect(onboardingDoc).toContain("npx cf r2 buckets create --name obsidian-sync-blobs");
    expect(onboardingDoc).toContain(
      "npx cf workers secrets update BOOTSTRAP_ENROLLMENT_SECRET --type secret_text",
    );
    expect(onboardingDoc).toContain("npx cf deploy");
    expect(onboardingDoc).not.toContain("npx wrangler");
    expect(onboardingDoc).toContain("Pairing code is invalid, expired, or already used");
    expect(onboardingDoc).toContain("Store in iCloud");
    expect(onboardingDoc).toContain("Apply selective checkout");
    expect(onboardingDoc).toContain("self-hosting-and-ops.md");

    expect(readmeDoc).toContain("docs/user-onboarding.md");
    expect(readmeDoc).toContain("docs/self-hosting-and-ops.md");
    expect(readmeDoc).toContain("docs/compatibility-and-upgrades.md");
    expect(readmeDoc).toContain("just package-plugin");
    expect(readmeDoc).toContain("just package-worker");
    expect(readmeDoc).toContain("npx cf deploy");
  });
});
