import { access, chmod, copyFile, readFile } from "node:fs/promises";
import path from "node:path";
import type { SelectiveCheckoutPolicy, UpdateSelectiveCheckoutOptions } from "@ocs/sync-core";
import type { Page } from "playwright-core";
import { parseDiagnosticsPayload, SYNC_PLUGIN_ID } from "./cdp-sync-actions.js";
import type { LinuxDockerObsidianPeer } from "./linux-docker-peer.js";
import type {
  ObsidianPeerHandle,
  PeerDiagnosticsSnapshot,
  UpdatePeerSettingsPatch,
} from "./peer-types.js";
import { execCommand } from "./process-exec.js";
import { assertSafeQaPath, type SafetyFenceContext } from "./safety-fence.js";

interface RendererWave4PluginInstance {
  getDiagnostics(): unknown;
  updateSettings(patch: UpdatePeerSettingsPatch): Promise<void>;
  updateSelectiveCheckout(
    policy: SelectiveCheckoutPolicy,
    options?: UpdateSelectiveCheckoutOptions,
  ): Promise<unknown>;
}

interface RendererObsidianPluginsManager {
  enabledPlugins: Set<string>;
  plugins: Record<string, RendererWave4PluginInstance | undefined>;
  manifests?: Record<string, unknown>;
  setEnable(enabled: boolean): Promise<void>;
  loadManifests?: () => Promise<void>;
  disablePlugin?: (id: string) => Promise<void>;
  disablePluginAndSave?: (id: string) => Promise<void>;
  enablePluginAndSave(id: string): Promise<void>;
}

interface RendererWave4Window {
  indexedDB?: IDBFactory & {
    databases?: () => Promise<Array<{ name?: string; version?: number }>>;
  };
  app?: {
    plugins?: RendererObsidianPluginsManager;
  };
}

export interface ObsidianCdpWave4Actions {
  updateSettings(patch: UpdatePeerSettingsPatch): Promise<PeerDiagnosticsSnapshot>;
  updateSelectiveCheckout(
    policy: SelectiveCheckoutPolicy,
    options?: UpdateSelectiveCheckoutOptions,
  ): Promise<PeerDiagnosticsSnapshot>;
  disableSyncPlugin(): Promise<void>;
  enableSyncPlugin(): Promise<PeerDiagnosticsSnapshot>;
  reloadPlugin(): Promise<PeerDiagnosticsSnapshot>;
  readIndexedDbState(vaultId?: string): Promise<Record<string, unknown> | null>;
}

export interface HotSwapPeerPluginOptions extends SafetyFenceContext {
  readonly peer: ObsidianPeerHandle;
  readonly pluginDistDir: string;
  readonly runDir: string;
}

async function updatePluginSettingsOnPage(
  page: Page,
  patch: UpdatePeerSettingsPatch,
): Promise<PeerDiagnosticsSnapshot> {
  const raw = await page.evaluate(
    async ({ id, nextPatch }) => {
      const win = globalThis as unknown as RendererWave4Window;
      const plugin = win.app?.plugins?.plugins[id];
      if (!plugin) throw new Error(`Plugin "${id}" is not loaded`);
      await plugin.updateSettings(nextPatch);
      return plugin.getDiagnostics();
    },
    { id: SYNC_PLUGIN_ID, nextPatch: patch },
  );
  return parseDiagnosticsPayload(raw);
}

async function updateSelectiveCheckoutOnPage(
  page: Page,
  policy: SelectiveCheckoutPolicy,
  options?: UpdateSelectiveCheckoutOptions,
): Promise<PeerDiagnosticsSnapshot> {
  const raw = await page.evaluate(
    async ({ id, nextPolicy, nextOptions }) => {
      const win = globalThis as unknown as RendererWave4Window;
      const plugin = win.app?.plugins?.plugins[id];
      if (!plugin) throw new Error(`Plugin "${id}" is not loaded`);
      return await plugin.updateSelectiveCheckout(nextPolicy, nextOptions);
    },
    { id: SYNC_PLUGIN_ID, nextPolicy: policy, nextOptions: options },
  );
  return parseDiagnosticsPayload(raw);
}

async function disablePluginOnPage(page: Page): Promise<void> {
  await page.evaluate(async (id) => {
    const win = globalThis as unknown as RendererWave4Window;
    const mgr = win.app?.plugins;
    if (!mgr) throw new Error("Obsidian app.plugins is unavailable");
    if (typeof mgr.disablePluginAndSave === "function") {
      await mgr.disablePluginAndSave(id);
    } else if (typeof mgr.disablePlugin === "function") {
      await mgr.disablePlugin(id);
    } else {
      throw new Error(
        "Obsidian app.plugins exposes neither disablePluginAndSave nor disablePlugin",
      );
    }
  }, SYNC_PLUGIN_ID);
}

async function enablePluginOnPage(page: Page): Promise<PeerDiagnosticsSnapshot> {
  const raw = await page.evaluate(async (id) => {
    const win = globalThis as unknown as RendererWave4Window;
    const mgr = win.app?.plugins;
    if (!mgr) throw new Error("Obsidian app.plugins is unavailable");
    if (typeof mgr.loadManifests === "function") {
      await mgr.loadManifests();
    }
    if (typeof mgr.setEnable === "function") {
      await mgr.setEnable(true);
    }
    await mgr.enablePluginAndSave(id);
    const loaded = mgr.plugins[id];
    if (!loaded) {
      throw new Error(`Plugin "${id}" failed to activate after enablePluginAndSave`);
    }
    return loaded.getDiagnostics();
  }, SYNC_PLUGIN_ID);
  return parseDiagnosticsPayload(raw);
}

async function findVaultIndexedDbName(page: Page, vaultId?: string): Promise<string | null> {
  return page.evaluate(
    async ({ id, requestedVaultId }) => {
      const win = globalThis as unknown as RendererWave4Window;
      const idb = win.indexedDB;
      if (!idb || typeof idb.databases !== "function") return null;
      const diag = win.app?.plugins?.plugins[id]?.getDiagnostics() as
        | { vaultId?: unknown }
        | undefined;
      const target =
        requestedVaultId?.trim() || (typeof diag?.vaultId === "string" ? diag.vaultId.trim() : "");
      if (!target) return null;
      const suffix = `:${encodeURIComponent(target)}`;
      const found = (await idb.databases()).find(
        (e) =>
          typeof e.name === "string" &&
          e.name.startsWith("ocs-vault-state-v1:") &&
          e.name.endsWith(suffix),
      );
      return found?.name ?? null;
    },
    { id: SYNC_PLUGIN_ID, requestedVaultId: vaultId },
  );
}

async function readIndexedDbStateOnPage(
  page: Page,
  vaultId?: string,
): Promise<Record<string, unknown> | null> {
  const dbName = await findVaultIndexedDbName(page, vaultId);
  if (!dbName) return null;
  return page.evaluate(async (targetDbName) => {
    const win = globalThis as unknown as RendererWave4Window;
    const idb = win.indexedDB;
    if (!idb) return null;
    return await new Promise<Record<string, unknown> | null>((resolve, reject) => {
      const openReq = idb.open(targetDbName);
      openReq.onerror = () => reject(openReq.error ?? new Error("Failed opening IDB"));
      openReq.onsuccess = () => {
        const db = openReq.result;
        if (!db.objectStoreNames.contains("sync_state")) {
          db.close();
          return resolve(null);
        }
        const getAllReq = db
          .transaction("sync_state", "readonly")
          .objectStore("sync_state")
          .getAll();
        getAllReq.onerror = () => {
          db.close();
          reject(getAllReq.error ?? new Error("Failed reading sync_state"));
        };
        getAllReq.onsuccess = () => {
          const first = getAllReq.result[0];
          db.close();
          resolve(typeof first === "object" && first !== null ? first : null);
        };
      };
    });
  }, dbName);
}

export function createCdpWave4Actions(page: Page): ObsidianCdpWave4Actions {
  return {
    updateSettings: (patch) => updatePluginSettingsOnPage(page, patch),
    updateSelectiveCheckout: (policy, options) =>
      updateSelectiveCheckoutOnPage(page, policy, options),
    disableSyncPlugin: () => disablePluginOnPage(page),
    enableSyncPlugin: () => enablePluginOnPage(page),
    reloadPlugin: async () => {
      await disablePluginOnPage(page);
      return enablePluginOnPage(page);
    },
    readIndexedDbState: (vaultId) => readIndexedDbStateOnPage(page, vaultId),
  };
}

function isContainerExt4Peer(peer: ObsidianPeerHandle): peer is LinuxDockerObsidianPeer {
  return (
    peer.kind === "linux-docker" &&
    "linuxVaultMode" in peer &&
    (peer as LinuxDockerObsidianPeer).linuxVaultMode === "container-ext4"
  );
}

async function copyBundleIntoContainer(
  peer: LinuxDockerObsidianPeer,
  manifestBytes: Uint8Array,
  mainJsBytes: Uint8Array,
): Promise<void> {
  const dir = `/qa/vault/.obsidian/plugins/${SYNC_PLUGIN_ID}`;
  for (const [name, raw] of [
    ["manifest.json", manifestBytes],
    ["main.js", mainJsBytes],
  ] as const) {
    const res = await execCommand(
      "docker",
      ["exec", "-i", peer.containerName, "sh", "-c", `cat > "${dir}/${name}"`],
      { timeoutMs: 15_000, stdinBytes: raw },
    );
    if (res.exitCode !== 0) {
      throw new Error(`Failed updating container plugin ${name}: ${res.stderr || res.stdout}`);
    }
  }
}

export async function hotSwapPeerPluginBundle(
  options: HotSwapPeerPluginOptions,
): Promise<PeerDiagnosticsSnapshot> {
  const distDir = path.resolve(options.pluginDistDir);
  const srcManifest = path.join(distDir, "manifest.json");
  const srcMainJs = path.join(distDir, "main.js");
  await access(srcManifest);
  await access(srcMainJs);

  const pluginDir = path.join(options.peer.vaultDir, ".obsidian", "plugins", SYNC_PLUGIN_ID);
  await assertSafeQaPath(pluginDir, options);

  await options.peer.disableSyncPlugin();
  try {
    if (isContainerExt4Peer(options.peer)) {
      const [manifestBytes, mainJsBytes] = await Promise.all([
        readFile(srcManifest),
        readFile(srcMainJs),
      ]);
      await copyBundleIntoContainer(options.peer, manifestBytes, mainJsBytes);
    } else {
      const dstManifest = path.join(pluginDir, "manifest.json");
      const dstMainJs = path.join(pluginDir, "main.js");
      await copyFile(srcManifest, dstManifest);
      await copyFile(srcMainJs, dstMainJs);
      if (options.peer.kind === "linux-docker") {
        await chmod(dstManifest, 0o666);
        await chmod(dstMainJs, 0o666);
      }
    }
  } catch (err) {
    await options.peer.enableSyncPlugin().catch(() => undefined);
    throw err;
  }

  return options.peer.enableSyncPlugin();
}
