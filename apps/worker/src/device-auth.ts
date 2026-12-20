import { DEVICE_TOKEN_PREFIX } from "@ocs/protocol";
import { errorResponse } from "./http-response.js";
import type { WorkerEnv } from "./index.js";
import {
  constantTimeEqualStrings,
  extractBearerToken,
  readBoundedUtf8Body,
  sha256HexString,
} from "./request-body.js";

const MAX_AUTH_BODY_BYTES = 16_384;

export type DeviceAuthOutcome =
  | { readonly ok: true; readonly deviceId: string }
  | { readonly ok: false; readonly response: Response };

export type AdminOrDeviceAuthOutcome =
  | { readonly ok: true; readonly deviceId: string | null }
  | { readonly ok: false; readonly response: Response };

export type OptionalJsonBodyResult =
  | { readonly ok: true; readonly json: unknown }
  | { readonly ok: false; readonly response: Response };

export function authenticateDeviceTokenHash(
  sql: SqlStorage,
  tokenSha256: string,
): DeviceAuthOutcome {
  const rows = sql
    .exec<{ device_id: string; revoked_at: string | null }>(
      "SELECT device_id, revoked_at FROM devices WHERE token_sha256 = ? LIMIT 1",
      tokenSha256,
    )
    .toArray();
  const row = rows[0];
  if (!row) {
    return {
      ok: false,
      response: errorResponse("unauthorized", "Invalid or unknown device token", 401),
    };
  }
  if (row.revoked_at !== null) {
    return {
      ok: false,
      response: errorResponse("device_revoked", "Device access has been revoked", 403),
    };
  }
  return { ok: true, deviceId: row.device_id };
}

export function isDeviceActiveById(sql: SqlStorage, deviceId: string): boolean {
  const rows = sql
    .exec<{ revoked_at: string | null }>(
      "SELECT revoked_at FROM devices WHERE device_id = ? LIMIT 1",
      deviceId,
    )
    .toArray();
  return rows.length === 1 && rows[0]?.revoked_at === null;
}

export async function authenticateDeviceRequest(
  request: Request,
  sql: SqlStorage,
): Promise<DeviceAuthOutcome> {
  const token = extractBearerToken(request);
  if (token === null || !token.startsWith(DEVICE_TOKEN_PREFIX)) {
    return {
      ok: false,
      response: errorResponse("unauthorized", "Missing or invalid device bearer token", 401),
    };
  }
  const tokenSha256 = await sha256HexString(token);
  return authenticateDeviceTokenHash(sql, tokenSha256);
}

export async function authorizeAdminOrDevice(
  request: Request,
  sql: SqlStorage,
  env: WorkerEnv,
): Promise<AdminOrDeviceAuthOutcome> {
  const token = extractBearerToken(request);
  if (token === null) {
    return {
      ok: false,
      response: errorResponse("unauthorized", "Missing authorization bearer token", 401),
    };
  }
  if (token.startsWith(DEVICE_TOKEN_PREFIX)) {
    const devAuth = await authenticateDeviceRequest(request, sql);
    return devAuth.ok ? { ok: true, deviceId: devAuth.deviceId } : devAuth;
  }
  const configuredSecret = env.BOOTSTRAP_ENROLLMENT_SECRET?.trim() ?? "";
  if (configuredSecret.length === 0) {
    return {
      ok: false,
      response: errorResponse("unauthorized", "Invalid enrollment credentials", 401),
    };
  }
  const [providedHash, expectedHash] = await Promise.all([
    sha256HexString(token),
    sha256HexString(configuredSecret),
  ]);
  if (!constantTimeEqualStrings(providedHash, expectedHash)) {
    return {
      ok: false,
      response: errorResponse("unauthorized", "Invalid bootstrap enrollment secret", 401),
    };
  }
  return { ok: true, deviceId: null };
}

export async function parseOptionalJsonBody(request: Request): Promise<OptionalJsonBodyResult> {
  let rawText: string | null;
  try {
    rawText = await readBoundedUtf8Body(request, MAX_AUTH_BODY_BYTES);
  } catch {
    return { ok: false, response: errorResponse("bad_request", "Invalid UTF-8 request body", 400) };
  }
  if (rawText === null) {
    return { ok: false, response: errorResponse("bad_request", "Request body exceeds limit", 400) };
  }
  if (rawText.trim().length === 0) {
    return { ok: true, json: {} };
  }
  try {
    return { ok: true, json: JSON.parse(rawText) };
  } catch {
    return { ok: false, response: errorResponse("bad_request", "Malformed JSON body", 400) };
  }
}
