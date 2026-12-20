import {
  type Capability,
  CLIENT_FORMAT_VERSION,
  DEFAULT_HANDSHAKE_CAPABILITIES,
  type HandshakeCompatibleResponse,
  type HandshakeIncompatibleReason,
  type HandshakeIncompatibleResponse,
  type HandshakeRequest,
  type ProtocolErrorCode,
  type ProtocolRange,
  SUPPORTED_PROTOCOL_RANGE,
  safeParseErrorEnvelope,
  safeParseHandshakeResponse,
} from "@ocs/protocol";
import type { HttpTransport } from "./ports.js";

const LOCAL_HTTP_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "host.docker.internal"]);

export interface NegotiateHandshakeOptions {
  readonly serverUrl: string;
  readonly clientPluginVersion: string;
  readonly vaultId?: string;
  readonly supportedProtocolRange?: ProtocolRange;
  readonly clientFormatVersion?: number;
  readonly capabilities?: readonly Capability[];
  readonly transport?: HttpTransport;
  readonly signal?: AbortSignal;
}

export type HandshakeNegotiationResult =
  | {
      readonly status: "compatible";
      readonly response: HandshakeCompatibleResponse;
    }
  | {
      readonly status: "incompatible";
      readonly reason: HandshakeIncompatibleReason;
      readonly response: HandshakeIncompatibleResponse;
    }
  | {
      readonly status: "error";
      readonly message: string;
      readonly retryable: boolean;
      readonly code?: ProtocolErrorCode;
      readonly httpStatus?: number;
    };

export function resolveHandshakeUrl(serverUrl: string): string {
  const trimmed = serverUrl.trim();
  if (trimmed.length === 0) {
    throw new RangeError("Server URL must not be empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RangeError(`Invalid server URL: "${trimmed}"`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new RangeError(`Unsupported server URL protocol "${parsed.protocol}"`);
  }
  if (parsed.protocol === "http:" && !LOCAL_HTTP_HOSTNAMES.has(parsed.hostname.toLowerCase())) {
    throw new RangeError("Cleartext HTTP server URLs are only allowed for local loopback hosts");
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new RangeError("Server URL must not embed credentials");
  }
  const basePath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = `${basePath}/v1/handshake`;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function verifyCompatibleHandshake(
  response: HandshakeCompatibleResponse,
  httpStatus: number,
  clientRange: ProtocolRange,
  clientFormatVersion: number,
): HandshakeNegotiationResult {
  const negotiated = response.negotiatedProtocolVersion;
  if (negotiated < clientRange.min || negotiated > clientRange.max) {
    return {
      status: "error",
      message: `Server negotiated unsupported protocol version ${negotiated}`,
      retryable: false,
      httpStatus,
    };
  }
  if (clientFormatVersion < response.minClientFormatVersion) {
    return {
      status: "incompatible",
      reason: "client_upgrade_required",
      response: {
        compatible: false,
        reason: "client_upgrade_required",
        supportedProtocolRange: clientRange,
        minClientFormatVersion: response.minClientFormatVersion,
      },
    };
  }
  return { status: "compatible", response };
}

function parseServerPayload(
  rawJson: unknown,
  httpStatus: number,
  clientRange: ProtocolRange,
  clientFormatVersion: number,
): HandshakeNegotiationResult {
  if (httpStatus === 200 || httpStatus === 426) {
    const hs = safeParseHandshakeResponse(rawJson);
    if (hs.success) {
      if (!hs.value.compatible) {
        return { status: "incompatible", reason: hs.value.reason, response: hs.value };
      }
      return verifyCompatibleHandshake(hs.value, httpStatus, clientRange, clientFormatVersion);
    }
  }

  const errEnvelope = safeParseErrorEnvelope(rawJson);
  if (errEnvelope.success) {
    return {
      status: "error",
      code: errEnvelope.value.error.code,
      message: errEnvelope.value.error.message,
      retryable: errEnvelope.value.error.retryable,
      httpStatus,
    };
  }

  return {
    status: "error",
    message: `Unexpected handshake response (HTTP ${httpStatus})`,
    retryable: httpStatus >= 500,
    httpStatus,
  };
}

function buildHandshakeRequest(options: NegotiateHandshakeOptions): HandshakeRequest {
  const trimmedVaultId = options.vaultId?.trim();
  return {
    clientPluginVersion: options.clientPluginVersion,
    supportedProtocolRange: options.supportedProtocolRange ?? SUPPORTED_PROTOCOL_RANGE,
    clientFormatVersion: options.clientFormatVersion ?? CLIENT_FORMAT_VERSION,
    capabilities: options.capabilities ?? DEFAULT_HANDSHAKE_CAPABILITIES,
    ...(trimmedVaultId ? { vaultId: trimmedVaultId } : {}),
  };
}

export async function negotiateHandshake(
  options: NegotiateHandshakeOptions,
): Promise<HandshakeNegotiationResult> {
  let endpointUrl: string;
  try {
    endpointUrl = resolveHandshakeUrl(options.serverUrl);
  } catch (err) {
    return {
      status: "error",
      message: err instanceof Error ? err.message : "Invalid server URL",
      retryable: false,
    };
  }

  const payload = buildHandshakeRequest(options);
  const transport = options.transport ?? globalThis.fetch.bind(globalThis);
  try {
    const response = await transport(endpointUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(payload),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const rawText = await response.text();
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawText);
    } catch {
      return {
        status: "error",
        message: `Non-JSON handshake response (HTTP ${response.status})`,
        retryable: response.status >= 500 || response.status === 429,
        httpStatus: response.status,
      };
    }
    return parseServerPayload(
      rawJson,
      response.status,
      payload.supportedProtocolRange,
      payload.clientFormatVersion,
    );
  } catch (err) {
    const isAbort = err instanceof DOMException && err.name === "AbortError";
    return {
      status: "error",
      message: err instanceof Error ? err.message : "Handshake request failed",
      retryable: !isAbort,
    };
  }
}
