import {
  DEFAULT_PULL_CHANGES_LIMIT,
  MAX_PULL_CHANGES_LIMIT,
  type PullChangesResponse,
} from "@ocs/protocol";
import { authenticateDeviceRequest } from "./device-auth.js";
import { errorResponse, jsonResponse } from "./http-response.js";
import { readLastVaultSeq, type RevisionRow, toWireRevisionRecord } from "./vault-schema.js";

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

export async function handlePullChanges(
  request: Request,
  ctx: DurableObjectState,
): Promise<Response> {
  const auth = await authenticateDeviceRequest(request, ctx.storage.sql);
  if (!auth.ok) {
    return auth.response;
  }

  const url = new URL(request.url);
  const since = parseNonNegativeIntParam(url.searchParams.get("since"), 0);
  const limit = parseNonNegativeIntParam(url.searchParams.get("limit"), DEFAULT_PULL_CHANGES_LIMIT);
  if (since === null || limit === null || limit < 1 || limit > MAX_PULL_CHANGES_LIMIT) {
    return errorResponse(
      "bad_request",
      `Invalid since or limit query parameter (limit must be 1..${MAX_PULL_CHANGES_LIMIT})`,
      400,
    );
  }

  const payload = ctx.storage.transactionSync((): PullChangesResponse => {
    const sql = ctx.storage.sql;
    const vaultSeq = readLastVaultSeq(sql);
    const rows = sql
      .exec<RevisionRow>(
        `SELECT vault_seq, file_id, file_rev, parent_rev, op, meta_ciphertext,
                blob_id, cipher_sha256, cipher_size, committed_by_device_id, committed_at
         FROM revisions WHERE vault_seq > ? ORDER BY vault_seq ASC LIMIT ?`,
        since,
        limit + 1,
      )
      .toArray();
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    return { vaultSeq, changes: pageRows.map(toWireRevisionRecord), hasMore };
  });

  return jsonResponse(payload, 200);
}
