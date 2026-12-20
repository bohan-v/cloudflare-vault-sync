import { describe, expect, it } from "vitest";
import {
  CAPABILITIES,
  CLIENT_FORMAT_VERSION,
  createErrorEnvelope,
  DEFAULT_HANDSHAKE_CAPABILITIES,
  evaluateHandshake,
  type HandshakeRequest,
  isCapability,
  isSupportedProtocolVersion,
  MAX_ERROR_MESSAGE_LENGTH,
  MIN_CLIENT_FORMAT_VERSION,
  negotiateProtocolVersion,
  PROTOCOL_ERROR_CODES,
  PROTOCOL_VERSION,
  type ProtocolVersion,
  parseErrorEnvelope,
  parseHandshakeRequest,
  parseHandshakeResponse,
  SUPPORTED_PROTOCOL_RANGE,
  safeParseErrorEnvelope,
  safeParseHandshakeRequest,
  safeParseHandshakeResponse,
} from "../src/index.js";

describe("@ocs/protocol", () => {
  it("exports baseline protocol and format version constants", () => {
    const version: ProtocolVersion = PROTOCOL_VERSION;
    expect(version).toBe(1);
    expect(CLIENT_FORMAT_VERSION).toBe(1);
    expect(MIN_CLIENT_FORMAT_VERSION).toBe(1);
    expect(SUPPORTED_PROTOCOL_RANGE).toEqual({ min: 1, max: 1 });
  });

  it("validates supported protocol versions and negotiates range overlaps", () => {
    expect(isSupportedProtocolVersion(1)).toBe(true);
    expect(isSupportedProtocolVersion(0)).toBe(false);
    expect(isSupportedProtocolVersion(2)).toBe(false);
    expect(isSupportedProtocolVersion("1")).toBe(false);
    expect(isSupportedProtocolVersion(null)).toBe(false);

    expect(negotiateProtocolVersion({ min: 1, max: 3 }, { min: 2, max: 4 })).toBe(3);
    expect(negotiateProtocolVersion({ min: 1, max: 1 }, { min: 2, max: 3 })).toBeNull();
    expect(negotiateProtocolVersion({ min: 3, max: 1 }, { min: 1, max: 3 })).toBeNull();
  });

  it("validates known capability identifiers", () => {
    for (const cap of CAPABILITIES) {
      expect(isCapability(cap)).toBe(true);
    }
    expect(isCapability("unknown-cap")).toBe(false);
    expect(isCapability(42)).toBe(false);
  });

  it("parses valid HandshakeRequest payloads with and without vaultId", () => {
    const baseRequest: HandshakeRequest = {
      clientPluginVersion: "0.1.0",
      supportedProtocolRange: { min: 1, max: 1 },
      clientFormatVersion: 1,
      capabilities: ["e2ee-v1", "whole-file-r2-v1"],
    };

    expect(parseHandshakeRequest(baseRequest)).toEqual(baseRequest);
    expect("vaultId" in parseHandshakeRequest(baseRequest)).toBe(false);

    const withVault = parseHandshakeRequest({
      ...baseRequest,
      capabilities: ["e2ee-v1", "whole-file-r2-v1", "delta-sync-v2", "e2ee-v1"],
      vaultId: "vault-alpha",
      futureMinorField: "ignored-safely",
    });
    expect(withVault).toEqual({ ...baseRequest, vaultId: "vault-alpha" });
  });

  it("rejects malformed HandshakeRequest payloads", () => {
    expect(
      safeParseHandshakeRequest({
        clientPluginVersion: "   ",
        supportedProtocolRange: { min: 1, max: 1 },
        clientFormatVersion: 1,
        capabilities: [],
      }).success,
    ).toBe(false);

    expect(
      safeParseHandshakeRequest({
        clientPluginVersion: "0.1.0",
        supportedProtocolRange: { min: 2, max: 1 },
        clientFormatVersion: 1,
        capabilities: [],
      }).success,
    ).toBe(false);

    expect(
      safeParseHandshakeRequest({
        clientPluginVersion: "0.1.0",
        supportedProtocolRange: { min: 1, max: 1 },
        clientFormatVersion: 0,
        capabilities: [],
      }).success,
    ).toBe(false);

    expect(
      safeParseHandshakeRequest({
        clientPluginVersion: "0.1.0",
        supportedProtocolRange: { min: 1, max: 1 },
        clientFormatVersion: 1,
        capabilities: ["INVALID CAPABILITY TOKEN!"],
      }).success,
    ).toBe(false);

    expect(() => parseHandshakeRequest({ bad: true })).toThrow(/Invalid HandshakeRequest/);
  });

  it("evaluates and validates compatible and incompatible HandshakeResponse variants", () => {
    const req: HandshakeRequest = {
      clientPluginVersion: "0.1.0",
      supportedProtocolRange: { min: 1, max: 1 },
      clientFormatVersion: 1,
      capabilities: [...DEFAULT_HANDSHAKE_CAPABILITIES],
      vaultId: "vault-1",
    };

    const compatible = evaluateHandshake(req, { vaultReady: true });
    expect(compatible).toEqual({
      compatible: true,
      negotiatedProtocolVersion: 1,
      serverCapabilities: [...DEFAULT_HANDSHAKE_CAPABILITIES],
      minClientFormatVersion: 1,
      vaultReady: true,
    });
    expect(parseHandshakeResponse(compatible)).toEqual(compatible);
    expect(
      parseHandshakeResponse({
        ...compatible,
        serverCapabilities: [...DEFAULT_HANDSHAKE_CAPABILITIES, "future-cap-v3"],
      }),
    ).toEqual(compatible);

    const unsupportedProtocol = evaluateHandshake(
      { ...req, supportedProtocolRange: { min: 2, max: 3 } },
      { supportedProtocolRange: { min: 1, max: 1 } },
    );
    expect(unsupportedProtocol).toEqual({
      compatible: false,
      reason: "protocol_unsupported",
      supportedProtocolRange: { min: 1, max: 1 },
      minClientFormatVersion: 1,
    });
    expect(parseHandshakeResponse(unsupportedProtocol)).toEqual(unsupportedProtocol);

    const upgradeRequired = evaluateHandshake(req, { minClientFormatVersion: 2 });
    expect(upgradeRequired).toEqual({
      compatible: false,
      reason: "client_upgrade_required",
      supportedProtocolRange: { min: 1, max: 1 },
      minClientFormatVersion: 2,
    });
    expect(parseHandshakeResponse(upgradeRequired)).toEqual(upgradeRequired);

    expect(safeParseHandshakeResponse({ compatible: false, reason: "unknown" }).success).toBe(
      false,
    );
  });

  it("constructs and validates typed ProtocolErrorEnvelopes across all standard codes", () => {
    for (const code of PROTOCOL_ERROR_CODES) {
      const envelope = createErrorEnvelope(code, `Error: ${code}`, code === "internal_error");
      expect(parseErrorEnvelope(envelope)).toEqual(envelope);
    }

    const clamped = createErrorEnvelope("bad_request", "x".repeat(5000), false);
    expect(clamped.error.message.length).toBe(MAX_ERROR_MESSAGE_LENGTH);
    expect(parseErrorEnvelope(clamped)).toEqual(clamped);

    expect(
      safeParseErrorEnvelope({
        error: { code: "bad_request", message: "   ", retryable: false },
      }).success,
    ).toBe(false);
    expect(
      safeParseErrorEnvelope({
        error: { code: "unknown_code", message: "Nope", retryable: false },
      }).success,
    ).toBe(false);
  });
});
