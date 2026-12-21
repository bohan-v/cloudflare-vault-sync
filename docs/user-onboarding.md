# User onboarding and multi-vault setup guide

This guide walks you from a blank Cloudflare account to end-to-end encrypted Obsidian sync across desktop, iPhone, and Android, including running multiple independent vaults on the same `$0/mo` Cloudflare Free Tier server.

---

## Four concepts to know before starting

| # | Concept | Example | How to use it |
| :- | :--- | :--- | :--- |
| `1` | **Server URL** | `https://obsidian-sync-worker.<subdomain>.workers.dev` | Shared across **all** your vaults and devices (`$0/mo` Cloudflare Free Tier). Deploy once and enter the same URL everywhere. |
| `2` | **Vault ID** *(vs. local vault name)* | Vault ID: `vault-studio`<br>Local folder: `Obsidian Studio` (Mac), `Studio` (iPhone) | **Local vault folder name** can be anything (spaces, capitals, emojis, or renamed later; only relative paths inside the vault sync). **Vault ID** is the remote routing key (`1..128` ASCII characters from `A-Z`, `a-z`, `0-9`, `.`, `_`, `-`; not `.` or `..`; **no spaces**, case-sensitive). Use the exact same `Vault ID` on every device syncing the same vault, and a unique `Vault ID` for each separate vault. |
| `3` | **One-time pairing code** | `ocs_pair_…` | Single-use 10-minute (`600s` TTL) enrollment ticket minted from your terminal for **one specific `Vault ID`**. Every device needs its own fresh `ocs_pair_…` code for that exact `Vault ID`. |
| `4` | **Vault Master Key** | `43`-character base64url string | Your 256-bit `AES-256-GCM` encryption key. Generate it once on your first device, save it in your password manager, and **paste that saved key** on every additional device joining that vault. |

**How these four pieces fit together:**
1. One **Server URL** hosts all of your vaults; each unique **Vault ID** gets its own isolated database and encrypted blob prefix on Cloudflare, independent of each device's local folder name.
2. A **one-time pairing code** (`ocs_pair_…`) only works for the exact **Vault ID** it was minted for. Entering a code minted for `vault-main` while Obsidian's `Vault ID` is `vault-studio` fails with `"Pairing code is invalid, expired, or already used"`.
3. Clicking **Generate fresh key** in Obsidian only creates a local **Vault Master Key** (it never sends anything to your server and does **not** create a pairing code). Generate a fresh key on Device #1, then paste that saved 43-character key on every additional device for that vault.

---

## Deploy your Cloudflare sync server once (~3 minutes)

You only do this section once, even if you later sync three or four separate vaults.

### Prerequisites

- **Obsidian `1.11.4+`** on every desktop and mobile device (required for native OS Keychain storage via `app.secretStorage`).
- **Cloudflare Free account** with **Workers** and **R2** activated in the Cloudflare dashboard.
- **Node.js `22+`** on the computer where you run the setup commands below (uses Cloudflare's `cf` `1.2.0` CLI).

### Step-by-step deployment

1. **Prepare the Worker directory** using either a prebuilt GitHub Release `.zip` or a git checkout:

   **Option A: From a prebuilt `obsidian-sync-worker-<version>.zip` release archive**
   ```sh
   unzip obsidian-sync-worker-0.1.0.zip -d obsidian-sync-worker
   cd obsidian-sync-worker
   npm init -y && npm pkg set type=module
   npm install --save-dev cf wrangler
   cp cloudflare.example.config.ts cloudflare.config.ts
   ```

   **Option B: From a git checkout of this repository**
   ```sh
   npm ci
   npm run build
   cd apps/worker
   ```

2. **Authenticate the Cloudflare CLI** in your browser:
   ```sh
   npx cf auth login
   ```

3. **Create the R2 ciphertext bucket** (matches `name: "obsidian-sync-blobs"` in `cloudflare.config.ts`):
   ```sh
   npx cf r2 buckets create --name obsidian-sync-blobs
   ```

4. **Deploy the Worker and `VaultCoordinator` SQLite Durable Object:**
   ```sh
   npx cf deploy
   ```
   Copy the `https://<worker>.<subdomain>.workers.dev` URL printed at the end of the deploy output. Run `npx cf deploy` before uploading secrets so the `obsidian-sync-worker` script exists in your Cloudflare account.

5. **Generate and save `BOOTSTRAP_ENROLLMENT_SECRET`:**
   Generate a 32-byte admin secret, save a copy in your password manager (you will use it from your terminal whenever you mint a device pairing code), and store it in Cloudflare Worker Secrets:
   ```sh
   openssl rand -base64 32
   npx cf workers secrets update BOOTSTRAP_ENROLLMENT_SECRET --type secret_text
   ```
   When prompted, paste the generated base64 string. (Non-interactive alternative: `printf '%s' "${BOOTSTRAP_ENROLLMENT_SECRET}" | npx cf workers secrets update BOOTSTRAP_ENROLLMENT_SECRET --type secret_text`.)

6. **Verify the live health endpoint:**
   ```sh
   curl -fsS https://<worker>.<subdomain>.workers.dev/health
   # -> {"status":"ok","service":"worker","protocolVersion":1}
   ```

---

## Set up your first vault on desktop (macOS, Windows, Linux)

1. **Install and enable Cloudflare Vault Sync in your vault:**

   - **Manual `.zip` install (private or alpha builds):** Download `cloudflare-vault-sync-<version>.zip` (or build locally from source with `just package-plugin`, which writes `dist/release/cloudflare-vault-sync-0.1.0.zip`) and extract it into your vault's plugin directory:
     ```sh
     mkdir -p "<vault>/.obsidian/plugins/cloudflare-vault-sync"
     unzip cloudflare-vault-sync-0.1.0.zip -d "<vault>/.obsidian/plugins/cloudflare-vault-sync"
     ```
     In Obsidian, open **Settings -> Community plugins**, turn on community plugins if Restricted Mode is active, reload plugins, and enable **Cloudflare Vault Sync**.

   - **BRAT beta install (once the repository is public):** Install **BRAT** from **Settings -> Community plugins**, run **BRAT: Add a beta plugin for testing**, enter `bohan-v/cloudflare-vault-sync`, and enable **Cloudflare Vault Sync** in **Settings -> Community plugins**.

2. **Configure your server and Vault ID:**
   Open **Settings -> Cloudflare Vault Sync** and fill in:
   - **Server URL:** `https://<worker>.<subdomain>.workers.dev`
   - **Vault ID:** `vault-studio` (use `1..128` ASCII letters, numbers, `-`, `_`, or `.`, with no spaces)
   - **Device label:** `MacBook Pro`

   Click **Verify connection** and confirm the notice reads `Connected to sync server (protocol v1).`

3. **Mint a pairing code in your terminal for that exact `Vault ID`:**
   ```sh
   export WORKER_URL="https://<worker>.<subdomain>.workers.dev"
   export BOOTSTRAP_ENROLLMENT_SECRET="<your-saved-bootstrap-secret>"

   curl -fsS -X POST "${WORKER_URL}/v1/vaults/vault-studio/pairing-codes" \
     -H "Authorization: Bearer ${BOOTSTRAP_ENROLLMENT_SECRET}" \
     -H "Content-Type: application/json" \
     -d '{"ttlSeconds": 600}'
   # -> {"pairingCode":"ocs_pair_...","expiresAt":"2026-..."}
   ```
   > **Important:** `vault-studio` in the URL path must match **Vault ID** in Obsidian settings character-for-character, including uppercase/lowercase letters.

4. **Pair your desktop and save your Vault Master Key:**
   1. In **Settings -> Cloudflare Vault Sync**, click **Pair device…** (or run `Pair device with sync server` from the Command Palette).
   2. Paste the `ocs_pair_…` token into **One-time pairing code**.
   3. Click **Generate fresh key**.
   4. Click **Copy key** and save the 43-character **Vault Master Key** in 1Password, Apple Passwords/Keychain, or Bitwarden immediately. Your Cloudflare server never receives this key and cannot recover it.
   5. Click **Pair device**, verify you saved the key on the confirmation banner, and click **Done**.

5. **What happens next:**
   Cloudflare Vault Sync encrypts your existing vault files locally (`AES-256-GCM`), uploads the ciphertext blobs, opens a live WebSocket to your vault's Durable Object, and updates the bottom status bar to **`Cloud Sync: Synced`**. From now on, edits sync automatically about 3 seconds after Obsidian saves, with no manual push step.

---

## Add your phone (iPhone or Android) or a second computer to the same vault

### 1. Prepare the local vault folder

> **Critical iPhone rule:** When creating a vault in Obsidian on iOS, turn **Store in iCloud** **OFF** so the vault is stored locally **On My iPhone**. Running iCloud Drive sync and a sync plugin on the same folder causes duplicate conflict files and iCloud file-eviction placeholders.

- **If installing via BRAT (Option A), on Android, or on a second computer:** Create a new empty local vault in Obsidian now (with **Store in iCloud** **OFF** on iPhone). The local folder name does not need to match your first computer (`Studio` on iPhone syncs cleanly with `Obsidian Studio` on Mac).
- **If installing a private `.zip` on iPhone (Option B below):** Open Obsidian on iPhone at least once so iOS creates the **On My iPhone -> Obsidian** folder in the Files app, and make sure there is not already a subfolder with your target vault name inside **On My iPhone -> Obsidian** (otherwise iOS Files extracts `<Vault Name> 2` instead of replacing it). Option B creates the vault folder for you with the plugin pre-enabled.

### 2. Install the plugin on the second device

- **Option A: BRAT (public beta releases on iOS, Android, or desktop)**
  1. Open **Settings -> Community plugins**, turn on community plugins, and install **BRAT**.
  2. Open **BRAT -> Add a beta plugin for testing** and enter `bohan-v/cloudflare-vault-sync`.
  3. Enable **Cloudflare Vault Sync** under **Settings -> Community plugins**.

- **Option B: Private or local `.zip` on iPhone (working around iOS Files hiding `.obsidian`)**
  Because the iOS Files app hides dot-prefixed folders like `.obsidian`, you cannot browse into `.obsidian/plugins/` on an iPhone. Instead, pack a pre-wired vault folder on your Mac in 4 commands (replace `Studio` with the local vault folder name you want on your iPhone):
  ```sh
  mkdir -p "Studio/.obsidian/plugins/cloudflare-vault-sync"
  unzip -q cloudflare-vault-sync-0.1.0.zip -d "Studio/.obsidian/plugins/cloudflare-vault-sync"
  printf '["cloudflare-vault-sync"]\n' > "Studio/.obsidian/community-plugins.json"
  zip -rq Studio-Phone.zip "Studio"
  ```
  1. AirDrop `Studio-Phone.zip` to your iPhone (or send it via iCloud Drive / Files) and save it into **Files -> On My iPhone -> Obsidian**.
  2. Tap `Studio-Phone.zip` once in iOS Files to extract the `Studio` vault folder (you can delete `Studio-Phone.zip` afterward).
  3. Open Obsidian on your iPhone, tap **Studio** in the vault list, and tap **Trust author and enable plugins**. **Cloudflare Vault Sync** loads already enabled.

- **Android or a second laptop (private or local `.zip`):**
  Extract `cloudflare-vault-sync-0.1.0.zip` directly into `<vault>/.obsidian/plugins/cloudflare-vault-sync/`, reload plugins under **Settings -> Community plugins**, and enable **Cloudflare Vault Sync**.

### 3. Optional: apply selective checkout before pairing on mobile

If your vault contains large archive or raw media folders that you do not want downloaded onto phone storage:
1. Open **Settings -> Cloudflare Vault Sync** on your phone before pairing.
2. Fill **Included folders** (for example `Notes, Daily`) or **Excluded folders** (for example `Archive, Attachments/Raw`) with comma- or newline-separated folder prefixes.
3. Tap **Apply selective checkout**.

Unselected folders are skipped during initial download on your phone. They remain untouched on your Cloudflare server and on your desktop devices, and are never deleted remotely.

### 4. Mint a fresh pairing code and pair with your saved key

1. In your computer terminal, mint a **fresh** `ocs_pair_…` code for `vault-studio` (every pairing code is single-use):
   ```sh
   curl -fsS -X POST "${WORKER_URL}/v1/vaults/vault-studio/pairing-codes" \
     -H "Authorization: Bearer ${BOOTSTRAP_ENROLLMENT_SECRET}" \
     -H "Content-Type: application/json" \
     -d '{"ttlSeconds": 600}'
   ```
2. On your phone or second computer, open **Settings -> Cloudflare Vault Sync**, enter the exact same **Server URL** and **Vault ID** (`vault-studio`), set **Device label** (for example `iPhone`), and tap **Verify connection**.
3. Tap **Pair device…** and paste the new `ocs_pair_…` code into **One-time pairing code**.
4. Paste the **exact 43-character Vault Master Key** you saved in your password manager during desktop setup into **Vault Master Key (256-bit base64url)**.
   > **Do not tap Generate fresh key on a second device.** Generating a new key creates a different encryption key that cannot decrypt the files already uploaded by your first device.
5. Tap **Pair device**. The modal closes and your vault begins downloading and decrypting immediately.

---

## Sync multiple different vaults across different devices

Suppose you maintain three separate vaults across different combinations of devices:
- `vault-personal` on **MacBook Pro** + **iPhone**
- `vault-studio` on **MacBook Pro** + **iPhone** + **Linux desktop**
- `vault-work` on **MacBook Pro** + **Work Laptop**

**You do not deploy another Cloudflare Worker or create another R2 bucket.** Your single Worker URL and `obsidian-sync-blobs` bucket isolate every `Vault ID` automatically:
- **On Cloudflare:** Each unique `Vault ID` routes to its own dedicated `VaultCoordinator` SQLite Durable Object database (separate revision log, device tokens, and pairing codes) and stores ciphertext under its own R2 prefix (`vaults/<vaultId>/blobs/<cipherSha256>`).
- **On your devices:** OS Keychain credentials are stored under vault-scoped keys (`ocs-v1-<slug>-<hash12>-*`) and local sync journals live in vault-scoped IndexedDB databases (`ocs-vault-state-v1:<vaultBaseKey>:<vaultId>`). Keeping all three vaults open side by side on the same MacBook or switching between vaults on the same iPhone never mixes credentials or files.

### Multi-vault cheat sheet

| Setting or credential | Shared or separate? | Rule across multiple vaults |
| :--- | :--- | :--- |
| **Server URL** | **Same** everywhere | Every vault on every device points to the same `https://<worker>.<subdomain>.workers.dev` URL. |
| **Plugin folder in `.obsidian/plugins/`** | **Per local vault folder** | Obsidian installs and enables community plugins per vault. Copy/install `cloudflare-vault-sync` into each synced vault's `.obsidian/plugins/` folder. |
| **Vault ID** | **Per vault** | Pick one unique ID per vault (`vault-personal`, `vault-studio`, `vault-work`). Every device syncing the same vault uses that vault's exact `Vault ID`. |
| **One-time pairing code (`ocs_pair_…`)** | **Per device, per vault** | Single-use 10-minute code minted at `/v1/vaults/<VAULT_ID>/pairing-codes`. Never reused across devices or across vaults. |
| **Vault Master Key (`43` chars)** | **Per vault** (recommended) | Generated once on the first device for that vault, saved in your password manager, and pasted on other devices joining that same vault. |
| **Selective checkout (`Included` / `Excluded folders`)** | **Per device, per vault** | Saved locally on each device. Your iPhone can exclude `Archive` in `vault-studio` while your MacBook and Linux desktop sync the full vault. |

### Add a second vault step by step (`vault-work`)

1. Install and enable **Cloudflare Vault Sync** inside the second vault's `<vault-work>/.obsidian/plugins/cloudflare-vault-sync/` folder (via BRAT or `.zip`).
2. Mint a pairing code scoped to `vault-work`:
   ```sh
   curl -fsS -X POST "${WORKER_URL}/v1/vaults/vault-work/pairing-codes" \
     -H "Authorization: Bearer ${BOOTSTRAP_ENROLLMENT_SECRET}" \
     -H "Content-Type: application/json" \
     -d '{"ttlSeconds": 600}'
   ```
3. On the first device for `vault-work` (for example **MacBook Pro**): open **Settings -> Cloudflare Vault Sync** inside your work vault, enter your existing **Server URL**, set **Vault ID** to `vault-work`, click **Pair device…**, paste the `ocs_pair_…` code, click **Generate fresh key**, save `vault-work`'s new 43-character **Vault Master Key** in your password manager, and click **Pair device** -> **Done**.
4. On any additional device that should sync `vault-work` (for example **Work Laptop**): install **Cloudflare Vault Sync** in its local work vault, mint another code at `/v1/vaults/vault-work/pairing-codes`, set the same **Server URL** and **Vault ID** (`vault-work`), and pair by pasting `vault-work`'s saved **Vault Master Key**.

### Can I reuse the same Vault Master Key across all my vaults?

Technically, yes. Every encrypted metadata record and file blob binds `vaultId` into its `AES-256-GCM` authentication tag (`AAD`), so ciphertext from `vault-personal` cannot be swapped or replayed into `vault-studio` even when both vaults use the same 43-character key.

- **When reusing one key is fine:** Every vault lives strictly on your own personal devices, and you prefer storing a single Vault Master Key in your password manager.
- **When to generate separate keys:** Whenever trust boundaries differ across devices. For example, give `vault-work` its own separate Vault Master Key so a company-managed work laptop never stores the key capable of decrypting `vault-personal` in its OS Keychain.

---

## Everyday behavior, safety nets, and quick troubleshooting

### Automatic sync on desktop vs. mobile backgrounding

- **Desktop and active foreground sessions:** Connected devices receive live WebSocket push notifications (`vault_changed`) within a second of remote commits and upload local edits automatically ~3 seconds after Obsidian saves (`30s` cap during nonstop typing, plus an immediate flush when switching away from the app).
- **Mobile backgrounding:** iOS (and strict Android battery savers) suspends WebSockets while Obsidian is in the background. When you bring Obsidian back to the foreground, the WebSocket reconnects and catches up automatically; you can also open the Inspector and tap **Sync now** (or run `Sync vault now` from the Command Palette) for an immediate check.

### Status bar and recovery inspector

- **On desktop:** Click **`Cloud Sync: ...`** in the bottom status bar to open the **Sync status and recovery inspector**.
- **On mobile or keyboard:** Open **Settings -> Cloudflare Vault Sync -> Open inspector**, or run `Open sync status and recovery inspector` from the Command Palette.
- **What it shows:** Live `syncState` and `connectionState`, your enrolled `dev_…` device ID, WebSocket status, `Last synced seq`, `Tracked files`, `Queued ops`, `Preserved conflicts`, and the **Approve pending bulk delete** safety button if a large batch deletion was paused (`Cloud Sync: Bulk delete paused (N)`).

### Offline edits and conflict copies

- **Offline queue:** Edits made offline (such as on a flight) are written to your vault's local IndexedDB journal (`Cloud Sync: Offline (N queued)`), survive app restarts, and upload automatically as soon as connectivity returns.
- **Zero-loss conflict copies:** If two devices edit the same note before syncing with each other, neither edit overwrites the other. Both versions are kept in your vault as `Note.md` and `Note (Conflict YYYY-MM-DD HHmmss <device>).md` (`Cloud Sync: Synced (1 conflict)`), so you can compare and merge them at your convenience.

### Quick troubleshooting

| Symptom or situation | Fix |
| :--- | :--- |
| **`"Pairing code is invalid, expired, or already used"`** | Verify **Vault ID** in **Settings -> Cloudflare Vault Sync** matches `/v1/vaults/<VAULT_ID>/pairing-codes` character-for-character (case-sensitive, no trailing spaces). Then mint a fresh `ocs_pair_…` code: codes expire after 10 minutes (`600s`) and work only once, and clicking **Generate fresh key** only generates a local encryption key (not a pairing code). |
| **Wrong Vault Master Key pasted on Device #2** (`Cloud Sync: Error` / decryption failure right after pairing) | Mint a fresh `ocs_pair_…` code for that `Vault ID`, open **Pair device…** again on Device #2, paste the new `ocs_pair_…` code, and paste the exact 43-character **Vault Master Key** saved from Device #1. Re-pairing overwrites the wrong key in OS Keychain. |
| **Lost or retired device** | Find its `dev_…` ID (via `GET ${WORKER_URL}/v1/vaults/${VAULT_ID}/devices` using an active device's `ocs_dev_…` token, or from the Inspector's `Vault & device` row) and revoke it immediately using the command below. |

To revoke a lost or retired device (`dev_…`) immediately:

```sh
curl -fsS -X POST "${WORKER_URL}/v1/vaults/${VAULT_ID}/devices/${LOST_DEVICE_ID}/revoke" \
  -H "Authorization: Bearer ${BOOTSTRAP_ENROLLMENT_SECRET}" \
  -H "Content-Type: application/json" \
  -d '{}'
```

Revocation closes any open WebSockets for that device immediately and rejects all future sync or blob requests with `403 Forbidden` (`Cloud Sync: Device revoked`).

For Free-Tier quota sizing, standalone offline-recoverable `"OCSBAK01"` encrypted backup archives, and 30-day deleted-file history / retention garbage collection (`/maintenance/gc`), see [`docs/self-hosting-and-ops.md`](./self-hosting-and-ops.md).
