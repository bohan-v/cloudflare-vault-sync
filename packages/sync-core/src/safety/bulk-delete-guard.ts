export type BulkDeleteDirection = "inbound" | "outbound";

export interface BulkDeleteThreshold {
  readonly minFiles: number;
  readonly minFraction: number;
}

export const DEFAULT_BULK_DELETE_THRESHOLD: BulkDeleteThreshold = Object.freeze({
  minFiles: 10,
  minFraction: 0.2,
});

const MAX_SAMPLE_PATHS = 10;

export interface BulkDeletePauseInfo {
  readonly direction: BulkDeleteDirection;
  readonly count: number;
  readonly samplePaths: readonly string[];
}

export function assertValidBulkDeleteThreshold(
  threshold: BulkDeleteThreshold,
): BulkDeleteThreshold {
  if (
    typeof threshold !== "object" ||
    threshold === null ||
    !Number.isInteger(threshold.minFiles) ||
    threshold.minFiles < 1
  ) {
    throw new RangeError("BulkDeleteThreshold.minFiles must be an integer >= 1");
  }
  if (
    typeof threshold.minFraction !== "number" ||
    !Number.isFinite(threshold.minFraction) ||
    threshold.minFraction <= 0 ||
    threshold.minFraction > 1
  ) {
    throw new RangeError("BulkDeleteThreshold.minFraction must be in the range (0, 1]");
  }
  return {
    minFiles: threshold.minFiles,
    minFraction: threshold.minFraction,
  };
}

export function evaluateBulkDeleteGuard(params: {
  readonly direction: BulkDeleteDirection;
  readonly candidatePaths: readonly string[];
  readonly trackedCount: number;
  readonly threshold: BulkDeleteThreshold;
  readonly approved: boolean;
}): BulkDeletePauseInfo | null {
  const { direction, candidatePaths, trackedCount, threshold, approved } = params;
  const count = candidatePaths.length;
  if (approved || trackedCount <= 0 || count < threshold.minFiles) {
    return null;
  }
  const fraction = count / trackedCount;
  if (fraction + 1e-12 < threshold.minFraction) {
    return null;
  }
  const samplePaths = [...candidatePaths].sort().slice(0, MAX_SAMPLE_PATHS);
  return {
    direction,
    count,
    samplePaths,
  };
}
