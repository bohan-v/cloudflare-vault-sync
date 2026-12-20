import { AES_GCM_IV_BYTES, AES_GCM_TAG_BYTES } from "../crypto/aead.js";
import { toArrayBufferBytes, utf8Decode, utf8Encode } from "../crypto/bytes.js";
import { SHA256_HEX_RE, sha256Hex } from "../crypto/hash.js";
import type { WrappedMasterKeyBundle } from "../crypto/passphrase.js";
import { canonicalCaseKey, validateVaultPath } from "../path-policy.js";

export const BACKUP_ARCHIVE_MAGIC = "OCSBAK01" as const;
export const MAGIC_BYTES = utf8Encode(BACKUP_ARCHIVE_MAGIC);
export const BACKUP_AAD_DOMAIN = "ocs/v1/backup-archive-aad";
const MAX_HEADER_JSON_BYTES = 65_536;

export interface BackupArchiveHeader {
  readonly formatVersion: 1;
  readonly keyMode: "vmk" | "passphrase";
  readonly vaultId: string;
  readonly wrappedMasterKey?: WrappedMasterKeyBundle;
}

export interface BackupArchiveFileEntry {
  readonly path: string;
  readonly mtime: number;
  readonly ctime: number;
  readonly plainSha256: string;
  readonly plainSize: number;
  readonly offset: number;
  readonly length: number;
}

export interface BackupArchiveManifest {
  readonly version: 1;
  readonly vaultId: string;
  readonly exportedAt: string;
  readonly files: readonly BackupArchiveFileEntry[];
}

export function parseOuterArchiveEnvelope(archiveBytes: Uint8Array): {
  readonly header: BackupArchiveHeader;
  readonly headerJsonBytes: Uint8Array<ArrayBuffer>;
  readonly iv: Uint8Array<ArrayBuffer>;
  readonly cipherBytes: Uint8Array<ArrayBuffer>;
} {
  const minBytes = MAGIC_BYTES.byteLength + 4 + 2 + AES_GCM_IV_BYTES + AES_GCM_TAG_BYTES;
  if (archiveBytes.byteLength < minBytes) {
    throw new Error("Invalid backup archive: truncated outer envelope");
  }
  for (let i = 0; i < MAGIC_BYTES.byteLength; i += 1) {
    if (archiveBytes[i] !== MAGIC_BYTES[i]) {
      throw new Error("Invalid backup archive: magic header OCSBAK01 mismatch");
    }
  }
  const view = new DataView(archiveBytes.buffer, archiveBytes.byteOffset, archiveBytes.byteLength);
  const headerLen = view.getUint32(MAGIC_BYTES.byteLength, false);
  const headerStart = MAGIC_BYTES.byteLength + 4;
  const ivStart = headerStart + headerLen;
  const cipherStart = ivStart + AES_GCM_IV_BYTES;
  if (
    headerLen === 0 ||
    headerLen > MAX_HEADER_JSON_BYTES ||
    cipherStart + AES_GCM_TAG_BYTES > archiveBytes.byteLength
  ) {
    throw new Error("Invalid backup archive: malformed header length");
  }
  const headerJsonBytes = toArrayBufferBytes(archiveBytes.subarray(headerStart, ivStart));
  const parsed: unknown = JSON.parse(utf8Decode(headerJsonBytes));
  const rec = (
    typeof parsed === "object" && parsed !== null ? parsed : {}
  ) as Partial<BackupArchiveHeader>;
  if (
    Array.isArray(parsed) ||
    rec.formatVersion !== 1 ||
    (rec.keyMode !== "vmk" && rec.keyMode !== "passphrase") ||
    typeof rec.vaultId !== "string" ||
    rec.vaultId.trim().length === 0
  ) {
    throw new Error("Unsupported backup archive header version or fields");
  }
  return {
    header: rec as BackupArchiveHeader,
    headerJsonBytes,
    iv: toArrayBufferBytes(archiveBytes.subarray(ivStart, cipherStart)),
    cipherBytes: toArrayBufferBytes(archiveBytes.subarray(cipherStart)),
  };
}

async function verifySingleBackupFile(
  file: BackupArchiveFileEntry,
  payloadSection: Uint8Array,
  seenCaseKeys: Set<string>,
): Promise<{ readonly entry: BackupArchiveFileEntry; readonly bytes: Uint8Array<ArrayBuffer> }> {
  const pathCheck = validateVaultPath(file.path);
  if (!pathCheck.valid || pathCheck.excluded || pathCheck.normalizedPath !== file.path) {
    throw new Error(`Backup archive contains invalid file path "${String(file.path)}"`);
  }
  const caseKey = canonicalCaseKey(file.path);
  if (seenCaseKeys.has(caseKey)) {
    throw new Error(`Backup archive contains colliding path "${file.path}"`);
  }
  seenCaseKeys.add(caseKey);
  if (
    !SHA256_HEX_RE.test(file.plainSha256) ||
    !Number.isSafeInteger(file.offset) ||
    !Number.isSafeInteger(file.length) ||
    file.offset < 0 ||
    file.length < 0 ||
    file.length !== file.plainSize ||
    file.offset + file.length > payloadSection.byteLength
  ) {
    throw new Error(`Backup archive entry "${file.path}" has invalid bounds`);
  }
  const bytes = toArrayBufferBytes(payloadSection.subarray(file.offset, file.offset + file.length));
  if ((await sha256Hex(bytes)) !== file.plainSha256) {
    throw new Error(`Backup archive SHA-256 integrity mismatch for "${file.path}"`);
  }
  return { entry: file, bytes };
}

export async function verifyDecodedManifestAndPayloads(
  innerPlaintext: Uint8Array<ArrayBuffer>,
  expectedVaultId: string,
): Promise<{
  readonly manifest: BackupArchiveManifest;
  readonly verifiedFiles: ReadonlyArray<{
    readonly entry: BackupArchiveFileEntry;
    readonly bytes: Uint8Array<ArrayBuffer>;
  }>;
}> {
  if (innerPlaintext.byteLength < 4) {
    throw new Error("Corrupted backup archive inner payload");
  }
  const manifestLen = new DataView(
    innerPlaintext.buffer,
    innerPlaintext.byteOffset,
    innerPlaintext.byteLength,
  ).getUint32(0, false);
  const payloadOffset = 4 + manifestLen;
  if (payloadOffset > innerPlaintext.byteLength) {
    throw new Error("Backup archive manifest length exceeds decrypted payload");
  }
  const manifestRaw: unknown = JSON.parse(utf8Decode(innerPlaintext.subarray(4, payloadOffset)));
  const manifest = manifestRaw as Partial<BackupArchiveManifest>;
  if (
    manifest.version !== 1 ||
    manifest.vaultId !== expectedVaultId ||
    typeof manifest.exportedAt !== "string" ||
    !Array.isArray(manifest.files)
  ) {
    throw new Error("Backup archive manifest failed structural validation");
  }

  const payloadSection = innerPlaintext.subarray(payloadOffset);
  const seenCaseKeys = new Set<string>();
  const verifiedFiles: Array<{
    readonly entry: BackupArchiveFileEntry;
    readonly bytes: Uint8Array<ArrayBuffer>;
  }> = [];
  for (const file of manifest.files as BackupArchiveFileEntry[]) {
    verifiedFiles.push(await verifySingleBackupFile(file, payloadSection, seenCaseKeys));
  }
  return { manifest: manifest as BackupArchiveManifest, verifiedFiles };
}
