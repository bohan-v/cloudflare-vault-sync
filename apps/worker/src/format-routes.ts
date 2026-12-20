import {
  CLIENT_FORMAT_VERSION_HEADER,
  createClientUpgradeRequiredEnvelope,
  parseClientFormatVersionHeader,
  safeParseUpdateFormatRequirementRequest,
  type UpdateFormatRequirementResponse,
  WS_CLOSE_UPGRADE_REQUIRED,
} from "@ocs/protocol";
import {
  authenticateDeviceRequest,
  authorizeAdminOrDevice,
  type DeviceAuthOutcome,
  parseOptionalJsonBody,
} from "./device-auth.js";
import { errorResponse, jsonResponse } from "./http-response.js";
import type { WorkerEnv } from "./index.js";
import { extractFormatVersionFromWsTags, readMinClientFormatVersion } from "./vault-schema.js";

export type FormatEnforcementOutcome =
  | { readonly ok: true; readonly clientFormatVersion: number }
  | { readonly ok: false; readonly response: Response };

export function enforceClientFormatVersion(
  request: Request,
  sql: SqlStorage,
  options?: { readonly fallbackQueryParam?: string },
): FormatEnforcementOutcome {
  let rawVersion = request.headers.get(CLIENT_FORMAT_VERSION_HEADER);
  if (rawVersion === null && options?.fallbackQueryParam) {
    rawVersion = new URL(request.url).searchParams.get(options.fallbackQueryParam);
  }
  const parsed = parseClientFormatVersionHeader(rawVersion);
  if (!parsed.success) {
    return {
      ok: false,
      response: errorResponse("bad_request", parsed.message, 400),
    };
  }
  const minRequired = readMinClientFormatVersion(sql);
  if (parsed.value < minRequired) {
    const payload = createClientUpgradeRequiredEnvelope(
      minRequired,
      `Vault requires client format v${minRequired} or newer (received v${parsed.value}).`,
    );
    return {
      ok: false,
      response: jsonResponse(payload, 426),
    };
  }
  return { ok: true, clientFormatVersion: parsed.value };
}

export async function authenticateCompatibleDevice(
  request: Request,
  sql: SqlStorage,
): Promise<
  | (DeviceAuthOutcome & { readonly ok: true; readonly clientFormatVersion: number })
  | (DeviceAuthOutcome & { readonly ok: false })
> {
  const auth = await authenticateDeviceRequest(request, sql);
  if (!auth.ok) return auth;
  const fmt = enforceClientFormatVersion(request, sql);
  if (!fmt.ok) return fmt;
  return { ok: true, deviceId: auth.deviceId, clientFormatVersion: fmt.clientFormatVersion };
}

export function formatUpgradeCloseReason(minClientFormatVersion: number): string {
  return `client_upgrade_required:${minClientFormatVersion}`;
}

export function closeIncompatibleWebSockets(
  ctx: DurableObjectState,
  minClientFormatVersion: number,
): void {
  const reason = formatUpgradeCloseReason(minClientFormatVersion);
  for (const ws of ctx.getWebSockets()) {
    const wsFormat = extractFormatVersionFromWsTags(ctx.getTags(ws));
    if (wsFormat < minClientFormatVersion) {
      try {
        ws.close(WS_CLOSE_UPGRADE_REQUIRED, reason);
      } catch {
        // Ignore close error on disconnecting socket.
      }
    }
  }
}

function applyFormatRequirementTx(
  sql: SqlStorage,
  vaultId: string,
  nextMin: number,
):
  | { readonly ok: true; readonly payload: UpdateFormatRequirementResponse }
  | { readonly ok: false; readonly response: Response } {
  const currentMin = readMinClientFormatVersion(sql);
  if (nextMin < currentMin) {
    return {
      ok: false,
      response: errorResponse(
        "bad_request",
        `Cannot decrease minClientFormatVersion (${nextMin} < current ${currentMin})`,
        400,
      ),
    };
  }
  sql.exec("UPDATE vault_meta SET min_client_format_version = ? WHERE id = 1", nextMin);
  return {
    ok: true,
    payload: {
      vaultId,
      minClientFormatVersion: nextMin,
      previousMinClientFormatVersion: currentMin,
    },
  };
}

function verifyDeviceCanEnactFormat(
  request: Request,
  deviceId: string | null,
  nextMin: number,
): Response | null {
  if (deviceId === null) return null;
  const parsedHdr = parseClientFormatVersionHeader(
    request.headers.get(CLIENT_FORMAT_VERSION_HEADER),
  );
  if (!parsedHdr.success) {
    return errorResponse("bad_request", parsedHdr.message, 400);
  }
  if (parsedHdr.value < nextMin) {
    return errorResponse(
      "bad_request",
      `Device (format v${parsedHdr.value}) cannot set minClientFormatVersion to v${nextMin} above its own supported format`,
      400,
    );
  }
  return null;
}

export async function handleUpdateFormatRequirement(
  request: Request,
  ctx: DurableObjectState,
  env: WorkerEnv,
  vaultId: string,
): Promise<Response> {
  const auth = await authorizeAdminOrDevice(request, ctx.storage.sql, env);
  if (!auth.ok) return auth.response;
  const parsedBody = await parseOptionalJsonBody(request);
  if (!parsedBody.ok) return parsedBody.response;
  const validated = safeParseUpdateFormatRequirementRequest(parsedBody.json);
  if (!validated.success) {
    return errorResponse(
      "bad_request",
      `Invalid format requirement request: ${validated.message}`,
      400,
    );
  }
  const nextMin = validated.value.minClientFormatVersion;
  const selfLockErr = verifyDeviceCanEnactFormat(request, auth.deviceId, nextMin);
  if (selfLockErr !== null) return selfLockErr;

  const txResult = ctx.storage.transactionSync(() =>
    applyFormatRequirementTx(ctx.storage.sql, vaultId, nextMin),
  );
  if (!txResult.ok) return txResult.response;
  closeIncompatibleWebSockets(ctx, txResult.payload.minClientFormatVersion);
  return jsonResponse(txResult.payload, 200);
}
