# Compatibility, Migrations & Rolling-Upgrade Policy

This document defines the wire, storage, and client-format compatibility guarantees enforced across `@ocs/protocol`, `@ocs/sync-core`, `cloudflare-vault-sync`, and `@ocs/worker`.

## 1. Independent Version Axes

| Axis | Source of Truth | Purpose |
| :--- | :--- | :--- |
| **Plugin SemVer** (`manifest.version`) | `apps/obsidian-plugin/manifest.json` | Informational release version sent in `/v1/handshake`; never used as a hard gate. |
| **Wire Protocol Range** (`PROTOCOL_VERSION = 1`) | `packages/protocol/src/version.ts` | Negotiates HTTP/WebSocket transport framing via `supportedProtocolRange` on `POST /v1/handshake`. |
| **Client Format Version** (`CLIENT_FORMAT_VERSION = 1`) | `packages/protocol/src/version.ts`, `vault_meta.min_client_format_version` | Guards encrypted payload/metadata AAD & vault semantics per vault (`x-ocs-client-format-version`). |
| **DO SQLite Schema** (`VAULT_SCHEMA_VERSION = 2`) | `apps/worker/src/do-migrations.ts` | Incremental server-side Durable Object SQLite schema (`schema_migrations`). |
| **Client State Schema** (`SYNC_STATE_SCHEMA_VERSION = 2`) | `packages/sync-core/src/migrations/state-migrations.ts` | Incremental client-side IndexedDB `SyncStateSnapshot` schema (`stateSchemaVersion`). |

## 2. Rolling-Upgrade Matrix (`vN` Server ↔ `vN-1` Client)

1. **Deploy Worker (`@ocs/worker`) before or independently of plugin updates:**
   - Minor protocol extensions (`compactedThroughSeq`, `reconcileMode`, `selective-checkout-v1` capability) are additive.
   - Wave 2A/3A `v1` clients that omit `x-ocs-client-format-version` default to format `v1` and remain fully functional on any vault whose `min_client_format_version <= 1`.
   - Unknown capability tokens advertised by newer clients or servers are filtered via `filterKnownCapabilities` without breaking `/v1/handshake`.
2. **Enacting a breaking vault format upgrade (`minClientFormatVersion`):**
   - Vault format upgrades are opt-in per vault via authenticated `POST /v1/vaults/:vaultId/format-requirement` (`{ minClientFormatVersion }`) and are monotonic (decreases `< current` are rejected with HTTP `400`).
   - Once raised, any client with `clientFormatVersion < minClientFormatVersion` receives `{ compatible: false, reason: "client_upgrade_required", minClientFormatVersion }` on `/v1/handshake`, HTTP `426` (`code: "client_upgrade_required"`) on sync/blob/history/WS-ticket routes, and close code `4426` (`WS_CLOSE_UPGRADE_REQUIRED`) on active WebSockets.
3. **Client `SafePauseUpgradeRequired` circuit breaker:**
   - Upon receiving `client_upgrade_required` on startup handshake or HTTP `426` / WS `4426` mid-session, the client transitions `syncState` to `"upgrade_required"`, exposes `requiredClientFormatVersion` in diagnostics, closes its live WebSocket, and halts push/pull retries.
   - **Zero local mutation guarantee:** Local vault files and `pendingJournalEntries` are preserved untouched. Once an upgraded plugin (`clientFormatVersion >= minClientFormatVersion`) loads against the vault, pending journal entries replay idempotently and sync resumes.

## 3. Restartable Storage Migrations & Rollback Boundaries

- **Durable Object SQLite (`apps/worker/src/do-migrations.ts`):**
  - Migrations execute inside `ctx.blockConcurrencyWhile` with per-step `ctx.storage.transactionSync` transactions recorded in `schema_migrations (version, name, applied_at)`.
  - Each DDL change inspects existing schema state (e.g., `PRAGMA table_info(vault_meta)` before `ALTER TABLE`) so pre-existing v1 vaults and interrupted runs upgrade idempotently without data loss.
  - **Worker rollback boundary:** Additive columns with `DEFAULT` values (`compacted_through_seq DEFAULT 0`) allow safe Worker code rollback to `vN-1` as long as `vault_meta.min_client_format_version` has not been raised.
- **Client IndexedDB (`packages/sync-core/src/migrations/state-migrations.ts`):**
  - `migrateSyncStateSnapshot` upgrades v1 snapshots to `stateSchemaVersion: 2` (`deferredRemoteRecords: {}`) while preserving all cursors, tracked files, conflicts, and `pendingJournalEntries`.
  - `IndexedDbSyncStateStore.load()` persists the v1 → v2 upgrade inside a strict `readwrite` transaction. If a downgraded plugin encounters a higher `stateSchemaVersion > SYNC_STATE_SCHEMA_VERSION`, it throws `UnsupportedStateSchemaError` rather than overwriting newer state.

## 4. Long-Offline Reconnect Across History Compaction

- `POST /v1/vaults/:vaultId/maintenance/gc` supports `{ retentionDays, compactSupersededRevisions }`. Compacting superseded revisions older than the retention cutoff always retains every file's current `head_vault_seq` row (live upserts and unexpired delete tombstones) and advances `vault_meta.compacted_through_seq`.
- Active clients (`since >= compactedThroughSeq`) receive incremental `reconcileMode: "delta"` pages.
- Long-offline clients (`0 < since < compactedThroughSeq`) receive `reconcileMode: "head_snapshot"` pages (paginated monotonically via `snapshotAfter`), reconciling all current remote heads and detecting files deleted and GC-purged while offline while preserving any offline local edits (`kept_local_over_remote_delete`).

## 5. Multi-Vault Keychain & Selective Checkout Safety

- **Keychain scoping:** Credentials in Obsidian's app-wide `app.secretStorage` use `[a-z0-9-]` vault-scoped keys (`ocs-v1-<slug>-<sha256Prefix12>-device-token`, `-device-id`, `-vmk`), with non-destructive read fallback and lazy migration from legacy un-scoped keys when `ocs-vault-id` matches (or is unset).
- **Selective checkout (`selective-checkout-v1`):** Unselected remote paths never download R2 blobs and are tracked in `deferredRemoteRecords` so widening `selectiveCheckout` materializes them without vault reset, while narrowing `selectiveCheckout` never deletes unselected files on the server.
