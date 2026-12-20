import {
  type CreatePairingCodeResponse,
  type DevicePlatform,
  type ListDevicesResponse,
  type PairDeviceResponse,
  type ProtocolErrorCode,
  type ProtocolParseResult,
  parseCreatePairingCodeResponse,
  parseListDevicesResponse,
  parsePairDeviceResponse,
  parseRevokeDeviceResponse,
  type RevokeDeviceResponse,
  safeParseClientUpgradeRequiredEnvelope,
  safeParseErrorEnvelope,
} from "@ocs/protocol";
import type { HttpTransport } from "./ports.js";
import { resolveServerHttpUrl } from "./server-url.js";

export class SyncApiError extends Error {
  readonly status: number | undefined;
  readonly code: ProtocolErrorCode | undefined;
  readonly retryable: boolean;
  readonly minClientFormatVersion: number | undefined;

  constructor(options: {
    readonly message: string;
    readonly retryable: boolean;
    readonly status?: number;
    readonly code?: ProtocolErrorCode;
    readonly minClientFormatVersion?: number;
  }) {
    super(options.message);
    this.name = "SyncApiError";
    this.status = options.status;
    this.code = options.code;
    this.retryable = options.retryable;
    this.minClientFormatVersion = options.minClientFormatVersion;
  }

  get isRevoked(): boolean {
    return this.code === "device_revoked";
  }

  get isUpgradeRequired(): boolean {
    return this.code === "client_upgrade_required" || this.status === 426;
  }
}

export async function throwSyncApiResponseError(
  status: number,
  rawText: string,
  fallbackLabel: string,
): Promise<never> {
  try {
    const rawJson: unknown = JSON.parse(rawText);
    const upgradeParsed = safeParseClientUpgradeRequiredEnvelope(rawJson);
    if (upgradeParsed.success) {
      throw new SyncApiError({
        message: upgradeParsed.value.error.message,
        code: "client_upgrade_required",
        retryable: false,
        status,
        minClientFormatVersion: upgradeParsed.value.minClientFormatVersion,
      });
    }
    const parsed = safeParseErrorEnvelope(rawJson);
    if (parsed.success) {
      throw new SyncApiError({
        message: parsed.value.error.message,
        code: parsed.value.error.code,
        retryable: parsed.value.error.retryable,
        status,
      });
    }
  } catch (err) {
    if (err instanceof SyncApiError) {
      throw err;
    }
  }
  throw new SyncApiError({
    message: `${fallbackLabel} failed (HTTP ${status})`,
    retryable: status >= 500 || status === 429,
    status,
  });
}

function getDefaultTransport(transport?: HttpTransport): HttpTransport {
  return transport ?? (globalThis.fetch.bind(globalThis) as unknown as HttpTransport);
}

export async function requestValidatedJson<T>(options: {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal?: AbortSignal;
  readonly transport?: HttpTransport;
  readonly label: string;
  readonly parse: (input: unknown) => T;
}): Promise<T> {
  const transport = getDefaultTransport(options.transport);
  let res: Awaited<ReturnType<HttpTransport>>;
  try {
    res = await transport(options.url, {
      method: options.method,
      headers: options.headers,
      ...(options.body !== undefined ? { body: options.body } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    if (err instanceof SyncApiError) {
      throw err;
    }
    const isAbort = err instanceof DOMException && err.name === "AbortError";
    throw new SyncApiError({
      message: err instanceof Error ? err.message : `${options.label} network failure`,
      retryable: !isAbort,
    });
  }

  const rawText = await res.text();
  if (!res.ok) {
    return throwSyncApiResponseError(res.status, rawText, options.label);
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new SyncApiError({
      message: `Malformed JSON response from ${options.label}`,
      retryable: false,
      status: res.status,
    });
  }
  return options.parse(parsedJson);
}

export interface CreatePairingCodeClientOptions {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly authToken: string;
  readonly ttlSeconds?: number;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
}

export async function createPairingCode(
  options: CreatePairingCodeClientOptions,
): Promise<CreatePairingCodeResponse> {
  const url = resolveServerHttpUrl(
    options.serverUrl,
    `/v1/vaults/${encodeURIComponent(options.vaultId)}/pairing-codes`,
  );
  const body =
    options.ttlSeconds !== undefined ? JSON.stringify({ ttlSeconds: options.ttlSeconds }) : "{}";
  return requestValidatedJson({
    url,
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${options.authToken}`,
    },
    body,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.transport ? { transport: options.transport } : {}),
    label: "createPairingCode",
    parse: parseCreatePairingCodeResponse,
  });
}

export interface PairDeviceClientOptions {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly pairingCode: string;
  readonly deviceLabel: string;
  readonly platform: DevicePlatform;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
}

export async function pairDevice(options: PairDeviceClientOptions): Promise<PairDeviceResponse> {
  const url = resolveServerHttpUrl(
    options.serverUrl,
    `/v1/vaults/${encodeURIComponent(options.vaultId)}/devices/pair`,
  );
  return requestValidatedJson({
    url,
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      pairingCode: options.pairingCode,
      deviceLabel: options.deviceLabel,
      platform: options.platform,
    }),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.transport ? { transport: options.transport } : {}),
    label: "pairDevice",
    parse: parsePairDeviceResponse,
  });
}

export interface ListDevicesClientOptions {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
}

export async function listDevices(options: ListDevicesClientOptions): Promise<ListDevicesResponse> {
  const url = resolveServerHttpUrl(
    options.serverUrl,
    `/v1/vaults/${encodeURIComponent(options.vaultId)}/devices`,
  );
  return requestValidatedJson({
    url,
    method: "GET",
    headers: { accept: "application/json", authorization: `Bearer ${options.deviceToken}` },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.transport ? { transport: options.transport } : {}),
    label: "listDevices",
    parse: parseListDevicesResponse,
  });
}

export interface RevokeDeviceClientOptions {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly authToken: string;
  readonly targetDeviceId: string;
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
}

export async function revokeDevice(
  options: RevokeDeviceClientOptions,
): Promise<RevokeDeviceResponse> {
  const url = resolveServerHttpUrl(
    options.serverUrl,
    `/v1/vaults/${encodeURIComponent(options.vaultId)}/devices/${encodeURIComponent(options.targetDeviceId)}/revoke`,
  );
  return requestValidatedJson({
    url,
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${options.authToken}`,
    },
    body: JSON.stringify({ deviceId: options.targetDeviceId }),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.transport ? { transport: options.transport } : {}),
    label: "revokeDevice",
    parse: parseRevokeDeviceResponse,
  });
}

export type { ProtocolParseResult };
