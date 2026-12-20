import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { CreatePairingCodeResponse, RevokeDeviceResponse } from "@ocs/protocol";
import {
  createPairingCode,
  encodeVaultMasterKey,
  generateVaultMasterKey,
  revokeDevice,
} from "@ocs/sync-core";
import { type QaBackendTarget, QaStagingConfigError } from "./backend-target.js";
import { SYNC_PLUGIN_ID } from "./cdp-sync-actions.js";
import type { LinuxDockerObsidianPeer } from "./linux-docker-peer.js";
import type { ObsidianPeerHandle, PeerDiagnosticsSnapshot } from "./peer-types.js";
import { registerStagingVault } from "./staging-cleanup.js";

export interface MintVaultPairingCodeOptions {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly authToken: string;
  readonly ttlSeconds?: number;
}

export interface RevokeVaultDeviceOptions {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly authToken: string;
  readonly targetDeviceId: string;
}

export interface EnrollAndPairClusterPeersOptions {
  readonly backend: QaBackendTarget;
  readonly macosPeer: ObsidianPeerHandle;
  readonly linuxDockerPeer: ObsidianPeerHandle;
  readonly vaultId?: string;
  readonly vaultMasterKeyBase64Url?: string;
  readonly waitForWsConnected?: boolean;
  readonly wsTimeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export interface PairedClusterSession {
  readonly vaultId: string;
  readonly bootstrapSecret: string;
  readonly vaultMasterKeyBase64Url: string;
  readonly macosDeviceId: string;
  readonly linuxDeviceId: string;
  readonly macosDiagnostics: PeerDiagnosticsSnapshot;
  readonly linuxDiagnostics: PeerDiagnosticsSnapshot;
}

export function resolveBootstrapEnrollmentSecret(
  backend: QaBackendTarget,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromBackend = backend.bootstrapEnrollmentSecret?.trim() ?? "";
  if (fromBackend.length > 0) {
    return fromBackend;
  }
  const fromEnv = env.QA_BOOTSTRAP_ENROLLMENT_SECRET?.trim() ?? "";
  if (fromEnv.length > 0) {
    return fromEnv;
  }
  throw new QaStagingConfigError(
    "QA_BOOTSTRAP_ENROLLMENT_SECRET is required when enrolling QA devices on QA_TARGET=staging.",
  );
}

export function generateSharedVaultMasterKeyBase64Url(): string {
  return encodeVaultMasterKey(generateVaultMasterKey());
}

export async function mintVaultPairingCode(
  options: MintVaultPairingCodeOptions,
): Promise<CreatePairingCodeResponse> {
  registerStagingVault(options.serverUrl, options.vaultId);
  return createPairingCode({
    serverUrl: options.serverUrl,
    vaultId: options.vaultId,
    authToken: options.authToken,
    ...(options.ttlSeconds !== undefined ? { ttlSeconds: options.ttlSeconds } : {}),
  });
}

export async function revokeVaultDevice(
  options: RevokeVaultDeviceOptions,
): Promise<RevokeDeviceResponse> {
  return revokeDevice({
    serverUrl: options.serverUrl,
    vaultId: options.vaultId,
    authToken: options.authToken,
    targetDeviceId: options.targetDeviceId,
  });
}

function isContainerExt4Peer(peer: ObsidianPeerHandle): peer is LinuxDockerObsidianPeer {
  return (
    peer.kind === "linux-docker" &&
    "linuxVaultMode" in peer &&
    (peer as LinuxDockerObsidianPeer).linuxVaultMode === "container-ext4"
  );
}

function resolveScopedQaSecretKey(vaultId: string, requestedKey: string): string | null {
  const cleanVaultId = vaultId.trim();
  if (cleanVaultId.length === 0) return null;
  let suffix: string | null = null;
  if (requestedKey === "ocs-device-token" || requestedKey === "device-token") {
    suffix = "device-token";
  } else if (requestedKey === "ocs-device-id" || requestedKey === "device-id") {
    suffix = "device-id";
  } else if (
    requestedKey === "ocs-vault-master-key" ||
    requestedKey === "vault-master-key" ||
    requestedKey === "ocs-vmk"
  ) {
    suffix = "vmk";
  }
  if (suffix === null) return null;
  const slug =
    cleanVaultId
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32)
      .replace(/-+$/g, "") || "vault";
  const hash12 = createHash("sha256").update(cleanVaultId, "utf8").digest("hex").slice(0, 12);
  return `ocs-v1-${slug}-${hash12}-${suffix}`;
}

export async function readQaPeerSecret(
  peer: ObsidianPeerHandle,
  secretKey: string,
  vaultIdOverride?: string,
): Promise<string | null> {
  let rawJsonText: string;
  try {
    if (isContainerExt4Peer(peer)) {
      const dataPath = `/qa/vault/.obsidian/plugins/${SYNC_PLUGIN_ID}/data.json`;
      const res = await peer.execInContainer(["cat", dataPath]);
      if (res.exitCode !== 0) return null;
      rawJsonText = res.stdout;
    } else {
      const hostDataPath = path.join(
        peer.vaultDir,
        ".obsidian",
        "plugins",
        SYNC_PLUGIN_ID,
        "data.json",
      );
      rawJsonText = await readFile(hostDataPath, "utf8");
    }

    const parsed: unknown = JSON.parse(rawJsonText);
    if (typeof parsed !== "object" || parsed === null) return null;
    const rec = parsed as { vaultId?: unknown; qaSecrets?: unknown };
    if (typeof rec.qaSecrets !== "object" || rec.qaSecrets === null) return null;
    const secrets = rec.qaSecrets as Record<string, unknown>;
    const direct = secrets[secretKey];
    if (vaultIdOverride === undefined && typeof direct === "string" && direct.length > 0) {
      return direct;
    }
    const targetVaultId =
      vaultIdOverride?.trim() || (typeof rec.vaultId === "string" ? rec.vaultId : "");
    if (targetVaultId.length > 0) {
      const scopedKey = resolveScopedQaSecretKey(targetVaultId, secretKey);
      const scopedVal = scopedKey !== null ? secrets[scopedKey] : undefined;
      if (typeof scopedVal === "string" && scopedVal.length > 0) return scopedVal;
    }
    if (typeof direct === "string" && direct.length > 0) return direct;
    return null;
  } catch {
    return null;
  }
}

async function pairBothPeersWithNewCodes(params: {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly bootstrapSecret: string;
  readonly vaultMasterKeyBase64Url: string;
  readonly macosPeer: ObsidianPeerHandle;
  readonly linuxDockerPeer: ObsidianPeerHandle;
}): Promise<{
  readonly macosDiagnostics: PeerDiagnosticsSnapshot;
  readonly linuxDiagnostics: PeerDiagnosticsSnapshot;
}> {
  const { serverUrl, vaultId, bootstrapSecret, vaultMasterKeyBase64Url } = params;
  const [macosCode, linuxCode] = await Promise.all([
    mintVaultPairingCode({ serverUrl, vaultId, authToken: bootstrapSecret }),
    mintVaultPairingCode({ serverUrl, vaultId, authToken: bootstrapSecret }),
  ]);
  const macosDiagnostics = await params.macosPeer.pairDevice({
    pairingCode: macosCode.pairingCode,
    vaultMasterKeyBase64Url,
  });
  const linuxDiagnostics = await params.linuxDockerPeer.pairDevice({
    pairingCode: linuxCode.pairingCode,
    vaultMasterKeyBase64Url,
  });
  return { macosDiagnostics, linuxDiagnostics };
}

async function awaitPeersLiveIdle(
  macosPeer: ObsidianPeerHandle,
  linuxDockerPeer: ObsidianPeerHandle,
  wsTimeoutMs?: number,
): Promise<readonly [PeerDiagnosticsSnapshot, PeerDiagnosticsSnapshot]> {
  const wsOpts = {
    label: "wsConnected === true && syncState === 'idle'",
    ...(wsTimeoutMs !== undefined ? { timeoutMs: wsTimeoutMs } : {}),
  };
  return Promise.all([
    macosPeer.waitForDiagnostics((d) => d.wsConnected && d.syncState === "idle", wsOpts),
    linuxDockerPeer.waitForDiagnostics((d) => d.wsConnected && d.syncState === "idle", wsOpts),
  ]);
}

export async function enrollAndPairClusterPeers(
  options: EnrollAndPairClusterPeersOptions,
): Promise<PairedClusterSession> {
  const bootstrapSecret = resolveBootstrapEnrollmentSecret(options.backend, options.env);
  const initialMacDiag = await options.macosPeer.getDiagnostics();
  const vaultId = options.vaultId?.trim() || initialMacDiag.vaultId;
  registerStagingVault(options.backend, vaultId);

  if (options.vaultId !== undefined) {
    await Promise.all([
      options.macosPeer.updateSettings({ vaultId }),
      options.linuxDockerPeer.updateSettings({ vaultId }),
    ]);
  }

  const vaultMasterKeyBase64Url =
    options.vaultMasterKeyBase64Url ?? generateSharedVaultMasterKeyBase64Url();

  let { macosDiagnostics, linuxDiagnostics } = await pairBothPeersWithNewCodes({
    serverUrl: options.backend.macosServerUrl,
    vaultId,
    bootstrapSecret,
    vaultMasterKeyBase64Url,
    macosPeer: options.macosPeer,
    linuxDockerPeer: options.linuxDockerPeer,
  });

  if (options.waitForWsConnected !== false) {
    [macosDiagnostics, linuxDiagnostics] = await awaitPeersLiveIdle(
      options.macosPeer,
      options.linuxDockerPeer,
      options.wsTimeoutMs,
    );
  }

  if (!macosDiagnostics.enrolledDeviceId || !linuxDiagnostics.enrolledDeviceId) {
    throw new Error("Peer pairing completed without an enrolledDeviceId");
  }

  return {
    vaultId,
    bootstrapSecret,
    vaultMasterKeyBase64Url,
    macosDeviceId: macosDiagnostics.enrolledDeviceId,
    linuxDeviceId: linuxDiagnostics.enrolledDeviceId,
    macosDiagnostics,
    linuxDiagnostics,
  };
}
