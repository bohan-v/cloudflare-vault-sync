import {
  isPathSelectedByPolicy,
  type SelectiveCheckoutPolicy,
} from "./checkout/selective-checkout.js";
import { sha256Hex } from "./crypto/hash.js";
import { detectCaseCollisions, validateVaultPath } from "./path-policy.js";
import type { TrackedFileState, VaultStorage } from "./ports.js";
import type { SyncConflict } from "./sync-pull-inspection.js";

export interface LocalCandidate {
  readonly rawPath: string;
  readonly normalizedPath: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly plainSha256: string;
  readonly mtime: number;
  readonly ctime: number;
}

export interface LocalScanPlan {
  readonly changed: readonly LocalCandidate[];
  readonly renamedFromByNewPath: ReadonlyMap<string, TrackedFileState>;
  readonly remainingMissing: readonly TrackedFileState[];
}

function collectValidLocalPaths(params: {
  readonly rawPaths: readonly string[];
  readonly trackedByPath: Readonly<Record<string, TrackedFileState>>;
  readonly conflicts: SyncConflict[];
  readonly selectiveCheckout?: SelectiveCheckoutPolicy;
  readonly customConfigDir?: string;
}): Array<{ readonly rawPath: string; readonly normalizedPath: string }> {
  const { rawPaths, trackedByPath, conflicts, selectiveCheckout, customConfigDir } = params;
  const pathOpts = customConfigDir !== undefined ? { customConfigDir } : undefined;
  const selectedRawPaths = rawPaths.filter((rawPath) => {
    const check = validateVaultPath(rawPath, pathOpts);
    return (
      !check.valid ||
      check.excluded ||
      isPathSelectedByPolicy(check.normalizedPath, selectiveCheckout)
    );
  });
  const blockedRaw = new Set<string>();
  for (const group of detectCaseCollisions(selectedRawPaths, pathOpts)) {
    const trackedRaw = group.paths.find((p) => trackedByPath[p.normalize("NFC")] !== undefined);
    for (const colliding of group.paths) {
      if (colliding !== trackedRaw) {
        blockedRaw.add(colliding);
        conflicts.push({
          path: colliding,
          reason: "case_collision",
          message: `Case-insensitive path collision among [${group.paths.join(", ")}]`,
        });
      }
    }
  }

  const valid: Array<{ readonly rawPath: string; readonly normalizedPath: string }> = [];
  for (const rawPath of selectedRawPaths) {
    if (blockedRaw.has(rawPath)) continue;
    const check = validateVaultPath(rawPath, pathOpts);
    if (!check.valid) {
      conflicts.push({ path: rawPath, reason: "invalid_local_path", message: check.message });
      continue;
    }
    if (!check.excluded && isPathSelectedByPolicy(check.normalizedPath, selectiveCheckout)) {
      valid.push({ rawPath, normalizedPath: check.normalizedPath });
    }
  }
  return valid.sort((a, b) =>
    a.normalizedPath < b.normalizedPath ? -1 : a.normalizedPath > b.normalizedPath ? 1 : 0,
  );
}

async function scanChangedCandidates(params: {
  readonly vaultStorage: VaultStorage;
  readonly validPaths: ReadonlyArray<{ readonly rawPath: string; readonly normalizedPath: string }>;
  readonly filesByPath: Record<string, TrackedFileState>;
  readonly blockedNormalizedPaths: ReadonlySet<string>;
}): Promise<{ readonly changed: LocalCandidate[]; readonly presentNormalized: Set<string> }> {
  const { vaultStorage, validPaths, filesByPath, blockedNormalizedPaths } = params;
  const presentNormalized = new Set<string>();
  const changed: LocalCandidate[] = [];

  for (const item of validPaths) {
    presentNormalized.add(item.normalizedPath);
    if (blockedNormalizedPaths.has(item.normalizedPath)) continue;
    const stat = await vaultStorage.stat(item.rawPath);
    if (stat === null) continue;
    const tracked = filesByPath[item.normalizedPath];
    if (tracked && stat.size === tracked.plainSize && stat.mtime === tracked.mtime) {
      continue;
    }
    const bytes = await vaultStorage.readBinary(item.rawPath);
    const plainSha256 = await sha256Hex(bytes);
    if (tracked && plainSha256 === tracked.plainSha256) {
      filesByPath[item.normalizedPath] = { ...tracked, mtime: stat.mtime };
      continue;
    }
    changed.push({
      rawPath: item.rawPath,
      normalizedPath: item.normalizedPath,
      bytes,
      plainSha256,
      mtime: stat.mtime,
      ctime: stat.ctime,
    });
  }
  return { changed, presentNormalized };
}

function matchRenamedTrackedFiles(params: {
  readonly missingTracked: readonly TrackedFileState[];
  readonly newCandidates: readonly LocalCandidate[];
  readonly pendingRenames: ReadonlyMap<string, string>;
}): {
  readonly renamedFromByNewPath: Map<string, TrackedFileState>;
  readonly remainingMissing: TrackedFileState[];
} {
  const { missingTracked, newCandidates, pendingRenames } = params;
  const missingByOldPath = new Map(missingTracked.map((t) => [t.path, t]));
  const renamedFromByNewPath = new Map<string, TrackedFileState>();

  for (const cand of newCandidates) {
    for (const [oldPath, newPath] of pendingRenames.entries()) {
      if (newPath === cand.normalizedPath && missingByOldPath.has(oldPath)) {
        const origin = missingByOldPath.get(oldPath);
        if (origin) {
          renamedFromByNewPath.set(cand.normalizedPath, origin);
          missingByOldPath.delete(oldPath);
          break;
        }
      }
    }
  }

  for (const cand of newCandidates) {
    if (renamedFromByNewPath.has(cand.normalizedPath)) continue;
    for (const [oldPath, origin] of missingByOldPath.entries()) {
      if (origin.plainSha256 === cand.plainSha256) {
        renamedFromByNewPath.set(cand.normalizedPath, origin);
        missingByOldPath.delete(oldPath);
        break;
      }
    }
  }
  return { renamedFromByNewPath, remainingMissing: [...missingByOldPath.values()] };
}

export async function buildOutboundScanPlan(params: {
  readonly vaultStorage: VaultStorage;
  readonly preScanTracked: readonly TrackedFileState[];
  readonly filesByPath: Record<string, TrackedFileState>;
  readonly pendingRenames: Map<string, string>;
  readonly conflicts: SyncConflict[];
  readonly blockedNormalizedPaths?: ReadonlySet<string>;
  readonly selectiveCheckout?: SelectiveCheckoutPolicy;
  readonly customConfigDir?: string;
}): Promise<LocalScanPlan> {
  const { vaultStorage, preScanTracked, filesByPath, pendingRenames } = params;
  const blockedNormalizedPaths = params.blockedNormalizedPaths ?? new Set<string>();
  const rawPaths = await vaultStorage.listFiles();
  const validPaths = collectValidLocalPaths({ ...params, rawPaths, trackedByPath: filesByPath });
  const { changed, presentNormalized } = await scanChangedCandidates({
    vaultStorage,
    validPaths,
    filesByPath,
    blockedNormalizedPaths,
  });
  const missingTracked = preScanTracked.filter(
    (t) =>
      isPathSelectedByPolicy(t.path, params.selectiveCheckout) &&
      !presentNormalized.has(t.path) &&
      !blockedNormalizedPaths.has(t.path),
  );
  const newCandidates = changed.filter((c) => filesByPath[c.normalizedPath] === undefined);
  const { renamedFromByNewPath, remainingMissing } = matchRenamedTrackedFiles({
    missingTracked,
    newCandidates,
    pendingRenames,
  });
  for (const oldPath of [...pendingRenames.keys()]) {
    if (!blockedNormalizedPaths.has(oldPath)) pendingRenames.delete(oldPath);
  }
  return { changed, renamedFromByNewPath, remainingMissing };
}
