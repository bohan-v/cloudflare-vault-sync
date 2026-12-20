import { PROTOCOL_VERSION, safeParseHandshakeResponse } from "@ocs/protocol";
import { type Browser, chromium, type Page } from "playwright-core";
import type {
  PeerConnectionState,
  PeerDiagnosticsSnapshot,
  PeerSecretBackendKind,
} from "./peer-types.js";
import { sleepMs } from "./process-exec.js";

const PLUGIN_ID = "obsidian-cloud-sync";
const MAX_CONSOLE_ENTRIES = 500;
const VALID_CONNECTION_STATES = new Set<PeerConnectionState>([
  "unconfigured",
  "probing",
  "ready",
  "incompatible",
  "error",
]);
const VALID_SECRET_BACKENDS = new Set<PeerSecretBackendKind>(["obsidian-keychain", "qa-profile"]);

interface ObsidianRendererPluginInstance {
  getDiagnostics(): unknown;
  probeConnection(): Promise<unknown>;
}

interface ObsidianRendererGlobal {
  app?: {
    workspace?: {
      onLayoutReady(cb: () => void): void;
    };
    plugins?: {
      enabledPlugins: Set<string>;
      plugins: Record<string, ObsidianRendererPluginInstance | undefined>;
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

export interface ObsidianCdpBridge {
  getDiagnostics(): Promise<PeerDiagnosticsSnapshot>;
  probeConnection(): Promise<PeerDiagnosticsSnapshot>;
  captureScreenshot(filePath: string): Promise<void>;
  getConsoleLogs(): readonly string[];
  close(): Promise<void>;
}

function parseDiagnosticsPayload(raw: unknown): PeerDiagnosticsSnapshot {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Plugin diagnostics payload is not an object");
  }
  const rec = raw as Record<string, unknown>;
  const state = rec.connectionState;
  const backend = rec.secretBackend;
  if (
    typeof rec.pluginId !== "string" ||
    typeof rec.pluginVersion !== "string" ||
    rec.protocolVersion !== PROTOCOL_VERSION ||
    typeof state !== "string" ||
    !VALID_CONNECTION_STATES.has(state as PeerConnectionState) ||
    typeof rec.serverUrl !== "string" ||
    typeof rec.vaultId !== "string" ||
    typeof backend !== "string" ||
    !VALID_SECRET_BACKENDS.has(backend as PeerSecretBackendKind) ||
    (rec.lastError !== null && typeof rec.lastError !== "string")
  ) {
    throw new Error(`Malformed plugin diagnostics snapshot: ${JSON.stringify(raw)}`);
  }

  let parsedHandshake = null;
  if (rec.lastHandshake !== null && rec.lastHandshake !== undefined) {
    const hs = safeParseHandshakeResponse(rec.lastHandshake);
    if (!hs.success) {
      throw new Error(`Invalid handshake in plugin diagnostics: ${hs.message}`);
    }
    parsedHandshake = hs.value;
  }

  return {
    pluginId: rec.pluginId,
    pluginVersion: rec.pluginVersion,
    protocolVersion: PROTOCOL_VERSION,
    connectionState: state as PeerConnectionState,
    serverUrl: rec.serverUrl,
    vaultId: rec.vaultId,
    secretBackend: backend as PeerSecretBackendKind,
    lastHandshake: parsedHandshake,
    lastError: rec.lastError,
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
  consoleLogs: readonly string[],
): ObsidianCdpBridge {
  return {
    async getDiagnostics(): Promise<PeerDiagnosticsSnapshot> {
      const raw = await page.evaluate((id) => {
        const win = globalThis as unknown as ObsidianRendererGlobal;
        const plugin = win.app?.plugins?.plugins[id];
        if (!plugin) {
          throw new Error(`Plugin "${id}" is not loaded`);
        }
        return plugin.getDiagnostics();
      }, PLUGIN_ID);
      return parseDiagnosticsPayload(raw);
    },
    async probeConnection(): Promise<PeerDiagnosticsSnapshot> {
      const raw = await page.evaluate(async (id) => {
        const win = globalThis as unknown as ObsidianRendererGlobal;
        const plugin = win.app?.plugins?.plugins[id];
        if (!plugin) {
          throw new Error(`Plugin "${id}" is not loaded`);
        }
        return await plugin.probeConnection();
      }, PLUGIN_ID);
      return parseDiagnosticsPayload(raw);
    },
    async captureScreenshot(filePath: string): Promise<void> {
      await page.screenshot({ path: filePath, fullPage: true });
    },
    getConsoleLogs(): readonly string[] {
      return [...consoleLogs];
    },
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
      activateSyncPluginOnPage(page, PLUGIN_ID),
      deadline,
      `activating plugin "${PLUGIN_ID}" on "${options.peerLabel}"`,
    );
    return createBridgeHandle(page, browser, consoleLogs);
  } catch (err) {
    await browser.close().catch(() => undefined);
    throw err;
  }
}
