import { readdir, readFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

export const MAX_FILE_LINES = 300;
export const MAX_FUNCTION_LINES = 50;
export const MAX_PARAMETERS = 5;

const IGNORED_DIRS = new Set([
  "node_modules",
  "dist",
  ".wrangler",
  ".cloudflare",
  ".qa-runs",
  "coverage",
  ".git",
  ".pi",
]);

const BANNED_STEMS = new Set(["utils", "helpers", "common", "misc"]);
const CODE_FILE_RE = /\.(?:[cm]?[jt]sx?)$/i;
const BANNED_STEM_CAPTURE_RE = /^([a-z0-9_-]+?)(?:\.d)?\.(?:[cm]?[jt]sx?)$/i;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/i;
const PROD_SRC_RE = /^(packages|apps)\/([^/]+)\/src\/.+\.(?:[cm]?[jt]sx?)$/i;

const BARE_NODE_BUILTINS = new Set(builtinModules.filter((mod) => !mod.startsWith("node:")));

export function isNodeBuiltinSpecifier(specifier) {
  return specifier.startsWith("node:") || BARE_NODE_BUILTINS.has(specifier);
}

function getPackageName(specifier) {
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split("/")[0] ?? specifier;
}

export function countLines(text) {
  if (text.length === 0) {
    return 0;
  }
  const trimmed = text.endsWith("\r\n")
    ? text.slice(0, -2)
    : text.endsWith("\n")
      ? text.slice(0, -1)
      : text;
  return trimmed.split(/\r?\n/).length;
}

function getScriptKind(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (lower.endsWith(".mts")) return ts.ScriptKind.TS;
  if (lower.endsWith(".cts")) return ts.ScriptKind.TS;
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

async function collectWorkspaceFiles(baseDir) {
  const results = [];
  for (const topGroup of ["packages", "apps"]) {
    const groupDir = path.join(baseDir, topGroup);
    await walkDir(groupDir, results);
  }
  return results.sort();
}

async function walkDir(currentDir, results) {
  let entries;
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return;
    }
    throw err;
  }
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name) || entry.isSymbolicLink()) {
      continue;
    }
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await walkDir(fullPath, results);
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
}

function checkFilePathRules(relPath, violations) {
  const baseName = path.posix.basename(relPath);
  const stemMatch = BANNED_STEM_CAPTURE_RE.exec(baseName);
  const stem = stemMatch?.[1]?.toLowerCase();
  if (stem && BANNED_STEMS.has(stem)) {
    violations.push({
      file: relPath,
      line: 1,
      rule: "banned-filename",
      message: `Catch-all filename "${baseName}" is forbidden; name modules after their concrete responsibility.`,
    });
  }

  if (TEST_FILE_RE.test(baseName)) {
    const inSrc = /^(?:packages|apps)\/[^/]+\/src\//i.test(relPath) || relPath.includes("/src/");
    const inWorkspaceTest = /^(?:packages|apps)\/[^/]+\/test\//i.test(relPath);
    if (inSrc || !inWorkspaceTest) {
      violations.push({
        file: relPath,
        line: 1,
        rule: "test-separation",
        message: `Test file "${relPath}" is forbidden outside <workspace>/test/.`,
      });
    }
  }
}

function describeCallable(node) {
  if (ts.isConstructorDeclaration(node)) return "constructor";
  if (
    "name" in node &&
    node.name &&
    (ts.isIdentifier(node.name) ||
      ts.isPrivateIdentifier(node.name) ||
      ts.isStringLiteral(node.name))
  ) {
    return `"${node.name.text}"`;
  }
  if (ts.isArrowFunction(node)) return "arrow function";
  return "anonymous function";
}

function isCallableNode(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function checkCallableLimits(node, sourceFile, relPath, violations) {
  const startLine = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const endLine = sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
  const lineSpan = endLine - startLine + 1;
  const label = describeCallable(node);

  if (lineSpan > MAX_FUNCTION_LINES) {
    violations.push({
      file: relPath,
      line: startLine,
      rule: "max-function-lines",
      message: `Function ${label} spans ${lineSpan} lines (max ${MAX_FUNCTION_LINES}).`,
    });
  }

  const runtimeParams = node.parameters.filter(
    (param) => !(ts.isIdentifier(param.name) && param.name.text === "this"),
  );
  if (runtimeParams.length > MAX_PARAMETERS) {
    violations.push({
      file: relPath,
      line: startLine,
      rule: "max-parameters",
      message: `Function ${label} has ${runtimeParams.length} parameters (max ${MAX_PARAMETERS}).`,
    });
  }
}

function validateRingSpecifier(context, specifier) {
  const { workspaceKey, workspaceRootAbs, fileAbs } = context;
  if (specifier.startsWith("/") || specifier.startsWith("file:")) {
    return `Absolute or file: import "${specifier}" is forbidden in production source.`;
  }
  if (specifier.startsWith(".")) {
    const resolved = path.resolve(path.dirname(fileAbs), specifier);
    const rel = path.relative(workspaceRootAbs, resolved);
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return `Relative import "${specifier}" escapes workspace "${workspaceKey}".`;
    }
    return null;
  }

  const pkg = getPackageName(specifier);
  const isNode = isNodeBuiltinSpecifier(specifier) || pkg === "@types/node";
  const isCloudflare = specifier.startsWith("cloudflare:") || pkg === "@cloudflare/workers-types";
  const isWorkspacePkg =
    specifier === "@ocs" || specifier.startsWith("@ocs/") || pkg === "cloudflare-vault-sync";

  if (workspaceKey === "packages/protocol") {
    if (isWorkspacePkg || pkg === "obsidian" || isCloudflare || isNode) {
      return `packages/protocol (Ring 1) cannot import "${specifier}".`;
    }
  } else if (workspaceKey === "packages/sync-core") {
    if (isWorkspacePkg && pkg !== "@ocs/protocol") {
      return `packages/sync-core (Ring 2) may only import @ocs/protocol among workspace packages; found "${specifier}".`;
    }
    if (pkg === "obsidian" || isCloudflare || isNode) {
      return `packages/sync-core (Ring 2) cannot import "${specifier}".`;
    }
  } else if (workspaceKey === "apps/obsidian-plugin") {
    if (isNode || isCloudflare || pkg === "@ocs/worker" || pkg === "@ocs/qa-harness") {
      return `apps/obsidian-plugin (Ring 3 Client) cannot import "${specifier}".`;
    }
  } else if (workspaceKey === "apps/worker") {
    if (pkg === "obsidian" || pkg === "cloudflare-vault-sync" || pkg === "@ocs/qa-harness") {
      return `apps/worker (Ring 3 Server) cannot import "${specifier}".`;
    }
  }
  return null;
}

const RESTRICTED_WORKSPACES = new Set([
  "packages/protocol",
  "packages/sync-core",
  "apps/obsidian-plugin",
  "apps/worker",
]);

function checkSpecifierNode(context, specifier, posNode, violations) {
  const { sourceFile, relPath } = context;
  const errorMessage = validateRingSpecifier(context, specifier);
  if (errorMessage) {
    const line = sourceFile.getLineAndCharacterOfPosition(posNode.getStart(sourceFile)).line + 1;
    violations.push({ file: relPath, line, rule: "ring-boundary", message: errorMessage });
  }
}

function checkAstImportNode(node, context, violations) {
  if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
    if (ts.isStringLiteralLike(node.moduleSpecifier)) {
      checkSpecifierNode(context, node.moduleSpecifier.text, node.moduleSpecifier, violations);
    }
    return;
  }
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    const expr = node.moduleReference.expression;
    if (expr && ts.isStringLiteralLike(expr)) {
      checkSpecifierNode(context, expr.text, expr, violations);
    }
    return;
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    if (ts.isStringLiteralLike(node.argument.literal)) {
      checkSpecifierNode(context, node.argument.literal.text, node.argument.literal, violations);
    }
    return;
  }
  if (!ts.isCallExpression(node)) {
    return;
  }
  const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
  if (!isDynamicImport && !isRequire) {
    return;
  }
  const firstArg = node.arguments[0];
  if (firstArg && ts.isStringLiteralLike(firstArg)) {
    checkSpecifierNode(context, firstArg.text, firstArg, violations);
  } else if (RESTRICTED_WORKSPACES.has(context.workspaceKey)) {
    const line =
      context.sourceFile.getLineAndCharacterOfPosition(node.getStart(context.sourceFile)).line + 1;
    violations.push({
      file: context.relPath,
      line,
      rule: "ring-boundary",
      message: `Dynamic module specifier in ${isDynamicImport ? "import()" : "require()"} is forbidden in "${context.workspaceKey}".`,
    });
  }
}

function checkDirectives(context, violations) {
  const { sourceFile, relPath } = context;
  for (const ref of sourceFile.typeReferenceDirectives) {
    const mapped = ref.fileName === "node" ? "node:types" : ref.fileName;
    const errorMessage = validateRingSpecifier(context, mapped);
    if (errorMessage) {
      const line = sourceFile.getLineAndCharacterOfPosition(ref.pos).line + 1;
      violations.push({ file: relPath, line, rule: "ring-boundary", message: errorMessage });
    }
  }
  for (const ref of sourceFile.referencedFiles) {
    const errorMessage = validateRingSpecifier(context, ref.fileName);
    if (errorMessage) {
      const line = sourceFile.getLineAndCharacterOfPosition(ref.pos).line + 1;
      violations.push({ file: relPath, line, rule: "ring-boundary", message: errorMessage });
    }
  }
}

async function analyzeProductionFile(rootDir, fileAbs, relPath, match, violations) {
  const sourceText = await readFile(fileAbs, "utf8");
  const totalLines = countLines(sourceText);
  if (totalLines > MAX_FILE_LINES) {
    violations.push({
      file: relPath,
      line: MAX_FILE_LINES + 1,
      rule: "max-file-lines",
      message: `File has ${totalLines} lines (max ${MAX_FILE_LINES}).`,
    });
  }

  const sourceFile = ts.createSourceFile(
    relPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    getScriptKind(relPath),
  );
  const workspaceKey = `${match[1].toLowerCase()}/${match[2].toLowerCase()}`;
  const workspaceRootAbs = path.join(rootDir, match[1], match[2]);
  const context = { workspaceKey, workspaceRootAbs, fileAbs, relPath, sourceFile };

  checkDirectives(context, violations);

  const visit = (node) => {
    if (isCallableNode(node)) {
      checkCallableLimits(node, sourceFile, relPath, violations);
    }
    checkAstImportNode(node, context, violations);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

export async function checkStructure(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const files = await collectWorkspaceFiles(rootDir);
  const violations = [];

  for (const fileAbs of files) {
    const relPath = path.relative(rootDir, fileAbs).split(path.sep).join("/");
    if (CODE_FILE_RE.test(relPath)) {
      checkFilePathRules(relPath, violations);
    }
    const prodMatch = PROD_SRC_RE.exec(relPath);
    if (prodMatch && !TEST_FILE_RE.test(relPath)) {
      await analyzeProductionFile(rootDir, fileAbs, relPath, prodMatch, violations);
    }
  }

  return { ok: violations.length === 0, violations };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await checkStructure();
  if (!result.ok) {
    for (const v of result.violations) {
      console.error(`[${v.rule}] ${v.file}:${v.line} - ${v.message}`);
    }
    process.exit(1);
  }
}
