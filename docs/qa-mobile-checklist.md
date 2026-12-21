# Manual Mobile Pre-Release Validation Checklist (iOS & Android)

Complete this ~10–15 minute manual runbook on **iOS** and **Android** before cutting any stable `<version>` (e.g. `0.1.0`) plugin GitHub Release (`task_01ma7xxtac8vy5bt0yg67qk1c1` — Release Gate #6).

Automated CI and `just qa-release-gate` verify WebCrypto, IndexedDB, path portability, selective checkout, rolling upgrades, and zero `node:*` built-ins across macOS APFS and Linux `arm64` Docker Obsidian. This checklist validates the remaining mobile-only runtime surfaces: Capacitor WebView lifecycle (`visibilitychange`), OS Keychain (`app.secretStorage`), camera/file-picker attachments, and cellular/Airplane-mode transitions.

---

## 0. Mandatory Environment Isolation Rule

- **Dedicated disposable test vault only:** Create a fresh local test vault on your desktop and mobile devices (for example `OCS-Mobile-QA-2026-04`) and use a disposable `vaultId` (for example `vault-mobile-qa-202604`). **Never** run release-candidate validation against a personal vault.
- **Isolated staging Worker only:** Point all test devices at your isolated Cloudflare staging deployment (`npx cf deploy --mode staging` -> `obsidian-sync-worker-staging` + `obsidian-sync-blobs-staging`), **never** your production Worker URL.

---

## 1. Install Candidate Build & Verify Keychain Secret Isolation (~2 min)

1. Run `just package-plugin` (or download `cloudflare-vault-sync-<version>.zip` from the candidate workflow run / BRAT beta `bohan-v/cloudflare-vault-sync`).
2. Install into `<test-vault>/.obsidian/plugins/cloudflare-vault-sync/` on both **iOS** (via Files / iCloud / BRAT) and **Android** (via Files / ADB / BRAT) alongside one paired desktop test vault.
3. Enable **Cloudflare Vault Sync** under **Settings -> Community plugins**:
   - [ ] Plugin loads cleanly on iOS and Android without any desktop-only warning (`manifest.json` has `"isDesktopOnly": false`).
4. After pairing in Step 2, inspect `<test-vault>/.obsidian/plugins/cloudflare-vault-sync/data.json`:
   - [ ] `data.json` contains **zero** `ocs_dev_` device tokens, `qaSecrets`, or base64url Vault Master Keys — credentials reside exclusively in `app.secretStorage` (iOS Keychain / Android Keystore under `ocs-v1-<slug>-<hash12>-*`).

---

## 2. One-Time Pairing & Live Inspector Readiness (~2 min)

1. Mint a fresh one-time pairing code against the staging Worker for each mobile device:
   ```sh
   curl -fsS -X POST "${QA_STAGING_URL}/v1/vaults/${VAULT_ID}/pairing-codes" \
     -H "Authorization: Bearer ${QA_BOOTSTRAP_ENROLLMENT_SECRET}" \
     -H "Content-Type: application/json" \
     -d '{"ttlSeconds": 600}'
   ```
2. On mobile, open **Settings -> Cloudflare Vault Sync**, enter the staging **Server URL**, disposable **Vault ID**, and **Device label** (e.g. `iPhone QA` / `Pixel QA`), and tap **Verify connection**:
   - [ ] Notice confirms `Connected to sync server (protocol v1).`
3. Tap **Pair device…**, paste `ocs_pair_…` and the desktop test vault's 43-character **Vault Master Key**, and tap **Pair device**.
4. Open **Sync status and recovery inspector** (via **Settings -> Cloudflare Vault Sync -> Open inspector** or Command Palette `Open sync status and recovery inspector`; also check the bottom status bar on desktop):
   - [ ] Banner shows **Cloud Sync: Synced** (`syncState: idle · connectionState: ready`, `WebSocket: connected`, `Queued ops: 0`).

---

## 3. Foreground Bidirectional Markdown & Camera / Multi-MB PDF Sync (~3 min)

1. On desktop, create `MobileQA/Welcome.md` and edit it; confirm it appears on iOS and Android within a few seconds (`3s` quiet-window debounce + hibernated WebSocket push).
2. On mobile, edit `MobileQA/Welcome.md`, embed a **camera photo** (`JPG`/`PNG`/`HEIC`), and add a **`>= 2.5 MB` PDF** (`MobileQA/Reference.pdf`).
3. Verify convergence on desktop and the second mobile device:
   - [ ] Markdown edits, camera photo preview, and `Reference.pdf` render cleanly on all devices.
   - [ ] `shasum -a 256` of `Reference.pdf` and the photo on desktop matches the source files byte-for-byte.

---

## 4. Airplane-Mode Offline Edits & Deterministic Conflict Preservation (~3 min)

1. Enable **Airplane Mode** on the mobile device; open `SyncInspectorModal` and tap **Sync now** (or edit a note) to confirm `Offline` state.
2. While mobile is in Airplane Mode:
   - On **mobile**, edit `MobileQA/Welcome.md` with unique mobile offline text and create `MobileQA/OfflineMobile.md` (`Queued ops >= 2`).
   - On **desktop** (online), edit `MobileQA/Welcome.md` with divergent desktop text and confirm desktop reaches `Synced`.
3. Disable **Airplane Mode** on mobile and wait for automatic reconnect catch-up:
   - [ ] Mobile automatically drains `Queued ops: 0` and transitions back to `Synced` without manual intervention.
   - [ ] `MobileQA/OfflineMobile.md` arrives on desktop intact.
   - [ ] Both edits to `MobileQA/Welcome.md` are preserved across all devices via `MobileQA/Welcome.md` + `MobileQA/Welcome (Conflict YYYY-MM-DD HHmmss <device>).md` (`Preserved conflicts >= 1`) with **zero** lost text.

---

## 5. Mobile Selective Checkout (`Included folders`) (~2 min)

1. On desktop, create `MobileNotes/Active.md` and `DesktopOnlyArchive/HeavyBundle.pdf` (multi-MB), and let desktop reach `Synced`.
2. On mobile, open **Settings -> Cloudflare Vault Sync**, set **Included folders** to `MobileNotes`, and tap **Apply selective checkout**:
   - [ ] `MobileNotes/Active.md` is present on mobile, while `DesktopOnlyArchive/` (and `MobileQA/` if outside `MobileNotes`) is **not** stored on mobile disk.
3. Edit `MobileNotes/Active.md` on mobile and wait for desktop to sync:
   - [ ] Desktop receives the updated `MobileNotes/Active.md` AND **retains** `DesktopOnlyArchive/HeavyBundle.pdf` untouched (unselected folders are never deleted remotely).

---

## 6. App Backgrounding & Force-Close Recovery (~2 min)

1. **Background flush (`visibilitychange`):** Edit `MobileNotes/Active.md` on mobile and immediately swipe Obsidian to the OS background; verify the edit still arrives on desktop without reopening mobile first.
2. **Force-close IndexedDB journal recovery:**
   - Enable **Airplane Mode** on mobile.
   - Create `MobileNotes/SurvivedForceClose.md` on mobile (`SyncInspectorModal` shows `Queued ops >= 1`).
   - Swipe-kill / force-close Obsidian from the iOS App Switcher or Android Recents.
   - Reopen Obsidian while still in Airplane Mode -> confirm `SyncInspectorModal` still reports `Queued ops >= 1`.
   - Disable **Airplane Mode** -> confirm `MobileNotes/SurvivedForceClose.md` replays from IndexedDB and arrives intact on desktop (`Queued ops: 0`).

---

## 7. Staging Cleanup & Pre-Release Sign-Off Block

Wipe the disposable staging vault when finished so zero test ciphertext remains in staging R2/DO:

```sh
curl -fsS -X DELETE "${QA_STAGING_URL}/v1/vaults/${VAULT_ID}/qa-reset" \
  -H "Authorization: Bearer ${QA_BOOTSTRAP_ENROLLMENT_SECRET}"
```

Copy and paste the completed sign-off block into the release PR or `<version>` plugin GitHub Release notes:

```markdown
### Mobile Pre-Release Validation Sign-Off (`Release Gate #6`)

- **Date (UTC):** YYYY-MM-DD
- **Candidate Git SHA:** `<git-sha>`
- **Plugin Version:** `0.1.0` (`isDesktopOnly: false`)
- **Staging Worker Version:** `0.1.0` (`--mode staging`)
- **Disposable Test Vault ID:** `vault-mobile-qa-...` (`qa-reset` wiped: Yes)
- **iOS Device / OS / Obsidian:** `<e.g. iPhone 16 Pro, iOS 18.4, Obsidian 1.11.7>`
- **Android Device / OS / Obsidian:** `<e.g. Pixel 9, Android 15, Obsidian 1.11.7>`
- **Automated Gate Report:** `dist/release/qa-release-gate-report.md` (`PASS`)

| # | Check | iOS | Android |
| :- | :--- | :-: | :-: |
| 1 | Candidate install & `app.secretStorage` Keychain isolation (no secrets in `data.json`) | [ ] PASS | [ ] PASS |
| 2 | One-time pairing (`ocs_pair_…` + VMK) & `SyncInspectorModal` `Synced` state | [ ] PASS | [ ] PASS |
| 3 | Bidirectional Markdown + camera photo + `>= 2.5 MB` PDF SHA-256 parity | [ ] PASS | [ ] PASS |
| 4 | Airplane-mode offline queue + concurrent edit `(Conflict …)` preservation | [ ] PASS | [ ] PASS |
| 5 | Selective checkout (`Included folders`) skips unselected blobs without remote delete | [ ] PASS | [ ] PASS |
| 6 | Background `visibilitychange` flush + force-close IndexedDB journal replay | [ ] PASS | [ ] PASS |

- **Tester:** `@<handle>`
- **Verdict:** `APPROVED FOR STABLE RELEASE` / `BLOCKED`
```
