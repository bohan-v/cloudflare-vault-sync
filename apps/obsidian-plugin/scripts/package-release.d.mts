export interface VerifyPluginParityInput {
  readonly pluginPkg: Record<string, unknown>;
  readonly appManifest: Record<string, unknown>;
  readonly rootManifest: Record<string, unknown>;
  readonly appVersions: Record<string, unknown>;
  readonly rootVersions: Record<string, unknown>;
  readonly expectedTag?: string;
}

export interface PackagePluginReleaseOptions {
  readonly repoRoot?: string;
  readonly outDir?: string;
  readonly zipPath?: string;
  readonly expectedTag?: string;
  readonly preBuiltMainJsPath?: string;
}

export interface PackagePluginReleaseResult {
  readonly version: string;
  readonly outDir: string;
  readonly zipPath: string;
  readonly files: readonly string[];
}

export function verifyPluginVersionAndBratParity(input: VerifyPluginParityInput): string;
export function verifyPluginBundleContent(bundleText: string): void;
export function verifyPluginStylesheetContent(cssText: string): void;
export function packagePluginRelease(
  options?: PackagePluginReleaseOptions,
): Promise<PackagePluginReleaseResult>;
