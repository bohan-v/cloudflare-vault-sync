import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig((ctx) => {
  switch (ctx.mode) {
    case "staging": {
      return {
        worker: {
          name: "obsidian-sync-worker-staging",
          compatibilityDate: "2025-04-01",
          entrypoint: "src/index.ts",
          workersDev: true,
          previewUrls: false,
          env: {
            ALLOW_QA_VAULT_RESET: bindings.text("true"),
            BLOBS: bindings.r2({ name: "obsidian-sync-blobs-staging" }),
            VAULT_COORDINATOR: bindings.durableObject({
              worker: "obsidian-sync-worker-staging",
              exportName: "VaultCoordinator",
            }),
          },
          exports: {
            VaultCoordinator: exports.durableObject({ storage: "sqlite" }),
          },
        },
      };
    }
    case undefined:
    case "production": {
      return {
        worker: {
          name: "obsidian-sync-worker",
          compatibilityDate: "2025-04-01",
          entrypoint: "src/index.ts",
          workersDev: true,
          previewUrls: false,
          env: {
            BLOBS: bindings.r2({ name: "obsidian-sync-blobs" }),
            VAULT_COORDINATOR: bindings.durableObject({
              worker: "obsidian-sync-worker",
              exportName: "VaultCoordinator",
            }),
          },
          exports: {
            VaultCoordinator: exports.durableObject({ storage: "sqlite" }),
          },
        },
      };
    }
    default: {
      throw new Error(
        `Unknown Cloudflare config mode "${ctx.mode}". Expected "production" (default) or "staging".`,
      );
    }
  }
});
