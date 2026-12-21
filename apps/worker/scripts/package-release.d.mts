export interface PackageWorkerReleaseOptions {
  readonly repoRoot?: string;
  readonly outDir?: string;
  readonly zipPath?: string;
  readonly expectedTag?: string;
  readonly preBuiltIndexJsPath?: string;
}

export interface PackageWorkerReleaseResult {
  readonly version: string;
  readonly outDir: string;
  readonly zipPath: string;
  readonly files: readonly string[];
}

export function verifyWorkerVersionAndTag(
  workerPkg: Record<string, unknown>,
  expectedTag?: string,
): string;
export function buildExampleCloudflareConfig(rawCloudflareConfig: string): string;
export function verifyWorkerBundleContent(bundleText: string): void;
export function packageWorkerRelease(
  options?: PackageWorkerReleaseOptions,
): Promise<PackageWorkerReleaseResult>;
