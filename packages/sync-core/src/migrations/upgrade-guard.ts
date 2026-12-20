import {
  CLIENT_FORMAT_VERSION,
  CLIENT_FORMAT_VERSION_HEADER,
  parseUpdateFormatRequirementResponse,
  type UpdateFormatRequirementResponse,
} from "@ocs/protocol";
import { requestValidatedJson, SyncApiError } from "../enrollment-client.js";
import type { HttpTransport } from "../ports.js";
import { resolveServerHttpUrl } from "../server-url.js";

export function resolveClientFormatVersion(override?: number): number {
  const version = override ?? CLIENT_FORMAT_VERSION;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    throw new RangeError(
      `clientFormatVersion must be a positive integer; got "${String(version)}"`,
    );
  }
  return version;
}

export function buildClientFormatHeaders(clientFormatVersion?: number): Record<string, string> {
  return {
    [CLIENT_FORMAT_VERSION_HEADER]: String(resolveClientFormatVersion(clientFormatVersion)),
  };
}

export function extractUpgradeRequiredVersion(err: unknown): number | null {
  if (err instanceof SyncApiError && err.isUpgradeRequired) {
    return err.minClientFormatVersion ?? null;
  }
  return null;
}

export function createUpgradeRequiredApiError(
  clientFormatVersion: number,
  minClientFormatVersion: number,
): SyncApiError {
  return new SyncApiError({
    message: `Vault requires client format v${minClientFormatVersion} or newer (current client format v${clientFormatVersion}).`,
    code: "client_upgrade_required",
    retryable: false,
    status: 426,
    minClientFormatVersion,
  });
}

export interface UpdateVaultFormatRequirementClientOptions {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly authToken: string;
  readonly minClientFormatVersion: number;
  readonly clientFormatVersion?: number;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
}

export async function updateVaultFormatRequirement(
  options: UpdateVaultFormatRequirementClientOptions,
): Promise<UpdateFormatRequirementResponse> {
  const minVersion = resolveClientFormatVersion(options.minClientFormatVersion);
  const callerFormat = resolveClientFormatVersion(options.clientFormatVersion ?? minVersion);
  const url = resolveServerHttpUrl(
    options.serverUrl,
    `/v1/vaults/${encodeURIComponent(options.vaultId)}/format-requirement`,
  );
  return requestValidatedJson({
    url,
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${options.authToken}`,
      ...buildClientFormatHeaders(callerFormat),
    },
    body: JSON.stringify({ minClientFormatVersion: minVersion }),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.transport ? { transport: options.transport } : {}),
    label: "updateVaultFormatRequirement",
    parse: parseUpdateFormatRequirementResponse,
  });
}
