import type { DevicePlatform } from "@ocs/protocol";
import {
  decodeVaultMasterKey,
  generateVaultMasterKey,
  type HttpTransport,
  pairDevice,
  type SecretStore,
  type SyncStateSnapshot,
  type SyncStateStore,
  type VaultMasterKey,
} from "@ocs/sync-core";
import { Platform } from "obsidian";
import {
  deriveVaultScopedSecretKeys,
  readScopedOrLegacyDeviceId,
  readScopedOrLegacySyncCredentials,
  readScopedOrLegacyVaultMasterKey,
  SECRET_KEY_BOUND_VAULT_ID,
  SECRET_KEY_DEVICE_ID,
  SECRET_KEY_DEVICE_TOKEN,
  SECRET_KEY_VAULT_MASTER_KEY,
  type StoredSyncCredentials,
  sanitizeVaultSecretSlug,
  saveVaultScopedCredentials,
  type VaultScopedSecretKeys,
} from "./vault-secret-scope.js";

export {
  deriveVaultScopedSecretKeys,
  SECRET_KEY_BOUND_VAULT_ID,
  SECRET_KEY_DEVICE_ID,
  SECRET_KEY_DEVICE_TOKEN,
  SECRET_KEY_VAULT_MASTER_KEY,
  type StoredSyncCredentials,
  sanitizeVaultSecretSlug,
  type VaultScopedSecretKeys,
};

export function readStoredDeviceId(
  store: SecretStore,
  expectedVaultId?: string,
): Promise<string | null> {
  return readScopedOrLegacyDeviceId(store, expectedVaultId);
}

export function readStoredVaultMasterKey(
  store: SecretStore,
  expectedVaultId?: string,
): Promise<Uint8Array<ArrayBuffer> | null> {
  return readScopedOrLegacyVaultMasterKey(store, expectedVaultId);
}

export function readStoredSyncCredentials(
  store: SecretStore,
  expectedVaultId?: string,
): Promise<StoredSyncCredentials | null> {
  return readScopedOrLegacySyncCredentials(store, expectedVaultId);
}

export function saveStoredSyncCredentials(
  store: SecretStore,
  credentials: {
    readonly deviceToken: string;
    readonly deviceId: string;
    readonly vaultMasterKey: VaultMasterKey;
    readonly vaultId?: string;
  },
): Promise<void> {
  return saveVaultScopedCredentials(store, credentials);
}

export interface PairDeviceOptions {
  readonly pairingCode: string;
  readonly vaultMasterKeyBase64Url?: string;
}

export async function requestPairingTokensForDevice(params: {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly pairingCode: string;
  readonly deviceLabel: string;
  readonly vaultMasterKeyBase64Url?: string;
  readonly transport?: HttpTransport;
}): Promise<{
  readonly deviceToken: string;
  readonly deviceId: string;
  readonly vaultMasterKey: Uint8Array<ArrayBuffer>;
}> {
  const vaultMasterKey =
    params.vaultMasterKeyBase64Url !== undefined
      ? decodeVaultMasterKey(params.vaultMasterKeyBase64Url)
      : generateVaultMasterKey();
  const paired = await pairDevice({
    serverUrl: params.serverUrl,
    vaultId: params.vaultId,
    pairingCode: params.pairingCode.trim(),
    deviceLabel: params.deviceLabel.trim() || "Obsidian Device",
    platform: detectObsidianPlatform(),
    ...(params.transport ? { transport: params.transport } : {}),
  });
  return { deviceToken: paired.deviceToken, deviceId: paired.deviceId, vaultMasterKey };
}

export async function loadInitialVaultCredentials(params: {
  readonly getSecretStore: () => SecretStore;
  readonly serverUrl: string;
  readonly vaultId: string;
}): Promise<{
  readonly enrolledDeviceId: string | null;
  readonly creds: StoredSyncCredentials | null;
} | null> {
  let store: SecretStore;
  let enrolledDeviceId: string | null = null;
  try {
    store = params.getSecretStore();
    enrolledDeviceId = await readStoredDeviceId(store, params.vaultId || undefined);
  } catch {
    return null;
  }
  if (!params.serverUrl || !params.vaultId) {
    return { enrolledDeviceId, creds: null };
  }
  const creds = await readStoredSyncCredentials(store, params.vaultId);
  return {
    enrolledDeviceId: creds?.deviceId ?? enrolledDeviceId,
    creds,
  };
}

export async function enrollAndSaveVaultCredentials(params: {
  readonly store: SecretStore;
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceLabel: string;
  readonly pairingCode: string;
  readonly vaultMasterKeyBase64Url?: string;
  readonly transport?: HttpTransport;
}): Promise<{
  readonly deviceToken: string;
  readonly deviceId: string;
  readonly vaultMasterKey: Uint8Array<ArrayBuffer>;
}> {
  const enrolled = await requestPairingTokensForDevice(params);
  await saveStoredSyncCredentials(params.store, { ...enrolled, vaultId: params.vaultId });
  return enrolled;
}

export async function readReadySessionTarget(params: {
  readonly getSecretStore: () => SecretStore;
  readonly serverUrl: string;
  readonly vaultId: string;
}): Promise<{
  readonly cleanUrl: string;
  readonly cleanVault: string;
  readonly creds: StoredSyncCredentials;
} | null> {
  const [cleanUrl, cleanVault] = [params.serverUrl.trim(), params.vaultId.trim()];
  if (!cleanUrl || !cleanVault) return null;
  const creds = await readStoredSyncCredentials(params.getSecretStore(), cleanVault).catch(
    () => null,
  );
  return creds ? { cleanUrl, cleanVault, creds } : null;
}

export async function loadReboundVaultState(params: {
  readonly stateStore: SyncStateStore;
  readonly getSecretStore: () => SecretStore;
  readonly serverUrl: string;
  readonly vaultId: string;
}): Promise<{
  readonly enrolledDeviceId: string | null;
  readonly boundVaultId: string | null;
  readonly savedSnapshot: SyncStateSnapshot | null;
}> {
  const [saved, loaded] = await Promise.all([
    params.stateStore.load(),
    loadInitialVaultCredentials({
      getSecretStore: params.getSecretStore,
      serverUrl: params.serverUrl,
      vaultId: params.vaultId,
    }),
  ]);
  const matchesVault =
    saved.vaultId === undefined || (params.vaultId.length > 0 && saved.vaultId === params.vaultId);
  return {
    enrolledDeviceId: loaded?.enrolledDeviceId ?? null,
    boundVaultId: loaded?.creds ? params.vaultId : null,
    savedSnapshot: matchesVault ? saved : null,
  };
}

export function detectObsidianPlatform(): DevicePlatform {
  const p = Platform as
    | {
        readonly isIosApp?: boolean;
        readonly isAndroidApp?: boolean;
        readonly isMacOS?: boolean;
        readonly isWin?: boolean;
        readonly isLinux?: boolean;
      }
    | undefined;
  if (!p) return "unknown";
  if (p.isIosApp) return "ios";
  if (p.isAndroidApp) return "android";
  if (p.isMacOS) return "macos";
  if (p.isWin) return "windows";
  if (p.isLinux) return "linux";
  return "unknown";
}
