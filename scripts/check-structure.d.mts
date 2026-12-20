export const MAX_FILE_LINES: 300;
export const MAX_FUNCTION_LINES: 50;
export const MAX_PARAMETERS: 5;

export interface StructureViolation {
  readonly file: string;
  readonly line: number;
  readonly rule:
    | "banned-filename"
    | "test-separation"
    | "max-file-lines"
    | "max-function-lines"
    | "max-parameters"
    | "ring-boundary";
  readonly message: string;
}

export interface StructureCheckResult {
  readonly ok: boolean;
  readonly violations: readonly StructureViolation[];
}

export function isNodeBuiltinSpecifier(specifier: string): boolean;
export function countLines(text: string): number;
export function checkStructure(options?: {
  readonly rootDir?: string;
}): Promise<StructureCheckResult>;
