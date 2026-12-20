import {
  safeParseWsClientFrame,
  WS_CLOSE_DEVICE_REVOKED,
  WS_CLOSE_UNAUTHORIZED,
  WS_CLOSE_UPGRADE_REQUIRED,
  WS_TICKET_PREFIX,
  WS_TICKET_TTL_SECONDS,
  type WsServerPongFrame,
  type WsServerVaultChangedFrame,
} from "@ocs/protocol";
import { isAllowedCorsOrigin } from "./cors.js";
import {
  authenticateDeviceRequest,
  type DeviceAuthOutcome,
  isDeviceActiveById,
} from "./device-auth.js";
import { enforceClientFormatVersion, formatUpgradeCloseReason } from "./format-routes.js";
import { errorResponse, jsonResponse } from "./http-response.js";
import { randomBase64UrlToken, sha256HexString } from "./request-body.js";
import {
  deviceWebSocketTag,
  extractDeviceIdFromWsTags,
  extractFormatVersionFromWsTags,
  formatWebSocketTag,
  readLastVaultSeq,
  readMinClientFormatVersion,
  type WsTicketRow,
} from "./vault-schema.js";

const MAX_WS_FRAME_BYTES = 4_096;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export async function handleIssueWsTicket(
  request: Request,
  ctx: DurableObjectState,
): Promise<Response> {
  const auth = await authenticateDeviceRequest(request, ctx.storage.sql);
  if (!auth.ok) return auth.response;
  const fmt = enforceClientFormatVersion(request, ctx.storage.sql);
  if (!fmt.ok) return fmt.response;

  const nowMs = Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + WS_TICKET_TTL_SECONDS * 1_000).toISOString();
  const ticket = `${WS_TICKET_PREFIX}${randomBase64UrlToken(24)}`;
  const ticketSha256 = await sha256HexString(ticket);

  ctx.storage.transactionSync(() => {
    const sql = ctx.storage.sql;
    sql.exec("DELETE FROM ws_tickets WHERE expires_at <= ? OR consumed_at IS NOT NULL", createdAt);
    sql.exec(
      `INSERT INTO ws_tickets (ticket_sha256, device_id, expires_at, created_at, consumed_at)
       VALUES (?, ?, ?, ?, NULL)`,
      ticketSha256,
      auth.deviceId,
      expiresAt,
      createdAt,
    );
  });

  return jsonResponse({ ticket, expiresAt }, 200);
}

async function redeemWsTicket(ticket: string, ctx: DurableObjectState): Promise<DeviceAuthOutcome> {
  if (!ticket.startsWith(WS_TICKET_PREFIX)) {
    return {
      ok: false,
      response: errorResponse("unauthorized", "Invalid WebSocket ticket", 401),
    };
  }
  const ticketSha256 = await sha256HexString(ticket);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return ctx.storage.transactionSync((): DeviceAuthOutcome => {
    const sql = ctx.storage.sql;
    const rows = sql
      .exec<WsTicketRow>(
        `SELECT ticket_sha256, device_id, expires_at, consumed_at
         FROM ws_tickets WHERE ticket_sha256 = ? LIMIT 1`,
        ticketSha256,
      )
      .toArray();
    const row = rows[0];
    if (!row || row.consumed_at !== null || Date.parse(row.expires_at) <= nowMs) {
      return {
        ok: false,
        response: errorResponse("unauthorized", "WebSocket ticket is invalid or expired", 401),
      };
    }
    sql.exec("UPDATE ws_tickets SET consumed_at = ? WHERE ticket_sha256 = ?", nowIso, ticketSha256);
    if (!isDeviceActiveById(sql, row.device_id)) {
      return {
        ok: false,
        response: errorResponse("device_revoked", "Device access has been revoked", 403),
      };
    }
    return { ok: true, deviceId: row.device_id };
  });
}

export async function handleWsUpgrade(
  request: Request,
  ctx: DurableObjectState,
): Promise<Response> {
  const origin = request.headers.get("origin");
  if (origin !== null && !isAllowedCorsOrigin(origin)) {
    return errorResponse("unauthorized", "Origin is not permitted for WebSocket upgrade", 403);
  }
  const upgrade = request.headers.get("upgrade");
  if (upgrade?.toLowerCase() !== "websocket") {
    return errorResponse("bad_request", "Expected Upgrade: websocket header", 426);
  }

  const url = new URL(request.url);
  const ticket = url.searchParams.get("ticket");
  const auth =
    ticket !== null && ticket.length > 0
      ? await redeemWsTicket(ticket, ctx)
      : await authenticateDeviceRequest(request, ctx.storage.sql);
  if (!auth.ok) return auth.response;

  const fmt = enforceClientFormatVersion(request, ctx.storage.sql, { fallbackQueryParam: "cfv" });
  if (!fmt.ok) return fmt.response;

  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  ctx.acceptWebSocket(server, [
    deviceWebSocketTag(auth.deviceId),
    formatWebSocketTag(fmt.clientFormatVersion),
  ]);
  return new Response(null, { status: 101, webSocket: client });
}

export function broadcastVaultChanged(
  ctx: DurableObjectState,
  vaultId: string,
  vaultSeq: number,
): void {
  const frame: WsServerVaultChangedFrame = { type: "vault_changed", vaultId, vaultSeq };
  const serialized = JSON.stringify(frame);
  const sql = ctx.storage.sql;
  const minFormat = readMinClientFormatVersion(sql);

  for (const ws of ctx.getWebSockets()) {
    const tags = ctx.getTags(ws);
    const deviceId = extractDeviceIdFromWsTags(tags);
    if (deviceId === null || !isDeviceActiveById(sql, deviceId)) {
      try {
        ws.close(WS_CLOSE_DEVICE_REVOKED, "device_revoked");
      } catch {
        // Ignore close error on broken socket.
      }
      continue;
    }
    if (extractFormatVersionFromWsTags(tags) < minFormat) {
      try {
        ws.close(WS_CLOSE_UPGRADE_REQUIRED, formatUpgradeCloseReason(minFormat));
      } catch {
        // Ignore close error on broken socket.
      }
      continue;
    }
    try {
      ws.send(serialized);
    } catch {
      // Ignore send error on disconnecting socket.
    }
  }
}

function decodeWsMessageText(
  message: string | ArrayBuffer,
):
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly code: number; readonly reason: string } {
  if (typeof message === "string") {
    return message.length > MAX_WS_FRAME_BYTES
      ? { ok: false, code: 1009, reason: "Frame too large" }
      : { ok: true, text: message };
  }
  if (message.byteLength > MAX_WS_FRAME_BYTES) {
    return { ok: false, code: 1009, reason: "Frame too large" };
  }
  try {
    return { ok: true, text: utf8Decoder.decode(new Uint8Array(message)) };
  } catch {
    return { ok: false, code: 1007, reason: "Invalid UTF-8 frame" };
  }
}

export function handleHibernatedWsMessage(
  ctx: DurableObjectState,
  ws: WebSocket,
  message: string | ArrayBuffer,
): void {
  const sql = ctx.storage.sql;
  const tags = ctx.getTags(ws);
  const deviceId = extractDeviceIdFromWsTags(tags);
  if (deviceId === null) {
    ws.close(WS_CLOSE_UNAUTHORIZED, "unauthorized");
    return;
  }
  if (!isDeviceActiveById(sql, deviceId)) {
    ws.close(WS_CLOSE_DEVICE_REVOKED, "device_revoked");
    return;
  }
  const minFormat = readMinClientFormatVersion(sql);
  if (extractFormatVersionFromWsTags(tags) < minFormat) {
    ws.close(WS_CLOSE_UPGRADE_REQUIRED, formatUpgradeCloseReason(minFormat));
    return;
  }

  const decoded = decodeWsMessageText(message);
  if (!decoded.ok) {
    ws.close(decoded.code, decoded.reason);
    return;
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(decoded.text);
  } catch {
    ws.close(1008, "Malformed JSON frame");
    return;
  }
  const parsedFrame = safeParseWsClientFrame(parsedJson);
  if (!parsedFrame.success) {
    ws.close(1008, "Unsupported WebSocket frame");
    return;
  }
  if (parsedFrame.value.type === "ping") {
    const pong: WsServerPongFrame = { type: "pong", vaultSeq: readLastVaultSeq(sql) };
    ws.send(JSON.stringify(pong));
  }
}

export function handleHibernatedWsClose(ws: WebSocket, code: number, reason: string): void {
  const safeCode = code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000;
  try {
    ws.close(safeCode, reason.slice(0, 120));
  } catch {
    // Socket may already be closed.
  }
}
