import { DEVICE_TOKEN_PREFIX, WS_CLOSE_DEVICE_REVOKED } from "@ocs/protocol";
import { errorResponse, jsonResponse } from "./http-response.js";
import type { WorkerEnv } from "./index.js";
import { constantTimeEqualStrings, extractBearerToken, sha256HexString } from "./request-body.js";

const R2_DELETE_BATCH_SIZE = 500;

export interface QaVaultResetResponse {
  readonly reset: true;
  readonly vaultId: string;
  readonly deletedBlobs: number;
}

export function isQaVaultResetEnabled(env: WorkerEnv): boolean {
  return env.ALLOW_QA_VAULT_RESET === "true";
}

export async function authorizeQaVaultResetRequest(
  request: Request,
  env: WorkerEnv,
): Promise<Response | null> {
  const token = extractBearerToken(request);
  if (token === null) {
    return errorResponse("unauthorized", "Missing authorization bearer token", 401);
  }
  if (token.startsWith(DEVICE_TOKEN_PREFIX)) {
    return errorResponse(
      "unauthorized",
      "QA vault reset requires bootstrap enrollment secret",
      403,
    );
  }
  const configuredSecret = env.BOOTSTRAP_ENROLLMENT_SECRET?.trim() ?? "";
  if (configuredSecret.length === 0) {
    return errorResponse("unauthorized", "Bootstrap enrollment secret is not configured", 401);
  }
  const [providedHash, expectedHash] = await Promise.all([
    sha256HexString(token),
    sha256HexString(configuredSecret),
  ]);
  if (!constantTimeEqualStrings(providedHash, expectedHash)) {
    return errorResponse("unauthorized", "Invalid bootstrap enrollment secret", 401);
  }
  return null;
}

export async function precheckQaVaultResetRequest(
  request: Request,
  env: WorkerEnv,
): Promise<Response | null> {
  if (!isQaVaultResetEnabled(env)) {
    return errorResponse("not_found", "Route not found", 404);
  }
  if (request.method !== "DELETE") {
    return errorResponse(
      "method_not_allowed",
      "Only DELETE is allowed on /v1/vaults/:vaultId/qa-reset",
      405,
      { headers: { allow: "DELETE, OPTIONS" } },
    );
  }
  return authorizeQaVaultResetRequest(request, env);
}

function closeActiveVaultWebSockets(ctx: DurableObjectState): void {
  if (typeof ctx.getWebSockets !== "function") {
    return;
  }
  for (const ws of ctx.getWebSockets()) {
    try {
      ws.close(WS_CLOSE_DEVICE_REVOKED, "qa_vault_reset");
    } catch {
      // Ignore close error on broken or closing socket.
    }
  }
}

async function deleteAllVaultBlobsFromR2(bucket: R2Bucket, vaultId: string): Promise<number> {
  const prefix = `vaults/${vaultId}/blobs/`;
  const keys: string[] = [];
  let cursor: string | undefined;

  while (true) {
    const listed = await bucket.list({ prefix, ...(cursor !== undefined ? { cursor } : {}) });
    for (const obj of listed.objects) {
      keys.push(obj.key);
    }
    if (!listed.truncated || !listed.cursor) {
      break;
    }
    cursor = listed.cursor;
  }

  let deletedBlobs = 0;
  for (let i = 0; i < keys.length; i += R2_DELETE_BATCH_SIZE) {
    const batch = keys.slice(i, i + R2_DELETE_BATCH_SIZE);
    if (batch.length > 0) {
      await bucket.delete(batch);
      deletedBlobs += batch.length;
    }
  }
  return deletedBlobs;
}

export async function handleQaVaultResetInCoordinator(params: {
  readonly request: Request;
  readonly ctx: DurableObjectState;
  readonly env: WorkerEnv;
  readonly onStorageWiped: () => void;
}): Promise<Response> {
  const { request, ctx, env, onStorageWiped } = params;
  const precheckError = await precheckQaVaultResetRequest(request, env);
  if (precheckError !== null) {
    return precheckError;
  }

  const phase = new URL(request.url).searchParams.get("phase");
  if (phase === "close-ws") {
    closeActiveVaultWebSockets(ctx);
    return jsonResponse({ socketsClosed: true }, 200);
  }

  closeActiveVaultWebSockets(ctx);
  onStorageWiped();
  if (typeof ctx.storage?.deleteAll === "function") {
    await ctx.storage.deleteAll();
  }
  return jsonResponse({ coordinatorWiped: true }, 200);
}

export async function handleQaVaultResetAtWorker(
  request: Request,
  env: WorkerEnv,
  vaultId: string,
): Promise<Response> {
  if (!isQaVaultResetEnabled(env)) {
    return errorResponse("not_found", "Route not found", 404);
  }
  const precheckError = await precheckQaVaultResetRequest(request, env);
  if (precheckError !== null) {
    return precheckError;
  }
  const stub = env.VAULT_COORDINATOR.get(env.VAULT_COORDINATOR.idFromName(vaultId));
  const closeWsUrl = new URL(request.url);
  closeWsUrl.search = "";
  closeWsUrl.searchParams.set("phase", "close-ws");
  const closeRes = await stub.fetch(
    new Request(closeWsUrl.toString(), { method: "DELETE", headers: request.headers }),
  );
  if (!closeRes.ok) {
    return closeRes;
  }
  const wipeUrl = new URL(request.url);
  wipeUrl.search = "";
  wipeUrl.searchParams.set("phase", "wipe");
  const wipeRes = await stub.fetch(
    new Request(wipeUrl.toString(), { method: "DELETE", headers: request.headers }),
  );
  if (!wipeRes.ok) {
    return wipeRes;
  }
  const wipeBody = (await wipeRes.json().catch(() => null)) as {
    coordinatorWiped?: unknown;
  } | null;
  if (wipeBody?.coordinatorWiped !== true) {
    return errorResponse("internal_error", "VaultCoordinator wipe did not complete", 500);
  }
  const deletedBlobs = await deleteAllVaultBlobsFromR2(env.BLOBS, vaultId);
  const payload: QaVaultResetResponse = {
    reset: true,
    vaultId,
    deletedBlobs,
  };
  return jsonResponse(payload, 200);
}
