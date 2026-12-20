export {
  type CollectFailureArtifactsOptions,
  collectFailureArtifacts,
  type FailureArtifactBundle,
  type PeerArtifactSummary,
} from "./artifacts.js";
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
  type ConnectCdpBridgeOptions,
  connectObsidianCdpBridge,
  type ObsidianCdpBridge,
} from "./cdp-bridge.js";
export {
  DualObsidianQaCluster,
  type StartDualObsidianClusterOptions,
} from "./cluster.js";
export {
  DEFAULT_OBSIDIAN_LINUX_VERSION,
  doesDockerContainerExist,
  type EnsureLinuxImageOptions,
  ensureLinuxObsidianImage,
  isDockerContainerRunning,
  LINUX_OBSIDIAN_IMAGE_REPO,
  type LinuxDockerObsidianPeer,
  type StartLinuxDockerPeerOptions,
  startLinuxDockerObsidianPeer,
} from "./linux-docker-peer.js";
export {
  assertDirectObsidianLaunch,
  DEFAULT_MACOS_OBSIDIAN_BINARY,
  type MacosObsidianPeer,
  spawnMacosObsidianProcess,
  type StartMacosObsidianPeerOptions,
  startMacosObsidianPeer,
} from "./macos-peer.js";
export type {
  ObsidianPeerHandle,
  PeerConnectionState,
  PeerDiagnosticsSnapshot,
  PeerKind,
  PeerSecretBackendKind,
} from "./peer-types.js";
export { isProcessAlive } from "./process-exec.js";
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
  type SeededObsidianPeerPaths,
  type SeededPluginConfig,
  type SeedObsidianPeerOptions,
  seedObsidianPeerEnvironment,
} from "./vault-seed.js";
