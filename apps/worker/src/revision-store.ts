import type {
  CommitRevisionCommittedResponse,
  CommitRevisionConflictResponse,
  CommitRevisionRequest,
} from "@ocs/protocol";
import { authenticateDeviceRequest, isDeviceActiveById } from "./device-auth.js";
import { enforceClientFormatVersion } from "./format-routes.js";
import { errorResponse, jsonResponse } from "./http-response.js";
import type { WorkerEnv } from "./index.js";
import {
  computeRequestFingerprint,
  parseCommitRequestFromHttp,
  verifyUpsertBlobInR2,
} from "./revision-validation.js";
import {
  type FileHeadRow,
  type IdempotencyKeyRow,
  readLastVaultSeq,
  type RevisionRow,
  toWireRevisionRecord,
} from "./vault-schema.js";
import { broadcastVaultChanged } from "./ws-hub.js";

export { handlePullChanges } from "./changes-query.js";

type CommitTxResult =
  | { readonly kind: "committed"; readonly payload: CommitRevisionCommittedResponse }
  | { readonly kind: "replayed"; readonly payload: CommitRevisionCommittedResponse }
  | { readonly kind: "conflict"; readonly payload: CommitRevisionConflictResponse }
  | { readonly kind: "error"; readonly response: Response };

const INSERT_REVISION_SQL = `INSERT INTO revisions (
  vault_seq, file_id, file_rev, parent_rev, op, meta_ciphertext,
  blob_id, cipher_sha256, cipher_size, committed_by_device_id, committed_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const UPSERT_FILE_SQL = `INSERT INTO files (file_id, head_rev, head_vault_seq, updated_at)
  VALUES (?, ?, ?, ?) ON CONFLICT(file_id) DO UPDATE SET
  head_rev = excluded.head_rev, head_vault_seq = excluded.head_vault_seq, updated_at = excluded.updated_at`;

const INSERT_IDEMPOTENCY_SQL = `INSERT INTO idempotency_keys (
  device_id, idempotency_key, request_fingerprint, file_id, file_rev, vault_seq, committed_at
) VALUES (?, ?, ?, ?, ?, ?, ?)`;

const SELECT_HEAD_REVISION_SQL = `SELECT vault_seq, file_id, file_rev, parent_rev, op, meta_ciphertext,
  blob_id, cipher_sha256, cipher_size, committed_by_device_id, committed_at
  FROM revisions WHERE file_id = ? AND file_rev = ? LIMIT 1`;

function lookupIdempotencyResult(
  sql: SqlStorage,
  deviceId: string,
  idempotencyKey: string,
  fingerprint: string,
): CommitTxResult | null {
  const rows = sql
    .exec<IdempotencyKeyRow>(
      `SELECT request_fingerprint, file_id, file_rev, vault_seq, committed_at
       FROM idempotency_keys WHERE device_id = ? AND idempotency_key = ? LIMIT 1`,
      deviceId,
      idempotencyKey,
    )
    .toArray();
  const existing = rows[0];
  if (!existing) {
    return null;
  }
  if (existing.request_fingerprint !== fingerprint) {
    return {
      kind: "error",
      response: errorResponse("bad_request", "Idempotency key reused with different payload", 400),
    };
  }
  return {
    kind: "replayed",
    payload: {
      outcome: "committed",
      vaultSeq: Number(existing.vault_seq),
      fileId: existing.file_id,
      fileRev: Number(existing.file_rev),
      committedAt: existing.committed_at,
      replayed: true,
    },
  };
}

function appendRevisionRows(params: {
  readonly sql: SqlStorage;
  readonly deviceId: string;
  readonly req: CommitRevisionRequest;
  readonly fingerprint: string;
  readonly currentHeadRev: number;
}): CommitTxResult {
  const { sql, deviceId, req, fingerprint, currentHeadRev } = params;
  const nextVaultSeq = readLastVaultSeq(sql) + 1;
  const nextFileRev = currentHeadRev + 1;
  const committedAt = new Date().toISOString();

  sql.exec("UPDATE vault_meta SET last_vault_seq = ? WHERE id = 1", nextVaultSeq);
  sql.exec(
    INSERT_REVISION_SQL,
    nextVaultSeq,
    req.fileId,
    nextFileRev,
    currentHeadRev,
    req.op,
    req.metaCiphertext,
    req.blobId,
    req.cipherSha256,
    req.cipherSize,
    deviceId,
    committedAt,
  );
  sql.exec(UPSERT_FILE_SQL, req.fileId, nextFileRev, nextVaultSeq, committedAt);
  sql.exec(
    INSERT_IDEMPOTENCY_SQL,
    deviceId,
    req.idempotencyKey,
    fingerprint,
    req.fileId,
    nextFileRev,
    nextVaultSeq,
    committedAt,
  );
  return {
    kind: "committed",
    payload: {
      outcome: "committed",
      vaultSeq: nextVaultSeq,
      fileId: req.fileId,
      fileRev: nextFileRev,
      committedAt,
      replayed: false,
    },
  };
}

function executeCommitTransaction(params: {
  readonly sql: SqlStorage;
  readonly deviceId: string;
  readonly req: CommitRevisionRequest;
  readonly fingerprint: string;
}): CommitTxResult {
  const { sql, deviceId, req, fingerprint } = params;
  if (!isDeviceActiveById(sql, deviceId)) {
    return {
      kind: "error",
      response: errorResponse("device_revoked", "Device access has been revoked", 403),
    };
  }
  const idemResult = lookupIdempotencyResult(sql, deviceId, req.idempotencyKey, fingerprint);
  if (idemResult !== null) {
    return idemResult;
  }

  const fileRows = sql
    .exec<FileHeadRow>(
      "SELECT file_id, head_rev, head_vault_seq FROM files WHERE file_id = ? LIMIT 1",
      req.fileId,
    )
    .toArray();
  const currentHeadRev = fileRows[0] ? Number(fileRows[0].head_rev) : 0;

  if (currentHeadRev === 0 && req.expectedBaseRev !== 0) {
    return {
      kind: "error",
      response: errorResponse("bad_request", "expectedBaseRev must be 0 for a new file", 400),
    };
  }
  if (currentHeadRev > 0 && currentHeadRev !== req.expectedBaseRev) {
    const headRow = sql
      .exec<RevisionRow>(SELECT_HEAD_REVISION_SQL, req.fileId, currentHeadRev)
      .one();
    return {
      kind: "conflict",
      payload: {
        outcome: "conflict",
        currentFileRev: currentHeadRev,
        headRevision: toWireRevisionRecord(headRow),
      },
    };
  }
  return appendRevisionRows({ sql, deviceId, req, fingerprint, currentHeadRev });
}

export async function handleCommitRevision(
  request: Request,
  ctx: DurableObjectState,
  env: WorkerEnv,
  vaultId: string,
): Promise<Response> {
  const auth = await authenticateDeviceRequest(request, ctx.storage.sql);
  if (!auth.ok) {
    return auth.response;
  }
  const fmt = enforceClientFormatVersion(request, ctx.storage.sql);
  if (!fmt.ok) {
    return fmt.response;
  }
  const parsed = await parseCommitRequestFromHttp(request);
  if (!parsed.ok) {
    return parsed.response;
  }
  const blobErr = await verifyUpsertBlobInR2(env, vaultId, parsed.req);
  if (blobErr !== null) {
    return blobErr;
  }

  const fingerprint = computeRequestFingerprint(parsed.req);
  const txResult = ctx.storage.transactionSync(() =>
    executeCommitTransaction({
      sql: ctx.storage.sql,
      deviceId: auth.deviceId,
      req: parsed.req,
      fingerprint,
    }),
  );

  if (txResult.kind === "error") {
    return txResult.response;
  }
  if (txResult.kind === "conflict") {
    return jsonResponse(txResult.payload, 409);
  }
  if (txResult.kind === "committed") {
    broadcastVaultChanged(ctx, vaultId, txResult.payload.vaultSeq);
  }
  return jsonResponse(txResult.payload, 200);
}
