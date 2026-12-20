# Obsidian Cloud Sync

End-to-end encrypted Obsidian vault synchronization backed by Cloudflare Workers, SQLite Durable Objects, and R2.

## Prerequisites

- Node.js `>= 22`
- `npm` (workspaces; do not use `pnpm` or `yarn`)
- [`just`](https://github.com/casey/just)

## Quickstart

```sh
npm ci
just setup-hooks
just validate-pr
```

## Monorepo Layout

| Workspace | Path | Ring | Role |
| :--- | :--- | :--- | :--- |
| `@ocs/protocol` | `packages/protocol` | Ring 1 | Wire contracts, protocol version, schemas |
| `@ocs/sync-core` | `packages/sync-core` | Ring 2 | Platform-agnostic E2EE sync engine |
| `obsidian-cloud-sync` | `apps/obsidian-plugin` | Ring 3 (Client) | Desktop + mobile Obsidian plugin (`isDesktopOnly: false`) |
| `@ocs/worker` | `apps/worker` | Ring 3 (Server) | Cloudflare Worker, `VaultCoordinator` SQLite DO, R2 `BLOBS` |
| `@ocs/qa-harness` | `apps/qa-harness` | Ring 4 (QA) | Cross-platform E2E harness (`local` & `staging`) |

## Common Commands

- `just fmt` — Format repository with Biome
- `just fmt-check` — Verify formatting without modifying files
- `just lint` — Run Biome linter (`--error-on-warnings`)
- `just typecheck` — Run strict TypeScript checks across all workspaces and tests
- `just structure` — Enforce file/function size, parameter count, naming, and ring import boundaries
- `just build` — Build workspace packages, Obsidian CJS bundle (`dist/main.js`), and Worker bundle
- `just test` — Run Vitest test suites across all workspaces
- `just validate-pr` — Run all gates (`fmt-check`, `lint`, `typecheck`, `structure`, `build`, `test`)
