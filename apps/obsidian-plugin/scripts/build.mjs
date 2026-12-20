import { access, copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const defaultAppDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function buildPlugin(options = {}) {
  const appDir = options.appDir ?? defaultAppDir;
  const distDir = options.distDir ?? path.join(appDir, "dist");
  const outfile = path.join(distDir, "main.js");

  await mkdir(distDir, { recursive: true });

  await build({
    entryPoints: [path.join(appDir, "src/main.ts")],
    outfile,
    bundle: true,
    format: "cjs",
    platform: "browser",
    target: "es2022",
    external: ["obsidian"],
    conditions: ["source"],
    logLevel: "silent",
  });

  await copyFile(path.join(appDir, "manifest.json"), path.join(distDir, "manifest.json"));
  const stylesSrc = path.join(appDir, "styles.css");
  try {
    await access(stylesSrc);
    await copyFile(stylesSrc, path.join(distDir, "styles.css"));
  } catch {
    // Optional if building a custom appDir without styles.css.
  }
  return { outfile };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await buildPlugin();
}
