import * as v from "valibot";

export const MAX_ERROR_MESSAGE_LENGTH = 2048;
const MAX_REPORTED_ISSUES = 5;
const MAX_SINGLE_ISSUE_CHARS = 240;

export const PROTOCOL_ERROR_CODES = [
  "bad_request",
  "method_not_allowed",
  "not_found",
  "unauthorized",
  "forbidden",
  "device_revoked",
  "invalid_pairing_code",
  "integrity_mismatch",
  "blob_missing",
  "payload_too_large",
  "conflict",
  "protocol_unsupported",
  "client_upgrade_required",
  "internal_error",
] as const;

export type ProtocolErrorCode = (typeof PROTOCOL_ERROR_CODES)[number];

export interface ProtocolErrorDetail {
  readonly code: ProtocolErrorCode;
  readonly message: string;
  readonly retryable: boolean;
}

export interface ProtocolErrorEnvelope {
  readonly error: ProtocolErrorDetail;
}

export type ProtocolParseResult<T> =
  | { readonly success: true; readonly value: T }
  | { readonly success: false; readonly message: string };

export const ProtocolErrorCodeSchema = v.picklist(PROTOCOL_ERROR_CODES);

export const ProtocolErrorDetailSchema = v.object({
  code: ProtocolErrorCodeSchema,
  message: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(MAX_ERROR_MESSAGE_LENGTH),
    v.check((text) => text.trim().length > 0, "error.message must not be blank"),
  ),
  retryable: v.boolean(),
});

export const ProtocolErrorEnvelopeSchema = v.object({
  error: ProtocolErrorDetailSchema,
});

function clampErrorMessage(message: string): string {
  const normalized = message.trim().length > 0 ? message : "Protocol error";
  if (normalized.length <= MAX_ERROR_MESSAGE_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_ERROR_MESSAGE_LENGTH - 1)}…`;
}

export function createErrorEnvelope(
  code: ProtocolErrorCode,
  message: string,
  retryable = false,
): ProtocolErrorEnvelope {
  return {
    error: {
      code,
      message: clampErrorMessage(message),
      retryable,
    },
  };
}

export function formatValidationIssues(issues: readonly v.BaseIssue<unknown>[]): string {
  const slice = issues.slice(0, MAX_REPORTED_ISSUES);
  const formatted = slice.map((issue) => {
    const path = issue.path?.map((item) => String(item.key)).join(".");
    const raw = path ? `${path}: ${issue.message}` : issue.message;
    return raw.length > MAX_SINGLE_ISSUE_CHARS
      ? `${raw.slice(0, MAX_SINGLE_ISSUE_CHARS - 1)}…`
      : raw;
  });
  const remaining = issues.length - slice.length;
  if (remaining > 0) {
    formatted.push(`(+${remaining} more validation issue${remaining === 1 ? "" : "s"})`);
  }
  return clampErrorMessage(formatted.join("; "));
}

export function safeParseErrorEnvelope(input: unknown): ProtocolParseResult<ProtocolErrorEnvelope> {
  const parsed = v.safeParse(ProtocolErrorEnvelopeSchema, input);
  if (!parsed.success) {
    return {
      success: false,
      message: formatValidationIssues(parsed.issues),
    };
  }
  return {
    success: true,
    value: parsed.output,
  };
}

export function parseErrorEnvelope(input: unknown): ProtocolErrorEnvelope {
  const result = safeParseErrorEnvelope(input);
  if (!result.success) {
    throw new Error(`Invalid ProtocolErrorEnvelope: ${result.message}`);
  }
  return result.value;
}
