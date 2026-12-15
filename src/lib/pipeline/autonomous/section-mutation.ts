/**
 * Section-scoped mutation — the large-file leg of the self-enhance loop.
 *
 * WHY THIS MODULE EXISTS
 * enhanceFile's whole-file mutation asks the LLM to RE-EMIT the entire file.
 * Output-token physics (not input context) is the binding constraint: a
 * 12KB file is ~3k output tokens, which reliably fits the provider's
 * output envelope. A 100KB file is ~25k output tokens — it truncates
 * mid-declaration, which is EXACTLY the failure the 12000-byte cap was
 * installed to prevent. Raising the cap naively would just convert
 * "skipped (too large)" into "Rejected (LLM output truncated)" at a much
 * higher LLM-burn rate.
 *
 * The fix is to stop re-emitting the file: for large files the LLM now
 * rewrites ONE AST-extracted SECTION (a top-level statement, or one member
 * of a large class), and the replacement is spliced back into the original
 * by byte offset. Properties of this construction:
 *
 *   - The LLM's output stays inside the proven ≤~12KB envelope (sections
 *     are capped at SECTION_MAX_BYTES; replacements at 1.5x that).
 *   - 95%+ of the assembled file is byte-identical to the original BY
 *     CONSTRUCTION — every export, import and untouched section survives
 *     mechanically, not by LLM discipline. The structural/AST-diff gates
 *     still run on the assembled file and verify it.
 *   - The input side (imports list + file outline + section text) is a
 *     few KB — the LLM sees the file's true shape without its full bulk.
 *
 * REACH: 155 pipeline/mini-service files sat over the old 12KB ceiling,
 * including loop-runtime.ts (103KB) and self-enhance-loop.ts (230KB) —
 * the loop's own core was permanently outside its own mutation surface.
 * With section mode the ceiling is 256KB (the largest file in the repo is
 * 230KB), a 21x reach expansion, with the SAME gate chain running on the
 * assembled result: mutation-guard → structural → ast-diff → syntax →
 * lint → typecheck, then debate + sandbox test gate in the caller.
 *
 * Splice boundaries use [node.getStart(), node.end) — the node's own text
 * span. Leading comments/whitespace BEFORE the node are outside the span
 * and survive byte-identically; trailing trivia belongs to the next node's
 * span. The replacement arrives at the section's own indentation because
 * the prompt shows the section exactly as it appears in the file.
 */

import * as ts from "typescript";
import { scriptKindForPath } from "./code-analysis";

// ── Ceilings (shared contract with self-enhance-loop.ts) ─────────────
/** Files at or under this size use the whole-file path (unchanged). */
export const WHOLE_FILE_MAX_BYTES = 12_000;
/** Files at or under this size are eligible for section-scoped mutation.
 * The largest file in the repo (self-enhance-loop.ts) is ~230KB; this
 * leaves headroom while bounding AST/typecheck cost per candidate. */
export const SECTION_MUTATION_MAX_FILE_BYTES = 256_000;
/** Sections smaller than this are not worth an LLM call (quota guard —
 * mirrors the 80-byte whole-file floor's rationale at section scale). */
export const SECTION_MIN_BYTES = 300;
/** Sections larger than this exceed the proven LLM output envelope. */
export const SECTION_MAX_BYTES = 10_000;
/** The replacement may grow beyond the original section (fixes often add
 * guards), but not without bound — a 1.5x budget keeps the output inside
 * the proven ~12KB whole-file envelope from either direction. */
export const SECTION_BUDGET_MULTIPLIER = 1.5;

/** Outline lines are one per symbol; beyond this the outline is capped
 * with an honest "(+N more)" marker (the TARGET section is always
 * force-included even past the cap). */
const MAX_OUTLINE_ENTRIES = 120;
/** The imports block is embedded verbatim in the prompt; capped so a file
 * with dozens of imports can't eat the context budget. */
const MAX_IMPORT_BLOCK_BYTES = 3_000;

// ── Types ──────────────────────────────────────────────────────────────

export interface CodeSection {
  /** Dotted name: "parseFoo", "SelfEnhanceLoop.enhanceFile", or
   * "DefensePanel.useEffect@L120" for statements inside an oversized
   * function body. */
  name: string;
  /** "function" | "method" | "constructor" | "property" | "getter" |
   * "setter" | "class" | "const" | "interface" | "type" | "enum" |
   * "namespace" | "statement" | "arrow-fn" | "call" | "if" | "return" |
   * "loop" | "try" | "switch" | "block". */
  kind: string;
  /** Owning class or function for nested sections (class members and
   * oversized-function body statements); null for top-level sections. */
  parentClass: string | null;
  /** Byte offset of the node's first token (getStart — excludes leading
   * comments/whitespace, which survive the splice byte-identically). */
  start: number;
  /** Byte offset one past the node's last token (node.end). */
  end: number;
  bytes: number;
  /** The node's own text [start, end) — what the LLM is shown. */
  text: string;
  /** Top-level: has an `export` modifier. Nested: the owner (class or
   * function) is exported — pinning flows through the module exports. */
  exported: boolean;
}

export interface SectionMutationPlan {
  section: CodeSection;
  /** The file's import statements, joined (capped). */
  imports: string;
  /** One-line-per-symbol map of the file (capped, target always shown). */
  outline: string;
}

interface OutlineEntry {
  line: number;
  text: string;
  /** Matches the picked section (by name+kind) — force-included + marked. */
  target: boolean;
}

// ── Extraction ─────────────────────────────────────────────────────────

/** Parse the file and enumerate mutation targets + prompt context.
 *
 * Sections are: every top-level statement except imports (when within
 * [SECTION_MIN_BYTES, SECTION_MAX_BYTES]), plus — for a class or function
 * too big to be a section itself — each of its members/body-statements
 * within the same budget. A small class or function is ONE section; a
 * large one's members are independent sections, and an oversized MEMBER
 * (e.g. a 30KB runCycle method) decomposes one level further into its
 * body statements. This is what makes React components (one 15-20KB
 * function) and god-methods reachable: their useEffect blocks, handlers,
 * loops and return-JSX are individually bounded sections.
 *
 * The outline covers ALL top-level symbols (budget-eligible or not) so
 * the LLM knows what else exists — it may call in-scope symbols, but the
 * prompt forbids redefining them. Body-statement outline entries are
 * only added for chunky statements (≥300b) to keep the outline compact. */
export function extractSections(
  code: string,
  filePath: string
): { sections: CodeSection[]; importTexts: string[]; outlineEntries: OutlineEntry[] } {
  const kind = scriptKindForPath(filePath);
  const fileName = filePath.endsWith(".tsx") ? "probe.tsx" : "probe.ts";
  // setParentNodes=true (crash audit 2026-12-10): the sourceFile nodes are
  // walked by position APIs throughout this module. With parents unset,
  // ANY accidental `getStart(undefined)`-style call (see the regression
  // fixed below) falls back to getSourceFileOfNode(node), which walks the
  // parent chain and THROWS "(sourceFile ?? getSourceFileOfNode(node)).text"
  // on undefined. Parent links make every node self-locating — the parse
  // cost is negligible at these file sizes and the robustness is worth it.
  const sf = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, kind);

  const sections: CodeSection[] = [];
  const importTexts: string[] = [];
  const outlineEntries: OutlineEntry[] = [];
  const lineOf = (offset: number): number => sf.getLineAndCharacterOfPosition(offset).line + 1;

  const hasExport = (node: ts.Node): boolean => {
    // `modifiers` exists on the declaration node types, not the base
    // Node — a structural cast keeps this working across TS versions
    // (only the kind is read).
    const mods = (node as { modifiers?: readonly { kind: ts.SyntaxKind }[] }).modifiers;
    return (mods ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  };

  const pushOutline = (line: number, text: string): void => {
    outlineEntries.push({ line, text, target: false });
  };

  const statementName = (stmt: ts.Statement): string | null => {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) return stmt.name.text;
    if (ts.isClassDeclaration(stmt) && stmt.name) return stmt.name.text;
    if (ts.isInterfaceDeclaration(stmt) && stmt.name) return stmt.name.text;
    if (ts.isTypeAliasDeclaration(stmt) && stmt.name) return stmt.name.text;
    if (ts.isEnumDeclaration(stmt) && stmt.name) return stmt.name.text;
    if (ts.isModuleDeclaration(stmt) && ts.isIdentifier(stmt.name)) return stmt.name.text;
    if (ts.isVariableStatement(stmt)) {
      if (stmt.declarationList.declarations.length > 0) {
        const first = stmt.declarationList.declarations[0];
        if (first && ts.isIdentifier(first.name)) return first.name.text;
        if (first) return `var@L${first.getStart(sf)}`; // Assuming sf is available in scope for position retrieval
      }
    }
    return null;
  };

  const statementKind = (stmt: ts.Statement): string => {
    switch (stmt.kind) {
        case ts.SyntaxKind.FunctionDeclaration: return "function";
        case ts.SyntaxKind.ClassDeclaration: return "class";
        case ts.SyntaxKind.InterfaceDeclaration: return "interface";
        case ts.SyntaxKind.TypeAliasDeclaration: return "type";
        case ts.SyntaxKind.EnumDeclaration: return "enum";
        case ts.SyntaxKind.ModuleDeclaration: return "namespace";
        case ts.SyntaxKind.VariableStatement: return "const";
        default: return "unknown_statement";
    }
};

  const memberName = (member: ts.ClassElement): string | null => {
    if (ts.isConstructorDeclaration(member)) return "constructor";
    
    const isMember = ts.isMethodDeclaration(member) ||
                      ts.isPropertyDeclaration(member) ||
                      ts.isGetAccessorDeclaration(member) ||
                      ts.isSetAccessorDeclaration(member);

    if (isMember && member.name && ts.isIdentifier(member.name)) {
        return member.name.text;
    }
    return null;
  };

  const memberKind = (member: ts.ClassElement): string =>
    ts.isConstructorDeclaration(member) ? "constructor" :
    ts.isMethodDeclaration(member) ? "method" :
    ts.isPropertyDeclaration(member) ? "property" :
    ts.isGetAccessorDeclaration(member) ? "getter" :
    ts.isSetAccessorDeclaration(member) ? "setter" : "member";

  const eligible = (bytes: number): boolean =>
    bytes >= SECTION_MIN_BYTES && bytes <= SECTION_MAX_BYTES;

  /** Label a statement inside a function body (the depth-2 section
   * namespace: hooks, handlers, control flow, return-JSX). Line numbers
   * keep repeated labels (two useEffect blocks) collision-free. */
  const bodyStatementLabel = (
    stmt: ts.Statement
  ): { name: string; kind: string } | null => {
    const at = lineOf(stmt.getStart(sf));
    if (ts.isVariableStatement(stmt)) {
      const declarations = stmt.declarationList.declarations;
      if (declarations.length > 0) {
        const d = declarations[0];
        if (d && ts.isIdentifier(d.name)) {
          return {
            name: d.name.text,
            kind: d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))
              ? "arrow-fn"
              : "const",
          };
        }
      }
      return { name: `var@L${at}`, kind: "const" };
    }
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      return { name: stmt.name.text, kind: "function" };
    }
    if (ts.isExpressionStatement(stmt)) {
      const expr = stmt.expression;
      let callee = "";
      if (ts.isCallExpression(expr)) {
        if (ts.isIdentifier(expr.expression)) callee = expr.expression.text;
        else if (
          ts.isPropertyAccessExpression(expr.expression) &&
          ts.isIdentifier(expr.expression.name)
        )
          callee = expr.expression.name.text;
      }
      return { name: callee ? `${callee}@L${at}` : `call@L${at}`, kind: "call" };
    }
    if (ts.isIfStatement(stmt)) return { name: `if@L${at}`, kind: "if" };
    if (ts.isReturnStatement(stmt)) return { name: `return@L${at}`, kind: "return" };
    if (
      ts.isForStatement(stmt) || ts.isForOfStatement(stmt) ||
      ts.isForInStatement(stmt) || ts.isWhileStatement(stmt) ||
      ts.isDoStatement(stmt)
    )
      return { name: `loop@L${at}`, kind: "loop" };
    if (ts.isTryStatement(stmt)) return { name: `try@L${at}`, kind: "try" };
    if (ts.isSwitchStatement(stmt)) return { name: `switch@L${at}`, kind: "switch" };
    if (ts.isBlock(stmt)) return { name: `block@L${at}`, kind: "block" };
    if (ts.isClassDeclaration(stmt) && stmt.name) return { name: stmt.name.text, kind: "class" };
    return null; // labeled/with/ambient — not worth a section
  };

  const pushSection = (
    node: ts.Node,
    name: string,
    kindLabel: string,
    parentClass: string | null,
    exported: boolean
  ): void => {
    const start = node.getStart(sf);
    const end = node.end;
    const bytes = end - start;
    if (!eligible(bytes)) return;
    sections.push({
      name,
      kind: kindLabel,
      parentClass,
      start,
      end,
      bytes,
      text: code.slice(start, end),
      exported,
    });
  };

  /** Add a function-like node as a section — or, when it is too big, add
   * its BODY statements as sections instead (one level deep). Covers
   * oversized functions (React components), oversized methods (god
   * methods like runCycle) and oversized arrow-function consts. */
  const addFunctionLike = (
    node: ts.Node,
    name: string,
    kindLabel: string,
    exported: boolean,
    owner: string | null
  ): void => {
    if (!node) return;

    // CRASH FIX (audit round 2, 2026-12-10): a self-enhancement mutation
    // replaced `node.getStart(sf)` with `node.getStart(undefined)` here and
    // at the inner loop below, rationalized by the comment "Removing
    // reliance on 'sf' check to prevent crash" — the exact OPPOSITE of
    // the truth. getStart(undefined) forces TypeScript into
    // getSourceFileOfNode(node); with setParentNodes:false that walk
    // returns undefined and getTokenPosOfNode throws
    // "(sourceFile ?? getSourceFileOfNode(node)).text" on every
    // function-like section of EVERY file (captured trace:
    // db/ast-crash-traces.jsonl, stack addFunctionLike ← extractSections ←
    // planSectionMutation ← enhanceFile; 14+ distinct files crashed this
    // way). 'sf' IS in scope — pushSection (line ~271) closes over the
    // same binding — so the explicit-argument form is both correct and
    // parent-independent. Restored.
    const start = node.getStart(sf);
    const bytes = node.end - start;
    if (eligible(bytes)) {
      pushSection(node, name, kindLabel, owner, exported);
      return;
    }
    
    const isFunctionLike = 
      ts.isFunctionDeclaration(node) || 
      ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) || 
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) || 
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node);

    const body = isFunctionLike ? node.body : undefined;
    
    if (!body || !ts.isBlock(body)) return;
    
    const dottedOwner = owner ? `${owner}.${name}` : name;
    
    for (const inner of body.statements) {
      const label = bodyStatementLabel(inner);
      if (!label) continue;
      
      const innerStart = inner.getStart(sf);
      const innerBytes = inner.end - innerStart;
      const innerName = `${dottedOwner}.${label.name}`;
      
      if (innerBytes >= SECTION_MIN_BYTES) {
        pushOutline(
          lineOf(innerStart),
          `    ${label.kind} ${innerName} (${innerBytes}b)`
        );
      }
      pushSection(inner, innerName, label.kind, dottedOwner, exported);
    }
  };

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      importTexts.push(stmt.getText(sf));
      const spec =
        stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : "";
      pushOutline(lineOf(stmt.getStart(sf)), `import ${spec}`);
      continue;
    }

    if (ts.isClassDeclaration(stmt) && stmt.name) {
      const className = stmt.name.text;
      const exported = hasExport(stmt);
      const start = stmt.getStart(sf);
      const classBytes = stmt.end - start;
      pushOutline(
        lineOf(start),
        `${exported ? "export " : ""}class ${className} (${classBytes}b)`
      );
      if (eligible(classBytes)) {
        // Small class: the whole class is one section.
        pushSection(stmt, className, "class", null, exported);
      } else {
        // Large class: each member is an independent section — and an
        // oversized MEMBER decomposes into its body statements.
        const members = Array.from(stmt.members);
        for (const member of members) {
          const mName = memberName(member);
          if (!mName) continue;
          const mStart = member.getStart(sf);
          const mBytes = member.end - mStart;
          const dotted = `${className}.${mName}`;
          if (mBytes >= SECTION_MIN_BYTES) {
            pushOutline(
              lineOf(mStart),
              `  ${memberKind(member)} ${dotted} (${mBytes}b)`
            );
          }
          addFunctionLike(member, dotted, memberKind(member), exported, className);
        }
      }
      continue;
    }

    const name = statementName(stmt) ?? `statement@L${lineOf(stmt.getStart(sf))}`;
    const kindLabel = statementKind(stmt);
    const exported = hasExport(stmt);
    const start = stmt.getStart(sf);
    const bytes = stmt.end - start;
    pushOutline(
      lineOf(start),
      `${exported ? "export " : ""}${kindLabel} ${name} (${bytes}b)`
    );
    if (
      ts.isFunctionDeclaration(stmt) ||
      (ts.isVariableStatement(stmt) &&
        stmt.declarationList.declarations[0]?.initializer &&
        (ts.isArrowFunction(
          (stmt.declarationList.declarations[0] as ts.VariableDeclaration).initializer as ts.Expression
        ) ||
          ts.isFunctionExpression(
            (stmt.declarationList.declarations[0] as ts.VariableDeclaration).initializer as ts.Expression
          )))
    ) {
      // Function-like top-level: whole section, or body decomposition.
      addFunctionLike(stmt, name, kindLabel, exported, null);
    } else {
      pushSection(stmt, name, kindLabel, null, exported);
    }
  }

  return { sections, importTexts, outlineEntries };
}

// ── Selection ──────────────────────────────────────────────────────────

/** FNV-1a — deterministic seed hash (no DB, no state; the caller varies
 * the seed across cycles via the branch slot + source sha). */
function hashString(s: string): number {
  let h = 2166136261 >>> 0;
  const FNV_PRIME = 16777619;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, FNV_PRIME);
  }
  return h >>> 0;
}

/** Deterministic uniform pick. Uniform (not size-weighted): every eligible
 * section gets equal rotation — big sections already carry more risk per
 * mutation, and coverage across the file matters more than per-cycle
 * bytes touched. */
export function pickSection(sections: CodeSection[], seed: string): CodeSection | null {
  if (sections.length === 0) return null;
  const idx = hashString(seed) % sections.length;
  return sections[idx] ?? null;
}

// ── Plan assembly ──────────────────────────────────────────────────────

const fmtBytes = (n: number): string => (n >= 1024 ? `${(n / 1024).toFixed(1)}KB` : `${n}b`);

/** Build the full section-mutation plan for a file. Returns null when no
 * eligible section exists (caller records an honest skip reason). */
export function planSectionMutation(
  code: string,
  filePath: string,
  seed: string
): SectionMutationPlan | null {
  const { sections, importTexts, outlineEntries } = extractSections(code, filePath);
  const section = pickSection(sections, seed);
  if (!section) return null;

  // Outline: cap the entries, but ALWAYS include the target (marked) —
  // even when the cap would cut it — so the LLM sees where its section
  // lives relative to the file's other symbols.
  const isTarget = (entry: OutlineEntry) =>
    entry.text.includes(`${section.name} (`) ||
    (section.kind === "class" && entry.text.endsWith(`${section.name} (${section.bytes}b)`));

  const targetEntry = outlineEntries.find(isTarget);

  const shown: string[] = [];
  if (targetEntry) {
    shown.push(`L${targetEntry.line} ${targetEntry.text}  ← TARGET (mutate ONLY this)`);
  }

  const nonTargetEntries = outlineEntries.filter(entry => !isTarget(entry));
  const entriesToShow = nonTargetEntries.slice(0, MAX_OUTLINE_ENTRIES);
  shown.push(...entriesToShow.map(entry => `L${entry.line} ${entry.text}`));

  const omitted = outlineEntries.length - shown.length;
  if (omitted > 0) shown.push(`(+${omitted} more outline entries omitted — file is large)`);
  const outline = shown.join("\n");

  // Imports: verbatim join, capped with an honest marker.
  const joined = importTexts.join("\n");
  const imports =
    joined.length > MAX_IMPORT_BLOCK_BYTES
      ? joined.slice(0, MAX_IMPORT_BLOCK_BYTES) +
        `\n// (+${fmtBytes(joined.length - MAX_IMPORT_BLOCK_BYTES)} of imports truncated)`
      : joined;

  return { section, imports, outline };
}

// ── Splice + replacement guards ────────────────────────────────────────

/** Replace [section.start, section.end) with the LLM's replacement.
 * Everything before/after the span is byte-identical to the original —
 * the splice itself is the mechanical "preserve the other 95%" gate. */
export function spliceSection(original: string, section: CodeSection, replacement: string): string {
  return original.slice(0, section.start) + replacement + original.slice(section.end);
}

/** Replacement budget: keeps the LLM's output inside the proven envelope
 * even when the fix grows the section. */
export function sectionReplacementWithinBudget(replacement: string): boolean {
  return replacement.length <= Math.floor(SECTION_MAX_BYTES * SECTION_BUDGET_MULTIPLIER);
}

/** Cheap whole-file-echo detector: the #1 failure mode of a section prompt
 * is the model ignoring the scope instruction and re-emitting the whole
 * file (or prepending imports). A top-level `import` statement in a
 * section replacement can only be that — imports live OUTSIDE every
 * section span. Catching it here saves the full typecheck cycle. */
export function replacementLooksLikeWholeFile(replacement: string): boolean {
  return /^\s*import[\s{"'/*]/m.test(replacement);
}

// ── Prisma schema sections (the schema-mutation leg) ───────────────────
// enhanceSchema has the SAME output-envelope physics as enhanceFile: a
// 48KB schema (~12k output tokens) truncates mid-model when the LLM is
// asked to re-emit the whole file, which is why the schema path was hard-
// skipped at 12KB — locking the system's own memory substrate out of its
// own mutation surface entirely. The fix mirrors the TS leg: for a large
// schema the LLM rewrites ONE model block and the replacement is spliced
// back by byte offset; the assembled schema runs the unchanged gate chain
// (additive check → prisma validate → db push → canary → debate).

export interface PrismaSectionPlan {
  /** The target model's name. */
  blockName: string;
  /** Prisma blocks are models or enums; the rotation targets models
   * (the stated additive contract), enums appear in the outline only. */
  blockKind: "model";
  /** Byte offset of the block's `model` keyword (leading blank line
   * survives the splice byte-identically). */
  start: number;
  /** Byte offset one past the block's closing brace. */
  end: number;
  bytes: number;
  /** The block's own text [start, end) — what the LLM is shown. */
  text: string;
  /** One line per top-level schema block (models + enums), capped, with
   * the target marked — the LLM sees the schema's true shape. */
  outline: string;
}

/** The schema-gate's protected models — the loop may never even PROPOSE
 * changes to these, so they are excluded from section rotation entirely
 * (defense in depth: the additive gate still enforces this downstream,
 * and prismaReplacementLooksLikeWholeFile rejects them in a replacement). */
const PRISMA_PROTECTED_MODELS = new Set([
  "Postmortem",
  "Lesson",
  "GitPushTarget",
  "LlmConfig",
  "Prophecy",
  "SystemFlag",
]);

/** A protected-model block in a section replacement can only mean the
 * model ignored the scope (or tried to edit its own memory) — reject. */
const PRISMA_PROTECTED_MODEL_PATTERN =
  /\bmodel\s+(Postmortem|Lesson|GitPushTarget|LlmConfig|Prophecy|SystemFlag)\s*\{/;

interface PrismaBlock {
  name: string;
  kind: "model" | "enum";
  start: number;
  end: number;
  bytes: number;
  text: string;
}

/** Extract top-level `model X { ... }` / `enum X { ... }` blocks with a
 * string/comment-aware brace matcher. Prisma blocks do not nest, but a
 * naive indexOf("}") breaks on `@default("{}")` string literals and
 * `// }` comments — both common in real schemas. */
function extractPrismaBlocks(schema: string): PrismaBlock[] {
  const blocks: PrismaBlock[] = [];
  // $1 leading newline (excluded from the span), $2 kind, $3 name; the
  // match ENDS at the opening brace so the span starts at the keyword.
  const header = /(^|\n)[ \t]*(model|enum)[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*\{/g;
  for (let m = header.exec(schema); m !== null; m = header.exec(schema)) {
    const openBrace = m.index + m[0].length - 1;
    // Brace-match, skipping line comments, block comments and quoted
    // strings — any of which may contain braces in a real schema.
    let depth = 0;
    let close = -1;
    let i = openBrace;
    while (i < schema.length) {
      const c = schema[i];
      if (c === "/" && schema[i + 1] === "/") {
        const nl = schema.indexOf("\n", i);
        if (nl === -1) break;
        i = nl + 1;
        continue;
      }
      if (c === "/" && schema[i + 1] === "*") {
        const endC = schema.indexOf("*/", i + 2);
        if (endC === -1) break;
        i = endC + 2;
        continue;
      }
      if (c === '"' || c === "'") {
        const quote = c;
        i++;
        while (i < schema.length) {
          if (schema[i] === "\\") {
            i += 2;
            continue;
          }
          if (schema[i] === quote) break;
          i++;
        }
        i++;
        continue;
      }
      if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) {
          close = i;
          break;
        }
      }
      i++;
    }
    if (close === -1) break; // unbalanced — malformed schema, stop honestly
    const name = m[3] ?? "";
    const start = m.index + (m[1] ? m[1].length : 0); // skip the leading newline
    const text = schema.slice(start, close + 1);
    blocks.push({
      name,
      kind: m[2] === "enum" ? "enum" : "model",
      start,
      end: close + 1,
      bytes: text.length,
      text,
    });
    header.lastIndex = close + 1; // resume AFTER this block
  }
  return blocks;
}

/** Build the section-mutation plan for a large Prisma schema. Returns
 * null when no eligible target exists (caller records an honest skip).
 *
 * Targets: NON-protected `model` blocks within the same [SECTION_MIN_BYTES,
 * SECTION_MAX_BYTES] budget as the TS leg — output stays inside the proven
 * envelope, and the replacement budget (1.5x) leaves room for appending
 * ONE new model block after the target, which preserves the whole-file
 * contract's second additive mode ("ADD a whole new model block"). */
export function planPrismaSectionMutation(
  schema: string,
  seed: string
): PrismaSectionPlan | null {
  const blocks = extractPrismaBlocks(schema);
  const eligible = blocks.filter(
    (b) =>
      b.kind === "model" &&
      !PRISMA_PROTECTED_MODELS.has(b.name) &&
      b.bytes >= SECTION_MIN_BYTES &&
      b.bytes <= SECTION_MAX_BYTES
  );
  if (eligible.length === 0) return null;
  const target = pickSection(
    // Adapt to the TS section shape so the deterministic picker is shared.
    eligible.map((b) => ({
      name: b.name,
      kind: b.kind,
      parentClass: null,
      start: b.start,
      end: b.end,
      bytes: b.bytes,
      text: b.text,
      exported: false,
    })),
    seed
  );
  if (!target) return null;

  // Outline: every top-level block, capped; the target is force-included
  // and marked, protected models are labeled so the LLM never touches them.
  const lines: string[] = [];
  const outlineBlocks = blocks.slice(0, MAX_OUTLINE_ENTRIES);
  for (const b of outlineBlocks) {
    const protectedMark = PRISMA_PROTECTED_MODELS.has(b.name) ? " [PROTECTED — never modify]" : "";
    const targetMark = b.name === target.name && b.start === target.start ? "  ← TARGET (mutate ONLY this)" : "";
    lines.push(`${b.kind} ${b.name} (${b.bytes}b)${protectedMark}${targetMark}`);
  }
  if (blocks.length > outlineBlocks.length) {
    lines.push(`(+${blocks.length - outlineBlocks.length} more blocks omitted)`);
  }
  return {
    blockName: target.name,
    blockKind: "model",
    start: target.start,
    end: target.end,
    bytes: target.bytes,
    text: target.text,
    outline: lines.join("\n"),
  };
}

/** Replace [plan.start, plan.end) with the LLM's replacement. Everything
 * before/after the span is byte-identical to the original — the splice
 * itself is the mechanical "preserve the other 95%" gate. */
export function splicePrismaSection(
  original: string,
  plan: PrismaSectionPlan,
  replacement: string
): string {
  return original.slice(0, plan.start) + replacement + original.slice(plan.end);
}

/** Cheap whole-schema-echo detector for the Prisma leg: the #1 section-
 * mode failure is the model re-emitting the WHOLE schema instead of one
 * block. A datasource or generator block can never legitimately appear
 * in a single-model replacement — and neither can a protected model. */
export function prismaReplacementLooksLikeWholeFile(replacement: string): boolean {
  if (PRISMA_PROTECTED_MODEL_PATTERN.test(replacement)) return true;
  return /\b(datasource|generator)[ \t]+[A-Za-z_][A-Za-z0-9_]*[ \t]*\{/.test(replacement);
}