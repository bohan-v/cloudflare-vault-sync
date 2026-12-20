import type { DevicePlatform } from "@ocs/protocol";
import {
  decodeVaultMasterKey,
  encodeVaultMasterKey,
  generateVaultMasterKey,
  type HttpTransport,
  pairDevice,
  type SecretStore,
  type VaultMasterKey,
} from "@ocs/sync-core";
import { Platform } from "obsidian";

export const SECRET_KEY_DEVICE_TOKEN = "ocs-device-token" as const;
export const SECRET_KEY_DEVICE_ID = "ocs-device-id" as const;
export const SECRET_KEY_VAULT_MASTER_KEY = "ocs-vault-master-key" as const;
export const SECRET_KEY_BOUND_VAULT_ID = "ocs-vault-id" as const;

const DEVICE_TOKEN_ALIASES: readonly string[] = [SECRET_KEY_DEVICE_TOKEN, "device-token"];
const DEVICE_ID_ALIASES: readonly string[] = [SECRET_KEY_DEVICE_ID, "device-id"];
const VMK_ALIASES: readonly string[] = [SECRET_KEY_VAULT_MASTER_KEY, "vault-master-key", "ocs-vmk"];

export interface StoredSyncCredentials {
  readonly deviceToken: string;
  readonly deviceId: string | null;
  readonly vaultMasterKey: Uint8Array<ArrayBuffer>;
}

async function getFirstPresentSecret(
  store: SecretStore,
  keys: readonly string[],
): Promise<string | null> {
  for (const key of keys) {
    const val = await store.getSecret(key);
    if (val !== null && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

async function matchesExpectedVault(
  store: SecretStore,
  expectedVaultId?: string,
): Promise<boolean> {
  if (expectedVaultId === undefined) return true;
  const boundVault = await store.getSecret(SECRET_KEY_BOUND_VAULT_ID);
  if (boundVault === null || boundVault.trim().length === 0) return true;
  return boundVault.trim() === expectedVaultId.trim();
}

export async function readStoredDeviceId(
  store: SecretStore,
  expectedVaultId?: string,
): Promise<string | null> {
  if (!(await matchesExpectedVault(store, expectedVaultId))) {
    return null;
  }
  return getFirstPresentSecret(store, DEVICE_ID_ALIASES);
}

export async function readStoredVaultMasterKey(
  store: SecretStore,
  expectedVaultId?: string,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!(await matchesExpectedVault(store, expectedVaultId))) {
    return null;
  }
  const rawVmk = await getFirstPresentSecret(store, VMK_ALIASES);
  if (rawVmk === null) {
    return null;
  }
  try {
    return decodeVaultMasterKey(rawVmk);
  } catch {
    return null;
  }
}

export async function readStoredSyncCredentials(
  store: SecretStore,
  expectedVaultId?: string,
): Promise<StoredSyncCredentials | null> {
  if (!(await matchesExpectedVault(store, expectedVaultId))) {
    return null;
  }
  const [deviceToken, deviceId, rawVmk] = await Promise.all([
    getFirstPresentSecret(store, DEVICE_TOKEN_ALIASES),
    getFirstPresentSecret(store, DEVICE_ID_ALIASES),
    getFirstPresentSecret(store, VMK_ALIASES),
  ]);
  if (deviceToken === null || rawVmk === null) {
    return null;
  }
  let vaultMasterKey: Uint8Array<ArrayBuffer>;
  try {
    vaultMasterKey = decodeVaultMasterKey(rawVmk);
  } catch {
    return null;
  }
  return { deviceToken, deviceId, vaultMasterKey };
}

export async function saveStoredSyncCredentials(
  store: SecretStore,
  credentials: {
    readonly deviceToken: string;
    readonly deviceId: string;
    readonly vaultMasterKey: VaultMasterKey;
    readonly vaultId?: string;
  },
): Promise<void> {
  const encodedVmk = encodeVaultMasterKey(credentials.vaultMasterKey);
  await store.setSecret(SECRET_KEY_DEVICE_TOKEN, credentials.deviceToken);
  await store.setSecret(SECRET_KEY_DEVICE_ID, credentials.deviceId);
  await store.setSecret(SECRET_KEY_VAULT_MASTER_KEY, encodedVmk);
  if (credentials.vaultId !== undefined && credentials.vaultId.trim().length > 0) {
    await store.setSecret(SECRET_KEY_BOUND_VAULT_ID, credentials.vaultId.trim());
  }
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
  if (!p) {
    return "unknown";
  }
  if (p.isIosApp) return "ios";
  if (p.isAndroidApp) return "android";
  if (p.isMacOS) return "macos";
  if (p.isWin) return "windows";
  if (p.isLinux) return "linux";
  return "unknown";
}
