import { argon2idAsync } from "@noble/hashes/argon2.js";
import { AES_GCM_IV_BYTES, AES_GCM_TAG_BYTES } from "./aead.js";
import {
  decodeBase64Url,
  encodeBase64Url,
  encodeCanonicalAad,
  encodeUint32BE,
  toArrayBufferBytes,
  utf8Encode,
} from "./bytes.js";
import { assertVaultMasterKey, VAULT_MASTER_KEY_BYTES, type VaultMasterKey } from "./keys.js";

export const ARGON2_SALT_BYTES = 16;
export const WRAPPED_KEY_BUNDLE_VERSION = 1 as const;

const MIN_SALT_BYTES = 16;
const MAX_SALT_BYTES = 64;
const MAX_ARGON2_TIME_COST = 16;
const MAX_ARGON2_PARALLELISM = 8;
const MAX_ARGON2_MEMORY_KIB = 262_144; // 256 MiB ceiling against bundle DoS
const WRAP_AAD_DOMAIN = "ocs/v1/vmk-wrap-aad";

export interface Argon2idParams {
  readonly t: number;
  readonly m: number;
  readonly p: number;
}

export const DEFAULT_ARGON2ID_PARAMS: Argon2idParams = {
  t: 3,
  m: 65_536,
  p: 1,
};

export interface WrappedMasterKeyBundle {
  readonly version: typeof WRAPPED_KEY_BUNDLE_VERSION;
  readonly kdf: "argon2id";
  readonly saltBase64Url: string;
  readonly params: Argon2idParams;
  readonly ivBase64Url: string;
  readonly ciphertextBase64Url: string;
}

export interface WrapMasterKeyOptions {
  readonly salt?: Uint8Array;
  readonly params?: Argon2idParams;
}

function normalizePassphrase(passphrase: string): Uint8Array<ArrayBuffer> {
  if (typeof passphrase !== "string" || passphrase.length === 0) {
    throw new RangeError("Passphrase must be a non-empty string");
  }
  return utf8Encode(passphrase.normalize("NFC"));
}

function assertArgon2Params(params: Argon2idParams, salt: Uint8Array): void {
  if (salt.byteLength < MIN_SALT_BYTES || salt.byteLength > MAX_SALT_BYTES) {
    throw new RangeError(`Argon2id salt must be ${MIN_SALT_BYTES}..${MAX_SALT_BYTES} bytes`);
  }
  if (!Number.isInteger(params.t) || params.t < 1 || params.t > MAX_ARGON2_TIME_COST) {
    throw new RangeError(`Argon2id time cost t must be 1..${MAX_ARGON2_TIME_COST}`);
  }
  if (!Number.isInteger(params.p) || params.p < 1 || params.p > MAX_ARGON2_PARALLELISM) {
    throw new RangeError(`Argon2id parallelism p must be 1..${MAX_ARGON2_PARALLELISM}`);
  }
  const minMemory = Math.max(8 * params.p, 64);
  if (!Number.isInteger(params.m) || params.m < minMemory || params.m > MAX_ARGON2_MEMORY_KIB) {
    throw new RangeError(`Argon2id memory m must be ${minMemory}..${MAX_ARGON2_MEMORY_KIB} KiB`);
  }
}

function encodeWrapAad(salt: Uint8Array, params: Argon2idParams): Uint8Array<ArrayBuffer> {
  return encodeCanonicalAad(WRAP_AAD_DOMAIN, [
    encodeUint32BE(WRAPPED_KEY_BUNDLE_VERSION),
    utf8Encode("argon2id"),
    salt,
    encodeUint32BE(params.t),
    encodeUint32BE(params.m),
    encodeUint32BE(params.p),
  ]);
}

async function deriveKeyEncryptionKey(
  passphrase: string,
  salt: Uint8Array,
  params: Argon2idParams,
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> {
  assertArgon2Params(params, salt);
  const passwordBytes = normalizePassphrase(passphrase);
  const kekBytes = await argon2idAsync(passwordBytes, salt, {
    t: params.t,
    m: params.m,
    p: params.p,
    dkLen: VAULT_MASTER_KEY_BYTES,
  });
  try {
    return await globalThis.crypto.subtle.importKey("raw", kekBytes, "AES-GCM", false, [usage]);
  } finally {
    passwordBytes.fill(0);
    kekBytes.fill(0);
  }
}

export async function wrapMasterKeyWithPassphrase(
  vmk: VaultMasterKey,
  passphrase: string,
  options: WrapMasterKeyOptions = {},
): Promise<WrappedMasterKeyBundle> {
  assertVaultMasterKey(vmk);
  const params: Argon2idParams = options.params
    ? { t: options.params.t, m: options.params.m, p: options.params.p }
    : { ...DEFAULT_ARGON2ID_PARAMS };
  const salt = options.salt
    ? toArrayBufferBytes(options.salt)
    : globalThis.crypto.getRandomValues(new Uint8Array(ARGON2_SALT_BYTES));

  const kek = await deriveKeyEncryptionKey(passphrase, salt, params, "encrypt");
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES));
  const aad = encodeWrapAad(salt, params);
  const cipherBuf = await globalThis.crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad, tagLength: AES_GCM_TAG_BYTES * 8 },
    kek,
    toArrayBufferBytes(vmk),
  );

  return {
    version: WRAPPED_KEY_BUNDLE_VERSION,
    kdf: "argon2id",
    saltBase64Url: encodeBase64Url(salt),
    params,
    ivBase64Url: encodeBase64Url(iv),
    ciphertextBase64Url: encodeBase64Url(new Uint8Array(cipherBuf)),
  };
}

export async function unwrapMasterKeyWithPassphrase(
  bundle: WrappedMasterKeyBundle,
  passphrase: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (bundle.version !== WRAPPED_KEY_BUNDLE_VERSION || bundle.kdf !== "argon2id") {
    throw new RangeError("Unsupported wrapped master key bundle version or KDF");
  }
  const salt = decodeBase64Url(bundle.saltBase64Url);
  const iv = decodeBase64Url(bundle.ivBase64Url);
  const ciphertext = decodeBase64Url(bundle.ciphertextBase64Url);
  if (iv.byteLength !== AES_GCM_IV_BYTES) {
    throw new RangeError(`Invalid wrapped bundle IV length: ${iv.byteLength}`);
  }
  if (ciphertext.byteLength !== VAULT_MASTER_KEY_BYTES + AES_GCM_TAG_BYTES) {
    throw new RangeError(`Invalid wrapped bundle ciphertext length: ${ciphertext.byteLength}`);
  }

  const kek = await deriveKeyEncryptionKey(passphrase, salt, bundle.params, "decrypt");
  const aad = encodeWrapAad(salt, bundle.params);
  const plainBuf = await globalThis.crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: aad, tagLength: AES_GCM_TAG_BYTES * 8 },
    kek,
    ciphertext,
  );
  const vmk = new Uint8Array(plainBuf);
  assertVaultMasterKey(vmk);
  return vmk;
}
