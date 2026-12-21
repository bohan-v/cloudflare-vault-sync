# Contributing to Cloudflare Vault Sync

Thank you for contributing to Cloudflare Vault Sync! This guide covers local setup, monorepo boundaries, Obsidian Community Directory requirements, and our pull request checklist.

## Prerequisites

- **Node.js `>= 22`**
- **`npm` workspaces only** (`package-lock.json` is committed; never use `pnpm` or `yarn`)
- **[`just`](https://github.com/casey/just)** command runner
- *(Optional, for full Dual-Obsidian E2E gates)* macOS `Obsidian.app` + Docker Desktop (`linux/arm64` / `linux/amd64`)

## Quickstart

```sh
npm ci
just setup-hooks
just validate-pr
```

`just setup-hooks` configures `core.hooksPath` to `scripts/hooks`, running formatting, Biome lint, and AST structure checks on `pre-commit` and the full `just validate-pr` gate (including `typecheck`, `build`, and `test`) on `pre-push`.

## 4-Ring Monorepo Architecture

Dependencies point strictly inward (`Ring 4 / Ring 3 -> Ring 2 -> Ring 1`) and are enforced on every file by `scripts/check-structure.mjs`:

| Workspace | Path | Ring | Boundary Rules |
| :--- | :--- | :--- | :--- |
| `@ocs/protocol` | `packages/protocol` | Ring 1 | Pure wire contracts & Valibot schemas. Zero `@ocs/*`, `obsidian`, `cloudflare:*`, or Node built-in imports. |
| `@ocs/sync-core` | `packages/sync-core` | Ring 2 | WebCrypto E2EE sync engine, journal, conflict & `"OCSBAK01"` backup codecs. Imports `@ocs/protocol` only; zero `obsidian`, `cloudflare:*`, or Node built-ins. |
| `cloudflare-vault-sync` | `apps/obsidian-plugin` | Ring 3 (Client) | Desktop + mobile Obsidian plugin (`isDesktopOnly: false`). Imports `@ocs/protocol`, `@ocs/sync-core`, and `obsidian`; **zero Node built-ins** or `cloudflare:*` imports. |
| `@ocs/worker` | `apps/worker` | Ring 3 (Server) | Cloudflare Worker router, `VaultCoordinator` SQLite Durable Object, and R2 `BLOBS`. Zero `obsidian` imports. |
| `@ocs/qa-harness` | `apps/qa-harness` | Ring 4 (QA) | Isolated Dual-Obsidian E2E runner (`local` & `staging`); never imported by Rings 1–3. |

## Code Shape, Safety & Plugin Standards

- **Size & complexity budgets (`packages/*/src/**`, `apps/*/src/**`):**
  - `<= 300` lines per production source file
  - `<= 50` lines per function, method, constructor, or arrow function
  - `<= 5` parameters per callable (prefer typed options objects)
  - Catch-all filenames (`utils.ts`, `helpers.ts`, `common.ts`, `misc.ts`) are forbidden
- **Formatting & lint:** Biome (`just fmt` / `just lint`) is the single source of truth (`noExplicitAny`, `noUnusedImports`, `noUnusedVariables`, `useConst`, and `noNonNullAssertion` in `src/`).
- **Test separation & personal-vault safety:**
  - All `*.test.ts` / `*.spec.ts` files live under `packages/*/test/**`, `apps/*/test/**`, or root `test/**` (never inside `src/`).
  - Automated QA runs strictly inside disposable `.qa-runs/` or `$TMPDIR/ocs-qa-*` paths and never touches personal Obsidian vaults or invokes `open -a Obsidian` / `obsidian://` URIs.
- **Obsidian Community Directory compliance (`apps/obsidian-plugin`):**
  - Keep root `manifest.json` + `versions.json` identical to `apps/obsidian-plugin/{manifest,versions}.json`.
  - Plugin releases use bare SemVer git tags (`0.1.0`) matching `manifest.json` `version`; Worker releases use `worker-v*.*.*`.
  - Use sentence case for commands, modal titles, and settings; render section headings via `new Setting(containerEl).setName("...").setHeading()` without repeating `"Settings"` or `"Cloudflare Vault Sync"`.
  - Never use `innerHTML` / `outerHTML`; scope all CSS rules in `styles.css` under `.ocs-*` using Obsidian theme CSS variables; clean up all listeners/WebSockets in `onunload()` without detaching workspace leaves.

## Pull Request Checklist

Before opening a pull request targeting `master`:

- [ ] Added or updated deterministic unit/integration tests covering all behavioral or structural changes
- [ ] `just fmt` produces zero diff
- [ ] `just validate-pr` (`fmt-check`, `lint`, `typecheck`, `structure`, `build`, `test`) passes with zero warnings or errors
- [ ] `just package-plugin` and `just package-worker` succeed
- [ ] `(cd apps/worker && npx cf deploy --dry-run && npx cf deploy --mode staging --dry-run)` succeeds
- [ ] `package-lock.json` is clean and in sync when any `package.json` metadata or dependency changes
