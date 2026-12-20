import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type LinuxDockerObsidianPeer,
  type MacosObsidianPeer,
  restartLinuxDockerPeerOnExistingProfile,
  restartMacosPeerOnExistingProfile,
  SafetyFenceViolationError,
} from "../src/index.js";

describe("peer-crash-restart preconditions & personal-vault safety fence", () => {
  it("rejects Linux crash-restart when linuxVaultMode is container-ext4", async () => {
    const fakeLinuxPeer = {
      kind: "linux-docker",
      containerName: "ocs-qa-nonexistent-container-test",
      imageTag: "ocs-obsidian-qa-linux:1.15.1",
      linuxVaultMode: "container-ext4",
      deviceLabel: "Fake Linux Peer",
      cdpPort: 9222,
      userDataDir: "/tmp/qa/linux-user-data",
      vaultDir: "/tmp/qa/linux-vault",
    } as unknown as LinuxDockerObsidianPeer;

    await expect(
      restartLinuxDockerPeerOnExistingProfile({
        previousPeer: fakeLinuxPeer,
        runDir: "/tmp/qa",
      }),
    ).rejects.toThrow(/host-bind/);
  });

  it("rejects macOS crash-restart if previous PID is still alive or path touches personal Documents", async () => {
    const liveMacPeer = {
      kind: "macos",
      pid: process.pid,
      deviceLabel: "Live PID Peer",
      cdpPort: 9223,
      userDataDir: "/tmp/qa/macos-user-data",
      vaultDir: "/tmp/qa/macos-vault",
    } as unknown as MacosObsidianPeer;

    await expect(
      restartMacosPeerOnExistingProfile({
        previousPeer: liveMacPeer,
        runDir: "/tmp/qa",
      }),
    ).rejects.toThrow(/still alive/);

    const unsafeMacPeer = {
      kind: "macos",
      pid: 999_999_991,
      deviceLabel: "Unsafe Path Peer",
      cdpPort: 9223,
      userDataDir: path.join(os.homedir(), "Documents", "unsafe-profile"),
      vaultDir: path.join(os.homedir(), "Documents", "unsafe-vault"),
      obsidianBinaryPath: process.execPath,
    } as unknown as MacosObsidianPeer;

    await expect(
      restartMacosPeerOnExistingProfile({
        previousPeer: unsafeMacPeer,
        runDir: path.join(os.homedir(), "Documents"),
        obsidianBinaryPath: process.execPath,
      }),
    ).rejects.toThrow(SafetyFenceViolationError);
  });
});
