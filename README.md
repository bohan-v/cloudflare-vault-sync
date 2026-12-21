# Cloudflare Vault Sync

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
- [**Security Policy & Zero-Knowledge Threat Model**](SECURITY.md) — Private vulnerability reporting and E2EE vs. server-visible metadata boundaries.
- [**Contributing Guide**](CONTRIBUTING.md) — Local setup, 4-Ring architecture rules, and pull request checklist.

## Installing the Plugin & Self-Hosted Worker

Plugin (`<version>`, e.g. `0.1.0` — bare SemVer tags matching `manifest.json`) and Worker (`worker-v*.*.*`, e.g. `worker-v0.1.0`) releases are versioned and published independently on GitHub Releases:

1. **Deploy your Cloudflare Worker backend:**
   Download `obsidian-sync-worker-<version>.zip` from the latest `worker-v*` GitHub Release (or build from source and deploy with `npx cf deploy` in `apps/worker`) and follow the [5-minute setup in `docs/self-hosting-and-ops.md`](docs/self-hosting-and-ops.md#1-5-minute-self-hosted-cloudflare-setup) (`npx cf auth login`, `npx cf r2 buckets create --name obsidian-sync-blobs`, `npx cf deploy`, and `npx cf workers secrets update BOOTSTRAP_ENROLLMENT_SECRET --type secret_text`).
2. **Install via Obsidian BRAT (Beta):**
   - Install the **BRAT** community plugin in Obsidian.
   - Run **BRAT: Add a beta plugin for testing** and enter `bohan-v/cloudflare-vault-sync`.
   - Enable **Cloudflare Vault Sync** under **Settings -> Community plugins**.
3. **Manual Installation (`.zip`):**
   - Download `cloudflare-vault-sync-<version>.zip` from the latest `<version>` GitHub Release (e.g. `0.1.0`).
   - Extract into your vault's plugin folder:
     ```sh
     mkdir -p "<vault>/.obsidian/plugins/cloudflare-vault-sync"
     unzip cloudflare-vault-sync-0.1.0.zip -d "<vault>/.obsidian/plugins/cloudflare-vault-sync"
     ```
   - Reload Obsidian and enable **Cloudflare Vault Sync**.

## Monorepo Architecture

Dependencies point strictly inward (`Ring 4 / Ring 3 -> Ring 2 -> Ring 1`) and are enforced by AST inspection (`scripts/check-structure.mjs`):

| Workspace | Path | Ring | Role |
| :--- | :--- | :--- | :--- |
| `@ocs/protocol` | `packages/protocol` | Ring 1 | Wire contracts, capability negotiation, error envelopes, Valibot schemas |
| `@ocs/sync-core` | `packages/sync-core` | Ring 2 | Platform-agnostic WebCrypto E2EE sync engine, journal, conflict & backup codecs |
| `cloudflare-vault-sync` | `apps/obsidian-plugin` | Ring 3 (Client) | Desktop + mobile Obsidian plugin (`main.js` + `styles.css`), Keychain & IndexedDB adapters, native status bar & modals |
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
- `just package-plugin` — Build and verify `dist/release/cloudflare-vault-sync/` + `cloudflare-vault-sync-<version>.zip`
- `just package-worker` — Build and verify `dist/release/worker/` + `obsidian-sync-worker-<version>.zip`
- `(cd apps/worker && npx cf deploy --dry-run)` — Validate `cloudflare.config.ts` and bundle Worker upload (`--mode staging` for staging)
- `just qa-local` — Run Dual-Obsidian macOS + Linux Docker E2E suite against local Miniflare Worker/DO/R2
- `just qa-staging` — Run Dual-Obsidian E2E suite against isolated `QA_STAGING_URL`
- `just qa-release-gate` — Run full release gate (`validate-pr`, `package-plugin`, `package-worker`, Dual-Obsidian E2E, hygiene audit, and `dist/release/qa-release-gate-report.{json,md}`)
- `just qa-staging-gate` — Run full release gate strictly against `QA_TARGET=staging` (requires `QA_STAGING_URL` + `QA_BOOTSTRAP_ENROLLMENT_SECRET`)

## License

Released under the [MIT License](LICENSE).

