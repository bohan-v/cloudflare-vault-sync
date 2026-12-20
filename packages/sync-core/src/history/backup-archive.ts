import { AES_GCM_IV_BYTES, AES_GCM_TAG_BYTES } from "../crypto/aead.js";
import { encodeCanonicalAad, encodeUint32BE, utf8Encode } from "../crypto/bytes.js";
import { sha256Hex } from "../crypto/hash.js";
import { deriveVaultSubkeys, generateVaultMasterKey, type VaultMasterKey } from "../crypto/keys.js";
import {
  type Argon2idParams,
  unwrapMasterKeyWithPassphrase,
  wrapMasterKeyWithPassphrase,
} from "../crypto/passphrase.js";
import { validateVaultPath } from "../path-policy.js";
import type { Clock, VaultStorage } from "../ports.js";
import {
  BACKUP_AAD_DOMAIN,
  BACKUP_ARCHIVE_MAGIC,
  type BackupArchiveFileEntry,
  type BackupArchiveHeader,
  type BackupArchiveManifest,
  MAGIC_BYTES,
  parseOuterArchiveEnvelope,
  verifyDecodedManifestAndPayloads,
} from "./backup-codec.js";

export {
  BACKUP_ARCHIVE_MAGIC,
  type BackupArchiveFileEntry,
  type BackupArchiveHeader,
  type BackupArchiveManifest,
};

export interface ExportEncryptedBackupOptions {
  readonly vaultId: string;
  readonly vaultStorage: VaultStorage;
  readonly vaultMasterKey?: VaultMasterKey;
  readonly passphrase?: string;
  readonly argon2Params?: Argon2idParams;
  readonly clock?: Clock;
  readonly customConfigDir?: string;
}

export interface RestoreEncryptedBackupOptions {
  readonly archiveBytes: Uint8Array;
  readonly vaultStorage: VaultStorage;
  readonly vaultMasterKey?: VaultMasterKey;
  readonly passphrase?: string;
  readonly expectedVaultId?: string;
}

export interface RestoreEncryptedBackupResult {
  readonly vaultId: string;
  readonly exportedAt: string;
  readonly restoredFiles: number;
}

async function resolveExportKeyAndHeader(
  options: ExportEncryptedBackupOptions,
): Promise<{ readonly backupKey: CryptoKey; readonly header: BackupArchiveHeader }> {
  const vaultId = options.vaultId.trim();
  if (vaultId.length === 0) throw new RangeError("vaultId must be a non-empty string");
  const baseVmk =
    options.vaultMasterKey ??
    (options.passphrase !== undefined ? generateVaultMasterKey() : undefined);
  if (!baseVmk) {
    throw new Error("Either vaultMasterKey or passphrase is required to export a backup archive");
  }
  const { backupKey } = await deriveVaultSubkeys(baseVmk);
  if (options.passphrase !== undefined) {
    const wrappedMasterKey = await wrapMasterKeyWithPassphrase(
      baseVmk,
      options.passphrase,
      options.argon2Params ? { params: options.argon2Params } : {},
    );
    return {
      backupKey,
      header: { formatVersion: 1, keyMode: "passphrase", vaultId, wrappedMasterKey },
    };
  }
  return { backupKey, header: { formatVersion: 1, keyMode: "vmk", vaultId } };
}

async function readLiveVaultBundle(options: ExportEncryptedBackupOptions): Promise<{
  readonly entries: BackupArchiveFileEntry[];
  readonly payloadBytes: Uint8Array<ArrayBuffer>;
}> {
  const rawPaths = await options.vaultStorage.listFiles();
  const pathOpts =
    options.customConfigDir !== undefined
      ? { customConfigDir: options.customConfigDir }
      : undefined;
  const sortedValid: Array<{ readonly rawPath: string; readonly normalizedPath: string }> = [];
  for (const rawPath of rawPaths) {
    const checked = validateVaultPath(rawPath, pathOpts);
    if (checked.valid && !checked.excluded) {
      sortedValid.push({ rawPath, normalizedPath: checked.normalizedPath });
    }
  }
  sortedValid.sort((a, b) => a.normalizedPath.localeCompare(b.normalizedPath));

  const chunks: Uint8Array<ArrayBuffer>[] = [];
  const entries: BackupArchiveFileEntry[] = [];
  let offset = 0;
  for (const item of sortedValid) {
    const stat = await options.vaultStorage.stat(item.rawPath);
    if (stat === null) continue;
    const bytes = await options.vaultStorage.readBinary(item.rawPath);
    entries.push({
      path: item.normalizedPath,
      mtime: stat.mtime,
      ctime: stat.ctime,
      plainSha256: await sha256Hex(bytes),
      plainSize: bytes.byteLength,
      offset,
      length: bytes.byteLength,
    });
    chunks.push(bytes);
    offset += bytes.byteLength;
  }

  const payloadBytes = new Uint8Array(offset);
  let cursor = 0;
  for (const chunk of chunks) {
    payloadBytes.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return { entries, payloadBytes };
}

function packLengthPrefixedPayload(
  headBytes: Uint8Array,
  tailBytes: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(4 + headBytes.byteLength + tailBytes.byteLength);
  out.set(encodeUint32BE(headBytes.byteLength), 0);
  out.set(headBytes, 4);
  out.set(tailBytes, 4 + headBytes.byteLength);
  return out;
}

export async function exportEncryptedBackup(
  options: ExportEncryptedBackupOptions,
): Promise<Uint8Array<ArrayBuffer>> {
  const { backupKey, header } = await resolveExportKeyAndHeader(options);
  const { entries, payloadBytes } = await readLiveVaultBundle(options);
  const exportedAt = new Date((options.clock ?? { now: () => Date.now() }).now()).toISOString();
  const manifest: BackupArchiveManifest = {
    version: 1,
    vaultId: header.vaultId,
    exportedAt,
    files: entries,
  };
  const innerPlaintext = packLengthPrefixedPayload(
    utf8Encode(JSON.stringify(manifest)),
    payloadBytes,
  );
  const headerJsonBytes = utf8Encode(JSON.stringify(header));
  const aad = encodeCanonicalAad(BACKUP_AAD_DOMAIN, [MAGIC_BYTES, headerJsonBytes]);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES));
  const cipherBuf = await globalThis.crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad, tagLength: AES_GCM_TAG_BYTES * 8 },
    backupKey,
    innerPlaintext,
  );
  const cipherBytes = new Uint8Array(cipherBuf);
  const headerLenBytes = encodeUint32BE(headerJsonBytes.byteLength);

  const archive = new Uint8Array(
    MAGIC_BYTES.byteLength +
      4 +
      headerJsonBytes.byteLength +
      AES_GCM_IV_BYTES +
      cipherBytes.byteLength,
  );
  let pos = 0;
  archive.set(MAGIC_BYTES, pos);
  pos += MAGIC_BYTES.byteLength;
  archive.set(headerLenBytes, pos);
  pos += 4;
  archive.set(headerJsonBytes, pos);
  pos += headerJsonBytes.byteLength;
  archive.set(iv, pos);
  pos += AES_GCM_IV_BYTES;
  archive.set(cipherBytes, pos);
  return archive;
}

async function resolveRestoreBackupKey(
  header: BackupArchiveHeader,
  options: RestoreEncryptedBackupOptions,
): Promise<CryptoKey> {
  if (
    header.keyMode === "passphrase" &&
    header.wrappedMasterKey &&
    options.passphrase !== undefined
  ) {
    const vmk = await unwrapMasterKeyWithPassphrase(header.wrappedMasterKey, options.passphrase);
    return (await deriveVaultSubkeys(vmk)).backupKey;
  }
  if (options.vaultMasterKey) {
    return (await deriveVaultSubkeys(options.vaultMasterKey)).backupKey;
  }
  throw new Error(
    header.keyMode === "passphrase"
      ? "Passphrase or vaultMasterKey is required to restore this backup archive"
      : "vaultMasterKey is required to restore a VMK-encrypted backup archive",
  );
}

export async function restoreEncryptedBackup(
  options: RestoreEncryptedBackupOptions,
): Promise<RestoreEncryptedBackupResult> {
  const outer = parseOuterArchiveEnvelope(options.archiveBytes);
  if (options.expectedVaultId !== undefined && outer.header.vaultId !== options.expectedVaultId) {
    throw new Error(
      `Backup archive vaultId "${outer.header.vaultId}" does not match "${options.expectedVaultId}"`,
    );
  }
  const backupKey = await resolveRestoreBackupKey(outer.header, options);
  const aad = encodeCanonicalAad(BACKUP_AAD_DOMAIN, [MAGIC_BYTES, outer.headerJsonBytes]);
  const plainBuf = await globalThis.crypto.subtle.decrypt(
    { name: "AES-GCM", iv: outer.iv, additionalData: aad, tagLength: AES_GCM_TAG_BYTES * 8 },
    backupKey,
    outer.cipherBytes,
  );
  const { manifest, verifiedFiles } = await verifyDecodedManifestAndPayloads(
    new Uint8Array(plainBuf),
    outer.header.vaultId,
  );
  for (const item of verifiedFiles) {
    await options.vaultStorage.writeBinary(item.entry.path, item.bytes, {
      mtime: item.entry.mtime,
      ctime: item.entry.ctime,
    });
  }
  return {
    vaultId: manifest.vaultId,
    exportedAt: manifest.exportedAt,
    restoredFiles: verifiedFiles.length,
  };
}
