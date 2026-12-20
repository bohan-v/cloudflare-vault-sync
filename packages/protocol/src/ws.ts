import * as v from "valibot";
import { IsoTimestampSchema, VaultIdSchema } from "./enrollment.js";
import { formatValidationIssues, type ProtocolParseResult } from "./errors.js";

export const WS_CLOSE_UNAUTHORIZED = 4401 as const;
export const WS_CLOSE_DEVICE_REVOKED = 4403 as const;

export const WS_TICKET_PREFIX = "ocs_wst_" as const;
export const WS_TICKET_TTL_SECONDS = 30 as const;

export interface IssueWsTicketResponse {
  readonly ticket: string;
  readonly expiresAt: string;
}

export interface WsClientPingFrame {
  readonly type: "ping";
}

export type WsClientFrame = WsClientPingFrame;

export interface WsServerVaultChangedFrame {
  readonly type: "vault_changed";
  readonly vaultId: string;
  readonly vaultSeq: number;
}

export interface WsServerPongFrame {
  readonly type: "pong";
  readonly vaultSeq: number;
}

export type WsServerFrame = WsServerVaultChangedFrame | WsServerPongFrame;

const NonNegativeSeqSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(0),
  v.maxValue(Number.MAX_SAFE_INTEGER),
);

export const WsTicketSchema = v.pipe(
  v.string(),
  v.regex(
    /^ocs_wst_[A-Za-z0-9_-]{16,128}$/,
    "ticket must start with 'ocs_wst_' followed by 16..128 base64url characters",
  ),
);

export const IssueWsTicketResponseSchema = v.object({
  ticket: WsTicketSchema,
  expiresAt: IsoTimestampSchema,
});

export const WsClientPingFrameSchema = v.object({
  type: v.literal("ping"),
});

export const WsClientFrameSchema = v.variant("type", [WsClientPingFrameSchema]);

export const WsServerVaultChangedFrameSchema = v.object({
  type: v.literal("vault_changed"),
  vaultId: VaultIdSchema,
  vaultSeq: NonNegativeSeqSchema,
});

export const WsServerPongFrameSchema = v.object({
  type: v.literal("pong"),
  vaultSeq: NonNegativeSeqSchema,
});

export const WsServerFrameSchema = v.variant("type", [
  WsServerVaultChangedFrameSchema,
  WsServerPongFrameSchema,
]);

function toParseResult<T>(
  parsed: v.SafeParseResult<v.GenericSchema<unknown, T>>,
): ProtocolParseResult<T> {
  if (!parsed.success) {
    return { success: false, message: formatValidationIssues(parsed.issues) };
  }
  return { success: true, value: parsed.output };
}

function parseOrThrow<T>(label: string, result: ProtocolParseResult<T>): T {
  if (!result.success) {
    throw new Error(`Invalid ${label}: ${result.message}`);
  }
  return result.value;
}

export function safeParseIssueWsTicketResponse(
  input: unknown,
): ProtocolParseResult<IssueWsTicketResponse> {
  return toParseResult(v.safeParse(IssueWsTicketResponseSchema, input));
}

export function parseIssueWsTicketResponse(input: unknown): IssueWsTicketResponse {
  return parseOrThrow("IssueWsTicketResponse", safeParseIssueWsTicketResponse(input));
}

export function safeParseWsClientFrame(input: unknown): ProtocolParseResult<WsClientFrame> {
  return toParseResult(v.safeParse(WsClientFrameSchema, input));
}

export function parseWsClientFrame(input: unknown): WsClientFrame {
  return parseOrThrow("WsClientFrame", safeParseWsClientFrame(input));
}

export function safeParseWsServerFrame(input: unknown): ProtocolParseResult<WsServerFrame> {
  return toParseResult(v.safeParse(WsServerFrameSchema, input));
}

export function parseWsServerFrame(input: unknown): WsServerFrame {
  return parseOrThrow("WsServerFrame", safeParseWsServerFrame(input));
}
