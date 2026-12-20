import { isSupportedProtocolVersion, PROTOCOL_VERSION, type ProtocolVersion } from "@ocs/protocol";

export interface SyncRuntimeMetadata {
  readonly protocolVersion: ProtocolVersion;
}

export function getSyncRuntimeMetadata(): SyncRuntimeMetadata {
  return {
    protocolVersion: PROTOCOL_VERSION,
  };
}

export function isCompatibleServerProtocol(
  serverVersion: unknown,
): serverVersion is ProtocolVersion {
  return isSupportedProtocolVersion(serverVersion);
}

export {
  AEAD_WIRE_VERSION,
  type AeadEnvelope,
  AES_GCM_IV_BYTES,
  AES_GCM_TAG_BYTES,
  type BlobAadContext,
  decryptBlob,
  decryptMetadata,
  type EncryptBlobAadInput,
  type EncryptedBlob,
  encodeBlobAad,
  encodeMetadataAad,
  encryptBlob,
  encryptMetadata,
  type MetadataAadContext,
  packAeadEnvelope,
  unpackAeadEnvelope,
} from "./crypto/aead.js";
export {
  decodeBase64Url,
  encodeBase64Url,
  encodeCanonicalAad,
  encodeUint32BE,
  encodeUint64BE,
  toArrayBufferBytes,
  utf8Decode,
  utf8Encode,
} from "./crypto/bytes.js";
export { SHA256_HEX_RE, sha256Bytes, sha256Hex } from "./crypto/hash.js";
export {
  assertVaultMasterKey,
  decodeVaultMasterKey,
  deriveVaultSubkeys,
  encodeVaultMasterKey,
  generateVaultMasterKey,
  HKDF_INFO_BACKUP,
  HKDF_INFO_CONTENT,
  HKDF_INFO_METADATA,
  VAULT_MASTER_KEY_BYTES,
  type VaultMasterKey,
  type VaultSubkeys,
} from "./crypto/keys.js";
export {
  ARGON2_SALT_BYTES,
  type Argon2idParams,
  DEFAULT_ARGON2ID_PARAMS,
  unwrapMasterKeyWithPassphrase,
  WRAPPED_KEY_BUNDLE_VERSION,
  type WrapMasterKeyOptions,
  type WrappedMasterKeyBundle,
  wrapMasterKeyWithPassphrase,
} from "./crypto/passphrase.js";
export {
  type HandshakeNegotiationResult,
  type NegotiateHandshakeOptions,
  negotiateHandshake,
  resolveHandshakeUrl,
} from "./handshake-client.js";
export type {
  HttpTransport,
  HttpTransportRequest,
  HttpTransportResponse,
  SecretStore,
} from "./ports.js";
