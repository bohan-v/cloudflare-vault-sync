import {
  DEFAULT_RETENTION_DAYS,
  type RunRetentionGcResponse,
  safeParseRunRetentionGcRequest,
} from "@ocs/protocol";
import { authorizeAdminOrDevice, parseOptionalJsonBody } from "./device-auth.js";
import { errorResponse, jsonResponse } from "./http-response.js";
import type { WorkerEnv } from "./index.js";
import { readCompactedThroughSeq } from "./vault-schema.js";

const MS_PER_DAY = 86_400_000;
const R2_DELETE_BATCH_SIZE = 500;

type FileHeadGcRow = {
  file_id: string;
  head_rev: number;
  head_op: string;
  head_committed_at: string;
};

type CandidateRevisionGcRow = {
  vault_seq: number;
  file_rev: number;
  committed_at: string;
};

function isTimestampExpired(isoTimestamp: string, cutoffMs: number): boolean {
  const parsed = Date.parse(isoTimestamp);
  return Number.isFinite(parsed) && parsed <= cutoffMs;
}

function purgeEntireExpiredDeletedFile(
  sql: SqlStorage,
  fileId: string,
): { readonly purged: number; readonly maxSeq: number } {
  const row = sql
    .exec<{ cnt: number; max_seq: number | null }>(
      "SELECT COUNT(*) AS cnt, MAX(vault_seq) AS max_seq FROM revisions WHERE file_id = ?",
      fileId,
    )
    .one();
  const count = Number(row.cnt);
  const maxSeq = row.max_seq === null ? 0 : Number(row.max_seq);
  sql.exec("DELETE FROM revisions WHERE file_id = ?", fileId);
  sql.exec("DELETE FROM idempotency_keys WHERE file_id = ?", fileId);
  sql.exec("DELETE FROM files WHERE file_id = ?", fileId);
  return { purged: count, maxSeq };
}

function findLatestUpsertRev(sql: SqlStorage, fileId: string): number | null {
  const rows = sql
    .exec<{ max_rev: number | null }>(
      "SELECT MAX(file_rev) AS max_rev FROM revisions WHERE file_id = ? AND op = 'upsert'",
      fileId,
    )
    .toArray();
  const val = rows[0]?.max_rev;
  return val === null || val === undefined ? null : Number(val);
}

function purgeExpiredNonHeadRevisions(params: {
  readonly sql: SqlStorage;
  readonly fileId: string;
  readonly headRev: number;
  readonly protectedRev: number | null;
  readonly cutoffMs: number;
}): { readonly purged: number; readonly maxSeq: number } {
  const { sql, fileId, headRev, protectedRev, cutoffMs } = params;
  const rows = sql
    .exec<CandidateRevisionGcRow>(
      "SELECT vault_seq, file_rev, committed_at FROM revisions WHERE file_id = ? AND file_rev < ?",
      fileId,
      headRev,
    )
    .toArray();

  let [purged, maxSeq] = [0, 0];
  for (const row of rows) {
    const rev = Number(row.file_rev);
    if (protectedRev !== null && rev === protectedRev) continue;
    if (!isTimestampExpired(row.committed_at, cutoffMs)) continue;
    sql.exec("DELETE FROM revisions WHERE file_id = ? AND file_rev = ?", fileId, rev);
    sql.exec("DELETE FROM idempotency_keys WHERE file_id = ? AND file_rev = ?", fileId, rev);
    purged += 1;
    maxSeq = Math.max(maxSeq, Number(row.vault_seq));
  }
  return { purged, maxSeq };
}

function readMaxSeqThroughCutoff(sql: SqlStorage, cutoffAt: string): number {
  const row = sql
    .exec<{ max_seq: number | null }>(
      "SELECT MAX(vault_seq) AS max_seq FROM revisions WHERE committed_at <= ?",
      cutoffAt,
    )
    .one();
  return row.max_seq === null ? 0 : Number(row.max_seq);
}

function pruneSingleFileHeadInSql(
  sql: SqlStorage,
  head: FileHeadGcRow,
  cutoffMs: number,
): { readonly purged: number; readonly maxSeq: number } {
  const headRev = Number(head.head_rev);
  if (head.head_op === "delete" && isTimestampExpired(head.head_committed_at, cutoffMs)) {
    return purgeEntireExpiredDeletedFile(sql, head.file_id);
  }
  const protectedRev = head.head_op === "delete" ? findLatestUpsertRev(sql, head.file_id) : null;
  return purgeExpiredNonHeadRevisions({
    sql,
    fileId: head.file_id,
    headRev,
    protectedRev,
    cutoffMs,
  });
}

function pruneExpiredRevisionsInSql(params: {
  readonly sql: SqlStorage;
  readonly cutoffMs: number;
  readonly cutoffAt: string;
  readonly compactSupersededRevisions: boolean;
}): {
  readonly purgedRevisionCount: number;
  readonly referencedBlobIds: Set<string>;
  readonly compactedThroughSeq: number;
} {
  const { sql, cutoffMs, cutoffAt, compactSupersededRevisions } = params;
  const prevCompacted = readCompactedThroughSeq(sql);
  const maxCutoffSeq = compactSupersededRevisions ? readMaxSeqThroughCutoff(sql, cutoffAt) : 0;
  const fileHeads = sql
    .exec<FileHeadGcRow>(
      `SELECT f.file_id, f.head_rev, r.op AS head_op, r.committed_at AS head_committed_at
       FROM files f
       INNER JOIN revisions r ON r.file_id = f.file_id AND r.file_rev = f.head_rev`,
    )
    .toArray();

  let [purgedRevisionCount, maxPurgedSeq] = [0, 0];
  for (const head of fileHeads) {
    const res = pruneSingleFileHeadInSql(sql, head, cutoffMs);
    purgedRevisionCount += res.purged;
    maxPurgedSeq = Math.max(maxPurgedSeq, res.maxSeq);
  }
  const compactedThroughSeq = Math.max(prevCompacted, maxPurgedSeq, maxCutoffSeq);
  if (compactedThroughSeq > prevCompacted) {
    sql.exec("UPDATE vault_meta SET compacted_through_seq = ? WHERE id = 1", compactedThroughSeq);
  }
  const blobRows = sql
    .exec<{ blob_id: string }>("SELECT DISTINCT blob_id FROM revisions WHERE blob_id IS NOT NULL")
    .toArray();
  return {
    purgedRevisionCount,
    referencedBlobIds: new Set<string>(blobRows.map((r) => r.blob_id)),
    compactedThroughSeq,
  };
}

function isBlobStillReferenced(sql: SqlStorage, blobId: string): boolean {
  const rows = sql
    .exec<{ ok: number }>("SELECT 1 AS ok FROM revisions WHERE blob_id = ? LIMIT 1", blobId)
    .toArray();
  return rows.length > 0;
}

async function sweepUnreferencedVaultBlobs(params: {
  readonly ctx: DurableObjectState;
  readonly env: WorkerEnv;
  readonly vaultId: string;
  readonly referencedBlobIds: ReadonlySet<string>;
}): Promise<number> {
  const { ctx, env, vaultId, referencedBlobIds } = params;
  const prefix = `vaults/${vaultId}/blobs/`;
  const candidateKeys: string[] = [];
  let cursor: string | undefined;

  while (true) {
    const listed = await env.BLOBS.list({ prefix, ...(cursor !== undefined ? { cursor } : {}) });
    for (const obj of listed.objects) {
      const blobId = obj.key.slice(prefix.length);
      if (blobId.length > 0 && !referencedBlobIds.has(blobId)) candidateKeys.push(obj.key);
    }
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }

  let purgedCount = 0;
  for (let i = 0; i < candidateKeys.length; i += R2_DELETE_BATCH_SIZE) {
    const slice = candidateKeys.slice(i, i + R2_DELETE_BATCH_SIZE);
    const confirmedDeleteKeys = ctx.storage.transactionSync(() =>
      slice.filter((key) => !isBlobStillReferenced(ctx.storage.sql, key.slice(prefix.length))),
    );
    if (confirmedDeleteKeys.length > 0) {
      await env.BLOBS.delete(confirmedDeleteKeys);
      purgedCount += confirmedDeleteKeys.length;
    }
  }
  return purgedCount;
}

export async function handleRunRetentionGc(
  request: Request,
  ctx: DurableObjectState,
  env: WorkerEnv,
  vaultId: string,
): Promise<Response> {
  const auth = await authorizeAdminOrDevice(request, ctx.storage.sql, env);
  if (!auth.ok) return auth.response;
  const parsedBody = await parseOptionalJsonBody(request);
  if (!parsedBody.ok) return parsedBody.response;
  const validated = safeParseRunRetentionGcRequest(parsedBody.json);
  if (!validated.success) {
    return errorResponse("bad_request", `Invalid retention GC request: ${validated.message}`, 400);
  }

  const retentionDays = validated.value.retentionDays ?? DEFAULT_RETENTION_DAYS;
  const compactSupersededRevisions = validated.value.compactSupersededRevisions === true;
  const cutoffMs = Date.now() - retentionDays * MS_PER_DAY;
  const cutoffAt = new Date(cutoffMs).toISOString();

  const { purgedRevisionCount, referencedBlobIds, compactedThroughSeq } =
    ctx.storage.transactionSync(() =>
      pruneExpiredRevisionsInSql({
        sql: ctx.storage.sql,
        cutoffMs,
        cutoffAt,
        compactSupersededRevisions,
      }),
    );
  const purgedBlobCount = await sweepUnreferencedVaultBlobs({
    ctx,
    env,
    vaultId,
    referencedBlobIds,
  });

  const payload: RunRetentionGcResponse = {
    retentionDays,
    cutoffAt,
    purgedRevisionCount,
    purgedBlobCount,
    compactedThroughSeq,
  };
  return jsonResponse(payload, 200);
}
