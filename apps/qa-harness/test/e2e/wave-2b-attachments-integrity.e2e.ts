import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertZeroPlaintextLeaksInR2Blobs,
  assertZeroPlaintextLeaksInWireChanges,
  clearHostVaultUserFiles,
  DualObsidianQaCluster,
  ensureLinuxObsidianImage,
  enrollAndPairClusterPeers,
  generateSharedVaultMasterKeyBase64Url,
  inspectVaultWireChanges,
  listHostVaultFiles,
  mintVaultPairingCode,
  normalizeStagingServerUrl,
  readQaPeerSecret,
  resolveBootstrapEnrollmentSecret,
  resolveQaTarget,
  sha256HexOfBytes,
  waitForHostVaultFileAbsent,
  waitForHostVaultFileBytes,
  writeHostVaultFile,
} from "../../src/index.js";

function buildDeterministicPngBytes(sizeBytes = 4_096): Uint8Array<ArrayBuffer> {
  const pngHeader = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const out = new Uint8Array(sizeBytes);
  out.set(pngHeader, 0);
  let state = 0x1234_5678;
  for (let i = pngHeader.length; i < sizeBytes; i += 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    out[i] = state & 0xff;
  }
  return out;
}

function buildLargeBinaryPdfBytes(sizeBytes = 2_726_298): Uint8Array<ArrayBuffer> {
  const prefix = Buffer.from(
    "%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<< /Length 2726200 >>\nstream\n",
    "latin1",
  );
  const suffix = Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1");
  const out = new Uint8Array(sizeBytes);
  out.set(prefix, 0);
  let x = 0x9e37_79b9;
  const endBody = sizeBytes - suffix.byteLength;
  for (let i = prefix.byteLength; i < endBody; i += 1) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  out.set(suffix, endBody);
  return out;
}

function buildHighEntropyBinaryBytes(sizeBytes = 65_537): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(sizeBytes);
  for (let offset = 0; offset < sizeBytes; offset += 65_536) {
    const chunkLen = Math.min(65_536, sizeBytes - offset);
    crypto.getRandomValues(out.subarray(offset, offset + chunkLen));
  }
  // Ensure every possible byte value 0x00..0xff is represented
  for (let b = 0; b < 256; b += 1) {
    out[b] = b;
  }
  return out;
}

describe("Wave 2B — Binary & Large Attachments, Deduplication, Zero-Knowledge Audit & Tamper Rejection", () => {
  let cluster: DualObsidianQaCluster | null = null;
  let zkSeeded: {
    readonly zkVaultId: string;
    readonly bootstrapSecret: string;
    readonly sharedVmk: string;
    readonly sentinels: readonly string[];
    readonly macDeviceToken: string;
  } | null = null;

  beforeAll(async () => {
    const target = resolveQaTarget(process.env.QA_TARGET);
    if (target === "staging") {
      normalizeStagingServerUrl(process.env.QA_STAGING_URL);
    }
    await ensureLinuxObsidianImage();
    cluster = await DualObsidianQaCluster.start({
      target,
      vaultId: `vault-w2b-bin-${randomUUID().slice(0, 12)}`,
    });
  });

  afterAll(async () => {
    if (cluster) {
      await cluster.close();
      cluster = null;
    }
  });

  it("syncs PNG, >= 2.5 MB PDF, and high-entropy binary payloads with exact SHA-256 parity and deduplicates moved/copied attachments in R2", async () => {
    if (!cluster) throw new Error("Cluster failed to start");

    await cluster.runSuite("wave-2b-attachments-dedup", async (activeCluster) => {
      const { macosPeer, linuxDockerPeer, backend } = activeCluster;
      const session = await enrollAndPairClusterPeers({
        backend,
        macosPeer,
        linuxDockerPeer,
      });

      const pngBytes = buildDeterministicPngBytes(4_096);
      const pdfBytes = buildLargeBinaryPdfBytes(2_726_298); // ~2.60 MiB (>= 2.5 MB)
      const entropyBytes = buildHighEntropyBinaryBytes(65_537);
      expect(pdfBytes.byteLength).toBeGreaterThan(2_500_000);

      const [pngSha, pdfSha, entropySha] = await Promise.all([
        sha256HexOfBytes(pngBytes),
        sha256HexOfBytes(pdfBytes),
        sha256HexOfBytes(entropyBytes),
      ]);

      await macosPeer.vaultCreateModify("Assets/diagram.png", pngBytes);
      await writeHostVaultFile(macosPeer.vaultDir, "Papers/Large-Spec.pdf", pdfBytes);
      await writeHostVaultFile(macosPeer.vaultDir, "Raw/high-entropy.bin", entropyBytes);

      const macPush1 = await macosPeer.syncNow();
      expect(macPush1.syncState).toBe("idle");
      expect(macPush1.trackedFileCount).toBe(3);

      const [linuxPng, linuxPdf, linuxEntropy] = await Promise.all([
        waitForHostVaultFileBytes(linuxDockerPeer.vaultDir, "Assets/diagram.png", pngBytes),
        waitForHostVaultFileBytes(linuxDockerPeer.vaultDir, "Papers/Large-Spec.pdf", pdfBytes),
        waitForHostVaultFileBytes(linuxDockerPeer.vaultDir, "Raw/high-entropy.bin", entropyBytes),
      ]);
      expect(await sha256HexOfBytes(linuxPng)).toBe(pngSha);
      expect(await sha256HexOfBytes(linuxPdf)).toBe(pdfSha);
      expect(await sha256HexOfBytes(linuxEntropy)).toBe(entropySha);

      // Also verify reading binary directly through Linux Obsidian's DataAdapter
      const adapterEntropy = await linuxDockerPeer.vaultReadBinary("Raw/high-entropy.bin");
      expect(await sha256HexOfBytes(adapterEntropy)).toBe(entropySha);

      const blobsBeforeDedup = backend.inspector
        ? await backend.inspector.listVaultBlobs(session.vaultId)
        : null;
      if (blobsBeforeDedup !== null) {
        expect(blobsBeforeDedup).toHaveLength(3);
      }

      // Rename/move the 2.6 MB PDF AND create a duplicate copy in a subfolder
      await macosPeer.vaultRename("Papers/Large-Spec.pdf", "Archive/2026/Moved-Spec.pdf");
      await writeHostVaultFile(macosPeer.vaultDir, "Copies/Subfolder/Duplicate-Spec.pdf", pdfBytes);

      const macDedupDiag = await macosPeer.syncNow();
      expect(macDedupDiag.syncState).toBe("idle");
      expect(macDedupDiag.trackedFileCount).toBe(4);

      await waitForHostVaultFileAbsent(linuxDockerPeer.vaultDir, "Papers/Large-Spec.pdf");
      const [movedPdfOnLinux, dupPdfOnLinux] = await Promise.all([
        waitForHostVaultFileBytes(
          linuxDockerPeer.vaultDir,
          "Archive/2026/Moved-Spec.pdf",
          pdfBytes,
        ),
        waitForHostVaultFileBytes(
          linuxDockerPeer.vaultDir,
          "Copies/Subfolder/Duplicate-Spec.pdf",
          pdfBytes,
        ),
      ]);
      expect(await sha256HexOfBytes(movedPdfOnLinux)).toBe(pdfSha);
      expect(await sha256HexOfBytes(dupPdfOnLinux)).toBe(pdfSha);

      await linuxDockerPeer.waitForDiagnostics(
        (d) => d.trackedFileCount === 4 && d.syncState === "idle",
        { label: "Linux converged after PDF move + duplicate" },
      );

      // Assert R2 blob count for this vault did NOT increase (plainSha256 -> blobId dedup!)
      if (backend.inspector && blobsBeforeDedup !== null) {
        const blobsAfterDedup = await backend.inspector.listVaultBlobs(session.vaultId);
        expect(blobsAfterDedup).toHaveLength(blobsBeforeDedup.length);
      }
    });
  });

  async function ensureZkSentinelVaultSeeded(activeCluster: DualObsidianQaCluster) {
    if (zkSeeded !== null) return zkSeeded;
    const { macosPeer, linuxDockerPeer, backend } = activeCluster;
    const zkVaultId = `vault-w2b-zk-${randomUUID().slice(0, 12)}`;
    const bootstrapSecret = resolveBootstrapEnrollmentSecret(backend);
    const sharedVmk = generateSharedVaultMasterKeyBase64Url();

    await Promise.all([
      macosPeer.updateSettings({ vaultId: zkVaultId }),
      linuxDockerPeer.updateSettings({ vaultId: zkVaultId }),
    ]);
    await Promise.all([
      clearHostVaultUserFiles(macosPeer.vaultDir),
      clearHostVaultUserFiles(linuxDockerPeer.vaultDir),
    ]);

    const macCode = await mintVaultPairingCode({
      serverUrl: backend.macosServerUrl,
      vaultId: zkVaultId,
      authToken: bootstrapSecret,
    });
    await macosPeer.pairDevice({
      pairingCode: macCode.pairingCode,
      vaultMasterKeyBase64Url: sharedVmk,
    });

    const secretFolder = "TOP_SECRET_FOLDER_7742";
    const secretTitle = "TOP_SECRET_TITLE_9941";
    const secretBody = "TOP_SECRET_BODY_8821 — zero-knowledge sentinel body payload";
    const sentinels = [secretFolder, secretTitle, "TOP_SECRET_BODY_8821", secretBody];

    await macosPeer.vaultCreateModify(
      `${secretFolder}/${secretTitle}.md`,
      `# ${secretTitle}\n\n${secretBody}\n`,
    );
    const macPush = await macosPeer.syncNow();
    expect(macPush.syncState).toBe("idle");
    expect(macPush.trackedFileCount).toBe(1);

    const macDeviceToken = await readQaPeerSecret(macosPeer, "ocs-device-token", zkVaultId);
    expect(macDeviceToken).toMatch(/^ocs_dev_/);
    zkSeeded = {
      zkVaultId,
      bootstrapSecret,
      sharedVmk,
      sentinels,
      macDeviceToken: macDeviceToken ?? "",
    };
    return zkSeeded;
  }

  it("verifies zero plaintext leaks in /changes wire payloads", async () => {
    if (!cluster) throw new Error("Cluster failed to start");

    await cluster.runSuite("wave-2b-zk-wire-audit", async (activeCluster) => {
      const seeded = await ensureZkSentinelVaultSeeded(activeCluster);
      const wireChanges = await inspectVaultWireChanges({
        serverUrl: activeCluster.backend.macosServerUrl,
        vaultId: seeded.zkVaultId,
        deviceToken: seeded.macDeviceToken,
      });
      expect(wireChanges.changes).toHaveLength(1);
      assertZeroPlaintextLeaksInWireChanges(wireChanges, seeded.sentinels);
    });
  });

  describe.skipIf(resolveQaTarget(process.env.QA_TARGET) === "staging")(
    "local Miniflare R2 storage inspection & ciphertext tamper rejection",
    () => {
      it("verifies zero plaintext leaks in raw R2 objects and rejects 1-byte tampered ciphertext before writing to disk", async () => {
        if (!cluster) throw new Error("Cluster failed to start");

        await cluster.runSuite("wave-2b-r2-tamper-rejection", async (activeCluster) => {
          const { linuxDockerPeer, backend } = activeCluster;
          if (!backend.inspector) throw new Error("Expected LocalBackendInspector on local target");
          const seeded = await ensureZkSentinelVaultSeeded(activeCluster);

          const storedBlobs = await backend.inspector.listVaultBlobs(seeded.zkVaultId);
          expect(storedBlobs).toHaveLength(1);
          assertZeroPlaintextLeaksInR2Blobs(storedBlobs, seeded.sentinels);

          const targetBlob = storedBlobs[0];
          if (!targetBlob) throw new Error("Missing stored blob");
          await backend.inspector.corruptSingleByteInVaultBlob(seeded.zkVaultId, targetBlob.blobId);

          const linuxCode = await mintVaultPairingCode({
            serverUrl: backend.macosServerUrl,
            vaultId: seeded.zkVaultId,
            authToken: seeded.bootstrapSecret,
          });
          const linuxTamperDiag = await linuxDockerPeer.pairDevice({
            pairingCode: linuxCode.pairingCode,
            vaultMasterKeyBase64Url: seeded.sharedVmk,
          });

          expect(linuxTamperDiag.syncState).toBe("error");
          expect(linuxTamperDiag.lastError).toMatch(/integrity mismatch|decrypt/i);
          expect(linuxTamperDiag.trackedFileCount).toBe(0);
          expect(await listHostVaultFiles(linuxDockerPeer.vaultDir)).toEqual([]);
        });
      });
    },
  );
});
