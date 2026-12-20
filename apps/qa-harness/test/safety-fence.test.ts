import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertDirectObsidianLaunch,
  assertSafeQaPath,
  auditMacosProcessOpenFiles,
  createQaRunRoot,
  createSanitizedQaEnv,
  parseLsofPaths,
  SafetyFenceViolationError,
  spawnMacosObsidianProcess,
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

describe("safety-fence", () => {
  it("creates disposable run roots strictly inside <repoRoot>/.qa-runs/run-<id>", async () => {
    const fakeRepo = await makeTempDir("ocs-fence-repo-");
    const fakeHome = await makeTempDir("ocs-fence-home-");

    const runRoot = await createQaRunRoot({
      repoRoot: fakeRepo,
      homeDir: fakeHome,
      hostEnv: {},
      runId: "unit-001",
    });

    expect(path.basename(runRoot.qaRunsDir)).toBe(".qa-runs");
    expect(path.basename(runRoot.runDir)).toBe("run-unit-001");

    const safeVault = await assertSafeQaPath(path.join(runRoot.runDir, "macos-vault"), {
      runDir: runRoot.runDir,
      homeDir: fakeHome,
      hostEnv: {},
    });
    expect(safeVault).toBe(path.join(runRoot.runDir, "macos-vault"));
  });

  it("rejects paths escaping the QA run root or overlapping personal Obsidian/Documents paths", async () => {
    const fakeRepo = await makeTempDir("ocs-fence-repo-");
    const fakeHome = await makeTempDir("ocs-fence-home-");
    const envVaultDir = path.join(fakeHome, "CustomPersonalVault");
    await mkdir(path.join(fakeHome, "Documents"), { recursive: true });
    await mkdir(path.join(fakeHome, "Library", "Application Support", "obsidian"), {
      recursive: true,
    });
    await mkdir(path.join(fakeHome, ".config", "obsidian"), { recursive: true });
    await mkdir(envVaultDir, { recursive: true });

    const runRoot = await createQaRunRoot({
      repoRoot: fakeRepo,
      homeDir: fakeHome,
      hostEnv: { OBSIDIAN_VAULT_PATH: envVaultDir },
      runId: "unit-002",
    });

    const fenceOptions = {
      runDir: runRoot.runDir,
      homeDir: fakeHome,
      hostEnv: { OBSIDIAN_VAULT_PATH: envVaultDir },
    };

    await expect(
      assertSafeQaPath(path.join(runRoot.runDir, "..", "escaped"), fenceOptions),
    ).rejects.toThrow(SafetyFenceViolationError);

    await expect(
      assertSafeQaPath(path.join(fakeHome, "Documents", "Notes"), fenceOptions),
    ).rejects.toThrow(SafetyFenceViolationError);

    await expect(
      assertSafeQaPath(
        path.join(fakeHome, "Library", "Application Support", "obsidian", "obsidian.json"),
        fenceOptions,
      ),
    ).rejects.toThrow(SafetyFenceViolationError);

    await expect(
      assertSafeQaPath(path.join(fakeHome, ".config", "obsidian"), fenceOptions),
    ).rejects.toThrow(SafetyFenceViolationError);

    await expect(
      assertSafeQaPath(path.join(envVaultDir, "daily.md"), fenceOptions),
    ).rejects.toThrow(SafetyFenceViolationError);

    // Also reject creating a QA run root inside $HOME/Documents
    await expect(
      createQaRunRoot({
        repoRoot: path.join(fakeHome, "Documents", "repo-inside-docs"),
        homeDir: fakeHome,
        hostEnv: {},
      }),
    ).rejects.toThrow(SafetyFenceViolationError);
  });

  it("rejects both real and dangling symlink escapes pointing outside runDir or into $HOME/Documents", async () => {
    const fakeRepo = await makeTempDir("ocs-fence-repo-");
    const fakeHome = await makeTempDir("ocs-fence-home-");
    const outsideDir = await makeTempDir("ocs-fence-outside-");
    await mkdir(path.join(fakeHome, "Documents"), { recursive: true });

    const runRoot = await createQaRunRoot({
      repoRoot: fakeRepo,
      homeDir: fakeHome,
      hostEnv: {},
      runId: "unit-symlink",
    });

    const realEscapeLink = path.join(runRoot.runDir, "real-escape-link");
    await symlink(outsideDir, realEscapeLink);

    await expect(
      assertSafeQaPath(path.join(realEscapeLink, "vault"), {
        runDir: runRoot.runDir,
        homeDir: fakeHome,
        hostEnv: {},
      }),
    ).rejects.toThrow(SafetyFenceViolationError);

    const danglingDocsLink = path.join(runRoot.runDir, "dangling-docs-link");
    await symlink(path.join(fakeHome, "Documents", "nonexistent-personal-vault"), danglingDocsLink);

    await expect(
      assertSafeQaPath(danglingDocsLink, {
        runDir: runRoot.runDir,
        homeDir: fakeHome,
        hostEnv: {},
      }),
    ).rejects.toThrow(SafetyFenceViolationError);
  });

  it("strips OBSIDIAN_VAULT_PATH from child env and blocks open/osascript/obsidian:// launchers", () => {
    const sanitized = createSanitizedQaEnv({
      PATH: "/usr/bin:/bin",
      OBSIDIAN_VAULT_PATH: "/Users/someone/Documents/PersonalVault",
      HOME: "/Users/someone",
    });
    expect(sanitized.OBSIDIAN_VAULT_PATH).toBeUndefined();
    expect(sanitized.OCS_QA_MODE).toBe("1");
    expect(sanitized.PATH).toBe("/usr/bin:/bin");

    expect(() => assertDirectObsidianLaunch("/usr/bin/open", ["-a", "Obsidian"])).toThrow(
      SafetyFenceViolationError,
    );
    expect(() => assertDirectObsidianLaunch("osascript", ["-e", "tell app"])).toThrow(
      SafetyFenceViolationError,
    );
    expect(() =>
      assertDirectObsidianLaunch("/Applications/Obsidian.app/Contents/MacOS/Obsidian", [
        "obsidian://open?vault=personal",
      ]),
    ).toThrow(SafetyFenceViolationError);
  });

  it("audits lsof -Fn records and SIGKILLs all QA PIDs on any personal-FD match or empty live audit", async () => {
    const fakeHome = await makeTempDir("ocs-lsof-home-");
    const customVault = path.join(fakeHome, "MyObsidianVault");

    expect(
      parseLsofPaths(
        [
          "p4200",
          "fcwd",
          "n/private/tmp/qa/run-1",
          "f3",
          "n->0x123456",
          "f4",
          "n127.0.0.1:9222",
          "f5",
          "n/Applications/Obsidian.app/Contents/MacOS/Obsidian",
        ].join("\n"),
      ),
    ).toEqual(["/private/tmp/qa/run-1", "/Applications/Obsidian.app/Contents/MacOS/Obsidian"]);

    // Clean audit passes without killing PIDs
    const killedClean: number[] = [];
    const cleanPaths = await auditMacosProcessOpenFiles({
      pid: 4200,
      homeDir: fakeHome,
      hostEnv: { OBSIDIAN_VAULT_PATH: customVault },
      listChildPids: async () => [4201, 4202],
      checkAlive: () => true,
      killPids: (pids) => killedClean.push(...pids),
      runLsof: async () => ({
        exitCode: 0,
        stdout:
          "p4200\nfcwd\nn/\nn/Applications/Obsidian.app/Contents/MacOS/Obsidian\np4201\nn/tmp/qa-run/vault\n",
        stderr: "",
      }),
    });
    expect(cleanPaths).toHaveLength(3);
    expect(killedClean).toEqual([]);

    // Personal Application Support/obsidian FD triggers immediate SIGKILL of helper + main PIDs
    const killedAppSupport: number[] = [];
    await expect(
      auditMacosProcessOpenFiles({
        pid: 5100,
        homeDir: fakeHome,
        hostEnv: {},
        listChildPids: async () => [5101, 5102],
        checkAlive: () => true,
        killPids: (pids) => killedAppSupport.push(...pids),
        runLsof: async () => ({
          exitCode: 0,
          stdout: [
            "p5100",
            "n/Applications/Obsidian.app/Contents/MacOS/Obsidian",
            "p5102",
            `n${path.join(fakeHome, "Library", "Application Support", "obsidian", "obsidian.json")}`,
          ].join("\n"),
          stderr: "",
        }),
      }),
    ).rejects.toThrow(SafetyFenceViolationError);
    expect(killedAppSupport).toEqual([5101, 5102, 5100]);

    // OBSIDIAN_VAULT_PATH FD also triggers immediate SIGKILL
    const killedEnvVault: number[] = [];
    await expect(
      auditMacosProcessOpenFiles({
        pid: 6100,
        homeDir: fakeHome,
        hostEnv: { OBSIDIAN_VAULT_PATH: customVault },
        listChildPids: async () => [6101],
        checkAlive: () => true,
        killPids: (pids) => killedEnvVault.push(...pids),
        runLsof: async () => ({
          exitCode: 0,
          stdout: `p6101\nn${path.join(customVault, "secret-note.md")}\n`,
          stderr: "",
        }),
      }),
    ).rejects.toThrow(SafetyFenceViolationError);
    expect(killedEnvVault).toEqual([6101, 6100]);

    // Empty lsof output while main PID is alive fails closed
    const killedEmpty: number[] = [];
    await expect(
      auditMacosProcessOpenFiles({
        pid: 7100,
        homeDir: fakeHome,
        hostEnv: {},
        listChildPids: async () => [],
        checkAlive: () => true,
        killPids: (pids) => killedEmpty.push(...pids),
        runLsof: async () => ({ exitCode: 1, stdout: "", stderr: "lsof failed" }),
      }),
    ).rejects.toThrow(SafetyFenceViolationError);
    expect(killedEmpty).toEqual([7100]);
  });

  it("handles spawn failures without unhandled ChildProcess error events", async () => {
    await expect(
      spawnMacosObsidianProcess("/nonexistent/path/to/ObsidianBinary", ["--no-first-run"], {}),
    ).rejects.toThrow(/Failed to spawn macOS Obsidian/);
  });
});
