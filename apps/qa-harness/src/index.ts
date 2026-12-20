export {
  type CollectFailureArtifactsOptions,
  collectFailureArtifacts,
  type FailureArtifactBundle,
  type PeerArtifactSummary,
} from "./artifacts.js";
export {
  assertZeroPlaintextLeaksInR2Blobs,
  assertZeroPlaintextLeaksInWireChanges,
  createLocalBackendInspector,
  DEFAULT_LOCAL_BOOTSTRAP_SECRET,
  findPlaintextLeakInBytes,
  type InspectedR2BlobObject,
  inspectVaultWireChanges,
  type LocalBackendInspector,
} from "./backend-storage-inspector.js";
export {
  createQaHarnessConfig,
  normalizeStagingServerUrl,
  QA_TARGETS,
  type QaBackendTarget,
  type QaHarnessConfig,
  QaStagingConfigError,
  type QaTarget,
  resolveQaTarget,
  type StartQaBackendOptions,
  startQaBackendTarget,
} from "./backend-target.js";
export {
  type BoundPeerBridgeMethods,
  bindPeerBridgeMethods,
  type ConnectCdpBridgeOptions,
  connectObsidianCdpBridge,
  type ObsidianCdpBridge,
} from "./cdp-bridge.js";
export {
  createCdpRecoveryActions,
  type ObsidianCdpRecoveryActions,
} from "./cdp-recovery-actions.js";
export {
  createCdpSyncActions,
  type ObsidianCdpSyncActions,
  parseDiagnosticsPayload,
  SYNC_PLUGIN_ID,
} from "./cdp-sync-actions.js";
export {
  createCdpVaultOps,
  type ObsidianCdpVaultOps,
} from "./cdp-vault-ops.js";
export {
  createCdpWave4Actions,
  type HotSwapPeerPluginOptions,
  hotSwapPeerPluginBundle,
  type ObsidianCdpWave4Actions,
} from "./cdp-wave4-actions.js";
export {
  type BuiltPluginCompatBundle,
  type BuiltWorkerCompatBundle,
  buildCompatBundleSuite,
  buildCompatPluginBundle,
  buildCompatWorkerBundle,
  COMPAT_VERSION_TAGS,
  type CompatBundleSuite,
  type CompatVersionTag,
} from "./compat-bundle-builder.js";
export {
  DualObsidianQaCluster,
  type StartDualObsidianClusterOptions,
} from "./cluster.js";
export {
  type EnrollAndPairClusterPeersOptions,
  enrollAndPairClusterPeers,
  generateSharedVaultMasterKeyBase64Url,
  type MintVaultPairingCodeOptions,
  mintVaultPairingCode,
  type PairedClusterSession,
  type RevokeVaultDeviceOptions,
  readQaPeerSecret,
  resolveBootstrapEnrollmentSecret,
  revokeVaultDevice,
} from "./enrollment-driver.js";
export {
  type DropAfterUpstreamCommitRuleOptions,
  type FaultHttpStatus,
  type HeldRequestGate,
  type HoldRequestsMatchingOptions,
  type InjectHttpFailureRuleOptions,
  type ProxiedFaultAction,
  type ProxiedRequestRecord,
  type QaFaultProxy,
  type StartFaultProxyOptions,
  startFaultProxy,
} from "./fault-proxy.js";
export {
  DEFAULT_OBSIDIAN_LINUX_VERSION,
  doesDockerContainerExist,
  type EnsureLinuxImageOptions,
  ensureLinuxObsidianImage,
  isDockerContainerRunning,
  LINUX_OBSIDIAN_IMAGE_REPO,
  type LinuxDockerObsidianPeer,
  type LinuxVaultStorageMode,
  listLinuxContainerVaultFiles,
  readLinuxContainerVaultText,
  removeLinuxContainerVaultFile,
  type StartLinuxDockerPeerOptions,
  startLinuxDockerObsidianPeer,
  writeLinuxContainerVaultFile,
} from "./linux-docker-peer.js";
export {
  assertDirectObsidianLaunch,
  DEFAULT_MACOS_OBSIDIAN_BINARY,
  type MacosObsidianPeer,
  spawnMacosObsidianProcess,
  type StartMacosObsidianPeerOptions,
  startMacosObsidianPeer,
} from "./macos-peer.js";
export {
  crashAndRestartLinuxDockerPeer,
  crashAndRestartMacosPeer,
  type RestartLinuxPeerOptions,
  type RestartMacosPeerOptions,
  restartLinuxDockerPeerOnExistingProfile,
  restartMacosPeerOnExistingProfile,
  sigkillLinuxDockerPeer,
  sigkillMacosPeer,
} from "./peer-crash-restart.js";
export {
  type PersistentLocalBackend,
  type StartPersistentBackendOptions,
  startPersistentLocalBackend,
  type VaultSqlSchemaInspection,
} from "./persistent-backend.js";
export type {
  ObsidianPeerHandle,
  PairPeerDeviceOptions,
  PeerBackupPassphraseOptions,
  PeerConnectionState,
  PeerDiagnosticsSnapshot,
  PeerKind,
  PeerSecretBackendKind,
  PeerSyncState,
  RestorePeerRevisionOptions,
  RestorePeerRevisionOutcome,
  UpdatePeerSettingsPatch,
  WaitForDiagnosticsOptions,
} from "./peer-types.js";
export { isProcessAlive } from "./process-exec.js";
export {
  type E2eSuiteSummary,
  type EvaluateReleaseGateInput,
  evaluateReleaseGateReport,
  formatReleaseGateMarkdown,
  type HygieneAuditResult,
  type LeftoverQaProcess,
  parseLeftoverQaDockerContainers,
  parseLeftoverQaObsidianProcesses,
  parseVitestJsonReport,
  type QaReleaseGateReport,
  type ReleaseGateStageId,
  type ReleaseGateStageResult,
  type ReleaseGateStageStatus,
  type UmbrellaReleaseGateEntry,
  type UmbrellaReleaseGateStatus,
  type VitestJsonReportSummary,
  writeReleaseGateReports,
} from "./release-gate-report.js";
export {
  type AssertSafeQaPathOptions,
  type AuditMacosOpenFilesOptions,
  assertPathDisjointFromPersonalPaths,
  assertSafeQaPath,
  auditMacosProcessOpenFiles,
  type CreateQaRunRootOptions,
  canonicalizeTargetPath,
  collectForbiddenPersonalPaths,
  createQaRunRoot,
  createSanitizedQaEnv,
  isStrictSubpath,
  pathsOverlap,
  parseLsofPaths,
  type QaRunRoot,
  type SafetyFenceContext,
  SafetyFenceViolationError,
} from "./safety-fence.js";
export {
  attachStagingCleanupTracker,
  type CreateStagingCleanupTrackerOptions,
  createStagingCleanupTracker,
  getAttachedStagingCleanupTracker,
  isLocalBackendTarget,
  isStagingBackendTarget,
  type QaVaultResetResult,
  type ResetStagingQaVaultOptions,
  type ResolveReleaseGateTargetOptions,
  registerStagingVault,
  resetStagingQaVault,
  resolveReleaseGateTarget,
  type StagingVaultCleanupTracker,
  validateStagingGateCredentials,
} from "./staging-cleanup.js";
export {
  clearHostVaultUserFiles,
  doesHostVaultFileExist,
  listHostVaultFiles,
  readHostVaultBytes,
  readHostVaultText,
  removeHostVaultFile,
  renameHostVaultFile,
  sha256HexOfBytes,
  type WaitForVaultFileOptions,
  waitForHostVaultFileAbsent,
  waitForHostVaultFileBytes,
  writeHostVaultFile,
} from "./vault-fs-assertions.js";
export {
  type SeededObsidianPeerPaths,
  type SeededPluginConfig,
  type SeedObsidianPeerOptions,
  seedObsidianPeerEnvironment,
} from "./vault-seed.js";
