import "fake-indexeddb/auto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  BACKUP_ARCHIVE_MAGIC,
  createPairingCode,
  encodeVaultMasterKey,
  generateVaultMasterKey,
  type HttpTransport,
  utf8Decode,
  utf8Encode,
} from "@ocs/sync-core";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import type { App, DataAdapter, ListedFiles, PluginManifest, Stat, Vault } from "obsidian";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildWorker } from "../../worker/scripts/build.mjs";
import manifest from "../manifest.json" with { type: "json" };
import ObsidianCloudSyncPlugin, {
  buildVaultStateDbName,
  deriveVaultScopedSecretKeys,
  IndexedDbSyncStateStore,
  isIndexedDbAvailable,
  SECRET_KEY_DEVICE_ID,
  SECRET_KEY_DEVICE_TOKEN,
  SECRET_KEY_VAULT_MASTER_KEY,
  type WebSocketFactory,
} from "../src/main.js";
import type { Plugin as ShimPlugin } from "./shims/obsidian.js";

const WORKER_NAME = "obsidian-sync-worker";
const BOOTSTRAP_SECRET = "plugin-w3a-idb-secret";

function createScopedObsidianApp(basePath: string) {
  const files = new Map<string, { bytes: ArrayBuffer; mtime: number; ctime: number }>();
  const folders = new Set<string>([""]);
  const ensureDirs = (filePath: string) => {
    const parts = filePath.split("/");
    let cur = "";
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      if (!seg) continue;
      cur = cur ? `${cur}/${seg}` : seg;
      folders.add(cur);
    }
  };
  const adapter = {
    getBasePath: () => basePath,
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
      ensureDirs(p);
      const now = Date.now();
      files.set(p, { bytes: data.slice(0), mtime: opts?.mtime ?? now, ctime: opts?.ctime ?? now });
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
      ensureDirs(newP);
      files.delete(oldP);
      files.set(newP, f);
    },
  };
  const vault = {
    configDir: ".obsidian",
    adapter: adapter as unknown as DataAdapter,
    on: () => ({}),
    offref: () => undefined,
  } as unknown as Vault;

  return {
    app: { vault } as unknown as App,
    files,
    putText(filePath: string, text: string) {
      ensureDirs(filePath);
      const enc = utf8Encode(text);
      files.set(filePath, {
        bytes: enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength),
        mtime: Date.now(),
        ctime: Date.now(),
      });
    },
    readText(filePath: string): string | null {
      const f = files.get(filePath);
      return f ? utf8Decode(new Uint8Array(f.bytes)) : null;
    },
  };
}

describe("cloudflare-vault-sync Wave 3A IndexedDB state store, offline journal, bulk-delete & recovery", () => {
  const pluginManifest: PluginManifest = manifest;
  let tempDir = "";
  let mf: Miniflare;
  let serverUrl = "";
  const noopWsFactory: WebSocketFactory = () => ({
    addEventListener: () => undefined,
    send: () => undefined,
    close: () => undefined,
  });

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "ocs-plugin-w3a-"));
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
    const ready = await mf.ready;
    serverUrl = `http://127.0.0.1:${ready.port}`;
  });

  afterAll(async () => {
    if (mf) await mf.dispose();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  it("persists SyncStateSnapshot + journal entries across IndexedDbSyncStateStore re-instantiation and isolates vaults on shared app://obsidian.md origin", async () => {
    expect(isIndexedDbAvailable()).toBe(true);
    expect(buildVaultStateDbName("/vaults/a", "vault-shared")).not.toBe(
      buildVaultStateDbName("/vaults/b", "vault-shared"),
    );

    const storeA1 = new IndexedDbSyncStateStore({
      vaultBaseKey: "/electron/profile/vault-alpha",
      vaultId: "vault-same-id",
    });
    const storeB1 = new IndexedDbSyncStateStore({
      vaultBaseKey: "/electron/profile/vault-beta",
      vaultId: "vault-same-id",
    });

    await storeA1.save({
      vaultId: "vault-same-id",
      lastSyncedSeq: 42,
      filesByPath: {},
      fileRevsById: { file_1: 3 },
      pendingJournalEntries: [
        {
          opId: "op_1",
          idempotencyKey: "idem_1",
          fileId: "file_1",
          op: "upsert",
          path: "Alpha.md",
          expectedBaseRev: 3,
          plainSha256: "a".repeat(64),
          plainSize: 12,
          enqueuedAt: 1000,
          attemptCount: 1,
        },
      ],
      preservedConflictCount: 2,
    });
    await storeB1.save({
      vaultId: "vault-same-id",
      lastSyncedSeq: 7,
      filesByPath: {},
      fileRevsById: { file_9: 1 },
      pendingJournalEntries: [],
      preservedConflictCount: 0,
    });

    storeA1.close();
    storeB1.close();

    // Re-instantiate fresh stores -> verify durable persistence & zero cross-vault collision!
    const storeA2 = new IndexedDbSyncStateStore({
      vaultBaseKey: "/electron/profile/vault-alpha",
      vaultId: "vault-same-id",
    });
    const storeB2 = new IndexedDbSyncStateStore({
      vaultBaseKey: "/electron/profile/vault-beta",
      vaultId: "vault-same-id",
    });

    const loadedA = await storeA2.load();
    const loadedB = await storeB2.load();
    expect(loadedA.lastSyncedSeq).toBe(42);
    expect(loadedA.pendingJournalEntries).toHaveLength(1);
    expect(loadedA.pendingJournalEntries?.[0]?.idempotencyKey).toBe("idem_1");
    expect(loadedA.preservedConflictCount).toBe(2);

    expect(loadedB.lastSyncedSeq).toBe(7);
    expect(loadedB.pendingJournalEntries).toHaveLength(0);
    expect(loadedB.preservedConflictCount).toBe(0);

    storeA2.close();
    storeB2.close();
  });

  it("persists offline journal across plugin restart, gates bulk deletes, restores history/soft-deletes, and restores backups offline", async () => {
    const vaultId = "vault-plugin-w3a-full";
    const sharedVmk = encodeVaultMasterKey(generateVaultMasterKey());
    const { pairingCode } = await createPairingCode({
      serverUrl,
      vaultId,
      authToken: BOOTSTRAP_SECRET,
    });

    let networkOffline = false;
    const switchableTransport: HttpTransport = async (url, init) => {
      if (networkOffline) {
        throw new TypeError("fetch failed: simulated offline disconnect");
      }
      const res = await fetch(url, {
        method: init?.method ?? "GET",
        ...(init?.headers ? { headers: init.headers } : {}),
        ...(init?.body !== undefined ? { body: init.body } : {}),
        ...(init?.signal ? { signal: init.signal } : {}),
      });
      return {
        status: res.status,
        ok: res.ok,
        headers: res.headers,
        json: () => res.json(),
        text: () => res.text(),
        arrayBuffer: () => res.arrayBuffer(),
      };
    };

    const vaultEnv = createScopedObsidianApp("/tmp/qa-idb-plugin-vault-1");
    vaultEnv.putText("Notes/One.md", "One v1");
    vaultEnv.putText("Notes/Two.md", "Two v1");
    vaultEnv.putText("Notes/Three.md", "Three v1");

    const plugin1 = new ObsidianCloudSyncPlugin(vaultEnv.app, pluginManifest, {
      transport: switchableTransport,
      webSocketFactory: noopWsFactory,
    });
    (plugin1 as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId,
      deviceLabel: "Mac IDB Peer",
      qaMode: true,
    });
    await plugin1.onload();
    const pairedDiag = await plugin1.pairDevice({
      pairingCode,
      vaultMasterKeyBase64Url: sharedVmk,
    });
    expect(pairedDiag.trackedFileCount).toBe(3);

    const scopedKeys = await deriveVaultScopedSecretKeys(vaultId);
    const savedDeviceId = (await plugin1.getSecretStore().getSecret(scopedKeys.deviceId))!;
    const savedDeviceToken = (await plugin1.getSecretStore().getSecret(scopedKeys.deviceToken))!;

    // 1. Go offline -> edit Notes/One.md -> syncNow() surfaces syncState="offline" and journalDepth=1!
    networkOffline = true;
    vaultEnv.putText("Notes/One.md", "One v2 edited offline");
    const offlineDiag = await plugin1.syncNow();
    expect(offlineDiag.syncState).toBe("offline");
    expect(offlineDiag.journalDepth).toBe(1);

    // Simulate Obsidian restart while still offline -> IndexedDB restores journalDepth=1 on load!
    plugin1.onunload();

    const pluginRestarted = new ObsidianCloudSyncPlugin(vaultEnv.app, pluginManifest, {
      transport: switchableTransport,
      webSocketFactory: noopWsFactory,
    });
    (pluginRestarted as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId,
      deviceLabel: "Mac IDB Peer",
      qaMode: true,
      qaSecrets: {
        [SECRET_KEY_DEVICE_ID]: savedDeviceId,
        [SECRET_KEY_DEVICE_TOKEN]: savedDeviceToken,
        [SECRET_KEY_VAULT_MASTER_KEY]: sharedVmk,
      },
    });
    await pluginRestarted.onload();
    expect(pluginRestarted.getDiagnostics().journalDepth).toBe(1);

    // Restore connectivity -> replays persisted journal and recovers to "idle" & journalDepth=0!
    networkOffline = false;
    const recoveredDiag = await pluginRestarted.syncNow();
    expect(recoveredDiag.syncState).toBe("idle");
    expect(recoveredDiag.journalDepth).toBe(0);
    expect(recoveredDiag.lastSyncedSeq).toBe(4);

    // 2. Configure bulk-delete threshold (minFiles: 2, minFraction: 0.5) -> delete 2 of 3 files -> pauses!
    pluginRestarted.configureBulkDeleteThreshold({ minFiles: 2, minFraction: 0.5 });
    vaultEnv.files.delete("Notes/Two.md");
    vaultEnv.files.delete("Notes/Three.md");

    const pausedDiag = await pluginRestarted.syncNow();
    expect(pausedDiag.syncState).toBe("bulk_delete_paused");
    expect(pausedDiag.pendingBulkDeleteCount).toBe(2);

    const approvedDiag = await pluginRestarted.approvePendingBulkDelete();
    expect(approvedDiag.syncState).toBe("idle");
    expect(approvedDiag.pendingBulkDeleteCount).toBe(0);
    expect(approvedDiag.trackedFileCount).toBe(1);

    // 3. Version history & soft-delete restore via plugin methods
    const oneHistory = await pluginRestarted.listFileHistory("Notes/One.md");
    expect(oneHistory.map((h) => h.fileRev)).toEqual([2, 1]);

    const deletedList = await pluginRestarted.listDeletedFiles();
    expect(deletedList.map((d) => d.normalizedPath).sort()).toEqual([
      "Notes/Three.md",
      "Notes/Two.md",
    ]);

    // listFileHistory also discovers soft-deleted Notes/Two.md!
    const twoHistory = await pluginRestarted.listFileHistory("Notes/Two.md");
    expect(twoHistory).toHaveLength(2);

    // Restore Notes/One.md back to rev 1 AND restore soft-deleted Notes/Two.md!
    await pluginRestarted.restoreRevision({
      fileId: oneHistory[0]!.fileId,
      fileRev: 1,
    });
    await pluginRestarted.restoreRevision({
      fileId: twoHistory[0]!.fileId,
      fileRev: 1,
    });
    expect(vaultEnv.readText("Notes/One.md")).toBe("One v1");
    expect(vaultEnv.readText("Notes/Two.md")).toBe("Two v1");
    expect(pluginRestarted.getDiagnostics().trackedFileCount).toBe(2);

    // Soft-deleted Notes/Two.md kept its unbroken fileId (revs [3, 2, 1]) and left /deleted!
    const twoHistoryAfterRestore = await pluginRestarted.listFileHistory("Notes/Two.md");
    expect(twoHistoryAfterRestore.map((h) => h.fileRev)).toEqual([3, 2, 1]);
    expect(twoHistoryAfterRestore[0]?.fileId).toBe(twoHistory[0]?.fileId);
    const remainingDeleted = await pluginRestarted.listDeletedFiles();
    expect(remainingDeleted.map((d) => d.normalizedPath)).toEqual(["Notes/Three.md"]);

    // 4. Standalone OCSBAK01 backup export & 100% offline restore while server is unreachable!
    networkOffline = true;
    const backupBytes = await pluginRestarted.exportBackupArchive();
    expect(utf8Decode(backupBytes.subarray(0, 8))).toBe(BACKUP_ARCHIVE_MAGIC);

    vaultEnv.files.clear();
    const restoreOut = await pluginRestarted.restoreBackupArchive(backupBytes);
    expect(restoreOut).toEqual({ restoredFiles: 2 });
    expect(vaultEnv.readText("Notes/One.md")).toBe("One v1");
    expect(vaultEnv.readText("Notes/Two.md")).toBe("Two v1");

    // Verify onunload() with pending local mutation never starts a post-unload duplicate-fileId sync!
    networkOffline = false;
    let postUnloadCommitCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      if (init?.method === "POST" && String(input).endsWith("/revisions")) {
        postUnloadCommitCalls += 1;
      }
      return origFetch(input, init);
    }) as typeof fetch;
    try {
      pluginRestarted.onunload();
      await new Promise((r) => setTimeout(r, 30));
      expect(postUnloadCommitCalls).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
