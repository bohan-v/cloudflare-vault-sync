import {
  type CommitRevisionRequest,
  createErrorEnvelope,
  type WireRevisionRecord,
} from "@ocs/protocol";
import { describe, expect, it } from "vitest";
import {
  BACKUP_ARCHIVE_MAGIC,
  exportEncryptedBackup,
  generateVaultMasterKey,
  type HttpTransport,
  listDeletedFiles,
  listFileRevisions,
  readRevisionBytes,
  restoreEncryptedBackup,
  restoreRevision,
  runRetentionGc,
  SyncEngine,
  utf8Decode,
  utf8Encode,
  type VaultFileStat,
  type VaultStorage,
} from "../src/index.js";

class BackupTestStorage implements VaultStorage {
  readonly files = new Map<
    string,
    { bytes: Uint8Array<ArrayBuffer>; mtime: number; ctime: number }
  >();

  put(
    path: string,
    content: string | Uint8Array,
    mtime = 1700000000000,
    ctime = 1690000000000,
  ): void {
    const raw = typeof content === "string" ? utf8Encode(content) : content;
    const copy = new Uint8Array(raw.byteLength);
    copy.set(raw);
    this.files.set(path, { bytes: copy, mtime, ctime });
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
    opts?: { readonly mtime?: number; readonly ctime?: number },
  ): Promise<void> {
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    this.files.set(path, {
      bytes: copy,
      mtime: opts?.mtime ?? 0,
      ctime: opts?.ctime ?? 0,
    });
  }

  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }
}

const FAST_ARGON2 = { t: 1, m: 64, p: 1 } as const;

describe("@ocs/sync-core Wave 3A standalone OCSBAK01 encrypted backup archives", () => {
  it("exports OCSBAK01 archives (both VMK and passphrase modes), rejects tampering before writing, and restores 100% offline", async () => {
    const source = new BackupTestStorage();
    source.put(
      "Cafe\u0301/Journal.md",
      "# Café Journal\nOffline-recoverable E2EE backup!",
      12345,
      10000,
    );
    source.put("Empty.md", "", 22222, 11111);
    const bin = new Uint8Array([0x00, 0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x42]);
    source.put("Assets/icon.bin", bin, 33333, 12222);
    // Excluded paths must never enter backup archives
    source.put(".obsidian/plugins/x/data.json", '{"secret":1}');
    source.put(".trash/Old.md", "trash");
    source.put(".DS_Store", "junk");

    const vmk = generateVaultMasterKey();
    const wrongVmk = generateVaultMasterKey();

    // 1. VMK-encrypted archive
    const vmkArchive = await exportEncryptedBackup({
      vaultId: "vault-backup-test",
      vaultStorage: source,
      vaultMasterKey: vmk,
      clock: { now: () => Date.UTC(2026, 3, 18, 18, 0, 0) },
    });

    const magicHeader = utf8Decode(vmkArchive.subarray(0, 8));
    expect(magicHeader).toBe(BACKUP_ARCHIVE_MAGIC);
    // Zero plaintext leakage inside encrypted archive
    expect(utf8Decode(new Uint8Array(vmkArchive.filter((b) => b >= 32 && b < 127)))).not.toContain(
      "Offline-recoverable",
    );

    const emptyTarget = new BackupTestStorage();

    // Rejects wrong VMK without touching target VaultStorage
    await expect(
      restoreEncryptedBackup({
        archiveBytes: vmkArchive,
        vaultStorage: emptyTarget,
        vaultMasterKey: wrongVmk,
      }),
    ).rejects.toThrow();
    expect(emptyTarget.files.size).toBe(0);

    // Rejects tampered magic header
    const badMagic = new Uint8Array(vmkArchive);
    badMagic[0] = 0x58;
    await expect(
      restoreEncryptedBackup({
        archiveBytes: badMagic,
        vaultStorage: emptyTarget,
        vaultMasterKey: vmk,
      }),
    ).rejects.toThrow(/OCSBAK01/);
    expect(emptyTarget.files.size).toBe(0);

    // Rejects 1-byte tampered header JSON (caught by AAD binding!)
    const tamperedHeader = new Uint8Array(vmkArchive);
    tamperedHeader[15] = (tamperedHeader[15] ?? 0) ^ 0x01;
    await expect(
      restoreEncryptedBackup({
        archiveBytes: tamperedHeader,
        vaultStorage: emptyTarget,
        vaultMasterKey: vmk,
      }),
    ).rejects.toThrow();
    expect(emptyTarget.files.size).toBe(0);

    // Rejects 1-byte tampered ciphertext
    const tamperedCipher = new Uint8Array(vmkArchive);
    tamperedCipher[tamperedCipher.byteLength - 5] =
      (tamperedCipher[tamperedCipher.byteLength - 5] ?? 0) ^ 0xff;
    await expect(
      restoreEncryptedBackup({
        archiveBytes: tamperedCipher,
        vaultStorage: emptyTarget,
        vaultMasterKey: vmk,
      }),
    ).rejects.toThrow();
    expect(emptyTarget.files.size).toBe(0);

    // Clean offline restore into empty VaultStorage!
    const restoredVmk = await restoreEncryptedBackup({
      archiveBytes: vmkArchive,
      vaultStorage: emptyTarget,
      vaultMasterKey: vmk,
      expectedVaultId: "vault-backup-test",
    });
    expect(restoredVmk).toEqual({
      vaultId: "vault-backup-test",
      exportedAt: "2026-04-18T18:00:00.000Z",
      restoredFiles: 3,
    });
    expect(emptyTarget.readText("Caf\u00e9/Journal.md")).toBe(
      "# Café Journal\nOffline-recoverable E2EE backup!",
    );
    expect(emptyTarget.readText("Empty.md")).toBe("");
    expect(await emptyTarget.readBinary("Assets/icon.bin")).toEqual(bin);
    expect((await emptyTarget.stat("Caf\u00e9/Journal.md"))?.mtime).toBe(12345);
    expect(emptyTarget.files.has(".obsidian/plugins/x/data.json")).toBe(false);

    // 2. Passphrase-wrapped standalone archive -> restored using ONLY passphrase!
    const passArchive = await exportEncryptedBackup({
      vaultId: "vault-passphrase-test",
      vaultStorage: source,
      passphrase: "correct horse battery staple",
      argon2Params: FAST_ARGON2,
    });
    const passTarget = new BackupTestStorage();
    await expect(
      restoreEncryptedBackup({
        archiveBytes: passArchive,
        vaultStorage: passTarget,
        passphrase: "wrong passphrase",
      }),
    ).rejects.toThrow();
    expect(passTarget.files.size).toBe(0);

    const restoredPass = await restoreEncryptedBackup({
      archiveBytes: passArchive,
      vaultStorage: passTarget,
      passphrase: "correct horse battery staple",
    });
    expect(restoredPass.restoredFiles).toBe(3);
    expect(passTarget.readText("Caf\u00e9/Journal.md")).toBe(
      "# Café Journal\nOffline-recoverable E2EE backup!",
    );

    // Explicit passphrase takes precedence over an unrelated or ambient vaultMasterKey:
    // wrong passphrase must still reject, and right passphrase must unwrap across vaults.
    const crossVaultTarget = new BackupTestStorage();
    const passArchiveWithKnownVmk = await exportEncryptedBackup({
      vaultId: "vault-passphrase-known-vmk",
      vaultStorage: source,
      vaultMasterKey: vmk,
      passphrase: "correct horse battery staple",
      argon2Params: FAST_ARGON2,
    });
    await expect(
      restoreEncryptedBackup({
        archiveBytes: passArchiveWithKnownVmk,
        vaultStorage: crossVaultTarget,
        vaultMasterKey: vmk,
        passphrase: "wrong passphrase",
      }),
    ).rejects.toThrow();
    expect(crossVaultTarget.files.size).toBe(0);

    const restoredCrossVault = await restoreEncryptedBackup({
      archiveBytes: passArchiveWithKnownVmk,
      vaultStorage: crossVaultTarget,
      vaultMasterKey: wrongVmk,
      passphrase: "correct horse battery staple",
    });
    expect(restoredCrossVault.restoredFiles).toBe(3);
  });

  it("lists decrypted revision history, lists soft-deleted files, reads historical bytes, and restores revisions cleanly", async () => {
    const blobs = new Map<string, Uint8Array<ArrayBuffer>>();
    const revisions: WireRevisionRecord[] = [];
    const headByFile = new Map<string, WireRevisionRecord>();

    const transport: HttpTransport = async (url, init) => {
      const parsed = new URL(url);
      const method = init?.method ?? "GET";
      const jsonRes = (status: number, body: unknown) => {
        const text = JSON.stringify(body);
        return {
          status,
          ok: status >= 200 && status < 300,
          json: async () => body,
          text: async () => text,
        };
      };

      const blobMatch = /\/blobs\/([0-9a-f]{64})$/.exec(parsed.pathname);
      if (blobMatch?.[1]) {
        const sha = blobMatch[1];
        if (method === "PUT") {
          const raw = init?.body as Uint8Array;
          const copy = new Uint8Array(raw.byteLength);
          copy.set(raw);
          blobs.set(sha, copy);
          return jsonRes(201, {
            blobId: sha,
            cipherSha256: sha,
            cipherSize: copy.byteLength,
            alreadyExisted: false,
          });
        }
        const stored = blobs.get(sha);
        if (!stored) return jsonRes(404, createErrorEnvelope("not_found", "Missing", false));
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
        const currentRev = headByFile.get(req.fileId)?.fileRev ?? 0;
        const rec: WireRevisionRecord = {
          vaultSeq: revisions.length + 1,
          fileId: req.fileId,
          fileRev: currentRev + 1,
          parentRev: currentRev,
          op: req.op,
          metaCiphertext: req.metaCiphertext,
          blobId: req.blobId,
          cipherSha256: req.cipherSha256,
          cipherSize: req.cipherSize,
          committedByDeviceId: "dev_hist",
          committedAt: "2026-04-18T12:00:00.000Z",
        };
        revisions.push(rec);
        headByFile.set(req.fileId, rec);
        return jsonRes(200, {
          outcome: "committed",
          vaultSeq: rec.vaultSeq,
          fileId: rec.fileId,
          fileRev: rec.fileRev,
          committedAt: rec.committedAt,
          replayed: false,
        });
      }
      if (parsed.pathname.endsWith("/changes")) {
        const since = Number(parsed.searchParams.get("since") ?? "0");
        return jsonRes(200, {
          vaultSeq: revisions.length,
          changes: revisions.filter((r) => r.vaultSeq > since),
          hasMore: false,
        });
      }
      const histMatch = /\/files\/([^/]+)\/revisions$/.exec(parsed.pathname);
      if (histMatch?.[1] && method === "GET") {
        const fid = decodeURIComponent(histMatch[1]);
        return jsonRes(200, {
          fileId: fid,
          revisions: revisions
            .filter((r) => r.fileId === fid)
            .sort((a, b) => b.fileRev - a.fileRev),
        });
      }
      if (parsed.pathname.endsWith("/deleted") && method === "GET") {
        return jsonRes(200, {
          deletedFiles: [...headByFile.values()].filter((r) => r.op === "delete"),
        });
      }
      if (parsed.pathname.endsWith("/maintenance/gc") && method === "POST") {
        return jsonRes(200, {
          retentionDays: 30,
          cutoffAt: "2026-03-19T12:00:00.000Z",
          purgedRevisionCount: 0,
          purgedBlobCount: 0,
        });
      }
      return jsonRes(404, createErrorEnvelope("not_found", "Unknown", false));
    };

    const vmk = generateVaultMasterKey();
    const storage = new BackupTestStorage();
    storage.put("Notes/Spec.md", "Spec v1", 1000);
    storage.put("Notes/SoftDel.md", "Recover me!", 1000);

    const engine = new SyncEngine({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-hist-client",
      deviceToken: "ocs_dev_hist_1234567890abcdef",
      vaultMasterKey: vmk,
      vaultStorage: storage,
      transport,
    });
    await engine.syncOnce();
    const snap = await engine.getStateSnapshot();
    const specId = snap.filesByPath["Notes/Spec.md"]!.fileId;

    storage.put("Notes/Spec.md", "Spec v2", 2000);
    await storage.remove("Notes/SoftDel.md");
    await engine.syncOnce();

    const specHistory = await listFileRevisions({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-hist-client",
      deviceToken: "ocs_dev_hist_1234567890abcdef",
      vaultMasterKey: vmk,
      fileId: specId,
      transport,
    });
    expect(specHistory.map((r) => r.fileRev)).toEqual([2, 1]);
    expect(
      utf8Decode(
        await readRevisionBytes({
          serverUrl: "https://sync.example.com",
          vaultId: "vault-hist-client",
          deviceToken: "ocs_dev_hist_1234567890abcdef",
          vaultMasterKey: vmk,
          fileId: specId,
          fileRev: 1,
          transport,
        }),
      ),
    ).toBe("Spec v1");

    const deleted = await listDeletedFiles({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-hist-client",
      deviceToken: "ocs_dev_hist_1234567890abcdef",
      vaultMasterKey: vmk,
      transport,
    });
    expect(deleted).toHaveLength(1);
    expect(deleted[0]?.normalizedPath).toBe("Notes/SoftDel.md");

    // Restore soft-deleted file to a custom targetPath AND restore Spec.md to rev 1
    await restoreRevision({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-hist-client",
      deviceToken: "ocs_dev_hist_1234567890abcdef",
      vaultMasterKey: vmk,
      vaultStorage: storage,
      fileId: deleted[0]!.fileId,
      fileRev: deleted[0]!.fileRev,
      targetPath: "Restored/SoftDel.md",
      transport,
    });
    await restoreRevision({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-hist-client",
      deviceToken: "ocs_dev_hist_1234567890abcdef",
      vaultMasterKey: vmk,
      vaultStorage: storage,
      fileId: specId,
      fileRev: 1,
      transport,
    });

    expect(storage.readText("Restored/SoftDel.md")).toBe("Recover me!");
    expect(storage.readText("Notes/Spec.md")).toBe("Spec v1");

    const gcRes = await runRetentionGc({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-hist-client",
      authToken: "ocs_dev_hist_1234567890abcdef",
      transport,
    });
    expect(gcRes.retentionDays).toBe(30);
  });
});
