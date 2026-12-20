import * as v from "valibot";

export const PROTOCOL_VERSION = 1 as const;
export type ProtocolVersion = typeof PROTOCOL_VERSION;

export const CLIENT_FORMAT_VERSION = 1 as const;
export type ClientFormatVersion = typeof CLIENT_FORMAT_VERSION;

export const MIN_CLIENT_FORMAT_VERSION = 1 as const;

export interface ProtocolRange {
  readonly min: number;
  readonly max: number;
}

export const SUPPORTED_PROTOCOL_RANGE: ProtocolRange = {
  min: PROTOCOL_VERSION,
  max: PROTOCOL_VERSION,
};

const MAX_VERSION_NUMBER = 1_000_000;

export const PositiveVersionIntSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(1),
  v.maxValue(MAX_VERSION_NUMBER),
);

export const ProtocolRangeSchema = v.pipe(
  v.object({
    min: PositiveVersionIntSchema,
    max: PositiveVersionIntSchema,
  }),
  v.check(
    (range) => range.min <= range.max,
    "supportedProtocolRange.min must be less than or equal to max",
  ),
);

export function isSupportedProtocolVersion(value: unknown): value is ProtocolVersion {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= SUPPORTED_PROTOCOL_RANGE.min &&
    value <= SUPPORTED_PROTOCOL_RANGE.max
  );
}

export function negotiateProtocolVersion(
  clientRange: ProtocolRange,
  serverRange: ProtocolRange = SUPPORTED_PROTOCOL_RANGE,
): number | null {
  if (clientRange.min > clientRange.max || serverRange.min > serverRange.max) {
    return null;
  }
  const low = Math.max(clientRange.min, serverRange.min);
  const high = Math.min(clientRange.max, serverRange.max);
  return low <= high ? high : null;
}
