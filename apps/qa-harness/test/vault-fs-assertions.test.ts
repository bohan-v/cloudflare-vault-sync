import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearHostVaultUserFiles,
  doesHostVaultFileExist,
  listHostVaultFiles,
  readHostVaultText,
  removeHostVaultFile,
  renameHostVaultFile,
  SafetyFenceViolationError,
  sha256HexOfBytes,
  waitForHostVaultFileAbsent,
  waitForHostVaultFileBytes,
  writeHostVaultFile,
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

describe("vault-fs-assertions", () => {
  it("reads/writes/renames/clears host vault files safely while excluding .obsidian and .DS_Store", async () => {
    const vaultDir = await makeTempDir("ocs-vault-fs-");

    await writeHostVaultFile(vaultDir, ".obsidian/app.json", "{}");
    await writeHostVaultFile(vaultDir, ".DS_Store", "junk");
    await writeHostVaultFile(vaultDir, "Notes/Alpha.md", "Hello Alpha");
    await writeHostVaultFile(vaultDir, "Assets/raw.bin", new Uint8Array([1, 2, 3, 4]));

    expect(await listHostVaultFiles(vaultDir)).toEqual(["Assets/raw.bin", "Notes/Alpha.md"]);
    expect(await readHostVaultText(vaultDir, "Notes/Alpha.md")).toBe("Hello Alpha");

    await renameHostVaultFile(vaultDir, "Notes/Alpha.md", "Archive/Alpha-Moved.md");
    await waitForHostVaultFileAbsent(vaultDir, "Notes/Alpha.md", { timeoutMs: 1_000 });
    const movedBytes = await waitForHostVaultFileBytes(
      vaultDir,
      "Archive/Alpha-Moved.md",
      "Hello Alpha",
      { timeoutMs: 1_000 },
    );
    expect(await sha256HexOfBytes(movedBytes)).toHaveLength(64);

    await removeHostVaultFile(vaultDir, "Assets/raw.bin");
    expect(await doesHostVaultFileExist(vaultDir, "Assets/raw.bin")).toBe(false);

    // clearHostVaultUserFiles preserves .obsidian while removing user folders
    await clearHostVaultUserFiles(vaultDir);
    expect(await listHostVaultFiles(vaultDir)).toEqual([]);
    expect(await doesHostVaultFileExist(vaultDir, ".obsidian/app.json")).toBe(true);

    // Path traversal is rejected
    await expect(writeHostVaultFile(vaultDir, "../escape.md", "bad")).rejects.toThrow(RangeError);
    await expect(writeHostVaultFile(vaultDir, "/abs/path.md", "bad")).rejects.toThrow(RangeError);

    // Personal-vault safety fence rejects $HOME/Documents and $OBSIDIAN_VAULT_PATH
    const fakeHome = await makeTempDir("ocs-vault-fs-home-");
    const personalDocsVault = path.join(fakeHome, "Documents", "PersonalVault");
    const envVault = path.join(fakeHome, "CustomVault");
    await mkdir(personalDocsVault, { recursive: true });
    await mkdir(envVault, { recursive: true });

    await expect(
      writeHostVaultFile(personalDocsVault, "Note.md", "nope", { homeDir: fakeHome, hostEnv: {} }),
    ).rejects.toThrow(SafetyFenceViolationError);
    await expect(
      clearHostVaultUserFiles(envVault, {
        homeDir: fakeHome,
        hostEnv: { OBSIDIAN_VAULT_PATH: envVault },
      }),
    ).rejects.toThrow(SafetyFenceViolationError);
  });
});
