import {
  DEFAULT_PULL_CHANGES_LIMIT,
  MAX_PULL_CHANGES_LIMIT,
  type PullChangesResponse,
  type ReconcileMode,
} from "@ocs/protocol";
import { authenticateCompatibleDevice } from "./format-routes.js";
import { errorResponse, jsonResponse } from "./http-response.js";
import {
  readCompactedThroughSeq,
  readLastVaultSeq,
  type RevisionRow,
  toWireRevisionRecord,
} from "./vault-schema.js";

function parseNonNegativeIntParam(raw: string | null, fallback: number): number | null {
  if (raw === null || raw.length === 0) {
    return fallback;
  }
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const num = Number(raw);
  return Number.isSafeInteger(num) && num >= 0 ? num : null;
}

function parseOptionalNonNegativeInt(raw: string | null): number | undefined | null {
  if (raw === null || raw.length === 0) {
    return undefined;
  }
  const parsed = parseNonNegativeIntParam(raw, 0);
  return parsed === null ? null : parsed;
}

function queryChangesRows(params: {
  readonly sql: SqlStorage;
  readonly since: number;
  readonly limit: number;
  readonly snapshotAfter: number | undefined;
  readonly compactedThroughSeq: number;
}): { readonly rows: RevisionRow[]; readonly reconcileMode: ReconcileMode } {
  const { sql, since, limit, snapshotAfter, compactedThroughSeq } = params;
  const useSnapshot = (since > 0 && since < compactedThroughSeq) || snapshotAfter !== undefined;
  if (useSnapshot) {
    const afterSeq = snapshotAfter ?? 0;
    const rows = sql
      .exec<RevisionRow>(
        `SELECT r.vault_seq, r.file_id, r.file_rev, r.parent_rev, r.op, r.meta_ciphertext,
                r.blob_id, r.cipher_sha256, r.cipher_size, r.committed_by_device_id, r.committed_at
         FROM files f
         INNER JOIN revisions r ON r.file_id = f.file_id AND r.file_rev = f.head_rev
         WHERE r.vault_seq > ?
         ORDER BY r.vault_seq ASC
         LIMIT ?`,
        afterSeq,
        limit + 1,
      )
      .toArray();
    return { rows, reconcileMode: "head_snapshot" };
  }
  const rows = sql
    .exec<RevisionRow>(
      `SELECT vault_seq, file_id, file_rev, parent_rev, op, meta_ciphertext,
              blob_id, cipher_sha256, cipher_size, committed_by_device_id, committed_at
       FROM revisions WHERE vault_seq > ? ORDER BY vault_seq ASC LIMIT ?`,
      since,
      limit + 1,
    )
    .toArray();
  return { rows, reconcileMode: "delta" };
}

export async function handlePullChanges(
  request: Request,
  ctx: DurableObjectState,
): Promise<Response> {
  const auth = await authenticateCompatibleDevice(request, ctx.storage.sql);
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const since = parseNonNegativeIntParam(url.searchParams.get("since"), 0);
  const limit = parseNonNegativeIntParam(url.searchParams.get("limit"), DEFAULT_PULL_CHANGES_LIMIT);
  const snapshotAfter = parseOptionalNonNegativeInt(url.searchParams.get("snapshotAfter"));
  if (
    since === null ||
    limit === null ||
    limit < 1 ||
    limit > MAX_PULL_CHANGES_LIMIT ||
    snapshotAfter === null
  ) {
    return errorResponse(
      "bad_request",
      `Invalid since or limit query parameter (limit must be 1..${MAX_PULL_CHANGES_LIMIT})`,
      400,
    );
  }

  const payload = ctx.storage.transactionSync((): PullChangesResponse => {
    const sql = ctx.storage.sql;
    const vaultSeq = readLastVaultSeq(sql);
    const compactedThroughSeq = readCompactedThroughSeq(sql);
    const { rows, reconcileMode } = queryChangesRows({
      sql,
      since,
      limit,
      snapshotAfter,
      compactedThroughSeq,
    });
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    return {
      vaultSeq,
      compactedThroughSeq,
      reconcileMode,
      changes: pageRows.map(toWireRevisionRecord),
      hasMore,
    };
  });
  return jsonResponse(payload, 200);
}
