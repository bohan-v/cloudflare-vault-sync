import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Plugin as EsbuildPlugin } from "esbuild";

function replaceRequired(
  source: string,
  target: string,
  replacement: string,
  label: string,
): string {
  if (!source.includes(target)) {
    throw new Error(`Compat bundle transform failed to match "${label}"`);
  }
  return source.replaceAll(target, replacement);
}

function transformCapabilitiesVnMinus1(source: string): string {
  return replaceRequired(
    source,
    '  "selective-checkout-v1",\n',
    "",
    "capabilities.ts selective-checkout-v1",
  );
}

function transformPluginModuleVnMinus1(filePath: string, source: string): string | null {
  const normalized = filePath.split(path.sep).join("/");
  if (normalized.endsWith("/packages/protocol/src/capabilities.ts")) {
    return transformCapabilitiesVnMinus1(source);
  }
  if (normalized.endsWith("/packages/sync-core/src/migrations/upgrade-guard.ts")) {
    return replaceRequired(
      source,
      "    [CLIENT_FORMAT_VERSION_HEADER]: String(resolveClientFormatVersion(clientFormatVersion)),",
      "    ...(clientFormatVersion === -1 ? { [CLIENT_FORMAT_VERSION_HEADER]: String(resolveClientFormatVersion(1)) } : {}),",
      "upgrade-guard.ts buildClientFormatHeaders",
    );
  }
  if (normalized.endsWith("/apps/obsidian-plugin/src/ws-live-client.ts")) {
    return replaceRequired(
      source,
      "        wsQuery.cfv = String(this.options.clientFormatVersion);",
      "        void this.options.clientFormatVersion;",
      "ws-live-client.ts cfv query param",
    );
  }
  if (normalized.endsWith("/packages/sync-core/src/migrations/state-migrations.ts")) {
    return replaceRequired(
      source,
      "export const SYNC_STATE_SCHEMA_VERSION = 2 as const;",
      "export const SYNC_STATE_SCHEMA_VERSION = 1 as const;",
      "state-migrations.ts SYNC_STATE_SCHEMA_VERSION",
    );
  }
  if (normalized.endsWith("/apps/obsidian-plugin/src/idb-state-store.ts")) {
    return replaceRequired(
      source,
      "tx.store.put(cloneSyncStateSnapshot(snapshot, vaultId), this.recordKey(vaultId))",
      "tx.store.put((({ stateSchemaVersion: _s, deferredRemoteRecords: _d, ...v1 }) => v1)(cloneSyncStateSnapshot(snapshot, vaultId)), this.recordKey(vaultId))",
      "idb-state-store.ts v1 record writer",
    );
  }
  return null;
}

const V2_MIGRATION_RUNNER_TARGET = `export function runVaultSchemaMigrations(
  sql: SqlStorage,
  runStepTransaction: SqlTransactionRunner = (fn) => fn(),
): void {
  runStepTransaction(() => {
    sql.exec(CREATE_SCHEMA_MIGRATIONS_SQL);
  });
  const appliedRows = sql
    .exec<{ version: number }>("SELECT version FROM schema_migrations ORDER BY version ASC")
    .toArray();
  const applied = new Set<number>(appliedRows.map((row) => Number(row.version)));

  if (!applied.has(1)) {
    runStepTransaction(() => {
      applyMigrationStep1Baseline(sql, new Date().toISOString());
    });
  }
  if (!applied.has(2)) {
    runStepTransaction(() => {
      applyMigrationStep2Compaction(sql, new Date().toISOString());
    });
  }
}`;

const V1_MIGRATION_RUNNER_REPLACEMENT = `export function runVaultSchemaMigrations(
  sql: SqlStorage,
  runStepTransaction: SqlTransactionRunner = (fn) => fn(),
): void {
  void CREATE_SCHEMA_MIGRATIONS_SQL;
  void applyMigrationStep1Baseline;
  void applyMigrationStep2Compaction;
  runStepTransaction(() => {
    const nowIso = new Date().toISOString();
    for (const stmt of BASELINE_SCHEMA_STATEMENTS) {
      sql.exec(stmt);
    }
    if (!hasTableColumn(sql, "vault_meta", "last_vault_seq")) {
      sql.exec("ALTER TABLE vault_meta ADD COLUMN last_vault_seq INTEGER NOT NULL DEFAULT 0");
    }
    sql.exec(
      "INSERT OR IGNORE INTO vault_meta (id, schema_version, min_client_format_version, last_vault_seq, created_at) VALUES (1, 1, ?, 0, ?)",
      MIN_CLIENT_FORMAT_VERSION,
      nowIso,
    );
  });
}`;

function transformWorkerCoordinatorVnMinus1(source: string): string {
  let next = replaceRequired(
    source,
    "SELECT schema_version, min_client_format_version, last_vault_seq, compacted_through_seq",
    "SELECT schema_version, min_client_format_version, last_vault_seq",
    "vault-coordinator.ts SELECT_VAULT_META_SQL",
  );
  next = replaceRequired(
    next,
    "      compactedThroughSeq: Number(row.compacted_through_seq),\n",
    "",
    "vault-coordinator.ts compactedThroughSeq field",
  );
  return replaceRequired(
    next,
    '    if (subpath === "/format-requirement") {',
    '    if (subpath === "/__disabled_in_vn_minus_1__") {',
    "vault-coordinator.ts format-requirement route",
  );
}

function transformWorkerModuleVnMinus1(filePath: string, source: string): string | null {
  const normalized = filePath.split(path.sep).join("/");
  if (normalized.endsWith("/packages/protocol/src/capabilities.ts")) {
    return transformCapabilitiesVnMinus1(source);
  }
  if (normalized.endsWith("/apps/worker/src/do-migrations.ts")) {
    const v1Ver = replaceRequired(
      source,
      "export const VAULT_SCHEMA_VERSION = 2 as const;",
      "export const VAULT_SCHEMA_VERSION = 1 as const;",
      "do-migrations.ts VAULT_SCHEMA_VERSION",
    );
    return replaceRequired(
      v1Ver,
      V2_MIGRATION_RUNNER_TARGET,
      V1_MIGRATION_RUNNER_REPLACEMENT,
      "do-migrations.ts runner",
    );
  }
  if (normalized.endsWith("/apps/worker/src/vault-schema.ts")) {
    return replaceRequired(
      source,
      `export function readCompactedThroughSeq(sql: SqlStorage): number {\n  const rows = sql\n    .exec<{ compacted_through_seq: number }>(\n      "SELECT compacted_through_seq FROM vault_meta WHERE id = 1",\n    )\n    .toArray();\n  return rows[0] ? Number(rows[0].compacted_through_seq) : 0;\n}`,
      "export function readCompactedThroughSeq(_sql: SqlStorage): number {\n  return 0;\n}",
      "vault-schema.ts readCompactedThroughSeq",
    );
  }
  if (normalized.endsWith("/apps/worker/src/vault-coordinator.ts")) {
    return transformWorkerCoordinatorVnMinus1(source);
  }
  if (normalized.endsWith("/apps/worker/src/changes-query.ts")) {
    return replaceRequired(
      source,
      `    return {\n      vaultSeq,\n      compactedThroughSeq,\n      reconcileMode,\n      changes: pageRows.map(toWireRevisionRecord),\n      hasMore,\n    };`,
      `    void compactedThroughSeq;\n    void reconcileMode;\n    return {\n      vaultSeq,\n      changes: pageRows.map(toWireRevisionRecord),\n      hasMore,\n    };`,
      "changes-query.ts PullChangesResponse",
    );
  }
  if (normalized.endsWith("/apps/worker/src/retention-gc.ts")) {
    return replaceRequired(
      source,
      '    sql.exec("UPDATE vault_meta SET compacted_through_seq = ? WHERE id = 1", compactedThroughSeq);',
      "    void compactedThroughSeq;",
      "retention-gc.ts compacted_through_seq update",
    );
  }
  return null;
}

export function createPluginVnMinus1EsbuildPlugin(): EsbuildPlugin {
  return {
    name: "ocs-compat-plugin-vn-minus-1",
    setup(buildCtx) {
      buildCtx.onLoad({ filter: /\.ts$/ }, async (args) => {
        const raw = await readFile(args.path, "utf8");
        const transformed = transformPluginModuleVnMinus1(args.path, raw);
        return transformed === null ? undefined : { contents: transformed, loader: "ts" };
      });
    },
  };
}

export function createWorkerVnMinus1EsbuildPlugin(): EsbuildPlugin {
  return {
    name: "ocs-compat-worker-vn-minus-1",
    setup(buildCtx) {
      buildCtx.onLoad({ filter: /\.ts$/ }, async (args) => {
        const raw = await readFile(args.path, "utf8");
        const transformed = transformWorkerModuleVnMinus1(args.path, raw);
        return transformed === null ? undefined : { contents: transformed, loader: "ts" };
      });
    },
  };
}
