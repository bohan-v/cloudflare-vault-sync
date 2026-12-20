export interface BuildWorkerOptions {
  readonly appDir?: string;
  readonly distDir?: string;
}

export function buildWorker(options?: BuildWorkerOptions): Promise<{ readonly outfile: string }>;
