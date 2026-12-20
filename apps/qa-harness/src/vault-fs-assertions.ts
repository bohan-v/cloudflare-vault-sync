import { access, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { sha256Hex, utf8Decode, utf8Encode } from "@ocs/sync-core";
import { sleepMs } from "./process-exec.js";
import {
  assertPathDisjointFromPersonalPaths,
  canonicalizeTargetPath,
  isStrictSubpath,
  type SafetyFenceContext,
  SafetyFenceViolationError,
} from "./safety-fence.js";

export interface WaitForVaultFileOptions extends SafetyFenceContext {
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
}

export function parseContainedRelativeSegments(relativePath: string): readonly string[] {
  if (relativePath.length === 0 || path.isAbsolute(relativePath)) {
    throw new RangeError(`Vault relativePath must be a non-empty relative path: "${relativePath}"`);
  }
  const segments = relativePath.split("/");
  if (segments.some((s) => s.length === 0 || s === "." || s === "..")) {
    throw new RangeError(`Invalid relative vault path segments in "${relativePath}"`);
  }
  return segments;
}

async function assertSafeHostVaultRoot(
  vaultDir: string,
  context: SafetyFenceContext = {},
): Promise<string> {
  const canonicalVault = await canonicalizeTargetPath(vaultDir);
  await assertPathDisjointFromPersonalPaths(canonicalVault, context);
  return canonicalVault;
}

async function resolveSafeHostVaultPath(
  vaultDir: string,
  relativePath: string,
  context: SafetyFenceContext = {},
): Promise<string> {
  const segments = parseContainedRelativeSegments(relativePath);
  const canonicalVault = await assertSafeHostVaultRoot(vaultDir, context);
  const rawJoined = path.join(canonicalVault, ...segments);
  const canonicalTarget = await canonicalizeTargetPath(rawJoined);
  if (!isStrictSubpath(canonicalVault, canonicalTarget)) {
    throw new SafetyFenceViolationError(
      `Host vault path "${canonicalTarget}" escaped vault root "${canonicalVault}"`,
      canonicalTarget,
    );
  }
  await assertPathDisjointFromPersonalPaths(canonicalTarget, context);
  return rawJoined;
}

export function isExcludedRelativePath(relPosixPath: string, includeHidden = false): boolean {
  if (includeHidden) return false;
  const parts = relPosixPath.split("/");
  const root = parts[0]?.toLowerCase() ?? "";
  if (root === ".obsidian" || root === ".trash") return true;
  return parts.some((seg) => seg.toLowerCase() === ".ds_store");
}

export async function sha256HexOfBytes(bytes: Uint8Array): Promise<string> {
  return sha256Hex(bytes);
}

export async function writeHostVaultFile(
  vaultDir: string,
  relativePath: string,
  content: string | Uint8Array,
  context: SafetyFenceContext = {},
): Promise<string> {
  const fullPath = await resolveSafeHostVaultPath(vaultDir, relativePath, context);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, typeof content === "string" ? utf8Encode(content) : content);
  return fullPath;
}

export async function readHostVaultBytes(
  vaultDir: string,
  relativePath: string,
  context: SafetyFenceContext = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const buf = await readFile(await resolveSafeHostVaultPath(vaultDir, relativePath, context));
  const out = new Uint8Array(buf.byteLength);
  out.set(buf);
  return out;
}

export async function readHostVaultText(
  vaultDir: string,
  relativePath: string,
  context: SafetyFenceContext = {},
): Promise<string> {
  return utf8Decode(await readHostVaultBytes(vaultDir, relativePath, context));
}

export async function doesHostVaultFileExist(
  vaultDir: string,
  relativePath: string,
  context: SafetyFenceContext = {},
): Promise<boolean> {
  const fullPath = await resolveSafeHostVaultPath(vaultDir, relativePath, context);
  return access(fullPath).then(
    () => true,
    () => false,
  );
}

export async function removeHostVaultFile(
  vaultDir: string,
  relativePath: string,
  context: SafetyFenceContext = {},
): Promise<void> {
  await rm(await resolveSafeHostVaultPath(vaultDir, relativePath, context), { force: true });
}

export async function renameHostVaultFile(
  vaultDir: string,
  oldRelativePath: string,
  newRelativePath: string,
  context: SafetyFenceContext = {},
): Promise<void> {
  const fromPath = await resolveSafeHostVaultPath(vaultDir, oldRelativePath, context);
  const toPath = await resolveSafeHostVaultPath(vaultDir, newRelativePath, context);
  await mkdir(path.dirname(toPath), { recursive: true });
  await rename(fromPath, toPath);
}

export async function clearHostVaultUserFiles(
  vaultDir: string,
  context: SafetyFenceContext = {},
): Promise<void> {
  const canonicalVault = await assertSafeHostVaultRoot(vaultDir, context);
  const entries = await readdir(canonicalVault, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.toLowerCase() === ".obsidian") continue;
    await rm(path.join(canonicalVault, entry.name), { recursive: true, force: true });
  }
}

export async function listHostVaultFiles(
  vaultDir: string,
  options: SafetyFenceContext & { readonly includeHidden?: boolean } = {},
): Promise<readonly string[]> {
  const canonicalVault = await assertSafeHostVaultRoot(vaultDir, options);
  const collected: string[] = [];
  const walk = async (currentDir: string, prefixPosix: string): Promise<void> => {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const relPosix = prefixPosix.length === 0 ? entry.name : `${prefixPosix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!isExcludedRelativePath(`${relPosix}/probe`, options.includeHidden)) {
          await walk(path.join(currentDir, entry.name), relPosix);
        }
      } else if (entry.isFile() && !isExcludedRelativePath(relPosix, options.includeHidden)) {
        collected.push(relPosix);
      }
    }
  };
  await walk(canonicalVault, "");
  return collected.sort();
}

export async function waitForHostVaultFileBytes(
  vaultDir: string,
  relativePath: string,
  expected: string | Uint8Array,
  options: WaitForVaultFileOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const expectedBytes = typeof expected === "string" ? utf8Encode(expected) : expected;
  const expectedSha = await sha256Hex(expectedBytes);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const pollIntervalMs = options.pollIntervalMs ?? 80;
  const deadline = Date.now() + timeoutMs;
  let lastReason = "file does not exist";

  while (Date.now() < deadline) {
    try {
      const actual = await readHostVaultBytes(vaultDir, relativePath, options);
      const actualSha = await sha256Hex(actual);
      if (actual.byteLength === expectedBytes.byteLength && actualSha === expectedSha) {
        return actual;
      }
      lastReason = `size=${actual.byteLength} (expected ${expectedBytes.byteLength}), sha=${actualSha.slice(0, 12)}`;
    } catch (err) {
      if (err instanceof SafetyFenceViolationError || err instanceof RangeError) throw err;
      lastReason = "file does not exist";
    }
    await sleepMs(pollIntervalMs);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for "${relativePath}" in "${vaultDir}" (${lastReason})`,
  );
}

export async function waitForHostVaultFileAbsent(
  vaultDir: string,
  relativePath: string,
  options: WaitForVaultFileOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const pollIntervalMs = options.pollIntervalMs ?? 80;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (!(await doesHostVaultFileExist(vaultDir, relativePath, options))) {
      return;
    }
    await sleepMs(pollIntervalMs);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for "${relativePath}" to be deleted in "${vaultDir}"`,
  );
}
