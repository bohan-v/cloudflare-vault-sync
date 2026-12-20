import {
  isExcludedVaultPath,
  toArrayBufferBytes,
  type VaultFileStat,
  type VaultStorage,
  type VaultWriteOptions,
} from "@ocs/sync-core";
import type { App, DataAdapter, EventRef, TAbstractFile, Vault } from "obsidian";

function sliceExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const normalized = toArrayBufferBytes(bytes);
  if (normalized.byteOffset === 0 && normalized.byteLength === normalized.buffer.byteLength) {
    return normalized.buffer;
  }
  return normalized.buffer.slice(
    normalized.byteOffset,
    normalized.byteOffset + normalized.byteLength,
  );
}

async function ensureParentFoldersExist(adapter: DataAdapter, filePath: string): Promise<void> {
  const parts = filePath.split("/");
  if (parts.length <= 1) {
    return;
  }
  let current = "";
  for (let i = 0; i < parts.length - 1; i += 1) {
    const seg = parts[i];
    if (!seg) continue;
    current = current.length === 0 ? seg : `${current}/${seg}`;
    const exists = await adapter.exists(current);
    if (!exists) {
      await adapter.mkdir(current);
    }
  }
}

export class ObsidianVaultStorageAdapter implements VaultStorage {
  private readonly vault: Vault;

  constructor(vault: Vault) {
    this.vault = vault;
  }

  get configDir(): string {
    return this.vault.configDir || ".obsidian";
  }

  async listFiles(): Promise<readonly string[]> {
    const adapter = this.vault.adapter;
    const files: string[] = [];
    const queue: string[] = [""];
    const customConfigDir = this.configDir;

    while (queue.length > 0) {
      const folder = queue.shift() ?? "";
      const listed = await adapter.list(folder);
      for (const filePath of listed.files) {
        if (!isExcludedVaultPath(filePath, { customConfigDir })) {
          files.push(filePath);
        }
      }
      for (const subFolder of listed.folders) {
        if (!isExcludedVaultPath(`${subFolder}/probe`, { customConfigDir })) {
          queue.push(subFolder);
        }
      }
    }
    return files;
  }

  async stat(path: string): Promise<VaultFileStat | null> {
    const info = await this.vault.adapter.stat(path);
    if (info?.type !== "file") {
      return null;
    }
    return {
      size: info.size,
      mtime: info.mtime,
      ctime: info.ctime,
    };
  }

  async readBinary(path: string): Promise<Uint8Array<ArrayBuffer>> {
    const buffer = await this.vault.adapter.readBinary(path);
    return new Uint8Array(buffer);
  }

  async writeBinary(
    path: string,
    data: Uint8Array<ArrayBuffer>,
    options?: VaultWriteOptions,
  ): Promise<void> {
    const adapter = this.vault.adapter;
    await ensureParentFoldersExist(adapter, path);
    const writeOpts =
      options?.mtime !== undefined || options?.ctime !== undefined
        ? {
            ...(options.mtime !== undefined ? { mtime: options.mtime } : {}),
            ...(options.ctime !== undefined ? { ctime: options.ctime } : {}),
          }
        : undefined;
    await adapter.writeBinary(path, sliceExactArrayBuffer(data), writeOpts);
  }

  async remove(path: string): Promise<void> {
    const adapter = this.vault.adapter;
    if (await adapter.exists(path)) {
      await adapter.remove(path);
    }
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    const adapter = this.vault.adapter;
    await ensureParentFoldersExist(adapter, newPath);
    await adapter.rename(oldPath, newPath);
  }
}

function isFolderLike(entry: TAbstractFile): boolean {
  return "children" in entry && Array.isArray((entry as { children?: unknown }).children);
}

export interface VaultMutationHandlers {
  readonly customConfigDir?: string;
  readonly onFileMutated: (path: string) => void;
  readonly onFileRenamed: (oldPath: string, newPath: string) => void;
}

export function attachVaultMutationListeners(
  vault: Vault | undefined,
  handlers: VaultMutationHandlers,
): () => void {
  if (!vault || typeof vault.on !== "function") {
    return () => undefined;
  }
  const opts =
    handlers.customConfigDir !== undefined
      ? { customConfigDir: handlers.customConfigDir }
      : undefined;

  const notifyIfIncluded = (file: TAbstractFile) => {
    if (isFolderLike(file) || isExcludedVaultPath(file.path, opts)) {
      return;
    }
    handlers.onFileMutated(file.path);
  };

  const refs: EventRef[] = [
    vault.on("create", notifyIfIncluded),
    vault.on("modify", notifyIfIncluded),
    vault.on("delete", notifyIfIncluded),
    vault.on("rename", (file, oldPath) => {
      if (isFolderLike(file)) return;
      const oldExcl = isExcludedVaultPath(oldPath, opts);
      const newExcl = isExcludedVaultPath(file.path, opts);
      if (!oldExcl && !newExcl) {
        handlers.onFileRenamed(oldPath, file.path);
      } else if (!oldExcl || !newExcl) {
        handlers.onFileMutated(newExcl ? oldPath : file.path);
      }
    }),
  ];

  return () => {
    const offref = (vault as { offref?: (ref: EventRef) => void }).offref;
    if (typeof offref === "function") {
      for (const ref of refs) {
        offref.call(vault, ref);
      }
    }
  };
}

export function resolvePluginVaultStorage(
  app: App | undefined,
  override?: VaultStorage,
): { readonly vaultStorage: VaultStorage; readonly customConfigDir: string } {
  const vault = (app as { vault?: App["vault"] } | undefined)?.vault;
  const customConfigDir = vault?.configDir || ".obsidian";
  if (override) {
    return { vaultStorage: override, customConfigDir };
  }
  if (vault?.adapter) {
    return { vaultStorage: new ObsidianVaultStorageAdapter(vault), customConfigDir };
  }
  return {
    customConfigDir,
    vaultStorage: {
      listFiles: async () => [],
      stat: async () => null,
      readBinary: async () => new Uint8Array(0),
      writeBinary: async () => undefined,
      remove: async () => undefined,
    },
  };
}
