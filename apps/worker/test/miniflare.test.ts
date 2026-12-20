import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CAPABILITIES,
  DEFAULT_HANDSHAKE_CAPABILITIES,
  parseErrorEnvelope,
  parseHandshakeResponse,
} from "@ocs/protocol";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildWorker } from "../scripts/build.mjs";

const WORKER_NAME = "obsidian-sync-worker";

describe("@ocs/worker real workerd + SQLite DO + R2 integration (Miniflare)", () => {
  let tempDir = "";
  let mf: Miniflare;

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "ocs-worker-mf-"));
    const { outfile } = await buildWorker({ distDir: tempDir });

    mf = new Miniflare({
      ...convertV4MiniflareOptions({
        name: WORKER_NAME,
        modules: true,
        modulesRoot: tempDir,
        scriptPath: outfile,
        compatibilityDate: "2025-04-01",
        durableObjects: {
          VAULT_COORDINATOR: {
            className: "VaultCoordinator",
            useSQLite: true,
          },
        },
        r2Buckets: ["BLOBS"],
      }),
      unsafeInspectDurableObjects: true,
    });
    await mf.ready;
  });

  afterAll(async () => {
    if (mf) {
      await mf.dispose();
    }
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("handles CORS preflight and responses for app://obsidian.md, capacitor://localhost, and loopback", async () => {
    const preflight = await mf.dispatchFetch("http://localhost/v1/handshake", {
      method: "OPTIONS",
      headers: {
        Origin: "app://obsidian.md",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("app://obsidian.md");
    expect(preflight.headers.get("access-control-allow-methods")).toContain("POST");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("content-type");
    expect(preflight.headers.get("access-control-max-age")).toBe("86400");

    const capacitorPreflight = await mf.dispatchFetch("http://localhost/v1/handshake", {
      method: "OPTIONS",
      headers: { Origin: "capacitor://localhost" },
    });
    expect(capacitorPreflight.status).toBe(204);
    expect(capacitorPreflight.headers.get("access-control-allow-origin")).toBe(
      "capacitor://localhost",
    );

    const deniedPreflight = await mf.dispatchFetch("http://localhost/v1/handshake", {
      method: "OPTIONS",
      headers: { Origin: "https://untrusted.example" },
    });
    expect(deniedPreflight.status).toBe(403);
    expect(deniedPreflight.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("negotiates handshake end-to-end across Worker -> SQLite VaultCoordinator DO -> R2", async () => {
    const bucket = await mf.getR2Bucket("BLOBS");
    await bucket.put("vaults/vault-e2e/_meta/readiness", "ready");

    const res = await mf.dispatchFetch("http://localhost/v1/handshake", {
      method: "POST",
      headers: {
        Origin: "app://obsidian.md",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        clientPluginVersion: "0.1.0",
        supportedProtocolRange: { min: 1, max: 1 },
        clientFormatVersion: 1,
        capabilities: [...DEFAULT_HANDSHAKE_CAPABILITIES, "future-client-cap-v2"],
        vaultId: "vault-e2e",
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("app://obsidian.md");
    const body = parseHandshakeResponse(await res.json());
    expect(body).toEqual({
      compatible: true,
      negotiatedProtocolVersion: 1,
      serverCapabilities: [...DEFAULT_HANDSHAKE_CAPABILITIES],
      minClientFormatVersion: 1,
      vaultReady: true,
    });
  });

  it("persists SQLite vault_meta across DO eviction and enforces protocol & minClientFormatVersion rejection", async () => {
    const vaultId = "vault-sqlite-persistence";

    // First handshake initializes vault_meta in SQLite
    const initialRes = await mf.dispatchFetch("http://localhost/v1/handshake", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientPluginVersion: "0.1.0",
        supportedProtocolRange: { min: 1, max: 1 },
        clientFormatVersion: 1,
        capabilities: CAPABILITIES,
        vaultId,
      }),
    });
    expect(initialRes.status).toBe(200);

    const storageBefore = await mf.unsafeGetDurableObjectStorage(WORKER_NAME, "VaultCoordinator", {
      name: vaultId,
    });
    const rowsBefore = await storageBefore.exec<{
      schema_version: number;
      min_client_format_version: number;
      created_at: string;
    }>("SELECT schema_version, min_client_format_version, created_at FROM vault_meta WHERE id = 1");
    expect(rowsBefore).toHaveLength(1);
    const initialCreatedAt = rowsBefore[0]?.created_at;
    expect(typeof initialCreatedAt).toBe("string");

    // Advance vault's min_client_format_version to 2 in SQLite, then evict the DO instance
    await storageBefore.exec("UPDATE vault_meta SET min_client_format_version = 2 WHERE id = 1");
    await mf.unsafeEvictDurableObject(WORKER_NAME, "VaultCoordinator", {
      name: vaultId,
    });

    // Subsequent handshake re-instantiates VaultCoordinator, preserves created_at + min_client_format_version = 2
    const upgradeRejectedRes = await mf.dispatchFetch("http://localhost/v1/handshake", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientPluginVersion: "0.1.0",
        supportedProtocolRange: { min: 1, max: 1 },
        clientFormatVersion: 1,
        capabilities: CAPABILITIES,
        vaultId,
      }),
    });
    expect(upgradeRejectedRes.status).toBe(200);
    expect(parseHandshakeResponse(await upgradeRejectedRes.json())).toEqual({
      compatible: false,
      reason: "client_upgrade_required",
      supportedProtocolRange: { min: 1, max: 1 },
      minClientFormatVersion: 2,
    });

    const storageAfter = await mf.unsafeGetDurableObjectStorage(WORKER_NAME, "VaultCoordinator", {
      name: vaultId,
    });
    const rowsAfter = await storageAfter.exec<{
      created_at: string;
      min_client_format_version: number;
    }>("SELECT created_at, min_client_format_version FROM vault_meta WHERE id = 1");
    expect(rowsAfter[0]?.created_at).toBe(initialCreatedAt);
    expect(rowsAfter[0]?.min_client_format_version).toBe(2);

    // Incompatible protocol range is rejected with protocol_unsupported
    const unsupportedProtoRes = await mf.dispatchFetch("http://localhost/v1/handshake", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientPluginVersion: "2.0.0",
        supportedProtocolRange: { min: 2, max: 3 },
        clientFormatVersion: 2,
        capabilities: CAPABILITIES,
        vaultId,
      }),
    });
    expect(unsupportedProtoRes.status).toBe(200);
    expect(parseHandshakeResponse(await unsupportedProtoRes.json())).toEqual({
      compatible: false,
      reason: "protocol_unsupported",
      supportedProtocolRange: { min: 1, max: 1 },
      minClientFormatVersion: 2,
    });
  });

  it("rejects malformed payloads and oversized bodies with 400 typed error envelope", async () => {
    const malformedRes = await mf.dispatchFetch("http://localhost/v1/handshake", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientPluginVersion: "" }),
    });
    expect(malformedRes.status).toBe(400);
    expect(parseErrorEnvelope(await malformedRes.json())).toMatchObject({
      error: { code: "bad_request", retryable: false },
    });

    const manyInvalidTokensRes = await mf.dispatchFetch("http://localhost/v1/handshake", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientPluginVersion: "0.1.0",
        supportedProtocolRange: { min: 1, max: 1 },
        clientFormatVersion: 1,
        capabilities: Array.from({ length: 40 }, (_, i) => `INVALID TOKEN #${i} ${"X".repeat(60)}`),
      }),
    });
    expect(manyInvalidTokensRes.status).toBe(400);
    const boundedErr = parseErrorEnvelope(await manyInvalidTokensRes.json());
    expect(boundedErr.error.code).toBe("bad_request");
    expect(boundedErr.error.message.length).toBeLessThanOrEqual(2048);

    const oversizedRes = await mf.dispatchFetch("http://localhost/v1/handshake", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(20_000),
    });
    expect(oversizedRes.status).toBe(400);
    expect(parseErrorEnvelope(await oversizedRes.json()).error.code).toBe("bad_request");
  });
});
