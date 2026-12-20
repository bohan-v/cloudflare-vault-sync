import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    conditions: ["source"],
    alias: {
      obsidian: path.join(rootDir, "apps/obsidian-plugin/test/shims/obsidian.ts"),
      "cloudflare:workers": path.join(rootDir, "apps/worker/test/shims/cloudflare-workers.ts"),
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts", "test/**/*.test.ts"],
    exclude: ["**/*.e2e.ts", "**/node_modules/**", "**/dist/**"],
  },
});
