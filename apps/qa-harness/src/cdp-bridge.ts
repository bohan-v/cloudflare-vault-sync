import { type Browser, chromium, type Page } from "playwright-core";
import {
  createCdpRecoveryActions,
  type ObsidianCdpRecoveryActions,
} from "./cdp-recovery-actions.js";
import {
  createCdpSyncActions,
  type ObsidianCdpSyncActions,
  SYNC_PLUGIN_ID,
} from "./cdp-sync-actions.js";
import { createCdpVaultOps, type ObsidianCdpVaultOps } from "./cdp-vault-ops.js";
import { createCdpWave4Actions, type ObsidianCdpWave4Actions } from "./cdp-wave4-actions.js";
import type { ObsidianPeerHandle } from "./peer-types.js";
import { sleepMs } from "./process-exec.js";

const MAX_CONSOLE_ENTRIES = 500;

interface ObsidianRendererGlobal {
  app?: {
    workspace?: {
      onLayoutReady(cb: () => void): void;
    };
    plugins?: {
      enabledPlugins: Set<string>;
      plugins: Record<string, unknown>;
      setEnable(enabled: boolean): Promise<void>;
      enablePluginAndSave(id: string): Promise<void>;
    };
  };
}

export interface ConnectCdpBridgeOptions {
  readonly cdpPort: number;
  readonly peerLabel: string;
  readonly timeoutMs?: number;
  readonly isPeerAlive?: () => Promise<boolean>;
  readonly getFailureContext?: () => Promise<string>;
}

export interface ObsidianCdpBridge
  extends ObsidianCdpSyncActions,
    ObsidianCdpWave4Actions,
    ObsidianCdpRecoveryActions,
    ObsidianCdpVaultOps {
  captureScreenshot(filePath: string): Promise<void>;
  getConsoleLogs(): readonly string[];
  close(): Promise<void>;
}

export type BoundPeerBridgeMethods = Pick<
  ObsidianPeerHandle,
  | "getDiagnostics"
  | "probeConnection"
  | "pairDevice"
  | "syncNow"
  | "updateSettings"
  | "updateSelectiveCheckout"
  | "disableSyncPlugin"
  | "enableSyncPlugin"
  | "reloadPlugin"
  | "readIndexedDbState"
  | "waitForDiagnostics"
  | "configureBulkDeleteThreshold"
  | "approvePendingBulkDelete"
  | "listFileHistory"
  | "listDeletedFiles"
  | "restoreRevision"
  | "exportBackupArchive"
  | "restoreBackupArchive"
  | "vaultCreateModify"
  | "vaultRename"
  | "vaultDelete"
  | "vaultListFiles"
  | "vaultReadBinary"
  | "captureScreenshot"
  | "getConsoleLogs"
>;

export function bindPeerBridgeMethods(bridge: ObsidianCdpBridge): BoundPeerBridgeMethods {
  return {
    getDiagnostics: () => bridge.getDiagnostics(),
    probeConnection: () => bridge.probeConnection(),
    pairDevice: (opts) => bridge.pairDevice(opts),
    syncNow: () => bridge.syncNow(),
    updateSettings: (patch) => bridge.updateSettings(patch),
    updateSelectiveCheckout: (policy, opts) => bridge.updateSelectiveCheckout(policy, opts),
    disableSyncPlugin: () => bridge.disableSyncPlugin(),
    enableSyncPlugin: () => bridge.enableSyncPlugin(),
    reloadPlugin: () => bridge.reloadPlugin(),
    readIndexedDbState: (vaultId) => bridge.readIndexedDbState(vaultId),
    waitForDiagnostics: (predicate, opts) => bridge.waitForDiagnostics(predicate, opts),
    configureBulkDeleteThreshold: (threshold) => bridge.configureBulkDeleteThreshold(threshold),
    approvePendingBulkDelete: () => bridge.approvePendingBulkDelete(),
    listFileHistory: (vaultPath) => bridge.listFileHistory(vaultPath),
    listDeletedFiles: () => bridge.listDeletedFiles(),
    restoreRevision: (opts) => bridge.restoreRevision(opts),
    exportBackupArchive: (opts) => bridge.exportBackupArchive(opts),
    restoreBackupArchive: (bytes, opts) => bridge.restoreBackupArchive(bytes, opts),
    vaultCreateModify: (vaultPath, content) => bridge.vaultCreateModify(vaultPath, content),
    vaultRename: (oldPath, newPath) => bridge.vaultRename(oldPath, newPath),
    vaultDelete: (vaultPath) => bridge.vaultDelete(vaultPath),
    vaultListFiles: () => bridge.vaultListFiles(),
    vaultReadBinary: (vaultPath) => bridge.vaultReadBinary(vaultPath),
    captureScreenshot: (filePath) => bridge.captureScreenshot(filePath),
    getConsoleLogs: () => bridge.getConsoleLogs(),
  };
}

async function waitForCdpEndpoint(
  options: ConnectCdpBridgeOptions,
  deadline: number,
): Promise<void> {
  const versionUrl = `http://127.0.0.1:${options.cdpPort}/json/version`;
  while (Date.now() < deadline) {
    if (options.isPeerAlive && !(await options.isPeerAlive())) {
      const details = options.getFailureContext ? await options.getFailureContext() : "";
      throw new Error(
        `Obsidian peer "${options.peerLabel}" exited before CDP became ready.${details ? `\n${details}` : ""}`,
      );
    }
    try {
      const res = await fetch(versionUrl, { signal: AbortSignal.timeout(1_500) });
      if (res.ok) {
        return;
      }
    } catch {
      // Retry until deadline.
    }
    await sleepMs(200);
  }
  const details = options.getFailureContext ? await options.getFailureContext() : "";
  throw new Error(
    `Timed out waiting for CDP endpoint ${versionUrl} on "${options.peerLabel}".${details ? `\n${details}` : ""}`,
  );
}

async function locateVaultPage(
  browser: Browser,
  options: ConnectCdpBridgeOptions,
  deadline: number,
): Promise<Page> {
  while (Date.now() < deadline) {
    for (const context of browser.contexts()) {
      for (const page of context.pages()) {
        if (!page.url().startsWith("app://obsidian.md")) {
          continue;
        }
        const ready = await page
          .evaluate(() => {
            const win = globalThis as unknown as ObsidianRendererGlobal;
            return Boolean(win.app?.workspace && win.app?.plugins);
          })
          .catch(() => false);
        if (ready) {
          return page;
        }
      }
    }
    await sleepMs(200);
  }
  throw new Error(
    `Timed out locating app://obsidian.md vault renderer page for "${options.peerLabel}"`,
  );
}

function attachConsoleCollectors(page: Page, sink: string[]): void {
  const pushLine = (line: string) => {
    sink.push(line);
    if (sink.length > MAX_CONSOLE_ENTRIES) {
      sink.shift();
    }
  };
  page.on("console", (msg) => {
    pushLine(`[${new Date().toISOString()}] [${msg.type()}] ${msg.text()}`);
  });
  page.on("pageerror", (err) => {
    pushLine(`[${new Date().toISOString()}] [pageerror] ${err.stack ?? err.message}`);
  });
}

async function activateSyncPluginOnPage(page: Page, pluginId: string): Promise<void> {
  await page.evaluate(async (id) => {
    const win = globalThis as unknown as ObsidianRendererGlobal;
    const app = win.app;
    if (!app?.workspace || !app.plugins) {
      throw new Error("Obsidian app.workspace or app.plugins is unavailable");
    }
    await new Promise<void>((resolve) => {
      app.workspace?.onLayoutReady(resolve);
    });
    if (!app.plugins.enabledPlugins.has(id) || !app.plugins.plugins[id]) {
      await app.plugins.setEnable(true);
      await app.plugins.enablePluginAndSave(id);
    }
    if (!app.plugins.plugins[id]) {
      throw new Error(`Plugin "${id}" failed to activate inside Obsidian vault`);
    }
  }, pluginId);
}

function createBridgeHandle(
  page: Page,
  browser: Browser,
  peerLabel: string,
  consoleLogs: readonly string[],
): ObsidianCdpBridge {
  const getConsoleLogs = (): readonly string[] => [...consoleLogs];
  const syncActions = createCdpSyncActions({ page, peerLabel, getConsoleLogs });
  const wave4Actions = createCdpWave4Actions(page);
  const recoveryActions = createCdpRecoveryActions(page);
  const vaultOps = createCdpVaultOps(page, peerLabel);
  return {
    ...syncActions,
    ...wave4Actions,
    ...recoveryActions,
    ...vaultOps,
    async captureScreenshot(filePath: string): Promise<void> {
      await page.screenshot({ path: filePath, fullPage: true });
    },
    getConsoleLogs,
    async close(): Promise<void> {
      await browser.close().catch(() => undefined);
    },
  };
}

function withDeadline<T>(promise: Promise<T>, deadline: number, stepLabel: string): Promise<T> {
  const remainingMs = Math.max(1_000, deadline - Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timed out ${stepLabel} after ${remainingMs}ms`));
    }, remainingMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

export async function connectObsidianCdpBridge(
  options: ConnectCdpBridgeOptions,
): Promise<ObsidianCdpBridge> {
  const timeoutMs = options.timeoutMs ?? 45_000;
  const deadline = Date.now() + timeoutMs;
  await waitForCdpEndpoint(options, deadline);

  const connectTimeoutMs = Math.max(1_000, deadline - Date.now());
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${options.cdpPort}`, {
    timeout: connectTimeoutMs,
  });
  const consoleLogs: string[] = [];
  try {
    const page = await locateVaultPage(browser, options, deadline);
    attachConsoleCollectors(page, consoleLogs);
    await withDeadline(
      activateSyncPluginOnPage(page, SYNC_PLUGIN_ID),
      deadline,
      `activating plugin "${SYNC_PLUGIN_ID}" on "${options.peerLabel}"`,
    );
    return createBridgeHandle(page, browser, options.peerLabel, consoleLogs);
  } catch (err) {
    await browser.close().catch(() => undefined);
    throw err;
  }
}
