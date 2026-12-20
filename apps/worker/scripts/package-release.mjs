import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { writeDeterministicZipFromFiles } from "../../../scripts/release-zip.mjs";
import { buildWorker } from "./build.mjs";

const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function renderWorkerDeployGuide(version) {
  return `# Obsidian Cloud Sync Worker — Self-Host Deployment (v${version})

Deploy your zero-knowledge sync backend to Cloudflare's \`$0/mo\` Free Tier in 5 minutes.

## 1. Create R2 Bucket(s)

\`\`\`sh
npx wrangler r2 bucket create obsidian-sync-blobs
# Optional isolated staging bucket:
npx wrangler r2 bucket create obsidian-sync-blobs-staging
\`\`\`

## 2. Configure Wrangler

\`\`\`sh
cp wrangler.example.jsonc wrangler.jsonc
\`\`\`

Edit \`wrangler.jsonc\` only if you changed your Worker \`name\` or R2 \`bucket_name\`. Keep \`new_sqlite_classes: ["VaultCoordinator"]\` intact so Durable Objects run on the Cloudflare SQLite Free Tier.

## 3. Set Bootstrap Enrollment Secret

Generate a strong secret (32+ random bytes, e.g. \`openssl rand -base64 32\`) and store it in Cloudflare Secrets:

\`\`\`sh
npx wrangler secret put BOOTSTRAP_ENROLLMENT_SECRET
# Optional staging secret:
npx wrangler secret put BOOTSTRAP_ENROLLMENT_SECRET --env staging
\`\`\`

## 4. Deploy Worker & Verify Health

\`\`\`sh
npx wrangler deploy
curl -fsS https://<your-worker>.<your-subdomain>.workers.dev/health
\`\`\`

## 5. Mint Your First One-Time Pairing Code

\`\`\`sh
curl -fsS -X POST \\
  "https://<your-worker>.<your-subdomain>.workers.dev/v1/vaults/vault-main/pairing-codes" \\
  -H "Authorization: Bearer <BOOTSTRAP_ENROLLMENT_SECRET>" \\
  -H "Content-Type: application/json" \\
  -d '{"ttlSeconds":600}'
\`\`\`

Open Obsidian -> **Settings -> Obsidian Cloud Sync**, enter your Worker URL and \`vault-main\`, click **Pair device…**, paste \`ocs_pair_…\`, generate & save your 256-bit Vault Master Key, and sync!
`;
}

export function verifyWorkerVersionAndTag(workerPkg, expectedTag) {
  const version = workerPkg?.version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid apps/worker/package.json version "${String(version)}"`);
  }
  if (workerPkg?.name !== "@ocs/worker") {
    throw new Error(
      `Expected apps/worker/package.json name "@ocs/worker"; got "${String(workerPkg?.name)}"`,
    );
  }
  if (expectedTag !== undefined) {
    const expected = `worker-v${version}`;
    if (expectedTag !== expected) {
      throw new Error(
        `Git release tag "${expectedTag}" does not match expected worker tag "${expected}"`,
      );
    }
  }
  return version;
}

export function buildExampleWranglerConfig(rawWranglerJsonc) {
  if (!rawWranglerJsonc.includes('"main": "src/index.ts"')) {
    throw new Error('Expected apps/worker/wrangler.jsonc to contain `"main": "src/index.ts"`');
  }
  const transformed = rawWranglerJsonc.replace('"main": "src/index.ts"', '"main": "index.js"');
  if (
    !transformed.includes('"VaultCoordinator"') ||
    !transformed.includes('"new_sqlite_classes"') ||
    !transformed.includes('"BLOBS"')
  ) {
    throw new Error(
      "wrangler.example.jsonc is missing required VaultCoordinator SQLite DO or BLOBS R2 bindings",
    );
  }
  return transformed;
}

export function verifyWorkerBundleContent(bundleText) {
  if (typeof bundleText !== "string" || bundleText.trim().length === 0) {
    throw new Error("Packaged worker index.js bundle is empty");
  }
  if (!bundleText.includes("cloudflare:workers")) {
    throw new Error('Packaged worker index.js must externalize "cloudflare:workers"');
  }
  if (!bundleText.includes("VaultCoordinator")) {
    throw new Error("Packaged worker index.js must export VaultCoordinator Durable Object");
  }
  if (
    /from\s+["']obsidian["']/.test(bundleText) ||
    /\bimport\s+["']obsidian["']/.test(bundleText) ||
    /require\s*\(\s*["']obsidian["']\s*\)/.test(bundleText)
  ) {
    throw new Error("Packaged worker index.js contains forbidden obsidian client dependency");
  }
}

export async function packageWorkerRelease(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? defaultRepoRoot);
  const workerDir = path.join(repoRoot, "apps", "worker");
  const outDir = path.resolve(options.outDir ?? path.join(repoRoot, "dist", "release", "worker"));

  const [pkgRaw, wranglerRaw] = await Promise.all([
    readFile(path.join(workerDir, "package.json"), "utf8"),
    readFile(path.join(workerDir, "wrangler.jsonc"), "utf8"),
  ]);
  const workerPkg = JSON.parse(pkgRaw);
  const version = verifyWorkerVersionAndTag(workerPkg, options.expectedTag);
  const exampleWrangler = buildExampleWranglerConfig(wranglerRaw);

  const tempBuildDir = await mkdtemp(path.join(tmpdir(), "ocs-pkg-worker-"));
  try {
    if (options.preBuiltIndexJsPath) {
      await copyFile(options.preBuiltIndexJsPath, path.join(tempBuildDir, "index.js"));
    } else {
      await buildWorker({ appDir: workerDir, distDir: tempBuildDir });
    }

    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });

    const indexDest = path.join(outDir, "index.js");
    const wranglerDest = path.join(outDir, "wrangler.example.jsonc");
    const deployDest = path.join(outDir, "DEPLOY.md");

    await copyFile(path.join(tempBuildDir, "index.js"), indexDest);
    await writeFile(wranglerDest, exampleWrangler, "utf8");
    await writeFile(deployDest, renderWorkerDeployGuide(version), "utf8");

    const bundleText = await readFile(indexDest, "utf8");
    verifyWorkerBundleContent(bundleText);

    const zipPath = path.resolve(
      options.zipPath ?? path.join(path.dirname(outDir), `obsidian-sync-worker-${version}.zip`),
    );
    await writeDeterministicZipFromFiles(zipPath, [
      { archivePath: "index.js", sourcePath: indexDest },
      { archivePath: "wrangler.example.jsonc", sourcePath: wranglerDest },
      { archivePath: "DEPLOY.md", sourcePath: deployDest },
    ]);

    return {
      version,
      outDir,
      zipPath,
      files: ["index.js", "wrangler.example.jsonc", "DEPLOY.md"],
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
  const res = await packageWorkerRelease(cliOpts);
  console.log(
    `Packaged @ocs/worker v${res.version} -> ${res.outDir} (${path.basename(res.zipPath)})`,
  );
}
