import { describe, expect, it } from "vitest";
import {
  DEFAULT_HANDSHAKE_CAPABILITIES,
  parseBlobStoredResponse,
  parseCommitRevisionRequest,
  parseCommitRevisionResponse,
  parseCreatePairingCodeRequest,
  parseCreatePairingCodeResponse,
  parseIssueWsTicketResponse,
  parseListDevicesResponse,
  parsePairDeviceRequest,
  parsePairDeviceResponse,
  parsePullChangesResponse,
  parseRevokeDeviceRequest,
  parseRevokeDeviceResponse,
  parseWireRevisionRecord,
  parseWsClientFrame,
  parseWsServerFrame,
  safeParseCommitRevisionRequest,
  safeParsePairDeviceResponse,
  safeParseWireRevisionRecord,
  safeParseWsServerFrame,
  WS_CLOSE_DEVICE_REVOKED,
  WS_CLOSE_UNAUTHORIZED,
} from "../src/index.js";

const SAMPLE_SHA256 = "a".repeat(64);
const SAMPLE_TS = "2026-04-17T12:00:00.000Z";
const SAMPLE_CIPHERTEXT = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA";

describe("@ocs/protocol Wave 2A contracts", () => {
  it("advertises whole-file-r2-v1, ws-hibernation-v1, and selective-checkout-v1 alongside e2ee-v1", () => {
    expect(DEFAULT_HANDSHAKE_CAPABILITIES).toEqual([
      "e2ee-v1",
      "whole-file-r2-v1",
      "ws-hibernation-v1",
      "selective-checkout-v1",
    ]);
  });

  it("validates device enrollment, listing, and revocation schemas", () => {
    expect(parseCreatePairingCodeRequest({})).toEqual({});
    expect(parseCreatePairingCodeRequest({ ttlSeconds: 300 })).toEqual({ ttlSeconds: 300 });
    expect(() => parseCreatePairingCodeRequest({ ttlSeconds: 5 })).toThrow();

    const codeRes = parseCreatePairingCodeResponse({
      pairingCode: "ocs_pair_abcdefghijklmnop",
      expiresAt: SAMPLE_TS,
    });
    expect(codeRes.pairingCode).toBe("ocs_pair_abcdefghijklmnop");

    const pairReq = parsePairDeviceRequest({
      pairingCode: codeRes.pairingCode,
      deviceLabel: "MacBook Pro",
      platform: "macos",
    });
    expect(pairReq.platform).toBe("macos");

    const pairRes = parsePairDeviceResponse({
      vaultId: "vault-01",
      deviceId: "dev_1234567890abcdef",
      deviceToken: "ocs_dev_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456",
    });
    expect(pairRes.deviceToken.startsWith("ocs_dev_")).toBe(true);

    // Rejects tokens missing ocs_dev_ prefix
    expect(
      safeParsePairDeviceResponse({
        vaultId: "vault-01",
        deviceId: "dev_1234567890abcdef",
        deviceToken: "raw_token_without_prefix_1234567890",
      }).success,
    ).toBe(false);

    const listRes = parseListDevicesResponse({
      devices: [
        {
          deviceId: "dev_1",
          deviceLabel: "Mac",
          platform: "macos",
          createdAt: SAMPLE_TS,
          revokedAt: null,
        },
        {
          deviceId: "dev_2",
          deviceLabel: "Linux",
          platform: "linux",
          createdAt: SAMPLE_TS,
          revokedAt: SAMPLE_TS,
        },
      ],
    });
    expect(listRes.devices).toHaveLength(2);

    expect(parseRevokeDeviceRequest({ deviceId: "dev_2" })).toEqual({ deviceId: "dev_2" });
    expect(parseRevokeDeviceResponse({ deviceId: "dev_2", revokedAt: SAMPLE_TS })).toEqual({
      deviceId: "dev_2",
      revokedAt: SAMPLE_TS,
    });
  });

  it("validates blob upload, revision commit discriminated outcomes, and zero-knowledge pull schemas", () => {
    expect(
      parseBlobStoredResponse({
        blobId: SAMPLE_SHA256,
        cipherSha256: SAMPLE_SHA256,
        cipherSize: 512,
        alreadyExisted: false,
      }),
    ).toEqual({
      blobId: SAMPLE_SHA256,
      cipherSha256: SAMPLE_SHA256,
      cipherSize: 512,
      alreadyExisted: false,
    });

    const upsertReq = parseCommitRevisionRequest({
      idempotencyKey: "idem_001",
      fileId: "file_001",
      expectedBaseRev: 0,
      op: "upsert",
      metaCiphertext: SAMPLE_CIPHERTEXT,
      blobId: SAMPLE_SHA256,
      cipherSha256: SAMPLE_SHA256,
      cipherSize: 512,
    });
    expect(upsertReq.op).toBe("upsert");

    const deleteReq = parseCommitRevisionRequest({
      idempotencyKey: "idem_002",
      fileId: "file_001",
      expectedBaseRev: 1,
      op: "delete",
      metaCiphertext: SAMPLE_CIPHERTEXT,
      blobId: null,
      cipherSha256: null,
      cipherSize: null,
    });
    expect(deleteReq.op).toBe("delete");

    // Rejects upsert with null blob fields and delete with non-null blob fields
    expect(safeParseCommitRevisionRequest({ ...upsertReq, blobId: null }).success).toBe(false);
    expect(safeParseCommitRevisionRequest({ ...deleteReq, cipherSize: 10 }).success).toBe(false);

    const headRecord = parseWireRevisionRecord({
      vaultSeq: 1,
      fileId: "file_001",
      fileRev: 1,
      parentRev: 0,
      op: "upsert",
      metaCiphertext: SAMPLE_CIPHERTEXT,
      blobId: SAMPLE_SHA256,
      cipherSha256: SAMPLE_SHA256,
      cipherSize: 512,
      committedByDeviceId: "dev_1",
      committedAt: SAMPLE_TS,
    });

    // Rejects inconsistent parentRev
    expect(safeParseWireRevisionRecord({ ...headRecord, parentRev: 5 }).success).toBe(false);

    expect(
      parseCommitRevisionResponse({
        outcome: "committed",
        vaultSeq: 1,
        fileId: "file_001",
        fileRev: 1,
        committedAt: SAMPLE_TS,
        replayed: false,
      }).outcome,
    ).toBe("committed");

    expect(
      parseCommitRevisionResponse({
        outcome: "conflict",
        currentFileRev: 1,
        headRevision: headRecord,
      }),
    ).toEqual({
      outcome: "conflict",
      currentFileRev: 1,
      headRevision: headRecord,
    });

    expect(
      parsePullChangesResponse({
        vaultSeq: 1,
        changes: [headRecord],
        hasMore: false,
      }),
    ).toEqual({
      vaultSeq: 1,
      changes: [headRecord],
      hasMore: false,
    });
  });

  it("validates WebSocket tickets, frames, and close code constants", () => {
    expect(WS_CLOSE_UNAUTHORIZED).toBe(4401);
    expect(WS_CLOSE_DEVICE_REVOKED).toBe(4403);

    expect(
      parseIssueWsTicketResponse({
        ticket: "ocs_wst_1234567890abcdefghijklmnop",
        expiresAt: SAMPLE_TS,
      }).ticket,
    ).toBe("ocs_wst_1234567890abcdefghijklmnop");

    expect(parseWsClientFrame({ type: "ping" })).toEqual({ type: "ping" });
    expect(parseWsServerFrame({ type: "vault_changed", vaultId: "vault-1", vaultSeq: 9 })).toEqual({
      type: "vault_changed",
      vaultId: "vault-1",
      vaultSeq: 9,
    });
    expect(parseWsServerFrame({ type: "pong", vaultSeq: 9 })).toEqual({
      type: "pong",
      vaultSeq: 9,
    });
    expect(safeParseWsServerFrame({ type: "unknown" }).success).toBe(false);
  });
});
