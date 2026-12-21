import {
  type CommitRevisionRequest,
  createErrorEnvelope,
  type WireRevisionRecord,
} from "@ocs/protocol";
import { describe, expect, it } from "vitest";
import {
  deriveVaultSubkeys,
  encryptRevisionMetadata,
  generateVaultMasterKey,
  type HttpTransport,
  sha256Hex,
  SyncEngine,
  utf8Decode,
  utf8Encode,
  type VaultFileStat,
  type VaultStorage,
} from "../src/index.js";

class MemoryVaultStorage implements VaultStorage {
  readonly files = new Map<
    string,
    { bytes: Uint8Array<ArrayBuffer>; mtime: number; ctime: number }
  >();

  writeText(path: string, content: string, mtime = 1_700_000_000_000): void {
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
    if (!entry) return null;
    return { size: entry.bytes.byteLength, mtime: entry.mtime, ctime: entry.ctime };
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
    const now = 1_700_000_000_000;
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

class FakeZeroKnowledgeServer {
  readonly blobs = new Map<string, Uint8Array<ArrayBuffer>>();
  readonly revisions: WireRevisionRecord[] = [];
  readonly headByFile = new Map<string, WireRevisionRecord>();
  blobPutCalls = 0;

  readonly transport: HttpTransport = async (url, init) => {
    const parsed = new URL(url);
    const method = init?.method ?? "GET";
    const blobMatch = /^\/v1\/vaults\/[^/]+\/blobs\/([0-9a-f]{64})$/.exec(parsed.pathname);
    if (blobMatch?.[1] && method === "PUT") {
      this.blobPutCalls += 1;
      const sha = blobMatch[1];
      const bytes =
        init?.body instanceof Uint8Array ? new Uint8Array(init.body) : new Uint8Array(0);
      const alreadyExisted = this.blobs.has(sha);
      this.blobs.set(sha, bytes);
      const body = { blobId: sha, cipherSha256: sha, cipherSize: bytes.byteLength, alreadyExisted };
      return this.jsonRes(alreadyExisted ? 200 : 201, body);
    }
    if (blobMatch?.[1] && method === "GET") {
      const stored = this.blobs.get(blobMatch[1]);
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
      if (req.op === "upsert" && (!req.blobId || !this.blobs.has(req.blobId))) {
        return this.jsonRes(400, createErrorEnvelope("blob_missing", "Blob missing in R2", false));
      }
      const head = this.headByFile.get(req.fileId);
      const currentRev = head?.fileRev ?? 0;
      if (currentRev !== req.expectedBaseRev && head) {
        return this.jsonRes(409, {
          outcome: "conflict",
          currentFileRev: currentRev,
          headRevision: head,
        });
      }
      const nextSeq = this.revisions.length + 1;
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
        committedAt: "2026-04-17T12:00:00.000Z",
      };
      this.revisions.push(rec);
      this.headByFile.set(req.fileId, rec);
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
      const limit = Number(parsed.searchParams.get("limit") ?? "100");
      const filtered = this.revisions.filter((r) => r.vaultSeq > since);
      return this.jsonRes(200, {
        vaultSeq: this.revisions.length,
        changes: filtered.slice(0, limit),
        hasMore: filtered.length > limit,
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

describe("@ocs/sync-core SyncEngine E2EE round-trip, dedup, tamper rejection & EchoGuard", () => {
  it("syncs Markdown, 0-byte empty notes, binary PNGs, NFD/NFC paths, renames, and deduplicates blobs with 0 R2 re-uploads", async () => {
    const server = new FakeZeroKnowledgeServer();
    const vmk = generateVaultMasterKey();
    const storageA = new MemoryVaultStorage();
    const storageB = new MemoryVaultStorage();

    // Peer A has an APFS NFD note, a 0-byte empty note, a binary PNG, and excluded .obsidian/.DS_Store files
    storageA.writeText("Cafe\u0301/Hello.md", "# Bonjour Café\nZero-knowledge sync!");
    storageA.writeText("Empty.md", "");
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef,
    ]);
    await storageA.writeBinary("Attachments/diagram.png", pngBytes);
    storageA.writeText(
      ".obsidian/plugins/cloudflare-vault-sync/data.json",
      '{"secret":"never-sync"}',
    );
    storageA.writeText(".DS_Store", "mac-junk");

    const engineA = new SyncEngine({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-1",
      deviceToken: "ocs_dev_tokenA_1234567890abcdef",
      vaultMasterKey: vmk,
      vaultStorage: storageA,
      transport: server.transport,
    });
    const engineB = new SyncEngine({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-1",
      deviceToken: "ocs_dev_tokenB_1234567890abcdef",
      vaultMasterKey: vmk,
      vaultStorage: storageB,
      transport: server.transport,
    });

    const push1 = await engineA.syncOnce();
    expect(push1).toMatchObject({
      pushedUpserts: 3,
      uploadedBlobs: 3,
      deduplicatedBlobs: 0,
      trackedFileCount: 3,
      conflicts: [],
    });
    expect(server.blobPutCalls).toBe(3);

    // Peer B pulls all 3 files; NFD path from Peer A arrives normalized as NFC on Peer B!
    const pull1 = await engineB.syncOnce();
    expect(pull1).toMatchObject({
      pulledUpserts: 3,
      pushedUpserts: 0,
      trackedFileCount: 3,
      conflicts: [],
    });
    expect(storageB.readText("Caf\u00e9/Hello.md")).toBe("# Bonjour Café\nZero-knowledge sync!");
    expect(storageB.readText("Empty.md")).toBe("");
    expect(await storageB.readBinary("Attachments/diagram.png")).toEqual(pngBytes);
    expect(storageB.files.has(".obsidian/plugins/cloudflare-vault-sync/data.json")).toBe(false);

    // EchoGuard suppresses async watcher notifications for the inbound write, but allows real edits!
    expect(await engineB.isSuppressedLocalEvent("Caf\u00e9/Hello.md")).toBe(true);

    // Peer A renames Caf\u00e9/Hello.md -> Archive/Hello.md AND duplicates diagram.png -> Archive/copy.png
    storageA.files.delete("Cafe\u0301/Hello.md");
    storageA.writeText("Archive/Hello.md", "# Bonjour Café\nZero-knowledge sync!");
    await storageA.writeBinary("Archive/copy.png", pngBytes);

    const pushDedup = await engineA.syncOnce();
    expect(pushDedup).toMatchObject({
      pushedUpserts: 2,
      pushedDeletes: 0,
      uploadedBlobs: 0,
      deduplicatedBlobs: 2,
      trackedFileCount: 4,
    });
    // Zero new R2 PUTs occurred for both the move AND the duplicate binary attachment!
    expect(server.blobPutCalls).toBe(3);

    // Peer B pulls the rename + duplicate attachment cleanly and deletes old path!
    const pullDedup = await engineB.syncOnce();
    expect(pullDedup.pulledUpserts).toBe(2);
    expect(storageB.files.has("Caf\u00e9/Hello.md")).toBe(false);
    expect(storageB.readText("Archive/Hello.md")).toBe("# Bonjour Café\nZero-knowledge sync!");
    expect(await storageB.readBinary("Archive/copy.png")).toEqual(pngBytes);

    // Peer B deletes Empty.md -> propagates tombstone to Peer A
    await storageB.remove("Empty.md");
    const pushDel = await engineB.syncOnce();
    expect(pushDel.pushedDeletes).toBe(1);

    const pullDel = await engineA.syncOnce();
    expect(pullDel.pulledDeletes).toBe(1);
    expect(storageA.files.has("Empty.md")).toBe(false);
  });

  it("rejects tampered R2 ciphertext and forbidden remote paths BEFORE touching local VaultStorage", async () => {
    const server = new FakeZeroKnowledgeServer();
    const vmk = generateVaultMasterKey();
    const storageA = new MemoryVaultStorage();
    const storageB = new MemoryVaultStorage();

    storageA.writeText("Secret.md", "Untampered secret");
    const engineA = new SyncEngine({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-tamper",
      deviceToken: "ocs_dev_tokenA_1234567890abcdef",
      vaultMasterKey: vmk,
      vaultStorage: storageA,
      transport: server.transport,
    });
    await engineA.syncOnce();

    // Corrupt 1 bit of ciphertext in R2!
    const [sha, rawCipher] = [...server.blobs.entries()][0]!;
    const corrupted = new Uint8Array(rawCipher);
    corrupted[corrupted.byteLength - 1] = (corrupted[corrupted.byteLength - 1] ?? 0) ^ 0x01;
    server.blobs.set(sha, corrupted);

    const engineB = new SyncEngine({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-tamper",
      deviceToken: "ocs_dev_tokenB_1234567890abcdef",
      vaultMasterKey: vmk,
      vaultStorage: storageB,
      transport: server.transport,
    });

    await expect(engineB.syncOnce()).rejects.toThrow(/integrity mismatch/i);
    expect(storageB.files.size).toBe(0);

    // Restore valid blob, then inject a poisoned revision claiming path ".obsidian/plugins/evil/main.js"
    server.blobs.set(sha, rawCipher);
    const subkeys = await deriveVaultSubkeys(vmk);
    await expect(
      encryptRevisionMetadata(
        subkeys.metadataKey,
        {
          normalizedPath: ".obsidian/plugins/evil/main.js",
          mtime: 1,
          ctime: 1,
          plainSize: 4,
          plainSha256: await sha256Hex(utf8Encode("evil")),
          deleted: false,
        },
        { vaultId: "vault-tamper", fileId: "file_evil", rev: 1 },
      ),
    ).rejects.toThrow(/Invalid metadata normalizedPath/);
  });

  it("materializes deterministic conflict copies on concurrent edits and converges both peers automatically without data loss", async () => {
    const server = new FakeZeroKnowledgeServer();
    const vmk = generateVaultMasterKey();
    const storageA = new MemoryVaultStorage();
    const storageB = new MemoryVaultStorage();

    storageA.writeText("Shared.md", "Base v1", 1000);
    const engineA = new SyncEngine({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-conflict",
      deviceToken: "ocs_dev_tokenA_1234567890abcdef",
      deviceId: "dev_peerA001",
      vaultMasterKey: vmk,
      vaultStorage: storageA,
      transport: server.transport,
      clock: { now: () => Date.UTC(2026, 3, 18, 14, 30, 25) },
    });
    const engineB = new SyncEngine({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-conflict",
      deviceToken: "ocs_dev_tokenB_1234567890abcdef",
      deviceId: "dev_peerB002",
      vaultMasterKey: vmk,
      vaultStorage: storageB,
      transport: server.transport,
      clock: { now: () => Date.UTC(2026, 3, 18, 14, 30, 25) },
    });

    await engineA.syncOnce();
    await engineB.syncOnce();

    // Both peers edit Shared.md concurrently offline
    storageA.writeText("Shared.md", "Peer A edit v2", 2000);
    storageB.writeText("Shared.md", "Peer B divergent edit v2", 2000);

    await engineA.syncOnce();
    const conflictCycle = await engineB.syncOnce();

    const expectedCopyPath = "Shared (Conflict 2026-04-18 143025 peerB002).md";
    expect(conflictCycle.conflicts).toEqual([]);
    expect(conflictCycle.preservedConflictCount).toBe(1);
    expect(conflictCycle.preservedConflicts).toEqual([
      expect.objectContaining({
        originalPath: "Shared.md",
        conflictCopyPath: expectedCopyPath,
        resolution: "conflict_copy",
      }),
    ]);
    // Canonical path holds winning remote head; Peer B's divergent edit is preserved in conflict copy!
    expect(storageB.readText("Shared.md")).toBe("Peer A edit v2");
    expect(storageB.readText(expectedCopyPath)).toBe("Peer B divergent edit v2");

    // Peer A pulls the outbound conflict copy -> both peers converge to identical vault state!
    storageA.writeText("Healthy.md", "Healthy sibling content", 3000);
    const convergeA = await engineA.syncOnce();
    expect(convergeA.conflicts).toEqual([]);
    expect(storageA.readText("Shared.md")).toBe("Peer A edit v2");
    expect(storageA.readText(expectedCopyPath)).toBe("Peer B divergent edit v2");

    const nextCycleB = await engineB.syncOnce();
    expect(storageB.readText("Healthy.md")).toBe("Healthy sibling content");
    expect(nextCycleB.conflicts).toEqual([]);
  });

  it("preserves old-path edits on remote rename, restores remote edits over pending local deletes, collapses superseded revisions on reload, and excludes customConfigDir from case collisions", async () => {
    const server = new FakeZeroKnowledgeServer();
    const vmk = generateVaultMasterKey();
    const storageA = new MemoryVaultStorage();
    const storageB = new MemoryVaultStorage();

    storageA.writeText("Notes/MoveMe.md", "Original v1", 1000);
    storageA.writeText("Notes/DeleteMe.md", "Delete candidate v1", 1000);
    storageA.writeText("MultiRev.md", "Rev 1", 1000);

    const engineA = new SyncEngine({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-edge-cases",
      deviceToken: "ocs_dev_tokenA_1234567890abcdef",
      deviceId: "dev_alpha",
      vaultMasterKey: vmk,
      vaultStorage: storageA,
      transport: server.transport,
      customConfigDir: ".obsidian-mobile",
      clock: { now: () => Date.UTC(2026, 3, 18, 9, 0, 0) },
    });
    const engineB = new SyncEngine({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-edge-cases",
      deviceToken: "ocs_dev_tokenB_1234567890abcdef",
      deviceId: "dev_bravo",
      vaultMasterKey: vmk,
      vaultStorage: storageB,
      transport: server.transport,
      customConfigDir: ".obsidian-mobile",
      clock: { now: () => Date.UTC(2026, 3, 18, 9, 0, 0) },
    });

    await engineA.syncOnce();
    await engineB.syncOnce();

    // 1. Peer A renames Notes/MoveMe.md -> Archive/Moved.md, AND updates Notes/DeleteMe.md
    storageA.files.delete("Notes/MoveMe.md");
    storageA.writeText("Archive/Moved.md", "Original v1", 2000);
    storageA.writeText("Notes/DeleteMe.md", "Remote update v2", 2000);
    storageA.writeText("MultiRev.md", "Rev 2", 2000);
    await engineA.syncOnce();
    storageA.writeText("MultiRev.md", "Rev 3 final", 3000);
    await engineA.syncOnce();

    // Meanwhile Peer B locally edited Notes/MoveMe.md AND locally deleted Notes/DeleteMe.md!
    storageB.writeText("Notes/MoveMe.md", "Peer B local uncommitted edit", 2500);
    await storageB.remove("Notes/DeleteMe.md");

    // Also add excluded .obsidian-mobile/appearance.json alongside syncable Appearance.json
    storageB.writeText(".obsidian-mobile/appearance.json", '{"theme":"dark"}', 2500);
    storageB.writeText("Appearance.json", '{"note":true}', 2500);

    const resB = await engineB.syncOnce();
    const moveConflictCopy = "Notes/MoveMe (Conflict 2026-04-18 090000 bravo).md";
    expect(resB.conflicts).toEqual([]);
    // Uncommitted edit at old path is preserved in conflict copy while Archive/Moved.md lands cleanly!
    expect(storageB.readText(moveConflictCopy)).toBe("Peer B local uncommitted edit");
    expect(storageB.readText("Archive/Moved.md")).toBe("Original v1");
    expect(storageB.files.has("Notes/MoveMe.md")).toBe(false);
    // Remote edit vs local uncommitted delete materializes the newer remote edit back onto disk!
    expect(storageB.readText("Notes/DeleteMe.md")).toBe("Remote update v2");
    expect(resB.preservedConflictCount).toBe(2);
    // MultiRev.md fast-forwarded directly to Rev 3, and Appearance.json + conflict copy synced!
    expect(storageB.readText("MultiRev.md")).toBe("Rev 3 final");
    expect(resB.pushedUpserts).toBe(2);

    // 2. Fresh InMemorySyncStateStore reload on a vault that already holds head files converges with 0 conflicts!
    const reloadedStorage = new MemoryVaultStorage();
    reloadedStorage.writeText("Archive/Moved.md", "Original v1", 9000);
    reloadedStorage.writeText(moveConflictCopy, "Peer B local uncommitted edit", 9000);
    reloadedStorage.writeText("Notes/DeleteMe.md", "Remote update v2", 9000);
    reloadedStorage.writeText("MultiRev.md", "Rev 3 final", 9000);
    reloadedStorage.writeText("Appearance.json", '{"note":true}', 9000);

    const reloadedEngine = new SyncEngine({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-edge-cases",
      deviceToken: "ocs_dev_tokenReload_1234567890abcdef",
      vaultMasterKey: vmk,
      vaultStorage: reloadedStorage,
      transport: server.transport,
    });
    const reloadRes = await reloadedEngine.syncOnce();
    expect(reloadRes.conflicts).toEqual([]);
    expect(reloadRes.pushedUpserts).toBe(0);
    expect(reloadRes.trackedFileCount).toBe(5);
  });

  it("preserves files on APFS-like case-insensitive / normalization-insensitive storage across case-only renames and NFD->NFC remote updates", async () => {
    class ApfsLikeVaultStorage implements VaultStorage {
      private readonly entries = new Map<
        string,
        { rawPath: string; bytes: Uint8Array<ArrayBuffer>; mtime: number; ctime: number }
      >();

      private apfsKey(p: string): string {
        return p.normalize("NFD").toLowerCase();
      }

      writeRawText(rawPath: string, text: string, mtime = 1000): void {
        const key = this.apfsKey(rawPath);
        const prev = this.entries.get(key);
        this.entries.set(key, {
          rawPath: prev?.rawPath ?? rawPath,
          bytes: utf8Encode(text),
          mtime,
          ctime: prev?.ctime ?? mtime,
        });
      }

      readText(p: string): string | null {
        const entry = this.entries.get(this.apfsKey(p));
        return entry ? utf8Decode(entry.bytes) : null;
      }

      rawPaths(): string[] {
        return [...this.entries.values()].map((e) => e.rawPath).sort();
      }

      async listFiles(): Promise<readonly string[]> {
        return this.rawPaths();
      }

      async stat(p: string): Promise<VaultFileStat | null> {
        const entry = this.entries.get(this.apfsKey(p));
        return entry
          ? { size: entry.bytes.byteLength, mtime: entry.mtime, ctime: entry.ctime }
          : null;
      }

      async readBinary(p: string): Promise<Uint8Array<ArrayBuffer>> {
        const entry = this.entries.get(this.apfsKey(p));
        if (!entry) throw new Error(`ENOENT: ${p}`);
        return new Uint8Array(entry.bytes);
      }

      async writeBinary(
        p: string,
        data: Uint8Array<ArrayBuffer>,
        opts?: { readonly mtime?: number; readonly ctime?: number },
      ): Promise<void> {
        const key = this.apfsKey(p);
        const prev = this.entries.get(key);
        const copy = new Uint8Array(data.byteLength);
        copy.set(data);
        this.entries.set(key, {
          rawPath: prev?.rawPath ?? p,
          bytes: copy,
          mtime: opts?.mtime ?? 2000,
          ctime: opts?.ctime ?? prev?.ctime ?? 2000,
        });
      }

      async remove(p: string): Promise<void> {
        this.entries.delete(this.apfsKey(p));
      }
    }

    const server = new FakeZeroKnowledgeServer();
    const vmk = generateVaultMasterKey();
    const macApfs = new ApfsLikeVaultStorage();
    const linuxExt4 = new MemoryVaultStorage();

    const nfdCafe = "Notes/Cafe\u0301-Re\u0301sume\u0301.md".normalize("NFD");
    const nfcCafe = nfdCafe.normalize("NFC");
    macApfs.writeRawText(nfdCafe, "Initial from APFS", 1000);
    macApfs.writeRawText("Docs/readme.md", "v1 lowercase", 1000);

    const macEngine = new SyncEngine({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-apfs-ext4",
      deviceToken: "ocs_dev_mac_1234567890abcdef",
      vaultMasterKey: vmk,
      vaultStorage: macApfs,
      transport: server.transport,
    });
    const linuxEngine = new SyncEngine({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-apfs-ext4",
      deviceToken: "ocs_dev_linux_1234567890abcdef",
      vaultMasterKey: vmk,
      vaultStorage: linuxExt4,
      transport: server.transport,
    });

    await macEngine.syncOnce();
    await linuxEngine.syncOnce();
    expect(linuxExt4.readText(nfcCafe)).toBe("Initial from APFS");
    expect(linuxExt4.readText("Docs/readme.md")).toBe("v1 lowercase");

    // Linux updates NFC note AND performs a case-only rename Docs/readme.md -> Docs/Readme.md
    linuxExt4.writeText(nfcCafe, "Updated on Linux ext4", 2000);
    await linuxExt4.remove("Docs/readme.md");
    linuxEngine.recordLocalRename("Docs/readme.md", "Docs/Readme.md");
    linuxExt4.writeText("Docs/Readme.md", "v2 TitleCase", 2000);

    await linuxEngine.syncOnce();
    const macPull = await macEngine.syncOnce();

    expect(macPull.conflicts).toEqual([]);
    expect(macPull.trackedFileCount).toBe(2);
    // Neither file was deleted by post-write APFS unlink, and case-only rename updated raw entry!
    expect(macApfs.readText(nfcCafe)).toBe("Updated on Linux ext4");
    expect(macApfs.readText("Docs/Readme.md")).toBe("v2 TitleCase");
    expect(macApfs.rawPaths()).toContain("Docs/Readme.md");

    // Transient writeBinary failure during remote move/case-rename preserves local bytes & retries cleanly
    await linuxExt4.remove("Docs/Readme.md");
    linuxEngine.recordLocalRename("Docs/Readme.md", "Docs/README.md");
    linuxExt4.writeText("Docs/README.md", "v3 AllCaps", 3000);
    await linuxEngine.syncOnce();

    let failOnce = true;
    const origWrite = macApfs.writeBinary.bind(macApfs);
    macApfs.writeBinary = async (p, data, opts) => {
      if (failOnce && p === "Docs/README.md") {
        failOnce = false;
        throw new Error("Simulated ENOSPC during writeBinary");
      }
      await origWrite(p, data, opts);
    };

    await expect(macEngine.syncOnce()).rejects.toThrow(/Simulated ENOSPC/);
    // Rollback restored Docs/Readme.md with v2 TitleCase so retry has zero false conflict!
    expect(macApfs.readText("Docs/Readme.md")).toBe("v2 TitleCase");

    const retryPull = await macEngine.syncOnce();
    expect(retryPull.conflicts).toEqual([]);
    expect(macApfs.readText("Docs/README.md")).toBe("v3 AllCaps");
  });
});
