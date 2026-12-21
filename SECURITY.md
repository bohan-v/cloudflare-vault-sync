# Security Policy

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, discussions, or pull requests.**

Report suspected vulnerabilities privately using GitHub Private Vulnerability Reporting:

- **Private Advisory Submission:** <https://github.com/bohan-v/cloudflare-vault-sync/security/advisories/new>

When submitting a report, please include:

1. Affected version(s) or git commit SHA, and which workspace is affected (`cloudflare-vault-sync`, `@ocs/sync-core`, `@ocs/protocol`, or `@ocs/worker`).
2. Step-by-step reproduction instructions or a minimal proof-of-concept.
3. Security impact assessment (for example, confidentiality, integrity, authentication bypass, or path-traversal impact).

We aim to acknowledge private vulnerability reports within **72 hours** and coordinate remediation and disclosure before any public details are published.

## Supported Versions

| Release Line | Supported | Notes |
| :--- | :---: | :--- |
| Plugin `0.1.x` & Worker `worker-v0.1.x` | Yes | Active release line (`PROTOCOL_VERSION = 1`, `CLIENT_FORMAT_VERSION = 1`) |

## Zero-Knowledge Security Model

Cloudflare Vault Sync is designed so your self-hosted Cloudflare Worker, SQLite Durable Object, and R2 bucket operate as an untrusted ciphertext store.

### End-to-End Encrypted on Device (Never Visible to the Server)

- **Vault Master Key (`VMK`):** A 256-bit key generated locally on your device via WebCrypto (`crypto.getRandomValues`) and stored inside Obsidian's native OS Keychain (`app.secretStorage` — macOS/iOS Keychain, Android Keystore, Windows Credential Manager, Linux Secret Service). Never transmitted to the server or written to `.obsidian/plugins/cloudflare-vault-sync/data.json`.
- **Domain-Separated Subkeys:** Derived locally via `HKDF-SHA256` (`ocs/v1/content`, `ocs/v1/metadata`, and `ocs/v1/backup`), with optional `Argon2id` passphrase key wrapping for standalone `"OCSBAK01"` offline backup archives.
- **File Contents:** Encrypted locally with `AES-256-GCM` using fresh 96-bit random IVs and authenticated additional data (`ocs/v1/blob-aad` binding `vaultId`, `fileId`, `rev`, and `plainSha256`).
- **Vault Paths & File Metadata:** Relative file paths, filenames, folder hierarchy, deletion flag (`deleted`), plaintext byte sizes (`plainSize`), `mtime`/`ctime` timestamps, and plaintext SHA-256 digests are encrypted locally inside `AES-256-GCM` revision metadata envelopes (`ocs/v1/meta-aad` binding `vaultId`, `fileId`, and `rev`).

### Visible to Your Self-Hosted Cloudflare Server

- **Routing & Transport Metadata:** Logical `vaultId` (`1..128` ASCII identifier), protocol/client-format negotiation fields (`protocolVersion`, `x-ocs-client-format-version`), request timing, client IP addresses, and TLS/WebSocket transport headers processed by Cloudflare's edge.
- **Opaque Revision & Ciphertext Metadata:** Random opaque identifiers (`fileId`, `blobId`, `dev_…` device IDs), monotonic sequence counters (`vaultSeq`, `fileRev`), revision operation kind (`upsert` vs. `delete` tombstone), server commit timestamps, and ciphertext sizes/hashes (`cipherSize`, `cipherSha256`).
- **Device Enrollment Records:** Human-readable `deviceLabel` and `platform` chosen during pairing, enrollment/revocation timestamps, and `SHA-256` digests of one-time pairing codes (`ocs_pair_…`) and device bearer tokens (`ocs_dev_…`) — raw tokens are never stored at rest in SQLite.

## Operational Scope & Assumptions

- **Local Device & Vault Trust Boundary:** Cloudflare Vault Sync protects data in transit and at rest on Cloudflare, not against malware on an unlocked device, OS Keychain compromise, or untrusted community plugins running inside the same Obsidian renderer process.
- **Unrecoverable Encryption Keys:** Because the server never receives your 256-bit Vault Master Key, losing all enrolled devices and your saved Vault Master Key (or `"OCSBAK01"` recovery passphrase) permanently prevents decryption of stored ciphertext.
- **Admin Secret Hygiene:** Self-hosters must keep `BOOTSTRAP_ENROLLMENT_SECRET` stored exclusively in Cloudflare Worker Secrets (`npx cf workers secrets update BOOTSTRAP_ENROLLMENT_SECRET --type secret_text`) and never commit secrets to source control.
