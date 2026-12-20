import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  createPluginVnMinus1EsbuildPlugin,
  createWorkerVnMinus1EsbuildPlugin,
} from "./compat-vn-minus-1-transforms.js";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export const COMPAT_VERSION_TAGS = ["vN-1", "vN"] as const;
export type CompatVersionTag = (typeof COMPAT_VERSION_TAGS)[number];

export interface BuiltPluginCompatBundle {
  readonly versionTag: CompatVersionTag;
  readonly pluginVersion: string;
  readonly distDir: string;
  readonly mainJsPath: string;
  readonly manifestPath: string;
}

export interface BuiltWorkerCompatBundle {
  readonly versionTag: CompatVersionTag;
  readonly distDir: string;
  readonly outfile: string;
}

export interface CompatBundleSuite {
  readonly pluginVnMinus1: BuiltPluginCompatBundle;
  readonly pluginVn: BuiltPluginCompatBundle;
  readonly workerVnMinus1: BuiltWorkerCompatBundle;
  readonly workerVn: BuiltWorkerCompatBundle;
}

export async function buildCompatPluginBundle(options: {
  readonly versionTag: CompatVersionTag;
  readonly outDir: string;
  readonly repoRoot?: string;
}): Promise<BuiltPluginCompatBundle> {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const pluginAppDir = path.join(repoRoot, "apps", "obsidian-plugin");
  const distDir = path.resolve(options.outDir);
  const mainJsPath = path.join(distDir, "main.js");
  const manifestPath = path.join(distDir, "manifest.json");
  const pluginVersion = options.versionTag === "vN-1" ? "0.1.0" : "0.2.0";

  await mkdir(distDir, { recursive: true });
  await build({
    entryPoints: [path.join(pluginAppDir, "src", "main.ts")],
    outfile: mainJsPath,
    bundle: true,
    format: "cjs",
    platform: "browser",
    target: "es2022",
    external: ["obsidian"],
    conditions: ["source"],
    plugins: options.versionTag === "vN-1" ? [createPluginVnMinus1EsbuildPlugin()] : [],
    logLevel: "silent",
  });

  const baseManifest = JSON.parse(
    await readFile(path.join(pluginAppDir, "manifest.json"), "utf8"),
  ) as Record<string, unknown>;
  const nextManifest = { ...baseManifest, version: pluginVersion };
  await writeFile(manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`, "utf8");

  return {
    versionTag: options.versionTag,
    pluginVersion,
    distDir,
    mainJsPath,
    manifestPath,
  };
}

export async function buildCompatWorkerBundle(options: {
  readonly versionTag: CompatVersionTag;
  readonly outDir: string;
  readonly repoRoot?: string;
}): Promise<BuiltWorkerCompatBundle> {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const distDir = path.resolve(options.outDir);
  const outfile = path.join(distDir, "index.js");

  await mkdir(distDir, { recursive: true });
  await build({
    entryPoints: [path.join(repoRoot, "apps", "worker", "src", "index.ts")],
    outfile,
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    external: ["cloudflare:*"],
    conditions: ["source"],
    plugins: options.versionTag === "vN-1" ? [createWorkerVnMinus1EsbuildPlugin()] : [],
    logLevel: "silent",
  });

  return { versionTag: options.versionTag, distDir, outfile };
}

export async function buildCompatBundleSuite(options: {
  readonly workDir: string;
  readonly repoRoot?: string;
}): Promise<CompatBundleSuite> {
  const base = path.resolve(options.workDir);
  const rootOpt = options.repoRoot ? { repoRoot: options.repoRoot } : {};
  const [pluginVnMinus1, pluginVn, workerVnMinus1, workerVn] = await Promise.all([
    buildCompatPluginBundle({
      versionTag: "vN-1",
      outDir: path.join(base, "plugin-vn-minus-1"),
      ...rootOpt,
    }),
    buildCompatPluginBundle({
      versionTag: "vN",
      outDir: path.join(base, "plugin-vn"),
      ...rootOpt,
    }),
    buildCompatWorkerBundle({
      versionTag: "vN-1",
      outDir: path.join(base, "worker-vn-minus-1"),
      ...rootOpt,
    }),
    buildCompatWorkerBundle({
      versionTag: "vN",
      outDir: path.join(base, "worker-vn"),
      ...rootOpt,
    }),
  ]);
  return { pluginVnMinus1, pluginVn, workerVnMinus1, workerVn };
}
