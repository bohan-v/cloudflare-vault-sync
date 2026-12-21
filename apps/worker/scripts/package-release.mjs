import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { writeDeterministicZipFromFiles } from "../../../scripts/release-zip.mjs";
import { buildWorker } from "./build.mjs";

const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function renderWorkerDeployGuide(version) {
  return `# Cloudflare Vault Sync Worker — Self-Host Deployment (v${version})

Deploy your zero-knowledge sync backend to Cloudflare's \`$0/mo\` Free Tier in 5 minutes.

## 1. Authenticate & Create R2 Bucket(s)

\`\`\`sh
npx cf auth login
npx cf r2 buckets create --name obsidian-sync-blobs
# Optional isolated staging bucket:
npx cf r2 buckets create --name obsidian-sync-blobs-staging
\`\`\`

## 2. Configure Cloudflare CLI & \`cloudflare.config.ts\`

\`\`\`sh
npm init -y && npm pkg set type=module
npm install --save-dev cf wrangler
cp cloudflare.example.config.ts cloudflare.config.ts
\`\`\`

Edit \`cloudflare.config.ts\` only if you changed your Worker \`name\` or R2 bucket \`name\`. Keep \`VaultCoordinator: exports.durableObject({ storage: "sqlite" })\` intact so Durable Objects run on the Cloudflare SQLite Free Tier.

## 3. Deploy Worker & Set Bootstrap Enrollment Secret

\`\`\`sh
npx cf deploy
# Optional isolated staging Worker:
npx cf deploy --mode staging
\`\`\`

Generate a strong secret (32+ random bytes, e.g. \`openssl rand -base64 32\`) and store it in Cloudflare Secrets:

\`\`\`sh
npx cf workers secrets update BOOTSTRAP_ENROLLMENT_SECRET --type secret_text
# Optional staging secret:
npx cf workers secrets update BOOTSTRAP_ENROLLMENT_SECRET --mode staging --type secret_text
\`\`\`

Verify the live health endpoint:

\`\`\`sh
curl -fsS https://<your-worker>.<your-subdomain>.workers.dev/health
\`\`\`

## 4. Mint Your First One-Time Pairing Code

\`\`\`sh
curl -fsS -X POST \\
  "https://<your-worker>.<your-subdomain>.workers.dev/v1/vaults/vault-main/pairing-codes" \\
  -H "Authorization: Bearer <BOOTSTRAP_ENROLLMENT_SECRET>" \\
  -H "Content-Type: application/json" \\
  -d '{"ttlSeconds":600}'
\`\`\`

Open Obsidian -> **Settings -> Cloudflare Vault Sync**, enter your Worker URL and \`vault-main\`, click **Pair device…**, paste \`ocs_pair_…\`, generate & save your 256-bit Vault Master Key, and sync!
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

export function buildExampleCloudflareConfig(rawCloudflareConfig) {
  if (!rawCloudflareConfig.includes('entrypoint: "src/index.ts"')) {
    throw new Error(
      'Expected apps/worker/cloudflare.config.ts to contain `entrypoint: "src/index.ts"`',
    );
  }
  const transformed = rawCloudflareConfig.replaceAll(
    'entrypoint: "src/index.ts"',
    'entrypoint: "index.js"',
  );
  if (
    transformed.includes("src/index.ts") ||
    !transformed.includes("VaultCoordinator") ||
    !transformed.includes('storage: "sqlite"') ||
    !transformed.includes("BLOBS") ||
    !transformed.includes("workersDev: true") ||
    !transformed.includes("previewUrls: false")
  ) {
    throw new Error(
      "cloudflare.example.config.ts is missing required VaultCoordinator SQLite DO or BLOBS R2 bindings",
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

  const [pkgRaw, cloudflareConfigRaw] = await Promise.all([
    readFile(path.join(workerDir, "package.json"), "utf8"),
    readFile(path.join(workerDir, "cloudflare.config.ts"), "utf8"),
  ]);
  const workerPkg = JSON.parse(pkgRaw);
  const version = verifyWorkerVersionAndTag(workerPkg, options.expectedTag);
  const exampleCloudflareConfig = buildExampleCloudflareConfig(cloudflareConfigRaw);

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
    const configDest = path.join(outDir, "cloudflare.example.config.ts");
    const deployDest = path.join(outDir, "DEPLOY.md");

    await copyFile(path.join(tempBuildDir, "index.js"), indexDest);
    await writeFile(configDest, exampleCloudflareConfig, "utf8");
    await writeFile(deployDest, renderWorkerDeployGuide(version), "utf8");

    const bundleText = await readFile(indexDest, "utf8");
    verifyWorkerBundleContent(bundleText);

    const zipPath = path.resolve(
      options.zipPath ?? path.join(path.dirname(outDir), `obsidian-sync-worker-${version}.zip`),
    );
    await writeDeterministicZipFromFiles(zipPath, [
      { archivePath: "index.js", sourcePath: indexDest },
      { archivePath: "cloudflare.example.config.ts", sourcePath: configDest },
      { archivePath: "DEPLOY.md", sourcePath: deployDest },
    ]);

    return {
      version,
      outDir,
      zipPath,
      files: ["index.js", "cloudflare.example.config.ts", "DEPLOY.md"],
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
