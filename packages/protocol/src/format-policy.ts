import * as v from "valibot";
import { VaultIdSchema } from "./enrollment.js";
import {
  createErrorEnvelope,
  formatValidationIssues,
  ProtocolErrorDetailSchema,
  type ProtocolParseResult,
} from "./errors.js";
import { PositiveVersionIntSchema } from "./version.js";

export const CLIENT_FORMAT_VERSION_HEADER = "x-ocs-client-format-version" as const;
export const LEGACY_ABSENT_FORMAT_VERSION = 1 as const;
export const WS_CLOSE_UPGRADE_REQUIRED = 4426 as const;

export const RECONCILE_MODES = ["delta", "head_snapshot"] as const;
export type ReconcileMode = (typeof RECONCILE_MODES)[number];
export const ReconcileModeSchema = v.picklist(RECONCILE_MODES);

export interface ClientUpgradeRequiredEnvelope {
  readonly error: {
    readonly code: "client_upgrade_required";
    readonly message: string;
    readonly retryable: false;
  };
  readonly minClientFormatVersion: number;
}

export interface UpdateFormatRequirementRequest {
  readonly minClientFormatVersion: number;
}

export interface UpdateFormatRequirementResponse {
  readonly vaultId: string;
  readonly minClientFormatVersion: number;
  readonly previousMinClientFormatVersion: number;
}

export const ClientUpgradeRequiredEnvelopeSchema = v.object({
  error: v.pipe(
    ProtocolErrorDetailSchema,
    v.check(
      (detail) => detail.code === "client_upgrade_required" && detail.retryable === false,
      "client_upgrade_required envelope must have code 'client_upgrade_required' and retryable === false",
    ),
  ),
  minClientFormatVersion: PositiveVersionIntSchema,
});

export const UpdateFormatRequirementRequestSchema = v.object({
  minClientFormatVersion: PositiveVersionIntSchema,
});

export const UpdateFormatRequirementResponseSchema = v.object({
  vaultId: VaultIdSchema,
  minClientFormatVersion: PositiveVersionIntSchema,
  previousMinClientFormatVersion: PositiveVersionIntSchema,
});

export function createClientUpgradeRequiredEnvelope(
  minClientFormatVersion: number,
  message?: string,
): ClientUpgradeRequiredEnvelope {
  const defaultMsg = `Vault requires client format v${minClientFormatVersion} or newer.`;
  const base = createErrorEnvelope("client_upgrade_required", message ?? defaultMsg, false);
  return {
    error: {
      code: "client_upgrade_required",
      message: base.error.message,
      retryable: false,
    },
    minClientFormatVersion,
  };
}

export function safeParseClientUpgradeRequiredEnvelope(
  input: unknown,
): ProtocolParseResult<ClientUpgradeRequiredEnvelope> {
  const parsed = v.safeParse(ClientUpgradeRequiredEnvelopeSchema, input);
  if (!parsed.success) {
    return { success: false, message: formatValidationIssues(parsed.issues) };
  }
  return {
    success: true,
    value: {
      error: {
        code: "client_upgrade_required",
        message: parsed.output.error.message,
        retryable: false,
      },
      minClientFormatVersion: parsed.output.minClientFormatVersion,
    },
  };
}

export function parseClientUpgradeRequiredEnvelope(input: unknown): ClientUpgradeRequiredEnvelope {
  const result = safeParseClientUpgradeRequiredEnvelope(input);
  if (!result.success) {
    throw new Error(`Invalid ClientUpgradeRequiredEnvelope: ${result.message}`);
  }
  return result.value;
}

export function safeParseUpdateFormatRequirementRequest(
  input: unknown,
): ProtocolParseResult<UpdateFormatRequirementRequest> {
  const parsed = v.safeParse(UpdateFormatRequirementRequestSchema, input);
  if (!parsed.success) {
    return { success: false, message: formatValidationIssues(parsed.issues) };
  }
  return { success: true, value: parsed.output };
}

export function parseUpdateFormatRequirementRequest(
  input: unknown,
): UpdateFormatRequirementRequest {
  const result = safeParseUpdateFormatRequirementRequest(input);
  if (!result.success) {
    throw new Error(`Invalid UpdateFormatRequirementRequest: ${result.message}`);
  }
  return result.value;
}

export function safeParseUpdateFormatRequirementResponse(
  input: unknown,
): ProtocolParseResult<UpdateFormatRequirementResponse> {
  const parsed = v.safeParse(UpdateFormatRequirementResponseSchema, input);
  if (!parsed.success) {
    return { success: false, message: formatValidationIssues(parsed.issues) };
  }
  return { success: true, value: parsed.output };
}

export function parseUpdateFormatRequirementResponse(
  input: unknown,
): UpdateFormatRequirementResponse {
  const result = safeParseUpdateFormatRequirementResponse(input);
  if (!result.success) {
    throw new Error(`Invalid UpdateFormatRequirementResponse: ${result.message}`);
  }
  return result.value;
}

export function parseClientFormatVersionHeader(
  rawHeader: string | null | undefined,
): ProtocolParseResult<number> {
  if (rawHeader === null || rawHeader === undefined) {
    return { success: true, value: LEGACY_ABSENT_FORMAT_VERSION };
  }
  const trimmed = rawHeader.trim();
  if (trimmed.length === 0) {
    return { success: true, value: LEGACY_ABSENT_FORMAT_VERSION };
  }
  if (!/^[1-9]\d{0,6}$/.test(trimmed)) {
    return {
      success: false,
      message: `${CLIENT_FORMAT_VERSION_HEADER} must be a positive integer`,
    };
  }
  const parsed = v.safeParse(PositiveVersionIntSchema, Number(trimmed));
  if (!parsed.success) {
    return { success: false, message: formatValidationIssues(parsed.issues) };
  }
  return { success: true, value: parsed.output };
}
