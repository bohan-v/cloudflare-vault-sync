import { PROTOCOL_VERSION } from "@ocs/protocol";
import { describe, expect, it } from "vitest";
import { createQaHarnessConfig, resolveQaTarget } from "../src/index.js";

describe("@ocs/qa-harness", () => {
  it("defaults QA target to local when unset or blank", () => {
    expect(resolveQaTarget()).toBe("local");
    expect(resolveQaTarget("")).toBe("local");
    expect(resolveQaTarget("  local  ")).toBe("local");
  });

  it("resolves staging target and rejects unknown targets", () => {
    expect(resolveQaTarget("staging")).toBe("staging");
    expect(() => resolveQaTarget("production")).toThrow(RangeError);
  });

  it("creates harness configuration bound to protocol version", () => {
    expect(createQaHarnessConfig("staging")).toEqual({
      target: "staging",
      protocolVersion: PROTOCOL_VERSION,
    });
  });
});
