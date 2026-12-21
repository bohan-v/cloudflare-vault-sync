# Self-Hosting, `$0/mo` Cloudflare Sizing & Operations Guide

Cloudflare Vault Sync runs entirely on your own Cloudflare account inside the **`$0/mo` Free Tier** using Cloudflare Workers, SQLite Durable Objects (`exports.durableObject({ storage: "sqlite" })` + WebSocket Hibernation), and R2 encrypted blob storage.

Zero plaintext file contents, filenames, folder structures, or encryption keys ever leave your devices: the server stores only AEAD (`AES-256-GCM`) ciphertext and `SHA-256` credential hashes.

---

## 1. 5-Minute Self-Hosted Cloudflare Setup

### Prerequisites
- A Cloudflare account on the **Free** plan (enable Workers and R2 in the Cloudflare dashboard).
- Node.js `>= 22` (`npx cf` authenticates via `npx cf auth login`).
- Either this repository (`apps/worker`) **or** a prebuilt `obsidian-sync-worker-<version>.zip` bundle from GitHub Releases.

### Step 1: Authenticate & Create Your R2 Ciphertext Bucket(s)

```sh
# Authenticate Cloudflare CLI
npx cf auth login

# Production ciphertext bucket
npx cf r2 buckets create --name obsidian-sync-blobs

# Optional isolated staging bucket (used with --mode staging)
npx cf r2 buckets create --name obsidian-sync-blobs-staging
```

### Step 2: Review `cloudflare.config.ts`

If deploying from a prebuilt Worker release archive:

```sh
unzip obsidian-sync-worker-0.1.0.zip -d obsidian-sync-worker
cd obsidian-sync-worker
npm init -y && npm pkg set type=module
npm install --save-dev cf wrangler
cp cloudflare.example.config.ts cloudflare.config.ts
```

If deploying from source, install and build workspace packages from the repository root first, then switch to `apps/worker`:

```sh
npm ci
npm run build
cd apps/worker
```

Verify the three core configuration entries in `cloudflare.config.ts`:
1. **`worker.env.VAULT_COORDINATOR`**: `bindings.durableObject({ worker: "obsidian-sync-worker", exportName: "VaultCoordinator" })`.
2. **`worker.exports.VaultCoordinator`**: `exports.durableObject({ storage: "sqlite" })` — **`storage: "sqlite"` is mandatory** to run Durable Objects on Cloudflare's Free Tier.
3. **`worker.env.BLOBS`**: `bindings.r2({ name: "obsidian-sync-blobs" })`.

### Step 3: Deploy & Set `BOOTSTRAP_ENROLLMENT_SECRET`

Deploy the production Worker + `VaultCoordinator` SQLite Durable Object first:

```sh
npx cf deploy
```

Generate a high-entropy admin secret (`32+` random bytes) used solely to mint short-lived device pairing codes and authorize administrative maintenance, and store it in Cloudflare Worker Secrets:

```sh
openssl rand -base64 32
npx cf workers secrets update BOOTSTRAP_ENROLLMENT_SECRET --type secret_text

# Non-interactive / CI alternative via stdin:
printf '%s' "${BOOTSTRAP_ENROLLMENT_SECRET}" | npx cf workers secrets update BOOTSTRAP_ENROLLMENT_SECRET --type secret_text
```

### Step 4: Verify Health

Verify the live health endpoint:

```sh
curl -fsS https://<your-worker>.<your-subdomain>.workers.dev/health
# -> {"status":"ok","service":"worker","protocolVersion":1}
```

### Staging vs. Production Isolation (`--mode staging`)

`cloudflare.config.ts` defines an isolated `case "staging"` mode (`obsidian-sync-worker-staging` + `obsidian-sync-blobs-staging`) with completely separate Durable Object namespaces, R2 buckets, and Worker secrets:

```sh
npx cf deploy --mode staging
npx cf workers secrets update BOOTSTRAP_ENROLLMENT_SECRET --mode staging --type secret_text
```

Never point automated E2E tests (`just qa-staging`) at your personal production Worker URL or vault ID.

---

## 2. Device Enrollment, Mobile Setup & Revocation

### Minting a One-Time Pairing Code

Mint a single-use pairing code (`ocs_pair_…`, default TTL `600s`, configurable `30..3600s`) for your target `vaultId` (e.g. `vault-personal`) using either `BOOTSTRAP_ENROLLMENT_SECRET` or an already-enrolled device token:

```sh
export WORKER_URL="https://<your-worker>.<your-subdomain>.workers.dev"
export VAULT_ID="vault-personal"

curl -fsS -X POST "${WORKER_URL}/v1/vaults/${VAULT_ID}/pairing-codes" \
  -H "Authorization: Bearer ${BOOTSTRAP_ENROLLMENT_SECRET}" \
  -H "Content-Type: application/json" \
  -d '{"ttlSeconds": 600}'
# -> {"pairingCode":"ocs_pair_...","expiresAt":"2026-..."}
```

The Durable Object stores only `SHA-256(pairingCode)` and marks `consumed_at` atomically on first redemption.

### Pairing Your First Device (Initial Vault Enrollment)

1. Open **Obsidian -> Settings -> Cloudflare Vault Sync**.
2. Set **Server URL** (`https://<your-worker>.<your-subdomain>.workers.dev`), **Vault ID** (`vault-personal`), and **Device label** (e.g. `MacBook Pro`).
3. Click **Verify connection** to confirm protocol and format compatibility.
4. Click **Pair device…** (or run command `Pair device with sync server`):
   - Paste the `ocs_pair_…` pairing code.
   - Click **Generate fresh key** to generate a client-side 256-bit `Vault Master Key` (`43`-character base64url string).
   - **Save the Vault Master Key in your password manager.** Because encryption is zero-knowledge, the server never receives your VMK and cannot recover it.
   - Click **Pair device**.
5. Credentials (`ocs_dev_…` device token, `dev_…` device ID, and base64url VMK) are stored inside Obsidian's native OS Keychain (`app.secretStorage` — macOS/iOS Keychain, Android Keystore, Windows Credential Manager, Linux Secret Service) under vault-scoped keys (`ocs-v1-<slug>-<hash12>-*`) and are **never** written to `.obsidian/plugins/cloudflare-vault-sync/data.json`.

### Pairing Additional Desktop & Mobile Devices (iOS / Android / Linux / Windows)

1. Mint a fresh one-time `ocs_pair_…` code for the same `VAULT_ID`.
2. On the second device, configure the same **Server URL** and **Vault ID**, open **Pair device…**, enter the new `ocs_pair_…` code, **paste your existing 43-character Vault Master Key**, and click **Pair device**.
3. **Optional Selective Checkout on Mobile:** In **Settings -> Cloudflare Vault Sync**, configure comma- or newline-separated **Included folders** (e.g. `Notes, Daily`) or **Excluded folders** (e.g. `Archive, RawMedia`). Unselected remote paths stay tracked in `deferredRemoteRecords` without downloading R2 blobs onto mobile storage and without deleting files on other devices.

### Listing & Revoking a Lost or Retired Device

List enrolled devices for a vault using any active device token:

```sh
curl -fsS "${WORKER_URL}/v1/vaults/${VAULT_ID}/devices" \
  -H "Authorization: Bearer ${OCS_DEVICE_TOKEN}"
```

Immediately revoke a lost device (`dev_…`) using `BOOTSTRAP_ENROLLMENT_SECRET` or another active device token:

```sh
export LOST_DEVICE_ID="dev_..."

curl -fsS -X POST "${WORKER_URL}/v1/vaults/${VAULT_ID}/devices/${LOST_DEVICE_ID}/revoke" \
  -H "Authorization: Bearer ${BOOTSTRAP_ENROLLMENT_SECRET}" \
  -H "Content-Type: application/json" \
  -d '{}'
```

Revocation is enforced transactionally inside `VaultCoordinator`:
- Sets `revoked_at` in SQLite `devices`.
- Immediately closes all active hibernated WebSockets for `LOST_DEVICE_ID` with close code `4403` (`device_revoked`).
- Rejects all subsequent HTTP sync, blob upload/download, history, and WebSocket ticket requests from that device with `403 Forbidden` (`code: "device_revoked"`), transitioning its status bar to `Cloud Sync: Device revoked`.

---

## 3. `$0/mo` Cloudflare Free-Tier Cost & Sizing Model

### Free-Tier Resource Quotas vs. Daily Multi-Device Usage

Assumed active workload: **3 paired devices** (macOS laptop, Linux workstation, iPhone), **2 GB vault** (`5,000` notes + attachments), **`100` active editing bursts/day** (`~3,000` committed revisions/month), and **8 hours/day** of open vault sessions.

| Cloudflare Resource | Free-Tier Quota (`$0/mo`) | Estimated Usage (3 Devices) | Headroom Used |
| :--- | :--- | :--- | :--- |
| **Workers Requests** | `100,000` req / day | `~600 – 1,500` req / day | `< 1.5%` |
| **SQLite Durable Objects Requests** | `100,000` req / day | `~500 – 1,200` req / day | `< 1.2%` |
| **Durable Objects Duration** | `13,000` GB-s / day | `< 30` GB-s / day (hibernated WS) | `< 0.3%` |
| **Durable Objects SQLite Storage** | `5 GB` total | `~5 – 25 MB` metadata & revision index | `< 0.5%` |
| **R2 Ciphertext Storage** | `10 GB`-month | `2.0 GB` (+ 30-day delta revisions) | `~20%` |
| **R2 Class A Ops** (`PUT`, `LIST`) | `1,000,000` / month | `~3,000 – 4,000` / month | `< 0.4%` |
| **R2 Class B Ops** (`GET`, `HEAD`) | `10,000,000` / month | `~9,000 – 15,000` / month | `< 0.2%` |
| **R2 Egress Bandwidth** | Unlimited (`$0.00 / GB`) | `0` egress fees | `$0.00` |

### Four Architectural Mechanisms Keeping Costs at `$0/mo`

1. **`3s` Quiet-Window Commit Debounce (`30s` Continuous-Typing Cap):**
   Obsidian's autosave fires every few seconds while typing. `SyncScheduler` coalesces local edits behind a `3,000 ms` quiet window (capped at `30,000 ms` during continuous writing, plus immediate flush on app `visibilitychange -> hidden`), collapsing dozens of keystrokes into a single R2 upload + DO transaction.
2. **Content-Addressed `plainSha256` R2 Deduplication:**
   Clients index `(plainSha256 -> blobId, cipherSha256, cipherSize)` inside their encrypted local state snapshot. Renaming files, reorganizing folders, reverting notes, or copying attachments reuses the existing R2 `blobId` with **zero** R2 Class A `PUT` uploads while keeping random 96-bit IV `AES-256-GCM` security intact.
3. **Durable Object WebSocket Hibernation (`ctx.acceptWebSocket`):**
   Connected peers receive sub-second `{ type: "vault_changed", vaultSeq }` push notifications over a single WebSocket per active vault. Between commits, Cloudflare hibernates the `VaultCoordinator` instance in memory while keeping TCP/TLS sockets open — idle open vaults consume **near-zero** Durable Object wall-clock duration (`GB-s`).
4. **Single-Flight Sync + `5 min` Reconciliation Poll:**
   At most one sync cycle runs in flight per vault (with at most one coalesced follow-up), backed by a lightweight `5 min` cursor poll (`GET /v1/vaults/:vaultId/changes?since=<seq>`) only while active.

---

## 4. Backups, Offline Recovery, Retention GC & Safe Rollback

### Standalone Encrypted Backups (`"OCSBAK01"`) & Offline Restore

Cloudflare Vault Sync exports self-contained, authenticated binary archives (`magic = "OCSBAK01"`) that require **zero server connectivity** to decrypt and restore:

- **Exporting an archive:**
  `await plugin.exportBackupArchive({ passphrase: "strong-recovery-passphrase" })` (or VMK-direct mode when `passphrase` is omitted) derives a domain-separated `backupKey` (`HKDF-SHA256`, `info = "ocs/v1/backup"`), wraps the 256-bit VMK with `Argon2id` when a passphrase is supplied, and encrypts the canonical file manifest + payloads under `AES-256-GCM` with header-bound AAD.
- **Restoring completely offline (without Worker, DO, or R2):**
  `await plugin.restoreBackupArchive(archiveBytes, { passphrase: "strong-recovery-passphrase" })` (or `restoreEncryptedBackup` from `@ocs/sync-core` in a standalone Node/browser script) verifies `"OCSBAK01"` magic bytes, AEAD tag authenticity, cross-platform path safety, and every file's `plainSha256` digest before writing restored files to disk.

### Soft-Delete History & Retention Garbage Collection

Deleted files record an encrypted tombstone revision (`op = "delete"`) retained for **`30` days** by default so accidental deletions and historical revisions (`plugin.listDeletedFiles()`, `plugin.listFileHistory(path)`, `plugin.restoreRevision(...)`) remain recoverable.

To prune expired tombstones, compact superseded old revisions, and delete unreferenced R2 ciphertext blobs (`vaults/<vaultId>/blobs/*`), invoke the authenticated maintenance GC endpoint (manually or via cron):

```sh
curl -fsS -X POST "${WORKER_URL}/v1/vaults/${VAULT_ID}/maintenance/gc" \
  -H "Authorization: Bearer ${BOOTSTRAP_ENROLLMENT_SECRET}" \
  -H "Content-Type: application/json" \
  -d '{"retentionDays": 30, "compactSupersededRevisions": true}'
# -> {"retentionDays":30,"cutoffAt":"...","purgedRevisionCount":...,"purgedBlobCount":...,"compactedThroughSeq":...}
```

Every live file's head revision is always preserved during compaction, and long-offline devices (`since < compactedThroughSeq`) automatically reconcile via paginated `head_snapshot` mode without losing local offline edits.

### Rolling Upgrades & Safe Rollback

Plugin (`<version>` bare SemVer, e.g. `0.1.0`) and Worker (`worker-v*.*.*`, e.g. `worker-v0.1.0`) releases are decoupled:
- Deploy Worker updates before or independently of plugin updates; additive schema migrations (`VAULT_SCHEMA_VERSION`) are backward-compatible and safe to roll back to `vN-1` as long as `minClientFormatVersion` has not been raised.
- If a vault explicitly raises `minClientFormatVersion` above an older device's format version, that client enters **`Cloud Sync: Upgrade required (vN)`** (`SafePauseUpgradeRequired`), preserving all local files and queued IndexedDB journal operations untouched until the plugin is updated.
- See [`docs/compatibility-and-upgrades.md`](./compatibility-and-upgrades.md) for the complete compatibility matrix, migration invariants, and rollback procedures.
