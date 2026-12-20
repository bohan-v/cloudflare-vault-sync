export interface BuildPluginOptions {
  readonly appDir?: string;
  readonly distDir?: string;
}

export function buildPlugin(options?: BuildPluginOptions): Promise<{ readonly outfile: string }>;
