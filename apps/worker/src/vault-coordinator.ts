import { DurableObject } from "cloudflare:workers";
import { MIN_CLIENT_FORMAT_VERSION } from "@ocs/protocol";
import { errorResponse, handleHealthRequest, jsonResponse } from "./http-response.js";
import type { WorkerEnv } from "./index.js";

export const VAULT_SCHEMA_VERSION = 1 as const;

export interface VaultStatusPayload {
  readonly vaultReady: true;
  readonly schemaVersion: number;
  readonly minClientFormatVersion: number;
}

type VaultMetaRow = {
  schema_version: number;
  min_client_format_version: number;
};

const CREATE_VAULT_META_SQL = `
  CREATE TABLE IF NOT EXISTS vault_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    schema_version INTEGER NOT NULL,
    min_client_format_version INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )
`;

const SEED_VAULT_META_SQL = `
  INSERT OR IGNORE INTO vault_meta (id, schema_version, min_client_format_version, created_at)
  VALUES (1, ?, ?, ?)
`;

const SELECT_VAULT_META_SQL = `
  SELECT schema_version, min_client_format_version
  FROM vault_meta
  WHERE id = 1
`;

export class VaultCoordinator extends DurableObject<WorkerEnv> {
  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    if (typeof ctx.blockConcurrencyWhile === "function" && ctx.storage?.sql) {
      void ctx.blockConcurrencyWhile(async () => {
        this.initializeSchema();
      });
    }
  }

  private initializeSchema(): void {
    const sql = this.ctx.storage.sql;
    sql.exec(CREATE_VAULT_META_SQL);
    sql.exec(
      SEED_VAULT_META_SQL,
      VAULT_SCHEMA_VERSION,
      MIN_CLIENT_FORMAT_VERSION,
      new Date().toISOString(),
    );
  }

  private readVaultStatus(): VaultStatusPayload {
    const sql = this.ctx.storage?.sql;
    if (!sql) {
      return {
        vaultReady: true,
        schemaVersion: VAULT_SCHEMA_VERSION,
        minClientFormatVersion: MIN_CLIENT_FORMAT_VERSION,
      };
    }
    const row = sql.exec<VaultMetaRow>(SELECT_VAULT_META_SQL).one();
    return {
      vaultReady: true,
      schemaVersion: Number(row.schema_version),
      minClientFormatVersion: Number(row.min_client_format_version),
    };
  }

  override async fetch(request: Request): Promise<Response> {
    const health = handleHealthRequest(request, "vault-coordinator");
    if (health !== null) {
      return health;
    }
    const url = new URL(request.url);
    if (url.pathname === "/v1/vault-status") {
      if (request.method !== "GET") {
        return errorResponse("method_not_allowed", "Only GET is allowed on /v1/vault-status", 405, {
          headers: { allow: "GET" },
        });
      }
      return jsonResponse(this.readVaultStatus(), 200);
    }
    return errorResponse("not_found", "VaultCoordinator route not found", 404);
  }
}
