import { PROTOCOL_VERSION, type ProtocolVersion } from "@ocs/protocol";

export const QA_TARGETS = ["local", "staging"] as const;

export type QaTarget = (typeof QA_TARGETS)[number];

export interface QaHarnessConfig {
  readonly target: QaTarget;
  readonly protocolVersion: ProtocolVersion;
}

export function resolveQaTarget(rawTarget?: string): QaTarget {
  const normalized = rawTarget?.trim();
  if (!normalized || normalized === "local") {
    return "local";
  }
  if (normalized === "staging") {
    return "staging";
  }
  throw new RangeError(
    `Unsupported QA_TARGET "${normalized}". Expected one of: ${QA_TARGETS.join(", ")}.`,
  );
}

export function createQaHarnessConfig(rawTarget?: string): QaHarnessConfig {
  return {
    target: resolveQaTarget(rawTarget),
    protocolVersion: PROTOCOL_VERSION,
  };
}
