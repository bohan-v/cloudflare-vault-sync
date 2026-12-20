import { utf8Encode } from "./crypto/bytes.js";

export const MAX_VAULT_PATH_CHARS = 1_024;
export const MAX_PATH_SEGMENT_UTF8_BYTES = 255;

export const PATH_REJECTION_REASONS = [
  "empty_path",
  "leading_slash",
  "trailing_slash",
  "empty_segment",
  "path_traversal",
  "control_character",
  "illegal_character",
  "trailing_dot_or_space",
  "reserved_device_name",
  "segment_too_long",
  "path_too_long",
] as const;

export type PathRejectionReason = (typeof PATH_REJECTION_REASONS)[number];

export type VaultPathValidationResult =
  | {
      readonly valid: true;
      readonly normalizedPath: string;
      readonly canonicalKey: string;
      readonly excluded: boolean;
    }
  | {
      readonly valid: false;
      readonly reason: PathRejectionReason;
      readonly message: string;
    };

export interface CaseCollisionGroup {
  readonly canonicalKey: string;
  readonly paths: readonly string[];
}

export class VaultPathPolicyError extends Error {
  readonly reason: PathRejectionReason | "excluded_path" | "case_collision";

  constructor(reason: PathRejectionReason | "excluded_path" | "case_collision", message: string) {
    super(message);
    this.name = "VaultPathPolicyError";
    this.reason = reason;
  }
}

const WINDOWS_ILLEGAL_CHARS_RE = /[<>:"\\|?*]/;
const WINDOWS_RESERVED_STEM_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const EXCLUDED_ROOT_DIRS = new Set([".obsidian", ".trash"]);
const EXCLUDED_FILE_NAMES = new Set([".ds_store"]);

function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isExcludedSegments(segments: readonly string[], customConfigDir?: string): boolean {
  const firstLower = segments[0]?.toLowerCase() ?? "";
  if (EXCLUDED_ROOT_DIRS.has(firstLower)) {
    return true;
  }
  if (customConfigDir) {
    const cleanConfig = customConfigDir
      .normalize("NFC")
      .replace(/^\/+|\/+$/g, "")
      .toLowerCase();
    if (cleanConfig.length > 0 && firstLower === cleanConfig) {
      return true;
    }
  }
  for (const seg of segments) {
    if (EXCLUDED_FILE_NAMES.has(seg.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function validateSingleSegment(segment: string): VaultPathValidationResult | null {
  if (segment.length === 0) {
    return { valid: false, reason: "empty_segment", message: "Path must not contain '//'" };
  }
  if (segment === "." || segment === "..") {
    return { valid: false, reason: "path_traversal", message: "Relative '.' or '..' is forbidden" };
  }
  if (segment.endsWith(".") || segment.endsWith(" ")) {
    return {
      valid: false,
      reason: "trailing_dot_or_space",
      message: `Segment "${segment}" must not end with a dot or space`,
    };
  }
  const stem = segment.split(".")[0] ?? "";
  if (WINDOWS_RESERVED_STEM_RE.test(stem)) {
    return {
      valid: false,
      reason: "reserved_device_name",
      message: `Segment "${segment}" uses a Windows-reserved device name`,
    };
  }
  if (utf8Encode(segment).byteLength > MAX_PATH_SEGMENT_UTF8_BYTES) {
    return {
      valid: false,
      reason: "segment_too_long",
      message: `Segment "${segment}" exceeds ${MAX_PATH_SEGMENT_UTF8_BYTES} UTF-8 bytes`,
    };
  }
  return null;
}

export function canonicalCaseKey(normalizedPath: string): string {
  return normalizedPath.normalize("NFC").toLowerCase();
}

function checkTopLevelPathRules(normalizedPath: string): VaultPathValidationResult | null {
  if (normalizedPath.length > MAX_VAULT_PATH_CHARS) {
    return {
      valid: false,
      reason: "path_too_long",
      message: `Vault path exceeds ${MAX_VAULT_PATH_CHARS} characters`,
    };
  }
  if (hasControlCharacter(normalizedPath)) {
    return {
      valid: false,
      reason: "control_character",
      message: "Vault path must not contain ASCII control characters",
    };
  }
  if (WINDOWS_ILLEGAL_CHARS_RE.test(normalizedPath)) {
    return {
      valid: false,
      reason: "illegal_character",
      message: 'Vault path contains cross-platform illegal characters (<>:"\\|?*)',
    };
  }
  if (normalizedPath.startsWith("/")) {
    return { valid: false, reason: "leading_slash", message: "Vault path must be relative" };
  }
  if (normalizedPath.endsWith("/")) {
    return { valid: false, reason: "trailing_slash", message: "Vault path must not end with '/'" };
  }
  return null;
}

export function validateVaultPath(
  rawPath: string,
  options?: { readonly customConfigDir?: string },
): VaultPathValidationResult {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    return { valid: false, reason: "empty_path", message: "Vault path must not be empty" };
  }
  const normalizedPath = rawPath.normalize("NFC");
  const topErr = checkTopLevelPathRules(normalizedPath);
  if (topErr !== null) {
    return topErr;
  }

  const segments = normalizedPath.split("/");
  for (const seg of segments) {
    if (seg.length === 0) {
      return { valid: false, reason: "empty_segment", message: "Path must not contain '//'" };
    }
    if (seg === "." || seg === "..") {
      return {
        valid: false,
        reason: "path_traversal",
        message: "Relative '.' or '..' is forbidden",
      };
    }
  }
  if (isExcludedSegments(segments, options?.customConfigDir)) {
    return {
      valid: true,
      normalizedPath,
      canonicalKey: canonicalCaseKey(normalizedPath),
      excluded: true,
    };
  }
  for (const seg of segments) {
    const err = validateSingleSegment(seg);
    if (err !== null) {
      return err;
    }
  }
  return {
    valid: true,
    normalizedPath,
    canonicalKey: canonicalCaseKey(normalizedPath),
    excluded: false,
  };
}

export function isExcludedVaultPath(
  rawPath: string,
  options?: { readonly customConfigDir?: string },
): boolean {
  const result = validateVaultPath(rawPath, options);
  return result.valid && result.excluded;
}

export function normalizeVaultPath(
  rawPath: string,
  options?: { readonly customConfigDir?: string },
): string {
  const result = validateVaultPath(rawPath, options);
  if (!result.valid) {
    throw new VaultPathPolicyError(result.reason, result.message);
  }
  if (result.excluded) {
    throw new VaultPathPolicyError(
      "excluded_path",
      `Vault path "${result.normalizedPath}" is excluded from sync`,
    );
  }
  return result.normalizedPath;
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function detectCaseCollisions(
  rawPaths: readonly string[],
  options?: { readonly customConfigDir?: string },
): CaseCollisionGroup[] {
  const grouped = new Map<string, Set<string>>();
  for (const rawPath of rawPaths) {
    const validated = validateVaultPath(rawPath, options);
    if (!validated.valid || validated.excluded) {
      continue;
    }
    const bucket = grouped.get(validated.canonicalKey) ?? new Set<string>();
    bucket.add(rawPath);
    grouped.set(validated.canonicalKey, bucket);
  }

  const collisions: CaseCollisionGroup[] = [];
  for (const [canonicalKey, distinctRawPaths] of grouped.entries()) {
    if (distinctRawPaths.size > 1) {
      collisions.push({
        canonicalKey,
        paths: [...distinctRawPaths].sort(compareCodeUnits),
      });
    }
  }
  return collisions.sort((a, b) => compareCodeUnits(a.canonicalKey, b.canonicalKey));
}

export function findCaseCollisionWithExisting(
  candidateNormalizedPath: string,
  existingNormalizedPaths: Iterable<string>,
): string | null {
  const targetKey = canonicalCaseKey(candidateNormalizedPath);
  const matches: string[] = [];
  for (const existing of existingNormalizedPaths) {
    if (existing !== candidateNormalizedPath && canonicalCaseKey(existing) === targetKey) {
      matches.push(existing);
    }
  }
  if (matches.length === 0) {
    return null;
  }
  matches.sort(compareCodeUnits);
  return matches[0] ?? null;
}
