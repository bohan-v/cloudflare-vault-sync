import * as v from "valibot";
import { IsoTimestampSchema, OpaqueIdSchema } from "./enrollment.js";
import { formatValidationIssues, type ProtocolParseResult } from "./errors.js";
import { type ReconcileMode, ReconcileModeSchema } from "./format-policy.js";

export const MAX_BLOB_CIPHER_BYTES = 64 * 1024 * 1024;
export const MAX_PULL_CHANGES_LIMIT = 500 as const;
export const DEFAULT_PULL_CHANGES_LIMIT = 100 as const;

export const REVISION_OPS = ["upsert", "delete"] as const;
export type RevisionOp = (typeof REVISION_OPS)[number];

export interface BlobStoredResponse {
  readonly blobId: string;
  readonly cipherSha256: string;
  readonly cipherSize: number;
  readonly alreadyExisted: boolean;
}

export interface CommitRevisionRequest {
  readonly idempotencyKey: string;
  readonly fileId: string;
  readonly expectedBaseRev: number;
  readonly op: RevisionOp;
  readonly metaCiphertext: string;
  readonly blobId: string | null;
  readonly cipherSha256: string | null;
  readonly cipherSize: number | null;
}

export interface WireRevisionRecord {
  readonly vaultSeq: number;
  readonly fileId: string;
  readonly fileRev: number;
  readonly parentRev: number;
  readonly op: RevisionOp;
  readonly metaCiphertext: string;
  readonly blobId: string | null;
  readonly cipherSha256: string | null;
  readonly cipherSize: number | null;
  readonly committedByDeviceId: string;
  readonly committedAt: string;
}

export interface CommitRevisionCommittedResponse {
  readonly outcome: "committed";
  readonly vaultSeq: number;
  readonly fileId: string;
  readonly fileRev: number;
  readonly committedAt: string;
  readonly replayed: boolean;
}

export interface CommitRevisionConflictResponse {
  readonly outcome: "conflict";
  readonly currentFileRev: number;
  readonly headRevision: WireRevisionRecord;
}

export type CommitRevisionResponse =
  CommitRevisionCommittedResponse | CommitRevisionConflictResponse;

export interface PullChangesResponse {
  readonly vaultSeq: number;
  readonly changes: readonly WireRevisionRecord[];
  readonly hasMore: boolean;
  readonly compactedThroughSeq?: number;
  readonly reconcileMode?: ReconcileMode;
}

const MAX_SAFE_SEQ = Number.MAX_SAFE_INTEGER;

export const Sha256HexSchema = v.pipe(
  v.string(),
  v.regex(/^[0-9a-f]{64}$/, "Must be a 64-character lowercase SHA-256 hex digest"),
);

const NonNegativeSeqSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(0),
  v.maxValue(MAX_SAFE_SEQ),
);

const PositiveSeqSchema = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(MAX_SAFE_SEQ));

const CipherSizeSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(1),
  v.maxValue(MAX_BLOB_CIPHER_BYTES),
);

const Base64UrlCiphertextSchema = v.pipe(
  v.string(),
  v.minLength(16),
  v.maxLength(32_768),
  v.regex(/^[A-Za-z0-9_-]+$/, "metaCiphertext must be base64url-encoded"),
);

function hasConsistentBlobFields(record: {
  readonly op: RevisionOp;
  readonly blobId: string | null;
  readonly cipherSha256: string | null;
  readonly cipherSize: number | null;
}): boolean {
  if (record.op === "upsert") {
    return record.blobId !== null && record.cipherSha256 !== null && record.cipherSize !== null;
  }
  return record.blobId === null && record.cipherSha256 === null && record.cipherSize === null;
}

export const BlobStoredResponseSchema = v.object({
  blobId: OpaqueIdSchema("blobId"),
  cipherSha256: Sha256HexSchema,
  cipherSize: CipherSizeSchema,
  alreadyExisted: v.boolean(),
});

export const CommitRevisionRequestSchema = v.pipe(
  v.object({
    idempotencyKey: OpaqueIdSchema("idempotencyKey"),
    fileId: OpaqueIdSchema("fileId"),
    expectedBaseRev: NonNegativeSeqSchema,
    op: v.picklist(REVISION_OPS),
    metaCiphertext: Base64UrlCiphertextSchema,
    blobId: v.nullable(OpaqueIdSchema("blobId")),
    cipherSha256: v.nullable(Sha256HexSchema),
    cipherSize: v.nullable(CipherSizeSchema),
  }),
  v.check(
    (rec) => hasConsistentBlobFields(rec),
    "blobId, cipherSha256, and cipherSize are required for 'upsert' and must be null for 'delete'",
  ),
);

export const WireRevisionRecordSchema = v.pipe(
  v.object({
    vaultSeq: PositiveSeqSchema,
    fileId: OpaqueIdSchema("fileId"),
    fileRev: PositiveSeqSchema,
    parentRev: NonNegativeSeqSchema,
    op: v.picklist(REVISION_OPS),
    metaCiphertext: Base64UrlCiphertextSchema,
    blobId: v.nullable(OpaqueIdSchema("blobId")),
    cipherSha256: v.nullable(Sha256HexSchema),
    cipherSize: v.nullable(CipherSizeSchema),
    committedByDeviceId: OpaqueIdSchema("committedByDeviceId"),
    committedAt: IsoTimestampSchema,
  }),
  v.check(
    (rec) => hasConsistentBlobFields(rec),
    "blobId, cipherSha256, and cipherSize are required for 'upsert' and must be null for 'delete'",
  ),
  v.check((rec) => rec.parentRev === rec.fileRev - 1, "parentRev must equal fileRev - 1"),
);

export const CommitRevisionCommittedSchema = v.object({
  outcome: v.literal("committed"),
  vaultSeq: PositiveSeqSchema,
  fileId: OpaqueIdSchema("fileId"),
  fileRev: PositiveSeqSchema,
  committedAt: IsoTimestampSchema,
  replayed: v.boolean(),
});

export const CommitRevisionConflictSchema = v.object({
  outcome: v.literal("conflict"),
  currentFileRev: PositiveSeqSchema,
  headRevision: WireRevisionRecordSchema,
});

export const CommitRevisionResponseSchema = v.variant("outcome", [
  CommitRevisionCommittedSchema,
  CommitRevisionConflictSchema,
]);

export const PullChangesResponseSchema = v.object({
  vaultSeq: NonNegativeSeqSchema,
  changes: v.pipe(v.array(WireRevisionRecordSchema), v.maxLength(MAX_PULL_CHANGES_LIMIT)),
  hasMore: v.boolean(),
  compactedThroughSeq: v.optional(NonNegativeSeqSchema),
  reconcileMode: v.optional(ReconcileModeSchema),
});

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

export function safeParseBlobStoredResponse(
  input: unknown,
): ProtocolParseResult<BlobStoredResponse> {
  return toParseResult(v.safeParse(BlobStoredResponseSchema, input));
}

export function parseBlobStoredResponse(input: unknown): BlobStoredResponse {
  return parseOrThrow("BlobStoredResponse", safeParseBlobStoredResponse(input));
}

export function safeParseCommitRevisionRequest(
  input: unknown,
): ProtocolParseResult<CommitRevisionRequest> {
  return toParseResult(v.safeParse(CommitRevisionRequestSchema, input));
}

export function parseCommitRevisionRequest(input: unknown): CommitRevisionRequest {
  return parseOrThrow("CommitRevisionRequest", safeParseCommitRevisionRequest(input));
}

export function safeParseWireRevisionRecord(
  input: unknown,
): ProtocolParseResult<WireRevisionRecord> {
  return toParseResult(v.safeParse(WireRevisionRecordSchema, input));
}

export function parseWireRevisionRecord(input: unknown): WireRevisionRecord {
  return parseOrThrow("WireRevisionRecord", safeParseWireRevisionRecord(input));
}

export function safeParseCommitRevisionResponse(
  input: unknown,
): ProtocolParseResult<CommitRevisionResponse> {
  return toParseResult(v.safeParse(CommitRevisionResponseSchema, input));
}

export function parseCommitRevisionResponse(input: unknown): CommitRevisionResponse {
  return parseOrThrow("CommitRevisionResponse", safeParseCommitRevisionResponse(input));
}

export function safeParsePullChangesResponse(
  input: unknown,
): ProtocolParseResult<PullChangesResponse> {
  const parsed = v.safeParse(PullChangesResponseSchema, input);
  if (!parsed.success) {
    return { success: false, message: formatValidationIssues(parsed.issues) };
  }
  const { compactedThroughSeq, reconcileMode, ...rest } = parsed.output;
  return {
    success: true,
    value: {
      ...rest,
      ...(compactedThroughSeq !== undefined ? { compactedThroughSeq } : {}),
      ...(reconcileMode !== undefined ? { reconcileMode } : {}),
    },
  };
}

export function parsePullChangesResponse(input: unknown): PullChangesResponse {
  return parseOrThrow("PullChangesResponse", safeParsePullChangesResponse(input));
}
