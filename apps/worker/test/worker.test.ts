import {
  CAPABILITIES,
  DEFAULT_HANDSHAKE_CAPABILITIES,
  PROTOCOL_VERSION,
  parseErrorEnvelope,
  parseHandshakeResponse,
} from "@ocs/protocol";
import { describe, expect, it } from "vitest";
import cloudflareConfig from "../cloudflare.config.js";
import worker, { isAllowedCorsOrigin, VaultCoordinator, type WorkerEnv } from "../src/index.js";

describe("@ocs/worker unit tests", () => {
  const fakeEnv = {} as WorkerEnv;
  const fakeCtx = {} as ExecutionContext;

  it("enforces strict CORS origin allowlist for Obsidian desktop, mobile, and loopback QA", () => {
    expect(isAllowedCorsOrigin("app://obsidian.md")).toBe(true);
    expect(isAllowedCorsOrigin("capacitor://localhost")).toBe(true);
    expect(isAllowedCorsOrigin("http://localhost")).toBe(true);
    expect(isAllowedCorsOrigin("http://localhost:8787")).toBe(true);
    expect(isAllowedCorsOrigin("http://127.0.0.1")).toBe(true);
    expect(isAllowedCorsOrigin("http://127.0.0.1:43123")).toBe(true);

    expect(isAllowedCorsOrigin("app://obsidian.md.evil.com")).toBe(false);
    expect(isAllowedCorsOrigin("http://127.0.0.1.evil.com")).toBe(false);
    expect(isAllowedCorsOrigin("http://127.0.0.1:0")).toBe(false);
    expect(isAllowedCorsOrigin("http://127.0.0.1:70000")).toBe(false);
    expect(isAllowedCorsOrigin("https://evil.example")).toBe(false);
  });

  it("serves GET and HEAD /health with protocol version and CORS headers", async () => {
    if (!worker.fetch) {
      throw new Error("Expected worker.fetch handler");
    }

    const getRes = await worker.fetch(
      new Request("https://sync.example/health", {
        headers: { Origin: "app://obsidian.md" },
      }),
      fakeEnv,
      fakeCtx,
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("access-control-allow-origin")).toBe("app://obsidian.md");
    expect(getRes.headers.get("vary")).toContain("Origin");
    expect(await getRes.json()).toEqual({
      status: "ok",
      service: "worker",
      protocolVersion: PROTOCOL_VERSION,
    });

    const headRes = await worker.fetch(
      new Request("https://sync.example/health", { method: "HEAD" }),
      fakeEnv,
      fakeCtx,
    );
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe("");
  });

  it("returns typed error envelopes on 405, 404, 400, and missing bindings", async () => {
    if (!worker.fetch) {
      throw new Error("Expected worker.fetch handler");
    }

    const postHealth = await worker.fetch(
      new Request("https://sync.example/health", { method: "POST" }),
      fakeEnv,
      fakeCtx,
    );
    expect(postHealth.status).toBe(405);
    expect(postHealth.headers.get("allow")).toBe("GET, HEAD");
    expect(parseErrorEnvelope(await postHealth.json()).error.code).toBe("method_not_allowed");

    const missingRes = await worker.fetch(
      new Request("https://sync.example/unknown"),
      fakeEnv,
      fakeCtx,
    );
    expect(missingRes.status).toBe(404);
    expect(parseErrorEnvelope(await missingRes.json()).error.code).toBe("not_found");

    const prodQaResetRes = await worker.fetch(
      new Request("https://sync.example/v1/vaults/vault-1/qa-reset", {
        method: "DELETE",
        headers: { authorization: "Bearer some-secret" },
      }),
      fakeEnv,
      fakeCtx,
    );
    expect(prodQaResetRes.status).toBe(404);
    expect(parseErrorEnvelope(await prodQaResetRes.json()).error.code).toBe("not_found");

    const badJsonRes = await worker.fetch(
      new Request("https://sync.example/v1/handshake", {
        method: "POST",
        body: "{bad-json",
      }),
      fakeEnv,
      fakeCtx,
    );
    expect(badJsonRes.status).toBe(400);
    expect(parseErrorEnvelope(await badJsonRes.json()).error.code).toBe("bad_request");

    // Handshake without vaultId succeeds directly; with vaultId fails 500 when bindings missing
    const noVaultRes = await worker.fetch(
      new Request("https://sync.example/v1/handshake", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clientPluginVersion: "0.1.0",
          supportedProtocolRange: { min: 1, max: 1 },
          clientFormatVersion: 1,
          capabilities: CAPABILITIES,
        }),
      }),
      fakeEnv,
      fakeCtx,
    );
    expect(noVaultRes.status).toBe(200);
    expect(parseHandshakeResponse(await noVaultRes.json())).toEqual({
      compatible: true,
      negotiatedProtocolVersion: 1,
      serverCapabilities: [...DEFAULT_HANDSHAKE_CAPABILITIES],
      minClientFormatVersion: 1,
    });

    const missingBindingRes = await worker.fetch(
      new Request("https://sync.example/v1/handshake", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clientPluginVersion: "0.1.0",
          supportedProtocolRange: { min: 1, max: 1 },
          clientFormatVersion: 1,
          capabilities: CAPABILITIES,
          vaultId: "vault-1",
        }),
      }),
      fakeEnv,
      fakeCtx,
    );
    expect(missingBindingRes.status).toBe(500);
    expect(parseErrorEnvelope(await missingBindingRes.json()).error.code).toBe("internal_error");
  });

  it("exposes VaultCoordinator DurableObject /health and /v1/vault-status endpoints", async () => {
    const coordinator = new VaultCoordinator({} as DurableObjectState, fakeEnv);
    const healthRes = await coordinator.fetch(new Request("https://do.internal/health"));
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({
      status: "ok",
      service: "vault-coordinator",
      protocolVersion: PROTOCOL_VERSION,
    });

    const statusRes = await coordinator.fetch(new Request("https://do.internal/v1/vault-status"));
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toEqual({
      vaultReady: true,
      schemaVersion: 2,
      minClientFormatVersion: 1,
    });
  });

  it("declares SQLite VaultCoordinator, BLOBS R2, and isolated staging mode in cloudflare.config.ts", () => {
    for (const mode of [undefined, "production"] as const) {
      const prod = cloudflareConfig({ isPreview: false, mode });
      expect(prod.worker.name).toBe("obsidian-sync-worker");
      expect(prod.worker.entrypoint).toBe("src/index.ts");
      expect(prod.worker.compatibilityDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(prod.worker.workersDev).toBe(true);
      expect(prod.worker.previewUrls).toBe(false);
      expect(prod.worker.env).toEqual({
        BLOBS: {
          type: "r2",
          name: "obsidian-sync-blobs",
        },
        VAULT_COORDINATOR: {
          type: "durable-object",
          worker: "obsidian-sync-worker",
          exportName: "VaultCoordinator",
        },
      });
      expect("ALLOW_QA_VAULT_RESET" in prod.worker.env).toBe(false);
      expect(prod.worker.exports).toEqual({
        VaultCoordinator: {
          type: "durable-object",
          storage: "sqlite",
        },
      });
    }

    const staging = cloudflareConfig({ isPreview: false, mode: "staging" });
    expect(staging.worker.name).toBe("obsidian-sync-worker-staging");
    expect(staging.worker.entrypoint).toBe("src/index.ts");
    expect(staging.worker.compatibilityDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(staging.worker.workersDev).toBe(true);
    expect(staging.worker.previewUrls).toBe(false);
    expect(staging.worker.env).toEqual({
      ALLOW_QA_VAULT_RESET: {
        type: "text",
        value: "true",
      },
      BLOBS: {
        type: "r2",
        name: "obsidian-sync-blobs-staging",
      },
      VAULT_COORDINATOR: {
        type: "durable-object",
        worker: "obsidian-sync-worker-staging",
        exportName: "VaultCoordinator",
      },
    });
    expect(staging.worker.exports).toEqual({
      VaultCoordinator: {
        type: "durable-object",
        storage: "sqlite",
      },
    });

    for (const invalidMode of ["stagin", "qa", "development"]) {
      expect(() => cloudflareConfig({ isPreview: false, mode: invalidMode })).toThrow(
        `Unknown Cloudflare config mode "${invalidMode}". Expected "production" (default) or "staging".`,
      );
    }
  });
});
