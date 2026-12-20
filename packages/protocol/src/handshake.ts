import * as v from "valibot";
import {
  type Capability,
  DEFAULT_HANDSHAKE_CAPABILITIES,
  filterKnownCapabilities,
  WireCapabilityTokenSchema,
} from "./capabilities.js";
import { formatValidationIssues, type ProtocolParseResult } from "./errors.js";
import {
  MIN_CLIENT_FORMAT_VERSION,
  negotiateProtocolVersion,
  PositiveVersionIntSchema,
  type ProtocolRange,
  ProtocolRangeSchema,
  SUPPORTED_PROTOCOL_RANGE,
} from "./version.js";

export const HANDSHAKE_INCOMPATIBLE_REASONS = [
  "protocol_unsupported",
  "client_upgrade_required",
] as const;

export type HandshakeIncompatibleReason = (typeof HANDSHAKE_INCOMPATIBLE_REASONS)[number];

export interface HandshakeRequest {
  readonly clientPluginVersion: string;
  readonly supportedProtocolRange: ProtocolRange;
  readonly clientFormatVersion: number;
  readonly capabilities: readonly Capability[];
  readonly vaultId?: string;
}

export interface HandshakeCompatibleResponse {
  readonly compatible: true;
  readonly negotiatedProtocolVersion: number;
  readonly serverCapabilities: readonly Capability[];
  readonly minClientFormatVersion: number;
  readonly vaultReady?: boolean;
}

export interface HandshakeIncompatibleResponse {
  readonly compatible: false;
  readonly reason: HandshakeIncompatibleReason;
  readonly supportedProtocolRange: ProtocolRange;
  readonly minClientFormatVersion: number;
}

export type HandshakeResponse = HandshakeCompatibleResponse | HandshakeIncompatibleResponse;

const NonBlankIdentifierSchema = (fieldLabel: string, maxLen: number) =>
  v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(maxLen),
    v.check((text) => text.trim().length > 0, `${fieldLabel} must not be blank`),
  );

export const HandshakeRequestSchema = v.object({
  clientPluginVersion: NonBlankIdentifierSchema("clientPluginVersion", 64),
  supportedProtocolRange: ProtocolRangeSchema,
  clientFormatVersion: PositiveVersionIntSchema,
  capabilities: v.pipe(v.array(WireCapabilityTokenSchema), v.maxLength(64)),
  vaultId: v.optional(NonBlankIdentifierSchema("vaultId", 128)),
});

export const HandshakeCompatibleResponseSchema = v.object({
  compatible: v.literal(true),
  negotiatedProtocolVersion: PositiveVersionIntSchema,
  serverCapabilities: v.pipe(v.array(WireCapabilityTokenSchema), v.maxLength(64)),
  minClientFormatVersion: PositiveVersionIntSchema,
  vaultReady: v.optional(v.boolean()),
});

export const HandshakeIncompatibleResponseSchema = v.object({
  compatible: v.literal(false),
  reason: v.picklist(HANDSHAKE_INCOMPATIBLE_REASONS),
  supportedProtocolRange: ProtocolRangeSchema,
  minClientFormatVersion: PositiveVersionIntSchema,
});

export const HandshakeResponseSchema = v.variant("compatible", [
  HandshakeCompatibleResponseSchema,
  HandshakeIncompatibleResponseSchema,
]);

export function safeParseHandshakeRequest(input: unknown): ProtocolParseResult<HandshakeRequest> {
  const parsed = v.safeParse(HandshakeRequestSchema, input);
  if (!parsed.success) {
    return { success: false, message: formatValidationIssues(parsed.issues) };
  }
  const { vaultId, capabilities, ...rest } = parsed.output;
  const knownCapabilities = filterKnownCapabilities(capabilities);
  return {
    success: true,
    value:
      vaultId !== undefined
        ? { ...rest, capabilities: knownCapabilities, vaultId }
        : { ...rest, capabilities: knownCapabilities },
  };
}

export function parseHandshakeRequest(input: unknown): HandshakeRequest {
  const result = safeParseHandshakeRequest(input);
  if (!result.success) {
    throw new Error(`Invalid HandshakeRequest: ${result.message}`);
  }
  return result.value;
}

export function safeParseHandshakeResponse(input: unknown): ProtocolParseResult<HandshakeResponse> {
  const parsed = v.safeParse(HandshakeResponseSchema, input);
  if (!parsed.success) {
    return { success: false, message: formatValidationIssues(parsed.issues) };
  }
  if (!parsed.output.compatible) {
    return { success: true, value: parsed.output };
  }
  const { vaultReady, serverCapabilities, ...rest } = parsed.output;
  const knownServerCapabilities = filterKnownCapabilities(serverCapabilities);
  return {
    success: true,
    value:
      vaultReady !== undefined
        ? { ...rest, serverCapabilities: knownServerCapabilities, vaultReady }
        : { ...rest, serverCapabilities: knownServerCapabilities },
  };
}

export function parseHandshakeResponse(input: unknown): HandshakeResponse {
  const result = safeParseHandshakeResponse(input);
  if (!result.success) {
    throw new Error(`Invalid HandshakeResponse: ${result.message}`);
  }
  return result.value;
}

export interface EvaluateHandshakeOptions {
  readonly supportedProtocolRange?: ProtocolRange;
  readonly minClientFormatVersion?: number;
  readonly serverCapabilities?: readonly Capability[];
  readonly vaultReady?: boolean;
}

export function evaluateHandshake(
  request: HandshakeRequest,
  options: EvaluateHandshakeOptions = {},
): HandshakeResponse {
  const serverRange = options.supportedProtocolRange ?? SUPPORTED_PROTOCOL_RANGE;
  const minClientFormatVersion = options.minClientFormatVersion ?? MIN_CLIENT_FORMAT_VERSION;
  const serverCapabilities = options.serverCapabilities ?? DEFAULT_HANDSHAKE_CAPABILITIES;

  const negotiatedProtocolVersion = negotiateProtocolVersion(
    request.supportedProtocolRange,
    serverRange,
  );
  if (negotiatedProtocolVersion === null) {
    return {
      compatible: false,
      reason: "protocol_unsupported",
      supportedProtocolRange: serverRange,
      minClientFormatVersion,
    };
  }

  if (request.clientFormatVersion < minClientFormatVersion) {
    return {
      compatible: false,
      reason: "client_upgrade_required",
      supportedProtocolRange: serverRange,
      minClientFormatVersion,
    };
  }

  return {
    compatible: true,
    negotiatedProtocolVersion,
    serverCapabilities: [...serverCapabilities],
    minClientFormatVersion,
    ...(options.vaultReady !== undefined ? { vaultReady: options.vaultReady } : {}),
  };
}
