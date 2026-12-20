import type { DevicePlatform } from "@ocs/protocol";
import {
  decodeVaultMasterKey,
  encodeVaultMasterKey,
  type SecretStore,
  type VaultMasterKey,
} from "@ocs/sync-core";
import { Platform } from "obsidian";

export const SECRET_KEY_DEVICE_TOKEN = "ocs-device-token" as const;
export const SECRET_KEY_DEVICE_ID = "ocs-device-id" as const;
export const SECRET_KEY_VAULT_MASTER_KEY = "ocs-vault-master-key" as const;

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

export async function readStoredDeviceId(store: SecretStore): Promise<string | null> {
  return getFirstPresentSecret(store, DEVICE_ID_ALIASES);
}

export async function readStoredSyncCredentials(
  store: SecretStore,
): Promise<StoredSyncCredentials | null> {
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
  },
): Promise<void> {
  const encodedVmk = encodeVaultMasterKey(credentials.vaultMasterKey);
  await store.setSecret(SECRET_KEY_DEVICE_TOKEN, credentials.deviceToken);
  await store.setSecret(SECRET_KEY_DEVICE_ID, credentials.deviceId);
  await store.setSecret(SECRET_KEY_VAULT_MASTER_KEY, encodedVmk);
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
