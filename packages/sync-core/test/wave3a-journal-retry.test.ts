import {
  type CommitRevisionRequest,
  createErrorEnvelope,
  type WireRevisionRecord,
} from "@ocs/protocol";
import { describe, expect, it } from "vitest";
import {
  classifySyncError,
  computeRetryDelayMs,
  generateVaultMasterKey,
  type HttpTransport,
  InMemorySyncStateStore,
  SyncApiError,
  SyncEngine,
  utf8Decode,
  utf8Encode,
  type VaultFileStat,
  type VaultStorage,
} from "../src/index.js";

class MemoryStorage implements VaultStorage {
  readonly files = new Map<
    string,
    { bytes: Uint8Array<ArrayBuffer>; mtime: number; ctime: number }
  >();

  writeText(path: string, text: string, mtime = 1000): void {
    const prev = this.files.get(path);
    this.files.set(path, { bytes: utf8Encode(text), mtime, ctime: prev?.ctime ?? mtime });
  }

  readText(path: string): string | null {
    const entry = this.files.get(path);
    return entry ? utf8Decode(entry.bytes) : null;
  }

  async listFiles(): Promise<readonly string[]> {
    return [...this.files.keys()].sort();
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
    opts?: { readonly mtime?: number; readonly ctime?: number },
  ): Promise<void> {
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    const prev = this.files.get(path);
    this.files.set(path, {
      bytes: copy,
      mtime: opts?.mtime ?? 1000,
      ctime: opts?.ctime ?? prev?.ctime ?? 1000,
    });
  }

  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }
}

class IdempotentFakeServer {
  readonly blobs = new Map<string, Uint8Array<ArrayBuffer>>();
  readonly revisions: WireRevisionRecord[] = [];
  readonly headByFile = new Map<string, WireRevisionRecord>();
  readonly idempotencyTable = new Map<
    string,
    { fingerprint: string; vaultSeq: number; fileId: string; fileRev: number; committedAt: string }
  >();
  blobPutCalls = 0;
  commitPostCalls = 0;

  readonly transport: HttpTransport = async (url, init) => {
    const parsed = new URL(url);
    const method = init?.method ?? "GET";

    const blobMatch = /\/v1\/vaults\/[^/]+\/blobs\/([0-9a-f]{64})$/.exec(parsed.pathname);
    if (blobMatch?.[1]) {
      const sha = blobMatch[1];
      if (method === "PUT") {
        this.blobPutCalls += 1;
        const raw = init?.body;
        if (!(raw instanceof Uint8Array)) throw new Error("Expected Uint8Array");
        const existed = this.blobs.has(sha);
        const copy = new Uint8Array(raw.byteLength);
        copy.set(raw);
        this.blobs.set(sha, copy);
        return this.jsonRes(existed ? 200 : 201, {
          blobId: sha,
          cipherSha256: sha,
          cipherSize: copy.byteLength,
          alreadyExisted: existed,
        });
      }
      if (method === "GET") {
        const stored = this.blobs.get(sha);
        if (!stored) return this.jsonRes(404, createErrorEnvelope("not_found", "Missing", false));
        return {
          status: 200,
          ok: true,
          json: async () => ({}),
          text: async () => "",
          arrayBuffer: async () =>
            stored.buffer.slice(stored.byteOffset, stored.byteOffset + stored.byteLength),
        };
      }
    }

    if (parsed.pathname.endsWith("/revisions") && method === "POST") {
      this.commitPostCalls += 1;
      const req = JSON.parse(String(init?.body ?? "{}")) as CommitRevisionRequest;
      const fingerprint = JSON.stringify([
        req.fileId,
        req.expectedBaseRev,
        req.op,
        req.metaCiphertext,
        req.blobId,
        req.cipherSha256,
        req.cipherSize,
      ]);
      const prior = this.idempotencyTable.get(req.idempotencyKey);
      if (prior) {
        if (prior.fingerprint !== fingerprint) {
          return this.jsonRes(
            400,
            createErrorEnvelope("bad_request", "Idempotency fingerprint mismatch", false),
          );
        }
        return this.jsonRes(200, {
          outcome: "committed",
          vaultSeq: prior.vaultSeq,
          fileId: prior.fileId,
          fileRev: prior.fileRev,
          committedAt: prior.committedAt,
          replayed: true,
        });
      }
      if (req.op === "upsert" && (!req.blobId || !this.blobs.has(req.blobId))) {
        return this.jsonRes(400, createErrorEnvelope("blob_missing", "Blob missing", false));
      }
      const head = this.headByFile.get(req.fileId);
      const currentRev = head?.fileRev ?? 0;
      if (currentRev === 0 && req.expectedBaseRev !== 0) {
        return this.jsonRes(
          400,
          createErrorEnvelope("bad_request", "expectedBaseRev must be 0 for a new file", false),
        );
      }
      if (currentRev !== req.expectedBaseRev && head) {
        return this.jsonRes(409, {
          outcome: "conflict",
          currentFileRev: currentRev,
          headRevision: head,
        });
      }
      const nextSeq = this.revisions.length + 1;
      const nextRev = currentRev + 1;
      const committedAt = "2026-04-18T12:00:00.000Z";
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
        committedByDeviceId: "dev_a",
        committedAt,
      };
      this.revisions.push(rec);
      this.headByFile.set(req.fileId, rec);
      this.idempotencyTable.set(req.idempotencyKey, {
        fingerprint,
        vaultSeq: nextSeq,
        fileId: req.fileId,
        fileRev: nextRev,
        committedAt,
      });
      return this.jsonRes(200, {
        outcome: "committed",
        vaultSeq: nextSeq,
        fileId: req.fileId,
        fileRev: nextRev,
        committedAt,
        replayed: false,
      });
    }

    if (parsed.pathname.endsWith("/changes") && method === "GET") {
      const since = Number(parsed.searchParams.get("since") ?? "0");
      const filtered = this.revisions.filter((r) => r.vaultSeq > since);
      return this.jsonRes(200, {
        vaultSeq: this.revisions.length,
        changes: filtered,
        hasMore: false,
      });
    }
    return this.jsonRes(404, createErrorEnvelope("not_found", "Unknown route", false));
  };

  private jsonRes(status: number, body: unknown) {
    const text = JSON.stringify(body);
    return {
      status,
      ok: status >= 200 && status < 300,
      json: async () => body,
      text: async () => text,
    };
  }
}

describe("@ocs/sync-core Wave 3A durable journal crash seams & retry policy", () => {
  it("recovers deterministically across all 3 crash seams (after journal write, after R2 upload, and after server 200 before ack) with zero duplicate revisions", async () => {
    const server = new IdempotentFakeServer();
    const vmk = generateVaultMasterKey();
    const storage = new MemoryStorage();
    const stateStore = new InMemorySyncStateStore();
    storage.writeText("Journaled.md", "Important durable payload v1", 1000);

    let faultMode: "fail_before_r2" | "fail_before_commit" | "drop_commit_200_ack" | "healthy" =
      "fail_before_r2";

    const faultTransport: HttpTransport = async (url, init) => {
      const method = init?.method ?? "GET";
      if (faultMode === "fail_before_r2" && method === "PUT" && url.includes("/blobs/")) {
        throw new TypeError("fetch failed: ECONNREFUSED during blob PUT");
      }
      if (faultMode === "fail_before_commit" && method === "POST" && url.endsWith("/revisions")) {
        throw new TypeError("fetch failed: offline before POST /revisions");
      }
      const res = await server.transport(url, init);
      if (faultMode === "drop_commit_200_ack" && method === "POST" && url.endsWith("/revisions")) {
        throw new TypeError("socket hang up after server committed 200");
      }
      return res;
    };

    const makeEngine = () =>
      new SyncEngine({
        serverUrl: "https://sync.example.com",
        vaultId: "vault-crash-seams",
        deviceToken: "ocs_dev_crash_1234567890abcdef",
        vaultMasterKey: vmk,
        vaultStorage: storage,
        stateStore,
        transport: faultTransport,
      });

    // Seam 1: Crash after journal write, before R2 upload
    await expect(makeEngine().syncOnce()).rejects.toThrow(/ECONNREFUSED/);
    const snapAfterSeam1 = await stateStore.load();
    expect(snapAfterSeam1.pendingJournalEntries).toHaveLength(1);
    const persistedKey = snapAfterSeam1.pendingJournalEntries?.[0]?.idempotencyKey;
    const persistedFileId = snapAfterSeam1.pendingJournalEntries?.[0]?.fileId;
    expect(persistedKey).toMatch(/^idem_/);
    expect(server.blobPutCalls).toBe(0);

    // Seam 2: Restart -> R2 upload succeeds, crash before POST /revisions reaches server
    faultMode = "fail_before_commit";
    await expect(makeEngine().syncOnce()).rejects.toThrow(/offline before POST/);
    const snapAfterSeam2 = await stateStore.load();
    expect(snapAfterSeam2.pendingJournalEntries).toHaveLength(1);
    expect(snapAfterSeam2.pendingJournalEntries?.[0]?.idempotencyKey).toBe(persistedKey);
    expect(snapAfterSeam2.pendingJournalEntries?.[0]?.fileId).toBe(persistedFileId);
    expect(snapAfterSeam2.pendingJournalEntries?.[0]?.blobId).toMatch(/^[0-9a-f]{64}$/);
    expect(server.blobPutCalls).toBe(1);
    expect(server.revisions).toHaveLength(0);

    // Seam 3: Restart -> skips R2 re-upload, server commits 200, client crashes BEFORE ack!
    faultMode = "drop_commit_200_ack";
    await expect(makeEngine().syncOnce()).rejects.toThrow(/socket hang up/);
    expect(server.blobPutCalls).toBe(1); // ZERO duplicate R2 uploads!
    expect(server.revisions).toHaveLength(1);
    expect((await stateStore.load()).pendingJournalEntries).toHaveLength(1);

    // Final Restart: replays exact idempotencyKey + metaCiphertext -> server returns replayed: true!
    faultMode = "healthy";
    const recovered = await makeEngine().syncOnce();
    expect(recovered.replayedCommits).toBe(1);
    expect(recovered.journalDepth).toBe(0);
    expect(recovered.trackedFileCount).toBe(1);
    expect(server.blobPutCalls).toBe(1);
    expect(server.revisions).toHaveLength(1); // ZERO duplicate revisions!

    // Also verify delete crash-after-200 idempotent replay!
    await storage.remove("Journaled.md");
    faultMode = "drop_commit_200_ack";
    await expect(makeEngine().syncOnce()).rejects.toThrow(/socket hang up/);
    expect(server.revisions).toHaveLength(2);
    expect((await stateStore.load()).pendingJournalEntries).toHaveLength(1);

    faultMode = "healthy";
    const recoveredDelete = await makeEngine().syncOnce();
    expect(recoveredDelete.replayedCommits).toBe(1);
    expect(recoveredDelete.journalDepth).toBe(0);
    expect(recoveredDelete.trackedFileCount).toBe(0);
    expect(server.revisions).toHaveLength(2);
  });

  it("supersedes unacknowledged journal entries cleanly when edited again offline (both pre-commit and post-server-commit)", async () => {
    const server = new IdempotentFakeServer();
    const vmk = generateVaultMasterKey();
    const storage = new MemoryStorage();
    const stateStore = new InMemorySyncStateStore();
    storage.writeText("Draft.md", "v1 base", 1000);

    let failMode: "none" | "before_post" | "after_server_200" = "none";
    const transport: HttpTransport = async (url, init) => {
      if (failMode === "before_post" && init?.method === "POST" && url.endsWith("/revisions")) {
        throw new TypeError("fetch failed offline");
      }
      const res = await server.transport(url, init);
      if (
        failMode === "after_server_200" &&
        init?.method === "POST" &&
        url.endsWith("/revisions")
      ) {
        throw new TypeError("dropped 200 response");
      }
      return res;
    };

    const engine = new SyncEngine({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-supersede",
      deviceToken: "ocs_dev_sup_1234567890abcdef",
      vaultMasterKey: vmk,
      vaultStorage: storage,
      stateStore,
      transport,
    });
    await engine.syncOnce();

    // Case A: Failed offline before POST -> user edits again to v3 -> commits directly as rev 2!
    storage.writeText("Draft.md", "v2 offline attempt 1", 2000);
    failMode = "before_post";
    await expect(engine.syncOnce()).rejects.toThrow(/offline/);

    storage.writeText("Draft.md", "v3 offline superseded", 3000);
    failMode = "none";
    const resA = await engine.syncOnce();
    expect(resA.conflicts).toEqual([]);
    expect(resA.preservedConflictCount).toBe(0);
    expect(resA.journalDepth).toBe(0);
    expect(server.headByFile.values().next().value?.fileRev).toBe(2);

    // Case B: Server committed v4 before crash, then user edited again offline to v5 -> zero false conflict!
    storage.writeText("Draft.md", "v4 committed before drop", 4000);
    failMode = "after_server_200";
    await expect(engine.syncOnce()).rejects.toThrow(/dropped 200/);
    expect(server.headByFile.values().next().value?.fileRev).toBe(3);

    storage.writeText("Draft.md", "v5 edited after crash", 5000);
    failMode = "none";
    const resB = await engine.syncOnce();
    expect(resB.conflicts).toEqual([]);
    expect(resB.preservedConflictCount).toBe(0);
    expect(resB.journalDepth).toBe(0);
    expect(storage.readText("Draft.md")).toBe("v5 edited after crash");
    expect(server.headByFile.values().next().value?.fileRev).toBe(4);
  });

  it("classifies offline, 429, 5xx, revoked, and fatal errors and computes bounded jittered backoff", () => {
    expect(classifySyncError(new TypeError("Failed to fetch"))).toMatchObject({
      category: "offline",
      retryable: true,
      isOffline: true,
    });
    expect(
      classifySyncError(new SyncApiError({ message: "Network down", retryable: true })),
    ).toMatchObject({
      category: "offline",
      retryable: true,
      isOffline: true,
    });
    expect(
      classifySyncError(
        new SyncApiError({ message: "Too Many Requests", retryable: true, status: 429 }),
      ),
    ).toMatchObject({
      category: "rate_limited",
      retryable: true,
      isOffline: false,
      status: 429,
    });
    expect(
      classifySyncError(
        new SyncApiError({ message: "Gateway Timeout", retryable: true, status: 504 }),
      ),
    ).toMatchObject({
      category: "server_error",
      retryable: true,
      isOffline: false,
      status: 504,
    });
    expect(
      classifySyncError(
        new SyncApiError({
          message: "Revoked",
          retryable: false,
          status: 403,
          code: "device_revoked",
        }),
      ),
    ).toMatchObject({
      category: "revoked",
      retryable: false,
      isOffline: false,
    });
    expect(classifySyncError(new Error("AEAD integrity mismatch"))).toMatchObject({
      category: "fatal",
      retryable: false,
      isOffline: false,
    });

    // Deterministic backoff with injected RNG
    expect(
      computeRetryDelayMs(0, {
        baseDelayMs: 1_000,
        maxDelayMs: 10_000,
        jitterRatio: 0.2,
        random: () => 0.5,
      }),
    ).toBe(1_000);
    expect(
      computeRetryDelayMs(3, {
        baseDelayMs: 1_000,
        maxDelayMs: 10_000,
        jitterRatio: 0,
        random: () => 0.5,
      }),
    ).toBe(8_000);
    expect(
      computeRetryDelayMs(8, {
        baseDelayMs: 1_000,
        maxDelayMs: 10_000,
        jitterRatio: 0.2,
        random: () => 1,
      }),
    ).toBe(10_000);
  });

  it("recovers from blob_missing during committing journal replay and from GC-purged remote fileIds (>30d offline) without wedging", async () => {
    const server = new IdempotentFakeServer();
    const vmk = generateVaultMasterKey();
    const storage = new MemoryStorage();
    const stateStore = new InMemorySyncStateStore();
    storage.writeText("PurgedEdit.md", "v1", 1000);
    storage.writeText("PurgedDelete.md", "v1", 1000);
    storage.writeText("MissingBlobReplay.md", "v1", 1000);

    let failBeforeCommit = false;
    const transport: HttpTransport = async (url, init) => {
      if (failBeforeCommit && init?.method === "POST" && url.endsWith("/revisions")) {
        throw new TypeError("fetch failed right as committing began");
      }
      return server.transport(url, init);
    };

    const engine = new SyncEngine({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-gc-wedge",
      deviceToken: "ocs_dev_gc_1234567890abcdef",
      vaultMasterKey: vmk,
      vaultStorage: storage,
      stateStore,
      transport,
    });
    await engine.syncOnce();

    // 1. Simulate committing-stage journal entry whose R2 blob was evicted before replay
    storage.writeText("MissingBlobReplay.md", "v2 needs blob re-upload", 2000);
    failBeforeCommit = true;
    await expect(engine.syncOnce()).rejects.toThrow(/committing began/);
    server.blobs.clear();
    failBeforeCommit = false;

    const afterBlobReupload = await engine.syncOnce();
    expect(afterBlobReupload.journalDepth).toBe(0);
    expect(storage.readText("MissingBlobReplay.md")).toBe("v2 needs blob re-upload");

    // 2. Simulate >30d offline client where server GC purged PurgedEdit.md and PurgedDelete.md from headByFile!
    const snap = await stateStore.load();
    const purgedEditOldId = snap.filesByPath["PurgedEdit.md"]!.fileId;
    const purgedDelOldId = snap.filesByPath["PurgedDelete.md"]!.fileId;
    server.headByFile.delete(purgedEditOldId);
    server.headByFile.delete(purgedDelOldId);

    storage.writeText("PurgedEdit.md", "Offline edit surviving GC purge!", 3000);
    await storage.remove("PurgedDelete.md");

    const postGcSync = await engine.syncOnce();
    expect(postGcSync.journalDepth).toBe(0);
    expect(storage.readText("PurgedEdit.md")).toBe("Offline edit surviving GC purge!");
    const newEditId = (await stateStore.load()).filesByPath["PurgedEdit.md"]?.fileId;
    expect(newEditId).toBeDefined();
    expect(newEditId).not.toBe(purgedEditOldId);
    expect((await stateStore.load()).filesByPath["PurgedDelete.md"]).toBeUndefined();
  });
});
