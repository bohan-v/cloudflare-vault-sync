import { SyncApiError } from "../enrollment-client.js";

export const DEFAULT_RETRY_BASE_DELAY_MS = 1_000 as const;
export const DEFAULT_RETRY_MAX_DELAY_MS = 60_000 as const;
export const DEFAULT_RETRY_JITTER_RATIO = 0.2 as const;

export type FailureCategory =
  "offline" | "rate_limited" | "server_error" | "revoked" | "upgrade_required" | "fatal";

export interface ClassifiedSyncError {
  readonly category: FailureCategory;
  readonly retryable: boolean;
  readonly isOffline: boolean;
  readonly status?: number;
  readonly requiredClientFormatVersion?: number;
  readonly message: string;
}

export interface RetryBackoffOptions {
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly jitterRatio?: number;
  readonly random?: () => number;
}

const NETWORK_ERROR_PATTERNS: readonly RegExp[] = [
  /fetch failed/i,
  /failed to fetch/i,
  /network\s*error/i,
  /econnrefused/i,
  /econnreset/i,
  /enotfound/i,
  /etimedout/i,
  /ehostunreach/i,
  /enetunreach/i,
  /socket hang up/i,
  /offline/i,
];

function isAbortException(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

function looksLikeNetworkFailure(error: unknown): boolean {
  if (isAbortException(error)) {
    return false;
  }
  if (error instanceof TypeError) {
    return true;
  }
  if (!(error instanceof Error)) {
    return false;
  }
  return NETWORK_ERROR_PATTERNS.some((re) => re.test(error.message));
}

function classifyNonRetryableAuthOrFormat(error: SyncApiError): ClassifiedSyncError | null {
  const statusPatch = error.status !== undefined ? { status: error.status } : {};
  if (error.isRevoked) {
    return {
      category: "revoked",
      retryable: false,
      isOffline: false,
      message: error.message,
      ...statusPatch,
    };
  }
  if (error.isUpgradeRequired) {
    return {
      category: "upgrade_required",
      retryable: false,
      isOffline: false,
      message: error.message,
      ...statusPatch,
      ...(error.minClientFormatVersion !== undefined
        ? { requiredClientFormatVersion: error.minClientFormatVersion }
        : {}),
    };
  }
  return null;
}

function classifyApiError(error: SyncApiError): ClassifiedSyncError {
  const special = classifyNonRetryableAuthOrFormat(error);
  if (special !== null) return special;
  const statusPatch = error.status !== undefined ? { status: error.status } : {};
  if (error.status === undefined && error.retryable) {
    return { category: "offline", retryable: true, isOffline: true, message: error.message };
  }
  if (error.status === 429) {
    return {
      category: "rate_limited",
      retryable: true,
      isOffline: false,
      status: 429,
      message: error.message,
    };
  }
  if ((error.status !== undefined && error.status >= 500) || error.retryable) {
    return {
      category: "server_error",
      retryable: true,
      isOffline: false,
      message: error.message,
      ...statusPatch,
    };
  }
  return {
    category: "fatal",
    retryable: false,
    isOffline: false,
    message: error.message,
    ...statusPatch,
  };
}

export function classifySyncError(error: unknown): ClassifiedSyncError {
  if (error instanceof SyncApiError) {
    return classifyApiError(error);
  }
  const message = error instanceof Error ? error.message : "Sync failed";
  if (looksLikeNetworkFailure(error)) {
    return {
      category: "offline",
      retryable: true,
      isOffline: true,
      message,
    };
  }
  return {
    category: "fatal",
    retryable: false,
    isOffline: false,
    message,
  };
}

export function computeRetryDelayMs(
  attemptCount: number,
  options: RetryBackoffOptions = {},
): number {
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
  const jitterRatio = options.jitterRatio ?? DEFAULT_RETRY_JITTER_RATIO;
  const random = options.random ?? Math.random;

  if (baseDelayMs <= 0 || maxDelayMs <= 0) {
    return 0;
  }
  const clampedAttempt = Math.max(0, Math.min(10, Math.floor(attemptCount)));
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** clampedAttempt);
  const clampedJitter = Math.max(0, Math.min(1, jitterRatio));
  const factor = 1 + (random() * 2 - 1) * clampedJitter;
  const delayed = Math.round(exponential * factor);
  return Math.max(0, Math.min(maxDelayMs, delayed));
}
