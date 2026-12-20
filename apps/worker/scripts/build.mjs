import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const defaultAppDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function buildWorker(options = {}) {
  const appDir = options.appDir ?? defaultAppDir;
  const distDir = options.distDir ?? path.join(appDir, "dist");
  const outfile = path.join(distDir, "index.js");

  await mkdir(distDir, { recursive: true });

  await build({
    entryPoints: [path.join(appDir, "src/index.ts")],
    outfile,
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    external: ["cloudflare:*"],
    conditions: ["source"],
    logLevel: "silent",
  });

  return { outfile };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await buildWorker();
}
