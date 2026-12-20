import * as v from "valibot";
import { IsoTimestampSchema, OpaqueIdSchema } from "./enrollment.js";
import { formatValidationIssues, type ProtocolParseResult } from "./errors.js";
import { type WireRevisionRecord, WireRevisionRecordSchema } from "./sync.js";

export const DEFAULT_RETENTION_DAYS = 30 as const;
export const MAX_RETENTION_DAYS = 3_650 as const;
export const DEFAULT_HISTORY_REVISIONS_LIMIT = 200 as const;
export const MAX_HISTORY_REVISIONS_LIMIT = 1_000 as const;
export const MAX_DELETED_FILES_LIMIT = 5_000 as const;

export interface ListFileRevisionsResponse {
  readonly fileId: string;
  readonly revisions: readonly WireRevisionRecord[];
}

export interface ListDeletedFilesResponse {
  readonly deletedFiles: readonly WireRevisionRecord[];
}

export interface RunRetentionGcRequest {
  readonly retentionDays?: number;
  readonly compactSupersededRevisions?: boolean;
}

export interface RunRetentionGcResponse {
  readonly retentionDays: number;
  readonly cutoffAt: string;
  readonly purgedRevisionCount: number;
  readonly purgedBlobCount: number;
  readonly compactedThroughSeq?: number;
}

const RetentionDaysSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(0),
  v.maxValue(MAX_RETENTION_DAYS),
);

const NonNegativeCountSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(0),
  v.maxValue(Number.MAX_SAFE_INTEGER),
);

export const ListFileRevisionsResponseSchema = v.object({
  fileId: OpaqueIdSchema("fileId"),
  revisions: v.pipe(v.array(WireRevisionRecordSchema), v.maxLength(MAX_HISTORY_REVISIONS_LIMIT)),
});

export const ListDeletedFilesResponseSchema = v.object({
  deletedFiles: v.pipe(
    v.array(
      v.pipe(
        WireRevisionRecordSchema,
        v.check((rec) => rec.op === "delete", "deletedFiles entries must have op === 'delete'"),
      ),
    ),
    v.maxLength(MAX_DELETED_FILES_LIMIT),
  ),
});

export const RunRetentionGcRequestSchema = v.object({
  retentionDays: v.optional(RetentionDaysSchema),
  compactSupersededRevisions: v.optional(v.boolean()),
});

export const RunRetentionGcResponseSchema = v.object({
  retentionDays: RetentionDaysSchema,
  cutoffAt: IsoTimestampSchema,
  purgedRevisionCount: NonNegativeCountSchema,
  purgedBlobCount: NonNegativeCountSchema,
  compactedThroughSeq: v.optional(NonNegativeCountSchema),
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

export function safeParseListFileRevisionsResponse(
  input: unknown,
): ProtocolParseResult<ListFileRevisionsResponse> {
  return toParseResult(v.safeParse(ListFileRevisionsResponseSchema, input));
}

export function parseListFileRevisionsResponse(input: unknown): ListFileRevisionsResponse {
  return parseOrThrow("ListFileRevisionsResponse", safeParseListFileRevisionsResponse(input));
}

export function safeParseListDeletedFilesResponse(
  input: unknown,
): ProtocolParseResult<ListDeletedFilesResponse> {
  return toParseResult(v.safeParse(ListDeletedFilesResponseSchema, input));
}

export function parseListDeletedFilesResponse(input: unknown): ListDeletedFilesResponse {
  return parseOrThrow("ListDeletedFilesResponse", safeParseListDeletedFilesResponse(input));
}

export function safeParseRunRetentionGcRequest(
  input: unknown,
): ProtocolParseResult<RunRetentionGcRequest> {
  const parsed = v.safeParse(RunRetentionGcRequestSchema, input);
  if (!parsed.success) {
    return { success: false, message: formatValidationIssues(parsed.issues) };
  }
  const { retentionDays, compactSupersededRevisions } = parsed.output;
  return {
    success: true,
    value: {
      ...(retentionDays !== undefined ? { retentionDays } : {}),
      ...(compactSupersededRevisions !== undefined ? { compactSupersededRevisions } : {}),
    },
  };
}

export function parseRunRetentionGcRequest(input: unknown): RunRetentionGcRequest {
  return parseOrThrow("RunRetentionGcRequest", safeParseRunRetentionGcRequest(input));
}

export function safeParseRunRetentionGcResponse(
  input: unknown,
): ProtocolParseResult<RunRetentionGcResponse> {
  const parsed = v.safeParse(RunRetentionGcResponseSchema, input);
  if (!parsed.success) {
    return { success: false, message: formatValidationIssues(parsed.issues) };
  }
  const { compactedThroughSeq, ...rest } = parsed.output;
  return {
    success: true,
    value: {
      ...rest,
      ...(compactedThroughSeq !== undefined ? { compactedThroughSeq } : {}),
    },
  };
}

export function parseRunRetentionGcResponse(input: unknown): RunRetentionGcResponse {
  return parseOrThrow("RunRetentionGcResponse", safeParseRunRetentionGcResponse(input));
}
