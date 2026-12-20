import { describe, expect, it } from "vitest";
import {
  CLIENT_FORMAT_VERSION,
  CLIENT_FORMAT_VERSION_HEADER,
  createClientUpgradeRequiredEnvelope,
  DEFAULT_HANDSHAKE_CAPABILITIES,
  LEGACY_ABSENT_FORMAT_VERSION,
  parseClientFormatVersionHeader,
  parseClientUpgradeRequiredEnvelope,
  parsePullChangesResponse,
  parseRunRetentionGcRequest,
  parseRunRetentionGcResponse,
  parseUpdateFormatRequirementRequest,
  parseUpdateFormatRequirementResponse,
  safeParseErrorEnvelope,
  VaultIdSchema,
  WS_CLOSE_UPGRADE_REQUIRED,
} from "../src/index.js";
import * as v from "valibot";

const SAMPLE_TS = "2026-04-18T12:00:00.000Z";

describe("@ocs/protocol Wave 4A format policy, compaction & selective-checkout capability", () => {
  it("advertises selective-checkout-v1 in DEFAULT_HANDSHAKE_CAPABILITIES", () => {
    expect(DEFAULT_HANDSHAKE_CAPABILITIES).toContain("selective-checkout-v1");
  });

  it("parses x-ocs-client-format-version with v1 fallback when absent and rejects malformed values", () => {
    expect(CLIENT_FORMAT_VERSION_HEADER).toBe("x-ocs-client-format-version");
    expect(LEGACY_ABSENT_FORMAT_VERSION).toBe(1);
    expect(WS_CLOSE_UPGRADE_REQUIRED).toBe(4426);

    expect(parseClientFormatVersionHeader(null)).toEqual({
      success: true,
      value: 1,
    });
    expect(parseClientFormatVersionHeader(undefined)).toEqual({
      success: true,
      value: 1,
    });
    expect(parseClientFormatVersionHeader("   ")).toEqual({
      success: true,
      value: CLIENT_FORMAT_VERSION,
    });
    expect(parseClientFormatVersionHeader("1")).toEqual({ success: true, value: 1 });
    expect(parseClientFormatVersionHeader(" 2 ")).toEqual({ success: true, value: 2 });

    expect(parseClientFormatVersionHeader("0").success).toBe(false);
    expect(parseClientFormatVersionHeader("-1").success).toBe(false);
    expect(parseClientFormatVersionHeader("1.5").success).toBe(false);
    expect(parseClientFormatVersionHeader("v2").success).toBe(false);
  });

  it("validates ClientUpgradeRequiredEnvelope and remains compatible with safeParseErrorEnvelope", () => {
    const env = createClientUpgradeRequiredEnvelope(2);
    expect(env).toEqual({
      error: {
        code: "client_upgrade_required",
        message: "Vault requires client format v2 or newer.",
        retryable: false,
      },
      minClientFormatVersion: 2,
    });
    expect(parseClientUpgradeRequiredEnvelope(env)).toEqual(env);

    // Standard error envelope parser still succeeds on 426 upgrade envelopes
    const genericErr = safeParseErrorEnvelope(env);
    expect(genericErr.success).toBe(true);
    if (genericErr.success) {
      expect(genericErr.value.error.code).toBe("client_upgrade_required");
      expect(genericErr.value.error.retryable).toBe(false);
    }

    expect(() =>
      parseClientUpgradeRequiredEnvelope({
        error: { code: "client_upgrade_required", message: "bad", retryable: true },
        minClientFormatVersion: 2,
      }),
    ).toThrow();
  });

  it("validates UpdateFormatRequirement request/response and rejects dot-segment vaultIds", () => {
    expect(parseUpdateFormatRequirementRequest({ minClientFormatVersion: 2 })).toEqual({
      minClientFormatVersion: 2,
    });
    expect(() => parseUpdateFormatRequirementRequest({ minClientFormatVersion: 0 })).toThrow();

    expect(
      parseUpdateFormatRequirementResponse({
        vaultId: "vault-main",
        minClientFormatVersion: 2,
        previousMinClientFormatVersion: 1,
      }),
    ).toEqual({
      vaultId: "vault-main",
      minClientFormatVersion: 2,
      previousMinClientFormatVersion: 1,
    });

    expect(v.safeParse(VaultIdSchema, ".").success).toBe(false);
    expect(v.safeParse(VaultIdSchema, "..").success).toBe(false);
    expect(v.safeParse(VaultIdSchema, "vault-valid_01").success).toBe(true);
  });

  it("validates PullChangesResponse reconcileMode/compactedThroughSeq and GC compaction fields", () => {
    expect(parsePullChangesResponse({ vaultSeq: 3, changes: [], hasMore: false })).toEqual({
      vaultSeq: 3,
      changes: [],
      hasMore: false,
    });

    expect(
      parsePullChangesResponse({
        vaultSeq: 10,
        compactedThroughSeq: 6,
        reconcileMode: "head_snapshot",
        changes: [],
        hasMore: false,
      }),
    ).toEqual({
      vaultSeq: 10,
      compactedThroughSeq: 6,
      reconcileMode: "head_snapshot",
      changes: [],
      hasMore: false,
    });

    expect(
      parseRunRetentionGcRequest({ retentionDays: 14, compactSupersededRevisions: true }),
    ).toEqual({
      retentionDays: 14,
      compactSupersededRevisions: true,
    });
    expect(
      parseRunRetentionGcResponse({
        retentionDays: 14,
        cutoffAt: SAMPLE_TS,
        purgedRevisionCount: 4,
        purgedBlobCount: 2,
        compactedThroughSeq: 8,
      }),
    ).toEqual({
      retentionDays: 14,
      cutoffAt: SAMPLE_TS,
      purgedRevisionCount: 4,
      purgedBlobCount: 2,
      compactedThroughSeq: 8,
    });
  });
});
