/**
 * Structural validator — the REAL signal beyond typecheck.
 *
 * Typecheck proves the refactored code compiles. It does NOT prove the
 * refactor was safe. An LLM can produce code that compiles but:
 *   - Dropped half the file (truncation)
 *   - Stripped all imports (the file is now dead)
 *   - Removed a top-level export (the public API broke)
 *   - Deleted test cases (the test suite is now weaker)
 *   - Stripped the license header (legal problem)
 *
 * These are the failure modes EMG caught with its validator.ts. This
 * module ports those checks. Each is a structural comparison between
 * the ORIGINAL and the REFACTORED code — no typecheck needed (that's
 * the other gate). Run BEFORE typecheck because it's cheap.
 */

export interface StructureIssue {
  code: string;
  message: string;
}

export interface StructureResult {
  ok: boolean;
  issues: StructureIssue[];
}

/**
 * Checks if the refactored code exceeds the maximum allowed file size (18000 bytes).
 * @param code The code content to check.
 * @returns An issue if the size limit is exceeded, otherwise null.
 */
function checkFileLength(code: string): StructureIssue | null {
  const MAX_BYTES = 18000;
  const encoded = new TextEncoder().encode(code);
  const byteLength = encoded.length;

  if (byteLength > MAX_BYTES) {
    return {
      code: "FILE_TOO_LARGE",
      message: `Refactored code exceeds the maximum allowed size of ${MAX_BYTES} bytes. Current size: ${byteLength} bytes.`,
    };
  }
  return null;
}

/**
 * Compare original vs refactored code structurally.
 * Returns ok:false with issues if the refactor is destructive.
 */
export function validateStructure(
  filePath: string,
  originalCode: string,
  refactoredCode: string
): StructureResult {
  const issues: StructureIssue[] = [];

  if (!refactoredCode || !refactoredCode.trim()) {
    return {
      ok: false,
      issues: [{ code: "EMPTY_FILE", message: "Refactored code is empty." }],
    };
  }

  // Check file size constraint first
  const sizeIssue = checkFileLength(refactoredCode);
  if (sizeIssue) {
    issues.push(sizeIssue);
  }

  const origLines = originalCode.trim().split("\n").length;
  const candLines = refactoredCode.trim().split("\n").length;

  // 1. DESTRUCTIVE TRUNCATION — >30% line drop on files >= 15 lines.
  // Catches LLM output-token-limit truncation.
  if (origLines >= 15 && candLines < Math.floor(origLines * 0.7)) {
    issues.push({
      code: "DESTRUCTIVE_TRUNCATION",
      message: `Candidate dropped from ${origLines} to ${candLines} lines (${Math.round((1 - candLines / origLines) * 100)}% deletion). Refactoring must preserve the full file.`,
    });
  }

  // 2. IMPORT STRIPPING — imports went from N>=2 to 0.
  // Catches the LLM removing the entire import block.
  const importRe = /^(?:import\s+|from\s+|using\s+[A-Z])/gm;
  const origImports = (originalCode.match(importRe) ?? []).length;
  const candImports = (refactoredCode.match(importRe) ?? []).length;
  if (origImports >= 2 && candImports === 0) {
    issues.push({
      code: "HEADER_STRIPPED",
      message: `Original had ${origImports} imports, candidate has 0. Module imports were wiped out.`,
    });
  }

  // 3. TOP-LEVEL EXPORT PRESERVATION — the real "public API didn't break" signal.
  // Extract the set of top-level exported names from both, compare.
  // An export present in the original but absent in the candidate = broke the API.
  const origExports = extractTopLevelExports(originalCode);
  const candExports = extractTopLevelExports(refactoredCode);
  // Set has no .filter — spread to array first
  const dropped = [...origExports].filter((e) => !candExports.has(e));
  if (dropped.length > 0) {
    issues.push({
      code: "SYMBOL_DROPPED",
      message: `Top-level export(s) dropped: ${dropped.join(", ")}. Public API must be preserved.`,
    });
  }

  // 4. TEST DELETION — in test files, count of test cases must not drop.
  const isTest = /test|spec/i.test(filePath);
  if (isTest) {
    const testRe = /(?:test\s*\(|it\s*\(|describe\s*\(|@pytest\.mark|def\s+test_|func\s+Test[A-Z]|\[Fact\]|\[Test\]|\[Theory\])/g;
    const origTests = (originalCode.match(testRe) ?? []).length;
    const candTests = (refactoredCode.match(testRe) ?? []).length;
    if (origTests >= 1 && candTests < origTests) {
      issues.push({
        code: "TEST_DELETION",
        message: `Original test file had ${origTests} tests, candidate has ${candTests}. Refactoring must never delete test cases.`,
      });
    }
  }

  // 5. LICENSE HEADER STRIPPING — copyright/SPDX in the first 2000 chars of
  // original but missing in candidate.
  const licenseRe = /(?:SPDX-License-Identifier:|Copyright\s+(?:\([cC]\)|©)|Licensed\s+under\s+the|Permission\s+is\s+hereby\s+granted)/i;
  if (licenseRe.test(originalCode.slice(0, 2000)) && !licenseRe.test(refactoredCode.slice(0, 2000))) {
    issues.push({
      code: "LICENSE_STRIPPED",
      message: "Original file contained a license/copyright header; candidate removed it. License headers must be preserved.",
    });
  }

  return { ok: issues.length === 0, issues };
}

/**
 * Extract the set of top-level exported names from a TS/JS source file.
 * Catches `export function X`, `export class X`, `export const X`,
 * `export interface X`, `export type X`, `export enum X`, `export default`.
 * "export default" is included as the literal string "default" only if it's a default export.
 */
function extractTopLevelExports(code: string): Set<string> {
  const exports = new Set<string>();
  const lines = code.split("\n");
  // Regex to capture named exports: export <kind> <name>
  const namedExportRe = /^export\s+(?:async\s+)?(?:function|class|const|let|var|interface|type|enum|abstract\s+class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/;
  // Regex to capture default exports: export default <name> OR export default
  const defaultExportRe = /^export\s+default\s+([A-Za-z_$][A-Za-z0-9_$]*)\b$/;
  const bareDefaultExportRe = /^export\s+default\b$/;
  // Regex to capture namespace exports: export { name1, name2 }
  const exportBraceRe = /^export\s*\{([^}]+)\}/;

  for (const line of lines) {
    const trimmed = line.trim();
    
    // Skip empty lines to prevent potential issues
    if (!trimmed) continue;
    
    // 1. Check for named exports
    let m = trimmed.match(namedExportRe);
    if (m && m[1]) {
      exports.add(m[1]);
      continue;
    }

    // 2. Check for default exports (named or bare)
    m = trimmed.match(defaultExportRe);
    if (m && m[1]) {
      exports.add(m[1]);
      continue;
    }
    m = trimmed.match(bareDefaultExportRe);
    if (m) {
      // Only add "default" if it's a bare default export, maintaining original intent for this edge case.
      exports.add("default");
      continue;
    }
    
    // 3. Check for namespace exports
    const braceMatch = trimmed.match(exportBraceRe);
    if (braceMatch && braceMatch[1]) {
      for (const name of braceMatch[1].split(",")) {
        const trimmedName = name.trim().split(/\s+as\s+/)[0];
        // Ensure the extracted name is a valid identifier and not empty
        if (trimmedName && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(trimmedName)) {
            exports.add(trimmedName);
        }
      }
    }
  }
  return exports;
}