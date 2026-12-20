export interface ZipMemoryEntry {
  readonly name: string;
  readonly data: Uint8Array | Buffer;
}

export interface ZipFileMapping {
  readonly archivePath: string;
  readonly sourcePath: string;
}

export function buildDeterministicZipBuffer(entries: readonly ZipMemoryEntry[]): Buffer;

export function writeDeterministicZipFromFiles(
  zipPath: string,
  fileMappings: readonly ZipFileMapping[],
): Promise<Buffer>;

export function extractZipEntries(zipBytes: Uint8Array | Buffer): Map<string, Uint8Array>;
