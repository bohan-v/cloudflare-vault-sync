import type { Page } from "playwright-core";

interface RendererVaultFile {
  readonly path: string;
}

interface RendererDataAdapter {
  list(folderPath: string): Promise<{ readonly files: string[]; readonly folders: string[] }>;
  readBinary(normalizedPath: string): Promise<ArrayBuffer>;
}

interface RendererVault {
  readonly configDir?: string;
  readonly adapter: RendererDataAdapter;
  getAbstractFileByPath(path: string): (RendererVaultFile & { children?: unknown[] }) | null;
  createFolder(path: string): Promise<unknown>;
  create(path: string, data: string): Promise<RendererVaultFile>;
  createBinary(path: string, data: ArrayBuffer): Promise<RendererVaultFile>;
  modify(file: RendererVaultFile, data: string): Promise<void>;
  modifyBinary(file: RendererVaultFile, data: ArrayBuffer): Promise<void>;
  rename(file: RendererVaultFile, newPath: string): Promise<void>;
  delete(file: RendererVaultFile, force?: boolean): Promise<void>;
}

interface RendererWindowWithVault {
  atob(encoded: string): string;
  btoa(raw: string): string;
  app?: {
    vault?: RendererVault;
  };
}

export interface ObsidianCdpVaultOps {
  vaultCreateModify(vaultPath: string, content: string | Uint8Array): Promise<void>;
  vaultRename(oldPath: string, newPath: string): Promise<void>;
  vaultDelete(vaultPath: string): Promise<void>;
  vaultListFiles(): Promise<readonly string[]>;
  vaultReadBinary(vaultPath: string): Promise<Uint8Array<ArrayBuffer>>;
}

async function createModifyTextOnPage(page: Page, vaultPath: string, text: string): Promise<void> {
  await page.evaluate(
    async ({ targetPath, body }) => {
      const win = globalThis as unknown as RendererWindowWithVault;
      const vault = win.app?.vault;
      if (!vault) throw new Error("Obsidian app.vault is unavailable");

      const parts = targetPath.split("/");
      let folder = "";
      for (let i = 0; i < parts.length - 1; i += 1) {
        const seg = parts[i];
        if (!seg) continue;
        folder = folder.length === 0 ? seg : `${folder}/${seg}`;
        if (!vault.getAbstractFileByPath(folder)) {
          await vault.createFolder(folder).catch(() => undefined);
        }
      }

      const existing = vault.getAbstractFileByPath(targetPath);
      if (existing && !Array.isArray(existing.children)) {
        await vault.modify(existing, body);
      } else {
        await vault.create(targetPath, body);
      }
    },
    { targetPath: vaultPath, body: text },
  );
}

async function createModifyBinaryOnPage(
  page: Page,
  vaultPath: string,
  bytes: Uint8Array,
): Promise<void> {
  const b64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  await page.evaluate(
    async ({ targetPath, encoded }) => {
      const win = globalThis as unknown as RendererWindowWithVault;
      const vault = win.app?.vault;
      if (!vault) throw new Error("Obsidian app.vault is unavailable");

      const parts = targetPath.split("/");
      let folder = "";
      for (let i = 0; i < parts.length - 1; i += 1) {
        const seg = parts[i];
        if (!seg) continue;
        folder = folder.length === 0 ? seg : `${folder}/${seg}`;
        if (!vault.getAbstractFileByPath(folder)) {
          await vault.createFolder(folder).catch(() => undefined);
        }
      }

      const raw = win.atob(encoded);
      const decoded = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) decoded[i] = raw.charCodeAt(i);

      const existing = vault.getAbstractFileByPath(targetPath);
      if (existing && !Array.isArray(existing.children)) {
        await vault.modifyBinary(existing, decoded.buffer);
      } else {
        await vault.createBinary(targetPath, decoded.buffer);
      }
    },
    { targetPath: vaultPath, encoded: b64 },
  );
}

async function renameVaultFileOnPage(
  page: Page,
  peerLabel: string,
  oldPath: string,
  newPath: string,
): Promise<void> {
  await page.evaluate(
    async ({ fromPath, toPath, label }) => {
      const win = globalThis as unknown as RendererWindowWithVault;
      const vault = win.app?.vault;
      if (!vault) throw new Error(`Obsidian app.vault unavailable on "${label}"`);

      let file = vault.getAbstractFileByPath(fromPath);
      for (let attempt = 0; !file && attempt < 25; attempt += 1) {
        await new Promise((r) => setTimeout(r, 80));
        file = vault.getAbstractFileByPath(fromPath);
      }
      if (!file || Array.isArray(file.children)) {
        throw new Error(`Vault file "${fromPath}" not found in app.vault on "${label}"`);
      }

      const parts = toPath.split("/");
      let folder = "";
      for (let i = 0; i < parts.length - 1; i += 1) {
        const seg = parts[i];
        if (!seg) continue;
        folder = folder.length === 0 ? seg : `${folder}/${seg}`;
        if (!vault.getAbstractFileByPath(folder)) {
          await vault.createFolder(folder).catch(() => undefined);
        }
      }
      await vault.rename(file, toPath);
    },
    { fromPath: oldPath, toPath: newPath, label: peerLabel },
  );
}

async function deleteVaultFileOnPage(
  page: Page,
  peerLabel: string,
  vaultPath: string,
): Promise<void> {
  await page.evaluate(
    async ({ targetPath, label }) => {
      const win = globalThis as unknown as RendererWindowWithVault;
      const vault = win.app?.vault;
      if (!vault) throw new Error(`Obsidian app.vault unavailable on "${label}"`);

      let file = vault.getAbstractFileByPath(targetPath);
      for (let attempt = 0; !file && attempt < 25; attempt += 1) {
        await new Promise((r) => setTimeout(r, 80));
        file = vault.getAbstractFileByPath(targetPath);
      }
      if (!file || Array.isArray(file.children)) {
        throw new Error(`Vault file "${targetPath}" not found in app.vault on "${label}"`);
      }
      await vault.delete(file, true);
    },
    { targetPath: vaultPath, label: peerLabel },
  );
}

async function listVaultFilesOnPage(page: Page): Promise<readonly string[]> {
  return page.evaluate(async () => {
    const win = globalThis as unknown as RendererWindowWithVault;
    const vault = win.app?.vault;
    if (!vault) throw new Error("Obsidian app.vault is unavailable");

    const configDir = (vault.configDir || ".obsidian").toLowerCase();
    const isExcluded = (relPath: string): boolean => {
      const segs = relPath.split("/");
      const root = segs[0]?.toLowerCase() ?? "";
      if (root === ".obsidian" || root === ".trash" || root === configDir) return true;
      return segs.some((s) => s.toLowerCase() === ".ds_store");
    };

    const out: string[] = [];
    const queue: string[] = [""];
    while (queue.length > 0) {
      const folder = queue.shift() ?? "";
      const listed = await vault.adapter.list(folder);
      for (const f of listed.files) {
        if (!isExcluded(f)) out.push(f);
      }
      for (const sub of listed.folders) {
        if (!isExcluded(`${sub}/probe`)) queue.push(sub);
      }
    }
    return out.sort();
  });
}

async function readVaultBinaryOnPage(
  page: Page,
  vaultPath: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const b64 = await page.evaluate(async (targetPath) => {
    const win = globalThis as unknown as RendererWindowWithVault;
    const vault = win.app?.vault;
    if (!vault) throw new Error("Obsidian app.vault is unavailable");
    const view = new Uint8Array(await vault.adapter.readBinary(targetPath));
    const chunks: string[] = [];
    const step = 0x8000;
    for (let i = 0; i < view.length; i += step) {
      let seg = "";
      const end = Math.min(view.length, i + step);
      for (let j = i; j < end; j += 1) seg += String.fromCharCode(view[j] ?? 0);
      chunks.push(seg);
    }
    return win.btoa(chunks.join(""));
  }, vaultPath);
  const buf = Buffer.from(b64, "base64");
  const out = new Uint8Array(buf.byteLength);
  out.set(buf);
  return out;
}

export function createCdpVaultOps(page: Page, peerLabel: string): ObsidianCdpVaultOps {
  return {
    vaultCreateModify: (vaultPath, content) =>
      typeof content === "string"
        ? createModifyTextOnPage(page, vaultPath, content)
        : createModifyBinaryOnPage(page, vaultPath, content),
    vaultRename: (oldPath, newPath) => renameVaultFileOnPage(page, peerLabel, oldPath, newPath),
    vaultDelete: (vaultPath) => deleteVaultFileOnPage(page, peerLabel, vaultPath),
    vaultListFiles: () => listVaultFilesOnPage(page),
    vaultReadBinary: (vaultPath) => readVaultBinaryOnPage(page, vaultPath),
  };
}
