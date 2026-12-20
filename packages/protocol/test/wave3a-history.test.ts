import {
  DEFAULT_HISTORY_REVISIONS_LIMIT,
  DEFAULT_RETENTION_DAYS,
  parseListDeletedFilesResponse,
  parseListFileRevisionsResponse,
  parseRunRetentionGcRequest,
  parseRunRetentionGcResponse,
  safeParseListDeletedFilesResponse,
  safeParseRunRetentionGcRequest,
} from "@ocs/protocol";
import { describe, expect, it } from "vitest";

const SAMPLE_META_CIPHERTEXT = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyAhIiMk";
const SAMPLE_SHA = "a".repeat(64);

describe("@ocs/protocol Wave 3A history, soft-delete & retention GC contracts", () => {
  it("validates ListFileRevisionsResponse and ListDeletedFilesResponse wire payloads", () => {
    expect(DEFAULT_RETENTION_DAYS).toBe(30);
    expect(DEFAULT_HISTORY_REVISIONS_LIMIT).toBe(200);

    const upsertRev = {
      vaultSeq: 1,
      fileId: "file_1",
      fileRev: 1,
      parentRev: 0,
      op: "upsert" as const,
      metaCiphertext: SAMPLE_META_CIPHERTEXT,
      blobId: SAMPLE_SHA,
      cipherSha256: SAMPLE_SHA,
      cipherSize: 128,
      committedByDeviceId: "dev_a",
      committedAt: "2026-04-18T10:00:00.000Z",
    };
    const deleteRev = {
      vaultSeq: 2,
      fileId: "file_1",
      fileRev: 2,
      parentRev: 1,
      op: "delete" as const,
      metaCiphertext: SAMPLE_META_CIPHERTEXT,
      blobId: null,
      cipherSha256: null,
      cipherSize: null,
      committedByDeviceId: "dev_a",
      committedAt: "2026-04-18T11:00:00.000Z",
    };

    const parsedHistory = parseListFileRevisionsResponse({
      fileId: "file_1",
      revisions: [deleteRev, upsertRev],
    });
    expect(parsedHistory.revisions).toHaveLength(2);

    const parsedDeleted = parseListDeletedFilesResponse({
      deletedFiles: [deleteRev],
    });
    expect(parsedDeleted.deletedFiles).toHaveLength(1);

    // Rejects non-delete records inside deletedFiles
    const invalidDeleted = safeParseListDeletedFilesResponse({
      deletedFiles: [upsertRev],
    });
    expect(invalidDeleted.success).toBe(false);
  });

  it("validates RunRetentionGcRequest and RunRetentionGcResponse bounds", () => {
    expect(parseRunRetentionGcRequest({})).toEqual({});
    expect(parseRunRetentionGcRequest({ retentionDays: 0 })).toEqual({ retentionDays: 0 });
    expect(parseRunRetentionGcRequest({ retentionDays: 30 })).toEqual({ retentionDays: 30 });

    expect(safeParseRunRetentionGcRequest({ retentionDays: -1 }).success).toBe(false);
    expect(safeParseRunRetentionGcRequest({ retentionDays: 99999 }).success).toBe(false);

    const gcRes = parseRunRetentionGcResponse({
      retentionDays: 30,
      cutoffAt: "2026-03-19T12:00:00.000Z",
      purgedRevisionCount: 4,
      purgedBlobCount: 2,
    });
    expect(gcRes.purgedRevisionCount).toBe(4);
    expect(gcRes.purgedBlobCount).toBe(2);
  });
});
