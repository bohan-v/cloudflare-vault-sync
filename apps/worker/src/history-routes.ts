import {
  DEFAULT_HISTORY_REVISIONS_LIMIT,
  DEFAULT_RETENTION_DAYS,
  type ListDeletedFilesResponse,
  type ListFileRevisionsResponse,
  MAX_DELETED_FILES_LIMIT,
  MAX_HISTORY_REVISIONS_LIMIT,
  MAX_RETENTION_DAYS,
} from "@ocs/protocol";
import { authenticateDeviceRequest } from "./device-auth.js";
import { errorResponse, jsonResponse } from "./http-response.js";
import { type RevisionRow, toWireRevisionRecord } from "./vault-schema.js";

const FILE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const MS_PER_DAY = 86_400_000;

function parseBoundedIntParam(
  raw: string | null,
  defaultValue: number,
  min: number,
  max: number,
): number | null {
  if (raw === null) {
    return defaultValue;
  }
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    return null;
  }
  return num;
}

export async function handleListFileRevisions(
  request: Request,
  ctx: DurableObjectState,
  fileId: string,
): Promise<Response> {
  if (!FILE_ID_RE.test(fileId)) {
    return errorResponse("bad_request", "Invalid fileId format", 400);
  }
  const auth = await authenticateDeviceRequest(request, ctx.storage.sql);
  if (!auth.ok) {
    return auth.response;
  }

  const url = new URL(request.url);
  const limit = parseBoundedIntParam(
    url.searchParams.get("limit"),
    DEFAULT_HISTORY_REVISIONS_LIMIT,
    1,
    MAX_HISTORY_REVISIONS_LIMIT,
  );
  if (limit === null) {
    return errorResponse(
      "bad_request",
      `Invalid limit query parameter (must be 1..${MAX_HISTORY_REVISIONS_LIMIT})`,
      400,
    );
  }

  const payload = ctx.storage.transactionSync((): ListFileRevisionsResponse => {
    const rows = ctx.storage.sql
      .exec<RevisionRow>(
        `SELECT vault_seq, file_id, file_rev, parent_rev, op, meta_ciphertext,
                blob_id, cipher_sha256, cipher_size, committed_by_device_id, committed_at
         FROM revisions
         WHERE file_id = ?
         ORDER BY file_rev DESC
         LIMIT ?`,
        fileId,
        limit,
      )
      .toArray();
    return {
      fileId,
      revisions: rows.map(toWireRevisionRecord),
    };
  });

  return jsonResponse(payload, 200);
}

export async function handleListDeletedFiles(
  request: Request,
  ctx: DurableObjectState,
): Promise<Response> {
  const auth = await authenticateDeviceRequest(request, ctx.storage.sql);
  if (!auth.ok) {
    return auth.response;
  }

  const url = new URL(request.url);
  const retentionDays = parseBoundedIntParam(
    url.searchParams.get("retentionDays"),
    DEFAULT_RETENTION_DAYS,
    0,
    MAX_RETENTION_DAYS,
  );
  if (retentionDays === null) {
    return errorResponse(
      "bad_request",
      `Invalid retentionDays query parameter (must be 0..${MAX_RETENTION_DAYS})`,
      400,
    );
  }

  const cutoffMs = Date.now() - retentionDays * MS_PER_DAY;
  const cutoffIso = new Date(cutoffMs).toISOString();
  const payload = ctx.storage.transactionSync((): ListDeletedFilesResponse => {
    const rows = ctx.storage.sql
      .exec<RevisionRow>(
        `SELECT r.vault_seq, r.file_id, r.file_rev, r.parent_rev, r.op, r.meta_ciphertext,
                r.blob_id, r.cipher_sha256, r.cipher_size, r.committed_by_device_id, r.committed_at
         FROM files f
         INNER JOIN revisions r ON r.file_id = f.file_id AND r.file_rev = f.head_rev
         WHERE r.op = 'delete' AND r.committed_at > ?
         ORDER BY r.vault_seq DESC
         LIMIT ?`,
        cutoffIso,
        MAX_DELETED_FILES_LIMIT,
      )
      .toArray();

    const activeTombstones = rows.filter((row) => Date.parse(row.committed_at) > cutoffMs);
    return {
      deletedFiles: activeTombstones.map(toWireRevisionRecord),
    };
  });

  return jsonResponse(payload, 200);
}
