# Obsidian Cloud Sync

Zero-knowledge, end-to-end encrypted (`AES-256-GCM` + `HKDF-SHA256` + `Argon2id`) Obsidian vault synchronization across macOS, Linux, Windows, iOS, and Android (`isDesktopOnly: false`), self-hosted on Cloudflare's **`$0/mo` Free Tier** (Workers + SQLite Durable Objects + R2).

## Highlights

- **True Zero-Knowledge E2EE:** A client-generated 256-bit Vault Master Key encrypts all file payloads, paths, timestamps, and metadata via WebCrypto (`crypto.subtle`) before upload. Credentials live in Obsidian's OS Keychain (`app.secretStorage`).
- **Durable Journal & Safe Conflict Preservation:** Local mutations journal to IndexedDB before network I/O, commit transactionally only after verified R2 blob upload + SQLite Durable Object commit, preserve divergent concurrent edits as conflict copies, and pause destructive bulk deletes behind an explicit approval gate.
- **`$0/mo` Cloudflare Free-Tier Footprint:** `3s` commit debounce, `plainSha256` R2 blob deduplication, and Durable Object WebSocket Hibernation keep multi-device daily sync well under 2% of Cloudflare Free quotas.
- **Zero Mobile Compromise & Zero Telemetry:** Pure browser/WebView bundle (`zero node:*` built-ins, zero third-party analytics/telemetry URLs) with per-device selective folder checkout and standalone offline-recoverable `"OCSBAK01"` encrypted backups.

## Documentation

- [**User Onboarding & Multi-Vault Setup Guide**](docs/user-onboarding.md) — Step-by-step Cloudflare server setup, first desktop vault enrollment, iPhone/Android pairing (including private `.zip` install and selective checkout), and multi-vault multi-device configuration.
- [**Self-Hosting, `$0/mo` Sizing & Operations Guide**](docs/self-hosting-and-ops.md) — 5-minute Cloudflare Worker/DO/R2 setup, device pairing & revocation, Free-Tier cost breakdown, `"OCSBAK01"` offline backups, and retention GC.
- [**Compatibility, Migrations & Rolling-Upgrade Policy**](docs/compatibility-and-upgrades.md) — Independent protocol/format/schema version axes, `vN` ↔ `vN-1` rolling upgrades, `SafePauseUpgradeRequired` circuit breaker, and safe rollback boundaries.
- [**Manual Mobile Pre-Release Validation Checklist**](docs/qa-mobile-checklist.md) — 10–15 minute iOS & Android Keychain, camera/PDF, Airplane-mode conflict, selective checkout, and force-close validation runbook for stable releases.

## Installing the Plugin & Self-Hosted Worker

Plugin (`plugin-v*.*.*`) and Worker (`worker-v*.*.*`) releases are versioned and published independently on GitHub Releases:

1. **Deploy your Cloudflare Worker backend:**
   Download `obsidian-sync-worker-<version>.zip` from the latest `worker-v*` GitHub Release (or build from source and deploy with `npx cf deploy` in `apps/worker`) and follow the [5-minute setup in `docs/self-hosting-and-ops.md`](docs/self-hosting-and-ops.md#1-5-minute-self-hosted-cloudflare-setup) (`npx cf auth login`, `npx cf r2 buckets create --name obsidian-sync-blobs`, `npx cf deploy`, and `npx cf workers secrets update BOOTSTRAP_ENROLLMENT_SECRET --type secret_text`).
2. **Install via Obsidian BRAT (Beta):**
   - Install the **BRAT** community plugin in Obsidian.
   - Run **BRAT: Add a beta plugin for testing** and enter `bohan-v/obsidian-sync-service`.
   - Enable **Obsidian Cloud Sync** under **Settings -> Community plugins**.
3. **Manual Alpha Installation (`.zip`):**
   - Download `obsidian-cloud-sync-<version>.zip` from the latest `plugin-v*` GitHub Release.
   - Extract into your vault's plugin folder:
     ```sh
     mkdir -p "<vault>/.obsidian/plugins/obsidian-cloud-sync"
     unzip obsidian-cloud-sync-0.1.0.zip -d "<vault>/.obsidian/plugins/obsidian-cloud-sync"
     ```
   - Reload Obsidian and enable **Obsidian Cloud Sync**.

## Monorepo Architecture

Dependencies point strictly inward (`Ring 4 / Ring 3 -> Ring 2 -> Ring 1`) and are enforced by AST inspection (`scripts/check-structure.mjs`):

| Workspace | Path | Ring | Role |
| :--- | :--- | :--- | :--- |
| `@ocs/protocol` | `packages/protocol` | Ring 1 | Wire contracts, capability negotiation, error envelopes, Valibot schemas |
| `@ocs/sync-core` | `packages/sync-core` | Ring 2 | Platform-agnostic WebCrypto E2EE sync engine, journal, conflict & backup codecs |
| `obsidian-cloud-sync` | `apps/obsidian-plugin` | Ring 3 (Client) | Desktop + mobile Obsidian plugin (`main.js` + `styles.css`), Keychain & IndexedDB adapters, native status bar & modals |
| `@ocs/worker` | `apps/worker` | Ring 3 (Server) | Cloudflare Worker router, `VaultCoordinator` SQLite Durable Object + hibernated WebSockets, R2 `BLOBS` |
| `@ocs/qa-harness` | `apps/qa-harness` | Ring 4 (QA) | Dual-Obsidian native macOS + Linux Docker (`Xvfb`) CDP E2E harness (`local` & `staging`) |

## Development, Packaging & QA Commands

Requires Node.js `>= 22`, `npm` workspaces, and [`just`](https://github.com/casey/just):

```sh
npm ci
just setup-hooks
just validate-pr
```

- `just fmt` / `just fmt-check` — Format or check formatting with Biome
- `just lint` — Lint with Biome (`--error-on-warnings`)
- `just typecheck` — Strict TypeScript check across all workspaces and test suites
- `just structure` — Enforce file/function size, parameter budgets, and ring import boundaries
- `just build` — Build workspace packages, Obsidian CJS bundle (`dist/main.js`), and Worker bundle
- `just test` — Run all Vitest unit and integration suites
- `just validate-pr` — Full gate (`fmt-check`, `lint`, `typecheck`, `structure`, `build`, `test`)
- `just package-plugin` — Build and verify `dist/release/obsidian-cloud-sync/` + `obsidian-cloud-sync-<version>.zip`
- `just package-worker` — Build and verify `dist/release/worker/` + `obsidian-sync-worker-<version>.zip`
- `(cd apps/worker && npx cf deploy --dry-run)` — Validate `cloudflare.config.ts` and bundle Worker upload (`--mode staging` for staging)
- `just qa-local` — Run Dual-Obsidian macOS + Linux Docker E2E suite against local Miniflare Worker/DO/R2
- `just qa-staging` — Run Dual-Obsidian E2E suite against isolated `QA_STAGING_URL`
- `just qa-release-gate` — Run full release gate (`validate-pr`, `package-plugin`, `package-worker`, Dual-Obsidian E2E, hygiene audit, and `dist/release/qa-release-gate-report.{json,md}`)
- `just qa-staging-gate` — Run full release gate strictly against `QA_TARGET=staging` (requires `QA_STAGING_URL` + `QA_BOOTSTRAP_ENROLLMENT_SECRET`)
