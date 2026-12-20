import { DurableObject } from "cloudflare:workers";
import { MIN_CLIENT_FORMAT_VERSION, WS_CLOSE_DEVICE_REVOKED } from "@ocs/protocol";
import {
  authenticateDeviceRequest,
  handleCreatePairingCode,
  handleListDevices,
  handlePairDevice,
  handleRevokeDevice,
} from "./device-store.js";
import { enforceClientFormatVersion, handleUpdateFormatRequirement } from "./format-routes.js";
import { handleListDeletedFiles, handleListFileRevisions } from "./history-routes.js";
import { errorResponse, handleHealthRequest, jsonResponse } from "./http-response.js";
import type { WorkerEnv } from "./index.js";
import { handleQaVaultResetInCoordinator } from "./qa-reset-route.js";
import { handleRunRetentionGc } from "./retention-gc.js";
import { handleCommitRevision, handlePullChanges } from "./revision-store.js";
import {
  runVaultSchemaMigrations,
  VAULT_SCHEMA_VERSION,
  type VaultMetaRow,
} from "./vault-schema.js";
import {
  handleHibernatedWsClose,
  handleHibernatedWsMessage,
  handleIssueWsTicket,
  handleWsUpgrade,
} from "./ws-hub.js";

export { VAULT_SCHEMA_VERSION };

export interface VaultStatusPayload {
  readonly vaultReady: true;
  readonly schemaVersion: number;
  readonly minClientFormatVersion: number;
  readonly compactedThroughSeq?: number;
}

const SELECT_VAULT_META_SQL = `
  SELECT schema_version, min_client_format_version, last_vault_seq, compacted_through_seq
  FROM vault_meta
  WHERE id = 1
`;

function methodNotAllowed(allow: string, endpoint: string): Response {
  return errorResponse("method_not_allowed", `Only ${allow} allowed on ${endpoint}`, 405, {
    headers: { allow },
  });
}

function safeDecodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export class VaultCoordinator extends DurableObject<WorkerEnv> {
  private storageWiped = false;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    if (typeof ctx.blockConcurrencyWhile === "function" && ctx.storage?.sql) {
      void ctx.blockConcurrencyWhile(async () => {
        this.runSchemaInit();
      });
    }
  }

  private runSchemaInit(): void {
    if (!this.ctx.storage?.sql) {
      return;
    }
    runVaultSchemaMigrations(this.ctx.storage.sql, (fn) => this.ctx.storage.transactionSync(fn));
    this.storageWiped = false;
  }

  private ensureSchemaReady(): void {
    if (this.storageWiped) {
      this.runSchemaInit();
    }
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
      compactedThroughSeq: Number(row.compacted_through_seq),
    };
  }

  private dispatchDeviceSubroute(
    request: Request,
    vaultId: string,
    subpath: string,
  ): Promise<Response> | Response | null {
    if (subpath === "/pairing-codes") {
      return request.method === "POST"
        ? handleCreatePairingCode(request, this.ctx, this.env)
        : methodNotAllowed("POST", subpath);
    }
    if (subpath === "/devices/pair") {
      return request.method === "POST"
        ? handlePairDevice(request, this.ctx, vaultId)
        : methodNotAllowed("POST", subpath);
    }
    if (subpath === "/devices") {
      return request.method === "GET"
        ? handleListDevices(request, this.ctx.storage.sql)
        : methodNotAllowed("GET", subpath);
    }
    const revokeMatch = /^\/devices\/([^/]+)\/revoke$/.exec(subpath);
    if (!revokeMatch?.[1]) return null;
    const targetDeviceId = safeDecodeSegment(revokeMatch[1]);
    if (targetDeviceId === null) {
      return errorResponse("bad_request", "Malformed deviceId URI encoding", 400);
    }
    return request.method === "POST"
      ? handleRevokeDevice(request, this.ctx, this.env, targetDeviceId)
      : methodNotAllowed("POST", subpath);
  }

  private dispatchHistorySubroute(
    request: Request,
    vaultId: string,
    subpath: string,
  ): Promise<Response> | Response | null {
    if (subpath === "/deleted") {
      return request.method === "GET"
        ? handleListDeletedFiles(request, this.ctx)
        : methodNotAllowed("GET", subpath);
    }
    if (subpath === "/maintenance/gc") {
      return request.method === "POST"
        ? handleRunRetentionGc(request, this.ctx, this.env, vaultId)
        : methodNotAllowed("POST", subpath);
    }
    if (subpath === "/format-requirement") {
      return request.method === "POST"
        ? handleUpdateFormatRequirement(request, this.ctx, this.env, vaultId)
        : methodNotAllowed("POST", subpath);
    }
    const fileRevMatch = /^\/files\/([^/]+)\/revisions$/.exec(subpath);
    if (!fileRevMatch?.[1]) return null;
    const fileId = safeDecodeSegment(fileRevMatch[1]);
    if (fileId === null) {
      return errorResponse("bad_request", "Malformed fileId URI encoding", 400);
    }
    return request.method === "GET"
      ? handleListFileRevisions(request, this.ctx, fileId)
      : methodNotAllowed("GET", subpath);
  }

  private async dispatchVaultSubroute(
    request: Request,
    vaultId: string,
    subpath: string,
  ): Promise<Response> {
    if (subpath === "/qa-reset") {
      return handleQaVaultResetInCoordinator({
        request,
        ctx: this.ctx,
        env: this.env,
        onStorageWiped: () => {
          this.storageWiped = true;
        },
      });
    }
    this.ensureSchemaReady();
    const deviceRes = this.dispatchDeviceSubroute(request, vaultId, subpath);
    if (deviceRes !== null) return deviceRes;
    const historyRes = this.dispatchHistorySubroute(request, vaultId, subpath);
    if (historyRes !== null) return historyRes;
    if (subpath === "/revisions") {
      return request.method === "POST"
        ? handleCommitRevision(request, this.ctx, this.env, vaultId)
        : methodNotAllowed("POST", subpath);
    }
    if (subpath === "/changes") {
      return request.method === "GET"
        ? handlePullChanges(request, this.ctx)
        : methodNotAllowed("GET", subpath);
    }
    if (subpath === "/ws-ticket") {
      return request.method === "POST"
        ? handleIssueWsTicket(request, this.ctx)
        : methodNotAllowed("POST", subpath);
    }
    if (subpath === "/ws") {
      return request.method === "GET"
        ? handleWsUpgrade(request, this.ctx)
        : methodNotAllowed("GET", subpath);
    }
    return errorResponse("not_found", "VaultCoordinator route not found", 404);
  }

  override async fetch(request: Request): Promise<Response> {
    const health = handleHealthRequest(request, "vault-coordinator");
    if (health !== null) return health;

    const url = new URL(request.url);
    if (url.pathname === "/v1/vault-status") {
      if (request.method !== "GET") {
        return errorResponse("method_not_allowed", "Only GET is allowed on /v1/vault-status", 405, {
          headers: { allow: "GET" },
        });
      }
      this.ensureSchemaReady();
      return jsonResponse(this.readVaultStatus(), 200);
    }
    if (url.pathname === "/v1/internal/auth-device") {
      if (request.method !== "POST") return methodNotAllowed("POST", "/v1/internal/auth-device");
      this.ensureSchemaReady();
      const auth = await authenticateDeviceRequest(request, this.ctx.storage.sql);
      if (!auth.ok) return auth.response;
      const fmt = enforceClientFormatVersion(request, this.ctx.storage.sql);
      if (!fmt.ok) return fmt.response;
      return jsonResponse({ deviceId: auth.deviceId }, 200);
    }

    const vaultMatch = /^\/v1\/vaults\/([^/]+)(\/.*)$/.exec(url.pathname);
    if (vaultMatch?.[1] && vaultMatch[2]) {
      const vaultId = safeDecodeSegment(vaultMatch[1]);
      if (vaultId === null) {
        return errorResponse("bad_request", "Malformed vaultId URI encoding", 400);
      }
      return this.dispatchVaultSubroute(request, vaultId, vaultMatch[2]);
    }
    return errorResponse("not_found", "VaultCoordinator route not found", 404);
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (this.storageWiped) {
      handleHibernatedWsClose(ws, WS_CLOSE_DEVICE_REVOKED, "qa_vault_reset");
      return;
    }
    handleHibernatedWsMessage(this.ctx, ws, message);
  }

  override webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): void {
    handleHibernatedWsClose(ws, code, reason);
  }

  override webSocketError(ws: WebSocket, _error: unknown): void {
    handleHibernatedWsClose(ws, 1011, "WebSocket error");
  }
}
