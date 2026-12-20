import {
  CLIENT_FORMAT_VERSION_HEADER,
  type CommitRevisionRequest,
  createClientUpgradeRequiredEnvelope,
  createErrorEnvelope,
  type WireRevisionRecord,
} from "@ocs/protocol";
import { describe, expect, it } from "vitest";
import {
  classifySyncError,
  generateVaultMasterKey,
  type HttpTransport,
  InMemorySyncStateStore,
  isPathSelectedByPolicy,
  migrateSyncStateSnapshot,
  normalizeSelectiveCheckoutPolicy,
  SYNC_STATE_SCHEMA_VERSION,
  SyncApiError,
  SyncEngine,
  type SyncStateSnapshot,
  UnsupportedStateSchemaError,
  utf8Decode,
  utf8Encode,
  type VaultFileStat,
  VaultPathPolicyError,
  type VaultStorage,
} from "../src/index.js";

class MemoryVaultStorage implements VaultStorage {
  readonly files = new Map<
    string,
    { bytes: Uint8Array<ArrayBuffer>; mtime: number; ctime: number }
  >();

  writeText(path: string, content: string, mtime = 1_710_000_000_000): void {
    const existing = this.files.get(path);
    this.files.set(path, {
      bytes: utf8Encode(content),
      mtime,
      ctime: existing?.ctime ?? mtime,
    });
  }

  readText(path: string): string | null {
    const entry = this.files.get(path);
    return entry ? utf8Decode(entry.bytes) : null;
  }

  async listFiles(): Promise<readonly string[]> {
    return [...this.files.keys()];
  }

  async stat(path: string): Promise<VaultFileStat | null> {
    const entry = this.files.get(path);
    return entry ? { size: entry.bytes.byteLength, mtime: entry.mtime, ctime: entry.ctime } : null;
  }

  async readBinary(path: string): Promise<Uint8Array<ArrayBuffer>> {
    const entry = this.files.get(path);
    if (!entry) throw new Error(`ENOENT: ${path}`);
    return new Uint8Array(entry.bytes);
  }

  async writeBinary(
    path: string,
    data: Uint8Array<ArrayBuffer>,
    options?: { readonly mtime?: number; readonly ctime?: number },
  ): Promise<void> {
    const now = 1_710_000_000_000;
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    this.files.set(path, {
      bytes: copy,
      mtime: options?.mtime ?? now,
      ctime: options?.ctime ?? now,
    });
  }

  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }
}

class FakeWave4AServer {
  readonly blobs = new Map<string, Uint8Array<ArrayBuffer>>();
  readonly downloadedBlobIds: string[] = [];
  readonly revisions = new Map<number, WireRevisionRecord>();
  readonly headByFile = new Map<string, WireRevisionRecord>();
  readonly idempotency = new Map<string, { vaultSeq: number; fileRev: number }>();
  lastVaultSeq = 0;
  compactedThroughSeq = 0;
  minClientFormatVersion = 1;
  pageLimit = 100;

  purgeFileCompletely(fileId: string): void {
    this.headByFile.delete(fileId);
    for (const [seq, rec] of this.revisions.entries()) {
      if (rec.fileId === fileId) this.revisions.delete(seq);
    }
  }

  compactIntermediateRevisions(): void {
    for (const [seq, rec] of [...this.revisions.entries()]) {
      const head = this.headByFile.get(rec.fileId);
      if (!head || head.fileRev !== rec.fileRev) {
        this.revisions.delete(seq);
      }
    }
    this.compactedThroughSeq = this.lastVaultSeq;
  }

  readonly transport: HttpTransport = async (url, init) => {
    const parsed = new URL(url);
    const method = init?.method ?? "GET";
    const formatHeader = init?.headers?.[CLIENT_FORMAT_VERSION_HEADER];
    const clientFormat = formatHeader ? Number(formatHeader) : 1;
    if (clientFormat < this.minClientFormatVersion) {
      return this.jsonRes(426, createClientUpgradeRequiredEnvelope(this.minClientFormatVersion));
    }

    const blobMatch = /^\/v1\/vaults\/[^/]+\/blobs\/([0-9a-f]{64})$/.exec(parsed.pathname);
    if (blobMatch?.[1] && method === "PUT") {
      const sha = blobMatch[1];
      const bytes =
        init?.body instanceof Uint8Array ? new Uint8Array(init.body) : new Uint8Array(0);
      const alreadyExisted = this.blobs.has(sha);
      this.blobs.set(sha, bytes);
      return this.jsonRes(alreadyExisted ? 200 : 201, {
        blobId: sha,
        cipherSha256: sha,
        cipherSize: bytes.byteLength,
        alreadyExisted,
      });
    }
    if (blobMatch?.[1] && method === "GET") {
      const blobId = blobMatch[1];
      this.downloadedBlobIds.push(blobId);
      const stored = this.blobs.get(blobId);
      if (!stored)
        return this.jsonRes(404, createErrorEnvelope("not_found", "Missing blob", false));
      return {
        status: 200,
        ok: true,
        json: async () => ({}),
        text: async () => "",
        arrayBuffer: async () =>
          stored.buffer.slice(stored.byteOffset, stored.byteOffset + stored.byteLength),
      };
    }

    if (parsed.pathname.endsWith("/revisions") && method === "POST") {
      const req = JSON.parse(
        typeof init?.body === "string" ? init.body : "{}",
      ) as CommitRevisionRequest;
      const existingIdem = this.idempotency.get(req.idempotencyKey);
      if (existingIdem) {
        return this.jsonRes(200, {
          outcome: "committed",
          vaultSeq: existingIdem.vaultSeq,
          fileId: req.fileId,
          fileRev: existingIdem.fileRev,
          committedAt: "2026-04-18T12:00:00.000Z",
          replayed: true,
        });
      }
      const head = this.headByFile.get(req.fileId);
      const currentRev = head?.fileRev ?? 0;
      if (currentRev === 0 && req.expectedBaseRev !== 0) {
        return this.jsonRes(
          400,
          createErrorEnvelope("bad_request", "expectedBaseRev must be 0 for a new file", false),
        );
      }
      if (currentRev > 0 && currentRev !== req.expectedBaseRev && head) {
        return this.jsonRes(409, {
          outcome: "conflict",
          currentFileRev: currentRev,
          headRevision: head,
        });
      }
      const nextSeq = ++this.lastVaultSeq;
      const nextRev = currentRev + 1;
      const rec: WireRevisionRecord = {
        vaultSeq: nextSeq,
        fileId: req.fileId,
        fileRev: nextRev,
        parentRev: currentRev,
        op: req.op,
        metaCiphertext: req.metaCiphertext,
        blobId: req.blobId,
        cipherSha256: req.cipherSha256,
        cipherSize: req.cipherSize,
        committedByDeviceId: "dev_peer",
        committedAt: "2026-04-18T12:00:00.000Z",
      };
      this.revisions.set(nextSeq, rec);
      this.headByFile.set(req.fileId, rec);
      this.idempotency.set(req.idempotencyKey, { vaultSeq: nextSeq, fileRev: nextRev });
      return this.jsonRes(200, {
        outcome: "committed",
        vaultSeq: nextSeq,
        fileId: req.fileId,
        fileRev: nextRev,
        committedAt: rec.committedAt,
        replayed: false,
      });
    }

    if (parsed.pathname.endsWith("/changes") && method === "GET") {
      const since = Number(parsed.searchParams.get("since") ?? "0");
      const snapshotAfterRaw = parsed.searchParams.get("snapshotAfter");
      const snapshotAfter = snapshotAfterRaw !== null ? Number(snapshotAfterRaw) : undefined;
      const useSnapshot =
        (since > 0 && since < this.compactedThroughSeq) || snapshotAfter !== undefined;
      if (useSnapshot) {
        const afterSeq = snapshotAfter ?? 0;
        const heads = [...this.headByFile.values()]
          .filter((r) => r.vaultSeq > afterSeq)
          .sort((a, b) => a.vaultSeq - b.vaultSeq);
        const page = heads.slice(0, this.pageLimit);
        return this.jsonRes(200, {
          vaultSeq: this.lastVaultSeq,
          compactedThroughSeq: this.compactedThroughSeq,
          reconcileMode: "head_snapshot",
          changes: page,
          hasMore: heads.length > this.pageLimit,
        });
      }
      const delta = [...this.revisions.values()]
        .filter((r) => r.vaultSeq > since)
        .sort((a, b) => a.vaultSeq - b.vaultSeq);
      const page = delta.slice(0, this.pageLimit);
      return this.jsonRes(200, {
        vaultSeq: this.lastVaultSeq,
        compactedThroughSeq: this.compactedThroughSeq,
        reconcileMode: "delta",
        changes: page,
        hasMore: delta.length > this.pageLimit,
      });
    }

    return this.jsonRes(404, createErrorEnvelope("not_found", "Unknown route", false));
  };

  private jsonRes(status: number, payload: unknown) {
    const text = JSON.stringify(payload);
    return {
      status,
      ok: status >= 200 && status < 300,
      json: async () => payload,
      text: async () => text,
    };
  }
}

describe("@ocs/sync-core Wave 4A selective checkout, state migrations, compaction & upgrade guard", () => {
  it("enforces NFC directory-boundary accuracy and excluded-wins precedence on SelectiveCheckoutPolicy", () => {
    const policy = normalizeSelectiveCheckoutPolicy({
      includedPrefixes: ["/Work/", "Cafe\u0301/Notes"],
      excludedPrefixes: ["Work/Private"],
    });
    expect(policy).toEqual({
      includedPrefixes: ["Caf\u00e9/Notes", "Work"],
      excludedPrefixes: ["Work/Private"],
    });

    expect(isPathSelectedByPolicy("Work/Plan.md", policy)).toBe(true);
    expect(isPathSelectedByPolicy("Work/Sub/Task.md", policy)).toBe(true);
    expect(isPathSelectedByPolicy("Workout/Routine.md", policy)).toBe(false);
    expect(isPathSelectedByPolicy("WorkArchive/2025.md", policy)).toBe(false);
    expect(isPathSelectedByPolicy("Work/Private/Keys.md", policy)).toBe(false);
    expect(isPathSelectedByPolicy("Cafe\u0301/Notes/Idea.md", policy)).toBe(true);
    expect(isPathSelectedByPolicy("Caf\u00e9/NotesArchive/Idea.md", policy)).toBe(false);

    // Empty includedPrefixes selects all non-excluded paths
    const excludeOnly = { excludedPrefixes: ["Projects"] };
    expect(isPathSelectedByPolicy("Projects/A.md", excludeOnly)).toBe(false);
    expect(isPathSelectedByPolicy("ProjectsArchive/A.md", excludeOnly)).toBe(true);
    expect(isPathSelectedByPolicy("Inbox/Note.md", excludeOnly)).toBe(true);

    // Rejects path traversal or excluded system dirs as checkout prefixes
    expect(() => normalizeSelectiveCheckoutPolicy({ includedPrefixes: ["../escape"] })).toThrow(
      VaultPathPolicyError,
    );
    expect(() => normalizeSelectiveCheckoutPolicy({ includedPrefixes: [".obsidian"] })).toThrow(
      VaultPathPolicyError,
    );
  });

  it("skips R2 downloads for unselected paths, handles bidirectional boundary moves, and reconciles dynamic widening/narrowing without server deletes", async () => {
    const server = new FakeWave4AServer();
    const vmk = generateVaultMasterKey();
    const vaultId = "vault-checkout-4a";

    const storageA = new MemoryVaultStorage();
    storageA.writeText("Work/Active.md", "# Active Work");
    storageA.writeText("Workout/Gym.md", "# Workout boundary test");
    storageA.writeText("Archive/Old.md", "# Archived doc");
    storageA.writeText("Work/Secret/Internal.md", "# Excluded sub-prefix");

    const engineA = new SyncEngine({
      serverUrl: "https://sync.example",
      vaultId,
      deviceToken: "ocs_dev_peer_a",
      deviceId: "dev_a",
      vaultMasterKey: vmk,
      vaultStorage: storageA,
      transport: server.transport,
    });
    await engineA.syncOnce();
    const snapA = await engineA.getStateSnapshot();
    const workoutBlobId = snapA.filesByPath["Workout/Gym.md"]?.blobId;
    const archiveBlobId = snapA.filesByPath["Archive/Old.md"]?.blobId;
    const secretBlobId = snapA.filesByPath["Work/Secret/Internal.md"]?.blobId;

    // Peer B selects ONLY Work/** minus Work/Secret/**
    const storageB = new MemoryVaultStorage();
    // Unselected local file on Peer B must be ignored and never pushed or deleted
    storageB.writeText("LocalScratch/Draft.md", "Unselected local scratch");
    const stateB = new InMemorySyncStateStore();
    const engineB = new SyncEngine({
      serverUrl: "https://sync.example",
      vaultId,
      deviceToken: "ocs_dev_peer_b",
      deviceId: "dev_b",
      selectiveCheckout: { includedPrefixes: ["Work"], excludedPrefixes: ["Work/Secret"] },
      vaultMasterKey: vmk,
      vaultStorage: storageB,
      stateStore: stateB,
      transport: server.transport,
    });

    server.downloadedBlobIds.length = 0;
    const cycleB1 = await engineB.syncOnce();
    expect(cycleB1.pulledUpserts).toBe(1);
    expect(cycleB1.pushedUpserts).toBe(0);
    expect(cycleB1.pushedDeletes).toBe(0);
    expect([...storageB.files.keys()].sort()).toEqual(["LocalScratch/Draft.md", "Work/Active.md"]);
    // Unselected R2 blobs were NEVER downloaded!
    expect(server.downloadedBlobIds).not.toContain(workoutBlobId);
    expect(server.downloadedBlobIds).not.toContain(archiveBlobId);
    expect(server.downloadedBlobIds).not.toContain(secretBlobId);
    expect(Object.keys((await stateB.load()).deferredRemoteRecords ?? {})).toHaveLength(3);

    // 1. Remote delete of unselected file removes it from deferredRemoteRecords cleanly
    await storageA.remove("Workout/Gym.md");
    await engineA.syncOnce();
    await engineB.syncOnce();
    expect(Object.keys((await stateB.load()).deferredRemoteRecords ?? {})).toHaveLength(2);

    // 2. Inbound move Included (Work/Active.md) -> Excluded (Archive/Active.md) with clean local file:
    // removes local Work/Active.md under EchoGuard, stores in deferredRemoteRecords, emits ZERO server delete!
    const activeContent = storageA.readText("Work/Active.md")!;
    await storageA.remove("Work/Active.md");
    storageA.writeText("Archive/Active.md", activeContent);
    engineA.recordLocalRename("Work/Active.md", "Archive/Active.md");
    await engineA.syncOnce();
    const seqBeforeMovePull = server.lastVaultSeq;

    await engineB.syncOnce();
    expect(storageB.files.has("Work/Active.md")).toBe(false);
    expect(await engineB.isSuppressedLocalEvent("Work/Active.md")).toBe(true);
    expect(server.lastVaultSeq).toBe(seqBeforeMovePull); // Zero outbound delete!
    expect(server.headByFile.get(snapA.filesByPath["Work/Active.md"]!.fileId)?.op).toBe("upsert");

    // 3. Inbound move Excluded (Archive/Old.md) -> Included (Work/Restored.md):
    // downloads blob, verifies integrity, materializes Work/Restored.md, moves out of deferredRemoteRecords!
    const oldContent = storageA.readText("Archive/Old.md")!;
    await storageA.remove("Archive/Old.md");
    storageA.writeText("Work/Restored.md", oldContent);
    engineA.recordLocalRename("Archive/Old.md", "Work/Restored.md");
    await engineA.syncOnce();

    await engineB.syncOnce();
    expect(storageB.readText("Work/Restored.md")).toBe("# Archived doc");

    // 4. Inbound move Included (Work/Restored.md) -> Excluded (Archive/Restored.md) WHILE Peer B has uncommitted local edits:
    // preserves local conflict copy inside Work/ without data loss or server delete!
    storageB.writeText("Work/Restored.md", "# Peer B local edit before remote archive move");
    await storageA.remove("Work/Restored.md");
    storageA.writeText("Archive/Restored.md", oldContent);
    engineA.recordLocalRename("Work/Restored.md", "Archive/Restored.md");
    await engineA.syncOnce();

    const conflictMoveRes = await engineB.syncOnce();
    expect(storageB.files.has("Work/Restored.md")).toBe(false);
    const preservedInWork = [...storageB.files.keys()].find((k) =>
      k.startsWith("Work/Restored (Conflict "),
    );
    expect(preservedInWork).toBeDefined();
    expect(storageB.readText(preservedInWork!)).toBe(
      "# Peer B local edit before remote archive move",
    );
    expect(conflictMoveRes.preservedConflictCount).toBe(1);

    // 5. Widening selectiveCheckout materializes deferred Archive/* files immediately without resetting vault!
    const widenSummary = await engineB.reconcileSelectiveCheckout({
      includedPrefixes: ["Work", "Archive"],
      excludedPrefixes: ["Work/Secret"],
    });
    expect(widenSummary.materializedCount).toBe(2);
    expect(storageB.readText("Archive/Active.md")).toBe("# Active Work");
    expect(storageB.readText("Archive/Restored.md")).toBe("# Archived doc");

    // 6. Narrowing selectiveCheckout back to ["Work"] preserves local files by default (pruneUnselectedLocalFiles=false)
    // and NEVER deletes Archive/* on the server!
    const seqBeforeNarrow = server.lastVaultSeq;
    const narrowKeep = await engineB.reconcileSelectiveCheckout({
      includedPrefixes: ["Work"],
      excludedPrefixes: ["Work/Secret"],
    });
    expect(narrowKeep.demotedCount).toBe(2);
    expect(narrowKeep.prunedLocalCount).toBe(0);
    expect(storageB.files.has("Archive/Active.md")).toBe(true);
    await engineB.syncOnce();
    expect(server.lastVaultSeq).toBe(seqBeforeNarrow);

    // Re-widen then narrow with pruneUnselectedLocalFiles: true (prunes clean Archive/Active.md, keeps modified Archive/Restored.md!)
    await engineB.reconcileSelectiveCheckout({ includedPrefixes: ["Work", "Archive"] });
    storageB.writeText("Archive/Restored.md", "# Unsynced local tweak in Archive");
    const narrowPrune = await engineB.reconcileSelectiveCheckout(
      { includedPrefixes: ["Work"] },
      { pruneUnselectedLocalFiles: true },
    );
    expect(narrowPrune.prunedLocalCount).toBe(1);
    expect(storageB.files.has("Archive/Active.md")).toBe(false);
    expect(storageB.files.has("Archive/Restored.md")).toBe(true);
  });

  it("migrates v1 SyncStateSnapshot non-destructively to v2 and rejects unsupported future stateSchemaVersion", () => {
    const v1Snapshot: Omit<SyncStateSnapshot, "stateSchemaVersion" | "deferredRemoteRecords"> = {
      vaultId: "vault-mig-1",
      lastSyncedSeq: 12,
      filesByPath: {
        "Notes/One.md": {
          path: "Notes/One.md",
          fileId: "file_1",
          fileRev: 2,
          plainSha256: "a".repeat(64),
          plainSize: 10,
          blobId: "b".repeat(64),
          cipherSha256: "b".repeat(64),
          cipherSize: 39,
          blobFileId: "file_1",
          blobRev: 2,
          mtime: 1000,
          ctime: 900,
        },
      },
      fileRevsById: { file_1: 2 },
      pendingJournalEntries: [
        {
          opId: "op_pending_1",
          idempotencyKey: "idem_pending_1",
          fileId: "file_2",
          op: "upsert",
          path: "Notes/Offline.md",
          expectedBaseRev: 0,
          plainSha256: "c".repeat(64),
          plainSize: 5,
          stage: "queued",
          enqueuedAt: 2000,
          attemptCount: 0,
        },
      ],
      preservedConflictCount: 1,
    };

    const migrated = migrateSyncStateSnapshot(v1Snapshot);
    expect(migrated.stateSchemaVersion).toBe(SYNC_STATE_SCHEMA_VERSION);
    expect(migrated.deferredRemoteRecords).toEqual({});
    expect(migrated.lastSyncedSeq).toBe(12);
    expect(migrated.filesByPath["Notes/One.md"]?.fileRev).toBe(2);
    expect(migrated.pendingJournalEntries).toHaveLength(1);
    expect(migrated.pendingJournalEntries?.[0]?.opId).toBe("op_pending_1");

    // Re-running migration on v2 snapshot is idempotent
    expect(migrateSyncStateSnapshot(migrated)).toEqual(migrated);

    // Downgrade guard: future v99 local state throws UnsupportedStateSchemaError
    expect(() => migrateSyncStateSnapshot({ ...migrated, stateSchemaVersion: 99 })).toThrow(
      UnsupportedStateSchemaError,
    );
  });

  it("reconciles long-offline device across multi-page history compaction while preserving offline local edits", async () => {
    const server = new FakeWave4AServer();
    server.pageLimit = 1; // Force multi-page snapshotAfter pagination!
    const vmk = generateVaultMasterKey();
    const vaultId = "vault-compaction-4a";

    const storageA = new MemoryVaultStorage();
    storageA.writeText("Keep.md", "Keep v1");
    storageA.writeText("PurgedClean.md", "Will be deleted & purged cleanly");
    storageA.writeText("PurgedEdited.md", "Will be deleted & purged while B edits offline");
    storageA.writeText("Versioned.md", "Versioned v1");

    const engineA = new SyncEngine({
      serverUrl: "https://sync.example",
      vaultId,
      deviceToken: "ocs_dev_a",
      deviceId: "dev_a",
      vaultMasterKey: vmk,
      vaultStorage: storageA,
      transport: server.transport,
    });
    await engineA.syncOnce();

    const storageB = new MemoryVaultStorage();
    const engineB = new SyncEngine({
      serverUrl: "https://sync.example",
      vaultId,
      deviceToken: "ocs_dev_b",
      deviceId: "dev_b",
      vaultMasterKey: vmk,
      vaultStorage: storageB,
      transport: server.transport,
    });
    await engineB.syncOnce();
    expect(storageB.files.size).toBe(4);

    // Peer B goes offline for 60 days while Peer A updates Versioned.md multiple times,
    // adds Fresh.md, and deletes PurgedClean.md + PurgedEdited.md, followed by GC purge & compaction!
    const snapBeforeOffline = await engineA.getStateSnapshot();
    const purgedCleanId = snapBeforeOffline.filesByPath["PurgedClean.md"]!.fileId;
    const purgedEditedId = snapBeforeOffline.filesByPath["PurgedEdited.md"]!.fileId;
    const keepBlobId = snapBeforeOffline.filesByPath["Keep.md"]!.blobId;

    storageA.writeText("Versioned.md", "Versioned v2");
    await engineA.syncOnce();
    storageA.writeText("Versioned.md", "Versioned v3 head");
    storageA.writeText("Fresh.md", "Created while B offline");
    await storageA.remove("PurgedClean.md");
    await storageA.remove("PurgedEdited.md");
    await engineA.syncOnce();

    server.purgeFileCompletely(purgedCleanId);
    server.purgeFileCompletely(purgedEditedId);
    server.compactIntermediateRevisions();

    // Meanwhile Peer B edited PurgedEdited.md while offline!
    storageB.writeText("PurgedEdited.md", "Peer B precious offline edit on purged file!");
    server.downloadedBlobIds.length = 0;

    const catchUp = await engineB.syncOnce();
    expect(storageB.files.has("PurgedClean.md")).toBe(false);
    expect(storageB.readText("PurgedEdited.md")).toBe(
      "Peer B precious offline edit on purged file!",
    );
    expect(storageB.readText("Versioned.md")).toBe("Versioned v3 head");
    expect(storageB.readText("Fresh.md")).toBe("Created while B offline");
    expect(storageB.readText("Keep.md")).toBe("Keep v1");
    // Unchanged Keep.md was NOT re-downloaded during head_snapshot!
    expect(server.downloadedBlobIds).not.toContain(keepBlobId);
    expect(catchUp.preservedConflictCount).toBe(1);

    // Peer A pulls the resurrected PurgedEdited.md cleanly!
    await engineA.syncOnce();
    expect(storageA.readText("PurgedEdited.md")).toBe(
      "Peer B precious offline edit on purged file!",
    );
  });

  it("halts in SafePauseUpgradeRequired on 426 without touching local files or pendingJournalEntries, then resumes on upgrade", async () => {
    const server = new FakeWave4AServer();
    const vmk = generateVaultMasterKey();
    const vaultId = "vault-upgrade-guard-4a";
    const storage = new MemoryVaultStorage();
    const stateStore = new InMemorySyncStateStore();

    storage.writeText("Notes/Existing.md", "Synced v1");
    const v1Engine = new SyncEngine({
      serverUrl: "https://sync.example",
      vaultId,
      deviceToken: "ocs_dev_1",
      clientFormatVersion: 1,
      vaultMasterKey: vmk,
      vaultStorage: storage,
      stateStore,
      transport: server.transport,
    });
    await v1Engine.syncOnce();

    // Vault upgrades format requirement to v2 while user makes local edits on v1 client
    server.minClientFormatVersion = 2;
    storage.writeText("Notes/Existing.md", "Edited locally before knowing about v2 requirement");
    storage.writeText("Notes/Draft.md", "Brand new local draft");

    let caughtErr: unknown;
    try {
      await v1Engine.syncOnce();
    } catch (err) {
      caughtErr = err;
    }
    expect(caughtErr).toBeInstanceOf(SyncApiError);
    const classified = classifySyncError(caughtErr);
    expect(classified.category).toBe("upgrade_required");
    expect(classified.retryable).toBe(false);
    expect(classified.requiredClientFormatVersion).toBe(2);
    expect(v1Engine.isUpgradeRequiredPaused()).toBe(true);
    expect(v1Engine.getRequiredClientFormatVersion()).toBe(2);

    // Local files AND pendingJournalEntries remain 100% intact!
    expect(storage.readText("Notes/Existing.md")).toBe(
      "Edited locally before knowing about v2 requirement",
    );
    expect(storage.readText("Notes/Draft.md")).toBe("Brand new local draft");
    const pausedState = await stateStore.load();
    expect((pausedState.pendingJournalEntries ?? []).length).toBe(2);

    // Subsequent syncOnce() on v1Engine fails fast in SafePauseUpgradeRequired without touching storage
    await expect(v1Engine.syncOnce()).rejects.toMatchObject({
      code: "client_upgrade_required",
      minClientFormatVersion: 2,
    });
    expect((await stateStore.load()).pendingJournalEntries).toHaveLength(2);

    // Upgraded client (clientFormatVersion: 2) attaches to same stateStore & vaultStorage and flushes cleanly!
    const v2Engine = new SyncEngine({
      serverUrl: "https://sync.example",
      vaultId,
      deviceToken: "ocs_dev_1",
      clientFormatVersion: 2,
      vaultMasterKey: vmk,
      vaultStorage: storage,
      stateStore,
      transport: server.transport,
    });
    const resumed = await v2Engine.syncOnce();
    expect(resumed.pushedUpserts).toBe(2);
    expect(resumed.journalDepth).toBe(0);
    expect(resumed.trackedFileCount).toBe(2);
  });

  it("serializes concurrent syncOnce() and reconcileSelectiveCheckout() and reaps pruned committing journal entries", async () => {
    const server = new FakeWave4AServer();
    const vmk = generateVaultMasterKey();
    const vaultId = "vault-concurrent-reconcile";
    const storage = new MemoryVaultStorage();
    const stateStore = new InMemorySyncStateStore();

    storage.writeText("Work/Keep.md", "Work v1");
    storage.writeText("Archive/Old.md", "Archive v1");

    // Add a slight async yield on /changes so concurrent reconcileSelectiveCheckout queues behind in-flight syncOnce
    const delayedTransport: HttpTransport = async (url, init) => {
      if (url.includes("/changes")) {
        await new Promise((r) => setTimeout(r, 15));
      }
      return server.transport(url, init);
    };

    const engine = new SyncEngine({
      serverUrl: "https://sync.example",
      vaultId,
      deviceToken: "ocs_dev_conc",
      vaultMasterKey: vmk,
      vaultStorage: storage,
      stateStore,
      transport: delayedTransport,
    });
    await engine.syncOnce();
    const archiveFileId = (await stateStore.load()).filesByPath["Archive/Old.md"]!.fileId;

    // Trigger in-flight syncOnce (with a Work edit) concurrently with narrowing + pruneUnselectedLocalFiles: true!
    storage.writeText("Work/Keep.md", "Work v2");
    const [cycleRes, narrowRes] = await Promise.all([
      engine.syncOnce(),
      engine.reconcileSelectiveCheckout(
        { includedPrefixes: ["Work"] },
        { pruneUnselectedLocalFiles: true },
      ),
    ]);
    expect(cycleRes.pushedDeletes).toBe(0);
    expect(narrowRes.demotedCount).toBe(1);
    expect(narrowRes.prunedLocalCount).toBe(1);
    expect(storage.files.has("Archive/Old.md")).toBe(false);
    // Server MUST still hold Archive/Old.md as a live upsert (zero accidental server delete!)
    expect(server.headByFile.get(archiveFileId)?.op).toBe("upsert");

    // Seed an unselected committing upsert entry whose local file was pruned -> demote drops the zombie entry!
    const snapBefore = await stateStore.load();
    await stateStore.save({
      ...snapBefore,
      pendingJournalEntries: [
        {
          opId: "op_zombie_commit",
          idempotencyKey: "idem_zombie_commit",
          fileId: "file_zombie",
          op: "upsert",
          path: "Archive/Gone.md",
          expectedBaseRev: 0,
          plainSha256: "e".repeat(64),
          plainSize: 4,
          blobId: "f".repeat(64),
          cipherSha256: "f".repeat(64),
          cipherSize: 33,
          metaCiphertext: "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA",
          stage: "committing",
          enqueuedAt: 1000,
          attemptCount: 1,
        },
      ],
    });
    await engine.reconcileSelectiveCheckout({ includedPrefixes: ["Work"] });
    const postReconcile = await engine.syncOnce();
    expect(postReconcile.journalDepth).toBe(0);
  });
});
