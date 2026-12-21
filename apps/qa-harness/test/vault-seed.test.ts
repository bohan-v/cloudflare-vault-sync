import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createQaRunRoot,
  SafetyFenceViolationError,
  seedObsidianPeerEnvironment,
} from "../src/index.js";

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

describe("vault-seed", () => {
  it("seeds isolated obsidian.json, community-plugins.json, plugin bundle, and qaMode data.json", async () => {
    const fakeRepo = await makeTempDir("ocs-seed-repo-");
    const fakeHome = await makeTempDir("ocs-seed-home-");
    const pluginDist = path.join(fakeRepo, "apps", "obsidian-plugin", "dist");
    await mkdir(pluginDist, { recursive: true });
    await writeFile(
      path.join(pluginDist, "manifest.json"),
      JSON.stringify({ id: "cloudflare-vault-sync", version: "0.1.0" }),
      "utf8",
    );
    await writeFile(path.join(pluginDist, "main.js"), "module.exports = {};\n", "utf8");

    const runRoot = await createQaRunRoot({
      repoRoot: fakeRepo,
      homeDir: fakeHome,
      hostEnv: {},
      runId: "seed-test",
    });

    const seeded = await seedObsidianPeerEnvironment({
      runDir: runRoot.runDir,
      userDataDir: path.join(runRoot.runDir, "linux-user-data"),
      vaultDir: path.join(runRoot.runDir, "linux-vault"),
      obsidianVaultPath: "/qa/vault",
      vaultId: "vault-shared-01",
      deviceLabel: "Linux Peer",
      serverUrl: "http://host.docker.internal:8787",
      qaSecrets: { "pairing-token": "secret-123" },
      repoRoot: fakeRepo,
      homeDir: fakeHome,
      hostEnv: {},
      containerWritable: true,
    });

    expect(seeded.vaultEntryId).toMatch(/^[0-9a-f]{16}$/);

    const obsidianJson = JSON.parse(await readFile(seeded.obsidianJsonPath, "utf8")) as {
      vaults: Record<string, { path: string; open: boolean }>;
    };
    expect(obsidianJson.vaults[seeded.vaultEntryId]).toMatchObject({
      path: "/qa/vault",
      open: true,
    });

    const communityPlugins = JSON.parse(
      await readFile(path.join(seeded.vaultDir, ".obsidian", "community-plugins.json"), "utf8"),
    ) as unknown;
    expect(communityPlugins).toEqual(["cloudflare-vault-sync"]);

    const pluginData = JSON.parse(await readFile(seeded.pluginDataPath, "utf8")) as unknown;
    expect(pluginData).toEqual({
      serverUrl: "http://host.docker.internal:8787",
      vaultId: "vault-shared-01",
      deviceLabel: "Linux Peer",
      qaMode: true,
      qaSecrets: { "pairing-token": "secret-123" },
    });

    const dirStat = await stat(seeded.vaultDir);
    expect(dirStat.mode & 0o777).toBe(0o777);
  });

  it("refuses to seed directories outside the designated QA run root", async () => {
    const fakeRepo = await makeTempDir("ocs-seed-repo-");
    const fakeHome = await makeTempDir("ocs-seed-home-");
    const outside = await makeTempDir("ocs-seed-outside-");

    const runRoot = await createQaRunRoot({
      repoRoot: fakeRepo,
      homeDir: fakeHome,
      hostEnv: {},
      runId: "seed-fence",
    });

    await expect(
      seedObsidianPeerEnvironment({
        runDir: runRoot.runDir,
        userDataDir: path.join(outside, "user-data"),
        vaultDir: path.join(runRoot.runDir, "vault"),
        vaultId: "vault-1",
        deviceLabel: "Peer",
        serverUrl: "http://127.0.0.1:8787",
        repoRoot: fakeRepo,
        homeDir: fakeHome,
        hostEnv: {},
      }),
    ).rejects.toThrow(SafetyFenceViolationError);

    // Pre-existing symlinked .obsidian inside vaultDir is also rejected
    const pluginDist = path.join(fakeRepo, "apps", "obsidian-plugin", "dist");
    await mkdir(pluginDist, { recursive: true });
    await writeFile(path.join(pluginDist, "manifest.json"), "{}", "utf8");
    await writeFile(path.join(pluginDist, "main.js"), "", "utf8");

    const poisonedVault = path.join(runRoot.runDir, "poisoned-vault");
    await mkdir(poisonedVault, { recursive: true });
    await symlink(outside, path.join(poisonedVault, ".obsidian"));

    await expect(
      seedObsidianPeerEnvironment({
        runDir: runRoot.runDir,
        userDataDir: path.join(runRoot.runDir, "safe-user-data"),
        vaultDir: poisonedVault,
        vaultId: "vault-poisoned",
        deviceLabel: "Peer",
        serverUrl: "http://127.0.0.1:8787",
        repoRoot: fakeRepo,
        homeDir: fakeHome,
        hostEnv: {},
      }),
    ).rejects.toThrow(SafetyFenceViolationError);
  });
});
