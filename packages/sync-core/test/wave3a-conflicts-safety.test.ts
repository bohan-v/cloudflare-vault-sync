import {
  type CommitRevisionRequest,
  createErrorEnvelope,
  type WireRevisionRecord,
} from "@ocs/protocol";
import { describe, expect, it } from "vitest";
import {
  appendPreservedConflict,
  formatConflictCopyPath,
  generateVaultMasterKey,
  type HttpTransport,
  MAX_RECENT_CONFLICTS,
  SyncEngine,
  utf8Decode,
  utf8Encode,
  type VaultFileStat,
  type VaultStorage,
} from "../src/index.js";

class SimpleVaultStorage implements VaultStorage {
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

class MemorySyncServer {
  readonly blobs = new Map<string, Uint8Array<ArrayBuffer>>();
  readonly revisions: WireRevisionRecord[] = [];
  readonly headByFile = new Map<string, WireRevisionRecord>();

  readonly transport: HttpTransport = async (url, init) => {
    const parsed = new URL(url);
    const method = init?.method ?? "GET";
    const blobMatch = /\/v1\/vaults\/[^/]+\/blobs\/([0-9a-f]{64})$/.exec(parsed.pathname);
    if (blobMatch?.[1]) {
      const sha = blobMatch[1];
      if (method === "PUT") {
        const raw = init?.body as Uint8Array;
        const copy = new Uint8Array(raw.byteLength);
        copy.set(raw);
        const existed = this.blobs.has(sha);
        this.blobs.set(sha, copy);
        return this.json(existed ? 200 : 201, {
          blobId: sha,
          cipherSha256: sha,
          cipherSize: copy.byteLength,
          alreadyExisted: existed,
        });
      }
      const stored = this.blobs.get(sha);
      if (!stored) return this.json(404, createErrorEnvelope("not_found", "Missing", false));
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
      const req = JSON.parse(String(init?.body ?? "{}")) as CommitRevisionRequest;
      const head = this.headByFile.get(req.fileId);
      const currentRev = head?.fileRev ?? 0;
      if (currentRev !== req.expectedBaseRev && head) {
        return this.json(409, {
          outcome: "conflict",
          currentFileRev: currentRev,
          headRevision: head,
        });
      }
      const rec: WireRevisionRecord = {
        vaultSeq: this.revisions.length + 1,
        fileId: req.fileId,
        fileRev: currentRev + 1,
        parentRev: currentRev,
        op: req.op,
        metaCiphertext: req.metaCiphertext,
        blobId: req.blobId,
        cipherSha256: req.cipherSha256,
        cipherSize: req.cipherSize,
        committedByDeviceId: "dev_peer",
        committedAt: "2026-04-18T12:00:00.000Z",
      };
      this.revisions.push(rec);
      this.headByFile.set(req.fileId, rec);
      return this.json(200, {
        outcome: "committed",
        vaultSeq: rec.vaultSeq,
        fileId: rec.fileId,
        fileRev: rec.fileRev,
        committedAt: rec.committedAt,
        replayed: false,
      });
    }

    if (parsed.pathname.endsWith("/changes") && method === "GET") {
      const since = Number(parsed.searchParams.get("since") ?? "0");
      return this.json(200, {
        vaultSeq: this.revisions.length,
        changes: this.revisions.filter((r) => r.vaultSeq > since),
        hasMore: false,
      });
    }
    return this.json(404, createErrorEnvelope("not_found", "Unknown", false));
  };

  private json(status: number, body: unknown) {
    const text = JSON.stringify(body);
    return {
      status,
      ok: status >= 200 && status < 300,
      json: async () => body,
      text: async () => text,
    };
  }
}

describe("@ocs/sync-core Wave 3A conflict preservation matrix & bulk-delete circuit breaker", () => {
  it("fast-forwards identical edits & identical deletes with zero conflict copies, disambiguates -2/-3 conflict names, and preserves local-edit vs remote-delete", async () => {
    const server = new MemorySyncServer();
    const vmk = generateVaultMasterKey();
    const storageA = new SimpleVaultStorage();
    const storageB = new SimpleVaultStorage();
    const fixedClock = { now: () => Date.UTC(2026, 3, 18, 16, 5, 9) };

    storageA.writeText("SameEdit.md", "v1", 1000);
    storageA.writeText("BothDelete.md", "bye", 1000);
    storageA.writeText("KeepEdited.md", "v1", 1000);
    storageA.writeText("Sub/Collide.md", "v1", 1000);

    const engineA = new SyncEngine({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-matrix",
      deviceToken: "ocs_dev_matA_1234567890abcdef",
      deviceId: "dev_mac01",
      vaultMasterKey: vmk,
      vaultStorage: storageA,
      transport: server.transport,
      clock: fixedClock,
    });
    const engineB = new SyncEngine({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-matrix",
      deviceToken: "ocs_dev_matB_1234567890abcdef",
      deviceId: "dev_lin02",
      vaultMasterKey: vmk,
      vaultStorage: storageB,
      transport: server.transport,
      clock: fixedClock,
    });

    await engineA.syncOnce();
    await engineB.syncOnce();

    // Pre-populate first conflict copy path to verify -2 disambiguation!
    const firstCopy = formatConflictCopyPath({
      originalPath: "Sub/Collide.md",
      epochMs: fixedClock.now(),
      deviceId: "dev_lin02",
    });
    expect(firstCopy).toBe("Sub/Collide (Conflict 2026-04-18 160509 lin02).md");
    storageB.writeText(firstCopy, "Existing conflict copy #1", 1500);

    // 1. Identical edit on both peers + identical untracked create on both peers + both delete BothDelete.md
    storageA.writeText("SameEdit.md", "Exact same v2", 2000);
    storageB.writeText("SameEdit.md", "Exact same v2", 2100);
    storageA.writeText("SameNew.md", "Identical brand new note", 2000);
    storageB.writeText("SameNew.md", "Identical brand new note", 2100);
    await storageA.remove("BothDelete.md");
    await storageB.remove("BothDelete.md");

    // 2. Peer A deletes KeepEdited.md while Peer B edits KeepEdited.md (even to 0 bytes -> empty string!)
    await storageA.remove("KeepEdited.md");
    storageB.writeText("KeepEdited.md", "Survived local edit on Peer B!", 2200);

    // 3. Concurrent edit on Sub/Collide.md -> must pick -2 because firstCopy already exists!
    storageA.writeText("Sub/Collide.md", "Peer A winning v2", 2000);
    storageB.writeText("Sub/Collide.md", "Peer B divergent v2", 2200);

    await engineA.syncOnce();
    const resB = await engineB.syncOnce();
    expect(resB.conflicts).toEqual([]);
    // Only KeepEdited.md + Sub/Collide.md counted as preserved conflicts; SameEdit, SameNew, BothDelete had 0 conflicts!
    expect(resB.preservedConflictCount).toBe(2);

    const secondCopy = "Sub/Collide (Conflict 2026-04-18 160509 lin02)-2.md";
    expect(storageB.readText(secondCopy)).toBe("Peer B divergent v2");
    expect(storageB.readText("Sub/Collide.md")).toBe("Peer A winning v2");
    expect(storageB.readText("KeepEdited.md")).toBe("Survived local edit on Peer B!");
    expect(storageB.files.has("BothDelete.md")).toBe(false);

    // Peer A syncs again -> receives KeepEdited.md's surviving edit + both conflict copies!
    await engineA.syncOnce();
    expect(storageA.readText("KeepEdited.md")).toBe("Survived local edit on Peer B!");
    expect(storageA.readText(secondCopy)).toBe("Peer B divergent v2");
    expect(await storageA.listFiles()).toEqual(await storageB.listFiles());

    // Verify ring buffer cap at MAX_RECENT_CONFLICTS
    let ring: ReturnType<typeof appendPreservedConflict> = [];
    for (let i = 0; i < MAX_RECENT_CONFLICTS + 12; i += 1) {
      ring = appendPreservedConflict(ring, {
        originalPath: `Note-${i}.md`,
        conflictCopyPath: null,
        fileId: `file_${i}`,
        remoteRev: 2,
        resolution: "restored_remote_over_local_delete",
        occurredAt: "2026-04-18T16:05:09.000Z",
      });
    }
    expect(ring).toHaveLength(MAX_RECENT_CONFLICTS);
    expect(ring[0]?.originalPath).toBe("Note-12.md");
  });

  it("pauses both outbound and inbound bulk deletes above threshold and resumes only after approvePendingBulkDelete()", async () => {
    const server = new MemorySyncServer();
    const vmk = generateVaultMasterKey();
    const storageA = new SimpleVaultStorage();
    const storageB = new SimpleVaultStorage();

    for (let i = 1; i <= 12; i += 1) {
      storageA.writeText(`Docs/Note-${String(i).padStart(2, "0")}.md`, `Body ${i}`, 1000);
    }

    const engineA = new SyncEngine({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-bulk-guard",
      deviceToken: "ocs_dev_bulkA_1234567890abcdef",
      vaultMasterKey: vmk,
      vaultStorage: storageA,
      transport: server.transport,
    });
    const engineB = new SyncEngine({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-bulk-guard",
      deviceToken: "ocs_dev_bulkB_1234567890abcdef",
      vaultMasterKey: vmk,
      vaultStorage: storageB,
      transport: server.transport,
    });

    await engineA.syncOnce();
    await engineB.syncOnce();
    expect(storageB.files.size).toBe(12);

    // Delete 10 of 12 files on Peer A (>= 10 files AND 83.3% >= 20%) + create 1 new safe file
    for (let i = 1; i <= 10; i += 1) {
      await storageA.remove(`Docs/Note-${String(i).padStart(2, "0")}.md`);
    }
    storageA.writeText("Docs/SafeNew.md", "Safe non-delete still pushes!", 2000);

    const pausedOutbound = await engineA.syncOnce();
    expect(pausedOutbound.pushedUpserts).toBe(1);
    expect(pausedOutbound.pushedDeletes).toBe(0);
    expect(pausedOutbound.bulkDeletePaused).toMatchObject({
      direction: "outbound",
      count: 10,
    });

    // Peer B pulls SafeNew.md while all 12 original files are still untouched on Peer B!
    await engineB.syncOnce();
    expect(storageB.readText("Docs/SafeNew.md")).toBe("Safe non-delete still pushes!");
    expect(storageB.files.size).toBe(13);

    // Approve outbound bulk delete on Peer A -> commits all 10 tombstones!
    engineA.approvePendingBulkDelete();
    const approvedOutbound = await engineA.syncOnce();
    expect(approvedOutbound.bulkDeletePaused).toBeNull();
    expect(approvedOutbound.pushedDeletes).toBe(10);
    expect(approvedOutbound.trackedFileCount).toBe(3);

    // Peer B now pulls 10 deletes out of 13 tracked files -> INBOUND bulk-delete circuit breaker trips!
    const pausedInbound = await engineB.syncOnce();
    expect(pausedInbound.pulledDeletes).toBe(0);
    expect(pausedInbound.bulkDeletePaused).toMatchObject({
      direction: "inbound",
      count: 10,
    });
    // All 13 files are STILL safe on Peer B's disk until approved!
    expect(storageB.files.size).toBe(13);

    // Repeated syncOnce() without approval stays paused — EVEN IF 50 new files drop 10/63 below 20%!
    for (let i = 1; i <= 50; i += 1) {
      storageB.writeText(`Extra/File-${i}.md`, `Extra ${i}`, 3000);
    }
    const afterAdding50 = await engineB.syncOnce();
    expect(afterAdding50.pushedUpserts).toBe(50);
    expect(afterAdding50.pulledDeletes).toBe(0);
    expect(afterAdding50.bulkDeletePaused?.count).toBe(10);

    const stillPausedAfterDenominatorGrow = await engineB.syncOnce();
    expect(stillPausedAfterDenominatorGrow.pulledDeletes).toBe(0);
    expect(stillPausedAfterDenominatorGrow.bulkDeletePaused?.count).toBe(10);

    // Explicit approval on Peer B executes the deferred inbound deletes cleanly!
    engineB.approvePendingBulkDelete();
    const approvedInbound = await engineB.syncOnce();
    expect(approvedInbound.bulkDeletePaused).toBeNull();
    expect(approvedInbound.pulledDeletes).toBe(10);
    expect(approvedInbound.trackedFileCount).toBe(53);
    expect(storageB.files.size).toBe(53);
  });
});
