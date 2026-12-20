import {
  CAPABILITIES,
  createErrorEnvelope,
  DEFAULT_HANDSHAKE_CAPABILITIES,
  PROTOCOL_VERSION,
} from "@ocs/protocol";
import { describe, expect, it } from "vitest";
import {
  getSyncRuntimeMetadata,
  type HttpTransport,
  isCompatibleServerProtocol,
  negotiateHandshake,
  resolveHandshakeUrl,
} from "../src/index.js";

function jsonTransportResponse(status: number, body: unknown) {
  const text = JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() {
      return body;
    },
    async text() {
      return text;
    },
  };
}

describe("@ocs/sync-core runtime & handshake client", () => {
  it("exposes runtime metadata bound to @ocs/protocol", () => {
    expect(getSyncRuntimeMetadata()).toEqual({
      protocolVersion: PROTOCOL_VERSION,
    });
    expect(isCompatibleServerProtocol(PROTOCOL_VERSION)).toBe(true);
    expect(isCompatibleServerProtocol(999)).toBe(false);
  });

  it("normalizes server URLs and rejects remote cleartext HTTP or credential-bearing URLs", () => {
    expect(resolveHandshakeUrl("https://sync.example.com")).toBe(
      "https://sync.example.com/v1/handshake",
    );
    expect(resolveHandshakeUrl("http://127.0.0.1:8787///")).toBe(
      "http://127.0.0.1:8787/v1/handshake",
    );
    expect(resolveHandshakeUrl("http://localhost:8787")).toBe("http://localhost:8787/v1/handshake");
    expect(resolveHandshakeUrl("http://host.docker.internal:8787")).toBe(
      "http://host.docker.internal:8787/v1/handshake",
    );
    expect(resolveHandshakeUrl("https://sync.example.com/prefix/?foo=1#bar")).toBe(
      "https://sync.example.com/prefix/v1/handshake",
    );

    expect(() => resolveHandshakeUrl("   ")).toThrow(RangeError);
    expect(() => resolveHandshakeUrl("http://sync.example.com")).toThrow(RangeError);
    expect(() => resolveHandshakeUrl("ftp://sync.example.com")).toThrow(RangeError);
    expect(() => resolveHandshakeUrl("https://user:secret@sync.example.com")).toThrow(RangeError);
  });

  it("negotiates a compatible server handshake and forwards trimmed vaultId", async () => {
    let capturedUrl = "";
    let capturedBody = "";
    const transport: HttpTransport = async (url, init) => {
      capturedUrl = url;
      capturedBody = typeof init?.body === "string" ? init.body : "";
      return jsonTransportResponse(200, {
        compatible: true,
        negotiatedProtocolVersion: 1,
        serverCapabilities: ["e2ee-v1", "future-server-cap-v2"],
        minClientFormatVersion: 1,
        vaultReady: true,
      });
    };

    const result = await negotiateHandshake({
      serverUrl: "https://sync.example.com/",
      clientPluginVersion: "0.1.0",
      vaultId: "  vault-main  ",
      transport,
    });

    expect(capturedUrl).toBe("https://sync.example.com/v1/handshake");
    expect(JSON.parse(capturedBody)).toEqual({
      clientPluginVersion: "0.1.0",
      supportedProtocolRange: { min: 1, max: 1 },
      clientFormatVersion: 1,
      capabilities: [...DEFAULT_HANDSHAKE_CAPABILITIES],
      vaultId: "vault-main",
    });
    expect(result).toEqual({
      status: "compatible",
      response: {
        compatible: true,
        negotiatedProtocolVersion: 1,
        serverCapabilities: ["e2ee-v1"],
        minClientFormatVersion: 1,
        vaultReady: true,
      },
    });
  });

  it("surfaces structured incompatible outcomes and guards against rogue server responses", async () => {
    const incompatibleResult = await negotiateHandshake({
      serverUrl: "https://sync.example.com",
      clientPluginVersion: "0.1.0",
      transport: async () =>
        jsonTransportResponse(200, {
          compatible: false,
          reason: "client_upgrade_required",
          supportedProtocolRange: { min: 1, max: 1 },
          minClientFormatVersion: 2,
        }),
    });
    expect(incompatibleResult).toEqual({
      status: "incompatible",
      reason: "client_upgrade_required",
      response: {
        compatible: false,
        reason: "client_upgrade_required",
        supportedProtocolRange: { min: 1, max: 1 },
        minClientFormatVersion: 2,
      },
    });

    // Server claims compatible: true with an out-of-range negotiated version
    const rogueVersion = await negotiateHandshake({
      serverUrl: "https://sync.example.com",
      clientPluginVersion: "0.1.0",
      transport: async () =>
        jsonTransportResponse(200, {
          compatible: true,
          negotiatedProtocolVersion: 99,
          serverCapabilities: CAPABILITIES,
          minClientFormatVersion: 1,
        }),
    });
    expect(rogueVersion.status).toBe("error");

    // Server claims compatible: true while requiring a newer clientFormatVersion than ours
    const rogueFormat = await negotiateHandshake({
      serverUrl: "https://sync.example.com",
      clientPluginVersion: "0.1.0",
      clientFormatVersion: 1,
      transport: async () =>
        jsonTransportResponse(200, {
          compatible: true,
          negotiatedProtocolVersion: 1,
          serverCapabilities: CAPABILITIES,
          minClientFormatVersion: 3,
        }),
    });
    expect(rogueFormat).toMatchObject({
      status: "incompatible",
      reason: "client_upgrade_required",
    });
  });

  it("handles ProtocolErrorEnvelope, non-JSON responses, invalid URLs, and AbortError cleanly", async () => {
    const protocolErr = await negotiateHandshake({
      serverUrl: "https://sync.example.com",
      clientPluginVersion: "0.1.0",
      transport: async () =>
        jsonTransportResponse(400, createErrorEnvelope("bad_request", "Malformed body", false)),
    });
    expect(protocolErr).toEqual({
      status: "error",
      code: "bad_request",
      message: "Malformed body",
      retryable: false,
      httpStatus: 400,
    });

    const html404 = await negotiateHandshake({
      serverUrl: "https://sync.example.com",
      clientPluginVersion: "0.1.0",
      transport: async () => ({
        status: 404,
        ok: false,
        async json() {
          throw new SyntaxError("Unexpected token <");
        },
        async text() {
          return "<html>Not Found</html>";
        },
      }),
    });
    expect(html404).toEqual({
      status: "error",
      message: "Non-JSON handshake response (HTTP 404)",
      retryable: false,
      httpStatus: 404,
    });

    const badUrl = await negotiateHandshake({
      serverUrl: "not a url",
      clientPluginVersion: "0.1.0",
    });
    expect(badUrl.status).toBe("error");
    if (badUrl.status === "error") {
      expect(badUrl.retryable).toBe(false);
    }

    const aborted = await negotiateHandshake({
      serverUrl: "https://sync.example.com",
      clientPluginVersion: "0.1.0",
      transport: async () => {
        throw new DOMException("Aborted", "AbortError");
      },
    });
    expect(aborted).toEqual({
      status: "error",
      message: "Aborted",
      retryable: false,
    });
  });
});
