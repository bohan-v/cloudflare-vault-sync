import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  generateVaultMasterKey,
  pairDevice,
  SyncEngine,
  utf8Encode,
  type VaultFileStat,
  type VaultStorage,
} from "@ocs/sync-core";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertZeroPlaintextLeaksInR2Blobs,
  assertZeroPlaintextLeaksInWireChanges,
  findPlaintextLeakInBytes,
  inspectVaultWireChanges,
  mintVaultPairingCode,
  resolveBootstrapEnrollmentSecret,
  startQaBackendTarget,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function createSimpleVaultStorage(initialFiles: Record<string, string>): VaultStorage {
  const map = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const [k, v] of Object.entries(initialFiles)) {
    map.set(k, utf8Encode(v));
  }
  return {
    listFiles: async () => [...map.keys()],
    stat: async (p): Promise<VaultFileStat | null> => {
      const b = map.get(p);
      return b ? { size: b.byteLength, mtime: 1000, ctime: 1000 } : null;
    },
    readBinary: async (p) => {
      const b = map.get(p);
      if (!b) throw new Error(`ENOENT ${p}`);
      return new Uint8Array(b);
    },
    writeBinary: async (p, data) => {
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      map.set(p, copy);
    },
    remove: async (p) => {
      map.delete(p);
    },
  };
}

describe("backend-storage-inspector", () => {
  it("inspects Miniflare R2 ciphertext + /changes wire envelopes, enforces zero-knowledge sentinels, and injects 1-byte tamper", async () => {
    const workDir = await makeTempDir("ocs-inspector-");
    const backend = await startQaBackendTarget({ target: "local", workDir });

    try {
      expect(backend.inspector).not.toBeNull();
      const inspector = backend.inspector!;
      const vaultId = "vault-inspector-unit";
      const secret = resolveBootstrapEnrollmentSecret(backend);
      const { pairingCode } = await mintVaultPairingCode({
        serverUrl: backend.macosServerUrl,
        vaultId,
        authToken: secret,
      });
      const deviceA = await pairDevice({
        serverUrl: backend.macosServerUrl,
        vaultId,
        pairingCode,
        deviceLabel: "Unit Peer A",
        platform: "macos",
      });

      const vmk = generateVaultMasterKey();
      const storageA = createSimpleVaultStorage({
        "Confidential_Dir_11/TOP_SECRET_NOTE_22.md": "TOP_SECRET_BODY_33",
      });
      const engineA = new SyncEngine({
        serverUrl: backend.macosServerUrl,
        vaultId,
        deviceToken: deviceA.deviceToken,
        vaultMasterKey: vmk,
        vaultStorage: storageA,
      });
      await engineA.syncOnce();

      const sentinels = ["Confidential_Dir_11", "TOP_SECRET_NOTE_22", "TOP_SECRET_BODY_33"];
      const blobs = await inspector.listVaultBlobs(vaultId);
      expect(blobs).toHaveLength(1);
      assertZeroPlaintextLeaksInR2Blobs(blobs, sentinels);

      const wireChanges = await inspectVaultWireChanges({
        serverUrl: backend.macosServerUrl,
        vaultId,
        deviceToken: deviceA.deviceToken,
      });
      expect(wireChanges.changes).toHaveLength(1);
      assertZeroPlaintextLeaksInWireChanges(wireChanges, sentinels);

      // Verify leak detectors actually throw when plaintext appears in bytes or wire records
      expect(() =>
        assertZeroPlaintextLeaksInR2Blobs(
          [
            {
              key: "vaults/v/blobs/bad",
              blobId: "bad",
              size: 18,
              customMetadata: {},
              cipherBytes: utf8Encode("leaked TOP_SECRET_BODY_33 here"),
            },
          ],
          sentinels,
        ),
      ).toThrow(/Zero-knowledge violation/);

      // Also catches case-folded / NFD non-ASCII UTF-8 leaks (e.g. É vs é, em-dash)
      expect(
        findPlaintextLeakInBytes(utf8Encode("prefix cafe\u0301 — 8821 suffix"), ["CAFÉ — 8821"]),
      ).toBe("CAFÉ — 8821");

      // Corrupt 1 byte in R2 and confirm SyncEngine pull rejects it!
      const targetBlob = blobs[0]!;
      const tampered = await inspector.corruptSingleByteInVaultBlob(vaultId, targetBlob.blobId);
      expect(tampered).not.toEqual(targetBlob.cipherBytes);

      const storageB = createSimpleVaultStorage({});
      const engineB = new SyncEngine({
        serverUrl: backend.macosServerUrl,
        vaultId,
        deviceToken: deviceA.deviceToken,
        vaultMasterKey: vmk,
        vaultStorage: storageB,
      });
      await expect(engineB.syncOnce()).rejects.toThrow(/integrity mismatch/i);
      expect(await storageB.listFiles()).toEqual([]);
    } finally {
      await backend.close();
    }
  });
});
