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
  type CheckoutReconcileSummary,
  type ReconcileCheckoutSelectionParams,
  reconcileCheckoutSelection,
} from "./checkout/checkout-reconciler.js";
export {
  hasSelectiveCheckoutRestrictions,
  isPathSelectedByPolicy,
  matchesCheckoutPrefix,
  type NormalizedSelectiveCheckoutPolicy,
  normalizeCheckoutPrefix,
  normalizeSelectiveCheckoutPolicy,
  type SelectiveCheckoutPolicy,
  type UpdateSelectiveCheckoutOptions,
} from "./checkout/selective-checkout.js";
export {
  appendPreservedConflict,
  formatConflictCopyPath,
  formatConflictUtcTimestamp,
  MAX_RECENT_CONFLICTS,
  type PreservedConflictRecord,
  type PreservedConflictResolution,
  resolveUniqueConflictCopyPath,
  sanitizeConflictDeviceShort,
} from "./conflict/conflict-namer.js";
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
  type CreatePairingCodeClientOptions,
  createPairingCode,
  type ListDevicesClientOptions,
  listDevices,
  type PairDeviceClientOptions,
  pairDevice,
  type RevokeDeviceClientOptions,
  revokeDevice,
  SyncApiError,
} from "./enrollment-client.js";
export {
  type HandshakeNegotiationResult,
  type NegotiateHandshakeOptions,
  negotiateHandshake,
  resolveHandshakeUrl,
} from "./handshake-client.js";
export {
  BACKUP_ARCHIVE_MAGIC,
  type BackupArchiveFileEntry,
  type BackupArchiveHeader,
  type BackupArchiveManifest,
  type ExportEncryptedBackupOptions,
  exportEncryptedBackup,
  type RestoreEncryptedBackupOptions,
  type RestoreEncryptedBackupResult,
  restoreEncryptedBackup,
} from "./history/backup-archive.js";
export {
  type DecryptedRevisionEntry,
  type HistoryEndpointAuth,
  type ListDeletedFilesClientOptions,
  type ListFileRevisionsClientOptions,
  listDeletedFiles,
  listFileRevisions,
  type ReadRevisionBytesOptions,
  type RestoreRevisionOptions,
  type RestoreRevisionResult,
  type RunRetentionGcClientOptions,
  readRevisionBytes,
  restoreRevision,
  runRetentionGc,
} from "./history/history-client.js";
export {
  cloneJournalEntry,
  type JournalEntryStage,
  type PendingJournalEntry,
} from "./journal/journal-types.js";
export {
  type ClassifiedSyncError,
  classifySyncError,
  computeRetryDelayMs,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_JITTER_RATIO,
  DEFAULT_RETRY_MAX_DELAY_MS,
  type FailureCategory,
  type RetryBackoffOptions,
} from "./journal/retry-policy.js";
export {
  cloneSyncStateSnapshot,
  createEmptySyncStateSnapshot,
  migrateSyncStateSnapshot,
  SYNC_STATE_SCHEMA_VERSION,
  UnsupportedStateSchemaError,
} from "./migrations/state-migrations.js";
export {
  buildClientFormatHeaders,
  createUpgradeRequiredApiError,
  extractUpgradeRequiredVersion,
  resolveClientFormatVersion,
  type UpdateVaultFormatRequirementClientOptions,
  updateVaultFormatRequirement,
} from "./migrations/upgrade-guard.js";
export {
  type CaseCollisionGroup,
  canonicalCaseKey,
  detectCaseCollisions,
  findCaseCollisionWithExisting,
  isExcludedVaultPath,
  MAX_PATH_SEGMENT_UTF8_BYTES,
  MAX_VAULT_PATH_CHARS,
  normalizeVaultPath,
  PATH_REJECTION_REASONS,
  type PathRejectionReason,
  VaultPathPolicyError,
  type VaultPathValidationResult,
  validateVaultPath,
} from "./path-policy.js";
export type {
  Clock,
  HttpTransport,
  HttpTransportHeadersLike,
  HttpTransportRequest,
  HttpTransportResponse,
  SecretStore,
  SyncStateSnapshot,
  SyncStateStore,
  TrackedFileState,
  VaultFileStat,
  VaultStorage,
  VaultWriteOptions,
} from "./ports.js";
export {
  decryptRevisionMetadata,
  EchoGuard,
  EMPTY_PLAIN_SHA256,
  encryptRevisionMetadata,
  InMemorySyncStateStore,
  type RevisionMetadataEnvelope,
} from "./revision-metadata.js";
export {
  assertValidBulkDeleteThreshold,
  type BulkDeleteDirection,
  type BulkDeletePauseInfo,
  type BulkDeleteThreshold,
  DEFAULT_BULK_DELETE_THRESHOLD,
  evaluateBulkDeleteGuard,
} from "./safety/bulk-delete-guard.js";
export { resolveServerHttpUrl, resolveServerWsUrl } from "./server-url.js";
export {
  type CommitRevisionClientOptions,
  commitRevision,
  type DownloadEncryptedBlobOptions,
  downloadEncryptedBlob,
  type IssueWsTicketClientOptions,
  issueWsTicket,
  type PullChangesClientOptions,
  pullChanges,
  type UploadEncryptedBlobOptions,
  uploadEncryptedBlob,
} from "./sync-api-client.js";
export {
  type SyncConflict,
  type SyncCycleResult,
  SyncEngine,
  type SyncEngineOptions,
} from "./sync-engine.js";
export {
  DEFAULT_LOCAL_DEBOUNCE_MS,
  DEFAULT_MAX_CONTINUOUS_EDIT_CAP_MS,
  DEFAULT_RECONCILE_INTERVAL_MS,
  type SchedulerTimerHandle,
  type SchedulerTimerHost,
  SyncScheduler,
  type SyncSchedulerOptions,
} from "./sync-scheduler.js";
