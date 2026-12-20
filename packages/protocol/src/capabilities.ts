import * as v from "valibot";

export const CAPABILITIES = [
  "e2ee-v1",
  "whole-file-r2-v1",
  "ws-hibernation-v1",
  "selective-checkout-v1",
] as const;

export type Capability = (typeof CAPABILITIES)[number];

export const DEFAULT_HANDSHAKE_CAPABILITIES: readonly Capability[] = [
  "e2ee-v1",
  "whole-file-r2-v1",
  "ws-hibernation-v1",
  "selective-checkout-v1",
];

export const CAPABILITY_SET: ReadonlySet<Capability> = new Set<Capability>(CAPABILITIES);

export const CapabilitySchema = v.picklist(CAPABILITIES);

export const WireCapabilityTokenSchema = v.pipe(
  v.string(),
  v.regex(
    /^[a-z0-9][a-z0-9._-]{0,63}$/,
    "Capability token must be 1..64 lowercase alphanumeric, '.', '_', or '-' characters",
  ),
);

export function isCapability(value: unknown): value is Capability {
  return typeof value === "string" && (CAPABILITY_SET as ReadonlySet<string>).has(value);
}

export function filterKnownCapabilities(tokens: readonly string[]): Capability[] {
  const seen = new Set<Capability>();
  for (const token of tokens) {
    if (isCapability(token)) {
      seen.add(token);
    }
  }
  return [...seen];
}
