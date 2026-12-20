import {
  DEFAULT_PAIRING_TTL_SECONDS,
  DEVICE_TOKEN_PREFIX,
  type DeviceRecord,
  PAIRING_CODE_PREFIX,
  type PairDeviceRequest,
  safeParseCreatePairingCodeRequest,
  safeParsePairDeviceRequest,
  safeParseRevokeDeviceRequest,
  WS_CLOSE_DEVICE_REVOKED,
} from "@ocs/protocol";
import {
  authenticateDeviceRequest,
  authorizeAdminOrDevice,
  parseOptionalJsonBody,
} from "./device-auth.js";
import { errorResponse, jsonResponse } from "./http-response.js";
import type { WorkerEnv } from "./index.js";
import { randomBase64UrlToken, sha256HexString } from "./request-body.js";
import {
  type DeviceRow,
  deviceWebSocketTag,
  extractDeviceIdFromWsTags,
  normalizeStoredPlatform,
  type PairingCodeRow,
} from "./vault-schema.js";

export {
  authenticateDeviceRequest,
  authenticateDeviceTokenHash,
  type DeviceAuthOutcome,
  isDeviceActiveById,
} from "./device-auth.js";

export async function handleCreatePairingCode(
  request: Request,
  ctx: DurableObjectState,
  env: WorkerEnv,
): Promise<Response> {
  const auth = await authorizeAdminOrDevice(request, ctx.storage.sql, env);
  if (!auth.ok) {
    return auth.response;
  }
  const parsedBody = await parseOptionalJsonBody(request);
  if (!parsedBody.ok) {
    return parsedBody.response;
  }
  const validated = safeParseCreatePairingCodeRequest(parsedBody.json);
  if (!validated.success) {
    return errorResponse("bad_request", `Invalid pairing code request: ${validated.message}`, 400);
  }

  const ttlSeconds = validated.value.ttlSeconds ?? DEFAULT_PAIRING_TTL_SECONDS;
  const nowMs = Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + ttlSeconds * 1_000).toISOString();
  const pairingCode = `${PAIRING_CODE_PREFIX}${randomBase64UrlToken(24)}`;
  const codeSha256 = await sha256HexString(pairingCode);

  ctx.storage.transactionSync(() => {
    const sql = ctx.storage.sql;
    sql.exec("DELETE FROM pairing_codes WHERE expires_at <= ? AND consumed_at IS NULL", createdAt);
    sql.exec(
      `INSERT INTO pairing_codes (code_sha256, expires_at, created_at, created_by_device_id, consumed_at)
       VALUES (?, ?, ?, ?, NULL)`,
      codeSha256,
      expiresAt,
      createdAt,
      auth.deviceId,
    );
  });

  return jsonResponse({ pairingCode, expiresAt }, 201);
}

function consumePairingCodeAndInsertDevice(params: {
  readonly sql: SqlStorage;
  readonly codeSha256: string;
  readonly deviceId: string;
  readonly tokenSha256: string;
  readonly req: PairDeviceRequest;
  readonly nowMs: number;
}): boolean {
  const { sql, codeSha256, deviceId, tokenSha256, req, nowMs } = params;
  const rows = sql
    .exec<PairingCodeRow>(
      `SELECT code_sha256, expires_at, created_at, created_by_device_id, consumed_at
       FROM pairing_codes WHERE code_sha256 = ? LIMIT 1`,
      codeSha256,
    )
    .toArray();
  const codeRow = rows[0];
  if (!codeRow || codeRow.consumed_at !== null || Date.parse(codeRow.expires_at) <= nowMs) {
    return false;
  }
  const nowIso = new Date(nowMs).toISOString();
  sql.exec("UPDATE pairing_codes SET consumed_at = ? WHERE code_sha256 = ?", nowIso, codeSha256);
  sql.exec(
    `INSERT INTO devices (device_id, device_label, platform, token_sha256, created_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, NULL)`,
    deviceId,
    req.deviceLabel.trim(),
    req.platform,
    tokenSha256,
    nowIso,
  );
  return true;
}

export async function handlePairDevice(
  request: Request,
  ctx: DurableObjectState,
  vaultId: string,
): Promise<Response> {
  const parsedBody = await parseOptionalJsonBody(request);
  if (!parsedBody.ok) {
    return parsedBody.response;
  }
  const validated = safeParsePairDeviceRequest(parsedBody.json);
  if (!validated.success) {
    return errorResponse("bad_request", `Invalid pair device request: ${validated.message}`, 400);
  }

  const req = validated.value;
  const deviceId = `dev_${randomBase64UrlToken(16)}`;
  const deviceToken = `${DEVICE_TOKEN_PREFIX}${randomBase64UrlToken(32)}`;
  const [codeSha256, tokenSha256] = await Promise.all([
    sha256HexString(req.pairingCode),
    sha256HexString(deviceToken),
  ]);
  const nowMs = Date.now();
  const redeemed = ctx.storage.transactionSync(() =>
    consumePairingCodeAndInsertDevice({
      sql: ctx.storage.sql,
      codeSha256,
      deviceId,
      tokenSha256,
      req,
      nowMs,
    }),
  );

  if (!redeemed) {
    return errorResponse(
      "invalid_pairing_code",
      "Pairing code is invalid, expired, or already used",
      401,
    );
  }
  return jsonResponse({ vaultId, deviceId, deviceToken }, 201);
}

export async function handleListDevices(request: Request, sql: SqlStorage): Promise<Response> {
  const auth = await authenticateDeviceRequest(request, sql);
  if (!auth.ok) {
    return auth.response;
  }
  const rows = sql
    .exec<DeviceRow>(
      `SELECT device_id, device_label, platform, token_sha256, created_at, revoked_at
       FROM devices ORDER BY created_at ASC, device_id ASC`,
    )
    .toArray();
  const devices: DeviceRecord[] = rows.map((row) => ({
    deviceId: row.device_id,
    deviceLabel: row.device_label,
    platform: normalizeStoredPlatform(row.platform),
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  }));
  return jsonResponse({ devices }, 200);
}

function markDeviceRevokedInSql(
  sql: SqlStorage,
  targetDeviceId: string,
  nowIso: string,
): string | null {
  const rows = sql
    .exec<{ revoked_at: string | null }>(
      "SELECT revoked_at FROM devices WHERE device_id = ? LIMIT 1",
      targetDeviceId,
    )
    .toArray();
  const existing = rows[0];
  if (!existing) {
    return null;
  }
  if (existing.revoked_at !== null) {
    return existing.revoked_at;
  }
  sql.exec("UPDATE devices SET revoked_at = ? WHERE device_id = ?", nowIso, targetDeviceId);
  return nowIso;
}

function closeRevokedDeviceSockets(ctx: DurableObjectState, targetDeviceId: string): void {
  const socketsToClose = new Set<WebSocket>(ctx.getWebSockets(deviceWebSocketTag(targetDeviceId)));
  for (const ws of ctx.getWebSockets()) {
    if (extractDeviceIdFromWsTags(ctx.getTags(ws)) === targetDeviceId) {
      socketsToClose.add(ws);
    }
  }
  for (const ws of socketsToClose) {
    try {
      ws.close(WS_CLOSE_DEVICE_REVOKED, "device_revoked");
    } catch {
      // Ignore already-closed WebSockets.
    }
  }
}

export async function handleRevokeDevice(
  request: Request,
  ctx: DurableObjectState,
  env: WorkerEnv,
  targetDeviceId: string,
): Promise<Response> {
  const auth = await authorizeAdminOrDevice(request, ctx.storage.sql, env);
  if (!auth.ok) return auth.response;
  const parsedBody = await parseOptionalJsonBody(request);
  if (!parsedBody.ok) return parsedBody.response;
  if (
    typeof parsedBody.json !== "object" ||
    parsedBody.json === null ||
    Array.isArray(parsedBody.json)
  ) {
    return errorResponse("bad_request", "Revoke request body must be a JSON object", 400);
  }
  if (Object.keys(parsedBody.json).length > 0) {
    const validated = safeParseRevokeDeviceRequest(parsedBody.json);
    if (!validated.success || validated.value.deviceId !== targetDeviceId) {
      return errorResponse("bad_request", "Revoke request body must match target deviceId", 400);
    }
  }

  const nowIso = new Date().toISOString();
  const revokedAt = ctx.storage.transactionSync(() =>
    markDeviceRevokedInSql(ctx.storage.sql, targetDeviceId, nowIso),
  );
  if (revokedAt === null) {
    return errorResponse("not_found", `Device "${targetDeviceId}" not found`, 404);
  }
  closeRevokedDeviceSockets(ctx, targetDeviceId);
  return jsonResponse({ deviceId: targetDeviceId, revokedAt }, 200);
}
