import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkStructure,
  countLines,
  isNodeBuiltinSpecifier,
  MAX_FILE_LINES,
  MAX_FUNCTION_LINES,
  MAX_PARAMETERS,
} from "../scripts/check-structure.mjs";

const tempDirs: string[] = [];

async function createTempRepo(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ocs-structure-test-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(dir, relPath);
    await mkdir(path.dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content, "utf8");
  }
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("scripts/check-structure.mjs", () => {
  it("passes on the real repository layout", async () => {
    const result = await checkStructure();
    expect(result).toEqual({ ok: true, violations: [] });
  });

  it("ignores generated .cloudflare and .wrangler build directories", async () => {
    const dir = await createTempRepo({
      "apps/worker/src/ok.ts": "export const ok = 1;\n",
      "apps/worker/.cloudflare/types/utils.ts": "export const generated = 1;\n",
      "apps/worker/.wrangler/tmp/helpers.ts": "export const legacy = 1;\n",
    });

    const result = await checkStructure({ rootDir: dir });
    expect(result).toEqual({ ok: true, violations: [] });
  });

  it("counts lines accurately with and without trailing newlines", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("const a = 1;\n")).toBe(1);
    expect(countLines("const a = 1;\r\nconst b = 2;\r\n")).toBe(2);
    expect(countLines("a\nb\nc")).toBe(3);
  });

  it("identifies node: and bare Node built-in module specifiers without over-matching", () => {
    expect(isNodeBuiltinSpecifier("node:fs")).toBe(true);
    expect(isNodeBuiltinSpecifier("node:test")).toBe(true);
    expect(isNodeBuiltinSpecifier("node:sqlite")).toBe(true);
    expect(isNodeBuiltinSpecifier("fs")).toBe(true);
    expect(isNodeBuiltinSpecifier("fs/promises")).toBe(true);
    expect(isNodeBuiltinSpecifier("crypto")).toBe(true);
    expect(isNodeBuiltinSpecifier("test")).toBe(false);
    expect(isNodeBuiltinSpecifier("sqlite")).toBe(false);
    expect(isNodeBuiltinSpecifier("sea")).toBe(false);
    expect(isNodeBuiltinSpecifier("fs/anything")).toBe(false);
    expect(isNodeBuiltinSpecifier("@ocs/protocol")).toBe(false);
    expect(isNodeBuiltinSpecifier("obsidian")).toBe(false);
  });

  it("enforces file line limit (<= 300 lines)", async () => {
    const lines = Array.from({ length: MAX_FILE_LINES }, (_, i) => `export const v${i} = ${i};`);
    const exactLimit = `${lines.join("\n")}\n`;
    const overLimit = `${exactLimit}export const extra = 1;\n`;

    const dir = await createTempRepo({
      "packages/protocol/src/ok.ts": exactLimit,
      "packages/protocol/src/too-long.ts": overLimit,
    });

    const result = await checkStructure({ rootDir: dir });
    expect(result.ok).toBe(false);
    expect(result.violations).toEqual([
      expect.objectContaining({
        file: "packages/protocol/src/too-long.ts",
        rule: "max-file-lines",
      }),
    ]);
  });

  it("enforces function/method/arrow line limit (<= 50 lines) without counting leading comments", async () => {
    const leadingComment = Array.from({ length: 15 }, (_, i) => `// comment ${i}`).join("\n");
    const bodyExact = Array.from(
      { length: MAX_FUNCTION_LINES - 2 },
      (_, i) => `  const x${i} = ${i};`,
    ).join("\n");
    const bodyTooLong = Array.from(
      { length: MAX_FUNCTION_LINES - 1 },
      (_, i) => `  const y${i} = ${i};`,
    ).join("\n");

    const dir = await createTempRepo({
      "packages/protocol/src/fn-ok.ts": `${leadingComment}\nexport function okFn(): void {\n${bodyExact}\n}\n`,
      "packages/protocol/src/fn-long.ts": `export const badArrow = () => {\n${bodyTooLong}\n};\n`,
    });

    const result = await checkStructure({ rootDir: dir });
    expect(result.ok).toBe(false);
    expect(result.violations).toEqual([
      expect.objectContaining({
        file: "packages/protocol/src/fn-long.ts",
        rule: "max-function-lines",
      }),
    ]);
  });

  it("enforces parameter limit (<= 5) while ignoring TypeScript `this` parameter", async () => {
    const params5 = Array.from({ length: MAX_PARAMETERS }, (_, i) => `p${i}: number`).join(", ");
    const params6 = Array.from({ length: MAX_PARAMETERS + 1 }, (_, i) => `p${i}: number`).join(
      ", ",
    );

    const dir = await createTempRepo({
      "packages/protocol/src/params-ok.ts": `export function withThis(this: unknown, ${params5}): number { return p0; }\n`,
      "packages/protocol/src/params-bad.ts": `export class Demo { constructor(${params6}) {} }\n`,
    });

    const result = await checkStructure({ rootDir: dir });
    expect(result.ok).toBe(false);
    expect(result.violations).toEqual([
      expect.objectContaining({
        file: "packages/protocol/src/params-bad.ts",
        rule: "max-parameters",
      }),
    ]);
  });

  it("rejects banned catch-all filenames case-insensitively and test files inside src/", async () => {
    const dir = await createTempRepo({
      "packages/protocol/src/Utils.ts": "export const x = 1;\n",
      "apps/worker/test/HELPERS.ts": "export const y = 2;\n",
      "packages/sync-core/src/common.ts": "export const z = 3;\n",
      "apps/obsidian-plugin/src/misc.ts": "export const w = 4;\n",
      "packages/protocol/src/inline.test.ts": "export const t = 5;\n",
      "apps/worker/src/inline.spec.ts": "export const s = 6;\n",
      "packages/protocol/test/valid.test.ts": "export const ok = 7;\n",
    });

    const result = await checkStructure({ rootDir: dir });
    expect(result.ok).toBe(false);
    const summary = result.violations.map((v) => `${v.rule}:${v.file}`).sort();
    expect(summary).toEqual([
      "banned-filename:apps/obsidian-plugin/src/misc.ts",
      "banned-filename:apps/worker/test/HELPERS.ts",
      "banned-filename:packages/protocol/src/Utils.ts",
      "banned-filename:packages/sync-core/src/common.ts",
      "test-separation:apps/worker/src/inline.spec.ts",
      "test-separation:packages/protocol/src/inline.test.ts",
    ]);
  });

  it("enforces ring import boundaries across static, export-from, dynamic import(), and relative escapes", async () => {
    const dir = await createTempRepo({
      "packages/protocol/src/bad.ts": [
        'import { x } from "@ocs/sync-core";',
        'export * from "obsidian";',
        'const cf = await import("cloudflare:workers");',
        'import "fs/promises";',
      ].join("\n"),
      "packages/sync-core/src/ok.ts":
        'import { PROTOCOL_VERSION } from "@ocs/protocol";\nexport const v = PROTOCOL_VERSION;\n',
      "packages/sync-core/src/bad.ts": [
        'import "@ocs/worker";',
        'import "obsidian";',
        'import "cloudflare:sockets";',
        'import "node:crypto";',
        'import "../../protocol/src/bad.js";',
      ].join("\n"),
      "apps/obsidian-plugin/src/ok.ts": [
        'import { Plugin } from "obsidian";',
        'import { getSyncRuntimeMetadata } from "@ocs/sync-core";',
        "export { Plugin, getSyncRuntimeMetadata };",
      ].join("\n"),
      "apps/obsidian-plugin/src/bad.ts": [
        'import path from "path";',
        'import "node:fs";',
        'import "@ocs/worker";',
        'import "@ocs/qa-harness";',
      ].join("\n"),
      "apps/worker/src/bad.ts": [
        'import "obsidian";',
        'import "cloudflare-vault-sync";',
        'import "@ocs/qa-harness";',
      ].join("\n"),
    });

    const result = await checkStructure({ rootDir: dir });
    expect(result.ok).toBe(false);
    const byFile = new Map<string, number>();
    for (const v of result.violations) {
      expect(v.rule).toBe("ring-boundary");
      byFile.set(v.file, (byFile.get(v.file) ?? 0) + 1);
    }
    expect(Object.fromEntries(byFile)).toEqual({
      "packages/protocol/src/bad.ts": 4,
      "packages/sync-core/src/bad.ts": 5,
      "apps/obsidian-plugin/src/bad.ts": 4,
      "apps/worker/src/bad.ts": 3,
    });
  });
});
