import "fake-indexeddb/auto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createPairingCode,
  encodeVaultMasterKey,
  generateVaultMasterKey,
  SYNC_STATE_SCHEMA_VERSION,
  type SyncStateSnapshot,
  toArrayBufferBytes,
  updateVaultFormatRequirement,
  utf8Decode,
  utf8Encode,
} from "@ocs/sync-core";
import { openDB } from "idb";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import type { App, DataAdapter, ListedFiles, PluginManifest, Stat, Vault } from "obsidian";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildWorker } from "../../worker/scripts/build.mjs";
import manifest from "../manifest.json" with { type: "json" };
import ObsidianCloudSyncPlugin, {
  buildVaultStateDbName,
  deriveVaultScopedSecretKeys,
  IndexedDbSyncStateStore,
  SECRET_KEY_BOUND_VAULT_ID,
  SECRET_KEY_DEVICE_ID,
  SECRET_KEY_DEVICE_TOKEN,
  SECRET_KEY_VAULT_MASTER_KEY,
  type WebSocketFactory,
} from "../src/main.js";
import type { ObsidianSecretStorageLike } from "../src/secret-store.js";
import type { Plugin as ShimPlugin } from "./shims/obsidian.js";

const WORKER_NAME = "obsidian-sync-worker";
const BOOTSTRAP_SECRET = "plugin-wave4a-bootstrap-secret";
const pluginManifest = manifest as unknown as PluginManifest;

const noopWsFactory: WebSocketFactory = () => ({
  addEventListener: () => undefined,
  send: () => undefined,
  close: () => undefined,
});

function createSharedKeychainStorage(): {
  readonly secretStorage: ObsidianSecretStorageLike;
  readonly map: Map<string, string>;
} {
  const map = new Map<string, string>();
  return {
    map,
    secretStorage: {
      getSecret: (id) => map.get(id) ?? null,
      setSecret: (id, secret) => {
        if (secret === "") map.delete(id);
        else map.set(id, secret);
      },
      deleteSecret: (id) => {
        map.delete(id);
      },
    },
  };
}

function createVaultApp(basePath: string, secretStorage?: ObsidianSecretStorageLike) {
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
  const putText = (filePath: string, text: string, mtime = Date.now()) => {
    ensureDirs(filePath);
    const bytes = toArrayBufferBytes(utf8Encode(text));
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    files.set(filePath, { bytes: copy, mtime, ctime: files.get(filePath)?.ctime ?? mtime });
  };
  const readText = (filePath: string): string | null => {
    const f = files.get(filePath);
    return f ? utf8Decode(new Uint8Array(f.bytes)) : null;
  };
  const adapter = {
    getBasePath: () => basePath,
    exists: async (p: string) => files.has(p) || folders.has(p),
    stat: async (p: string): Promise<Stat | null> => {
      const f = files.get(p);
      if (f) return { type: "file", ctime: f.ctime, mtime: f.mtime, size: f.bytes.byteLength };
      return folders.has(p) ? { type: "folder", ctime: 1, mtime: 1, size: 0 } : null;
    },
    list: async (dir: string): Promise<ListedFiles> => {
      const clean = dir.replace(/^\/+|\/+$/g, "");
      const prefix = clean ? `${clean}/` : "";
      const outFiles = [...files.keys()].filter(
        (k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"),
      );
      const outFolders = [...folders].filter(
        (d) => d !== "" && d.startsWith(prefix) && !d.slice(prefix.length).includes("/"),
      );
      return { files: outFiles, folders: outFolders };
    },
    readBinary: async (p: string) => {
      const f = files.get(p);
      if (!f) throw new Error(`ENOENT: ${p}`);
      return f.bytes.slice(0);
    },
    writeBinary: async (
      p: string,
      data: ArrayBuffer,
      opts?: { readonly mtime?: number; readonly ctime?: number },
    ) => {
      ensureDirs(p);
      const now = Date.now();
      files.set(p, {
        bytes: data.slice(0),
        mtime: opts?.mtime ?? now,
        ctime: opts?.ctime ?? files.get(p)?.ctime ?? now,
      });
    },
    mkdir: async (p: string) => {
      folders.add(p.replace(/^\/+|\/+$/g, ""));
    },
    remove: async (p: string) => {
      files.delete(p);
    },
    rename: async (oldP: string, newP: string) => {
      const ex = files.get(oldP);
      if (!ex) throw new Error(`ENOENT: ${oldP}`);
      ensureDirs(newP);
      files.delete(oldP);
      files.set(newP, ex);
    },
  } as unknown as DataAdapter;
  const vault = {
    configDir: ".obsidian",
    adapter,
    on: () => ({}),
    offref: () => undefined,
  } as unknown as Vault;
  return {
    app: { vault, ...(secretStorage ? { secretStorage } : {}) } as App,
    files,
    putText,
    readText,
  };
}

describe("cloudflare-vault-sync Wave 4A multi-vault keychain isolation, IDB v2 migration, selective checkout & SafePauseUpgradeRequired", () => {
  let tempDir = "";
  let mf: Miniflare;
  let serverUrl = "";

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "ocs-plugin-w4a-"));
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
    const mfUrl = await mf.ready;
    serverUrl = `http://127.0.0.1:${mfUrl.port}`;
  });

  afterAll(async () => {
    if (mf) await mf.dispose();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  it("isolates multiple vaults sharing one app.secretStorage Keychain and lazily migrates legacy un-scoped secrets", async () => {
    const sharedKeychain = createSharedKeychainStorage();
    const vaultAlphaId = "Vault.Personal_Alpha";
    const vaultBetaId = "Vault.Work_Beta";

    const alphaKeys = await deriveVaultScopedSecretKeys(vaultAlphaId);
    const betaKeys = await deriveVaultScopedSecretKeys(vaultBetaId);
    for (const k of [
      alphaKeys.deviceToken,
      alphaKeys.deviceId,
      alphaKeys.vaultMasterKey,
      betaKeys.deviceToken,
      betaKeys.deviceId,
      betaKeys.vaultMasterKey,
    ]) {
      expect(k).toMatch(/^[a-z0-9-]+$/);
    }
    expect(alphaKeys.deviceToken).not.toBe(betaKeys.deviceToken);

    const envAlpha = createVaultApp("/qa/keychain-alpha", sharedKeychain.secretStorage);
    envAlpha.putText("Diary.md", "Personal alpha secret note");
    const envBeta = createVaultApp("/qa/keychain-beta", sharedKeychain.secretStorage);
    envBeta.putText("Roadmap.md", "Work beta roadmap");

    const pluginAlpha = new ObsidianCloudSyncPlugin(envAlpha.app, pluginManifest, {
      webSocketFactory: noopWsFactory,
    });
    (pluginAlpha as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId: vaultAlphaId,
      deviceLabel: "Mac Alpha",
    });
    await pluginAlpha.onload();

    const pluginBeta = new ObsidianCloudSyncPlugin(envBeta.app, pluginManifest, {
      webSocketFactory: noopWsFactory,
    });
    (pluginBeta as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId: vaultBetaId,
      deviceLabel: "Mac Beta",
    });
    await pluginBeta.onload();

    const [codeAlpha, codeBeta] = await Promise.all([
      createPairingCode({ serverUrl, vaultId: vaultAlphaId, authToken: BOOTSTRAP_SECRET }),
      createPairingCode({ serverUrl, vaultId: vaultBetaId, authToken: BOOTSTRAP_SECRET }),
    ]);

    const diagAlpha = await pluginAlpha.pairDevice({ pairingCode: codeAlpha.pairingCode });
    const diagBeta = await pluginBeta.pairDevice({ pairingCode: codeBeta.pairingCode });
    expect(diagAlpha.secretBackend).toBe("obsidian-keychain");
    expect(diagBeta.secretBackend).toBe("obsidian-keychain");
    expect(diagAlpha.enrolledDeviceId).not.toBe(diagBeta.enrolledDeviceId);

    // Neither vault overwrote the other in the shared Obsidian Keychain!
    expect(sharedKeychain.map.get(alphaKeys.deviceId)).toBe(diagAlpha.enrolledDeviceId);
    expect(sharedKeychain.map.get(betaKeys.deviceId)).toBe(diagBeta.enrolledDeviceId);
    expect(sharedKeychain.map.get(alphaKeys.vaultMasterKey)).not.toBe(
      sharedKeychain.map.get(betaKeys.vaultMasterKey),
    );
    expect(sharedKeychain.map.has(SECRET_KEY_DEVICE_TOKEN)).toBe(false);

    // Both vaults continue to sync independently after reload!
    pluginAlpha.onunload();
    pluginBeta.onunload();
    await pluginAlpha.onload();
    await pluginBeta.onload();
    envAlpha.putText("Diary2.md", "Second personal note");
    envBeta.putText("Roadmap2.md", "Second work note");
    expect((await pluginAlpha.syncNow()).trackedFileCount).toBe(2);
    expect((await pluginBeta.syncNow()).trackedFileCount).toBe(2);
    pluginAlpha.onunload();
    pluginBeta.onunload();

    // Verify legacy un-scoped keychain fallback + lazy migration when ocs-vault-id matches,
    // and strict non-leakage to an unrelated vault!
    const legacyKeychain = createSharedKeychainStorage();
    const legacyVaultId = "vault-legacy-mig";
    const { pairingCode: legacyPairCode } = await createPairingCode({
      serverUrl,
      vaultId: legacyVaultId,
      authToken: BOOTSTRAP_SECRET,
    });
    const tempEnv = createVaultApp("/qa/legacy-seed");
    const tempPlugin = new ObsidianCloudSyncPlugin(tempEnv.app, pluginManifest, {
      webSocketFactory: noopWsFactory,
    });
    (tempPlugin as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId: legacyVaultId,
      deviceLabel: "Seeder",
      qaMode: true,
    });
    await tempPlugin.onload();
    const legacyVmk = encodeVaultMasterKey(generateVaultMasterKey());
    await tempPlugin.pairDevice({
      pairingCode: legacyPairCode,
      vaultMasterKeyBase64Url: legacyVmk,
    });
    const legacyScopedKeys = await deriveVaultScopedSecretKeys(legacyVaultId);
    const seededToken = (await tempPlugin
      .getSecretStore()
      .getSecret(legacyScopedKeys.deviceToken))!;
    const seededId = (await tempPlugin.getSecretStore().getSecret(legacyScopedKeys.deviceId))!;
    tempPlugin.onunload();

    // Populate ONLY legacy un-scoped keys in legacyKeychain bound to legacyVaultId
    legacyKeychain.map.set(SECRET_KEY_DEVICE_TOKEN, seededToken);
    legacyKeychain.map.set(SECRET_KEY_DEVICE_ID, seededId);
    legacyKeychain.map.set(SECRET_KEY_VAULT_MASTER_KEY, legacyVmk);
    legacyKeychain.map.set(SECRET_KEY_BOUND_VAULT_ID, legacyVaultId);

    // Unrelated vault MUST NOT inherit legacyVaultId's credentials
    const otherEnv = createVaultApp("/qa/other-vault", legacyKeychain.secretStorage);
    const otherPlugin = new ObsidianCloudSyncPlugin(otherEnv.app, pluginManifest, {
      webSocketFactory: noopWsFactory,
    });
    (otherPlugin as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId: "vault-different",
      deviceLabel: "Other",
    });
    await otherPlugin.onload();
    expect(otherPlugin.getDiagnostics().enrolledDeviceId).toBeNull();
    otherPlugin.onunload();

    // Matching legacyVaultId lazily migrates to scoped keys non-destructively!
    const migEnv = createVaultApp("/qa/mig-vault", legacyKeychain.secretStorage);
    migEnv.putText("Migrated.md", "Synced after lazy keychain migration");
    const migPlugin = new ObsidianCloudSyncPlugin(migEnv.app, pluginManifest, {
      webSocketFactory: noopWsFactory,
    });
    (migPlugin as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId: legacyVaultId,
      deviceLabel: "Migrated Mac",
    });
    await migPlugin.onload();
    const migDiag = await migPlugin.syncNow();
    expect(migDiag.enrolledDeviceId).toBe(seededId);
    expect(migDiag.trackedFileCount).toBe(1);
    expect(legacyKeychain.map.get(legacyScopedKeys.deviceToken)).toBe(seededToken);
    expect(legacyKeychain.map.get(SECRET_KEY_DEVICE_TOKEN)).toBe(seededToken); // Non-destructive!
    migPlugin.onunload();
  });

  it("upgrades v1 IndexedDB SyncStateSnapshot records atomically to stateSchemaVersion 2", async () => {
    const baseKey = "/qa/idb-v1-upgrade";
    const vaultId = "vault-idb-mig";
    const dbName = buildVaultStateDbName(baseKey, vaultId);
    const rawDb = await openDB(dbName, 1, {
      upgrade(db) {
        if (!db.objectStoreNames.contains("sync_state")) {
          db.createObjectStore("sync_state");
        }
      },
    });
    await rawDb.put(
      "sync_state",
      {
        vaultId,
        lastSyncedSeq: 9,
        filesByPath: {},
        fileRevsById: { file_old: 3 },
        pendingJournalEntries: [
          {
            opId: "op_idb_v1",
            idempotencyKey: "idem_idb_v1",
            fileId: "file_old",
            op: "upsert",
            path: "Offline.md",
            expectedBaseRev: 3,
            plainSha256: "d".repeat(64),
            plainSize: 12,
            stage: "queued",
            enqueuedAt: 1234,
            attemptCount: 0,
          },
        ],
      },
      `${baseKey}::${vaultId}`,
    );
    rawDb.close();

    const store = new IndexedDbSyncStateStore({ vaultBaseKey: baseKey, vaultId });
    const loaded = await store.load();
    expect(loaded.stateSchemaVersion).toBe(SYNC_STATE_SCHEMA_VERSION);
    expect(loaded.deferredRemoteRecords).toEqual({});
    expect(loaded.lastSyncedSeq).toBe(9);
    expect(loaded.pendingJournalEntries).toHaveLength(1);
    store.close();

    // Confirm IDB record on disk was upgraded to v2
    const verifyDb = await openDB(dbName, 1);
    const persisted = (await verifyDb.get("sync_state", `${baseKey}::${vaultId}`)) as
      | SyncStateSnapshot
      | undefined;
    expect(persisted?.stateSchemaVersion).toBe(SYNC_STATE_SCHEMA_VERSION);
    expect(persisted?.deferredRemoteRecords).toEqual({});
    verifyDb.close();
  });

  it("supports plugin updateSelectiveCheckout() and SafePauseUpgradeRequired mid-session + startup handshake recovery", async () => {
    const vaultId = "vault-plugin-checkout-upgrade";
    const sharedVmk = encodeVaultMasterKey(generateVaultMasterKey());

    const envA = createVaultApp("/qa/peer-a-full");
    envA.putText("Work/Public.md", "# Public Work");
    envA.putText("Work/Private/Secret.md", "# Secret Work");
    envA.putText("Personal/Journal.md", "# Personal Journal");

    const pluginA = new ObsidianCloudSyncPlugin(envA.app, pluginManifest, {
      clientFormatVersion: 2,
      webSocketFactory: noopWsFactory,
    });
    (pluginA as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId,
      deviceLabel: "Peer A (v2)",
      qaMode: true,
    });
    await pluginA.onload();
    const { pairingCode: codeA } = await createPairingCode({
      serverUrl,
      vaultId,
      authToken: BOOTSTRAP_SECRET,
    });
    await pluginA.pairDevice({ pairingCode: codeA, vaultMasterKeyBase64Url: sharedVmk });

    // Peer B (clientFormatVersion: 1) pairs with selectiveCheckout: Work/** minus Work/Private/**
    const envB = createVaultApp("/qa/peer-b-selective");
    const pluginB = new ObsidianCloudSyncPlugin(envB.app, pluginManifest, {
      clientFormatVersion: 1,
      webSocketFactory: noopWsFactory,
    });
    (pluginB as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId,
      deviceLabel: "Peer B (v1)",
      selectiveCheckout: { includedPrefixes: ["Work"], excludedPrefixes: ["Work/Private"] },
      qaMode: true,
    });
    await pluginB.onload();
    const { pairingCode: codeB } = await createPairingCode({
      serverUrl,
      vaultId,
      authToken: BOOTSTRAP_SECRET,
    });
    const pairedB = await pluginB.pairDevice({
      pairingCode: codeB,
      vaultMasterKeyBase64Url: sharedVmk,
    });
    expect(pairedB.trackedFileCount).toBe(1);
    expect([...envB.files.keys()]).toEqual(["Work/Public.md"]);

    // Widen selective checkout via pluginB.updateSelectiveCheckout -> materializes Personal/Journal.md!
    const widenedDiag = await pluginB.updateSelectiveCheckout({
      includedPrefixes: ["Work", "Personal"],
      excludedPrefixes: ["Work/Private"],
    });
    expect(widenedDiag.trackedFileCount).toBe(2);
    expect(envB.readText("Personal/Journal.md")).toBe("# Personal Journal");
    expect(envB.files.has("Work/Private/Secret.md")).toBe(false);

    const bScopedKeys = await deriveVaultScopedSecretKeys(vaultId);
    const bDeviceId = (await pluginB.getSecretStore().getSecret(bScopedKeys.deviceId))!;
    const bDeviceToken = (await pluginB.getSecretStore().getSecret(bScopedKeys.deviceToken))!;

    // Raise vault minClientFormatVersion to 2 while Peer B (v1) has uncommitted local edits!
    await updateVaultFormatRequirement({
      serverUrl,
      vaultId,
      authToken: BOOTSTRAP_SECRET,
      minClientFormatVersion: 2,
    });

    envB.putText("Work/Public.md", "# Edited on v1 peer after format upgrade");
    const upgradePausedMidSession = await pluginB.syncNow();
    expect(upgradePausedMidSession.syncState).toBe("upgrade_required");
    expect(upgradePausedMidSession.requiredClientFormatVersion).toBe(2);
    expect(upgradePausedMidSession.wsConnected).toBe(false);
    expect(upgradePausedMidSession.journalDepth).toBe(1);
    expect(envB.readText("Work/Public.md")).toBe("# Edited on v1 peer after format upgrade");
    pluginB.onunload();

    // Restart Peer B STILL on clientFormatVersion: 1 -> startup handshake detects client_upgrade_required,
    // stays in upgrade_required, and preserves pending journal + local files untouched!
    const pluginBStillV1 = new ObsidianCloudSyncPlugin(envB.app, pluginManifest, {
      clientFormatVersion: 1,
      webSocketFactory: noopWsFactory,
    });
    (pluginBStillV1 as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId,
      deviceLabel: "Peer B (still v1)",
      selectiveCheckout: {
        includedPrefixes: ["Work", "Personal"],
        excludedPrefixes: ["Work/Private"],
      },
      qaMode: true,
      qaSecrets: {
        [bScopedKeys.deviceId]: bDeviceId,
        [bScopedKeys.deviceToken]: bDeviceToken,
        [bScopedKeys.vaultMasterKey]: sharedVmk,
      },
    });
    await pluginBStillV1.onload();
    const startupPaused = await pluginBStillV1.probeConnection();
    expect(startupPaused.connectionState).toBe("incompatible");
    expect(startupPaused.syncState).toBe("upgrade_required");
    expect(startupPaused.requiredClientFormatVersion).toBe(2);
    expect(startupPaused.journalDepth).toBe(1);
    expect(envB.readText("Work/Public.md")).toBe("# Edited on v1 peer after format upgrade");
    pluginBStillV1.onunload();

    // Upgrade Peer B to clientFormatVersion: 2 -> onload/syncNow flushes preserved journal and converges!
    const pluginBUpgraded = new ObsidianCloudSyncPlugin(envB.app, pluginManifest, {
      clientFormatVersion: 2,
      webSocketFactory: noopWsFactory,
    });
    (pluginBUpgraded as unknown as ShimPlugin).seedPersistedData({
      serverUrl,
      vaultId,
      deviceLabel: "Peer B (upgraded v2)",
      selectiveCheckout: {
        includedPrefixes: ["Work", "Personal"],
        excludedPrefixes: ["Work/Private"],
      },
      qaMode: true,
      qaSecrets: {
        [bScopedKeys.deviceId]: bDeviceId,
        [bScopedKeys.deviceToken]: bDeviceToken,
        [bScopedKeys.vaultMasterKey]: sharedVmk,
      },
    });
    await pluginBUpgraded.onload();
    await pluginBUpgraded.probeConnection();
    const resumedDiag = await pluginBUpgraded.syncNow();
    expect(resumedDiag.connectionState).toBe("ready");
    expect(resumedDiag.syncState).toBe("idle");
    expect(resumedDiag.requiredClientFormatVersion).toBeNull();
    expect(resumedDiag.journalDepth).toBe(0);

    await pluginA.syncNow();
    expect(envA.readText("Work/Public.md")).toBe("# Edited on v1 peer after format upgrade");

    pluginBUpgraded.onunload();
    pluginA.onunload();
  });
});
