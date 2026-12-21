# AGENTS.md — Cloudflare Vault Sync Engineering Guide

## 1. Toolchain & Workspace Rules

- **Package manager:** `npm` workspaces only (`package-lock.json` committed). Never use `pnpm` or `yarn`.
- **Runtime & compiler:** Node.js `>= 22`, TypeScript `5.x` (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, `verbatimModuleSyntax`).
- **Formatter & linter:** Biome (`biome.json`) is the single source of truth (`2`-space indent, LF line endings).

## 2. 4-Ring Monorepo Architecture & Hard Import Boundaries

Dependencies point strictly inward (`Ring 4 / Ring 3 -> Ring 2 -> Ring 1`). `scripts/check-structure.mjs` enforces these walls via TypeScript AST inspection:

| Package / App | Path | Ring | Allowed Internal Deps & Platform Boundaries |
| :--- | :--- | :--- | :--- |
| `@ocs/protocol` | `packages/protocol` | Ring 1 | Zero `@ocs/*`, `obsidian`, `cloudflare:*`, or Node built-in (`node:*` / bare) imports. |
| `@ocs/sync-core` | `packages/sync-core` | Ring 2 | `@ocs/protocol` only. Zero `obsidian`, `cloudflare:*`, or Node built-in imports. |
| `cloudflare-vault-sync` | `apps/obsidian-plugin` | Ring 3 (Client) | `@ocs/protocol`, `@ocs/sync-core`, `obsidian`. **Zero Node built-in**, `cloudflare:*`, `@ocs/worker`, or `@ocs/qa-harness` imports (preserves iOS/Android WebView parity). |
| `@ocs/worker` | `apps/worker` | Ring 3 (Server) | `@ocs/protocol` (and `@ocs/sync-core` if pure), `cloudflare:*`. Zero `obsidian` or `@ocs/qa-harness` imports. |
| `@ocs/qa-harness` | `apps/qa-harness` | Ring 4 (QA) | Cross-platform test runner (`local` / `staging`); never imported by Rings 1–3. |

## 3. Code Shape, Naming & Type-Safety Guardrails

Enforced on every production source file (`packages/*/src/**`, `apps/*/src/**`):

- **File size:** `<= 300` lines per production file (split cohesive modules early).
- **Function size:** `<= 50` lines per function, method, constructor, or arrow function.
- **Parameters:** `<= 5` parameters per callable (prefer typed options objects over positional or boolean flags).
- **No catch-all filenames:** `utils.ts`, `helpers.ts`, `common.ts`, and `misc.ts` (case-insensitive) are banned everywhere under `packages/` and `apps/`.
- **Strict lint rules:** `noExplicitAny`, `noUnusedImports`, `noUnusedVariables`, and `useConst` are errors repo-wide; `noNonNullAssertion` (`!`) is an error in `**/src/**`.
- **No dead stubs:** Ship cohesive, working slices without `TODO` throw stubs or unused scaffolding.

## 4. Testing & Personal-Vault Safety Rules

- **Test separation:** Tests live strictly under `packages/*/test/**`, `apps/*/test/**`, or root `test/**`. `*.test.ts` and `*.spec.ts` are forbidden inside `**/src/**`.
- **Personal-vault isolation (QA):** Automated QA must use disposable directories (`.qa-runs/` or `$TMPDIR/ocs-qa-*`), verify canonical paths never touch `$HOME/Documents`, `$HOME/Library/Application Support/obsidian`, or `$OBSIDIAN_VAULT_PATH`, and never invoke `open -a Obsidian` or `obsidian://` URIs.

## 5. Standard `just` Commands

- `just setup-hooks` — Configure `core.hooksPath` to `scripts/hooks`
- `just fmt` / `just fmt-check` — Format or check formatting with Biome
- `just lint` — Lint with Biome (`--error-on-warnings`)
- `just typecheck` — Typecheck all workspace `src/` and `test/` projects
- `just structure` — Run AST structural, complexity, and ring-boundary checks
- `just build` — Compile packages, CJS plugin `dist/main.js`, and Worker bundle
- `just package-plugin` — Build and verify `dist/release/cloudflare-vault-sync/` + `cloudflare-vault-sync-<version>.zip`
- `just package-worker` — Build and verify `dist/release/worker/` + `obsidian-sync-worker-<version>.zip`
- `just test` — Run all Vitest suites
- `just validate-pr` — Full gate: `fmt-check`, `lint`, `typecheck`, `structure`, `build`, `test`
- `just qa-local` — Build and run Dual-Obsidian macOS + Linux Docker E2E suite against local Miniflare Worker/DO/R2
- `just qa-staging` — Build and run Dual-Obsidian E2E suite against `QA_STAGING_URL`
- `just qa-release-gate` — Run full automated release gate (`validate-pr`, `package-plugin`, `package-worker`, Dual-Obsidian E2E, post-run hygiene audit, and `dist/release/qa-release-gate-report.{json,md}`)
- `just qa-staging-gate` — Run full automated release gate strictly against `QA_TARGET=staging` (failing fast if `QA_STAGING_URL` or `QA_BOOTSTRAP_ENROLLMENT_SECRET` is missing)

## 6. Definition of Done

1. `just fmt` produces no diff and `just validate-pr` passes with zero warnings or errors.
2. Every behavioral or structural rule added/changed has deterministic automated test coverage.
3. Ring boundaries, file/function budgets, and `package-lock.json` remain clean and in sync.
