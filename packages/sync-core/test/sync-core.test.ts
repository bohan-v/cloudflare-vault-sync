import { PROTOCOL_VERSION } from "@ocs/protocol";
import { describe, expect, it } from "vitest";
import { getSyncRuntimeMetadata, isCompatibleServerProtocol } from "../src/index.js";

describe("@ocs/sync-core", () => {
  it("exposes runtime metadata bound to @ocs/protocol", () => {
    expect(getSyncRuntimeMetadata()).toEqual({
      protocolVersion: PROTOCOL_VERSION,
    });
  });

  it("checks server protocol compatibility via @ocs/protocol", () => {
    expect(isCompatibleServerProtocol(PROTOCOL_VERSION)).toBe(true);
    expect(isCompatibleServerProtocol(999)).toBe(false);
  });
});
