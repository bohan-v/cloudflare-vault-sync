import { decodeBase64Url, encodeBase64Url, toArrayBufferBytes, utf8Encode } from "./bytes.js";

export const VAULT_MASTER_KEY_BYTES = 32;

export const HKDF_INFO_CONTENT = "ocs/v1/content";
export const HKDF_INFO_METADATA = "ocs/v1/metadata";
export const HKDF_INFO_BACKUP = "ocs/v1/backup";

export type VaultMasterKey = Uint8Array;

export interface VaultSubkeys {
  readonly contentKey: CryptoKey;
  readonly metadataKey: CryptoKey;
  readonly backupKey: CryptoKey;
}

const HKDF_EMPTY_SALT = new Uint8Array(32);

export function assertVaultMasterKey(vmk: Uint8Array): void {
  if (!(vmk instanceof Uint8Array) || vmk.byteLength !== VAULT_MASTER_KEY_BYTES) {
    throw new RangeError(
      `VaultMasterKey must be ${VAULT_MASTER_KEY_BYTES} bytes, got ${vmk?.byteLength ?? 0}`,
    );
  }
}

export function generateVaultMasterKey(): Uint8Array<ArrayBuffer> {
  const key = new Uint8Array(VAULT_MASTER_KEY_BYTES);
  globalThis.crypto.getRandomValues(key);
  return key;
}

export function encodeVaultMasterKey(vmk: VaultMasterKey): string {
  assertVaultMasterKey(vmk);
  return encodeBase64Url(vmk);
}

export function decodeVaultMasterKey(encoded: string): Uint8Array<ArrayBuffer> {
  const decoded = decodeBase64Url(encoded);
  assertVaultMasterKey(decoded);
  return decoded;
}

async function deriveAesGcmSubkey(baseKey: CryptoKey, infoLabel: string): Promise<CryptoKey> {
  return globalThis.crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: HKDF_EMPTY_SALT,
      info: utf8Encode(infoLabel),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function deriveVaultSubkeys(vmk: VaultMasterKey): Promise<VaultSubkeys> {
  assertVaultMasterKey(vmk);
  const baseKey = await globalThis.crypto.subtle.importKey(
    "raw",
    toArrayBufferBytes(vmk),
    "HKDF",
    false,
    ["deriveKey"],
  );

  const [contentKey, metadataKey, backupKey] = await Promise.all([
    deriveAesGcmSubkey(baseKey, HKDF_INFO_CONTENT),
    deriveAesGcmSubkey(baseKey, HKDF_INFO_METADATA),
    deriveAesGcmSubkey(baseKey, HKDF_INFO_BACKUP),
  ]);

  return { contentKey, metadataKey, backupKey };
}
