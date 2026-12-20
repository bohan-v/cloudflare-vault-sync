import { describe, expect, it } from "vitest";
import {
  isSupportedProtocolVersion,
  PROTOCOL_VERSION,
  type ProtocolVersion,
} from "../src/index.js";

describe("@ocs/protocol", () => {
  it("exports baseline protocol version 1", () => {
    const version: ProtocolVersion = PROTOCOL_VERSION;
    expect(version).toBe(1);
  });

  it("validates supported protocol versions", () => {
    expect(isSupportedProtocolVersion(1)).toBe(true);
    expect(isSupportedProtocolVersion(0)).toBe(false);
    expect(isSupportedProtocolVersion(2)).toBe(false);
    expect(isSupportedProtocolVersion("1")).toBe(false);
    expect(isSupportedProtocolVersion(null)).toBe(false);
  });
});
