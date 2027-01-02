import * as ts from "typescript";

export interface AstSymbol {
  name: string;
  type:
    | "function"
    | "class"
    | "interface"
    | "type"
    | "const"
    | "method"
    | "arrow"
    | "enum"
    | "namespace"
    | "reexport";
  line?: number;
  exported: boolean;
}

export interface AstDiffViolation {
  code: "BRANDING_INJECTION" | "AST_SYMBOL_DROPPED" | "AST_STRUCTURAL_DRIFT" | "UNRESOLVED_AST_IMPORT";
  message: string;
  severity: "high" | "medium" | "low";
}

export interface AstSymbolMap {
  originalCount: number;
  proposedCount: number;
  retainedCount: number;
  missingSymbols: AstSymbol[];
}

export interface AstDiffResult {
  passed: boolean;
  astScore: number;
  symbolMap: AstSymbolMap;
  brandingInjections: string[];
  structuralDriftRatio: number;
  violations: AstDiffViolation[];
  parserUsed: "typescript" | "regex-fallback";
}

const SYSTEM_PERSONA_BRANDING_TERMS: readonly string[] = [
  "dalek caan",
  "dalek_caan",
  "dalekcaan",
  "omega engine",
  "omega_engine",
  "cognitive dominance",
  "grog engine",
  "gro_engine",
  "recursive evolution loop",
  "nexus neural network",
] as const;

const HIGH_SEVERITY_THRESHOLD = 2;
const DRIFT_THRESHOLD = 0.65;
const MIN_PASSING_SCORE = 50;
const BASE_RETENTION_WEIGHT = 60;
const BASE_QUALITY_WEIGHT = 40;
const BRANDING_PENALTY = 20;
const HIGH_VIOLATION_PENALTY = 25;
const MAX_SCORE = 100;

const TS_LIKE_EXTENSIONS: readonly string[] = ["ts", "tsx", "js", "jsx", "mjs", "cjs", ""] as const;
type TsLikeExtension = typeof TS_LIKE_EXTENSIONS[number];

function isExported(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false)
  );
}

function declarationName(node: ts.Node): string | null {
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteral(node)) {
    return node.text;
  }
  // Declaration nodes (class / function / method / accessor / enum /
  // namespace…) carry their name on `.name`, not on the node itself.
  // Every caller passes the DECLARATION (visitNode/visitClassMembers), so
  // without this branch the name resolves to null and the symbol is never
  // recorded — the TS-path extractor then returns [] for valid code and
  // dropped methods go unflagged (P14 gate-integrity failure, 2027-01-02).
  const named = node as { name?: ts.Node };
  if (named.name) {
    const nameNode = named.name;
    if (
      ts.isIdentifier(nameNode) ||
      ts.isPrivateIdentifier(nameNode) ||
      ts.isStringLiteral(nameNode)
    ) {
      return nameNode.text;
    }
  }
  return null;
}

/**
 * Extract the module's PUBLIC-API symbols from a parsed source file.
 *
 * Scope rules (audit 2 — "the AST gate rejects safe refactors"):
 *   - Top-level declarations only. The old visitor recursed into function
 *     BODIES, so a local `const` counted as a "public symbol": renaming 4
 *     locals (exported API untouched) scored 2/100 with "dropped 4 symbols"
 *     and 80% drift. Locals are not API — renaming them is a safe refactor.
 *   - Class members ARE API: dropping a public method must be caught. Keys
 *     are owner-qualified ("ClassName.method") — the old unqualified keys
 *     made `A.run` and `B.run` indistinguishable, so dropping one of two
 *     same-named methods went undetected.
 *   - Namespace/module bodies are walked (exported inner declarations are
 *     reachable API); function/method/arrow bodies are never entered.
 */
function extractSymbolsFromTs(sourceFile: ts.SourceFile | undefined | null): AstSymbol[] {
  if (!sourceFile) {
    return [];
  }
  const symbols: AstSymbol[] = [];

  const add = (name: string, type: AstSymbol["type"], node: ts.Node, exported: boolean) => {
    symbols.push({
      name,
      type,
      line: ts.getLineAndCharacterOfPosition(sourceFile, node.getStart()).line + 1,
      exported,
    });
  };

  const visitClassMembers = (cls: ts.ClassDeclaration): void => {
    const owner = declarationName(cls) ?? "<anonymous>";
    const classExported = isExported(cls);
    for (const member of cls.members) {
      if (
        ts.isMethodDeclaration(member) ||
        ts.isGetAccessorDeclaration(member) ||
        ts.isSetAccessorDeclaration(member)
      ) {
        const name = declarationName(member);
        if (name) add(`${owner}.${name}`, "method", member, classExported || isExported(member));
      }
    }
  };

  const visitNode = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node)) {
      const name = declarationName(node);
      if (name) add(name, "function", node, isExported(node));
      // Do not descend into body per original logic
    } else if (ts.isClassDeclaration(node)) {
      const name = declarationName(node);
      if (name) add(name, "class", node, isExported(node));
      visitClassMembers(node);
    } else if (ts.isInterfaceDeclaration(node)) {
      const name = declarationName(node);
      if (name) add(name, "interface", node, isExported(node));
    } else if (ts.isTypeAliasDeclaration(node)) {
      add(node.name.text, "type", node, isExported(node));
    } else if (ts.isEnumDeclaration(node)) {
      const name = declarationName(node);
      if (name) add(name, "enum", node, isExported(node));
    } else if (ts.isModuleDeclaration(node)) {
      const name = declarationName(node);
      if (name) add(name, "namespace", node, isExported(node));
      // Walk namespace bodies
      if (node.body && ts.isModuleBlock(node.body)) {
        node.body.statements.forEach(stmt => visitNode(stmt));
      }
    } else if (ts.isVariableStatement(node)) {
      const exported = isExported(node);
      for (const decl of node.declarationList.declarations) {
        const declName = ts.isIdentifier(decl.name) ? decl.name.text : null;
        if (!declName) continue;
        let varKind: AstSymbol["type"] = "const";
        if (decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))) {
          varKind = "arrow";
        }
        add(declName, varKind, decl, exported);
      }
    } else if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const spec of node.exportClause.elements) {
        if (spec.name.text) add(spec.name.text, "reexport", spec, true);
      }
    }

    // Recurse into children for structural nodes that might contain declarations
    ts.forEachChild(node, visitNode);
  };

  sourceFile.statements.forEach(stmt => visitNode(stmt));
  return symbols;
}

function extractSymbolsRegex(code: string, filePath?: string): AstSymbol[] {
  const symbols: AstSymbol[] = [];
  const ext = filePath ? (filePath.toLowerCase().split(".").pop() as string) : undefined;

  const topLevelPatterns: Array<[RegExp, AstSymbol["type"]]> = [
    [/(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)/, "function"],
    [/(?:export\s+)?class\s+([A-Za-z0-9_$]+)/, "class"],
    [/(?:export\s+)?interface\s+([A-Za-z0-9_$]+)/, "interface"],
    [/(?:export\s+)?type\s+([A-Za-z0-9_$]+)\s*=/, "type"],
    [/(?:export\s+)?const\s+([A-Za-z0-9_$]+)\s*[:=]/, "const"],
    [/^\s*def\s+([A-Za-z0-9_]+)/, "function"],
    [/^func\s+([A-Za-z0-9_]+)/, "function"],
  ];

  const methodPatterns: Array<[RegExp, AstSymbol["type"]]> = [];
  if (ext === "java" || ext === "kt" || ext === "cs") {
    methodPatterns.push([
      /^\s*(?:@\w+\s+)*\s*(?:public|private|protected|static|final|synchronized|abstract|native|override)\s+(?:final\s+)?(?:[A-Za-z_][\w<>\[\],?\s]*\s+)+([A-Za-z_]\w*)\s*\(/,
      "method",
    ]);
  }
  if (ext === "py") {
    methodPatterns.push([/^\s+def\s+([A-Za-z_]\w*)\s*\(/, "method"]);
  }
  if (ext === "go") {
    methodPatterns.push([/^func\s+\([^)]*\)\s+([A-Za-z_]\w*)\s*\(/, "method"]);
  }
  if (ext === "rs") {
    methodPatterns.push([/^\s*(?:pub\s+)?fn\s+([A-Za-z_]\w*)\s*\(/, "method"]);
  }
  if (ext === "rb") {
    methodPatterns.push([/^\s+def\s+([A-Za-z_]\w*)/, "method"]);
  }
  if (ext === "php") {
    methodPatterns.push([
      /^\s*(?:public|private|protected|static)\s+(?:static\s+)?function\s+([A-Za-z_]\w*)\s*\(/,
      "method",
    ]);
  }
  if (ext === "cpp" || ext === "cc" || ext === "c" || ext === "h" || ext === "hpp") {
    methodPatterns.push([/^\s*[A-Za-z_][\w:<>*\s]*\s+([A-Za-z_]\w*)\s*\(/, "method"]);
  }

  const skipNames = new Set(["if", "for", "while", "switch", "catch", "return", "new", "throw", "assert", "sizeof"]);

  const lines = code.split("\n");

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    let matched = false;

    for (const [pat, type] of topLevelPatterns) {
      const m = line.match(pat);
      if (m && m[1]) {
        symbols.push({
          name: m[1],
          type,
          line: idx + 1,
          exported: /\bexport\b/.test(line),
        });
        matched = true;
        break;
      }
    }
    if (matched) continue;

    for (const [pat, type] of methodPatterns) {
      const m = line.match(pat);
      if (m && m[1]) {
        const symbolName = m[1];
        if (skipNames.has(symbolName)) continue;
        symbols.push({
          name: symbolName,
          type,
          line: idx + 1,
          exported: false,
        });
        break;
      }
    }
  }
  return symbols;
}

export function extractSymbols(code: string, filePath?: string): AstSymbol[] {
  if (!code || typeof code !== 'string') {
    console.error("Input code must be a non-empty string for symbol extraction.");
    return [];
  }

  if (!filePath) {
    return extractSymbolsRegex(code);
  }
  
  const ext = filePath.toLowerCase().split(".").pop();
  if (!ext) {
    return extractSymbolsRegex(code, filePath);
  }
  
  const isTsLike = TS_LIKE_EXTENSIONS.includes(ext as TsLikeExtension);
  
  if (!isTsLike) {
    return extractSymbolsRegex(code, filePath);
  }
  
  const scriptKindMap: Record<string, ts.ScriptKind> = {
    "ts": ts.ScriptKind.TS,
    "tsx": ts.ScriptKind.TSX,
    "jsx": ts.ScriptKind.JSX,
    "js": ts.ScriptKind.JS,
  };
  
  const scriptKind = scriptKindMap[ext] || ts.ScriptKind.JS;

  try {
    const sourceFile = ts.createSourceFile(
      "input." + ext,
      code,
      ts.ScriptTarget.ESNext,
      /* setParentNodes */ true,
      scriptKind
    );
    return extractSymbolsFromTs(sourceFile);
  } catch (error) {
    // Log error context with actionable path information and input size
    console.error(`Failed to parse TypeScript source file at path ${filePath}. Code length: ${code.length}. Check syntax. Error:`, error);
    return extractSymbolsRegex(code, filePath);
  }
}

function stripSyntheticDecorations(code: string): string {
  const syntheticDeclarationRegex = /export\s+interface\s+ExecutionContract\s*\{[\s\S]*?\}/g;
  return code
    .replace(/\/\*\*[\s\S]*?\*\/\n?|\/\/[^\n\r]*\n?|^#[^\n\r]*\n?|<!--[\s\S]*?-->\n?/gm, "")
    .replace(syntheticDeclarationRegex, "")
    .trim();
}

function calculateAstScore(
  originalCount: number,
  retainedCount: number,
  brandingInjections: string[],
  violations: AstDiffViolation[]
): number {
  if (originalCount < 0 || retainedCount < 0 || !Array.isArray(brandingInjections) || !Array.isArray(violations)) {
    // Input validation failure: return 0 score with clear context implied by the function's purpose.
    return 0;
  }

  const retentionScore =
    originalCount === 0 ? BASE_RETENTION_WEIGHT : (retainedCount / originalCount) * BASE_RETENTION_WEIGHT;
  const penalty =
    brandingInjections.length * BRANDING_PENALTY +
    violations.filter((v) => v.severity === "high").length * HIGH_VIOLATION_PENALTY;
  return Math.max(0, Math.min(MAX_SCORE, Math.round(retentionScore + BASE_QUALITY_WEIGHT - penalty)));
}

function calculateDriftRatio(
  originalCode: string,
  proposedCode: string,
  originalSymbols: AstSymbol[],
  missingSymbols: AstSymbol[]
): number {
  const cleanOrig = stripSyntheticDecorations(originalCode);
  const cleanProp = stripSyntheticDecorations(proposedCode);
  const origLen = cleanOrig.length;
  const propLen = cleanProp.length;
  
  const lengthRatio = origLen === 0 ? 0 : Math.abs(propLen - origLen) / Math.max(origLen, 1);

  let driftRatio = lengthRatio;
  if (originalSymbols.length > 0) {
    const symbolDrift = missingSymbols.length / originalSymbols.length;
    driftRatio = Math.max(driftRatio, symbolDrift);
  }
  return Math.min(1, driftRatio);
}

export function evaluateAstDiff(originalCode: string, proposedCode: string, filePath?: string): AstDiffResult {
  const originalSymbols = extractSymbols(originalCode, filePath);
  const proposedSymbols = extractSymbols(proposedCode, filePath);
  
  const ext = filePath ? (filePath.toLowerCase().split(".").pop() as string) : undefined;
  const parserUsed: AstDiffResult["parserUsed"] = ext && TS_LIKE_EXTENSIONS.includes(ext as TsLikeExtension)
    ? "typescript"
    : "regex-fallback";

  const proposedKey = (s: AstSymbol) => `${s.name ?? 'unknown'}:${s.exported ? "exp" : "loc"}`;
  const proposedNames = new Set(proposedSymbols.map(proposedKey));
  const missingSymbols = originalSymbols.filter((s) => !proposedNames.has(proposedKey(s)));
  const retainedCount = originalSymbols.length - missingSymbols.length;

  const violations: AstDiffViolation[] = [];

  if (missingSymbols.length > 0) {
    violations.push({
      code: "AST_SYMBOL_DROPPED",
      message: `Dropped ${missingSymbols.length} original symbol(s): ${missingSymbols
        .map((s) => s.name || 'unknown_symbol')
        .slice(0, 5)
        .join(", ")}`,
      severity: missingSymbols.length > HIGH_SEVERITY_THRESHOLD ? "high" : "medium",
    });
  }

  const proposedLower = proposedCode.toLowerCase();
  const brandingInjections: string[] = [];
  for (const term of SYSTEM_PERSONA_BRANDING_TERMS) {
    if (proposedLower.includes(term) && !originalCode.toLowerCase().includes(term)) {
      brandingInjections.push(term);
    }
  }
  if (brandingInjections.length > 0) {
    violations.push({
      code: "BRANDING_INJECTION",
      message: `Detected unauthorized persona/branding injection: ${brandingInjections.join(", ")}`,
      severity: "high",
    });
  }

  const driftRatio = calculateDriftRatio(originalCode, proposedCode, originalSymbols, missingSymbols);
  if (driftRatio > DRIFT_THRESHOLD) {
    violations.push({
      code: "AST_STRUCTURAL_DRIFT",
      message: `Structural drift exceeds safe threshold (${Math.round(driftRatio * 100)}%)`,
      severity: "high",
    });
  }

  const astScore = calculateAstScore(originalSymbols.length, retainedCount, brandingInjections, violations);
  const passed = violations.filter((v) => v.severity === "high").length === 0 && astScore >= MIN_PASSING_SCORE;

  return {
    passed,
    astScore,
    symbolMap: {
      originalCount: originalSymbols.length,
      proposedCount: proposedSymbols.length,
      retainedCount,
      missingSymbols,
    },
    brandingInjections,
    structuralDriftRatio: driftRatio,
    violations,
    parserUsed,
  };
}