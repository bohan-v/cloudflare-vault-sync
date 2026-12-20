import { PROTOCOL_VERSION } from "@ocs/protocol";
import { describe, expect, it } from "vitest";
import worker, { VaultCoordinator, type WorkerEnv } from "../src/index.js";
import wranglerRaw from "../wrangler.jsonc?raw";

interface WranglerEnvironmentConfig {
  readonly name?: string;
  readonly durable_objects?: {
    readonly bindings?: ReadonlyArray<{
      readonly name: string;
      readonly class_name: string;
    }>;
  };
  readonly r2_buckets?: ReadonlyArray<{
    readonly binding: string;
    readonly bucket_name: string;
  }>;
}

interface WranglerConfig extends WranglerEnvironmentConfig {
  readonly compatibility_date?: string;
  readonly migrations?: ReadonlyArray<{
    readonly tag: string;
    readonly new_sqlite_classes?: readonly string[];
  }>;
  readonly env?: {
    readonly staging?: WranglerEnvironmentConfig;
  };
}

function parseJsonc(raw: string): WranglerConfig {
  const withoutLineComments = raw.replace(/^\s*\/\/.*$/gm, "");
  return JSON.parse(withoutLineComments) as WranglerConfig;
}

describe("@ocs/worker", () => {
  const fakeEnv = {} as WorkerEnv;
  const fakeCtx = {} as ExecutionContext;

  it("serves GET and HEAD /health with protocol version", async () => {
    if (!worker.fetch) {
      throw new Error("Expected worker.fetch handler");
    }

    const getRes = await worker.fetch(new Request("https://sync.example/health"), fakeEnv, fakeCtx);
    expect(getRes.status).toBe(200);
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

  it("returns 405 on unsupported /health method and 404 on unknown routes", async () => {
    if (!worker.fetch) {
      throw new Error("Expected worker.fetch handler");
    }

    const postRes = await worker.fetch(
      new Request("https://sync.example/health", { method: "POST" }),
      fakeEnv,
      fakeCtx,
    );
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get("allow")).toBe("GET, HEAD");

    const missingRes = await worker.fetch(
      new Request("https://sync.example/unknown"),
      fakeEnv,
      fakeCtx,
    );
    expect(missingRes.status).toBe(404);
  });

  it("exposes VaultCoordinator DurableObject health endpoint", async () => {
    const coordinator = new VaultCoordinator({} as DurableObjectState, fakeEnv);
    const res = await coordinator.fetch(new Request("https://do.internal/health"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "ok",
      service: "vault-coordinator",
      protocolVersion: PROTOCOL_VERSION,
    });
  });

  it("declares SQLite VaultCoordinator, BLOBS R2, and isolated staging bindings in wrangler.jsonc", () => {
    const config = parseJsonc(wranglerRaw);
    expect(config.compatibility_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(config.durable_objects?.bindings).toContainEqual({
      name: "VAULT_COORDINATOR",
      class_name: "VaultCoordinator",
    });
    expect(config.migrations?.[0]?.new_sqlite_classes).toContain("VaultCoordinator");
    expect(config.r2_buckets).toContainEqual({
      binding: "BLOBS",
      bucket_name: "obsidian-sync-blobs",
    });

    const staging = config.env?.staging;
    expect(staging?.name).toBe("obsidian-sync-worker-staging");
    expect(staging?.durable_objects?.bindings).toContainEqual({
      name: "VAULT_COORDINATOR",
      class_name: "VaultCoordinator",
    });
    expect(staging?.r2_buckets).toContainEqual({
      binding: "BLOBS",
      bucket_name: "obsidian-sync-blobs-staging",
    });
  });
});
