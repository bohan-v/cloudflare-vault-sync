import { VaultPathPolicyError, validateVaultPath } from "../path-policy.js";

export interface SelectiveCheckoutPolicy {
  readonly includedPrefixes?: readonly string[];
  readonly excludedPrefixes?: readonly string[];
}

export interface NormalizedSelectiveCheckoutPolicy {
  readonly includedPrefixes: readonly string[];
  readonly excludedPrefixes: readonly string[];
}

export interface UpdateSelectiveCheckoutOptions {
  readonly pruneUnselectedLocalFiles?: boolean;
}

export function normalizeCheckoutPrefix(rawPrefix: string): string | null {
  if (typeof rawPrefix !== "string") {
    throw new VaultPathPolicyError("empty_path", "Checkout prefix must be a string");
  }
  const stripped = rawPrefix
    .trim()
    .normalize("NFC")
    .replace(/^\/+|\/+$/g, "");
  if (stripped.length === 0) {
    return null;
  }
  const validated = validateVaultPath(stripped);
  if (!validated.valid) {
    throw new VaultPathPolicyError(validated.reason, validated.message);
  }
  if (validated.excluded) {
    throw new VaultPathPolicyError(
      "excluded_path",
      `Checkout prefix "${validated.normalizedPath}" targets a system-excluded directory`,
    );
  }
  return validated.normalizedPath;
}

function normalizePrefixList(rawList: readonly string[] | undefined): string[] {
  if (!rawList || rawList.length === 0) {
    return [];
  }
  const unique = new Set<string>();
  for (const raw of rawList) {
    const clean = normalizeCheckoutPrefix(raw);
    if (clean !== null) {
      unique.add(clean);
    }
  }
  return [...unique].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function normalizeSelectiveCheckoutPolicy(
  policy?: SelectiveCheckoutPolicy,
): NormalizedSelectiveCheckoutPolicy {
  if (!policy) {
    return { includedPrefixes: [], excludedPrefixes: [] };
  }
  return {
    includedPrefixes: normalizePrefixList(policy.includedPrefixes),
    excludedPrefixes: normalizePrefixList(policy.excludedPrefixes),
  };
}

export function hasSelectiveCheckoutRestrictions(policy?: SelectiveCheckoutPolicy): boolean {
  if (!policy) return false;
  const normalized = normalizeSelectiveCheckoutPolicy(policy);
  return normalized.includedPrefixes.length > 0 || normalized.excludedPrefixes.length > 0;
}

export function matchesCheckoutPrefix(normalizedPath: string, normalizedPrefix: string): boolean {
  return normalizedPath === normalizedPrefix || normalizedPath.startsWith(`${normalizedPrefix}/`);
}

export function isPathSelectedByPolicy(
  rawOrNormalizedPath: string,
  policy?: SelectiveCheckoutPolicy,
): boolean {
  if (!policy) return true;
  const normalized = normalizeSelectiveCheckoutPolicy(policy);
  if (normalized.includedPrefixes.length === 0 && normalized.excludedPrefixes.length === 0) {
    return true;
  }
  const target = rawOrNormalizedPath.normalize("NFC").replace(/^\/+|\/+$/g, "");
  for (const excluded of normalized.excludedPrefixes) {
    if (matchesCheckoutPrefix(target, excluded)) {
      return false;
    }
  }
  if (normalized.includedPrefixes.length === 0) {
    return true;
  }
  for (const included of normalized.includedPrefixes) {
    if (matchesCheckoutPrefix(target, included)) {
      return true;
    }
  }
  return false;
}
