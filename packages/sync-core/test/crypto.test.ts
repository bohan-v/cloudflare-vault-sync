import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { describe, expect, it } from "vitest";
import {
  decodeBase64Url,
  decodeVaultMasterKey,
  decryptBlob,
  decryptMetadata,
  deriveVaultSubkeys,
  encodeBase64Url,
  encodeBlobAad,
  encodeVaultMasterKey,
  encryptBlob,
  encryptMetadata,
  generateVaultMasterKey,
  HKDF_INFO_BACKUP,
  HKDF_INFO_CONTENT,
  HKDF_INFO_METADATA,
  packAeadEnvelope,
  sha256Hex,
  unpackAeadEnvelope,
  unwrapMasterKeyWithPassphrase,
  utf8Decode,
  utf8Encode,
  VAULT_MASTER_KEY_BYTES,
  type WrappedMasterKeyBundle,
  wrapMasterKeyWithPassphrase,
} from "../src/index.js";

describe("@ocs/sync-core WebCrypto E2EE primitives", () => {
  it("computes NIST SHA-256 test vectors accurately", async () => {
    expect(await sha256Hex(new Uint8Array(0))).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(await sha256Hex(utf8Encode("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("generates 256-bit VaultMasterKeys and validates base64url encoding without Node Buffer", () => {
    const k1 = generateVaultMasterKey();
    const k2 = generateVaultMasterKey();
    expect(k1.byteLength).toBe(VAULT_MASTER_KEY_BYTES);
    expect(k2.byteLength).toBe(VAULT_MASTER_KEY_BYTES);
    expect(encodeVaultMasterKey(k1)).not.toBe(encodeVaultMasterKey(k2));

    const encoded = encodeVaultMasterKey(k1);
    expect(encoded).toMatch(/^[A-Za-z0-9\-_]{43}$/);
    expect(decodeVaultMasterKey(encoded)).toEqual(k1);

    // Padded RFC 4648 base64url also decodes cleanly, while invalid strings throw
    expect(decodeBase64Url(`${encoded}=`)).toEqual(k1);
    expect(() => decodeBase64Url("abc+def/")).toThrow();
    expect(() => decodeBase64Url("a")).toThrow(/length/);
    expect(() => decodeBase64Url("AB")).toThrow(/trailing bits/);
    expect(() => decodeVaultMasterKey(encodeBase64Url(new Uint8Array(16)))).toThrow(RangeError);
  });

  it("derives non-extractable HKDF-SHA256 subkeys matching independent RFC 5869 test vectors", async () => {
    const fixedVmk = Uint8Array.from({ length: 32 }, (_, idx) => idx);
    const subkeys = await deriveVaultSubkeys(fixedVmk);

    expect(subkeys.contentKey.extractable).toBe(false);
    expect(subkeys.metadataKey.extractable).toBe(false);
    expect(subkeys.backupKey.extractable).toBe(false);
    await expect(globalThis.crypto.subtle.exportKey("raw", subkeys.contentKey)).rejects.toThrow();

    // Verify bit-exact HKDF-SHA256 key derivation for all 3 domains via independent @noble/hashes HKDF
    const fixedIv = Uint8Array.from({ length: 12 }, (_, idx) => idx + 1);
    const samplePlaintext = utf8Encode("deterministic-vector-check");
    const sampleAad = utf8Encode("vector-aad");

    const checks: ReadonlyArray<readonly [string, CryptoKey]> = [
      [HKDF_INFO_CONTENT, subkeys.contentKey],
      [HKDF_INFO_METADATA, subkeys.metadataKey],
      [HKDF_INFO_BACKUP, subkeys.backupKey],
    ];

    const ciphertexts = new Set<string>();
    for (const [infoLabel, derivedCryptoKey] of checks) {
      const expectedRawKey = hkdf(sha256, fixedVmk, new Uint8Array(32), utf8Encode(infoLabel), 32);
      const independentKey = await globalThis.crypto.subtle.importKey(
        "raw",
        expectedRawKey,
        "AES-GCM",
        false,
        ["encrypt"],
      );
      const expectedCipherBuf = await globalThis.crypto.subtle.encrypt(
        { name: "AES-GCM", iv: fixedIv, additionalData: sampleAad, tagLength: 128 },
        independentKey,
        samplePlaintext,
      );
      ciphertexts.add(encodeBase64Url(new Uint8Array(expectedCipherBuf)));

      // Decrypting with the non-extractable subkey proves exact key equivalence
      const decrypted = await globalThis.crypto.subtle.decrypt(
        { name: "AES-GCM", iv: fixedIv, additionalData: sampleAad, tagLength: 128 },
        derivedCryptoKey,
        expectedCipherBuf,
      );
      expect(new Uint8Array(decrypted)).toEqual(samplePlaintext);
    }
    // Domain separation: all 3 subkeys produce distinct ciphertexts
    expect(ciphertexts.size).toBe(3);
  });

  it("encrypts/decrypts blobs with fresh IVs and prevents AAD transplantation across vault/file/rev/hash", async () => {
    const vmk = generateVaultMasterKey();
    const { contentKey, metadataKey } = await deriveVaultSubkeys(vmk);
    const plaintext = utf8Encode("# Secret Note\nZero-knowledge content.");

    const enc1 = await encryptBlob(contentKey, plaintext, {
      vaultId: "vault-1",
      fileId: "file-a",
      rev: 1,
    });
    const enc2 = await encryptBlob(contentKey, plaintext, {
      vaultId: "vault-1",
      fileId: "file-a",
      rev: 1,
    });

    // Random 96-bit IVs produce distinct ciphertexts for identical plaintexts
    expect(enc1.iv.byteLength).toBe(12);
    expect(encodeBase64Url(enc1.iv)).not.toBe(encodeBase64Url(enc2.iv));
    expect(encodeBase64Url(enc1.ciphertext)).not.toBe(encodeBase64Url(enc2.ciphertext));

    const aad = {
      vaultId: "vault-1",
      fileId: "file-a",
      rev: 1,
      plainSha256: enc1.plainSha256,
    };
    expect(utf8Decode(await decryptBlob(contentKey, enc1, aad))).toBe(
      "# Secret Note\nZero-knowledge content.",
    );

    // Packed wire envelope roundtrip (including empty 0-byte file)
    const packed = packAeadEnvelope(enc1);
    expect(unpackAeadEnvelope(packed)).toEqual({ iv: enc1.iv, ciphertext: enc1.ciphertext });
    expect(utf8Decode(await decryptBlob(contentKey, packed, aad))).toBe(
      "# Secret Note\nZero-knowledge content.",
    );

    const emptyEnc = await encryptBlob(contentKey, new Uint8Array(0), {
      vaultId: "vault-1",
      fileId: "empty",
      rev: 0,
    });
    expect(
      await decryptBlob(contentKey, packAeadEnvelope(emptyEnc), {
        vaultId: "vault-1",
        fileId: "empty",
        rev: 0,
        plainSha256: emptyEnc.plainSha256,
      }),
    ).toEqual(new Uint8Array(0));

    // Reject transplant across vaultId, fileId, rev, plainSha256, wrong subkey, or tampered bytes
    await expect(decryptBlob(contentKey, enc1, { ...aad, vaultId: "vault-2" })).rejects.toThrow();
    await expect(decryptBlob(contentKey, enc1, { ...aad, fileId: "file-b" })).rejects.toThrow();
    await expect(decryptBlob(contentKey, enc1, { ...aad, rev: 2 })).rejects.toThrow();
    await expect(
      decryptBlob(contentKey, enc1, { ...aad, plainSha256: "0".repeat(64) }),
    ).rejects.toThrow();
    await expect(decryptBlob(metadataKey, enc1, aad)).rejects.toThrow();

    const tampered = new Uint8Array(enc1.ciphertext);
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    await expect(
      decryptBlob(contentKey, { iv: enc1.iv, ciphertext: tampered }, aad),
    ).rejects.toThrow();

    // Canonical length-prefix framing prevents delimiter collisions
    const aadLeft = encodeBlobAad({
      vaultId: "vault|one",
      fileId: "two",
      rev: 1,
      plainSha256: enc1.plainSha256,
    });
    const aadRight = encodeBlobAad({
      vaultId: "vault",
      fileId: "one|two",
      rev: 1,
      plainSha256: enc1.plainSha256,
    });
    expect(encodeBase64Url(aadLeft)).not.toBe(encodeBase64Url(aadRight));
  });

  it("encrypts/decrypts metadata with AAD binding and domain separation from blobs", async () => {
    const vmk = generateVaultMasterKey();
    const { metadataKey } = await deriveVaultSubkeys(vmk);
    const metaBytes = utf8Encode(JSON.stringify({ path: "Notes/Daily.md", mtime: 1700000000000 }));
    const metaAad = { vaultId: "vault-1", fileId: "file-1", rev: 7 };

    const encrypted = await encryptMetadata(metadataKey, metaBytes, metaAad);
    expect(await decryptMetadata(metadataKey, encrypted, metaAad)).toEqual(metaBytes);
    expect(await decryptMetadata(metadataKey, packAeadEnvelope(encrypted), metaAad)).toEqual(
      metaBytes,
    );

    await expect(decryptMetadata(metadataKey, encrypted, { ...metaAad, rev: 8 })).rejects.toThrow();
    await expect(
      decryptMetadata(metadataKey, encrypted, { ...metaAad, vaultId: "vault-other" }),
    ).rejects.toThrow();

    // Even if encrypted with the same key, blob AAD domain != metadata AAD domain
    const blobWithSameKey = await encryptBlob(metadataKey, metaBytes, metaAad);
    await expect(decryptMetadata(metadataKey, blobWithSameKey, metaAad)).rejects.toThrow();
  });

  it("wraps and unwraps VaultMasterKey with Argon2id + AES-256-GCM across NFC/NFD passphrases", async () => {
    const vmk = generateVaultMasterKey();
    const fastParams = { t: 1, m: 256, p: 1 } as const;
    const nfcPassphrase = "correct horse caf\u00e9 battery";
    const nfdPassphrase = "correct horse cafe\u0301 battery";

    const bundle = await wrapMasterKeyWithPassphrase(vmk, nfcPassphrase, {
      params: fastParams,
    });
    const serialized = JSON.parse(JSON.stringify(bundle)) as WrappedMasterKeyBundle;

    const recovered = await unwrapMasterKeyWithPassphrase(serialized, nfdPassphrase);
    expect(recovered).toEqual(vmk);

    // Wrong passphrase fails AES-GCM authentication
    await expect(unwrapMasterKeyWithPassphrase(serialized, "wrong passphrase")).rejects.toThrow();

    // Tampered KDF params or DoS params are rejected
    await expect(
      unwrapMasterKeyWithPassphrase(
        { ...serialized, params: { t: 2, m: 256, p: 1 } },
        nfcPassphrase,
      ),
    ).rejects.toThrow();

    await expect(
      unwrapMasterKeyWithPassphrase(
        { ...serialized, params: { t: 1, m: 2_000_000, p: 1 } },
        nfcPassphrase,
      ),
    ).rejects.toThrow(RangeError);
  });
});
