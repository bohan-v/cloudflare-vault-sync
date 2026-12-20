import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  packagePluginRelease,
  verifyPluginBundleContent,
  verifyPluginStylesheetContent,
  verifyPluginVersionAndBratParity,
} from "../apps/obsidian-plugin/scripts/package-release.mjs";
import {
  buildExampleWranglerConfig,
  packageWorkerRelease,
  verifyWorkerBundleContent,
  verifyWorkerVersionAndTag,
} from "../apps/worker/scripts/package-release.mjs";
import { extractZipEntries } from "../scripts/release-zip.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];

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
  it("packages obsidian-cloud-sync release bundle + zip and verifies BRAT root manifest/versions parity", async () => {
    const temp = await makeTempDir();
    const outDir = path.join(temp, "obsidian-cloud-sync");
    const zipPath = path.join(temp, "obsidian-cloud-sync-0.1.0.zip");

    const res = await packagePluginRelease({
      repoRoot,
      outDir,
      zipPath,
      expectedTag: "plugin-v0.1.0",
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

    // Rejects mismatched git release tags deterministically
    await expect(
      packagePluginRelease({
        repoRoot,
        outDir: path.join(temp, "bad-tag"),
        expectedTag: "plugin-v9.9.9",
      }),
    ).rejects.toThrow(/does not match expected plugin tag "plugin-v0\.1\.0"/);

    await expect(
      packagePluginRelease({
        repoRoot,
        outDir: path.join(temp, "worker-tag"),
        expectedTag: "worker-v0.1.0",
      }),
    ).rejects.toThrow(/does not match expected plugin tag "plugin-v0\.1\.0"/);
  });

  it("enforces plugin version parity, zero node:* built-ins, zero telemetry URLs, and CSS custom-property rules", () => {
    const validManifest = {
      id: "obsidian-cloud-sync",
      name: "Obsidian Cloud Sync",
      version: "0.1.0",
      minAppVersion: "1.11.4",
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
  });

  it("packages @ocs/worker self-host bundle + zip and rejects mismatched worker tags", async () => {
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
    expect(res.files).toEqual(["index.js", "wrangler.example.jsonc", "DEPLOY.md"]);

    const [indexJs, wranglerExample, deployMd, zipBytes] = await Promise.all([
      readFile(path.join(outDir, "index.js"), "utf8"),
      readFile(path.join(outDir, "wrangler.example.jsonc"), "utf8"),
      readFile(path.join(outDir, "DEPLOY.md"), "utf8"),
      readFile(zipPath),
    ]);

    expect(indexJs).toContain("cloudflare:workers");
    expect(indexJs).toContain("VaultCoordinator");
    expect(wranglerExample).toContain('"main": "index.js"');
    expect(wranglerExample).toContain('"new_sqlite_classes": ["VaultCoordinator"]');
    expect(wranglerExample).toContain('"binding": "BLOBS"');
    expect(deployMd).toContain("BOOTSTRAP_ENROLLMENT_SECRET");

    const zipEntries = extractZipEntries(zipBytes);
    expect([...zipEntries.keys()].sort()).toEqual([
      "DEPLOY.md",
      "index.js",
      "wrangler.example.jsonc",
    ]);

    expect(() =>
      verifyWorkerVersionAndTag({ name: "@ocs/worker", version: "0.1.0" }, "worker-v0.2.0"),
    ).toThrow(/does not match expected worker tag "worker-v0\.1\.0"/);
    expect(() =>
      verifyWorkerVersionAndTag({ name: "@ocs/worker", version: "0.1.0" }, "plugin-v0.1.0"),
    ).toThrow(/does not match expected worker tag "worker-v0\.1\.0"/);
    expect(() => buildExampleWranglerConfig('{"name":"x"}')).toThrow();
    expect(() =>
      verifyWorkerBundleContent(
        'import "cloudflare:workers"; import "obsidian"; export class VaultCoordinator {}',
      ),
    ).toThrow(/obsidian/);
  });

  it("keeps plugin and worker GitHub Actions release workflows decoupled and complete", async () => {
    const [pluginWf, workerWf, opsDoc, readmeDoc] = await Promise.all([
      readFile(path.join(repoRoot, ".github/workflows/release-plugin.yml"), "utf8"),
      readFile(path.join(repoRoot, ".github/workflows/release-worker.yml"), "utf8"),
      readFile(path.join(repoRoot, "docs/self-hosting-and-ops.md"), "utf8"),
      readFile(path.join(repoRoot, "README.md"), "utf8"),
    ]);

    expect(pluginWf).toContain('"plugin-v*.*.*"');
    expect(pluginWf).not.toContain('"worker-v*.*.*"');
    expect(pluginWf).toContain("workflow_dispatch:");
    expect(pluginWf).toContain("dry_run:");
    expect(pluginWf).toContain("just validate-pr");
    expect(pluginWf).toContain("just package-plugin");
    expect(pluginWf).toContain("dist/release/obsidian-cloud-sync/styles.css");

    expect(workerWf).toContain('"worker-v*.*.*"');
    expect(workerWf).not.toContain('"plugin-v*.*.*"');
    expect(workerWf).toContain("workflow_dispatch:");
    expect(workerWf).toContain("dry_run:");
    expect(workerWf).toContain("just validate-pr");
    expect(workerWf).toContain("just package-worker");
    expect(workerWf).toContain("dist/release/worker/wrangler.example.jsonc");
    expect(workerWf).toContain("--latest=false");

    expect(opsDoc).toContain("BOOTSTRAP_ENROLLMENT_SECRET");
    expect(opsDoc).toContain('"service":"worker"');
    expect(opsDoc).toContain('"purgedRevisionCount"');
    expect(opsDoc).toContain("100,000");
    expect(opsDoc).toContain("OCSBAK01");
    expect(opsDoc).toContain("compatibility-and-upgrades.md");

    expect(readmeDoc).toContain("docs/self-hosting-and-ops.md");
    expect(readmeDoc).toContain("docs/compatibility-and-upgrades.md");
    expect(readmeDoc).toContain("just package-plugin");
    expect(readmeDoc).toContain("just package-worker");
  });
});
