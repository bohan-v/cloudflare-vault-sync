import type { SecretStore } from "@ocs/sync-core";
import type { SecretBackendKind } from "./diagnostics.js";
import type { ObsidianCloudSyncSettings } from "./settings.js";

const SECRET_KEY_RE = /^[a-z0-9](?:[a-z0-9-]{0,126}[a-z0-9])?$/;

export interface ObsidianSecretStorageLike {
  getSecret(id: string): string | null;
  setSecret(id: string, secret: string): void;
  deleteSecret?: (id: string) => void;
}

export function assertValidSecretKey(key: string): void {
  if (typeof key !== "string" || !SECRET_KEY_RE.test(key)) {
    throw new RangeError(
      `Invalid secret key "${key}": must be lowercase alphanumeric with optional internal dashes`,
    );
  }
}

function assertNonEmptySecretValue(value: string): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new RangeError("Secret value must be a non-empty string");
  }
}

export class ObsidianKeychainSecretStore implements SecretStore {
  private readonly getStorage: () => ObsidianSecretStorageLike | undefined;

  constructor(getStorage: () => ObsidianSecretStorageLike | undefined) {
    this.getStorage = getStorage;
  }

  private resolveStorage(): ObsidianSecretStorageLike {
    const storage = this.getStorage();
    if (
      !storage ||
      typeof storage.getSecret !== "function" ||
      typeof storage.setSecret !== "function"
    ) {
      throw new Error("Obsidian SecretStorage is unavailable (requires Obsidian 1.11.4+)");
    }
    return storage;
  }

  async getSecret(key: string): Promise<string | null> {
    assertValidSecretKey(key);
    const raw = this.resolveStorage().getSecret(key);
    return raw === null || raw === "" ? null : raw;
  }

  async setSecret(key: string, value: string): Promise<void> {
    assertValidSecretKey(key);
    assertNonEmptySecretValue(value);
    this.resolveStorage().setSecret(key, value);
  }

  async deleteSecret(key: string): Promise<void> {
    assertValidSecretKey(key);
    const storage = this.resolveStorage();
    if (typeof storage.deleteSecret === "function") {
      storage.deleteSecret(key);
      return;
    }
    storage.setSecret(key, "");
  }
}

export interface QaProfileSecretStoreOptions {
  readonly readSettings: () => ObsidianCloudSyncSettings;
  readonly writeQaSecrets: (nextSecrets: Record<string, string>) => Promise<void>;
}

export class QaProfileSecretStore implements SecretStore {
  private readonly options: QaProfileSecretStoreOptions;

  constructor(options: QaProfileSecretStoreOptions) {
    this.options = options;
  }

  async getSecret(key: string): Promise<string | null> {
    assertValidSecretKey(key);
    const secrets = this.options.readSettings().qaSecrets;
    if (!secrets || !Object.hasOwn(secrets, key)) {
      return null;
    }
    const val = secrets[key];
    return typeof val === "string" && val.length > 0 ? val : null;
  }

  async setSecret(key: string, value: string): Promise<void> {
    assertValidSecretKey(key);
    assertNonEmptySecretValue(value);
    const current = this.options.readSettings().qaSecrets ?? {};
    const next: Record<string, string> = { ...current, [key]: value };
    await this.options.writeQaSecrets(next);
  }

  async deleteSecret(key: string): Promise<void> {
    assertValidSecretKey(key);
    const current = this.options.readSettings().qaSecrets;
    if (!current || !Object.hasOwn(current, key)) {
      return;
    }
    const next: Record<string, string> = {};
    for (const [k, v] of Object.entries(current)) {
      if (k !== key) {
        next[k] = v;
      }
    }
    await this.options.writeQaSecrets(next);
  }
}

export interface CreatePluginSecretStoreOptions {
  readonly qaMode: boolean;
  readonly getObsidianSecretStorage: () => ObsidianSecretStorageLike | undefined;
  readonly readSettings: () => ObsidianCloudSyncSettings;
  readonly writeQaSecrets: (nextSecrets: Record<string, string>) => Promise<void>;
}

export function createPluginSecretStore(options: CreatePluginSecretStoreOptions): {
  readonly store: SecretStore;
  readonly backend: SecretBackendKind;
} {
  if (options.qaMode) {
    return {
      backend: "qa-profile",
      store: new QaProfileSecretStore({
        readSettings: options.readSettings,
        writeQaSecrets: options.writeQaSecrets,
      }),
    };
  }
  return {
    backend: "obsidian-keychain",
    store: new ObsidianKeychainSecretStore(options.getObsidianSecretStorage),
  };
}
