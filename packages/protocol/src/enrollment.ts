import * as v from "valibot";
import { formatValidationIssues, type ProtocolParseResult } from "./errors.js";

export const DEVICE_TOKEN_PREFIX = "ocs_dev_" as const;
export const PAIRING_CODE_PREFIX = "ocs_pair_" as const;

export const MIN_PAIRING_TTL_SECONDS = 30 as const;
export const MAX_PAIRING_TTL_SECONDS = 3_600 as const;
export const DEFAULT_PAIRING_TTL_SECONDS = 600 as const;

export const DEVICE_PLATFORMS = ["macos", "windows", "linux", "ios", "android", "unknown"] as const;

export type DevicePlatform = (typeof DEVICE_PLATFORMS)[number];

export interface CreatePairingCodeRequest {
  readonly ttlSeconds?: number;
}

export interface CreatePairingCodeResponse {
  readonly pairingCode: string;
  readonly expiresAt: string;
}

export interface PairDeviceRequest {
  readonly pairingCode: string;
  readonly deviceLabel: string;
  readonly platform: DevicePlatform;
}

export interface PairDeviceResponse {
  readonly vaultId: string;
  readonly deviceId: string;
  readonly deviceToken: string;
}

export interface DeviceRecord {
  readonly deviceId: string;
  readonly deviceLabel: string;
  readonly platform: DevicePlatform;
  readonly createdAt: string;
  readonly revokedAt: string | null;
}

export interface ListDevicesResponse {
  readonly devices: readonly DeviceRecord[];
}

export interface RevokeDeviceRequest {
  readonly deviceId: string;
}

export interface RevokeDeviceResponse {
  readonly deviceId: string;
  readonly revokedAt: string;
}

export const VaultIdSchema = v.pipe(
  v.string(),
  v.regex(
    /^[A-Za-z0-9._-]{1,128}$/,
    "vaultId must be 1..128 ASCII alphanumeric, '.', '_', or '-' characters",
  ),
  v.check((id) => id !== "." && id !== "..", "vaultId must not be '.' or '..'"),
);

export const OpaqueIdSchema = (fieldLabel: string, maxLen = 128) =>
  v.pipe(
    v.string(),
    v.regex(
      new RegExp(`^[A-Za-z0-9._-]{1,${maxLen}}$`),
      `${fieldLabel} must be 1..${maxLen} ASCII alphanumeric, '.', '_', or '-' characters`,
    ),
  );

export const IsoTimestampSchema = v.pipe(
  v.string(),
  v.minLength(10),
  v.maxLength(64),
  v.regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/,
    "Must be an ISO-8601 UTC/offset timestamp",
  ),
  v.check((text) => !Number.isNaN(Date.parse(text)), "Must parse as a valid timestamp"),
);

export const DevicePlatformSchema = v.picklist(DEVICE_PLATFORMS);

export const DeviceTokenSchema = v.pipe(
  v.string(),
  v.regex(
    /^ocs_dev_[A-Za-z0-9_-]{16,128}$/,
    "deviceToken must start with 'ocs_dev_' followed by 16..128 base64url characters",
  ),
);

const PairingCodeSchema = v.pipe(
  v.string(),
  v.minLength(6),
  v.maxLength(256),
  v.check(
    (text) => text.trim() === text && !/\s/.test(text),
    "pairingCode must not contain spaces",
  ),
);

const DeviceLabelSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(128),
  v.check((text) => text.trim().length > 0, "deviceLabel must not be blank"),
);

export const CreatePairingCodeRequestSchema = v.object({
  ttlSeconds: v.optional(
    v.pipe(
      v.number(),
      v.integer(),
      v.minValue(MIN_PAIRING_TTL_SECONDS),
      v.maxValue(MAX_PAIRING_TTL_SECONDS),
    ),
  ),
});

export const CreatePairingCodeResponseSchema = v.object({
  pairingCode: PairingCodeSchema,
  expiresAt: IsoTimestampSchema,
});

export const PairDeviceRequestSchema = v.object({
  pairingCode: PairingCodeSchema,
  deviceLabel: DeviceLabelSchema,
  platform: DevicePlatformSchema,
});

export const PairDeviceResponseSchema = v.object({
  vaultId: VaultIdSchema,
  deviceId: OpaqueIdSchema("deviceId"),
  deviceToken: DeviceTokenSchema,
});

export const DeviceRecordSchema = v.object({
  deviceId: OpaqueIdSchema("deviceId"),
  deviceLabel: DeviceLabelSchema,
  platform: DevicePlatformSchema,
  createdAt: IsoTimestampSchema,
  revokedAt: v.nullable(IsoTimestampSchema),
});

export const ListDevicesResponseSchema = v.object({
  devices: v.pipe(v.array(DeviceRecordSchema), v.maxLength(1_000)),
});

export const RevokeDeviceRequestSchema = v.object({
  deviceId: OpaqueIdSchema("deviceId"),
});

export const RevokeDeviceResponseSchema = v.object({
  deviceId: OpaqueIdSchema("deviceId"),
  revokedAt: IsoTimestampSchema,
});

function toParseResult<T>(
  parsed: v.SafeParseResult<v.GenericSchema<unknown, T>>,
): ProtocolParseResult<T> {
  if (!parsed.success) {
    return { success: false, message: formatValidationIssues(parsed.issues) };
  }
  return { success: true, value: parsed.output };
}

function parseOrThrow<T>(label: string, result: ProtocolParseResult<T>): T {
  if (!result.success) {
    throw new Error(`Invalid ${label}: ${result.message}`);
  }
  return result.value;
}

export function safeParseCreatePairingCodeRequest(
  input: unknown,
): ProtocolParseResult<CreatePairingCodeRequest> {
  const parsed = v.safeParse(CreatePairingCodeRequestSchema, input);
  if (!parsed.success) {
    return { success: false, message: formatValidationIssues(parsed.issues) };
  }
  return {
    success: true,
    value: parsed.output.ttlSeconds !== undefined ? { ttlSeconds: parsed.output.ttlSeconds } : {},
  };
}

export function parseCreatePairingCodeRequest(input: unknown): CreatePairingCodeRequest {
  return parseOrThrow("CreatePairingCodeRequest", safeParseCreatePairingCodeRequest(input));
}

export function safeParseCreatePairingCodeResponse(
  input: unknown,
): ProtocolParseResult<CreatePairingCodeResponse> {
  return toParseResult(v.safeParse(CreatePairingCodeResponseSchema, input));
}

export function parseCreatePairingCodeResponse(input: unknown): CreatePairingCodeResponse {
  return parseOrThrow("CreatePairingCodeResponse", safeParseCreatePairingCodeResponse(input));
}

export function safeParsePairDeviceRequest(input: unknown): ProtocolParseResult<PairDeviceRequest> {
  return toParseResult(v.safeParse(PairDeviceRequestSchema, input));
}

export function parsePairDeviceRequest(input: unknown): PairDeviceRequest {
  return parseOrThrow("PairDeviceRequest", safeParsePairDeviceRequest(input));
}

export function safeParsePairDeviceResponse(
  input: unknown,
): ProtocolParseResult<PairDeviceResponse> {
  return toParseResult(v.safeParse(PairDeviceResponseSchema, input));
}

export function parsePairDeviceResponse(input: unknown): PairDeviceResponse {
  return parseOrThrow("PairDeviceResponse", safeParsePairDeviceResponse(input));
}

export function safeParseListDevicesResponse(
  input: unknown,
): ProtocolParseResult<ListDevicesResponse> {
  return toParseResult(v.safeParse(ListDevicesResponseSchema, input));
}

export function parseListDevicesResponse(input: unknown): ListDevicesResponse {
  return parseOrThrow("ListDevicesResponse", safeParseListDevicesResponse(input));
}

export function safeParseRevokeDeviceRequest(
  input: unknown,
): ProtocolParseResult<RevokeDeviceRequest> {
  return toParseResult(v.safeParse(RevokeDeviceRequestSchema, input));
}

export function parseRevokeDeviceRequest(input: unknown): RevokeDeviceRequest {
  return parseOrThrow("RevokeDeviceRequest", safeParseRevokeDeviceRequest(input));
}

export function safeParseRevokeDeviceResponse(
  input: unknown,
): ProtocolParseResult<RevokeDeviceResponse> {
  return toParseResult(v.safeParse(RevokeDeviceResponseSchema, input));
}

export function parseRevokeDeviceResponse(input: unknown): RevokeDeviceResponse {
  return parseOrThrow("RevokeDeviceResponse", safeParseRevokeDeviceResponse(input));
}
