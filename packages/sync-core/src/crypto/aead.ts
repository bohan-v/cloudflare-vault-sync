import { encodeCanonicalAad, encodeUint64BE, toArrayBufferBytes, utf8Encode } from "./bytes.js";
import { SHA256_HEX_RE, sha256Hex } from "./hash.js";

export const AES_GCM_IV_BYTES = 12;
export const AES_GCM_TAG_BYTES = 16;
export const AEAD_WIRE_VERSION = 1;

const BLOB_AAD_DOMAIN = "ocs/v1/blob-aad";
const METADATA_AAD_DOMAIN = "ocs/v1/meta-aad";

export interface AeadEnvelope {
  readonly iv: Uint8Array<ArrayBuffer>;
  readonly ciphertext: Uint8Array<ArrayBuffer>;
}

export interface EncryptedBlob extends AeadEnvelope {
  readonly plainSha256: string;
}

export interface MetadataAadContext {
  readonly vaultId: string;
  readonly fileId: string;
  readonly rev: number;
}

export interface BlobAadContext extends MetadataAadContext {
  readonly plainSha256: string;
}

export interface EncryptBlobAadInput extends MetadataAadContext {
  readonly plainSha256?: string;
}

function assertNonBlankLabel(value: string, field: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new RangeError(`${field} must be a non-empty string`);
  }
}

function assertSha256Hex(value: string): void {
  if (!SHA256_HEX_RE.test(value)) {
    throw new RangeError("plainSha256 must be a lowercase 64-character SHA-256 hex digest");
  }
}

export function encodeMetadataAad(context: MetadataAadContext): Uint8Array<ArrayBuffer> {
  assertNonBlankLabel(context.vaultId, "vaultId");
  assertNonBlankLabel(context.fileId, "fileId");
  return encodeCanonicalAad(METADATA_AAD_DOMAIN, [
    utf8Encode(context.vaultId),
    utf8Encode(context.fileId),
    encodeUint64BE(context.rev),
  ]);
}

export function encodeBlobAad(context: BlobAadContext): Uint8Array<ArrayBuffer> {
  assertNonBlankLabel(context.vaultId, "vaultId");
  assertNonBlankLabel(context.fileId, "fileId");
  assertSha256Hex(context.plainSha256);
  return encodeCanonicalAad(BLOB_AAD_DOMAIN, [
    utf8Encode(context.vaultId),
    utf8Encode(context.fileId),
    encodeUint64BE(context.rev),
    utf8Encode(context.plainSha256),
  ]);
}

export function packAeadEnvelope(envelope: AeadEnvelope): Uint8Array<ArrayBuffer> {
  if (envelope.iv.byteLength !== AES_GCM_IV_BYTES) {
    throw new RangeError(`IV must be ${AES_GCM_IV_BYTES} bytes`);
  }
  if (envelope.ciphertext.byteLength < AES_GCM_TAG_BYTES) {
    throw new RangeError(`Ciphertext must be at least ${AES_GCM_TAG_BYTES} bytes`);
  }
  const packed = new Uint8Array(1 + AES_GCM_IV_BYTES + envelope.ciphertext.byteLength);
  packed[0] = AEAD_WIRE_VERSION;
  packed.set(envelope.iv, 1);
  packed.set(envelope.ciphertext, 1 + AES_GCM_IV_BYTES);
  return packed;
}

export function unpackAeadEnvelope(packed: Uint8Array): AeadEnvelope {
  const minBytes = 1 + AES_GCM_IV_BYTES + AES_GCM_TAG_BYTES;
  if (packed.byteLength < minBytes) {
    throw new RangeError(`Packed AEAD payload too short (${packed.byteLength} < ${minBytes})`);
  }
  if (packed[0] !== AEAD_WIRE_VERSION) {
    throw new RangeError(`Unsupported AEAD wire version: ${packed[0]}`);
  }
  const iv = toArrayBufferBytes(packed.slice(1, 1 + AES_GCM_IV_BYTES));
  const ciphertext = toArrayBufferBytes(packed.slice(1 + AES_GCM_IV_BYTES));
  return { iv, ciphertext };
}

function normalizeAeadInput(input: AeadEnvelope | Uint8Array): AeadEnvelope {
  if (input instanceof Uint8Array) {
    return unpackAeadEnvelope(input);
  }
  if (input.iv.byteLength !== AES_GCM_IV_BYTES) {
    throw new RangeError(`IV must be ${AES_GCM_IV_BYTES} bytes`);
  }
  if (input.ciphertext.byteLength < AES_GCM_TAG_BYTES) {
    throw new RangeError(`Ciphertext must be at least ${AES_GCM_TAG_BYTES} bytes`);
  }
  return {
    iv: toArrayBufferBytes(input.iv),
    ciphertext: toArrayBufferBytes(input.ciphertext),
  };
}

async function encryptWithAad(
  key: CryptoKey,
  plaintext: Uint8Array,
  aadBytes: Uint8Array<ArrayBuffer>,
): Promise<AeadEnvelope> {
  const iv = new Uint8Array(AES_GCM_IV_BYTES);
  globalThis.crypto.getRandomValues(iv);
  const cipherBuf = await globalThis.crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: aadBytes,
      tagLength: AES_GCM_TAG_BYTES * 8,
    },
    key,
    toArrayBufferBytes(plaintext),
  );
  return { iv, ciphertext: new Uint8Array(cipherBuf) };
}

async function decryptWithAad(
  key: CryptoKey,
  input: AeadEnvelope | Uint8Array,
  aadBytes: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const { iv, ciphertext } = normalizeAeadInput(input);
  const plainBuf = await globalThis.crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: aadBytes,
      tagLength: AES_GCM_TAG_BYTES * 8,
    },
    key,
    ciphertext,
  );
  return new Uint8Array(plainBuf);
}

export async function encryptBlob(
  key: CryptoKey,
  plaintext: Uint8Array,
  aad: EncryptBlobAadInput,
): Promise<EncryptedBlob> {
  const computedSha256 = await sha256Hex(plaintext);
  if (aad.plainSha256 !== undefined && aad.plainSha256 !== computedSha256) {
    throw new Error("encryptBlob plainSha256 mismatch against plaintext bytes");
  }
  const aadBytes = encodeBlobAad({
    vaultId: aad.vaultId,
    fileId: aad.fileId,
    rev: aad.rev,
    plainSha256: computedSha256,
  });
  const envelope = await encryptWithAad(key, plaintext, aadBytes);
  return { ...envelope, plainSha256: computedSha256 };
}

export async function decryptBlob(
  key: CryptoKey,
  encrypted: AeadEnvelope | Uint8Array,
  aad: BlobAadContext,
): Promise<Uint8Array<ArrayBuffer>> {
  const aadBytes = encodeBlobAad(aad);
  const plaintext = await decryptWithAad(key, encrypted, aadBytes);
  const actualSha256 = await sha256Hex(plaintext);
  if (actualSha256 !== aad.plainSha256) {
    throw new Error("decryptBlob integrity mismatch on plainSha256");
  }
  return plaintext;
}

export async function encryptMetadata(
  key: CryptoKey,
  plaintext: Uint8Array,
  aad: MetadataAadContext,
): Promise<AeadEnvelope> {
  return encryptWithAad(key, plaintext, encodeMetadataAad(aad));
}

export async function decryptMetadata(
  key: CryptoKey,
  encrypted: AeadEnvelope | Uint8Array,
  aad: MetadataAadContext,
): Promise<Uint8Array<ArrayBuffer>> {
  return decryptWithAad(key, encrypted, encodeMetadataAad(aad));
}
