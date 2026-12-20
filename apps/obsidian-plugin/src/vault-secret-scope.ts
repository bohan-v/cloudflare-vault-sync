import {
  decodeVaultMasterKey,
  encodeVaultMasterKey,
  type SecretStore,
  sha256Hex,
  utf8Encode,
  type VaultMasterKey,
} from "@ocs/sync-core";

export const SECRET_KEY_DEVICE_TOKEN = "ocs-device-token" as const;
export const SECRET_KEY_DEVICE_ID = "ocs-device-id" as const;
export const SECRET_KEY_VAULT_MASTER_KEY = "ocs-vault-master-key" as const;
export const SECRET_KEY_BOUND_VAULT_ID = "ocs-vault-id" as const;

const DEVICE_TOKEN_ALIASES: readonly string[] = [SECRET_KEY_DEVICE_TOKEN, "device-token"];
const DEVICE_ID_ALIASES: readonly string[] = [SECRET_KEY_DEVICE_ID, "device-id"];
const VMK_ALIASES: readonly string[] = [SECRET_KEY_VAULT_MASTER_KEY, "vault-master-key", "ocs-vmk"];

const MAX_VAULT_SLUG_CHARS = 32;

export interface VaultScopedSecretKeys {
  readonly deviceToken: string;
  readonly deviceId: string;
  readonly vaultMasterKey: string;
}

export interface StoredSyncCredentials {
  readonly deviceToken: string;
  readonly deviceId: string | null;
  readonly vaultMasterKey: Uint8Array<ArrayBuffer>;
}

export function sanitizeVaultSecretSlug(vaultId: string): string {
  const cleaned = vaultId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const sliced = cleaned.slice(0, MAX_VAULT_SLUG_CHARS).replace(/-+$/g, "");
  return sliced.length > 0 ? sliced : "vault";
}

export async function deriveVaultScopedSecretKeys(vaultId: string): Promise<VaultScopedSecretKeys> {
  const cleanVaultId = vaultId.trim();
  if (cleanVaultId.length === 0) {
    throw new RangeError("vaultId must not be blank when deriving vault-scoped secret keys");
  }
  const slug = sanitizeVaultSecretSlug(cleanVaultId);
  const hash12 = (await sha256Hex(utf8Encode(cleanVaultId))).slice(0, 12);
  const prefix = `ocs-v1-${slug}-${hash12}`;
  return {
    deviceToken: `${prefix}-device-token`,
    deviceId: `${prefix}-device-id`,
    vaultMasterKey: `${prefix}-vmk`,
  };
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

async function matchesLegacyBoundVault(
  store: SecretStore,
  expectedVaultId: string,
): Promise<{ readonly allowed: boolean; readonly hasExplicitBinding: boolean }> {
  const boundVault = await store.getSecret(SECRET_KEY_BOUND_VAULT_ID);
  if (boundVault === null || boundVault.trim().length === 0) {
    return { allowed: true, hasExplicitBinding: false };
  }
  const matches = boundVault.trim() === expectedVaultId;
  return { allowed: matches, hasExplicitBinding: matches };
}

function tryDecodeVmk(rawVmk: string | null): Uint8Array<ArrayBuffer> | null {
  if (rawVmk === null) return null;
  try {
    return decodeVaultMasterKey(rawVmk);
  } catch {
    return null;
  }
}

async function migrateLegacyCredentialsToScoped(params: {
  readonly store: SecretStore;
  readonly vaultId: string;
  readonly scoped: VaultScopedSecretKeys;
  readonly deviceToken: string;
  readonly deviceId: string | null;
  readonly rawVmk: string;
  readonly hasExplicitBinding: boolean;
}): Promise<void> {
  const { store, vaultId, scoped, deviceToken, deviceId, rawVmk, hasExplicitBinding } = params;
  await store.setSecret(scoped.deviceToken, deviceToken);
  await store.setSecret(scoped.vaultMasterKey, rawVmk);
  if (deviceId !== null) {
    await store.setSecret(scoped.deviceId, deviceId);
  }
  if (!hasExplicitBinding) {
    await store.setSecret(SECRET_KEY_BOUND_VAULT_ID, vaultId);
  }
}

export async function readScopedOrLegacyDeviceId(
  store: SecretStore,
  expectedVaultId?: string,
): Promise<string | null> {
  const cleanVaultId = expectedVaultId?.trim() ?? "";
  if (cleanVaultId.length > 0) {
    const scoped = await deriveVaultScopedSecretKeys(cleanVaultId);
    const scopedId = await getFirstPresentSecret(store, [scoped.deviceId]);
    if (scopedId !== null) return scopedId;
    const legacyMatch = await matchesLegacyBoundVault(store, cleanVaultId);
    if (!legacyMatch.allowed) return null;
  }
  return getFirstPresentSecret(store, DEVICE_ID_ALIASES);
}

export async function readScopedOrLegacyVaultMasterKey(
  store: SecretStore,
  expectedVaultId?: string,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const cleanVaultId = expectedVaultId?.trim() ?? "";
  if (cleanVaultId.length > 0) {
    const scoped = await deriveVaultScopedSecretKeys(cleanVaultId);
    const scopedVmk = tryDecodeVmk(await getFirstPresentSecret(store, [scoped.vaultMasterKey]));
    if (scopedVmk !== null) return scopedVmk;
    const legacyMatch = await matchesLegacyBoundVault(store, cleanVaultId);
    if (!legacyMatch.allowed) return null;
    const rawLegacy = await getFirstPresentSecret(store, VMK_ALIASES);
    const decodedLegacy = tryDecodeVmk(rawLegacy);
    if (decodedLegacy !== null && rawLegacy !== null && legacyMatch.hasExplicitBinding) {
      await store.setSecret(scoped.vaultMasterKey, rawLegacy).catch(() => undefined);
    }
    return decodedLegacy;
  }
  return tryDecodeVmk(await getFirstPresentSecret(store, VMK_ALIASES));
}

export async function readScopedOrLegacySyncCredentials(
  store: SecretStore,
  expectedVaultId?: string,
): Promise<StoredSyncCredentials | null> {
  const cleanVaultId = expectedVaultId?.trim() ?? "";
  if (cleanVaultId.length > 0) {
    const scoped = await deriveVaultScopedSecretKeys(cleanVaultId);
    const [sToken, sId, sRawVmk] = await Promise.all([
      getFirstPresentSecret(store, [scoped.deviceToken]),
      getFirstPresentSecret(store, [scoped.deviceId]),
      getFirstPresentSecret(store, [scoped.vaultMasterKey]),
    ]);
    const sVmk = tryDecodeVmk(sRawVmk);
    if (sToken !== null && sVmk !== null) {
      return { deviceToken: sToken, deviceId: sId, vaultMasterKey: sVmk };
    }
    const legacyMatch = await matchesLegacyBoundVault(store, cleanVaultId);
    if (!legacyMatch.allowed) return null;
    const [lToken, lId, lRawVmk] = await Promise.all([
      getFirstPresentSecret(store, DEVICE_TOKEN_ALIASES),
      getFirstPresentSecret(store, DEVICE_ID_ALIASES),
      getFirstPresentSecret(store, VMK_ALIASES),
    ]);
    const lVmk = tryDecodeVmk(lRawVmk);
    if (lToken === null || lVmk === null || lRawVmk === null) return null;
    await migrateLegacyCredentialsToScoped({
      store,
      vaultId: cleanVaultId,
      scoped,
      deviceToken: lToken,
      deviceId: lId,
      rawVmk: lRawVmk,
      hasExplicitBinding: legacyMatch.hasExplicitBinding,
    }).catch(() => undefined);
    return { deviceToken: lToken, deviceId: lId, vaultMasterKey: lVmk };
  }

  const [token, deviceId, rawVmk] = await Promise.all([
    getFirstPresentSecret(store, DEVICE_TOKEN_ALIASES),
    getFirstPresentSecret(store, DEVICE_ID_ALIASES),
    getFirstPresentSecret(store, VMK_ALIASES),
  ]);
  const vmk = tryDecodeVmk(rawVmk);
  return token !== null && vmk !== null
    ? { deviceToken: token, deviceId, vaultMasterKey: vmk }
    : null;
}

export async function saveVaultScopedCredentials(
  store: SecretStore,
  credentials: {
    readonly deviceToken: string;
    readonly deviceId: string;
    readonly vaultMasterKey: VaultMasterKey;
    readonly vaultId?: string;
  },
): Promise<void> {
  const encodedVmk = encodeVaultMasterKey(credentials.vaultMasterKey);
  const cleanVaultId = credentials.vaultId?.trim() ?? "";
  if (cleanVaultId.length > 0) {
    const scoped = await deriveVaultScopedSecretKeys(cleanVaultId);
    await store.setSecret(scoped.deviceToken, credentials.deviceToken);
    await store.setSecret(scoped.deviceId, credentials.deviceId);
    await store.setSecret(scoped.vaultMasterKey, encodedVmk);
    return;
  }
  await store.setSecret(SECRET_KEY_DEVICE_TOKEN, credentials.deviceToken);
  await store.setSecret(SECRET_KEY_DEVICE_ID, credentials.deviceId);
  await store.setSecret(SECRET_KEY_VAULT_MASTER_KEY, encodedVmk);
}
