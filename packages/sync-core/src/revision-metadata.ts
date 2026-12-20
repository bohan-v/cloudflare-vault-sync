import {
  decryptMetadata,
  encryptMetadata,
  type MetadataAadContext,
  packAeadEnvelope,
  unpackAeadEnvelope,
} from "./crypto/aead.js";
import { decodeBase64Url, encodeBase64Url, utf8Decode, utf8Encode } from "./crypto/bytes.js";
import { SHA256_HEX_RE } from "./crypto/hash.js";
import { validateVaultPath } from "./path-policy.js";
import type { Clock, SyncStateSnapshot, SyncStateStore } from "./ports.js";

export const EMPTY_PLAIN_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export interface RevisionMetadataEnvelope {
  readonly normalizedPath: string;
  readonly mtime: number;
  readonly ctime: number;
  readonly plainSize: number;
  readonly plainSha256: string;
  readonly deleted: boolean;
  readonly cipherSha256?: string;
  readonly blobFileId?: string;
  readonly blobRev?: number;
}

export async function encryptRevisionMetadata(
  metadataKey: CryptoKey,
  envelope: RevisionMetadataEnvelope,
  aad: MetadataAadContext,
): Promise<string> {
  const normalizedPath = envelope.normalizedPath.normalize("NFC");
  const validated = validateVaultPath(normalizedPath);
  if (!validated.valid || validated.excluded) {
    throw new Error(`Invalid metadata normalizedPath "${normalizedPath}"`);
  }
  const plainBytes = utf8Encode(
    JSON.stringify({
      ...envelope,
      normalizedPath: validated.normalizedPath,
    }),
  );
  const encrypted = await encryptMetadata(metadataKey, plainBytes, aad);
  return encodeBase64Url(packAeadEnvelope(encrypted));
}

function extractOptionalBlobRef(raw: Record<string, unknown>): {
  readonly cipherSha256?: string;
  readonly blobFileId?: string;
  readonly blobRev?: number;
} {
  const { cipherSha256, blobFileId, blobRev } = raw;
  if (
    cipherSha256 !== undefined &&
    (typeof cipherSha256 !== "string" || !SHA256_HEX_RE.test(cipherSha256))
  ) {
    throw new Error("Invalid cipherSha256 in RevisionMetadataEnvelope");
  }
  if (blobFileId !== undefined && (typeof blobFileId !== "string" || blobFileId.length === 0)) {
    throw new Error("Invalid blobFileId in RevisionMetadataEnvelope");
  }
  if (
    blobRev !== undefined &&
    (typeof blobRev !== "number" || !Number.isSafeInteger(blobRev) || blobRev < 1)
  ) {
    throw new Error("Invalid blobRev in RevisionMetadataEnvelope");
  }
  return {
    ...(cipherSha256 !== undefined ? { cipherSha256 } : {}),
    ...(blobFileId !== undefined ? { blobFileId } : {}),
    ...(blobRev !== undefined ? { blobRev } : {}),
  };
}

function assertMetadataFields(raw: Record<string, unknown>): RevisionMetadataEnvelope {
  const { normalizedPath, mtime, ctime, plainSize, plainSha256, deleted } = raw;
  if (
    typeof normalizedPath !== "string" ||
    typeof mtime !== "number" ||
    !Number.isFinite(mtime) ||
    typeof ctime !== "number" ||
    !Number.isFinite(ctime) ||
    typeof plainSize !== "number" ||
    !Number.isSafeInteger(plainSize) ||
    plainSize < 0 ||
    typeof plainSha256 !== "string" ||
    !SHA256_HEX_RE.test(plainSha256) ||
    typeof deleted !== "boolean"
  ) {
    throw new Error("Decrypted RevisionMetadataEnvelope failed structural validation");
  }
  const pathValidation = validateVaultPath(normalizedPath);
  if (
    !pathValidation.valid ||
    pathValidation.excluded ||
    pathValidation.normalizedPath !== normalizedPath
  ) {
    throw new Error(`Decrypted RevisionMetadataEnvelope contains invalid path "${normalizedPath}"`);
  }
  return {
    normalizedPath,
    mtime,
    ctime,
    plainSize,
    plainSha256,
    deleted,
    ...extractOptionalBlobRef(raw),
  };
}

export async function decryptRevisionMetadata(
  metadataKey: CryptoKey,
  metaCiphertextBase64Url: string,
  aad: MetadataAadContext,
): Promise<RevisionMetadataEnvelope> {
  const packed = decodeBase64Url(metaCiphertextBase64Url);
  const unpacked = unpackAeadEnvelope(packed);
  const plainBytes = await decryptMetadata(metadataKey, unpacked, aad);
  const parsed: unknown = JSON.parse(utf8Decode(plainBytes));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Decrypted RevisionMetadataEnvelope is not a JSON object");
  }
  return assertMetadataFields(parsed as Record<string, unknown>);
}

export class InMemorySyncStateStore implements SyncStateStore {
  private snapshot: SyncStateSnapshot = {
    lastSyncedSeq: 0,
    filesByPath: {},
    fileRevsById: {},
    pendingRemoteRecords: {},
    pendingJournalEntries: [],
    preservedConflictCount: 0,
    recentConflicts: [],
  };

  async load(): Promise<SyncStateSnapshot> {
    return {
      ...(this.snapshot.vaultId !== undefined ? { vaultId: this.snapshot.vaultId } : {}),
      lastSyncedSeq: this.snapshot.lastSyncedSeq,
      filesByPath: { ...this.snapshot.filesByPath },
      fileRevsById: { ...this.snapshot.fileRevsById },
      pendingRemoteRecords: { ...(this.snapshot.pendingRemoteRecords ?? {}) },
      pendingJournalEntries: (this.snapshot.pendingJournalEntries ?? []).map((e) => ({ ...e })),
      preservedConflictCount: this.snapshot.preservedConflictCount ?? 0,
      recentConflicts: (this.snapshot.recentConflicts ?? []).map((c) => ({ ...c })),
      pausedInboundDeleteIds: [...(this.snapshot.pausedInboundDeleteIds ?? [])],
      outboundBulkDeletePaused: this.snapshot.outboundBulkDeletePaused ?? false,
    };
  }

  async save(snapshot: SyncStateSnapshot): Promise<void> {
    this.snapshot = {
      ...(snapshot.vaultId !== undefined ? { vaultId: snapshot.vaultId } : {}),
      lastSyncedSeq: snapshot.lastSyncedSeq,
      filesByPath: { ...snapshot.filesByPath },
      fileRevsById: { ...snapshot.fileRevsById },
      pendingRemoteRecords: { ...(snapshot.pendingRemoteRecords ?? {}) },
      pendingJournalEntries: (snapshot.pendingJournalEntries ?? []).map((e) => ({ ...e })),
      preservedConflictCount: snapshot.preservedConflictCount ?? 0,
      recentConflicts: (snapshot.recentConflicts ?? []).map((c) => ({ ...c })),
      pausedInboundDeleteIds: [...(snapshot.pausedInboundDeleteIds ?? [])],
      outboundBulkDeletePaused: snapshot.outboundBulkDeletePaused ?? false,
    };
  }
}

const DEFAULT_ECHO_TTL_MS = 5_000;

interface EchoRecord {
  readonly expectedSha256: string | null;
  readonly expiresAt: number;
}

export class EchoGuard {
  private readonly clock: Clock;
  private readonly ttlMs: number;
  private readonly inFlightPaths = new Set<string>();
  private readonly recentWrites = new Map<string, EchoRecord>();

  constructor(options: { readonly clock?: Clock; readonly ttlMs?: number } = {}) {
    this.clock = options.clock ?? { now: () => Date.now() };
    this.ttlMs = options.ttlMs ?? DEFAULT_ECHO_TTL_MS;
  }

  async runRemoteApply<T>(
    paths: readonly string[],
    expectedSha256ByPath: Readonly<Record<string, string | null>>,
    fn: () => Promise<T>,
  ): Promise<T> {
    const normalizedPaths = paths.map((p) => p.normalize("NFC"));
    for (const p of normalizedPaths) {
      this.inFlightPaths.add(p);
    }
    try {
      const out = await fn();
      const now = this.clock.now();
      this.pruneExpired(now);
      const expiresAt = now + this.ttlMs;
      for (const p of normalizedPaths) {
        const expectedSha256 = expectedSha256ByPath[p] ?? null;
        this.recentWrites.set(p, { expectedSha256, expiresAt });
      }
      return out;
    } finally {
      for (const p of normalizedPaths) {
        this.inFlightPaths.delete(p);
      }
    }
  }

  async isSuppressedMutation(
    rawPath: string,
    readCurrentSha256: () => Promise<string | null>,
  ): Promise<boolean> {
    const validated = validateVaultPath(rawPath);
    if (!validated.valid || validated.excluded) {
      return true;
    }
    const key = validated.normalizedPath;
    if (this.inFlightPaths.has(key)) {
      return true;
    }
    const recent = this.recentWrites.get(key);
    if (!recent) {
      return false;
    }
    if (this.clock.now() > recent.expiresAt) {
      this.recentWrites.delete(key);
      return false;
    }
    const actualSha256 = await readCurrentSha256();
    if (actualSha256 === recent.expectedSha256) {
      return true;
    }
    this.recentWrites.delete(key);
    return false;
  }

  private pruneExpired(now: number): void {
    for (const [k, entry] of this.recentWrites.entries()) {
      if (now > entry.expiresAt) {
        this.recentWrites.delete(k);
      }
    }
  }
}
