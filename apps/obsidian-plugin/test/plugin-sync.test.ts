import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createPairingCode,
  encodeVaultMasterKey,
  generateVaultMasterKey,
  listDevices,
  revokeDevice,
  toArrayBufferBytes,
  utf8Decode,
  utf8Encode,
} from "@ocs/sync-core";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import type {
  App,
  DataAdapter,
  EventRef,
  ListedFiles,
  PluginManifest,
  Stat,
  TAbstractFile,
  Vault,
} from "obsidian";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildWorker } from "../../worker/scripts/build.mjs";
import manifest from "../manifest.json" with { type: "json" };
import ObsidianCloudSyncPlugin, {
  deriveVaultScopedSecretKeys,
  SECRET_KEY_DEVICE_ID,
  SECRET_KEY_DEVICE_TOKEN,
  SECRET_KEY_VAULT_MASTER_KEY,
  type WebSocketFactory,
} from "../src/main.js";
import type { Plugin as ShimPlugin } from "./shims/obsidian.js";

const WORKER_NAME = "obsidian-sync-worker";
const BOOTSTRAP_SECRET = "plugin-test-bootstrap-secret";

interface FakeVaultHarness {
  readonly app: App;
  readonly files: Map<string, { bytes: ArrayBuffer; mtime: number; ctime: number }>;
  readonly folders: Set<string>;
  putText(filePath: string, text: string): void;
  putBytes(filePath: string, bytes: Uint8Array): void;
  readText(filePath: string): string | null;
  readBytes(filePath: string): Uint8Array | null;
  emitCreate(filePath: string): void;
  emitRename(oldPath: string, newPath: string): void;
}

function createFakeObsidianVaultApp(): FakeVaultHarness {
  const files = new Map<string, { bytes: ArrayBuffer; mtime: number; ctime: number }>();
  const folders = new Set<string>([""]);
  type VaultCallback = (file: TAbstractFile, oldPath?: string) => unknown;
  const listeners = new Map<string, Set<VaultCallback>>();

  const ensureDirsInMap = (filePath: string) => {
    const parts = filePath.split("/");
    let cur = "";
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      if (!seg) continue;
      cur = cur ? `${cur}/${seg}` : seg;
      folders.add(cur);
    }
  };

  const adapter: Partial<DataAdapter> = {
    async exists(p: string): Promise<boolean> {
      return files.has(p) || folders.has(p);
    },
    async stat(p: string): Promise<Stat | null> {
      const f = files.get(p);
      if (f) return { type: "file", size: f.bytes.byteLength, mtime: f.mtime, ctime: f.ctime };
      if (folders.has(p)) return { type: "folder", size: 0, mtime: 1, ctime: 1 };
      return null;
    },
    async list(folder: string): Promise<ListedFiles> {
      const prefix = folder === "" ? "" : `${folder}/`;
      const outFiles: string[] = [];
      const outFolders = new Set<string>();
      for (const fp of files.keys()) {
        if (!fp.startsWith(prefix)) continue;
        const rest = fp.slice(prefix.length);
        if (!rest.includes("/")) outFiles.push(fp);
      }
      for (const fd of folders) {
        if (fd === "" || !fd.startsWith(prefix)) continue;
        const rest = fd.slice(prefix.length);
        if (rest.length > 0 && !rest.includes("/")) outFolders.add(fd);
      }
      return { files: outFiles.sort(), folders: [...outFolders].sort() };
    },
    async readBinary(p: string): Promise<ArrayBuffer> {
      const f = files.get(p);
      if (!f) throw new Error(`ENOENT: ${p}`);
      return f.bytes.slice(0);
    },
    async writeBinary(
      p: string,
      data: ArrayBuffer,
      opts?: { mtime?: number; ctime?: number },
    ): Promise<void> {
      ensureDirsInMap(p);
      const now = Date.now();
      files.set(p, {
        bytes: data.slice(0),
        mtime: opts?.mtime ?? now,
        ctime: opts?.ctime ?? now,
      });
    },
    async mkdir(p: string): Promise<void> {
      folders.add(p);
    },
    async remove(p: string): Promise<void> {
      files.delete(p);
    },
    async rename(oldP: string, newP: string): Promise<void> {
      const f = files.get(oldP);
      if (!f) throw new Error(`ENOENT: ${oldP}`);
      ensureDirsInMap(newP);
      files.delete(oldP);
      files.set(newP, f);
    },
  };

  const vault = {
    configDir: ".obsidian",
    adapter: adapter as DataAdapter,
    on(event: string, cb: VaultCallback): EventRef {
      const set = listeners.get(event) ?? new Set<VaultCallback>();
      set.add(cb);
      listeners.set(event, set);
      return { event, cb } as unknown as EventRef;
    },
    offref(ref: EventRef): void {
      const rec = ref as unknown as { event: string; cb: VaultCallback };
      listeners.get(rec.event)?.delete(rec.cb);
    },
  } as unknown as Vault;

  const emit = (event: string, file: TAbstractFile, oldPath?: string) => {
    for (const cb of listeners.get(event) ?? []) {
      cb(file, oldPath);
    }
  };

  return {
    app: { vault: vault as Vault } as unknown as App,
    files,
    folders,
    putText(filePath, text) {
      ensureDirsInMap(filePath);
      const encoded = utf8Encode(text);
      files.set(filePath, {
        bytes: encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength),
        mtime: Date.now(),
        ctime: Date.now(),
      });
    },
    putBytes(filePath, bytes) {
      ensureDirsInMap(filePath);
      const safe = toArrayBufferBytes(bytes);
      files.set(filePath, {
        bytes: safe.buffer.slice(safe.byteOffset, safe.byteOffset + safe.byteLength),
        mtime: Date.now(),
        ctime: Date.now(),
      });
    },
    readText(filePath) {
      const f = files.get(filePath);
      return f ? utf8Decode(new Uint8Array(f.bytes)) : null;
    },
    readBytes(filePath) {
      const f = files.get(filePath);
      return f ? new Uint8Array(f.bytes) : null;
    },
    emitCreate(filePath) {
      emit("create", { path: filePath } as TAbstractFile);
    },
    emitRename(oldPath, newPath) {
      emit("rename", { path: newPath } as TAbstractFile, oldPath);
    },
  };
}

async function waitForCondition(
  label: string | (() => string),
  predicate: () => boolean,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  const msg = typeof label === "function" ? label() : label;
  throw new Error(`Timed out waiting for condition: ${msg}`);
}

describe("cloudflare-vault-sync Wave 2A plugin integration (pairDevice, syncNow, binary adapter, WS & revocation)", () => {
  const pluginManifest: PluginManifest = manifest;
  let tempDir = "";
  let mf: Miniflare;
  let serverUrl = "";

  const wsEvents: string[] = [];
  const nodeWsFactory: WebSocketFactory = (url) => {
    const ws = new WebSocket(url);
    ws.addEventListener("open", () => wsEvents.push(`open:${url}`));
    ws.addEventListener("close", (ev) => wsEvents.push(`close:${ev.code}:${ev.reason}`));
    return ws;
  };

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "ocs-plugin-w2a-"));
    const { outfile } = await buildWorker({ distDir: tempDir });
    mf = new Miniflare({
      ...convertV4MiniflareOptions({
        name: WORKER_NAME,
        modules: true,
        modulesRoot: tempDir,
        scriptPath: outfile,
        compatibilityDate: "2025-04-01",
        host: "127.0.0.1",
        port: 0,
        bindings: { BOOTSTRAP_ENROLLMENT_SECRET: BOOTSTRAP_SECRET },
        durableObjects: {
          VAULT_COORDINATOR: { className: "VaultCoordinator", useSQLite: true },
        },
        r2Buckets: ["BLOBS"],
      }),
    });
    const readyUrl = await mf.ready;
    serverUrl = `http://127.0.0.1:${readyUrl.port}`;
  });

  afterAll(async () => {
    if (mf) await mf.dispose();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  it("pairs two plugin peers, syncs Markdown + binary attachments via adapter & live WS, and transitions to revoked on revocation", {
    timeout: 15_000,
  }, async () => {
    const vaultId = "vault-plugin-e2e";
    const sharedVmkEncoded = encodeVaultMasterKey(generateVaultMasterKey());

    const { pairingCode: codeA } = await createPairingCode({
      serverUrl,
      vaultId,
      authToken: BOOTSTRAP_SECRET,
    });

    const peerAVault = createFakeObsidianVaultApp();
    peerAVault.putText("Notes/Welcome.md", "# Welcome\nSynced from Peer A");
    // Slice view with non-zero byteOffset to verify exact ArrayBuffer slicing in adapter
    const backing = new Uint8Array([0xaa, 0xbb, 0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03, 0xcc]);
    const subView = backing.subarray(2, 9);
    await peerAVault.app.vault.adapter.writeBinary(
      "Assets/icon.png",
      subView.buffer.slice(subView.byteOffset, subView.byteOffset + subView.byteLength),
    );
    peerAVault.putText(".obsidian/plugins/cloudflare-vault-sync/data.json", '{"qaMode":true}');
    peerAVault.putText(".trash/Deleted.md", "ignored");

    const pluginA = new ObsidianCloudSyncPlugin(peerAVault.app, pluginManifest, {
      webSocketFactory: nodeWsFactory,
    });
    (pluginA as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId,
      deviceLabel: "macOS Peer A",
      qaMode: true,
    });
    await pluginA.onload();

    // Pair Peer A: uploads initial 2 files (ignoring .obsidian and .trash!) and connects WS
    const diagA = await pluginA.pairDevice({
      pairingCode: codeA,
      vaultMasterKeyBase64Url: sharedVmkEncoded,
    });
    expect(diagA.connectionState).toBe("ready");
    expect(diagA.syncState).toBe("idle");
    expect(diagA.enrolledDeviceId).toMatch(/^dev_/);
    expect(diagA.trackedFileCount).toBe(2);
    expect(diagA.lastSyncedSeq).toBe(2);
    await waitForCondition(
      "pluginA wsConnected",
      () => pluginA.getDiagnostics().wsConnected === true,
    );

    // Pre-seed Peer B via qaSecrets and verify onload() automatically connects WS + catches up!
    const scopedKeys = await deriveVaultScopedSecretKeys(vaultId);
    const tokenA = await pluginA.getSecretStore().getSecret(scopedKeys.deviceToken);
    expect(tokenA).toMatch(/^ocs_dev_/);
    const { pairingCode: codeB } = await createPairingCode({
      serverUrl,
      vaultId,
      authToken: tokenA!,
    });

    // Pair a device credential first to pre-seed Peer B's qaSecrets for onload() verification
    const tempPeerVault = createFakeObsidianVaultApp();
    const tempPlugin = new ObsidianCloudSyncPlugin(tempPeerVault.app, pluginManifest, {
      webSocketFactory: nodeWsFactory,
    });
    (tempPlugin as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId,
      deviceLabel: "Linux Peer B",
      qaMode: true,
    });
    await tempPlugin.onload();
    await tempPlugin.pairDevice({
      pairingCode: codeB,
      vaultMasterKeyBase64Url: sharedVmkEncoded,
    });
    const deviceBId = (await tempPlugin.getSecretStore().getSecret(scopedKeys.deviceId))!;
    const deviceBToken = (await tempPlugin.getSecretStore().getSecret(scopedKeys.deviceToken))!;
    tempPlugin.onunload();

    const peerBVault = createFakeObsidianVaultApp();
    const pluginB = new ObsidianCloudSyncPlugin(peerBVault.app, pluginManifest, {
      webSocketFactory: nodeWsFactory,
    });
    (pluginB as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId,
      deviceLabel: "Linux Peer B",
      qaMode: true,
      qaSecrets: {
        [SECRET_KEY_DEVICE_ID]: deviceBId,
        [SECRET_KEY_DEVICE_TOKEN]: deviceBToken,
        [SECRET_KEY_VAULT_MASTER_KEY]: sharedVmkEncoded,
      },
    });
    await pluginB.onload();

    await waitForCondition(
      "pluginB initial catch-up & wsConnected",
      () =>
        pluginB.getDiagnostics().lastSyncedSeq === 2 &&
        pluginB.getDiagnostics().wsConnected === true,
    );
    expect(peerBVault.readText("Notes/Welcome.md")).toBe("# Welcome\nSynced from Peer A");
    expect(peerBVault.readBytes("Assets/icon.png")).toEqual(new Uint8Array(subView));
    expect(peerBVault.files.has(".trash/Deleted.md")).toBe(false);

    // Live WebSocket push: Peer A creates Notes/Live.md and calls syncNow() -> Peer B receives automatically!
    peerAVault.putText("Notes/Live.md", "Pushed live over WebSocket!");
    const afterLivePush = await pluginA.syncNow();
    expect(afterLivePush.lastSyncedSeq).toBe(3);

    await waitForCondition(
      "pluginB live WS receive",
      () => peerBVault.readText("Notes/Live.md") === "Pushed live over WebSocket!",
    );
    expect(pluginB.getDiagnostics().lastSyncedSeq).toBe(3);

    // Revoke Peer B from Peer A -> Peer B's WS immediately closes (4403) and syncState becomes "revoked"!
    const revOut = await revokeDevice({
      serverUrl,
      vaultId,
      authToken: tokenA!,
      targetDeviceId: deviceBId,
    });

    const devicesAfterRevoke = await listDevices({
      serverUrl,
      vaultId,
      deviceToken: tokenA!,
    });

    await waitForCondition(
      () =>
        `pluginB revoked state (devices=${JSON.stringify(devicesAfterRevoke)}, revOut=${JSON.stringify(revOut)}, actual=${JSON.stringify(pluginB.getDiagnostics())}, wsEvents=${JSON.stringify(wsEvents)})`,
      () => pluginB.getDiagnostics().syncState === "revoked",
    );
    expect(pluginB.getDiagnostics().wsConnected).toBe(false);
    expect(pluginB.getDiagnostics().lastError).toBeTruthy();

    pluginA.onunload();
    pluginB.onunload();
  });

  it("generates a fresh 256-bit VaultMasterKey when omitted in pairDevice() and surfaces conflict state cleanly", async () => {
    const vaultId = "vault-plugin-vmk-conflict";
    const { pairingCode: code1 } = await createPairingCode({
      serverUrl,
      vaultId,
      authToken: BOOTSTRAP_SECRET,
    });
    const { pairingCode: code2 } = await createPairingCode({
      serverUrl,
      vaultId,
      authToken: BOOTSTRAP_SECRET,
    });

    const vault1 = createFakeObsidianVaultApp();
    vault1.putText("Doc.md", "Initial v1");
    const plugin1 = new ObsidianCloudSyncPlugin(vault1.app, pluginManifest, {
      webSocketFactory: nodeWsFactory,
    });
    (plugin1 as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId,
      deviceLabel: "Peer 1",
      qaMode: true,
    });
    await plugin1.onload();

    // Omit vaultMasterKeyBase64Url -> generates fresh 32-byte base64url VMK (43 chars)
    await plugin1.pairDevice({ pairingCode: code1 });
    const scopedKeys = await deriveVaultScopedSecretKeys(vaultId);
    const generatedVmk = await plugin1.getSecretStore().getSecret(scopedKeys.vaultMasterKey);
    expect(generatedVmk).toMatch(/^[A-Za-z0-9\-_]{43}$/);

    const vault2 = createFakeObsidianVaultApp();
    const plugin2 = new ObsidianCloudSyncPlugin(vault2.app, pluginManifest, {
      webSocketFactory: nodeWsFactory,
    });
    (plugin2 as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId,
      deviceLabel: "Peer 2",
      qaMode: true,
    });
    await plugin2.onload();
    await plugin2.pairDevice({
      pairingCode: code2,
      vaultMasterKeyBase64Url: generatedVmk!,
    });
    expect(vault2.readText("Doc.md")).toBe("Initial v1");

    // Create local divergent edit on Peer 2 while Peer 1 pushes v2 (close Peer 2 WS first to simulate offline divergence)
    plugin2.onunload();
    vault1.putText("Doc.md", "Peer 1 v2");
    await plugin1.syncNow();

    vault2.putText("Doc.md", "Peer 2 offline v2");
    await plugin2.onload();
    const convergedDiag = await plugin2.syncNow();
    expect(convergedDiag.syncState).toBe("idle");
    expect(convergedDiag.preservedConflictCount).toBe(1);
    expect(vault2.readText("Doc.md")).toBe("Peer 1 v2");
    const conflictCopyKey = [...vault2.files.keys()].find((k) => k.startsWith("Doc (Conflict "));
    expect(conflictCopyKey).toBeDefined();
    expect(vault2.readText(conflictCopyKey!)).toBe("Peer 2 offline v2");

    // Blocking path-policy conflict (illegal cross-platform character) surfaces syncState="conflict"
    vault2.putText("Bad:Name?.md", "Illegal path");
    const blockingConflictDiag = await plugin2.syncNow();
    expect(blockingConflictDiag.syncState).toBe("conflict");
    expect(blockingConflictDiag.lastError).toContain("illegal characters");
    vault2.files.delete("Bad:Name?.md");

    // Invalid pairing code sets error message WITHOUT falsely marking active session as "revoked"!
    await expect(
      plugin1.pairDevice({ pairingCode: "ocs_pair_invalid_typo_code" }),
    ).rejects.toThrow();
    expect(plugin1.getDiagnostics().syncState).not.toBe("revoked");

    // And on an unpaired plugin, invalid pairing code sets syncState="error" (not "revoked")
    const unpairedVault = createFakeObsidianVaultApp();
    const unpairedPlugin = new ObsidianCloudSyncPlugin(unpairedVault.app, pluginManifest, {
      webSocketFactory: nodeWsFactory,
    });
    (unpairedPlugin as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId,
      deviceLabel: "Unpaired",
      qaMode: true,
    });
    await unpairedPlugin.onload();
    await expect(
      unpairedPlugin.pairDevice({ pairingCode: "ocs_pair_invalid_typo_code" }),
    ).rejects.toThrow();
    expect(unpairedPlugin.getDiagnostics().syncState).toBe("error");
    unpairedPlugin.onunload();

    // Switching vaultId via updateSettings() tears down old WS session, blocks unpaired syncNow(),
    // and survives plugin reload without leaking the previous vault's stateStore or credentials!
    await plugin1.updateSettings({ vaultId: "vault-plugin-switched" });
    expect(plugin1.getDiagnostics().wsConnected).toBe(false);
    expect(plugin1.getDiagnostics().enrolledDeviceId).toBeNull();
    expect(plugin1.getDiagnostics().lastSyncedSeq).toBe(0);
    expect(plugin1.getDiagnostics().trackedFileCount).toBe(0);

    // syncNow() before re-pairing is a clean no-op (does not push old vault's credentials/files)
    const prePairDiag = await plugin1.syncNow();
    expect(prePairDiag.syncState).toBe("idle");
    expect(prePairDiag.enrolledDeviceId).toBeNull();

    // Simulate reload into the new unpaired vaultId before pairing
    plugin1.onunload();
    await plugin1.onload();
    expect(plugin1.getDiagnostics().enrolledDeviceId).toBeNull();
    expect(plugin1.getDiagnostics().lastSyncedSeq).toBe(0);

    vault1.files.clear();
    vault1.putText("FreshVault.md", "Fresh vault content");
    const { pairingCode: switchedCode } = await createPairingCode({
      serverUrl,
      vaultId: "vault-plugin-switched",
      authToken: BOOTSTRAP_SECRET,
    });
    const switchedDiag = await plugin1.pairDevice({ pairingCode: switchedCode });
    expect(switchedDiag.vaultId).toBe("vault-plugin-switched");
    expect(switchedDiag.lastSyncedSeq).toBe(1);
    expect(switchedDiag.trackedFileCount).toBe(1);
    expect(switchedDiag.syncState).toBe("idle");

    plugin1.onunload();
    plugin2.onunload();
  });
});
