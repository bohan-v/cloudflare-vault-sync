import type { BulkDeleteThreshold, DecryptedRevisionEntry } from "@ocs/sync-core";
import type { Page } from "playwright-core";
import { parseDiagnosticsPayload, SYNC_PLUGIN_ID } from "./cdp-sync-actions.js";
import type {
  PeerBackupPassphraseOptions,
  PeerDiagnosticsSnapshot,
  RestorePeerRevisionOptions,
  RestorePeerRevisionOutcome,
} from "./peer-types.js";

interface RendererRecoveryPluginInstance {
  getDiagnostics(): unknown;
  configureBulkDeleteThreshold(threshold: BulkDeleteThreshold): void;
  approvePendingBulkDelete(): Promise<unknown>;
  listFileHistory(vaultPath: string): Promise<readonly DecryptedRevisionEntry[]>;
  listDeletedFiles(): Promise<readonly DecryptedRevisionEntry[]>;
  restoreRevision(options: RestorePeerRevisionOptions): Promise<{
    readonly fileId: string;
    readonly restoredFromRev: number;
    readonly targetPath: string;
    readonly plainSha256: string;
    readonly plainSize: number;
    readonly diagnostics: unknown;
  }>;
  exportBackupArchive(options?: PeerBackupPassphraseOptions): Promise<Uint8Array>;
  restoreBackupArchive(
    archiveBytes: Uint8Array,
    options?: PeerBackupPassphraseOptions,
  ): Promise<{ readonly restoredFiles: number }>;
}

interface RendererWindowWithRecoveryPlugin {
  atob(encoded: string): string;
  btoa(raw: string): string;
  app?: {
    plugins?: {
      plugins: Record<string, RendererRecoveryPluginInstance | undefined>;
    };
  };
}

export interface ObsidianCdpRecoveryActions {
  configureBulkDeleteThreshold(threshold: BulkDeleteThreshold): Promise<PeerDiagnosticsSnapshot>;
  approvePendingBulkDelete(): Promise<PeerDiagnosticsSnapshot>;
  listFileHistory(vaultPath: string): Promise<readonly DecryptedRevisionEntry[]>;
  listDeletedFiles(): Promise<readonly DecryptedRevisionEntry[]>;
  restoreRevision(options: RestorePeerRevisionOptions): Promise<RestorePeerRevisionOutcome>;
  exportBackupArchive(options?: PeerBackupPassphraseOptions): Promise<Uint8Array<ArrayBuffer>>;
  restoreBackupArchive(
    archiveBytes: Uint8Array,
    options?: PeerBackupPassphraseOptions,
  ): Promise<{ readonly restoredFiles: number }>;
}

async function configureThresholdOnPage(
  page: Page,
  threshold: BulkDeleteThreshold,
): Promise<PeerDiagnosticsSnapshot> {
  const raw = await page.evaluate(
    ({ id, nextThreshold }) => {
      const win = globalThis as unknown as RendererWindowWithRecoveryPlugin;
      const plugin = win.app?.plugins?.plugins[id];
      if (!plugin) throw new Error(`Plugin "${id}" is not loaded`);
      plugin.configureBulkDeleteThreshold(nextThreshold);
      return plugin.getDiagnostics();
    },
    { id: SYNC_PLUGIN_ID, nextThreshold: threshold },
  );
  return parseDiagnosticsPayload(raw);
}

async function approveBulkDeleteOnPage(page: Page): Promise<PeerDiagnosticsSnapshot> {
  const raw = await page.evaluate(async (id) => {
    const win = globalThis as unknown as RendererWindowWithRecoveryPlugin;
    const plugin = win.app?.plugins?.plugins[id];
    if (!plugin) throw new Error(`Plugin "${id}" is not loaded`);
    return await plugin.approvePendingBulkDelete();
  }, SYNC_PLUGIN_ID);
  return parseDiagnosticsPayload(raw);
}

async function listHistoryOnPage(
  page: Page,
  vaultPath: string,
): Promise<readonly DecryptedRevisionEntry[]> {
  return page.evaluate(
    async ({ id, targetPath }) => {
      const win = globalThis as unknown as RendererWindowWithRecoveryPlugin;
      const plugin = win.app?.plugins?.plugins[id];
      if (!plugin) throw new Error(`Plugin "${id}" is not loaded`);
      return await plugin.listFileHistory(targetPath);
    },
    { id: SYNC_PLUGIN_ID, targetPath: vaultPath },
  );
}

async function listDeletedOnPage(page: Page): Promise<readonly DecryptedRevisionEntry[]> {
  return page.evaluate(async (id) => {
    const win = globalThis as unknown as RendererWindowWithRecoveryPlugin;
    const plugin = win.app?.plugins?.plugins[id];
    if (!plugin) throw new Error(`Plugin "${id}" is not loaded`);
    return await plugin.listDeletedFiles();
  }, SYNC_PLUGIN_ID);
}

async function restoreRevisionOnPage(
  page: Page,
  options: RestorePeerRevisionOptions,
): Promise<RestorePeerRevisionOutcome> {
  const raw = await page.evaluate(
    async ({ id, opts }) => {
      const win = globalThis as unknown as RendererWindowWithRecoveryPlugin;
      const plugin = win.app?.plugins?.plugins[id];
      if (!plugin) throw new Error(`Plugin "${id}" is not loaded`);
      return await plugin.restoreRevision(opts);
    },
    { id: SYNC_PLUGIN_ID, opts: options },
  );
  return {
    fileId: raw.fileId,
    restoredFromRev: raw.restoredFromRev,
    targetPath: raw.targetPath,
    plainSha256: raw.plainSha256,
    plainSize: raw.plainSize,
    diagnostics: parseDiagnosticsPayload(raw.diagnostics),
  };
}

async function exportBackupOnPage(
  page: Page,
  options?: PeerBackupPassphraseOptions,
): Promise<Uint8Array<ArrayBuffer>> {
  const base64 = await page.evaluate(
    async ({ id, opts }) => {
      const win = globalThis as unknown as RendererWindowWithRecoveryPlugin;
      const plugin = win.app?.plugins?.plugins[id];
      if (!plugin) throw new Error(`Plugin "${id}" is not loaded`);
      const bytes = await plugin.exportBackupArchive(opts);
      const chunkSize = 0x8000;
      let binary = "";
      for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
        const slice = bytes.subarray(offset, offset + chunkSize);
        binary += String.fromCharCode(...slice);
      }
      return win.btoa(binary);
    },
    { id: SYNC_PLUGIN_ID, opts: options },
  );
  const decoded = Buffer.from(base64, "base64");
  const out = new Uint8Array(decoded.byteLength);
  out.set(decoded);
  return out;
}

async function restoreBackupOnPage(
  page: Page,
  archiveBytes: Uint8Array,
  options?: PeerBackupPassphraseOptions,
): Promise<{ readonly restoredFiles: number }> {
  const encoded = Buffer.from(
    archiveBytes.buffer,
    archiveBytes.byteOffset,
    archiveBytes.byteLength,
  ).toString("base64");
  return page.evaluate(
    async ({ id, b64, opts }) => {
      const win = globalThis as unknown as RendererWindowWithRecoveryPlugin;
      const plugin = win.app?.plugins?.plugins[id];
      if (!plugin) throw new Error(`Plugin "${id}" is not loaded`);
      const raw = win.atob(b64);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) {
        bytes[i] = raw.charCodeAt(i);
      }
      return await plugin.restoreBackupArchive(bytes, opts);
    },
    { id: SYNC_PLUGIN_ID, b64: encoded, opts: options },
  );
}

export function createCdpRecoveryActions(page: Page): ObsidianCdpRecoveryActions {
  return {
    configureBulkDeleteThreshold: (threshold) => configureThresholdOnPage(page, threshold),
    approvePendingBulkDelete: () => approveBulkDeleteOnPage(page),
    listFileHistory: (vaultPath) => listHistoryOnPage(page, vaultPath),
    listDeletedFiles: () => listDeletedOnPage(page),
    restoreRevision: (options) => restoreRevisionOnPage(page, options),
    exportBackupArchive: (options) => exportBackupOnPage(page, options),
    restoreBackupArchive: (archiveBytes, options) =>
      restoreBackupOnPage(page, archiveBytes, options),
  };
}
