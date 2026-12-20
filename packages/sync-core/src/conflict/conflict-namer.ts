import { utf8Encode } from "../crypto/bytes.js";
import { canonicalCaseKey, MAX_PATH_SEGMENT_UTF8_BYTES } from "../path-policy.js";
import type { VaultStorage } from "../ports.js";

export const MAX_RECENT_CONFLICTS = 50 as const;

export type PreservedConflictResolution =
  "conflict_copy" | "kept_local_over_remote_delete" | "restored_remote_over_local_delete";

export interface PreservedConflictRecord {
  readonly originalPath: string;
  readonly conflictCopyPath: string | null;
  readonly fileId: string;
  readonly remoteRev: number;
  readonly resolution: PreservedConflictResolution;
  readonly occurredAt: string;
}

export function appendPreservedConflict(
  existing: readonly PreservedConflictRecord[],
  next: PreservedConflictRecord,
): PreservedConflictRecord[] {
  const combined = [...existing, next];
  if (combined.length <= MAX_RECENT_CONFLICTS) {
    return combined;
  }
  return combined.slice(combined.length - MAX_RECENT_CONFLICTS);
}

export function sanitizeConflictDeviceShort(deviceId?: string): string {
  if (!deviceId) {
    return "local";
  }
  const stripped = deviceId.startsWith("dev_") ? deviceId.slice(4) : deviceId;
  const cleaned = stripped.replace(/[^A-Za-z0-9-]/g, "").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 8) : "local";
}

export function formatConflictUtcTimestamp(epochMs: number): string {
  const safeMs = Number.isFinite(epochMs) ? epochMs : 0;
  const iso = new Date(safeMs).toISOString();
  const datePart = iso.slice(0, 10);
  const timePart = `${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  return `${datePart} ${timePart}`;
}

function splitDirAndStemExt(normalizedPath: string): {
  readonly dir: string;
  readonly stem: string;
  readonly ext: string;
} {
  const slashIdx = normalizedPath.lastIndexOf("/");
  const dir = slashIdx >= 0 ? normalizedPath.slice(0, slashIdx) : "";
  const fileName = slashIdx >= 0 ? normalizedPath.slice(slashIdx + 1) : normalizedPath;
  const dotIdx = fileName.lastIndexOf(".");
  if (dotIdx <= 0) {
    return { dir, stem: fileName, ext: "" };
  }
  return {
    dir,
    stem: fileName.slice(0, dotIdx),
    ext: fileName.slice(dotIdx),
  };
}

function clampStemToSegmentBudget(stem: string, suffixAndExt: string): string {
  const suffixBytes = utf8Encode(suffixAndExt).byteLength;
  const maxStemBytes = Math.max(1, MAX_PATH_SEGMENT_UTF8_BYTES - suffixBytes);
  if (utf8Encode(stem).byteLength <= maxStemBytes) {
    return stem;
  }
  let out = "";
  for (const ch of stem) {
    const candidate = out + ch;
    if (utf8Encode(candidate).byteLength > maxStemBytes) {
      break;
    }
    out = candidate;
  }
  const trimmed = out.replace(/[.\s]+$/g, "");
  return trimmed.length > 0 ? trimmed : "Note";
}

export function formatConflictCopyPath(params: {
  readonly originalPath: string;
  readonly epochMs: number;
  readonly deviceId?: string;
  readonly sequence?: number;
}): string {
  const normalized = params.originalPath.normalize("NFC");
  const { dir, stem, ext } = splitDirAndStemExt(normalized);
  const timestamp = formatConflictUtcTimestamp(params.epochMs);
  const deviceShort = sanitizeConflictDeviceShort(params.deviceId);
  const seq = params.sequence ?? 1;
  const seqSuffix = seq <= 1 ? "" : `-${seq}`;
  const suffixAndExt = ` (Conflict ${timestamp} ${deviceShort})${seqSuffix}${ext}`;
  const safeStem = clampStemToSegmentBudget(stem, suffixAndExt);
  const fileName = `${safeStem}${suffixAndExt}`;
  return dir.length > 0 ? `${dir}/${fileName}` : fileName;
}

export async function resolveUniqueConflictCopyPath(params: {
  readonly vaultStorage: VaultStorage;
  readonly originalPath: string;
  readonly epochMs: number;
  readonly deviceId?: string;
  readonly existingPaths?: Iterable<string>;
}): Promise<string> {
  const reservedKeys = new Set<string>();
  if (params.existingPaths) {
    for (const p of params.existingPaths) {
      reservedKeys.add(canonicalCaseKey(p));
    }
  }
  for (let seq = 1; seq <= 10_000; seq += 1) {
    const candidate = formatConflictCopyPath({
      originalPath: params.originalPath,
      epochMs: params.epochMs,
      ...(params.deviceId !== undefined ? { deviceId: params.deviceId } : {}),
      sequence: seq,
    });
    if (reservedKeys.has(canonicalCaseKey(candidate))) {
      continue;
    }
    const stat = await params.vaultStorage.stat(candidate);
    if (stat === null) {
      return candidate;
    }
  }
  throw new Error(`Unable to allocate conflict copy path for "${params.originalPath}"`);
}
