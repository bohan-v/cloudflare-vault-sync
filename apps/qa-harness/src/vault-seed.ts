import { createHash } from "node:crypto";
import { access, chmod, copyFile, mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SelectiveCheckoutPolicy } from "@ocs/sync-core";
import {
  assertSafeQaPath,
  canonicalizeTargetPath,
  type SafetyFenceContext,
} from "./safety-fence.js";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PLUGIN_ID = "cloudflare-vault-sync";

export interface SeededPluginConfig {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceLabel: string;
  readonly selectiveCheckout?: SelectiveCheckoutPolicy;
  readonly qaMode: true;
  readonly qaSecrets: Record<string, string>;
  readonly qaClientFormatVersion?: number;
}

export interface SeedObsidianPeerOptions extends SafetyFenceContext {
  readonly runDir: string;
  readonly userDataDir: string;
  readonly vaultDir: string;
  readonly vaultId: string;
  readonly deviceLabel: string;
  readonly serverUrl: string;
  readonly selectiveCheckout?: SelectiveCheckoutPolicy;
  readonly qaSecrets?: Record<string, string>;
  readonly qaClientFormatVersion?: number;
  readonly obsidianVaultPath?: string;
  readonly vaultEntryId?: string;
  readonly repoRoot?: string;
  readonly pluginDistDir?: string;
  readonly containerWritable?: boolean;
}

export interface SeededObsidianPeerPaths {
  readonly userDataDir: string;
  readonly vaultDir: string;
  readonly vaultEntryId: string;
  readonly obsidianJsonPath: string;
  readonly pluginDir: string;
  readonly pluginDataPath: string;
}

function deriveVaultEntryId(seedText: string, explicitId?: string): string {
  if (explicitId !== undefined) {
    if (!/^[0-9a-f]{16}$/.test(explicitId)) {
      throw new RangeError(`vaultEntryId must be 16 lowercase hex chars; got "${explicitId}"`);
    }
    return explicitId;
  }
  return createHash("sha256").update(seedText).digest("hex").slice(0, 16);
}

async function resolvePluginDistFiles(
  options: SeedObsidianPeerOptions,
): Promise<{ readonly manifestPath: string; readonly mainJsPath: string }> {
  const repoRoot = await canonicalizeTargetPath(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const distDir = options.pluginDistDir
    ? path.resolve(options.pluginDistDir)
    : path.join(repoRoot, "apps", "obsidian-plugin", "dist");
  const manifestPath = path.join(distDir, "manifest.json");
  const mainJsPath = path.join(distDir, "main.js");
  try {
    await access(manifestPath);
    await access(mainJsPath);
  } catch {
    throw new Error(
      `Obsidian plugin bundle missing at "${distDir}". Run "just build" before launching QA peers.`,
    );
  }
  return { manifestPath, mainJsPath };
}

async function makeTreeContainerWritable(targetDir: string): Promise<void> {
  await chmod(targetDir, 0o777);
  const entries = await readdir(targetDir, { withFileTypes: true });
  for (const entry of entries) {
    const childPath = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      await makeTreeContainerWritable(childPath);
    } else if (entry.isFile()) {
      await chmod(childPath, 0o666);
    }
  }
}

async function writeObsidianProfileConfigs(params: {
  readonly userDataDir: string;
  readonly vaultEntryId: string;
  readonly configuredVaultPath: string;
  readonly obsidianDir: string;
}): Promise<string> {
  const obsidianJsonPath = path.join(params.userDataDir, "obsidian.json");
  await writeFile(
    obsidianJsonPath,
    `${JSON.stringify(
      {
        vaults: {
          [params.vaultEntryId]: {
            path: params.configuredVaultPath,
            ts: Date.now(),
            open: true,
          },
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await writeFile(
    path.join(params.userDataDir, `${params.vaultEntryId}.json`),
    `${JSON.stringify({ x: 60, y: 60, width: 1024, height: 720, isMaximized: false }, null, 2)}\n`,
    "utf8",
  );
  await writeFile(path.join(params.obsidianDir, "app.json"), "{}\n", "utf8");
  await writeFile(
    path.join(params.obsidianDir, "community-plugins.json"),
    `${JSON.stringify([PLUGIN_ID], null, 2)}\n`,
    "utf8",
  );
  return obsidianJsonPath;
}

async function resolveConfiguredVaultPath(
  defaultVaultDir: string,
  options: SeedObsidianPeerOptions,
): Promise<string> {
  if (options.obsidianVaultPath === undefined) {
    return defaultVaultDir;
  }
  if (
    options.containerWritable === true &&
    /^\/qa\/[a-zA-Z0-9._/-]+$/.test(options.obsidianVaultPath)
  ) {
    return options.obsidianVaultPath;
  }
  return assertSafeQaPath(options.obsidianVaultPath, options);
}

function buildSeededPluginConfig(options: SeedObsidianPeerOptions): SeededPluginConfig {
  return {
    serverUrl: options.serverUrl,
    vaultId: options.vaultId,
    deviceLabel: options.deviceLabel,
    ...(options.selectiveCheckout !== undefined
      ? { selectiveCheckout: options.selectiveCheckout }
      : {}),
    qaMode: true,
    qaSecrets: { ...(options.qaSecrets ?? {}) },
    ...(options.qaClientFormatVersion !== undefined
      ? { qaClientFormatVersion: options.qaClientFormatVersion }
      : {}),
  };
}

export async function seedObsidianPeerEnvironment(
  options: SeedObsidianPeerOptions,
): Promise<SeededObsidianPeerPaths> {
  const safeUserDataPre = await assertSafeQaPath(options.userDataDir, options);
  const safeVaultPre = await assertSafeQaPath(options.vaultDir, options);
  const { manifestPath, mainJsPath } = await resolvePluginDistFiles(options);

  await mkdir(safeUserDataPre, { recursive: true, mode: 0o700 });
  await mkdir(safeVaultPre, { recursive: true, mode: 0o700 });

  const userDataDir = await assertSafeQaPath(safeUserDataPre, options);
  const vaultDir = await assertSafeQaPath(safeVaultPre, options);
  const configuredVaultPath = await resolveConfiguredVaultPath(vaultDir, options);
  const vaultEntryId = deriveVaultEntryId(vaultDir, options.vaultEntryId);

  const obsidianDirCandidate = path.join(vaultDir, ".obsidian");
  const pluginDirCandidate = path.join(obsidianDirCandidate, "plugins", PLUGIN_ID);
  await assertSafeQaPath(obsidianDirCandidate, options);
  await assertSafeQaPath(pluginDirCandidate, options);
  await mkdir(pluginDirCandidate, { recursive: true });
  const obsidianDir = await assertSafeQaPath(obsidianDirCandidate, options);
  const pluginDir = await assertSafeQaPath(pluginDirCandidate, options);

  const obsidianJsonPath = await writeObsidianProfileConfigs({
    userDataDir,
    vaultEntryId,
    configuredVaultPath,
    obsidianDir,
  });

  await copyFile(manifestPath, path.join(pluginDir, "manifest.json"));
  await copyFile(mainJsPath, path.join(pluginDir, "main.js"));

  const pluginData = buildSeededPluginConfig(options);
  const pluginDataPath = path.join(pluginDir, "data.json");
  await writeFile(pluginDataPath, `${JSON.stringify(pluginData, null, 2)}\n`, "utf8");

  if (options.containerWritable === true) {
    await makeTreeContainerWritable(userDataDir);
    await makeTreeContainerWritable(vaultDir);
  }

  return { userDataDir, vaultDir, vaultEntryId, obsidianJsonPath, pluginDir, pluginDataPath };
}
