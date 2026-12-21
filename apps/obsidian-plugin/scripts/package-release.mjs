import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { writeDeterministicZipFromFiles } from "../../../scripts/release-zip.mjs";
import { buildPlugin } from "./build.mjs";

const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const BARE_NODE_BUILTINS = new Set(builtinModules.filter((m) => !m.startsWith("node:")));
const ALLOWED_URL_HOSTS = new Set([
  "example.com",
  "sync.example.com",
  "example.org",
  "example.net",
  "localhost",
  "127.0.0.1",
]);
const ALLOWED_CSS_VARS = new Set([
  "--background-secondary",
  "--text-normal",
  "--text-muted",
  "--text-error",
  "--interactive-accent",
]);

async function readJsonFile(filePath, label) {
  let raw;
  try {
    raw = await readFile(filePath, "utf8");
  } catch {
    throw new Error(`Missing required ${label} at "${filePath}"`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${label} ("${filePath}"): ${err.message}`);
  }
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function verifyPluginVersionAndBratParity({
  pluginPkg,
  appManifest,
  rootManifest,
  appVersions,
  rootVersions,
  expectedTag,
}) {
  const version = appManifest?.version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid manifest.json version "${String(version)}"`);
  }
  if (appManifest.id !== "cloudflare-vault-sync") {
    throw new Error(
      `manifest.json id must be "cloudflare-vault-sync"; got "${String(appManifest.id)}"`,
    );
  }
  if (typeof appManifest.name !== "string" || appManifest.name.trim().length === 0) {
    throw new Error("manifest.json name must be a non-empty string");
  }
  if (/obsidian|plugin/i.test(appManifest.name)) {
    throw new Error(
      `manifest.json name "${appManifest.name}" must not contain "Obsidian" or "Plugin" per Community Directory rules`,
    );
  }
  if (
    typeof appManifest.description !== "string" ||
    appManifest.description.length < 10 ||
    appManifest.description.length > 250 ||
    !/[.!?]$/.test(appManifest.description) ||
    /obsidian/i.test(appManifest.description)
  ) {
    throw new Error(
      'manifest.json description must be 10..250 chars, end with terminal punctuation, and omit "Obsidian"',
    );
  }
  if (typeof appManifest.authorUrl !== "string" || !appManifest.authorUrl.startsWith("https://")) {
    throw new Error(
      `manifest.json authorUrl must be an https:// URL; got "${String(appManifest.authorUrl)}"`,
    );
  }
  if (appManifest.isDesktopOnly !== false) {
    throw new Error("manifest.json isDesktopOnly must be false for iOS/Android parity");
  }
  if (pluginPkg?.version !== version) {
    throw new Error(
      `apps/obsidian-plugin/package.json version "${String(pluginPkg?.version)}" !== manifest.json version "${version}"`,
    );
  }
  if (
    rootManifest?.version !== version ||
    canonicalJson(rootManifest) !== canonicalJson(appManifest)
  ) {
    throw new Error(
      "Repository root manifest.json is out of sync with apps/obsidian-plugin/manifest.json (required by BRAT)",
    );
  }
  if (appVersions?.[version] !== appManifest.minAppVersion) {
    throw new Error(
      `versions.json["${version}"] ("${String(appVersions?.[version])}") !== manifest.minAppVersion ("${String(appManifest.minAppVersion)}")`,
    );
  }
  if (canonicalJson(rootVersions) !== canonicalJson(appVersions)) {
    throw new Error(
      "Repository root versions.json is out of sync with apps/obsidian-plugin/versions.json",
    );
  }
  if (expectedTag !== undefined) {
    if (/^(?:v|plugin-v)/i.test(expectedTag)) {
      throw new Error(
        `Git release tag "${expectedTag}" must be bare SemVer "${version}" without a "v" or "plugin-v" prefix (required by Obsidian Community Plugins & BRAT)`,
      );
    }
    if (expectedTag !== version) {
      throw new Error(
        `Git release tag "${expectedTag}" does not match expected plugin tag "${version}"`,
      );
    }
  }
  return version;
}

export function verifyPluginBundleContent(bundleText) {
  if (typeof bundleText !== "string" || bundleText.trim().length === 0) {
    throw new Error("Packaged main.js bundle is empty");
  }
  if (!bundleText.includes('require("obsidian")') && !bundleText.includes("require('obsidian')")) {
    throw new Error('Packaged main.js must externalize require("obsidian")');
  }
  if (/require\s*\(\s*["']node:/.test(bundleText) || /from\s+["']node:/.test(bundleText)) {
    throw new Error("Packaged main.js contains forbidden node:* built-in specifiers");
  }

  const requireRe = /require\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of bundleText.matchAll(requireRe)) {
    const spec = match[1];
    if (spec && BARE_NODE_BUILTINS.has(spec)) {
      throw new Error(`Packaged main.js contains forbidden Node built-in require("${spec}")`);
    }
  }

  const literalUrlRe = /(["'`])((?:https?|wss?):\/\/[^"'`\s]+)\1/g;
  for (const match of bundleText.matchAll(literalUrlRe)) {
    const rawUrl = match[2];
    let hostname = "";
    try {
      hostname = new URL(rawUrl).hostname.toLowerCase();
    } catch {
      throw new Error(`Packaged main.js contains malformed URL literal "${rawUrl}"`);
    }
    const isExampleSubdomain =
      hostname.endsWith(".example.com") ||
      hostname.endsWith(".example.org") ||
      hostname.endsWith(".example.net");
    if (!ALLOWED_URL_HOSTS.has(hostname) && !isExampleSubdomain) {
      throw new Error(
        `Packaged main.js contains unexpected external/telemetry URL literal "${rawUrl}"`,
      );
    }
  }
}

function splitTopLevelCommas(selectorGroup) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selectorGroup.length; i += 1) {
    const ch = selectorGroup[i];
    if (ch === "(" || ch === "[") depth += 1;
    else if ((ch === ")" || ch === "]") && depth > 0) depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(selectorGroup.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(selectorGroup.slice(start));
  return parts;
}

function assertScopedCssBlocks(cssBody) {
  let cursor = 0;
  while (cursor < cssBody.length) {
    while (cursor < cssBody.length && /\s/.test(cssBody[cursor])) cursor += 1;
    if (cursor >= cssBody.length) break;

    const openIdx = cssBody.indexOf("{", cursor);
    if (openIdx === -1) {
      const trailing = cssBody.slice(cursor).trim();
      if (trailing.startsWith("@")) {
        throw new Error(`styles.css disallows global at-rule "${trailing}"`);
      }
      break;
    }
    const prelude = cssBody.slice(cursor, openIdx).trim();
    let depth = 1;
    let closeIdx = openIdx + 1;
    while (closeIdx < cssBody.length && depth > 0) {
      if (cssBody[closeIdx] === "{") depth += 1;
      else if (cssBody[closeIdx] === "}") depth -= 1;
      closeIdx += 1;
    }
    if (depth !== 0) {
      throw new Error("styles.css contains unbalanced '{' braces");
    }
    const innerBody = cssBody.slice(openIdx + 1, closeIdx - 1);
    cursor = closeIdx;

    if (prelude.startsWith("@")) {
      if (/^@(?:-[a-z]+-)?keyframes\b/i.test(prelude)) {
        if (!/^@(?:-[a-z]+-)?keyframes\s+ocs-[A-Za-z0-9_-]+$/i.test(prelude)) {
          throw new Error(`styles.css @keyframes "${prelude}" must be prefixed with ocs-`);
        }
        continue;
      }
      if (/^@(?:media|supports|container|layer)\b/i.test(prelude)) {
        assertScopedCssBlocks(innerBody);
        continue;
      }
      throw new Error(`styles.css disallows global at-rule "${prelude}"`);
    }

    for (const rawSelector of splitTopLevelCommas(prelude)) {
      const selector = rawSelector.trim();
      if (!/^\.ocs(?:\b|-)/.test(selector)) {
        throw new Error(
          `styles.css selector "${selector}" must be scoped under .ocs-* to avoid global style leaks`,
        );
      }
    }
  }
}

export function verifyPluginStylesheetContent(cssText) {
  if (typeof cssText !== "string" || cssText.trim().length === 0) {
    throw new Error("Packaged styles.css is empty");
  }
  const customPropRe = /var\(\s*(--[A-Za-z0-9_-]+)\s*\)/g;
  const varsFound = [...cssText.matchAll(customPropRe)].map((m) => m[1]);
  if (varsFound.length === 0) {
    throw new Error("styles.css must use Obsidian theme CSS custom properties");
  }
  for (const propName of varsFound) {
    if (!ALLOWED_CSS_VARS.has(propName)) {
      throw new Error(`styles.css references disallowed CSS custom property "${propName}"`);
    }
  }
  if (/#[0-9a-fA-F]{3,8}\b/.test(cssText) || /\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(cssText)) {
    throw new Error(
      "styles.css must use Obsidian CSS custom properties instead of hardcoded colors",
    );
  }
  assertScopedCssBlocks(cssText.replace(/\/\*[\s\S]*?\*\//g, ""));
}

export async function packagePluginRelease(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? defaultRepoRoot);
  const pluginDir = path.join(repoRoot, "apps", "obsidian-plugin");
  const outDir = path.resolve(
    options.outDir ?? path.join(repoRoot, "dist", "release", "cloudflare-vault-sync"),
  );

  const [pluginPkg, appManifest, rootManifest, appVersions, rootVersions] = await Promise.all([
    readJsonFile(path.join(pluginDir, "package.json"), "apps/obsidian-plugin/package.json"),
    readJsonFile(path.join(pluginDir, "manifest.json"), "apps/obsidian-plugin/manifest.json"),
    readJsonFile(path.join(repoRoot, "manifest.json"), "root manifest.json"),
    readJsonFile(path.join(pluginDir, "versions.json"), "apps/obsidian-plugin/versions.json"),
    readJsonFile(path.join(repoRoot, "versions.json"), "root versions.json"),
  ]);

  const version = verifyPluginVersionAndBratParity({
    pluginPkg,
    appManifest,
    rootManifest,
    appVersions,
    rootVersions,
    expectedTag: options.expectedTag,
  });

  const tempBuildDir = await mkdtemp(path.join(tmpdir(), "ocs-pkg-plugin-"));
  try {
    if (options.preBuiltMainJsPath) {
      await copyFile(options.preBuiltMainJsPath, path.join(tempBuildDir, "main.js"));
    } else {
      await buildPlugin({ appDir: pluginDir, distDir: tempBuildDir });
    }

    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });

    const mainJsDest = path.join(outDir, "main.js");
    const manifestDest = path.join(outDir, "manifest.json");
    const stylesDest = path.join(outDir, "styles.css");
    const versionsDest = path.join(outDir, "versions.json");

    await copyFile(path.join(tempBuildDir, "main.js"), mainJsDest);
    await copyFile(path.join(pluginDir, "manifest.json"), manifestDest);
    await copyFile(path.join(pluginDir, "styles.css"), stylesDest);
    await copyFile(path.join(pluginDir, "versions.json"), versionsDest);

    const [bundleText, cssText] = await Promise.all([
      readFile(mainJsDest, "utf8"),
      readFile(stylesDest, "utf8"),
    ]);
    verifyPluginBundleContent(bundleText);
    verifyPluginStylesheetContent(cssText);

    const zipPath = path.resolve(
      options.zipPath ?? path.join(path.dirname(outDir), `cloudflare-vault-sync-${version}.zip`),
    );
    await writeDeterministicZipFromFiles(zipPath, [
      { archivePath: "main.js", sourcePath: mainJsDest },
      { archivePath: "manifest.json", sourcePath: manifestDest },
      { archivePath: "styles.css", sourcePath: stylesDest },
      { archivePath: "versions.json", sourcePath: versionsDest },
    ]);

    return {
      version,
      outDir,
      zipPath,
      files: ["main.js", "manifest.json", "styles.css", "versions.json"],
    };
  } finally {
    await rm(tempBuildDir, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--tag") {
      const val = argv[i + 1];
      if (!val) throw new Error("Missing value for --tag");
      opts.expectedTag = val;
      i += 1;
    } else if (arg === "--out-dir") {
      const val = argv[i + 1];
      if (!val) throw new Error("Missing value for --out-dir");
      opts.outDir = val;
      i += 1;
    } else {
      throw new Error(`Unknown CLI argument "${arg}"`);
    }
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cliOpts = parseCliArgs(process.argv.slice(2));
  const res = await packagePluginRelease(cliOpts);
  console.log(
    `Packaged cloudflare-vault-sync v${res.version} -> ${res.outDir} (${path.basename(res.zipPath)})`,
  );
}
