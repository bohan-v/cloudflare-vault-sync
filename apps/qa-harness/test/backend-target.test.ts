import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_HANDSHAKE_CAPABILITIES,
  PROTOCOL_VERSION,
  parseHandshakeResponse,
} from "@ocs/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  normalizeStagingServerUrl,
  QaStagingConfigError,
  startQaBackendTarget,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("backend-target", () => {
  it("starts QA_TARGET=local Miniflare Worker + SQLite DO + R2 and serves handshake with Obsidian CORS", async () => {
    const workDir = await makeTempDir("ocs-backend-local-");
    let cleanedUp = false;

    const backend = await startQaBackendTarget({
      target: "local",
      workDir,
      cleanupHook: () => {
        cleanedUp = true;
      },
    });

    try {
      expect(backend.target).toBe("local");
      expect(backend.port).toBeGreaterThan(0);
      expect(backend.macosServerUrl).toBe(`http://127.0.0.1:${backend.port}`);
      expect(backend.linuxDockerServerUrl).toBe(`http://host.docker.internal:${backend.port}`);

      const hsRes = await fetch(`${backend.macosServerUrl}/v1/handshake`, {
        method: "POST",
        headers: {
          Origin: "app://obsidian.md",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          clientPluginVersion: "0.1.0",
          supportedProtocolRange: { min: 1, max: 1 },
          clientFormatVersion: 1,
          capabilities: DEFAULT_HANDSHAKE_CAPABILITIES,
          vaultId: "vault-local-backend-test",
        }),
      });
      expect(hsRes.status).toBe(200);
      expect(hsRes.headers.get("access-control-allow-origin")).toBe("app://obsidian.md");
      expect(parseHandshakeResponse(await hsRes.json())).toEqual({
        compatible: true,
        negotiatedProtocolVersion: PROTOCOL_VERSION,
        serverCapabilities: [...DEFAULT_HANDSHAKE_CAPABILITIES],
        minClientFormatVersion: 1,
        vaultReady: true,
      });
    } finally {
      await backend.close();
    }

    expect(cleanedUp).toBe(true);
  });

  it("validates QA_STAGING_URL and surfaces actionable errors when missing or insecure", async () => {
    const workDir = await makeTempDir("ocs-backend-staging-err-");

    expect(() => normalizeStagingServerUrl()).toThrow(QaStagingConfigError);
    expect(() => normalizeStagingServerUrl("   ")).toThrow(/QA_STAGING_URL is required/);
    expect(() => normalizeStagingServerUrl("not-a-url")).toThrow(QaStagingConfigError);
    expect(() => normalizeStagingServerUrl("http://staging.example.com")).toThrow(
      QaStagingConfigError,
    );
    expect(() => normalizeStagingServerUrl("http://127.0.0.1:8787")).toThrow(QaStagingConfigError);
    expect(
      normalizeStagingServerUrl("http://127.0.0.1:8787/", { allowInsecureLocalHttp: true }),
    ).toBe("http://127.0.0.1:8787");
    expect(() => normalizeStagingServerUrl("https://user:pass@staging.example.com")).toThrow(
      QaStagingConfigError,
    );
    expect(normalizeStagingServerUrl("https://sync-staging.example.com///")).toBe(
      "https://sync-staging.example.com",
    );

    await expect(
      startQaBackendTarget({
        target: "staging",
        workDir,
        env: {},
      }),
    ).rejects.toThrow(QaStagingConfigError);
  });

  it("connects QA_TARGET=staging health check and executes cleanup hook on close", async () => {
    const workDir = await makeTempDir("ocs-backend-staging-ok-");
    let healthHits = 0;
    let cleanupCalls = 0;

    const server = http.createServer((req, res) => {
      if (req.url === "/health") {
        healthHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: "ok",
            service: "worker",
            protocolVersion: PROTOCOL_VERSION,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const backend = await startQaBackendTarget({
        target: "staging",
        workDir,
        allowInsecureLocalHttp: true,
        env: { QA_STAGING_URL: `http://127.0.0.1:${port}/` },
        cleanupHook: () => {
          cleanupCalls += 1;
        },
      });

      expect(backend.target).toBe("staging");
      expect(backend.macosServerUrl).toBe(`http://127.0.0.1:${port}`);
      expect(backend.linuxDockerServerUrl).toBe(`http://127.0.0.1:${port}`);
      expect(healthHits).toBe(1);

      await backend.close();
      await backend.close();
      expect(cleanupCalls).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("still disposes local Miniflare server when cleanupHook throws", async () => {
    const workDir = await makeTempDir("ocs-backend-cleanup-throw-");
    const backend = await startQaBackendTarget({
      target: "local",
      workDir,
      cleanupHook: () => {
        throw new Error("cleanup boom");
      },
    });
    const healthUrl = `${backend.macosServerUrl}/health`;
    await expect(backend.close()).rejects.toThrow("cleanup boom");
    await expect(fetch(healthUrl)).rejects.toThrow();
  });
});
