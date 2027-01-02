// audit-6: visual-polish mode + API unprotection
/**
 * Self-Enhance Loop — the system enhances its OWN source code.
 *
 * Instead of fetching a remote repo, mutating, and pushing back, this loop:
 *   1. Scans its own pipeline source (src/lib/pipeline/) for .ts files
 *   2. For each file: reads it, LLM-refactors it, verifies with tsc --noEmit
 *   3. If it compiles: writes the refactored code LIVE (hot-reload picks it up)
 *   4. If it doesn't compile: reverts and records a postmortem
 *   5. After each successful enhancement: git add + commit + push (the proof)
 *
 * The GitHub push contains the CURRENT live state of the running system.
 * When you see a commit on GitHub, that's exactly what the server is running.
 */

import { readFileSync, writeFileSync, readdirSync, existsSync, rmSync, statSync, appendFileSync } from "fs";
import { execSync, execFileSync } from "child_process";
import { join, relative, resolve, basename, dirname } from "path";
import { createHash } from "crypto";
import { llmComplete, extractSummaryAndCode, llmCooldownMs } from "../llm/agent-llm";
import { conductLlmDebate } from "../llm/debate-llm";
import { renderGoalsBullets, renderGoalsTopicLine, maybeReviewGoals, requestGoalReview } from "./goal-engine";
import { postmortemStore } from "../postmortem/postmortem-store";
import { pushCurrentState, getLastBranchNumber, setLastBranchNumber, findLowestFreeBranchSlot, formatLoopBranch, validateCommitMessage, amendUuidHeadCommit, pruneOldLoopBranches } from "./push-target";
import {
  isOffline,
  isNetworkErrorText,
  noteNetworkFailure,
  noteNetworkSuccess,
  nextProbeDue,
  probeConnectivity,
  recordProbeResult,
  getNetStatus,
  type NetStatusSnapshot,
} from "./net-status";
import { db } from "@/lib/db";
import { generateTasks, claimNextTask } from "./self-task-generator";
import { executeTask, type TaskExecutionResult } from "./task-executor";
import { detectTruncation, stripComments, stripLiteralsAndComments } from "./code-analysis";
import {
  planSectionMutation,
  spliceSection,
  sectionReplacementWithinBudget,
  replacementLooksLikeWholeFile,
  planPrismaSectionMutation,
  splicePrismaSection,
  prismaReplacementLooksLikeWholeFile,
  WHOLE_FILE_MAX_BYTES,
  SECTION_MUTATION_MAX_FILE_BYTES,
  SECTION_MAX_BYTES,
  type SectionMutationPlan,
  type PrismaSectionPlan,
  type CodeSection,
} from "./section-mutation";
import { autoProphecyAfterCycle, recordSelfProphecy, adjudicateSelfProphecies } from "../oracle/oracle-auto";
import {
  TARGET_FILES,
  SCAN_SCOPES,
  SCHEMA_TARGET,
  getSaturationThreshold,
  relockCooldownMs,
  type FileSaturation,
  type SaturationMap,
  classifyGrowth,
} from "./saturation";
import { isProtectedPath } from "./protected-files";
// Durable banner-stats tier (.git/info/loop-stats.json, armed-state
// pattern): the in-memory stats reset on every worker boot while the
// self-model panel read the DB — two windows, one lying banner comment.
import { readLoopStats, writeLoopStats } from "./loop-stats";
// D1 (architecture context): built by prompt-context.ts now, not
// inline here. See prompt-context.ts for the assembly.
import {
  bootstrapSelfModel,
  orderTargetsByBandit,
  openSelfPrediction,
  resolveSelfPrediction,
  noteOutcome,
  classifyOutcome,
  shouldProactivelySkip,
  predictConfidence,
} from "./self-model";
import {
  recordLessonOutcome,
  maybeDistill,
  seedLessons,
  DISTILL_INTERVAL,
} from "./lesson-store";
import {
  captureAndPersistHealthSnapshot,
  HEALTH_SNAPSHOT_INTERVAL_CYCLES,
  getHealthTrendDigest,
} from "./health-metrics";
import {
  expireOldQuestions,
  poseQuestion,
  getLatestQuestionByText,
  getRecentAnsweredQuestions,
} from "./operator-questions";
// Operator mutation freeze — the "stop evolving, hold this state" lock.
// Checked at every mutation surface in this file (boot auto-start, cycle
// entry, the drain loop, both guarded live writes, the continuous loop)
// plus executeTask / pushCurrentState / executeMergeBack / applyTaskPlan
// in their own modules. See mutation-freeze.ts for the tier contract.
import {
  isMutationFrozen,
  mutationFreezeNotice,
} from "./mutation-freeze";
import { buildEnhanceContext } from "./prompt-context";
import { applySchemaMutation } from "./schema-gate";
import { hashProvenanceText, recordProvenanceEvent } from "./provenance-ledger";
import { PROJECT_ROOT } from "../core/paths";
import { recoverCrashedTestGate } from "../core/test-gate-journal";
// Atomic file writes (tmp + rename) — the guarded live write of a gated
// mutation must never leave a torn source file visible to Turbopack/git
// if the process dies mid-write (audit 2026-12-02).
import { atomicWriteFileSync } from "../core/atomic-file";
import { runTestsInSandbox, typecheckInSandbox } from "../core/sandbox-test";
import { lintRefactor } from "../core/gate-runner";
import { runChildAsync } from "../core/async-spawn";
// Audit 4 (P1/P2a/P3): shared, best-effort retention helpers for the
// loop's grow-only DB tables. Fire-and-forget at the cycle end; a prune
// failure never fails the cycle (the row was already written; pruning
// is housekeeping). See retention.ts for the per-helper contracts.
import {
  pruneResolvedPostmortems,
  pruneHighAttemptPostmortems,
  pruneTerminalSelfTasks,
  pruneOldLessons,
  pruneProphecies,
  pruneCodebaseHealth,
  pruneProvenanceHighVolumeEvents,
  pruneOperatorQuestions,
  reapStaleSelfTasks,
  pruneAutonomousCycles,
} from "./retention";
/**
 * STAGING BOUNDARY (operator directive 2026-12-10 — commit-sweep audit):
 * the loop's own bookkeeping that a mutation commit MAY carry alongside
 * the mutated file. Everything else (operator edits, agent fixes, docs)
 * stays unstaged — `git add -A` repeatedly swept those into
 * "Self-enhancement" commits (d58f0cf0, 5db7117a, 627cb38d), destroying
 * provenance: a mutation revert would have reverted an operator fix.
 * Passed as pushCurrentState's stagePaths alongside the mutated file.
 */
const LOOP_STATE_STAGE_PATHS = [
  "postmortems", // the loop's failure records (secret-gate scans them)
  "memory/lessons.md", // the lesson-table mirror (D6)
  "gemini-queue.jsonl", // the prefetch seam (gemini-prefetch.yml contract)
  "cache/gemini", // the prefetch answer cache
];
// ── Compounding-intelligence v2 (D1-D8). The integrity-chain modules
// (lapse-detector, meta-params, meta-tuner, mutation-corpus,
// lessons-markdown, red-team/*) are PROTECTED — see protected-files.ts.
// dreamer + reflection stay advisory/mutable: their outputs pass
// through the existing gates.
import { recordLessonLapse } from "./lapse-detector";
import { maybeReflectAfterFailure } from "./reflection";
import {
  classifyGateOutcome,
  recordMutationAttempt,
  firstMeaningfulLine,
} from "./mutation-corpus";
import { maybeDream, getRatchetDraft } from "./dreamer";
import { noteAttemptOutcome, maybeMetaTune } from "./meta-tuner";
import { seedMetaParams } from "./meta-params";
import { getIdeaTemperature } from "./temperature";
import { pickProposalFraming, FRAMING_INSTRUCTION, framingLabel, type ProposalFraming } from "./proposal-modes";
import { runTestAttacker, ATTACKER_INTERVAL } from "../red-team/test-attacker";
import { runGateIntegrityProbes, PROBE_INTERVAL } from "../red-team/gate-integrity-probe";
import { runGuardDrills } from "../red-team/guard-drill";
// Audit 3 (F1): safe-mode was raised by red-team/probes/duress but NEVER
// checked by this loop — the flag halted only the (disabled) remote-repo
// runtime while the self-mutation path kept writing and pushing through
// the exact condition the flag was raised for. Static import is safe:
// core/duress imports push-target, never this module.
import { isSafeMode, reconcileSafeModeWithDb } from "../core/duress";
// Dead-man's switch — the 24h auto-pause gate. If the operator hasn't
// touched the system (no [START]/[STOP]/config PATCH) in 24h, the boot
// auto-start is refused even when the armed-state file says armed:true.
// This stops a runaway loop from quietly burning API quota for days while
// the operator is away. Pure leaf (fs + path), no circulars.
import { isDeadMansTripped } from "./operator-touch";
// Operator armed-intent tier for THIS loop (.git/info/loop-self-enhance-
// armed.json). Pure leaf (fs + path), no circulars — safe to load from
// the constructor. See self-enhance-armed-state.ts for why the boot
// auto-start reads from disk: the in-memory `continuous` flag resets on
// every process recycle, so an operator who armed the loop would find it
// dead after a dev-server reload without this persistence tier.
import {
  readSelfEnhanceArmedState,
  type SelfEnhanceArmedState,
} from "./self-enhance-armed-state";
// Audit 3 (F10): serialize live-tree writes against chat-task's
// applyTaskPlan — two independent writers previously raced (its rollback
// could silently revert a gated, already-pushed enhancement).
import { withTreeLock } from "../core/tree-lock";

/** D4 (corpus): 16-hex sha of a source string — compact provenance for
 *  "what did the file look like when this was attempted". */
function sha16(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 16);
}

/** Human duration for auto-relock log lines: 5m / 40m / 6h 24m / 24h+.
 *  Local + pure (no DB, no state). */
function formatDuration(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  const totalMin = Math.round(ms / 60_000);
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

// ── MASTER-PIN TIER — REMOVED (operator, 2026-11-26) ─────────────────
// The old two-tier PIN scheme (a separate operator PIN + master PIN plus
// a wipe-proof persistence file + boot re-hydration + a [STOP] deletion
// hook + a worker mirror of all of it) was retired as pure complexity: it
// was self-documented as "protects nothing the operator PIN doesn't
// already protect" and as
// "pure operator convenience". The saturated-file unlock is now PINless
// (low-stakes: every write still passes the full gate chain; the churn
// control is the escalating auto-relock backoff, see saturation.ts), and
// the ONE PIN that remains guards the dangerous-direction transition —
// unfreezing the mutation freeze (freeze needs no PIN; unfreeze proves
// operator presence). No bypass mode, no session state, no persistence
// tier. If a stale .git/info/loop-master-unlocked.json from an older run
// is ever found on disk it is inert — nothing reads it anymore.

/**
 * Find test files that cover the given source file.
 *
 * Coverage detection (external audit, finding 4). The old version only
 * scanned the source file's OWN directory and matched the literal string
 * `from "./base"` — so a test importing via `../dir/base`, a subdirectory
 * (`./sub/base`), or the `@/` alias was invisible to the test gate, which
 * then reported "no tests for this file" and passed the mutation with
 * zero behavioral coverage.
 *
 * Now: walk the whole src/ tree for *.test.ts(x) files and resolve their
 * ACTUAL import specifiers against the test file's location:
 *   - relative (`./x`, `../x`) → resolved against the test file's dir
 *   - alias (`@/x`)           → resolved against <root>/src/x (tsconfig paths)
 *   - `.js`/`.mjs` specifiers → also tried as `.ts`/`.tsx` (ESM convention
 *     of importing the emitted extension)
 * A test file counts as covering the source iff any resolved specifier
 * equals the source's absolute path. Synchronous and cheap — the walk is
 * a few hundred stat calls and test files are rare.
 *
 * This is the test-gate infrastructure for Direction 4 (tests as the gate).
 */
function findTestFilesFor(sourceFilePath: string): string[] {
  const dir = dirname(sourceFilePath);
  const ext = sourceFilePath.endsWith(".tsx") ? ".tsx" : ".ts";
  const base = basename(sourceFilePath, ext);
  const testFiles: string[] = [];

  // 1. Co-located test file: foo.ts -> foo.test.ts, foo.tsx -> foo.test.tsx
  //    (fast path — the ratchet writes these, so this is the common case)
  const coLocated = join(dir, `${base}.test${ext}`);
  if (existsSync(coLocated)) testFiles.push(coLocated);

  // 2. Whole-tree scan: any *.test.ts(x) under src/ whose imports resolve
  //    to this source file.
  const srcRoot = join(PROJECT_ROOT, "src");
  const candidates: string[] = [];
  const walk = (d: string) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return; // unreadable dir — skip
    }
    for (const entry of entries) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".test.ts") || entry.name.endsWith(".test.tsx")) candidates.push(full);
    }
  };
  walk(srcRoot);

  for (const testPath of candidates) {
    if (testPath === coLocated) continue; // already added
    let testContent: string;
    try {
      testContent = readFileSync(testPath, "utf-8");
    } catch {
      continue; // unreadable — skip
    }
    if (testImportsSource(testContent, testPath, sourceFilePath)) {
      testFiles.push(testPath);
    }
  }

  return testFiles;
}

/** Does this test file's import graph reference the source file? Resolves
 *  static `from "..."` specifiers and dynamic `import("...")` calls. */
function testImportsSource(testContent: string, testPath: string, sourceFilePath: string): boolean {
  const specs = new Set<string>();
  const fromRe = /\bfrom\s+["']([^"']+)["']/g;
  const dynRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = fromRe.exec(testContent)) !== null) specs.add(m[1]);
  while ((m = dynRe.exec(testContent)) !== null) specs.add(m[1]);

  for (const spec of specs) {
    // Resolve this specifier to the set of absolute paths it could mean.
    const targets: string[] = [];
    if (spec.startsWith(".")) {
      targets.push(resolve(dirname(testPath), spec));
    } else if (spec.startsWith("@/")) {
      // tsconfig paths: "@/*" -> "./src/*"
      targets.push(join(PROJECT_ROOT, "src", spec.slice(2)));
    } else {
      continue; // bare package specifier — never a project source file
    }
    // ESM convention: specifiers may name the EMITTED extension (.js) while
    // the source is .ts/.tsx. Try the literal resolution first, then the
    // extension-swapped variants.
    const variants = [...targets];
    for (const t of targets) {
      if (t.endsWith(".js")) {
        variants.push(t.slice(0, -3) + ".ts", t.slice(0, -3) + ".tsx");
      } else if (!/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(t)) {
        // Extensionless specifier (bundler-style): try both TS extensions.
        variants.push(t + ".ts", t + ".tsx");
      }
    }
    if (variants.some((v) => v === sourceFilePath)) return true;
  }
  return false;
}

/**
 * System prompt for the test-writer (the ratchet).
 *
 * Characterization tests PIN the module's current observable behavior. Once
 * written, the test gate runs them on every future refactor of the module —
 * a refactor that changes pinned behavior is rejected. Each pass either adds
 * pins (tightening the contract) or refactors within them. That is the
 * ratchet: behavior gets increasingly locked while implementation gets
 * increasingly clean.
 */

/**
 * Extract the actual exported symbols from a TypeScript source string.
 * Used by the ratchet to inject the REAL export list into the test-writer
 * prompt, killing the #1 failure mode: the LLM hallucinating export names
 * that don't exist in the module (e.g. inventing `extractTopLevelExports`
 * when the file has `extractTopLevelFunctions`, or `SECURITY_THRESHOLD` when
 * the file has `SECURITY_LIMIT`). With the real list in the prompt, the LLM
 * is told "import ONLY these names" and the SyntaxError-on-import failures
 * stop.
 *
 * Regex-based (not a full AST) — fast, no dependency, good enough for a
 * prompt HINT. Strips comments + string/template literals first so the
 * regexes don't match inside them. Misses destructuring exports
 * (`export const { a, b } = obj`) and wildcard re-exports (`export * from`)
 * — both are rare in this codebase and the LLM seeing 90% of the real list
 * is enough to stop the hallucination pattern.
 *
 * Returns the export names + a "kind" label per name (function, class,
 * const, interface, type, enum, value, default). Kinds matter because:
 *   - interface/type exports are TYPE-ONLY — the prompt tells the LLM to
 *     `import type` them, never as runtime values (avoids "imported as a
 *     value but is a type" typecheck errors).
 *   - default exports need `import X from './base'` (no braces).
 */
export function extractExports(source: string): { names: string[]; kinds: Record<string, string> } {
  const names: string[] = [];
  const kinds: Record<string, string> = {};
  const seen = new Set<string>();
  const add = (name: string, kind: string) => {
    if (name && !seen.has(name)) {
      seen.add(name);
      names.push(name);
      kinds[name] = kind;
    }
  };

  // Mask comments, string/template literals AND regex literals with the real
  // TypeScript scanner (code-analysis.ts). The previous order-sensitive regex
  // chain stripped comments BEFORE strings, so the `//` in a URL string
  // literal ate the rest of its line and the string regex then paired quotes
  // across lines — swallowing real export declarations (audit 2: for
  // sanitizer.ts, `sanitizeAndGovern` went missing from this list, which the
  // test-writer prompt calls "EXACTLY these symbols").
  const stripped = stripLiteralsAndComments(source);

  let m: RegExpExecArray | null;
  // export [async] function foo
  const funcRe = /export\s+(?:async\s+)?function\s*(?:\*)?\s+(\w+)/g;
  while ((m = funcRe.exec(stripped))) add(m[1], "function");
  // export class Foo
  const classRe = /export\s+class\s+(\w+)/g;
  while ((m = classRe.exec(stripped))) add(m[1], "class");
  // export const foo / export let foo
  const constRe = /export\s+(?:const|let)\s+(\w+)/g;
  while ((m = constRe.exec(stripped))) add(m[1], "const");
  // export interface Foo
  const ifaceRe = /export\s+interface\s+(\w+)/g;
  while ((m = ifaceRe.exec(stripped))) add(m[1], "interface");
  // export type Foo
  const typeRe = /export\s+type\s+(\w+)/g;
  while ((m = typeRe.exec(stripped))) add(m[1], "type");
  // export enum Foo
  const enumRe = /export\s+enum\s+(\w+)/g;
  while ((m = enumRe.exec(stripped))) add(m[1], "enum");
  // export { foo, bar as baz, qux } — re-exports. Use the ALIAS (baz), not the
  // local name (bar), since that's what the importing test will use.
  const reexportRe = /export\s*\{([^}]+)\}/g;
  while ((m = reexportRe.exec(stripped))) {
    const list = m[1].split(",").map((s) => s.trim()).filter(Boolean);
    for (const item of list) {
      const asMatch = item.match(/^(\w+)\s+as\s+(\w+)$/);
      const name = asMatch ? asMatch[2] : item.split(/\s+as\s+/)[0].trim();
      if (/^\w+$/.test(name)) add(name, "value");
    }
  }
  // export default — note it separately; tests import it without braces.
  if (/export\s+default\b/.test(stripped)) add("__default", "default");

  return { names, kinds };
}

/** Format the export list for injection into the ratchet prompt. Returns a
 *  human-readable bulleted list like:
 *    - foo (function)
 *    - Bar (class)
 *    - baz (const)
 *    - Qux (interface — import type)
 *    - default (import without braces)
 *  Returns "" if the module has no exports (the prompt then says "no
 *  exports — write only smoke tests that import the module doesn't crash"). */
function formatExportList(exps: { names: string[]; kinds: Record<string, string> }): string {
  if (exps.names.length === 0) return "(none — this module has no named exports)";
  return exps.names
    .map((n) => {
      const k = exps.kinds[n];
      if (k === "default") return `- default (import WITHOUT braces: \`import X from "./base"\`)`;
      if (k === "interface" || k === "type")
        return `- ${n} (${k} — TYPE-ONLY: use \`import type { ${n} }\`)`;
      return `- ${n} (${k})`;
    })
    .join("\n");
}

const TEST_WRITER_SYSTEM = `You are a test engineer writing characterization tests for a TypeScript module inside an autonomous self-improvement pipeline. The tests you write become a PERMANENT behavioral contract: future refactors of this module will be REJECTED if they break your tests.

Your job: write bun:test tests that PIN the module's CURRENT observable behavior.

Rules:
- Import { describe, test, expect } from "bun:test"
- Import the module under test using a relative path (e.g. from "./moduleName")
- The user prompt will give you the EXACT list of exports this module provides. Import ONLY those names — do NOT invent exports. If the prompt says the module exports \`foo\` and \`Bar\`, you may import \`foo\` and \`Bar\` and NOTHING ELSE from this module. Inventing export names like \`extractTopLevelExports\` when the real export is \`extractTopLevelFunctions\` causes a SyntaxError at import time and rejects your test.
- For interface and type exports, use \`import type { X }\` — they are TYPE-ONLY and cannot be imported as runtime values.
- For default exports, use \`import X from "./base"\` (no braces).
- Test the EXPORTED functions/classes with realistic inputs, including edge cases (empty strings, boundary numbers, null/undefined only where the signature allows them)
- Assert CONCRETE expected values derived from reading the implementation — compute the expected output yourself from the logic, do not call the function to obtain it
- EVERY test() callback MUST contain at least one expect() call. A test with no assertions is rejected. Do not write skeleton tests like \`test('does X', () => {})\` — always assert.
- LINT HYGIENE: the file must be ESLint-clean under this project's config. Import ONLY names the tests actually use; if a variable, parameter, or catch binding is intentionally unused, prefix it with \`_\` (e.g. \`catch (_e)\`, \`function f(_keyword: string)\`). Never declare a mock/scaffold variable a test never references — either use it or omit it. Do not use \`any\` — use \`unknown\` and narrow.
- NO tautological tests: never expect(f(x)).toBe(f(x)), never expect(x).toBe(x), never assertions that always pass
- Do NOT re-implement the module's logic inside the test to compute the expected value
- If an export's behavior depends on external state (DB, network, filesystem, env), test only the pure logic; skip integration-heavy paths
- Write 3-8 focused tests inside one describe block
- Do not test implementation details that refactoring may legitimately change; test observable outputs

Worked example (the pattern to follow):
Given a source file \`./add.ts\`:
\`\`\`typescript
export function add(a: number, b: number): number { return a + b; }
export const ZERO = 0;
export interface AddResult { sum: number; }
\`\`\`
The prompt would tell you: "exports: - add (function), - ZERO (const), - AddResult (interface — TYPE-ONLY)".
A CORRECT test:
\`\`\`typescript
import { describe, test, expect } from "bun:test";
import { add, ZERO, type AddResult } from "./add";

describe("add", () => {
  test("returns the sum of two positive numbers", () => {
    expect(add(2, 3)).toBe(5);  // computed from the implementation: 2+3=5
  });
  test("returns ZERO when both inputs are 0", () => {
    expect(add(ZERO, ZERO)).toBe(0);
  });
});
\`\`\`
A WRONG test (do NOT do this):
\`\`\`typescript
import { add, extractSum } from "./add";  // WRONG: extractSum does not exist
describe("add", () => {
  test("adds numbers", () => {});  // WRONG: no expect()
  test("adds", () => { expect(add(2, 3)).toBe(7); });  // WRONG: 2+3 is 5, not 7
});
\`\`\`

OUTPUT FORMAT (mandatory):
- First, a SHORT summary starting with "## Changes" listing which behaviors you pinned.
- Then the complete test file in a single fenced \`\`\`typescript block.`;

// Files the system should NOT modify (would break the loop itself).
// Imported from protected-files.ts — the SINGLE shared set (audit 2: the
// loop's set and the task-generator's set had drifted apart). Re-exported
// so the /api/self-enhance/files route keeps reporting the real set.
export { PROTECTED_FILES } from "./protected-files";
// PROTECTED_FILES is no longer referenced directly here — the ratchet guard
// and the scan both use the shared isProtectedPath predicate (which layers
// the exact set + prefixes + the operator's unrestricted-files toggle).

export interface SelfEnhanceResult {
  filePath: string;
  enhanced: boolean;
  reason: string;
  oldBytes: number;
  newBytes: number;
  diffBytes: number;
  llmUsed: boolean;
  llmLatencyMs: number;
  compiled: boolean;
  pushed: boolean;
  commitSha?: string;
  /** How many test files the test gate actually EXECUTED for this mutation.
   *  0 means the mutation went live verified by static gates + debate only —
   *  recorded here (and in the commit message) so no audit trail can mistake
   *  "passed the gates" for "behavior was tested" (external audit, finding 2).
   *  Absent on paths that never reached the test gate (LLM failure, debate
   *  rejection, etc.). */
  testFilesRun?: number;
}

// ── Audit 4 retention throttle counters ──────────────────────────────
// Module-level (process-wide) counters for the fire-and-forget prunes
// wired into the cycle end. P1 + P2a use the cycle-number modulo (a
// state-free throttle matching mutation-corpus.ts:130); P3 (lessons)
// uses a distill-attempt counter because the prune cadence is "every
// 10th distill", and a distill fires every DISTILL_INTERVAL cycles — so
// every 10th distill ≈ every 100 cycles, but the counter makes the
// cadence robust to a meta-tuned DISTILL_INTERVAL (D8).
//
// The counter is incremented ONLY when a distill actually runs (when
// cycleNow > 0 && cycleNow % DISTILL_INTERVAL === 0), so a stop-then-
// restart that re-enters the distill cycle doesn't double-count. It
// resets to 0 on process restart (acceptable — the lesson prune is
// housekeeping; missing one prune on restart just delays the next one
// by 10 distills).
let distillAttemptCount = 0;
// Operator answers already acknowledged by the cycle-tail consumption
// pass (audit 2026-12-02). Process-local: a worker restart re-acknowledges
// the last 24h of answers once — harmless duplication, no schema change.
const consumedAnswerIds = new Set<string>();

class SelfEnhanceLoop {
  private running = false;
  private continuous = false;
  private currentFile: string | null = null;
  /** Wall-clock start of the in-flight cycle — lets the continuous-loop
   *  error path record an honest startedAt for error-cycle rows. */
  private inFlightCycleStartedAt: Date | null = null;
  // Per-enhancement branch: when set, ALL gitPush calls in this enhanceFile
  // (test pin + enhancement) push to this branch instead of the configured
  // seed branch. Computed at enhanceFile start from lastBranchNumber + 1.
  // Cleared at enhanceFile end (success or fail). The counter is bumped in
  // the DB only after the enhancement push succeeds — failed attempts don't
  // consume a branch number.
  private currentCycleBranch: string | null = null;
  // Fix B: count consecutive cycles where every file was deferred due to the
  // shared LLM rate-limit gate. After 3 such cycles, log a loud "LLM quota
  // exhausted" message so the user knows the loop is alive but blocked (not
  // hung, not crashed — just waiting for the gate to open). The loop does NOT
  // auto-stop: when the gate clears, it resumes automatically. Reset on any
  // file that actually attempts an LLM call (success or non-cooldown failure).
  private consecutiveCooldownCycles = 0;
  private quotaExhaustedLogged = false;
  // OFFLINE MODE (10-day endurance test — net-status.ts): throttle for
  // the idle-cycle log so a multi-hour outage doesn't spam one line per
  // ~5s cycle. The offline state itself lives in the process-global net
  // tracker; this field only paces ITS log lines.
  private lastOfflineIdleLogAt = 0;
  // Run-token (generation counter). Incremented by stop(). Each runCycle /
  // enhanceFile captures the value at start; if it changes mid-run (because
  // the user stopped and possibly started again), the in-flight work breaks
  // out of its for-loop / returns early instead of running to completion
  // against a stale `running` flag. This is the fix for the stop-then-start
  // race: previously stop() set running=false, which (a) didn't break the
  // for-loop in runCycle (it kept iterating files for ~6min), and (b) defeated
  // the `if (this.running) return` guard so a new start could spawn a second
  // concurrent cycle sharing currentCycleBranch / currentFile.
  private runId = 0;
  // LESSON FEEDBACK channel: the ids of the lessons injected into the
  // CURRENT enhanceFile's prompt. Set at prompt-build time, consumed by
  // runCycle right after the verdict lands (pass → helped, fail →
  // hindered; fail-matching-lesson → lapse, D1). The loop is strictly
  // serial (one file at a time), so an instance field is a safe
  // hand-off. Cleared at the top of every enhanceFile so a stale list
  // can never feed back twice.
  private lastLessonIds: string[] = [];
  // SELF-MODEL (audit 7): the mode of the CURRENT enhanceFile call, so the
  // post-verdict noteOutcome + resolveSelfPrediction calls feed the
  // calibration curve with the right per-mode stats. Set at the top of
  // enhanceFile; consumed by runCycle after the verdict. Serial loop ⇒
  // instance field is a safe hand-off (same contract as lastLessonIds).
  private lastAttemptMode: "refactor" | "visual-polish" = "refactor";
  // D4 (corpus): per-attempt provenance scratch, same hand-off pattern
  // as lastLessonIds. Set inside enhanceFile/enhanceSchema at the
  // points where the originals/proposals/summaries are in scope;
  // consumed by runCycle's corpus writer after the verdict.
  private lastAttemptInfo: {
    originalSha: string;
    mutatedSha: string | null;
    transformSummary: string | null;
    branchNumber: number | null;
  } = { originalSha: "", mutatedSha: null, transformSummary: null, branchNumber: null };
  // Ratchet: per-file test-writing attempt tracking. After 2 failed attempts
  // (bad tests, untestable module, LLM trouble), stop retrying — but forget
  // failures older than 30 minutes, so an intermittent 429 window doesn't
  // permanently skip a module for the rest of the server's life.
  private testWriteAttempts = new Map<string, { attempts: number; at: number }>();
  // Per-file saturation state (phase 1: lockout-on-stable). Keyed by
  // repo-relative path. A file is LOCKED OUT after SATURATION_THRESHOLD
  // consecutive no-growth cycles. Locked files are skipped by runCycle —
  // no LLM calls, no quota burn. The user unlocks via the UI (or a server
  // restart resets everything, which is a natural "new pass" boundary).
  private saturation = new Map<string, FileSaturation>();
  private stats = {
    totalScanned: 0,
    totalEnhanced: 0,
    totalReverted: 0,
    totalPushed: 0,
    testsWritten: 0,
    cyclesCompleted: 0,
    tasksGenerated: 0,
    lastEnhancementAt: null as string | null,
  };
  /** Cached snapshot of the last retention-drain result, exposed via
   *  getBranchRetention() so /api/self-enhance/status can surface the
   *  TRUE live branch count, the lifetime tally, and the next reclaim
   *  slot — the three numbers an operator needs to not misread the
   *  branch state.
   *
   *  WHY THIS EXISTS (since branch-number reclaim): `lastBranchNumber`
   *  (the DB field) is now a MONOTONIC LIFETIME TALLY (~1011+), NOT a
   *  branch count. The actual branch NAMES come from
   *  `findLowestFreeBranchSlot()` and stay bounded ~1-100. An operator
   *  reading "loop-1011" used to — wrongly — infer ~1000 live branches.
   *  This field carries the honest trio: live count, max number alive,
   *  and the next slot the loop will target. Updated only when
   *  pruneOldLoopBranches actually ran (pr.ran); null before the first
   *  drain or after a process boot (refreshes on the next push). */
  private lastBranchRetention: {
    liveBranches: number;
    maxNumber: number;
    keep: number;
    keepFloor: number;
    /** The lowest free slot the next mutation will target (from the
     *  post-prune survivor set). Bounded ~1-100 with reclaim active. */
    lowestFreeSlot: number;
    at: string;
  } | null = null;
  // Durable-stats hydration gate (see hydrateStats). Created in the
  // constructor; awaited at the top of runCycle so the FIRST cycle after
  // a boot waits for the persisted counters (or the one-time DB seed)
  // before doing anything that could persist stats of its own. Without
  // the gate, a fast first cycle could write zeros over a seed mid-flight.
  // Exposed via whenStatsReady() so the status endpoints can await it
  // too — without that, the first poll after a boot returns
  // cyclesCompleted:0 (the pre-hydration default) while the self-model
  // (which reads the durable corpus directly) already has historical
  // attempts, producing a "cycles:0 vs attempts:29" mismatch in the UI.
  private statsReady: Promise<void> = Promise.resolve();
  // Skip-probe cadence counter: every SKIP_PROBE_INTERVALth proactive
  // skip spends the LLM call anyway to score the skipper's claim.
  private skipProbeCounter = 0;
  private logs: Array<{
    timestamp: string;
    message: string;
    type: "info" | "success" | "warn" | "error";
  }> = [];

  constructor() {
    // ── DURABLE STATS HYDRATION ─────────────────────────────────
    // Hydrate the banner counters from .git/info/loop-stats.json (or
    // seed once from the DB on the first boot of this module). Fire-
    // and-forget here; runCycle awaits the gate before any cycle work.
    this.statsReady = this.hydrateStats();

    // ── ZOMBIE-TASK SWEEP ─────────────────────────────────────────────
    // A fresh process cannot have a legitimate in_progress SelfTask —
    // any row in that state was abandoned by a previous process death
    // (segfault / OOM kill mid-gate-chain). claimNextTask only claims
    // pending, generateTasks treats in_progress as already-queued, and
    // pruneTerminalSelfTasks only prunes terminal rows — without this
    // sweep the zombies leaked forever and distorted the queue counts.
    // Fire-and-forget: the table may not exist until first migration.
    void db.selfTask
      .updateMany({ where: { status: "in_progress" }, data: { status: "pending" } })
      .catch(() => {
        /* table missing — dormant, same as the seed calls */
      });

    // ── HOT-SWAP STATE CONTINUITY — REMOVED (cripple-check F3) ──────
    // The constructor used to consume a hot-swap snapshot here (audit 3,
    // B4/B11): the server's hotSwapPipeline stashed the loop's state on
    // globalThis before a swap, and the first post-swap instance restored
    // it (stats, saturation lockouts, cooldown streak) and resumed if the
    // old instance was continuous. After the worker split this can never
    // happen: the server no longer hosts the loop (so no snapshot is ever
    // stashed — SELF_SNAPSHOT_SLOT machinery deleted from hot-swap.ts),
    // and the worker's own pin (__selfEnhanceLoop) is set once at worker
    // boot and never cleared, so no new instance is ever constructed
    // mid-life. The consume/restore block was dead code that a future
    // refactor could mistake for a live seam. State continuity across
    // worker reboots is the armed-tier contract (boot auto-start), not a
    // snapshot restore.

    // ── SELF-MODEL BOOTSTRAP (audit 7 — the cognitive core) ──────────
    // One-time: aggregate the MutationCorpus audit trail (every attempt
    // the loop has ever recorded — 400+ rows on a mature system) into
    // per-file SelfModelFile rows, then apply archaeology stability
    // priors. After this, the loop's file selection is DATA-DRIVEN (UCB1
    // bandit) instead of tree-order, and every attempt opens a self-
    // prediction that builds a real calibration curve. No-ops if the
    // model already has rows (restart-safe). Best-effort — a missing
    // table or DB error degrades to neutral defaults (the bandit
    // returns the incoming tree order).
    void bootstrapSelfModel().catch(() => {
      /* table missing or DB unavailable — bandit degrades to tree order */
    });

    // ── HOST-INJECTED UUID-COMMIT DETECTOR (commit-archaeology defense) ──
    // A bare-UUID commit message landed on `main` (commit e5d2b7a, message
    // "dc951e0f-8247-4972-be3f-17ca5c301b75"). Investigation concluded the
    // commit was created by the host restore orchestrator that rehydrates
    // the project directory from a snapshot on machine restart — OUTSIDE
    // LOOP's commit path. LOOP cannot prevent it (the orchestrator runs
    // before LOOP boots); the two-layer defense is:
    //   (1) Internal guard — pushCurrentState calls validateCommitMessage
    //       before every `git add -A` and aborts with `pushed: false` if
    //       the message is empty or a bare UUID. This guarantees LOOP
    //       itself never produces one.
    //   (2) This startup detector — runs ONCE at boot, reads HEAD's commit
    //       message via `git log -1 --format=%B`, and `console.warn`s if
    //       the latest commit looks host-injected (empty first line or a
    //       bare UUID). It does NOT block boot — the commit is already on
    //       disk by the time LOOP runs; blocking would brick the loop on a
    //       restore. The warn makes the host-injection event visible in
    //       dev.log and signals an operator that commit-archaeology on
    //       that SHA will be a dead-end (UUIDs are unsearchable, break
    //       the message-prefix convention, and make
    //       commit-archaeology.ts return a UUID where intent was expected).
    // See postmortems/self/main/system:commit-message-guard.json for the
    // full finding. Best-effort: a git failure here never blocks the loop.
    try {
      const headMessage = execSync("git log -1 --format=%B", {
        cwd: PROJECT_ROOT,
        encoding: "utf-8",
        timeout: 5000,
        stdio: "pipe",
      });
      const rejectReason = validateCommitMessage(headMessage);
      if (rejectReason) {
        const headSha = execSync("git log -1 --format=%H", {
          cwd: PROJECT_ROOT,
          encoding: "utf-8",
          timeout: 5000,
          stdio: "pipe",
        }).trim();
        console.warn(
          `[SELF-ENHANCE] HOST-INJECTED COMMIT DETECTED at boot: HEAD is ${headSha.slice(0, 7)} ` +
          `with a bare-UUID / empty commit message. ${rejectReason} ` +
          `This commit was likely created by the host restore orchestrator (machine restart), not by LOOP. ` +
          `Boot continues — see postmortems/self/main/system:commit-message-guard.json for the full finding.`
        );

        // ── AUTO-AMEND (host-injected commit recovery) ────────────────
        // If HEAD is still local-only (not pushed), amend its message to a
        // real, searchable description so git history stays archaeologisable.
        // amendUuidHeadCommit refuses if HEAD is on origin (would rewrite
        // pushed history — red-team-flagged), if anything is staged (would
        // silently bundle it in), or if the new message itself fails the
        // guard. Best-effort — a refusal never blocks boot; the warn above
        // already made the host-injection visible.
        const amend = amendUuidHeadCommit();
        if (amend.amended) {
          console.warn(
            `[SELF-ENHANCE] AUTO-AMEND recovered HEAD message: ` +
            `${amend.oldSha?.slice(0, 7)} → ${amend.newSha?.slice(0, 7)} ` +
            `(bare-UUID replaced with "restore: amend bare-UUID host-injected commit (loop boot auto-recovery)"). ` +
            `The amended commit carries a real message on the next push. `
          );
        } else if (amend.attempted && amend.reason) {
          console.warn(
            `[SELF-ENHANCE] AUTO-AMEND refused: ${amend.reason} ` +
            `The UUID commit stays as-is in git history. `
          );
        }
      }
    } catch {
      /* git unavailable or no commits yet (fresh repo) — non-fatal, no warn */
    }

    // ── BOOT AUTO-START (armed-intent tier) ─────────────────────────────
    // The operator's "this loop should be running" intent lives in
    // .git/info/loop-self-enhance-armed.json so it survives process
    // restarts (dev-server reload, crash, sandbox reboot). On boot, if
    // the disk says armed:true, the fresh process re-arms the loop — the
    // operator pressed [START] or [SAVE · VERIFY · REBOOT] once, and the
    // loop keeps running on its own after every subsequent recycle.
    // [STOP] clears the intent (sticky — nothing auto-starts again).
    //
    // Same multi-instance guard pattern as the autonomous loop's auto-arm
    // (loop-runtime.ts AUTO_ARM_FLAG): a globalThis flag ensures only ONE
    // auto-start fires per process boot, no matter how many transient
    // Turbopack instances are created during a hot-swap. The pin-check
    // (g.__selfEnhanceLoop === this) inside the timer ensures only the
    // instance that actually won the singleton pin starts the loop.
    try {
      const AUTO_START_FLAG = "__selfEnhanceAutoStartFired";
      const g = globalThis as unknown as {
        [AUTO_START_FLAG]?: boolean;
        __selfEnhanceLoop?: SelfEnhanceLoop;
      };
      if (!g[AUTO_START_FLAG]) {
        g[AUTO_START_FLAG] = true;
        let disk: SelfEnhanceArmedState | null = null;
        try {
          disk = readSelfEnhanceArmedState();
        } catch {
          disk = null; // fail-closed: unreadable ≠ armed
        }
        if (disk && disk.armed) {
          // Respect the operator's mutation freeze FIRST: the armed tier
          // says "run" but the operator locked the system in its current
          // state. Auto-starting would only produce refused cycles (the
          // runCycle freeze check below), so skip the start and say why —
          // an honest log instead of a wedge of refused-cycle spam.
          if (isMutationFrozen()) {
            this.log(
              `${mutationFreezeNotice()} Armed state (armed at ${disk.at} by ${disk.by}) is respected but the loop is NOT auto-started while frozen.`,
              "warn"
            );
          } else if (isSafeMode()) {
            // Respect safe-mode: if it's raised at boot (duress / red-team
            // bypass / gate-integrity failure), do NOT auto-start. The
            // runCycle's own safe-mode check would refuse the first cycle
            // anyway, but skipping the start keeps the log honest ("SAFE-
            // MODE active — not auto-starting") instead of a silent refusal.
            this.log(
              `SAFE-MODE active at boot — self-enhance loop NOT auto-started despite armed state (armed at ${disk.at} by ${disk.by}). Clear safe-mode then press [START].`,
              "error"
            );
          } else if (isDeadMansTripped()) {
            // Dead-man's switch tripped: the operator hasn't touched the
            // system in 24h. The armed state says "run" but the operator
            // isn't present — refuse the auto-start so the loop doesn't
            // burn quota unattended. The operator must press [START] to
            // re-arm (which also refreshes the dead-man's switch).
            this.log(
              `DEAD-MAN'S SWITCH tripped — last operator touch was >24h ago. The armed state (armed at ${disk.at} by ${disk.by}) is respected but the loop is NOT auto-started. Press [START] to re-arm and refresh the switch.`,
              "warn"
            );
          } else {
            // 2s delay mirrors the autonomous loop's auto-arm timer: lets
            // the module graph settle and the Z.AI cortex warm up before
            // the first cycle's ratchet fires its first llmComplete.
            setTimeout(() => {
              const g2 = globalThis as unknown as { __selfEnhanceLoop?: SelfEnhanceLoop };
              if (g2.__selfEnhanceLoop !== this) return; // a different instance won the pin
              if (this.continuous) return; // already running (e.g. hot-swap resume fired first)
              this.log(
                `PERSISTED ARMED STATE (armed at ${disk!.at} by ${disk!.by}) — auto-starting on boot. It runs whenever the quota gate is open; [STOP] clears the intent.`,
                "success"
              );
              void this.runContinuous().catch((err) => {
                this.log(
                  `Boot auto-start crashed: ${(err as Error).message}`,
                  "error"
                );
              });
            }, 2000);
          }
        }
      }
    } catch {
      /* armed-state read failure must never block the constructor */
    }
  }

  private log(message: string, type: "info" | "success" | "warn" | "error" = "info") : void {
    const entry = {
      timestamp: new Date().toLocaleTimeString(),
      message,
      type,
    };
    this.logs.unshift(entry);
    if (this.logs.length > 500) this.logs.pop();
    const prefix =
      type === "success" ? "✓" : type === "warn" ? "⚠" : type === "error" ? "✗" : "→";
    console.log(`[SELF-ENHANCE] ${prefix} ${message}`);
  }

/**
 * Scan for files to enhance. Full-scope mode (TARGET_FILES empty):
 * every enabled SCAN_SCOPE, minus protected paths, plus the Prisma
 * schema as a special single-file target. Focus mode (TARGET_FILES
 * non-empty): only the listed files. Either way, PROTECTED_FILES /
 * PROTECTED_PREFIXES are the hard floor — isProtectedPath filters
 * every candidate.
 */
  private scanFiles(): string[] {
    const focus = TARGET_FILES.length > 0;
    const allowSet = new Set(TARGET_FILES);
    const files: string[] = [];
    // Directory names never scanned, at any depth. Irrelevant for the
    // src/ scopes (they contain none of these), ESSENTIAL for the
    // mini-services scopes (v6, 2026-11-22): every service carries its
    // own node_modules from `bun install`, and recursing into it would
    // feed thousands of dependency .ts files to the mutation scanner.
    const SKIP_DIRS = new Set([
      "node_modules",
      ".git",
      ".next",
      "dist",
      "build",
      "coverage",
    ]);
    const scan = (dir: string, extensions: string[]) => {
      let entries: import("fs").Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return; // directory doesn't exist yet
      }
      for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue;
          scan(fullPath, extensions);
        } else {
          const isTs = entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts");
          const isTsx = entry.name.endsWith(".tsx") && !entry.name.endsWith(".test.tsx");
          const matches =
            (extensions.includes(".ts") && isTs) ||
            (extensions.includes(".tsx") && isTsx);
          if (matches) {
            const relPath = relative(PROJECT_ROOT, fullPath);
            // Two filters: (1) not protected (the hard floor — engine,
            // control surface, control API subtree), (2) in the allowlist
            // when focus mode is on.
            if (!isProtectedPath(relPath) && (!focus || allowSet.has(relPath))) {
              files.push(fullPath);
            }
          }
        }
      }
    };
    for (const scope of SCAN_SCOPES) {
      scan(join(PROJECT_ROOT, scope.dir), scope.extensions);
    }
    // The Prisma schema — only in full-scope mode, never in focus mode
    // (focus means the operator named specific files; the schema is never
    // named by accident).
    if (!focus && existsSync(join(PROJECT_ROOT, SCHEMA_TARGET))) {
      files.push(join(PROJECT_ROOT, SCHEMA_TARGET));
    }
    return files;
  }

  /**
   * Detect truncated LLM output. Delegates to the parser-based
   * implementation in code-analysis.ts — see that file for why raw
   * character counting produced false positives on perfectly valid files
   * (brace imbalance inside strings/regexes read as "truncation", and each
   * false positive recorded a bogus "LLM hit its output token limit"
   * postmortem that then poisoned the next prompt).
   */
  private checkTruncation(code: string, original: string, filePath?: string): { truncated: boolean; reason?: string } {
    return detectTruncation(code, original, filePath);
  }

  /**
   * Verify a refactored file IN MEMORY — spawns the verify-refactor script
   * as a child process, passes the refactored code via stdin, and returns
   * whether it typechecks. NOTHING is written to disk — Turbopack never
   * sees the refactored code until it passes verification.
   */
  private async verifyRefactor(filePath: string, refactoredCode: string): Promise<{ ok: boolean; errors: string[] }> {
    try {
      const result = await runChildAsync(
        "bun",
        ["run", "src/lib/pipeline/autonomous/verify-refactor.ts", filePath],
        {
          cwd: PROJECT_ROOT,
          input: refactoredCode,
          // Large-file headroom (section mutations): the tsc program for a
          // 100-230KB candidate costs a few extra seconds over the ~10s
          // baseline; 60s stays the cap for whole-file candidates (≤12KB).
          timeoutMs: refactoredCode.length > 60_000 ? 120_000 : 60_000,
        }
      );

      const stdout = (result.stdout || "").trim();
      if (!stdout) {
        const stderr = (result.stderr || "").slice(0, 200);
        return { ok: false, errors: [`Verifier produced no output${stderr ? `: ${stderr}` : ""}`] };
      }

      try {
        const parsed = JSON.parse(stdout) as { ok: boolean; errors: string[] };
        return parsed;
      } catch {
        return { ok: false, errors: [`Verifier output not JSON: ${stdout.slice(0, 200)}`] };
      }
    } catch (err) {
      return { ok: false, errors: [`Verifier failed to run: ${(err as Error).message}`] };
    }
  }

  /**
   * Git commit and push the current live state via the configured push target
   * (authenticated; see push-target.ts). Falls back to commit-only when no
   * target is configured.
   *
   * STAGING BOUNDARY (operator directive 2026-12-10): when stageRelPath is
   * given, the commit stages ONLY that file plus the loop's own
   * bookkeeping (postmortems/, the lessons mirror, the gemini prefetch
   * seam) — never `git add -A`, which swept operator/agent edits into the
   * loop's commits and destroyed provenance. Omit it only for pushes that
   * genuinely mean "commit everything" (none in the loop path).
   */
  private async gitPush(
    message: string,
    stageRelPath?: string
  ): Promise<{ pushed: boolean; commitSha?: string; networkError?: boolean }> {
    try {
      const outcome = await pushCurrentState({
        message,
        ...(this.currentCycleBranch ? { branchOverride: this.currentCycleBranch } : {}),
        ...(stageRelPath ? { stagePaths: [stageRelPath, ...LOOP_STATE_STAGE_PATHS] } : {}),
      });
      if (outcome.pushed) {
        this.log(`Pushed to GitHub: ${outcome.commitSha} (${outcome.repo})`, "success");
        return { pushed: true, commitSha: outcome.commitSha };
      }
      if (!outcome.error) {
        // No changes to commit and nothing new to push
        return { pushed: false };
      }
      if (outcome.networkError) {
        // OFFLINE (net-status.ts): the commit landed locally, only the
        // push deferred. NOT a failure — the deferred commits ride the
        // next successful HEAD-based push. Surfaced distinctly so the
        // SelfTask handler can keep the verified write instead of
        // reverting it.
        this.log(`OFFLINE — push deferred, commit held locally: ${outcome.commitSha ?? "(no changes)"}`, "warn");
        return { pushed: false, commitSha: outcome.commitSha, networkError: true };
      }
      if (outcome.commitSha) {
        this.log(`Committed ${outcome.commitSha} but push failed: ${outcome.error}`, "warn");
      } else {
        this.log(`Push skipped: ${outcome.error}`, "warn");
      }
      return { pushed: false, commitSha: outcome.commitSha };
    } catch (err) {
      this.log(`Git operation failed: ${(err as Error).message}`, "error");
      return { pushed: false };
    }
  }

  /**
   * Detect banner-style comments: decorative separator lines (====, ----, ****,
   * ────, ════) or attribution/branding phrases. Plain JSDoc docstrings do NOT match.
   */
  private static looksLikeBanner(comment: string): boolean {
    // A line that is essentially a separator run, optionally prefixed with "//"
    const hasSeparatorLine = /(^|\n)\s*(?:\/\/)?\s*[=*\-#~─═]{4,}\s*(?=\n|$)/.test(comment);
    // Attribution / branding phrases
    const hasBranding =
      /enhanced by|mutated by|refactored by|auto-generated|auto-refactor/i.test(comment);
    return hasSeparatorLine || hasBranding;
  }

  /**
   * Strip a LEADING banner comment (block or line-comment style) from refactored
   * output. Conservative: only strips if it matches banner heuristics, so
   * legitimate file docstrings survive.
   */
  private stripBannerComments(code: string): { code: string; stripped: boolean } {
    let out = code;

    // Leading block comment
    const blockMatch = out.match(/^\/\*+\s*[\s\S]*?\*+\/\s*/);
    if (blockMatch && SelfEnhanceLoop.looksLikeBanner(blockMatch[0])) {
      out = out.slice(blockMatch[0].length);
      return { code: out.replace(/^\s*\n/, ""), stripped: true };
    }

    // Leading run of // line comments
    const lineMatch = out.match(/^(?:[ \t]*\/\/[^\n]*\n)+/);
    if (lineMatch && SelfEnhanceLoop.looksLikeBanner(lineMatch[0])) {
      out = out.slice(lineMatch[0].length);
      return { code: out.replace(/^\s*\n/, ""), stripped: true };
    }

    return { code: out, stripped: false };
  }

  /**
   * DEBATE GATE — a second LLM reviews the proposed refactor before write.
   *
   * The typecheck gate proves "compiles". The structural validator proves
   * "didn't drop exports / wasn't truncated". NEITHER proves "the change is
   * semantically correct and safe." A second LLM (Security + Architecture +
   * Lead tribunal from debate-llm.ts) evaluates the candidate code and can
   * REJECT or REQUIRES_REWRITE it. This is the missing semantic gate — the
   * typecheck can't catch "added a null check that breaks the happy path."
   *
   * If the debate LLM is unavailable, the gate FAILS CLOSED: the file is
   * DEFERRED (approved:false, deferred:true) — never auto-approved. An
   * unavailable tribunal is exactly when semantic review is least
   * trustworthy, so nothing goes live without it (audit 2; the pre-audit
   * behavior fell back to APPROVED, which let refactors go live with zero
   * semantic review during LLM outages).
   */
  private async debateGate(
    filePath: string,
    originalCode: string,
    refactoredCode: string,
    changeSummary: string,
    sectionFocus?: { name: string; before: string; after: string }
  ): Promise<{ approved: boolean; reason: string; verdict?: string; deferred?: boolean }> {
    try {
      // GOAL ENGINE — the topic carries the active goal texts so the
      // tribunal can credit goal-advancing changes explicitly ("this
      // bounds a queue — advances IMPROVE BACK-PRESSURE") and judge
      // pure-churn changes against the system's actual direction.
      // Fail-soft: an empty line on renderer failure is harmless here.
      const goalsLine = await renderGoalsTopicLine().catch(() => "");
      // SECTION-SCOPED FOCUS (critical for large files): conductLlmDebate
      // reviews only the first 12KB of the candidate (MAX_REVIEW_CHARS).
      // For a section mutation the assembled file is 100-230KB, so its
      // first 12KB is byte-identical ORIGINAL code — the tribunal would
      // review the WRONG bytes and never see the change. The section
      // replacement (≤15KB, mostly ≤10KB) fits the review window, and the
      // topic carries the before/after framing so the tribunal knows the
      // scope contract (rest of file byte-identical by construction).
      const topic = sectionFocus
        ? `Proposed SECTION-SCOPED refactor of ${relative(PROJECT_ROOT, filePath)}: only ${sectionFocus.name} changes (${sectionFocus.before.length}b → ${sectionFocus.after.length}b; the rest of the file is byte-identical to the original): ${changeSummary.slice(0, 200)}\nActive system goals: ${goalsLine}`
        : `Proposed refactor of ${relative(PROJECT_ROOT, filePath)}: ${changeSummary.slice(0, 200)}\nActive system goals: ${goalsLine}`;
      const result = await conductLlmDebate(
        topic,
        sectionFocus ? sectionFocus.after : refactoredCode,
        filePath
      );
      const consensus = result.verdict.consensus;

      if (consensus === "APPROVED" || consensus === "CONDITIONAL_APPROVAL") {
        return { approved: true, reason: `Debate: ${consensus}`, verdict: consensus };
      }
      // REJECTED or REQUIRES_REWRITE
      return {
        approved: false,
        reason: `Debate rejected (${consensus}): ${result.verdict.leadSummary ?? "no rationale"}`,
        verdict: consensus,
      };
    } catch (err) {
      // FAIL CLOSED (audit 2). This used to return approved:true so an LLM
      // outage wouldn't block the loop — but that let refactors go live (and
      // tests get pinned) with ZERO semantic review during exactly the
      // moments the LLM layer is least trustworthy. It also contradicted
      // debate-llm.ts's own "NO FALLBACK" contract. Now an unavailable
      // tribunal DEFERS the file: no postmortem, no failure counter, no
      // reverted stat — the loop's cooldown gate handles the wait and the
      // file is retried when the tribunal can actually run.
      const msg = (err as Error).message ?? "unknown error";
      const rateLimited = /\b429\b|rate.?limit|cooldown|too many requests/i.test(msg);
      return {
        approved: false,
        deferred: true,
        reason: rateLimited
          ? `Debate tribunal rate-limited — deferring: ${msg.slice(0, 100)}`
          : `Debate tribunal unavailable — deferring (fail-closed): ${msg.slice(0, 100)}`,
      };
    }
  }

  /**
   * TEST GATE — run any test files that cover the target file.
   *
   * This is THE real signal from DIRECTIONS.md (Direction 4: tests as the
   * gate). Typecheck proves "compiles". Tests prove "behavior preserved."
   *
   * Finds test files that import the target file (whole-tree resolution —
   * see findTestFilesFor) and runs them with `bun test` INSIDE A SANDBOX
   * COPY of the project (core/sandbox-test.ts). If any test fails, REJECT
   * the refactor (don't write, don't push).
   *
   * ZERO LIVE-WRITE (external audit, finding 1 — full closure): the
   * candidate is never written to the real tree. The old implementation
   * wrote it to the live file for the duration of the test run — Turbopack
   * could hot-reload the unverified candidate, and a hard crash could
   * strand it (the write-ahead journal restored it afterwards, but the
   * exposure window itself stayed open). The sandbox removes the window
   * entirely: the candidate only ever exists under .loop-sandbox/ (a
   * verify-XXXX directory), outside src/, gitignored, deleted when the run ends. A crash leaves
   * disposable garbage, not a live mutation. The journal recovery below
   * stays armed as defense-in-depth for journals left by the pre-sandbox
   * implementation (or any future path that re-introduces live writes).
   *
   * HONEST NO-TESTS SEMANTICS (external audit, finding 2): when no tests
   * exist, the gate still passes — failing closed would brick the loop on a
   * codebase with no tests — but the result carries testCount: 0 and the
   * caller records it in the log AND the commit message, so no audit trail
   * can ever mistake "passed the gates" for "behavior was tested". The
   * mutation's provenance permanently says which kind of verification it
   * actually received.
   */
  private async testGate(filePath: string, refactoredCode: string): Promise<{ passed: boolean; reason: string; testCount: number }> {
    // Legacy crash recovery (idempotent, ~free when no journal exists): a
    // leftover journal means a PRE-SANDBOX testGate died mid-run with a
    // candidate live on disk — restore before anything else so we never
    // build on (or commit) a stranded unverified mutation.
    const recovery = recoverCrashedTestGate();
    if (recovery.recovered) {
      this.log(
        `TEST-GATE CRASH RECOVERY: restored original ${relative(PROJECT_ROOT, recovery.filePath ?? "")} — a pre-sandbox test run crashed with the candidate live (armed ${recovery.armedAt ?? "unknown"})`,
        "error"
      );
    }

    const testFiles = findTestFilesFor(filePath);
    if (testFiles.length === 0) {
      return { passed: true, reason: "no tests found for this file — behavioral coverage: 0 (verified by static gates + debate only)", testCount: 0 };
    }

    // Run the covering tests against the candidate INSIDE THE SANDBOX.
    // Fail-closed: a sandbox we cannot build or run is a rejected mutation,
    // never a silently-passed one.
    return await runTestsInSandbox(
      [{ path: filePath, content: refactoredCode }],
      testFiles
    );
  }

  /**
   * SATURATION CHECK — is this refactor actually meaningful, or just churn?
   *
   * Strips comments and whitespace from both original and refactored code,
   * then compares. If the only changes are comments/whitespace/renamed
   * locals, it's cosmetic churn — skip the write+push+debate cycle entirely.
   * EMG's "SATURATION EQUILIBRIUM PROTOCOL": if the code is already optimal,
   * output NO_CHANGES_NEEDED. We detect the equivalent after the fact.
   */
  private isCosmeticChange(original: string, refactored: string): boolean {
    // Mask comments with the real scanner (code-analysis.ts), then strip all
    // whitespace, then compare. Comment churn is cosmetic; code and string
    // content are not. The old regex chain stripped `//` inside STRING
    // literals too, so a real change after a URL on the same line looked
    // cosmetic (audit 2).
    const strip = (s: string) => stripComments(s).replace(/\s+/g, "");
    return strip(original) === strip(refactored);
  }

  /**
   * ANTI-TAUTOLOGY CHECK — reject test files that assert nothing real.
   *
   * A test that always passes pins nothing — it's a fake pin. The ratchet
   * is only as strong as its weakest test, so generated tests are checked
   * for the classic tautology patterns before they're ever run:
   *   - doesn't import the module under test (tests nothing)
   *   - fewer than 2 test blocks (too thin to be a contract)
   *   - fewer expect() calls than tests (a test without assertions)
   *   - literal self-comparisons: expect(X).toBe(X)
   *   - simple-expression self-comparisons: expect(f(1)).toBe(f(1))
   * The debate gate adds semantic review on top of these mechanical checks.
   */
  private antiTautologyCheck(testCode: string, importBase: string): { ok: boolean; issues: string[] } {
    const issues: string[] = [];

    // Must import the module under test (relative import from the same dir)
    if (!testCode.includes(`from "./${importBase}"`)) {
      issues.push(`does not import the module under test (expected 'from "./${importBase}"')`);
    }

    // Need at least 2 test blocks to be a meaningful contract
    const testBlocks = (testCode.match(/\btest\s*\(/g) ?? []).length;
    if (testBlocks < 2) {
      issues.push(`only ${testBlocks} test() block(s) — need at least 2`);
    }

    // Every test needs at least one assertion
    const expects = (testCode.match(/\bexpect\s*\(/g) ?? []).length;
    if (testBlocks > 0 && expects < testBlocks) {
      issues.push(`${expects} expect() call(s) for ${testBlocks} test(s) — every test needs assertions`);
    }

    // Literal self-comparison: expect(true).toBe(true), expect(5).toBe(5), expect(x).toBe(x)
    const selfCompare = /expect\s*\(\s*([^()]+?)\s*\)\s*\.\s*toBe\s*\(\s*([^()]+?)\s*\)/g;
    let m: RegExpExecArray | null;
    while ((m = selfCompare.exec(testCode)) !== null) {
      if (m[1].trim() === m[2].trim()) {
        issues.push(`tautological assertion: expect(${m[1].trim()}).toBe(${m[2].trim()}) — asserts nothing`);
        break; // one report is enough
      }
    }

    return { ok: issues.length === 0, issues };
  }

  /**
   * THE RATCHET — write characterization tests for an untested module.
   *
   * This is Direction 4 made real: the system writes its own tests, the
   * tests become the gate for every future refactor of that module. Each
   * pass either adds pins (tightening the behavioral contract) or refactors
   * within them. Behavior gets increasingly locked while implementation
   * gets increasingly clean — and a refactor that breaks a pin is rejected
   * by the test gate built in the previous step.
   *
   * Gates on the generated test file (in order):
   *   1. truncation + anti-tautology (mechanical, instant)
   *   2. WRITE TEMP → `bun test` — must PASS on the current code
   *      (a test failing on current code pins wrong behavior — reject it,
   *      do NOT "fix" the code to match a generated test)
   *   3. `tsc --noEmit` — type errors in the test file → reject
   *   4. debate gate (semantic review: is this a real behavioral test?)
   *   5. keep + push. The pin is live.
   *
   * On any failure: DELETE the test file (it was new — nothing imports it,
   * so the live system was never at risk) and record the attempt. After 2
   * failed attempts per file, stop trying (don't burn LLM budget retrying).
   *
   * Test files are write-once: the refactor scan excludes *.test.ts, so the
   * system can never weaken its own pins. The ratchet only tightens.
   */
  private async writeTestsForFile(filePath: string, section?: CodeSection): Promise<boolean> {
    const relPath = relative(PROJECT_ROOT, filePath);
    // STOP-interrupt (external audit F3): capture the run generation so a
    // [STOP] during the ratchet's LLM call / sandbox gates / debate aborts
    // BEFORE the pin's live write. The caller's checkpoint ("Fix C", after
    // this method returns) was too late — the pin could already be written
    // and pushed. Captured at method entry so the whole gate chain is
    // covered. If STOP lands in the tiny write→push window AFTER a pin has
    // passed every gate and been written, the push still completes — a
    // gated, written pin left unpushed would leave the tree dirty relative
    // to origin for no safety benefit.
    const myRun = this.runId;
    // Strip the real extension (.ts/.tsx) — same bug as findTestFilesFor:
    // basename(p, ".ts") left .tsx sources with their extension attached, so
    // the ratchet wrote/looked for `console-stream.tsx.test.ts`.
    const ext = filePath.endsWith(".tsx") ? ".tsx" : ".ts";
    const base = basename(filePath, ext);
    const testPath = join(dirname(filePath), `${base}.test${ext}`);
    // Audit 3: becomes true the moment the pin's live write lands — the
    // catch below must never delete an ALREADY-WRITTEN (possibly pushed)
    // pin because of a later exception in the same try block.
    let pinned = false;

    if (existsSync(testPath)) return false; // already pinned
    const now = Date.now();
    // `let`, not `const`: when the decay branch fires we must forget the
    // stale record, otherwise the (rec?.attempts ?? 0) + 1 below would still
    // read the pre-decay counter and the 30-min forget window would be a
    // no-op. Bug surfaced by the audit: a file first tried at 12:40 showed
    // "attempt 2" at 1:38 — the decay didn't reset it.
    let rec = this.testWriteAttempts.get(relPath);
    // Decay: forget failures older than 30 minutes — intermittent 429 windows
    // shouldn't permanently skip a module
    if (rec && now - rec.at > 30 * 60 * 1000) {
      this.testWriteAttempts.delete(relPath);
      rec = undefined;
    }
    if (rec && rec.attempts >= 2) {
      return false; // known-failed recently — don't burn LLM budget retrying
    }
    // NOTE (audit 2): no pre-increment. The attempt counter is only bumped
    // AFTER a real (non-rate-limited) LLM call completes below. Previously
    // the increment happened before the call, so two gate deferrals (each
    // returning instantly with rateLimited:true) burned both attempts and
    // locked the module out for 30 minutes — against the "defer, don't
    // burn an attempt" contract in agent-llm.ts.

    try {
      const source = readFileSync(filePath, "utf-8");
      // TOCTOU baseline (2026-11-17): the pin's live write below re-verifies
      // the source against this SHA — the tests characterize THIS source, so
      // a source change during the ~1min gate chain invalidates the pin.
      const sourceSha = sha16(source);
      // SECTION-SCOPED RATCHET: files over the whole-file ceiling used to be
      // skipped here ("too large for the LLM prompt") — no pins ever landed
      // for the loop's own largest modules. Now the caller passes the section
      // it's about to mutate, and the pin characterizes THAT member: the
      // prompt embeds the section (bounded) + the file's REAL export list,
      // so imports stay honest while the source stays small. Non-exported
      // sections can't be pinned through module imports — leave those
      // unpinned (testGate still runs any existing pins on every mutation).
      let pinSource = source;
      let pinFraming = "";
      if (source.length > WHOLE_FILE_MAX_BYTES) {
        if (!section || !section.exported) return false; // nothing importable to pin
        pinSource = section.text;
        pinFraming = ` (large file — ONE member is being pinned: ${section.name}, a ${section.kind} of this module; the rest of the source is not shown. Exercise it through the module's exported symbols listed below.)`;
      }

      this.log(`Ratchet: writing characterization tests for ${relPath} (attempt ${(rec?.attempts ?? 0) + 1})...`, "info");

      // Inject the REAL export list so the LLM can't hallucinate names. This
      // is the #1 ratchet failure mode: without the list, the LLM invents
      // exports like `extractTopLevelExports` (when the real one is
      // `extractTopLevelFunctions`) and the test fails at import time with
      // `SyntaxError: Export named 'X' not found`. With the list, the LLM
      // is told exactly what it can import.
      const exps = extractExports(source);
      const exportList = formatExportList(exps);

      // D3 (dreamer): an idle-time DRAFT for this module may exist — a
      // speculative characterization test drafted while the loop was
      // waiting. ADVISORY ONLY: hand it over as a starting point. Every
      // import and expectation still passes through the real ratchet
      // gates below (anti-tautology, bun-test-pass, tsc, debate); a bad
      // draft dies there and cost one prompt slot.
      //
      // FENCE-SCRUB (prompt-injection audit, 2026-11-17): the draft is
      // LLM output stored by the dreamer (up to 12k chars) and is embedded
      // inside a ```typescript fence below. A draft containing ``` closes
      // the fence early and everything after it is read as user-prompt
      // INSTRUCTIONS — a dreamer poisoning its own drafts could inject
      // directives past the "verify every import" framing. Inserting a
      // zero-width space after every backtick makes a 3-run impossible
      // (no fence can be closed) while keeping the draft readable to the
      // LLM as code.
      const draft = getRatchetDraft(relPath);
      const draftSafe = draft ? draft.slice(0, 6000).replace(/`/g, "`\u200b") : null;
      const draftBlock = draftSafe
        ? `\nA DRAFT from the idle-time dreamer (speculative, NEVER trusted blindly — verify every import against the export list above and every expected value against the implementation; discard anything that doesn't check out):\n\`\`\`typescript\n${draftSafe}\n\`\`\`\n`
        : "";

      const userPrompt = `Module to pin: ${relPath}${pinFraming}

This module exports EXACTLY these symbols (import ONLY from "./${base}", do NOT invent any other export names):
${exportList}

${source.length > WHOLE_FILE_MAX_BYTES ? "Member to pin (the ONLY part of the source shown):" : "Source:"}
\`\`\`typescript
${pinSource}
\`\`\`
${draftBlock}
Write ${base}.test.ts — a bun:test characterization suite pinning this ${source.length > WHOLE_FILE_MAX_BYTES ? `member's` : "module's"} current observable behavior. Compute expected values yourself from the implementation (read the logic, work out the output, assert that exact value). Every test() must contain at least one expect(). Output the summary first, then the test file.`;

      const llmResult = await llmComplete({
        systemPrompt: TEST_WRITER_SYSTEM,
        userPrompt,
        temperature: 0.2,
        onRetry: (info) => {
          const backoff = info.isRateLimit ? `${Math.round(info.delayMs / 1000)}s` : `${info.delayMs}ms`;
          this.log(`LLM retry attempt ${info.attempt}/${info.maxAttempts} (${info.isRateLimit ? "429" : "err"} — backing off ${backoff}) for ratchet/${relPath}`, "info");
        },
      });
      if (!llmResult.ok && llmResult.rateLimited) {
        // Gate deferral — NOT an attempt. The runCycle loop sleeps out the
        // cooldown and this module is retried fresh when the gate opens.
        this.log(`Ratchet: deferring test-writing for ${relPath} — LLM on cooldown (${(llmResult.error ?? "").slice(0, 90)})`, "warn");
        return false;
      }
      // A real LLM call was consumed — count it as an attempt NOW (success
      // or failure): if this pin doesn't survive the gates below, the next
      // try is attempt N+1, and after 2 the module is left alone for 30 min.
      this.testWriteAttempts.set(relPath, { attempts: (rec?.attempts ?? 0) + 1, at: now });
      if (!llmResult.ok) {
        this.log(`Ratchet: test-writing LLM unavailable for ${relPath}: ${(llmResult.error ?? "").slice(0, 120)}`, "warn");
        return false;
      }

      const { summary, code } = extractSummaryAndCode(llmResult.content);
      if (!code || !code.trim()) {
        this.log(`Ratchet: LLM returned no test code for ${relPath}`, "warn");
        return false;
      }

      // Gate 1: truncation + anti-tautology (mechanical, instant)
      const truncation = this.checkTruncation(code, "", testPath);
      if (truncation.truncated) {
        this.log(`Ratchet: rejected test for ${relPath} (truncated: ${truncation.reason})`, "warn");
        return false;
      }
      const taut = this.antiTautologyCheck(code, base);
      if (!taut.ok) {
        this.log(`Ratchet: rejected test for ${relPath} — ${taut.issues.join("; ")}`, "warn");
        return false;
      }

      // Gate 1.5: ESLINT the drafted pin IN MEMORY (operator directive
      // 2026-12-10, rot audit). The ratchet's pins historically shipped
      // with unused imports/dead mocks (run 48471175700: 9 lint errors
      // across 3 ratchet pins — the batch preflight correctly refused to
      // run on them). File mutations go through verify-refactor's own
      // gates; the pin path had tsc + debate but NO style gate. Same
      // contract as every other gate: a pin that fails eslint is
      // rejected and retried on a later pass, never committed.
      // ~2-3s (eslint startup) — sits before the sandbox run for
      // fail-fast on the cheap gate.
      const pinLint = lintRefactor(testPath, code);
      if (!pinLint.ok) {
        this.log(
          `Ratchet: rejected test for ${relPath} (eslint): ${pinLint.errors.slice(0, 3).join("; ").slice(0, 200)}`,
          "warn"
        );
        return false;
      }

      // Gate 2: run IN THE SANDBOX — the drafted test must PASS on the
      // CURRENT code. A failing test pins wrong behavior (or found a real
      // bug — but the system doesn't get to redefine behavior via its own
      // generated tests, so conservative policy: reject the test, keep the
      // code). Sandbox (external audit, finding 1): the draft only ever
      // exists inside .loop-sandbox/ — a crash mid-ratchet can no longer
      // strand a broken .test.ts on the live tree where it would veto every
      // future refactor of the module until manually deleted.
      const overlay = [{ path: testPath, content: code }];
      const run = await runTestsInSandbox(overlay, [testPath], 60000);
      if (!run.passed) {
        this.log(`Ratchet: rejected test for ${relPath} (fails on current code — pins wrong behavior): ${run.reason.slice(0, 250)}`, "warn");
        return false;
      }

      // Gate 3: typecheck IN THE SANDBOX — errors mentioning the test file
      // → reject. (Pre-existing errors elsewhere are not the test's fault —
      // bun test already proved the test runs; tsc-scoped errors are what
      // matter.) Runs against the same overlay so the draft still never
      // touches the live tree.
      const tsc = await typecheckInSandbox(overlay);
      // Fail-closed (external audit F5): status === null means the typecheck
      // NEVER RAN (sandbox setup failure, overlay failure, spawn error, or
      // timeout — see typecheckInSandbox's return paths). The old condition
      // (`status !== 0 && output.includes(test file)`) only rejected when
      // the output NAMED the test file — but a setup-failure output never
      // names it, so a never-run typecheck passed the gate and the test
      // proceeded to debate and a possible live write. The comment on the
      // sandbox path says "fail-closed"; now the caller actually is.
      if (tsc.status !== 0 && (tsc.status === null || tsc.output.includes(`${base}.test.ts`))) {
        this.log(
          `Ratchet: rejected test for ${relPath} (${
            tsc.status === null ? `typecheck did not run — fail-closed: ${tsc.output.slice(0, 120)}` : "typecheck errors in the test file"
          })`,
          "warn"
        );
        return false;
      }

      // Gate 4: debate — semantic review of the test file
      const debate = await this.debateGate(filePath, source, code, `characterization tests: ${summary.slice(0, 200)}`);
      if (!debate.approved) {
        if (debate.deferred) {
          // Tribunal unavailable (429 window / parse failure) — fail-closed.
          // The pin is retried on a later pass; it is NOT counted as a
          // rejection (the attempt was already recorded above).
          this.log(`Ratchet: deferring test pin for ${relPath} — debate tribunal unavailable, not auto-approving (fail-closed)`, "warn");
        } else {
          this.log(`Ratchet: rejected test for ${relPath} by debate: ${debate.reason.slice(0, 150)}`, "warn");
        }
        return false;
      }

      // STOP checkpoint (external audit F3): a [STOP] that arrived during
      // the LLM call or any of the gates above must not produce a live
      // write. Discard the drafted pin — it cost prompt slots, but nothing
      // was written and the module simply stays unpinned (retried if the
      // loop is restarted before the attempt-decay window closes).
      if (myRun !== this.runId) {
        this.log(`Ratchet: STOP requested while drafting tests for ${relPath} — discarding pin before its live write`, "warn");
        return false;
      }

      // All gates passed — NOW the pin goes live (its first and only live
      // write, after every gate accepted it). Future refactors of this
      // module run against these tests (the test gate finds co-located
      // tests — also sandboxed from here on).
      //
      // TREE LOCK + TOCTOU (2026-11-17): the write used to be a bare
      // writeFileSync with a ~30s+ gap since the sandbox gates ran. Two
      // rechecks inside the cross-process tree lock close that window:
      //   (a) the source must be byte-identical to what the tests were
      //       generated against (a mid-gate mutation or operator edit makes
      //       the pin stale — the pin would "pass" forever against behavior
      //       that no longer exists, or fail the refactor it was meant to
      //       protect);
      //   (b) the test file must still not exist (two workers / a chat-task
      //       writing the same .test.ts concurrently would clobber).
      // The push is inside the same lock so the pinned file can't be swept
      // into a concurrent writer's `git add -A` half-staged.
      const pinOutcome = await withTreeLock<boolean>(async () => {
        let sourceNow = "";
        try {
          sourceNow = readFileSync(filePath, "utf-8");
        } catch {
          this.log(`Ratchet: source ${relPath} vanished before pin write — discarding pin`, "warn");
          return false;
        }
        if (sha16(sourceNow) !== sourceSha) {
          this.log(`Ratchet: source ${relPath} changed on disk while the gates ran (concurrent writer) — discarding stale pin`, "warn");
          return false;
        }
        if (existsSync(testPath)) {
          this.log(`Ratchet: ${relPath} was pinned concurrently while the gates ran — keeping the existing pin, discarding ours`, "warn");
          return false;
        }
        writeFileSync(testPath, code, "utf-8");
        pinned = true;
        this.stats.testsWritten++;
        const testCount = (code.match(/\btest\s*\(/g) ?? []).length;
        this.log(`Ratchet: PINNED ${relPath} with ${testCount} characterization tests — future refactors run against them (${debate.reason})`, "success");
        const pushResult = await this.gitPush(
          `test: pin behavior of ${relPath}\n\n${summary}\n\n(characterization tests — the ratchet: refactors that break these are rejected)`,
          relative(PROJECT_ROOT, testPath)
        );
        if (pushResult.pushed) {
          this.log(`Ratchet: pushed test pin ${pushResult.commitSha}`, "success");
        }
        return true;
      });
      return pinOutcome;
    } catch (err) {
      // The sandbox flow never writes the draft to the live tree before the
      // gates pass, so there is normally nothing to clean up — but stay
      // defensive: if a FUTURE code path writes early, remove the stray.
      // Audit 3: only when the pin never landed — deleting a written (and
      // possibly already pushed) pin was a latent footgun one refactor
      // away from destroying live ratchet coverage.
      try {
        if (!pinned && existsSync(testPath)) rmSync(testPath);
      } catch {
        /* ignore */
      }
      this.log(`Ratchet: error writing tests for ${relPath}: ${(err as Error).message}`, "error");
      return false;
    }
  }

  /**
   * Enhance a single file: LLM refactor → verify tsc → write live → git push.
   */
  async enhanceFile(filePath: string, mode: "refactor" | "visual-polish" = "refactor"): Promise<SelfEnhanceResult> {
    const relPath = relative(PROJECT_ROOT, filePath);
    this.currentFile = relPath;
    // SELF-MODEL: record the mode so the post-verdict noteOutcome feeds
    // the per-mode stats (visual-polish vs refactor) into the calibration
    // curve. Serial loop ⇒ safe instance-field hand-off.
    this.lastAttemptMode = mode;
    // Capture the current run generation. If stop() fires during this
    // enhanceFile (incrementing runId), we abort at the next checkpoint
    // (after the ratchet, before the LLM enhance call) instead of running
    // the full ~150s backoff + typecheck + push against a stale run.
    const myRun = this.runId;

    // ── SCHEMA PATH ── prisma/schema.prisma doesn't go through the
    // tsc/AST/debate chain (none of those apply to a non-TS DSL). It
    // gets its own prompt and the additive-only schema gate. Routed
    // here, before the ratchet — you can't characterization-test a
    // schema, and the schema gate IS the gate.
    if (relPath === SCHEMA_TARGET) {
      return this.enhanceSchema(filePath, myRun);
    }

    // Compute this enhancement's branch slot + the lifetime tally.
    //
    // BRANCH-NUMBER RECLAIM (decoupled from the counter):
    //   - `thisN` = findLowestFreeBranchSlot() — the smallest free
    //     loop-NN on the remote. With 50 live branches, stays bounded
    //     ~1-100. Pruned numbers are immediately reusable.
    //   - `lastN` = getLastBranchNumber() — the LIFETIME TALLY (how
    //     many mutations have ever succeeded). Monotonic, ~1011+.
    //   - The branch is named loop-{thisN}; the tally bumps to lastN+1
    //     after a successful push. The two are DECOUPLED: the branch
    //     number stays bounded, the tally climbs forever.
    //
    // Stored on the instance so every gitPush in this enhanceFile (test
    // pin + enhancement) targets the same branch — one full mutation =
    // one branch.
    const lastN = await getLastBranchNumber();
    const thisN = await findLowestFreeBranchSlot();
    this.currentCycleBranch = formatLoopBranch(thisN);
    this.log(`Branch for this mutation: ${this.currentCycleBranch} (tally: ${lastN} → ${lastN + 1} on success)`, "info");

    const result: SelfEnhanceResult = {
      filePath: relPath,
      enhanced: false,
      reason: "",
      oldBytes: 0,
      newBytes: 0,
      diffBytes: 0,
      llmUsed: false,
      llmLatencyMs: 0,
      compiled: false,
      pushed: false,
    };

    try {
      // Audit 3: clear the PREVIOUS file's provenance FIRST — if the read
      // below throws, the corpus writer must not record the previous
      // file's shas under THIS file's path.
      this.lastAttemptInfo = { originalSha: "", mutatedSha: null, transformSummary: null, branchNumber: thisN };
      // 1. Read the current file
      const originalCode = readFileSync(filePath, "utf-8");
      result.oldBytes = originalCode.length;
      // D4 (corpus): provenance for this attempt — what the source looked
      // like before anyone touched it. Set here (top of the attempt) so
      // every downstream return path carries it via lastAttemptInfo.
      this.lastAttemptInfo = {
        originalSha: sha16(originalCode),
        mutatedSha: null,
        transformSummary: null,
        branchNumber: thisN,
      };

      // 1a. MUTATION CEILING — tiered. Whole-file mutation asks the LLM to
      // RE-EMIT the entire file, so it is bounded by the model's OUTPUT
      // envelope (~12KB ≈ 3k tokens — the proven ceiling). Files beyond it
      // used to be skipped outright, which locked 155 pipeline/mini-service
      // files — loop-runtime (103KB), self-enhance-loop (230KB), 10/12 UI
      // components — out of the loop's own mutation surface forever.
      // Tiered now:
      //   ≤ 12KB   → whole-file mutation (unchanged, proven path below)
      //   ≤ 256KB  → SECTION-SCOPED mutation (section-mutation.ts): the LLM
      //              rewrites ONE AST section (≤10KB), the replacement is
      //              spliced back by byte offset, and the ASSEMBLED file
      //              runs the SAME gate chain. Output stays inside the
      //              proven envelope; the reachable surface grows ~21x.
      //   > 256KB  → skip (AST/typecheck cost guard; nothing in the repo is
      //              close — the largest file is self-enhance-loop at 230KB).
      let sectionPlan: SectionMutationPlan | null = null;
      if (originalCode.length > WHOLE_FILE_MAX_BYTES) {
        if (originalCode.length > SECTION_MUTATION_MAX_FILE_BYTES) {
          result.reason = `Skipped (file too large: ${originalCode.length}b > ${SECTION_MUTATION_MAX_FILE_BYTES}b — beyond even section-scoped mutation)`;
          this.log(`Skipped ${relPath} (${originalCode.length}b — exceeds the 256KB section-mode ceiling)`, "info");
          return result;
        }
        // Seed varies per attempt (branch slot) and per source sha, so
        // successive cycles rotate through the file's sections instead of
        // hammering the same one.
        sectionPlan = planSectionMutation(originalCode, filePath, `${sha16(originalCode)}#${thisN}`);
        if (!sectionPlan) {
          result.reason = "Skipped (no eligible section: file has no AST section within the 300b-10kb mutation budget)";
          this.log(`Skipped ${relPath} (${originalCode.length}b — no AST section within the 300b-10kb section budget)`, "info");
          return result;
        }
        this.log(
          `Section-scoped mutation: ${relPath} (${(originalCode.length / 1024).toFixed(1)}KB file) → section ${sectionPlan.section.name} (${sectionPlan.section.bytes}b ${sectionPlan.section.kind}${sectionPlan.section.parentClass ? ` of ${sectionPlan.section.parentClass}` : ""})`,
          "info"
        );
      }
      // 1a-ii. Skip files that are too SMALL to meaningfully enhance. A
      // sub-80-byte .ts/.tsx file is almost certainly a barrel re-export,
      // an empty placeholder, or a one-line constant — the LLM either
      // zero-diffs it ("No issues found" — correct, it's done) or adds a
      // useless header comment (cosmetic, gate-rejected). Either way the
      // LLM call is wasted quota. The 80-byte floor is below any file
      // with a real function/class/interface in it. Files this small are
      // classified as no-growth by saturation (correctly — they ARE
      // finished) and lock out after the threshold, so this is a
      // quota-saving early-exit, not a permanent ban.
      const MIN_FILE_BYTES = 80;
      if (originalCode.trim().length < MIN_FILE_BYTES) {
        result.reason = `Skipped (file too small: ${originalCode.trim().length}b < ${MIN_FILE_BYTES}b — likely barrel/placeholder, no meaningful enhancement)`;
        this.log(`Skipped ${relPath} (${originalCode.trim().length}b — too small to meaningfully enhance)`, "info");
        return result;
      }

      // 1b. THE RATCHET — pin untested modules with characterization tests
      // BEFORE refactoring. The pins become the gate for the refactor in
      // this same pass (and all future ones): if the refactor below breaks
      // a pinned behavior, the test gate rejects it. Each pass either adds
      // pins or refactors within them. Test files are write-once (the scan
      // excludes *.test.ts), so the system can never weaken its own pins.
      // Protected files are skipped: they're the gate itself (importing the
      // loop singleton in a test would have side effects). The shared
      // predicate also honors the operator's UNRESTRICTED FILES toggle —
      // in unrestricted mode the ratchet pins every file, protected ones
      // included (the operator explicitly opened the scope; the pins are
      // write-once tests, they can only strengthen the gate).
      if (!isProtectedPath(relPath)) {
        // Section-scoped ratchet: for large files, pin the section we're
        // about to mutate (writeTestsForFile scopes its prompt) instead of
        // skipping the module entirely — the pin and the mutation target
        // the same code.
        await this.writeTestsForFile(filePath, sectionPlan?.section);
      }

      // Run-token checkpoint (Fix C): if stop() fired during the ratchet,
      // bail before the LLM enhance call. Token-only (audit 2): checking
      // `!this.continuous` here is what broke the MANUAL trigger — a
      // one-shot cycle runs with continuous=false and used to abort every
      // file as "Stopped during ratchet". stop() always bumps runId, so the
      // token alone covers both modes.
      if (myRun !== this.runId) {
        result.reason = "Stopped during ratchet";
        this.log(`Aborting enhance for ${relPath} — stop requested`, "warn");
        return result;
      }

      // Fix B: gate checkpoint. If the ratchet just set the gate (or it was
      // already active), defer the enhance call — don't burn a 2-attempt LLM
      // call that will immediately 429 and re-set the gate at a higher
      // escalation level. The for-loop in runCycle will sleep until the gate
      // opens before attempting the next file.
      const cooldownAfterRatchet = llmCooldownMs();
      if (cooldownAfterRatchet > 0) {
        result.reason = `Deferred (LLM cooldown — ${Math.round(cooldownAfterRatchet / 1000)}s)`;
        this.log(`Deferring enhance for ${relPath} — LLM on cooldown (${Math.round(cooldownAfterRatchet / 1000)}s remaining)`, "warn");
        return result;
      }

      // 2. Postmortem constraints are now built by buildEnhanceContext
      // (below) — no inline fetch needed here. The postmortemStore call
      // moved to prompt-context.ts with the other 7 context blocks.

      // 3. LLM improvement — ask for REAL improvements, not cosmetic refactoring
      this.log(`Improving ${relPath}...`, "info");

      // ── CONTEXT ASSEMBLY (coherence-debt fix #4) ─────────────────
      // The prompt's 8 context blocks (postmortem, ancestral, priorArt,
      // lessons, rejected, archContext, provenance, operating) used to
      // be assembled inline across ~110 lines + 3 template literals.
      // Now buildEnhanceContext assembles them in ONE fail-soft call,
      // returning ordered arrays the templates join. Adding a context
      // source is now ONE function, not a 3-template edit.
      //
      // goalsBullets stays inline (it renders into the role body, not
      // the system tail) — see the template below. The file content
      // stays inline in the user prompt (it's the bulk of the prompt).
      const goalsBullets = await renderGoalsBullets();
      // Build ONLY the context for the mode actually used this cycle.
      // The OLD refactor built BOTH refactor + visual-polish unconditionally —
      // 2x the DB calls + a double markInjected write (the lesson injection
      // counter over-counted). Now one call per cycle, matching the mode.
      const isVisualPolish = mode === "visual-polish";
      const enhanceCtx = await buildEnhanceContext(
        filePath,
        relPath,
        isVisualPolish ? "visual-polish" : "refactor",
      );
      this.lastLessonIds = enhanceCtx.lessonIds;
      const systemTail = enhanceCtx.systemBlocks.join("");
      const userTail = enhanceCtx.userBlocks.join("");

      // ── PROPOSAL FRAMING (operator, 2026-11-30 — the widened menu) ──────
      // The loop's proposal prompt used to carry ONE frame: "find and fix
      // real issues." That is a pure improvement directive — the loop had the
      // means to do other things (add a capability, remove dead weight,
      // refactor for clarity) but the prompt never offered them. This pick
      // widens the menu to repair / maintenance / removal / novelty, chosen
      // per-file by the loop's own signals — NO operator weighting (see
      // proposal-modes.ts). Only the refactor (non-visual-polish) path picks
      // a framing; visual-polish keeps its own presentation frame.
      //
      // The pick is temperature-coupled (a hotter loop explores framings it
      // hasn't tried) and self-model-informed (a file marked "finished" by
      // repeated zero-diffs leans toward novelty/removal — the improvement
      // frame already exhausted it). All four framings stay non-zero
      // probability; the loop discovers which land on which files.
      //
      // GRAFT (operator, 2026-12-01 — the autonomous siphon): a FIFTH
      // equal framing joins the menu ONLY while the siphon's ledger holds
      // candidate lessons (hasGraftMaterial()). The menu widens itself as
      // the loop's own studies accumulate material — the widening is
      // material availability, never operator preference. With an empty
      // ledger this call is byte-identical to the pre-siphon 4-way pick.
      let framing: ProposalFraming = "repair";
      if (!isVisualPolish) {
        let finishedScore = 0;
        try {
          const sm = await db.selfModelFile.findUnique({ where: { filePath: relPath } });
          if (sm?.finishedScore !== undefined && Number.isFinite(sm.finishedScore)) {
            finishedScore = sm.finishedScore;
          }
        } catch {
          /* fail-soft: finishedScore 0 → uniform-ish menu */
        }
        const temp = await getIdeaTemperature();
        let graftAvailable = false;
        try {
          const { hasGraftMaterial } = await import("./graft-ledger");
          graftAvailable = await hasGraftMaterial();
        } catch {
          /* fail-soft: no ledger read → pre-siphon 4-way menu */
        }
        framing = pickProposalFraming(temp, finishedScore, Math.random, graftAvailable);
        this.log(`Proposal framing for ${relPath}: ${framingLabel(framing)} (temp=${temp.toFixed(2)}, finished=${finishedScore.toFixed(2)}${graftAvailable ? ", graft=open" : ""})`, "info");
      }
      const framingInstruction = FRAMING_INSTRUCTION[framing];

      const refactorSystem = `You are a senior code reviewer improving a TypeScript file inside an autonomous self-improvement pipeline. Your changes will be typechecked and pushed to GitHub as the system's live state.

Your job: find and fix REAL issues. Do NOT make cosmetic changes (type annotations, magic numbers, syntax modernization). Those are pointless. Instead, look for:

1. BUGS: null/undefined crashes, missing error handling, unhandled edge cases, race conditions, off-by-one errors, resource leaks (unclosed handles)
2. ERROR HANDLING: bare try/catch that swallows errors, missing error context, unhelpful error messages. Add actionable error messages with context.
3. INPUT VALIDATION: functions that assume valid input and would crash or misbehave on bad input. Add guard clauses with clear errors.
4. PERFORMANCE: obvious inefficiencies — O(n²) where O(n) works, repeated computations in loops, unnecessary allocations, synchronous I/O that could be async.
5. SECURITY: injection risks, unsafe eval, hardcoded secrets, missing input sanitization.
6. DEAD CODE: unused imports, unreachable branches, commented-out code.

SYSTEM DIRECTION — higher-level goals (self-governed: seeded by the operator, owned, reviewed and updated by the loop's own goal review; rank above more hardening):
This codebase is a live, long-running autonomous pipeline: a Next.js dashboard polling many APIs on timers, a background loop worker, and a WebSocket state stream. When the file offers the opportunity, spend your change budget moving these goals forward:
${goalsBullets}
Robustness budget rule: if this file ALREADY has its basic robustness in place (guards, error handling, validation present and correct), do NOT add more defensive null-checks — improve the design or performance instead. A fourth null-guard on already-guarded code is churn, not improvement.

HARD RULES (violating any rule fails the pipeline):
- Preserve EVERY top-level exported symbol (function, class, interface, type, const). Do not rename or remove them.
- Do NOT add header comments, banners, or branding.
- Do NOT add unused interfaces or types.
- Do NOT change the public API signature of any export (parameter names, types, return type must stay the same).
- Keep changes focused — don't rewrite the whole file. Only fix real issues.
- If there are NO real issues to fix, output the original code unchanged.

OUTPUT FORMAT (mandatory):
- First, write a SHORT summary (1-5 bullet points) of what you changed and why. Start with "## Changes" on its own line.
- Then output the complete refactored code in a single fenced \`\`\`typescript block.
- Example:
## Changes
- Added null check in parseX() — could crash on undefined input
- Replaced bare catch with contextual error message in fetchY()
- Added input validation for limit parameter (negative values caused infinite loop)

\`\`\`typescript
// the full file with fixes applied
\`\`\`
${systemTail}`;

      const refactorUser = `File: ${relPath}\n\n\`\`\`typescript\n${originalCode}\n\`\`\`\n${userTail}${framingInstruction} Use the architecture context above (if present) to avoid breaking changes that would affect importing modules. Output the summary first, then the code.`;

      // ── VISUAL-POLISH MODE (audit 6 — the user flagged "still not
      //    enhancing its own ui look") ────────────────────────────────
      // The default refactor prompt forbids "cosmetic changes" and only
      // asks for bugs/security/dead-code. So even when the loop touches a
      // .tsx UI file, it makes null-safety fixes, never VISUAL changes
      // (styling, layout, accessibility, responsiveness). The visual-polish
      // mode flips the prompt: ask for presentation-layer improvements
      // only, preserve all functionality. Same gate chain applies
      // (typecheck catches broken JSX, structural-validator catches dropped
      // exports, mutation-guard catches evil tokens, debate evaluates
      // reasonableness) — so the safety net is unchanged, only the prompt
      // differs.
      const visualPolishSystem = `You are a senior frontend engineer improving a React/TypeScript UI component inside an autonomous self-improvement pipeline. Your changes will be typechecked and pushed to GitHub as the system's live state.

Your job: improve the VISUAL PRESENTATION and USER EXPERIENCE of this component. Do NOT fix bugs or change logic — other cycles handle that. Focus on:

1. STYLING CONSISTENCY: align spacing, padding, border-radius, font sizes with the surrounding design language. Use consistent Tailwind classes.
2. ACCESSIBILITY: add aria-labels for icon-only buttons, ensure focus-visible states, check color contrast (avoid gray-on-gray for important text), add sr-only labels where a screen reader needs context.
3. RESPONSIVE DESIGN: add mobile breakpoints (sm:, md:) where a layout would break on narrow screens. Ensure touch targets are ≥44px.
4. MICRO-INTERACTIONS: add hover/focus transitions (transition-colors, duration-150), subtle scale on active states for buttons. Keep transitions short (≤200ms).
5. VISUAL HIERARCHY: improve the information hierarchy — emphasize the primary action, de-emphasize secondary info, use consistent heading sizes.

HARD RULES (violating any rule fails the pipeline):
- Preserve EVERY top-level exported symbol (function, class, interface, type, const). Do not rename or remove them.
- Do NOT change any event handler logic, state management, or data flow. Only change className/style/presentation.
- Do NOT change the public API signature of any export (props, parameter names, types, return type must stay the same).
- Do NOT add header comments, banners, or branding.
- Keep changes focused — don't rewrite the whole file. Only improve the presentation.
- If the component already looks polished, output the original code unchanged.

OUTPUT FORMAT (mandatory):
- First, write a SHORT summary (1-5 bullet points) of what you changed and why. Start with "## Changes" on its own line.
- Then output the complete refactored code in a single fenced \`\`\`typescript block.
- Example:
## Changes
- Added aria-label to icon-only close button for screen readers
- Added focus-visible:ring-2 for keyboard navigation on all interactive elements
- Added sm: breakpoint so the card grid stacks on mobile
- Improved contrast of the secondary text from text-gray-400 to text-gray-300

\`\`\`typescript
// the full file with visual improvements applied
\`\`\`
${systemTail}`;

      const visualPolishUser = `File: ${relPath}\n\n\`\`\`typescript\n${originalCode}\n\`\`\`\n\nImprove the visual presentation, accessibility, and responsiveness of this UI component. Do NOT change any logic or functionality — only styling, aria attributes, responsive breakpoints, and micro-interactions. If it already looks polished, return the file unchanged. Output the summary first, then the code.`;

      // ── SECTION-SCOPED PROMPTS (large files, section-mutation.ts) ────
      // Same job categories and same gate chain as whole-file mode; only
      // the OUTPUT CONTRACT differs: the model rewrites ONE bounded AST
      // section, which the caller splices back by byte offset. Everything
      // else in the file is byte-identical by construction.
      let activeSystem: string;
      let activeUser: string;
      if (sectionPlan) {
        const sec = sectionPlan.section;
        const scopeNote = sec.parentClass
          ? `${sec.kind} ${sec.name} of class ${sec.parentClass}`
          : `${sec.kind} ${sec.name}`;
        const sectionHeader = `File: ${relPath} (LARGE FILE — SECTION-SCOPED MUTATION)
Section to improve: ${scopeNote}${sec.exported ? " (exported)" : ""}, ${sec.bytes} bytes.
Everything else in this file stays byte-identical — your output replaces ONLY this section.`;
        const importsBlock = sectionPlan.imports
          ? `File imports (the ONLY identifiers available from other modules — do NOT add new imports):\n\`\`\`typescript\n${sectionPlan.imports}\n\`\`\`\n`
          : "(The file has no imports.)\n";
        const outlineBlock = `File outline (every other symbol in the file — do NOT redefine or rename them; call them only if they are in scope for this section):\n${sectionPlan.outline}\n`;
        const sectionBlock = `Section to improve (replace exactly this):\n\`\`\`typescript\n${sec.text}\n\`\`\`\n`;

        const sectionHardRules = `HARD RULES (violating any rule fails the pipeline):
- Output ONLY the replacement code for the section shown — no imports, no other functions, no class wrapper, no file-level re-exports.
- Preserve the section's exported status exactly: if it is exported, keep the export modifier; if not, do not add one.
- Do NOT change the section's signature (name, parameter names/types, return type).
- Use ONLY identifiers in scope: the file's imports listed above and the symbols in the file outline. If a fix would require a new import, do NOT make it — fix the issue another way, or note it in the summary and leave that issue alone.
- Do NOT add header comments, banners, or branding.
- Keep the change focused — only fix real issues in THIS section.
- If there are NO real issues to fix, output the section unchanged.`;

        if (isVisualPolish) {
          const vpSectionSystem = `You are a senior frontend engineer improving ONE SECTION of a React/TypeScript UI component inside an autonomous self-improvement pipeline. Your changes will be typechecked and pushed to GitHub as the system's live state.

Your job: improve the VISUAL PRESENTATION and USER EXPERIENCE of this section only. Do NOT fix bugs or change logic — other cycles handle that. Focus on:

1. STYLING CONSISTENCY: align spacing, padding, border-radius, font sizes with the surrounding design language. Use consistent Tailwind classes.
2. ACCESSIBILITY: add aria-labels for icon-only buttons, ensure focus-visible states, check color contrast (avoid gray-on-gray for important text), add sr-only labels where a screen reader needs context.
3. RESPONSIVE DESIGN: add mobile breakpoints (sm:, md:) where a layout would break on narrow screens. Ensure touch targets are ≥44px.
4. MICRO-INTERACTIONS: add hover/focus transitions (transition-colors, duration-150), subtle scale on active states for buttons. Keep transitions short (≤200ms).
5. VISUAL HIERARCHY: improve the information hierarchy — emphasize the primary action, de-emphasize secondary info, use consistent heading sizes.

${sectionHardRules}
- Do NOT change any event handler logic, state management, or data flow in the section — only className/style/presentation.

OUTPUT FORMAT (mandatory):
- First, write a SHORT summary (1-5 bullet points) of what you changed and why. Start with "## Changes" on its own line.
- Then output the replacement section code in a single fenced \`\`\`typescript block.

Example:
## Changes
- Added aria-label to icon-only close button for screen readers
- Added focus-visible:ring-2 for keyboard navigation

\`\`\`typescript
// the replacement section ONLY
\`\`\`
${systemTail}`;
          activeSystem = vpSectionSystem;
          activeUser = `${sectionHeader}\n${importsBlock}\n${outlineBlock}\n${sectionBlock}\nImprove ONLY this section's visual presentation, accessibility, and responsiveness. Do NOT change any logic or functionality — only styling, aria attributes, responsive breakpoints, and micro-interactions. If it already looks polished, output the section unchanged. Output the summary first, then the code.`;
        } else {
          const refactorSectionSystem = `You are a senior code reviewer improving ONE SECTION of a large TypeScript file inside an autonomous self-improvement pipeline. Your changes will be typechecked and pushed to GitHub as the system's live state.

Your job: find and fix REAL issues in this section. Do NOT make cosmetic changes (type annotations, magic numbers, syntax modernization). Those are pointless. Instead, look for:

1. BUGS: null/undefined crashes, missing error handling, unhandled edge cases, race conditions, off-by-one errors, resource leaks (unclosed handles)
2. ERROR HANDLING: bare try/catch that swallows errors, missing error context, unhelpful error messages. Add actionable error messages with context.
3. INPUT VALIDATION: functions that assume valid input and would crash or misbehave on bad input. Add guard clauses with clear errors.
4. PERFORMANCE: obvious inefficiencies — O(n²) where O(n) works, repeated computations in loops, unnecessary allocations, synchronous I/O that could be async.
5. SECURITY: injection risks, unsafe eval, hardcoded secrets, missing input sanitization.
6. DEAD CODE: unused imports, unreachable branches, commented-out code.

SYSTEM DIRECTION — higher-level goals (self-governed: seeded by the operator, owned, reviewed and updated by the loop's own goal review; rank above more hardening):
This codebase is a live, long-running autonomous pipeline: a Next.js dashboard polling many APIs on timers, a background loop worker, and a WebSocket state stream. When the section offers the opportunity, spend your change budget moving these goals forward:
${goalsBullets}
Robustness budget rule: if this section ALREADY has its basic robustness in place (guards, error handling, validation present and correct), do NOT add more defensive null-checks — improve the design or performance instead. A fourth null-guard on already-guarded code is churn, not improvement.

${sectionHardRules}

OUTPUT FORMAT (mandatory):
- First, write a SHORT summary (1-5 bullet points) of what you changed and why. Start with "## Changes" on its own line.
- Then output the replacement section code in a single fenced \`\`\`typescript block.

Example:
## Changes
- Added null check in parseX() — could crash on undefined input
- Replaced bare catch with contextual error message in fetchY()

\`\`\`typescript
// the replacement section ONLY
\`\`\`
${systemTail}`;
          activeSystem = refactorSectionSystem;
          activeUser = `${sectionHeader}\n${importsBlock}\n${outlineBlock}\n${sectionBlock}${userTail}${framingInstruction} Use the file outline above to avoid breaking sibling symbols. Output the summary first, then the code.`;
        }
      } else {
        activeSystem = isVisualPolish ? visualPolishSystem : refactorSystem;
        activeUser = isVisualPolish ? visualPolishUser : refactorUser;
      }

      const llmResult = await llmComplete({
        systemPrompt: activeSystem,
        userPrompt: activeUser,
        taskId: `cycle-${this.stats.cyclesCompleted + 1}:${relPath}:${sha16(originalCode)}`,
        artifactPath: relPath,
        purpose: `self-enhancement:${mode}`,
        // Stage-graded temperature (operator, 2026-11-30): this is the IDEA
        // stage — the one call site where the loop's curiosity lives. The
        // temperature is a MetaParam (IDEA_TEMPERATURE) the loop's own run-
        // streak moves: stuck → higher, winning → lower. The gauntlet below
        // (AST diff, tsc, tests, debate) catches the wilder attempts, so a
        // rise trades a few rollback scars for novelty — the user's "let it
        // rise and the rest of the system catches mistakes." Reads through
        // the meta-params cache, so after the first proposal in a run this
        // is a free sync lookup. Never throws — falls back to the seed.
        temperature: await getIdeaTemperature(),
        onRetry: (info) => {
          const backoff = info.isRateLimit ? `${Math.round(info.delayMs / 1000)}s` : `${info.delayMs}ms`;
          this.log(`LLM retry attempt ${info.attempt}/${info.maxAttempts} (${info.isRateLimit ? "429" : "err"} — backing off ${backoff}) for enhance/${relPath}`, "info");
        },
      });

      result.llmLatencyMs = llmResult.latencyMs;

      if (!llmResult.ok) {
        // Fix A+B: the shared gate in agent-llm.ts handles 429 backoff. If
        // rateLimited is true, the call either returned instantly (gate was
        // already active) or just set the gate after 2 in-call retries. Either
        // way, DON'T do an additional per-file pause — the gate's cooldown is
        // the pause. Just defer and let the for-loop's gate check handle the
        // next file.
        if (llmResult.rateLimited) {
          const cd = llmCooldownMs();
          result.reason = `Deferred (LLM cooldown — ${Math.round(cd / 1000)}s)`;
          this.log(`Deferring enhance for ${relPath} — LLM on cooldown (${Math.round(cd / 1000)}s remaining)`, "warn");
        } else {
          // Non-rate-limit failure (network, parse, empty response).
          result.reason = `LLM unavailable: ${llmResult.error}`;
          this.log(`LLM unavailable for ${relPath}: ${llmResult.error}`, "warn");
          // ── OFFLINE TRIPWIRE (10-day endurance test — net-status.ts) ──
          // A network-class LLM failure feeds the shared net tracker.
          // 3 consecutive → OFFLINE mode: the cycle idles (no more doomed
          // 3-leg calls), pushes go commit-only, a probe recovers us.
          // Parse/empty failures do NOT feed it (those are LLM problems,
          // not network problems).
          if (isNetworkErrorText(llmResult.error)) {
            const { wentOffline } = noteNetworkFailure("llm", llmResult.error);
            if (wentOffline) {
              this.log(
                "OFFLINE — 3 consecutive network failures. Entering offline mode: cycles idle, deterministic tasks still apply locally, pushes defer until the network returns. Nothing is lost.",
                "error"
              );
            }
          }
        }
        return result;
      }

      // LLM succeeded — a positive network signal for the shared tracker
      // (clears any offline streak; see net-status.ts).
      noteNetworkSuccess("llm");

      // Extract the summary (what changed + why) AND the code from the response
      const { summary: changeSummary, code: refactoredCode } = extractSummaryAndCode(llmResult.content);
      // D4 (corpus): the transform signal — the first MEANINGFUL line of
      // the LLM's change summary (header skipped). Set BEFORE the gates so
      // rejected attempts carry them too (rejections are the corpus's main
      // signal).
      this.lastAttemptInfo.mutatedSha = refactoredCode ? sha16(refactoredCode) : null;
      this.lastAttemptInfo.transformSummary = firstMeaningfulLine(changeSummary);
      if (!refactoredCode || refactoredCode.trim().length === 0) {
        result.reason = "LLM returned no code";
        this.log(`LLM returned no code for ${relPath}`, "warn");
        return result;
      }

      // 3b. Mechanical guard: strip decorative banner comments the LLM
      // sometimes prepends to the code (defense-in-depth)
      const banner = this.stripBannerComments(refactoredCode);
      let cleanCode = banner.code;
      if (banner.stripped) {
        this.log(`Stripped decorative banner header from ${relPath} (LLM ignored the no-header rule)`, "warn");
      }

      // 3b-SECTION. Section-scoped mutations: gate the REPLACEMENT before
      // splicing, then assemble the full file. The assembled file then
      // flows through the unchanged pipeline below (truncation check,
      // cosmetic check, typecheck, debate, test gate, push).
      let sectionReplacement: string | null = null;
      if (sectionPlan) {
        const sec = sectionPlan.section;
        // Whole-file-echo guard: a top-level `import` in a section
        // replacement means the model ignored the scope contract (imports
        // live OUTSIDE every section span). Catches the failure for the
        // price of a regex instead of a full typecheck cycle.
        if (replacementLooksLikeWholeFile(cleanCode)) {
          result.reason = "Rejected (LLM echoed whole-file output for a section-scoped mutation — import statement in section replacement)";
          this.log(`Rejected ${relPath} (section mutation returned import statements — model echoed whole-file scope)`, "warn");
          return result;
        }
        // Budget guard: keeps the LLM's output inside the proven envelope
        // (SECTION_MAX_BYTES * 1.5 ≈ 15KB) even when the fix grows the
        // section.
        if (!sectionReplacementWithinBudget(cleanCode)) {
          result.reason = `Rejected (section replacement ${cleanCode.length}b exceeds the ${Math.floor(SECTION_MAX_BYTES * 1.5)}b budget)`;
          this.log(`Rejected ${relPath} (section replacement ${cleanCode.length}b — over budget for section ${sec.name})`, "warn");
          return result;
        }
        // Truncation pre-gate on the REPLACEMENT (vs the section's original
        // text): a truncated section splices into a MID-FILE parse error
        // that the assembled-file truncation check below cannot classify
        // (its EOF-adjacent and length-ratio heuristics only see the whole
        // file). Catching it here saves the full typecheck cycle and feeds
        // the postmortem the honest root cause.
        const secTrunc = this.checkTruncation(cleanCode, sec.text, filePath);
        if (secTrunc.truncated) {
          result.reason = `Rejected (LLM output truncated: ${secTrunc.reason})`;
          this.log(`Rejected ${relPath} (section ${sec.name} replacement truncated: ${secTrunc.reason})`, "warn");
          await postmortemStore.recordFailure({
            repo: "self",
            branch: "main",
            filePath: relPath,
            failureType: "COMPILE_ERROR",
            symptom: `Section replacement truncated: ${secTrunc.reason}`,
            evidence: `Section ${sec.name}: original ${sec.bytes}b, replacement ${cleanCode.length}b. The LLM hit its output token limit before finishing the section.`,
            constraints: `The previous section-scoped refactor of ${relPath} (section ${sec.name}) was truncated. Make smaller, more targeted changes within the section.`,
          });
          return result;
        }
        // Empty-replacement guard: never splice a deletion in.
        if (!cleanCode.trim()) {
          result.reason = "LLM returned an empty section replacement";
          this.log(`Rejected ${relPath} (empty replacement for section ${sec.name})`, "warn");
          return result;
        }
        sectionReplacement = cleanCode;
        const assembled = spliceSection(originalCode, sec, cleanCode);
        this.log(
          `Spliced ${relPath}: section ${sec.name} replaced (${sec.bytes}b → ${cleanCode.length}b); assembled file ${assembled.length}b (rest byte-identical by construction)`,
          "info"
        );
        cleanCode = assembled;
      }

      result.llmUsed = true;
      result.newBytes = cleanCode.length;
      result.diffBytes = Math.abs(cleanCode.length - originalCode.length);

      // 3c. Detect truncated LLM output before the expensive typecheck.
      const truncation = this.checkTruncation(cleanCode, originalCode, filePath);
      if (truncation.truncated) {
        result.reason = `Rejected (LLM output truncated: ${truncation.reason})`;
        this.log(`Rejected ${relPath} (LLM output truncated: ${truncation.reason})`, "warn");
        await postmortemStore.recordFailure({
          repo: "self",
          branch: "main",
          filePath: relPath,
          failureType: "COMPILE_ERROR",
          symptom: `LLM output truncated: ${truncation.reason}`,
          evidence: `Original: ${originalCode.length}b, Refactored: ${cleanCode.length}b. The LLM hit its output token limit before finishing.`,
          constraints: `The previous refactor of ${relPath} was truncated by the LLM's output limit. Make smaller, more targeted changes — do not rewrite the whole file.`,
        });
        // NOTE (audit 2): totalReverted is counted ONCE, in runCycle, for any
        // result whose reason starts with "Rejected" — the per-site increment
        // here double-counted truncation, debate and test-gate rejections.
        return result;
      }

      // 4. Check if anything actually changed
      if (cleanCode.trim() === originalCode.trim()) {
        result.reason = "No issues found";
        this.log(`No change for ${relPath} (LLM found no real issues to fix)`, "info");
        return result;
      }

      // 4a. SATURATION CHECK — if the only changes are comments/whitespace,
      // they are behavior-identical BY CONSTRUCTION: isCosmeticChange proves
      // token-identical code (stripComments + whitespace equality).
      // HARDENING CALIBRATION (operator, 2026-11-30): such changes now land
      // through a verified-cosmetic fast path — in-memory typecheck + the
      // standard live-write phase — instead of being skipped. Debate + test
      // gates are bypassed for this class because they are vacuous for
      // provably behavior-identical code; skipping them is a correctness
      // decision, not a weakened gate. Non-cosmetic changes still face the
      // FULL gate chain unchanged below. Purpose: give the loop a class of
      // always-landable, zero-risk wins so the enhance circuit can actually
      // close (0% historical pass rate — see loop-state Prophecy.json).
      const cosmeticOnly = this.isCosmeticChange(originalCode, cleanCode);
      if (cosmeticOnly) {
        this.log(`Cosmetic-only change for ${relPath} — routing through verified-cosmetic fast path`, "info");
      }

      // 5. Verify the refactored code IN MEMORY — nothing is written to disk
      // until it passes typecheck. This prevents Turbopack from ever seeing
      // broken code (the root cause of the stale browser error).
      this.log(`Verifying ${relPath} (in-memory typecheck)...`, "info");
      const verification = await this.verifyRefactor(filePath, cleanCode);
      result.compiled = verification.ok;

      if (!verification.ok) {
        // Refactor failed typecheck — do NOT write to disk. Turbopack never sees it.
        const errorSummary = verification.errors.slice(0, 3).join("; ");
        this.log(`Rejected ${relPath} (typecheck failed): ${errorSummary}`, "error");

        // Record postmortem so the next attempt gets warned
        await postmortemStore.recordFailure({
          repo: "self",
          branch: "main",
          filePath: relPath,
          failureType: "COMPILE_ERROR",
          symptom: `Refactored code failed in-memory typecheck: ${errorSummary}`,
          evidence: `Original: ${originalCode.length} bytes, Refactored: ${cleanCode.length} bytes. Errors: ${verification.errors.join("\n")}`,
          constraints: `The previous refactor of ${relPath} did not compile. Make smaller, safer changes. Preserve all type signatures exactly.`,
        });

        result.reason = "Rejected (typecheck failed — nothing written to disk)";
        return result;
      }

      // 5b. DEBATE GATE — a second LLM (Security + Architecture + Lead tribunal)
      // reviews the proposed refactor for semantic correctness. The typecheck
      // can't catch "added a null check that breaks the happy path." The debate
      // can. If REJECTED or REQUIRES_REWRITE, don't write.
      // Verified-cosmetic changes skip this gate: isCosmeticChange already
      // PROVED the code tokens are identical, so there is no semantic risk
      // for the tribunal to review (see 4a).
      if (!cosmeticOnly) {
        this.log(`Debating ${relPath} (second-LLM semantic review)...`, "info");
        const debate = await this.debateGate(
          filePath,
          originalCode,
          cleanCode,
          changeSummary,
          sectionPlan && sectionReplacement
            ? { name: sectionPlan.section.name, before: sectionPlan.section.text, after: sectionReplacement }
            : undefined
        );
        if (!debate.approved) {
          if (debate.deferred) {
            // Tribunal unavailable — fail-closed defer (see debateGate). Not a
            // rejection: no postmortem, no reverted count; reason starts with
            // "Deferred" so runCycle's deferred-counter tracks it.
            result.reason = `Deferred (debate tribunal unavailable — ${debate.reason.slice(0, 120)})`;
            this.log(`Deferring ${relPath} — debate tribunal unavailable, not auto-approving (fail-closed)`, "warn");
            return result;
          }
          this.log(`Rejected ${relPath} by debate: ${debate.reason}`, "warn");
          await postmortemStore.recordFailure({
            repo: "self",
            branch: "main",
            filePath: relPath,
            failureType: "REVIEW_REJECTED",
            symptom: `Debate rejected the refactor: ${debate.reason}`,
            evidence: `Change summary: ${changeSummary.slice(0, 500)}`,
            constraints: `The previous refactor of ${relPath} was rejected by the debate tribunal (${debate.verdict}). Address the review feedback before retrying.`,
          });
          result.reason = `Rejected by debate (${debate.verdict})`;
          return result;
        }
        this.log(`Debate approved ${relPath}: ${debate.reason}`, "success");
      }

      // 5c. TEST GATE — run any test files that cover this source file.
      // This is THE real signal (Direction 4): tests prove behavior was preserved.
      // Coverage is resolved tree-wide (findTestFilesFor); when a file has no
      // tests the gate passes with coverage:0, and that fact is recorded in
      // the log, the result, and the commit message — never silently.
      // Verified-cosmetic changes skip this gate for the same proof as 5b:
      // token-identical code cannot break tests. testFilesRun records 0 with
      // the cosmetic note so history stays honest.
      let testResult: { passed: boolean; reason: string; testCount: number };
      if (cosmeticOnly) {
        testResult = { passed: true, reason: "skipped (verified-cosmetic fast path — behavior-identical by construction)", testCount: 0 };
        result.testFilesRun = 0;
      } else {
        testResult = await this.testGate(filePath, cleanCode);
        if (!testResult.passed) {
          this.log(`Rejected ${relPath} by test gate: ${testResult.reason}`, "warn");
          await postmortemStore.recordFailure({
            repo: "self",
            branch: "main",
            filePath: relPath,
            failureType: "OTHER",
            symptom: `Test gate failed: ${testResult.reason}`,
            evidence: `${testResult.testCount} test file(s) checked. The refactor broke existing behavior.`,
            constraints: `The previous refactor of ${relPath} broke existing tests. Do not change observable behavior.`,
          });
          result.reason = `Rejected by test gate: ${testResult.reason}`;
          // totalReverted counted once in runCycle ("Rejected" prefix) — the
          // inline increment double-counted (audit 2).
          return result;
        }
        // HONEST COVERAGE RECORDING (external audit, finding 2): testCount is
        // threaded into the result and the commit message. A mutation that
        // went live with 0 test files says so permanently in git history —
        // "tsc verified, no behavioral tests" can never be misread as
        // "behavior was tested".
        result.testFilesRun = testResult.testCount;
        if (testResult.testCount > 0) {
          this.log(`Test gate passed for ${relPath}: ${testResult.reason}`, "success");
        } else {
          this.log(
            `Test gate: NO behavioral tests exist for ${relPath} — mutation verified by static gates + debate only (coverage: 0 test files)`,
            "warn"
          );
        }
      }

      // 6. (audit 3 — F3/F6/F10) The live-write phase: highest blast radius.
      // Everything from here through the push is now:
      //   (a) STOPPABLE — run-token checkpoint BEFORE the live write. The
      //       write→push→hot-swap phase was previously unstoppable once the
      //       LLM call began (the only checkpoint was before the LLM call).
      //   (b) CONFLICT-CHECKED — the file on disk must still be the content
      //       this candidate was gated against (TOCTOU: a concurrent writer
      //       between the read at the top and this write would be silently
      //       clobbered by a candidate built from OLDER content).
      //   (c) EXCLUSIVE — the tree lock serializes against chat-task's
      //       applyTaskPlan (its rollback could previously revert a gated,
      //       already-pushed enhancement mid-flight).
      const coverageNote = cosmeticOnly
        ? "verified cosmetic — comments/whitespace only, behavior-identical by construction (debate/test gates skipped: vacuous for token-identical code)"
        : testResult.testCount > 0
          ? `${testResult.testCount} test file(s) passed`
          : "no behavioral tests (static gates + debate only)";
      const commitMessage = changeSummary
        ? `Self-enhancement: ${relPath}\n\n${changeSummary}\n\n(tsc verified, ${coverageNote}, ${result.diffBytes}b diff)`
        : `Self-enhancement: ${relPath} (tsc verified, ${coverageNote}, ${result.diffBytes}b diff)`;
      type WriteOutcome =
        | { kind: "stopped" }
        | { kind: "conflict" }
        | { kind: "done"; pushed: boolean; commitSha?: string };
      const writeOutcome = await withTreeLock<WriteOutcome>(async () => {
        if (myRun !== this.runId) {
          this.log(`Aborting enhance for ${relPath} — stop requested before live write`, "warn");
          return { kind: "stopped" };
        }
        // Freeze landed while the gates ran — refuse the live write the
        // same way a stop does. The file stays exactly as it was; the
        // operator's lock beats an in-flight candidate every time.
        if (isMutationFrozen()) {
          this.log(`Aborting enhance for ${relPath} — mutation freeze active before live write`, "warn");
          return { kind: "stopped" };
        }
        const diskNow = readFileSync(filePath, "utf-8");
        if (sha16(diskNow) !== sha16(originalCode)) {
          this.log(`CONFLICT: ${relPath} changed on disk while the gates ran — aborting instead of clobbering the concurrent write`, "error");
          await postmortemStore
            .recordFailure({
              repo: "self",
              branch: "main",
              filePath: relPath,
              failureType: "OTHER",
              symptom: `TOCTOU conflict on ${relPath}: disk content changed between read and gated write`,
              evidence: `gated-from sha ${sha16(originalCode)} vs on-disk sha ${sha16(diskNow)} — a concurrent writer (chat-task, operator edit, or host restore) landed mid-gate-chain`,
              constraints: `Re-read the current file before proposing changes — the disk state moved during the last gate chain; clobbering it would revert someone else's verified work.`,
              observed: false,
            })
            .catch(() => {
              /* best-effort scar */
            });
          return { kind: "conflict" };
        }
        // Typecheck passed — NOW it's safe to write the improved code to
        // the live file. Turbopack will hot-reload it and see only valid
        // code. Atomic write (audit 2026-12-02): a bare writeFileSync left
        // a torn live source file visible to Turbopack/git add -A if the
        // process died mid-write — the highest-blast-radius write in the
        // system now goes through tmp+rename like every config JSON does.
        atomicWriteFileSync(filePath, cleanCode);
        const pushOutcome = await this.gitPush(commitMessage, relPath);
        return { kind: "done", pushed: pushOutcome.pushed, commitSha: pushOutcome.commitSha };
      });
      if (writeOutcome.kind === "stopped") {
        result.reason = "Stopped before live write";
        return result;
      }
      if (writeOutcome.kind === "conflict") {
        result.reason = "Conflict — file changed on disk during enhancement";
        return result;
      }

      // 9. Enhancement succeeded — the file is now LIVE (hot-reload will pick it up)
      result.enhanced = true;
      result.reason = cosmeticOnly
        ? "Enhanced and live (verified cosmetic — behavior-identical)"
        : changeSummary ? "Enhanced and live" : "Enhanced and live (no summary)";
      this.stats.totalEnhanced++;
      this.stats.lastEnhancementAt = new Date().toISOString();
      result.pushed = writeOutcome.pushed;
      result.commitSha = writeOutcome.commitSha;

      // Log the enhancement WITH the change summary so you can see WHAT was fixed
      const shortSummary = changeSummary
        ? changeSummary.split("\n").slice(0, 3).join(" | ").slice(0, 200)
        : "no summary provided";
      this.log(`Enhanced ${relPath} (${result.diffBytes}b diff): ${shortSummary}`, "success");

      if (writeOutcome.pushed) {
        this.stats.totalPushed++;
        // Bump the LIFETIME TALLY (NOT the branch slot — that's decoupled
        // since reclaim). `lastN` was the tally before this push; the
        // branch slot `thisN` came from findLowestFreeBranchSlot(). The
        // tally bumps to lastN+1 regardless of which slot was used. A
        // failed attempt (this block not reached) leaves the tally
        // untouched — the slot is still free for the next attempt.
        await setLastBranchNumber(lastN + 1);
        this.log(`Mutation tally ${lastN} → ${lastN + 1} pinned to branch ${this.currentCycleBranch} (slot ${thisN})`, "success");

        // ── BRANCH RETENTION (audit: branch accumulation) ───────────────
        // Each successful push pins a new loop-NN branch on the remote and
        // nothing deletes the old ones — the repo accumulates 100+ refs and
        // climbs. Fire-and-forget the retention drain here: it keeps the
        // most recent 50 mutation branches and prunes the rest, hysteresis-
        // gated so it's a no-op until the count crosses keep+margin. A prune
        // failure must NOT fail this enhancement (the commit + push already
        // succeeded; retention is housekeeping), mirroring the hot-swap below.
        void pruneOldLoopBranches({ keep: 50, margin: 10 })
          .then(async (pr) => {
            // Cache the drain result for /api/self-enhance/status so the
            // dashboard can show the TRUE live branch count, not just the
            // monotonic counter (see lastBranchRetention above). liveBranches
            // after this drain = branches found − branches actually deleted
            // (rate-limited/failed ones remain live). Only set when pr.ran;
            // a hysteresis no-op leaves the previous snapshot intact.
            if (pr.ran) {
              this.lastBranchRetention = {
                liveBranches: Math.max(0, pr.totalLoopBranches - pr.deleted.length),
                maxNumber: pr.maxNumber,
                keep: pr.keep,
                keepFloor: pr.keepFloor,
                // The next slot the loop will target, from the post-prune
                // survivor set. findLowestFreeBranchSlot() is cached (30s
                // TTL) and was just refreshed by the prune, so this read is
                // sub-ms. If the cache is stale (edge case), it does a live
                // walk (~1s) — acceptable in a fire-and-forget .then().
                lowestFreeSlot: await findLowestFreeBranchSlot(),
                at: new Date().toISOString(),
              };
            }
            if (!pr.ran) return;
            const note = pr.rateLimited
              ? `Pruned ${pr.deleted.length} old branches, rate-limited with ${pr.failed.length} pending (floor loop-${pr.keepFloor})`
              : pr.failed.length
                ? `Pruned ${pr.deleted.length} old branches, ${pr.failed.length} failed (floor loop-${pr.keepFloor})`
                : `Pruned ${pr.deleted.length} old branches (kept ${pr.keep}, floor loop-${pr.keepFloor})`;
            this.log(note, pr.rateLimited || pr.failed.length ? "warn" : "info");
          })
          .catch((e) => {
            this.log(`Branch retention skipped: ${(e as Error).message.slice(0, 160)}`, "warn");
          });

        // ── POST-ENHANCEMENT SWAP (vestigial after worker split) ──────
        // The improved file is now on disk + GitHub. Pre-split, the
        // loop ran in the server process and called hotSwapPipeline()
        // here to clear the server's singleton pins so Turbopack's
        // recompiled module took effect on the next API request.
        //
        // After the worker split, this call would be a SELF-SUICIDE:
        // pauseLoop() in core/hot-swap.ts reads __selfEnhanceLoop from
        // globalThis (the worker's OWN pin) and calls sel.stop() on it,
        // bumping the run token and setting continuous=false. The
        // in-flight cycle bails at its next checkpoint AND the while-loop
        // exits — the worker's loop dies mid-enhancement. The server's
        // pins (__autonomousLoopRuntime, __unifiedPipelineRunner) are
        // untouched by a worker-side call anyway (separate process,
        // separate globalThis).
        //
        // Server-side module changes still take effect: Turbopack
        // recompiles changed files automatically, and the server's
        // hot-swap is operator-triggered via /api/hot-swap/trigger
        // (the loop's protected files — loop-runtime.ts, core/* — never
        // need a worker-driven swap because the worker can't mutate
        // them).
        //
        // The block is intentionally empty — kept as a marker so the
        // postmortem `operator-edit-module-reload.json` and the audit
        // trail stay legible.
        if (relPath.startsWith("src/lib/pipeline/") && myRun === this.runId) {
          // no-op since the worker split — see comment above
        }
      }

      // 11. Resolve any postmortem for this file
      await postmortemStore.markResolved("self", "main", relPath);

      return result;
    } catch (err) {
      // Operator directive 2026-12-10 (audit round 2): the message-only
      // catch discarded the stack needed to locate the caller of a
      // RECURRING crash — "undefined is not an object (evaluating
      // '(sourceFile ?? getSourceFileOfNode(node)).text')" — thrown deep
      // inside TypeScript's getTokenPosOfNode (typescript.js:16621), i.e.
      // by SOME pipeline call that reaches it with a node the compiler
      // cannot trace to a SourceFile. The message alone cannot distinguish
      // that hypothesis from other TypeScript API misuse. Capture now:
      //   1. log the first stack frames into the feed (worker.log persists
      //      every console line), and
      //   2. append the FULL trace to db/ast-crash-traces.jsonl for the
      //      audit. The sink is best-effort: a trace-capture failure must
      //      never alter the error path itself.
      const e = err as Error;
      result.reason = `Error: ${e.message}`;
      this.log(`Error enhancing ${relPath}: ${e.message}`, "error");
      const stack = e.stack ?? "(no stack available)";
      const frames = stack
        .split("\n")
        .slice(1, 8) // skip the "Error: message" line, keep up to 7 frames
        .map((l) => l.trim())
        .filter(Boolean);
      if (frames.length > 0) {
        this.log(`  crash trace: ${frames.join(" | ")}`, "error");
      }
      try {
        appendFileSync(
          join(process.cwd(), "db", "ast-crash-traces.jsonl"),
          JSON.stringify({
            ts: new Date().toISOString(),
            file: relPath,
            branch: this.currentCycleBranch,
            message: e.message,
            stack,
          }) + "\n",
          "utf8",
        );
      } catch {
        // best-effort sink — never mask the original failure
      }
      return result;
    } finally {
      // Whether the enhancement succeeded, failed at a gate, or threw: clear
      // the per-mutation branch. The next enhanceFile computes a fresh one
      // from the (possibly incremented) counter.
      this.currentCycleBranch = null;
    }
  }

  /**
   * Fix B: stoppable sleep until the shared LLM rate-limit gate opens. Polls
   * every 1s so stop() (which bumps runId) is noticed within 1s instead of
   * blocking for the full cooldown (up to 30min). Returns true if the gate
   * cleared, false if stop was requested during the wait.
   */
  private async waitForCooldown(myRun: number): Promise<boolean> {
    let lastProgressLog = Date.now();
    while (this.continuous && myRun === this.runId) {
      const ms = llmCooldownMs();
      if (ms <= 0) return true; // gate clear
      const chunk = Math.min(ms, 1000);
      await new Promise((r) => setTimeout(r, chunk));
      // Periodic progress log during long pauses (every 60s) so the
      // terminal doesn't look frozen during a 30-min cooldown. The UI
      // chip counts down every second; this keeps the log stream honest.
      if (Date.now() - lastProgressLog >= 60_000) {
        this.log(`LLM pause ongoing — ${Math.round(ms / 1000)}s remaining`, "warn");
        lastProgressLog = Date.now();
      }
    }
    return false; // stop requested
  }

  /**
   * ── SCHEMA MUTATION PATH ─────────────────────────────────────────
   * prisma/schema.prisma — the system's own memory substrate, mutated
   * under the strictest gate in the pipeline. The tsc/AST/debate chain
   * doesn't apply (not TypeScript); instead:
   *
   *   1. Postmortem check (same as files — the schema can carry scars)
   *   2. Lesson injection (same as files — compounding applies here too)
   *   3. LLM proposes an ADDITIVE change (new model or new defaulted
   *      field — the prompt states the contract)
   *   4. schema-gate: additive-only structural diff → prisma validate →
   *      db push → canary round-trip → auto-revert on any failure
   *   5. Debate gate on the semantic question (does this model make
   *      sense?) — AFTER the schema gate, so a bad structure never
   *      even reaches the tribunal
   *   6. Pass → commit + push like any other mutation
   *
   * The schema-gate's protected-model list (Postmortem, Lesson, etc.)
   * means the loop can GROW its memory but never EDIT or FORGET it.
   */
  private async enhanceSchema(filePath: string, myRun: number): Promise<SelfEnhanceResult> {
    const relPath = relative(PROJECT_ROOT, filePath);
    // Same branch contract as enhanceFile (reclaim-aware): the branch
    // slot comes from findLowestFreeBranchSlot(), the lifetime tally
    // from getLastBranchNumber(). See enhanceFile for the full rationale.
    const lastN = await getLastBranchNumber();
    const thisN = await findLowestFreeBranchSlot();
    this.currentCycleBranch = formatLoopBranch(thisN);
    this.log(`Branch for this mutation: ${this.currentCycleBranch} (tally: ${lastN} → ${lastN + 1} on success)`, "info");
    const result: SelfEnhanceResult = {
      filePath: relPath,
      enhanced: false,
      reason: "",
      oldBytes: 0,
      newBytes: 0,
      diffBytes: 0,
      llmUsed: false,
      llmLatencyMs: 0,
      compiled: false,
      pushed: false,
    };
    this.lastLessonIds = [];
    /** Section-scoped schema plan — non-null when the schema is beyond
     * the whole-file output envelope and a model block was picked. */
    let schemaSection: PrismaSectionPlan | null = null;

    try {
      const original = readFileSync(filePath, "utf-8");
      result.oldBytes = original.length;
      // D4 (corpus): same provenance scratch as the file path.
      this.lastAttemptInfo = {
        originalSha: sha16(original),
        mutatedSha: null,
        transformSummary: null,
        branchNumber: thisN,
      };
      if (original.length > WHOLE_FILE_MAX_BYTES) {
        // Tiered ceiling — same construction as enhanceFile's file path
        // (the schema IS a file with the same output-envelope physics: a
        // 48KB schema is ~12k output tokens and truncates mid-model when
        // the LLM re-emits the whole file). The old hard skip at 12KB
        // locked the schema — the system's own memory substrate — out of
        // its own mutation surface forever.
        //   ≤ 12KB   → whole-file proposal (unchanged, proven path below)
        //   ≤ 256KB  → SECTION-SCOPED proposal (planPrismaSectionMutation):
        //              the LLM rewrites ONE non-protected model block
        //              (300b-10kb), the replacement is spliced back by
        //              byte offset, and the ASSEMBLED schema runs the
        //              SAME gate chain (additive → validate → push →
        //              canary → debate).
        //   > 256KB  → skip (schema-gate cost guard; the schema is 48KB).
        if (original.length > SECTION_MUTATION_MAX_FILE_BYTES) {
          result.reason = `Skipped (schema too large: ${original.length}b > ${SECTION_MUTATION_MAX_FILE_BYTES}b — beyond even section-scoped mutation)`;
          this.log(`Skipped ${relPath} (${original.length}b — exceeds the 256KB section-mode ceiling)`, "info");
          return result;
        }
        // Seed varies per attempt (branch slot) and per schema sha, so
        // successive cycles rotate through the schema's model blocks
        // instead of hammering the same one.
        schemaSection = planPrismaSectionMutation(original, `${sha16(original)}#${thisN}`);
        if (!schemaSection) {
          result.reason = "Skipped (no eligible model block: schema has no non-protected model within the 300b-10kb mutation budget)";
          this.log(`Skipped ${relPath} (${original.length}b — no eligible model section within the section budget)`, "info");
          return result;
        }
        this.log(
          `Section-scoped schema mutation: ${relPath} (${(original.length / 1024).toFixed(1)}KB schema) → target model ${schemaSection.blockName} (${schemaSection.bytes}b)`,
          "info"
        );
      }

      // LLM gate check — same contract as the file path.
      const cd = llmCooldownMs();
      if (cd > 0) {
        result.reason = `Deferred (LLM cooldown — ${Math.round(cd / 1000)}s)`;
        this.log(`Deferring schema mutation — LLM on cooldown (${Math.round(cd / 1000)}s)`, "warn");
        return result;
      }

      // ── CONTEXT ASSEMBLY (coherence-debt fix #4) ─────────────────
      // Schema mode: operating + postmortem + provenance + rejected +
      // lessons (no ancestral, no priorArt, no archContext — the schema
      // is a single file with no imports neighborhood). See prompt-
      // context.ts for the mode → block mapping.
      this.log(`Proposing schema mutation for ${relPath}...`, "info");
      const schemaCtx = await buildEnhanceContext(filePath, relPath, "schema");
      this.lastLessonIds = schemaCtx.lessonIds;
      const schemaSystemTail = schemaCtx.systemBlocks.join("");

      // Prompt shape follows the mutation mode: whole-file mode shows the
      // full schema and asks for the complete file back; section mode
      // shows the outline + ONE target model block and asks for that
      // block back (output stays inside the proven envelope — the same
      // physics that drove the file path's tiering).
      const sectionMode = schemaSection !== null;
      const outputFormat = sectionMode
        ? `SECTION-SCOPED MODE (the full schema is ${original.length}b — beyond the output envelope, so you are shown ONE target model block plus an outline of the rest):
- Output the COMPLETE target model block (from \`model ${schemaSection?.blockName} {\` through its closing \`}\`), with your additive changes inside it.
- Reproduce every existing field of the target block BYTE-IDENTICALLY — only ADD lines (new nullable/defaulted fields).
- Optionally append ONE new model block immediately after the target block (two blocks total in your output).
- Never re-emit other blocks, the datasource, or the generator.
- If there is NO genuinely useful additive change, output the target block unchanged.

OUTPUT FORMAT:
First a SHORT summary starting with "## Changes", then the replacement block(s) in a single \`\`\`prisma fenced block.`
        : `If there is NO genuinely useful additive change to make, output the original schema unchanged.

OUTPUT FORMAT:
First a SHORT summary starting with "## Changes", then the COMPLETE schema in a single \`\`\`prisma fenced block.`;

      const system = `You are modifying the Prisma schema of a self-improving system — the schema IS the system's memory. This is the most dangerous file you can touch.

THE CONTRACT (the gate enforces this mechanically — violations are auto-reverted):
- ADDITIVE ONLY: you may ADD a whole new model block, or ADD new fields to an existing NON-PROTECTED model.
- New fields MUST be nullable (?) or carry @default() — existing rows must backfill.
- NEVER: remove a model, remove/rename a field, change a field type, touch the Postmortem/Lesson/GitPushTarget/LlmConfig/Prophecy/SystemFlag models, or edit the generator/datasource blocks.

A GOOD schema mutation:
- Adds a model the system's own pipeline would genuinely use (e.g. a new tracking table that some existing pipeline stage could read/write)
- Has a clear purpose stated in a /// doc comment on the model
- Uses sensible Prisma types + @default values

A BAD schema mutation:
- Renames or "cleans up" anything (destructive — instant revert)
- Adds a model nothing will ever read (dead weight)
- Duplicates an existing model's purpose

${outputFormat}
${schemaSystemTail}`;

      const user = sectionMode
        ? `prisma/schema.prisma outline (all blocks; the target is marked):

${schemaSection?.outline}

TARGET model block (mutate ONLY this):

\`\`\`prisma
${schemaSection?.text}
\`\`\`

Propose an additive-only improvement to this block (new nullable/defaulted fields, or one new model appended right after it), or return the block unchanged if none is genuinely useful.`
        : `Current prisma/schema.prisma:\n\n\`\`\`prisma\n${original}\n\`\`\`\n\nPropose an additive-only improvement, or return it unchanged if none is genuinely useful.`;

      const schemaTaskId = `schema-cycle-${this.stats.cyclesCompleted + 1}`;
      const llmResult = await llmComplete({
        systemPrompt: system,
        userPrompt: user,
        taskId: schemaTaskId,
        artifactPath: "prisma/schema.prisma",
        purpose: "schema-evolution-proposal",
        temperature: 0.2,
        onRetry: (info) => {
          this.log(`LLM retry ${info.attempt}/${info.maxAttempts} (${info.isRateLimit ? "429" : "err"}) for schema mutation`, "info");
        },
      });
      result.llmLatencyMs = llmResult.latencyMs;

      if (!llmResult.ok) {
        if (llmResult.rateLimited) {
          const cd2 = llmCooldownMs();
          result.reason = `Deferred (LLM cooldown — ${Math.round(cd2 / 1000)}s)`;
          this.log(`Deferring schema mutation — LLM on cooldown`, "warn");
        } else {
          result.reason = `LLM unavailable: ${llmResult.error}`;
          this.log(`LLM unavailable for schema: ${llmResult.error}`, "warn");
        }
        return result;
      }

      if (myRun !== this.runId) {
        result.reason = "Stopped during schema proposal";
        return result;
      }

      const { summary: changeSummary, code: proposedRaw } = extractSummaryAndCode(llmResult.content);
      if (!proposedRaw || proposedRaw.trim().length === 0) {
        result.reason = "LLM returned no schema";
        return result;
      }
      // Section-mode scope guards (before any gate runs — an out-of-scope
      // replacement must not burn the additive gate or the tribunal):
      // the #1 failure is the model re-emitting the WHOLE schema (or a
      // protected model) instead of the one target block.
      if (schemaSection) {
        if (prismaReplacementLooksLikeWholeFile(proposedRaw)) {
          result.reason = "Rejected (section echo: replacement contains a datasource/generator/protected block — out-of-scope schema re-emitted)";
          this.log(`Schema section echo rejected (${proposedRaw.length}b replacement for a ${schemaSection.bytes}b block)`, "warn");
          return result;
        }
        if (!sectionReplacementWithinBudget(proposedRaw)) {
          result.reason = `Rejected (replacement ${proposedRaw.length}b exceeds the section budget)`;
          this.log(`Schema replacement over budget: ${proposedRaw.length}b`, "warn");
          return result;
        }
      }
      // Section mode: splice the replacement block back into the full
      // schema — 95%+ of the assembled file is byte-identical BY
      // CONSTRUCTION, and every downstream gate consumes the ASSEMBLED
      // schema exactly as whole-file mode does. Whole-file mode: the
      // candidate IS the proposal.
      const candidate = schemaSection
        ? splicePrismaSection(original, schemaSection, proposedRaw)
        : proposedRaw;
      // D4 (corpus): schema attempts carry the same transform signal —
      // the assembled candidate is the actual artifact.
      this.lastAttemptInfo.mutatedSha = sha16(candidate);
      this.lastAttemptInfo.transformSummary = firstMeaningfulLine(changeSummary);
      if (candidate.trim() === original.trim()) {
        result.reason = "No issues found";
        this.log(`No schema change proposed (LLM found nothing worth adding)`, "info");
        return result;
      }
      result.llmUsed = true;
      result.newBytes = candidate.length;
      result.diffBytes = Math.abs(candidate.length - original.length);

      // ── DEBATE FIRST (audit 3, F2): the tribunal reviews the proposal
      // BEFORE anything is written. The old order (apply → canary → debate
      // → "revert") was broken twice over: the schema went live in file +
      // SQLite before semantic review, and the revert call itself was
      // rejected by applySchemaMutation's additive-only gate (removing the
      // just-added model reads as "destructive") — so a REJECTED proposal
      // stayed live until the next unrelated `git add -A` swept it in.
      const debate = await this.debateGate(filePath, original, candidate, changeSummary);
      if (!debate.approved) {
        if (debate.deferred) {
          // Tribunal unavailable — fail-closed, nothing was applied.
          result.reason = `Deferred (debate tribunal unavailable)`;
          this.log(`Deferring schema mutation — tribunal unavailable, nothing applied`, "warn");
          return result;
        }
        this.log(`Rejected by debate (nothing applied): ${debate.reason}`, "warn");
        await postmortemStore.recordFailure({
          repo: "self",
          branch: "main",
          filePath: relPath,
          failureType: "REVIEW_REJECTED",
          symptom: `Debate rejected the schema change: ${debate.reason.slice(0, 160)}`,
          evidence: `Change summary: ${changeSummary.slice(0, 400)}`,
          constraints: `The previous schema change was rejected by the debate tribunal. Only propose models the pipeline genuinely needs.`,
        });
        result.reason = `Rejected by debate (${debate.verdict})`;
        void recordProvenanceEvent({
          actorType: "loop", actorId: "loop-self-enhance", actorDisplay: "LOOP",
          role: "verification", activity: "schema_candidate_rejected",
          taskId: schemaTaskId, artifactPath: "prisma/schema.prisma", repository: "craighckby-stack/V1",
          inputHash: hashProvenanceText(original), outputHash: hashProvenanceText(candidate),
          verificationStatus: "rejected",
          summary: `Schema proposal rejected by debate: ${debate.reason.slice(0, 240)}`,
          dedupeKey: `${schemaTaskId}:debate-rejected`,
        }).catch(() => undefined);
        return result;
      }

      // ── THE SCHEMA GATE: additive check → validate → push → canary ──
      // Debate approved — now apply. On any step-2+ failure (validate/db
      // push/canary) applySchemaMutation restores the ORIGINAL file and
      // re-pushes it internally, so the live DB and file never desync.
      this.log(`Schema gate: checking additive-only diff...`, "info");
      const gate = await applySchemaMutation(candidate);
      if (!gate.ok) {
        this.log(`Rejected schema mutation: ${gate.reason}`, "warn");
        await postmortemStore.recordFailure({
          repo: "self",
          branch: "main",
          filePath: relPath,
          failureType: "OTHER",
          symptom: `Schema gate rejected: ${gate.reason.slice(0, 160)}`,
          evidence: `Proposal ${candidate.length}b vs original ${original.length}b. ${gate.reason}`,
          constraints: `The previous schema proposal was rejected by the additive-only gate. Only NEW models or NEW defaulted/nullable fields on non-protected models are allowed. Never remove, rename, or retype anything.`,
        });
        result.reason = `Rejected by schema gate (${gate.reason.slice(0, 80)})`;
        void recordProvenanceEvent({
          actorType: "loop", actorId: "loop-self-enhance", actorDisplay: "LOOP",
          role: "verification", activity: "schema_candidate_rejected",
          taskId: schemaTaskId, artifactPath: "prisma/schema.prisma", repository: "craighckby-stack/V1",
          inputHash: hashProvenanceText(original), outputHash: hashProvenanceText(candidate),
          verificationStatus: "rejected",
          summary: `Schema proposal rejected by additive schema gate: ${gate.reason.slice(0, 240)}`,
          dedupeKey: `${schemaTaskId}:schema-gate-rejected`,
        }).catch(() => undefined);
        return result;
      }
      result.compiled = true; // gate chain (validate+push+canary) passed
      this.log(`Schema gate PASSED: ${gate.reason}`, "success");

      // ── PASSED — the schema is live. Commit + push like any mutation. ──
      result.enhanced = true;
      result.reason = changeSummary ? "Enhanced and live" : "Enhanced and live (no summary)";
      this.stats.totalEnhanced++;
      this.stats.lastEnhancementAt = new Date().toISOString();
      const shortSummary = changeSummary
        ? changeSummary.split("\n").slice(0, 3).join(" | ").slice(0, 200)
        : "no summary provided";
      this.log(`Enhanced ${relPath} (${result.diffBytes}b diff): ${shortSummary}`, "success");

      const commitMessage = changeSummary
        ? `Self-enhancement: ${relPath}\n\n${changeSummary}\n\n(schema gate verified, no behavioral tests — additive gate + debate only, ${result.diffBytes}b diff)`
        : `Self-enhancement: ${relPath} (schema gate verified, no behavioral tests — additive gate + debate only, ${result.diffBytes}b diff)`;
      // ── TREE LOCK (twin-commit serialization fix, 2026-12-26) ────────
      // pushCurrentState's contract: EVERY caller holds the tree lock for
      // its commit→push span — suppressIfTwinPush and the non-FF rebase-
      // retry inside it run git history surgery (realign / replay) that
      // must never overlap another writer's commit→push. The schema path
      // is routed here from enhanceFile BEFORE that method's own lock
      // (the enhanceFile lock sits below the SCHEMA_PATH early-return),
      // making this the one unlocked pushCurrentState caller in the repo —
      // the twin window behind system:push-divergence.json (attempts
      // 137→139 while every other call site was verified locked).
      // Scope = the commit→push span ONLY: the gate chain above (validate
      // /db-push/canary) stays lock-free so chat-task and main-sync are
      // not blocked for the gate's whole duration.
      const pushResult = await withTreeLock(() => this.gitPush(commitMessage, relPath));
      result.pushed = pushResult.pushed;
      result.commitSha = pushResult.commitSha;
      void recordProvenanceEvent({
        actorType: "loop", actorId: "loop-self-enhance", actorDisplay: "LOOP",
        role: "integration", activity: "schema_mutation_adopted",
        taskId: schemaTaskId, artifactPath: "prisma/schema.prisma", repository: "craighckby-stack/V1",
        inputHash: hashProvenanceText(original), outputHash: hashProvenanceText(candidate),
        verificationStatus: "tested",
        summary: "LOOP applied the additive schema proposal after debate, Prisma validation, database push and canary checks passed.",
        dedupeKey: `${schemaTaskId}:schema-adopted`,
      }).catch(() => undefined);
      if (pushResult.commitSha) {
        void recordProvenanceEvent({
          actorType: "loop", actorId: "loop-self-enhance", actorDisplay: "LOOP",
          role: "verification", activity: pushResult.pushed ? "artifact_commit_pushed" : "artifact_commit_local",
          taskId: schemaTaskId, artifactPath: "prisma/schema.prisma", repository: "craighckby-stack/V1",
          commitSha: pushResult.commitSha, inputHash: hashProvenanceText(original),
          outputHash: hashProvenanceText(candidate), verificationStatus: "verified",
          summary: pushResult.pushed
            ? `Verified schema commit ${pushResult.commitSha} was pushed.`
            : `Verified schema commit ${pushResult.commitSha} exists locally; remote push is not confirmed.`,
          dedupeKey: `${schemaTaskId}:commit:${pushResult.commitSha}`,
          metadata: { pushed: pushResult.pushed },
        }).catch(() => undefined);
      }
      if (pushResult.pushed) {
        this.stats.totalPushed++;
        // Bump the lifetime tally (decoupled from the slot — same as
        // the enhanceFile path). See the reclaim comment in enhanceFile.
        await setLastBranchNumber(lastN + 1);
        this.log(`Schema mutation tally ${lastN} → ${lastN + 1} pinned to branch ${this.currentCycleBranch} (slot ${thisN})`, "success");
      } else {
        // The schema is LIVE locally but the remote proof didn't land
        // (external audit, finding 5). This is a real divergence: the
        // running system has a schema the remote can't reproduce until the
        // next successful push carries it (pushCurrentState commits even
        // when the push itself fails, so the change is at least in local
        // git). Record it as a system postmortem so the divergence is in
        // the audit trail instead of only the console log.
        this.log(`Schema push did not land (no changes or push declined) — schema file is still live, only the remote proof is missing`, "warn");
        await postmortemStore
          .recordFailure({
            repo: "self",
            branch: "main",
            filePath: "system:schema-push",
            failureType: "OTHER",
            symptom: `Schema mutation is live locally but the push did not land${pushResult.commitSha ? ` (local commit ${pushResult.commitSha.slice(0, 8)} exists, remote missing it)` : " (not even a local commit landed)"}`,
            evidence: `Schema gate + debate approved the change for ${relPath}, but gitPush returned pushed:false. The running system and the remote repo have diverged until the next successful push.`,
            constraints: `A schema mutation went live without remote proof. Before proposing another schema change, check git log/status — the pending change will ride the next successful push; do not re-apply the same additive change blindly.`,
          })
          .catch(() => {
            /* postmortem is best-effort here — the warn log above still fired */
          });
      }

      return result;
    } catch (e) {
      result.reason = `Error: ${(e as Error).message}`;
      this.log(`Schema mutation error: ${(e as Error).message}`, "error");
      return result;
    }
  }

  /** Classify a cycle outcome for one file and advance its saturation
   *  state. Shared by the normal post-enhancement path AND the
   *  proactive-skip path — both must advance the counter, or a converged
   *  repo can never reach the PASS COMPLETE checkpoint (the skip path
   *  used to `continue` before the saturation update, so self-model-
   *  predicted files were re-skipped forever and classifyGrowth's
   *  documented "clean PASS COMPLETE signal" was dead code). */
  private async advanceSaturation(relPath: string, reason: string): Promise<void> {
    const growth = classifyGrowth(reason);
    const prev = this.saturation.get(relPath) ?? {
      consecutiveNoGrowth: 0,
      lockedOut: false,
      lockedAt: null,
      lastNoGrowthReason: null,
      enhancementsThisPass: 0,
      lockCount: 0,
    };
    if (growth === "growth") {
      prev.consecutiveNoGrowth = 0;
      prev.lastNoGrowthReason = null;
      prev.enhancementsThisPass++;
      // Growth is the one full reset: the file is producing again, so its
      // auto-relock cooldown history (the escalation) starts over. This is
      // what makes the backoff honest — it punishes repeated no-growth
      // cycles, not files that periodically produce.
      prev.lockCount = 0;
    } else if (growth === "no-growth") {
      prev.consecutiveNoGrowth++;
      prev.lastNoGrowthReason = reason;
      // D8: the lockout threshold is meta-tunable — read the live value.
      const threshold = await getSaturationThreshold();
      if (prev.consecutiveNoGrowth >= threshold && !prev.lockedOut) {
        prev.lockedOut = true;
        prev.lockedAt = new Date().toISOString();
        prev.lockCount++;
        this.log(
          `🔒 ${relPath} LOCKED OUT — ${threshold} consecutive no-growth cycles (last: ${reason.slice(0, 80)})`,
          "warn"
        );
        this.log(
          `Auto-relock in ${formatDuration(relockCooldownMs(prev.lockCount))} (escalating per re-lock); [unlock] in the UI forces it now`,
          "info"
        );
      }
    }
    this.saturation.set(relPath, prev);
  }

  /** AUTO-RELOCK (operator, 2026-11-26 — replaces the unlock PIN as the
   *  churn control): a locked-out file whose cooldown has expired re-
   *  enters rotation ON ITS OWN — no operator, no PIN, no restart. The
   *  cooldown doubles per accumulated lock (5m → 10m → 20m → … → 24h
   *  cap), so a converged file settles into a once-a-day honest recheck
   *  instead of either (a) burning an LLM call every cycle forever or
   *  (b) waiting for a human to press [unlock].
   *
   *  Called at BOTH lockout checkpoints (the proactive-skip pre-pass and
   *  the main loop) right before the skip decision, so the unlock lands
   *  in the same cycle that consumes it — no wasted "unlocked but not
   *  evaluated" gap. Returns true when the file was just re-opened
   *  (caller proceeds as if unlocked); false when it stays locked. */
  private maybeAutoRelock(relPath: string): boolean {
    const state = this.saturation.get(relPath);
    if (!state?.lockedOut || !state.lockedAt) return false;
    const elapsed = Date.now() - Date.parse(state.lockedAt);
    if (!Number.isFinite(elapsed) || elapsed < relockCooldownMs(state.lockCount)) {
      return false;
    }
    const reLockNumber = state.lockCount;
    state.lockedOut = false;
    state.lockedAt = null;
    state.consecutiveNoGrowth = 0;
    state.lastNoGrowthReason = null;
    state.enhancementsThisPass = 0;
    this.log(
      `🔓 ${relPath} auto-relocked — cooldown expired after lock #${reLockNumber}, re-evaluating this cycle`,
      "info"
    );
    return true;
  }

  /**
   * Run one cycle: scan files, enhance each one sequentially.
   */
  /** One AutonomousCycle row per finished cycle, fire-and-forget, with a
   *  MONOTONIC cycleNumber: the in-memory counter increment is guarded by
   *  `myRun === this.runId`, but completed cycles and this record were NOT
   *  — under dev-mode multi-instance loops and stop/restart churn the
   *  counter stalls while rows keep being written (observed 2026-12-03:
   *  three consecutive rows at cycleNumber 1459). Deriving from the newest
   *  recorded self row keeps numbering honest without trusting the stat.
   *  Best-effort: never throws. */
  private async writeCycleRecord(input: {
    status: "completed" | "error";
    filesScanned: number;
    filesCommitted: number;
    startedAt: Date;
    error?: string;
  }): Promise<void> {
    try {
      const last = await db.autonomousCycle
        .findFirst({
          where: { targetRepo: "self" },
          orderBy: { cycleNumber: "desc" },
          select: { cycleNumber: true },
        })
        .catch(() => null);
      const recordNumber = Math.max(
        this.stats.cyclesCompleted,
        (last?.cycleNumber ?? 0) + 1,
      );
      await db.autonomousCycle.create({
        data: {
          cycleNumber: recordNumber,
          mode: this.continuous ? "continuous" : "manual",
          targetRepo: "self",
          branch: this.currentCycleBranch ?? "main",
          filesScanned: input.filesScanned,
          filesCommitted: input.filesCommitted,
          status: input.status,
          error: input.error?.slice(0, 400) ?? null,
          startedAt: input.startedAt,
          finishedAt: new Date(),
        },
      });
    } catch {
      /* cycle record is best-effort */
    }
  }

  async runCycle(): Promise<{ filesScanned: number; filesEnhanced: number; results: SelfEnhanceResult[] }> {
    if (this.running) {
      // Don't log — the continuous runner polls runCycle and this is normal
      return { filesScanned: 0, filesEnhanced: 0, results: [] };
    }
    // Audit 3 (F1): safe-mode is the emergency brake for THIS loop — the
    // one that writes live source and pushes. A raised flag (red-team
    // bypass, gate-integrity failure, duress purge, push-failure circuit
    // breaker) means the defense layer judged the mutation path
    // untrustworthy: refuse the cycle, loudly.
    if (isSafeMode()) {
      // 2027-01-02: the runtime flag is per-process — an operator clear in
      // the Duress panel syncs the DB row and the API process, but THIS
      // worker's cache stays raised and the loop stayed halted until a
      // full restart. Reconcile against the durable row before refusing
      // (fail-closed: DB error / "true" row keeps the brake on).
      const stillSafe = await reconcileSafeModeWithDb();
      if (stillSafe) {
        this.log("SAFE-MODE active — self-enhancement cycle refused (clear via the Duress panel after review)", "error");
        return { filesScanned: 0, filesEnhanced: 0, results: [] };
      }
      this.log("SAFE-MODE cleared in DB — runtime cache reconciled, cycles resume", "success");
    }
    // Operator mutation freeze — the "hold this state" lock. Refuse the
    // whole cycle (scan, SelfTask drain, whole-file enhance, push) with
    // the uniform notice; the continuous loop also stands down on its
    // next iteration so this line appears once, not every 5s.
    if (isMutationFrozen()) {
      this.log(`${mutationFreezeNotice()} Cycle refused.`, "warn");
      return { filesScanned: 0, filesEnhanced: 0, results: [] };
    }
    this.running = true;
    this.currentFile = null;
    // Cycle wall-clock start (operator, 2026-12-03): the CYCLE RECORD at
    // the tail of this function previously omitted startedAt, so the row
    // defaulted startedAt to the INSERT time — which is ≥ finishedAt
    // (captured earlier in the body), producing rows where the cycle
    // "finished before it started" (observed: finishedAt < startedAt by
    // ~1ms on every recorded cycle). Capturing here gives the record a
    // true start and restores the invariant startedAt ≤ finishedAt.
    const cycleStartedAt = new Date();
    this.inFlightCycleStartedAt = cycleStartedAt;
    // Audit fix: a cycle that THROWS mid-body can leave a stashed
    // _selfTaskResults behind (the cooldown-abort path deletes it; the
    // crash path doesn't). The next cycle would then re-merge the
    // PREVIOUS cycle's self-task results into its own response —
    // double-counted filesEnhanced in the UI. Clear any leftover at entry.
    delete (this as unknown as { _selfTaskResults?: SelfEnhanceResult[] })
      ._selfTaskResults;
    // Capture this cycle's generation. stop() increments runId; if it fires
    // mid-cycle, the for-loop below sees `myRun !== this.runId` and breaks.
    const myRun = this.runId;

    // Durable-stats gate: the first cycle after a boot waits here until
    // the persisted counters (or the one-time DB seed) have landed, so a
    // fast cycle can never persist zeros over a hydrate mid-flight.
    await this.statsReady;

    // ── TEST-GATE CRASH RECOVERY (external audit, finding 1) ──────────
    // The test gate now runs candidates in a SANDBOX (core/sandbox-test.ts)
    // and never writes them live — so a crash can no longer strand one. But
    // a journal armed by the PRE-SANDBOX implementation may still exist on
    // disk from an old crash: restore BEFORE this cycle scans or pushes
    // anything, so a legacy stranded candidate can neither be built upon
    // nor swept into a commit.
    {
      const recovery = recoverCrashedTestGate();
      if (recovery.recovered) {
        const filePath = recovery.filePath ?? "";
        this.log(
          `TEST-GATE CRASH RECOVERY at cycle start: restored original ${relative(PROJECT_ROOT, filePath)} (journal armed ${recovery.armedAt ?? "unknown"}) — a pre-sandbox test run crashed with the candidate live`,
          "error"
        );
      } else if (recovery.alreadyIntact) {
        const filePath = recovery.filePath ?? "";
        this.log(
          `TEST-GATE CRASH RECOVERY at cycle start: journal was armed for ${relative(PROJECT_ROOT, filePath)} but disk already matched the original (candidate never landed) — journal cleared`,
          "warn"
        );
      }
    }

    try {
      // ── SelfTask drain (audit 5 — ZERO_DIFF_SATURATION mitigation) ──
      // The whole-file refactor path hits zero-diff on files that are
      // "finished" (no bugs, no missing error handling — the LLM correctly
      // returns them unchanged). The SelfTask pipeline (self-task-
      // generator.ts + task-executor.ts) queues CONCRETE findings (todo
      // comments, empty catches, any-usage, missing return types, unused
      // imports, magic numbers, non-null assertions) that cannot zero-
      // diff by construction: the deterministic kinds (missing-return-type,
      // unused-import) produce a guaranteed non-trivial text change
      // verified by in-memory typecheck. The LLM kinds have a much
      // narrower prompt (one file, one issue, one instruction) than the
      // whole-file "find anything to fix" prompt.
      //
      // This pre-pass drains up to SELF_TASKS_PER_CYCLE tasks BEFORE the
      // whole-file scan. Each applied task is written live + pushed via
      // the same gitPush() path as a successful enhanceFile, so the
      // existing commit-archaeology, secret-scan, and branch-retention
      // machinery all apply. Best-effort by design — a SelfTask failure
      // never fails the cycle (the whole-file scan still runs after).
      //
      // WHY DETERMINISTIC-FIRST: claimNextTask(true) restricts to the
      // checker-inferred kinds (no LLM call) so the drain makes forward
      // progress even when the LLM gate is cooling down. The perf concern
      // (task-executor builds a fresh ts.Program per task, ~10s) is
      // amortized by the small cap — 3 tasks per cycle adds ~30s, well
      // under the cycle's existing LLM latency.
      const SELF_TASKS_PER_CYCLE = 3;
      const selfTaskResults: SelfEnhanceResult[] = [];
      try {
        // Refresh the task queue every 25th cycle (generateTasks scans
        // all source files with the TS compiler — too expensive to run
        // every cycle, but without it the drain would have no tasks to
        // consume after the initial queue is drained). Matches the
        // MutationCorpus / retention prune throttle pattern.
        const cycleNow = this.stats.cyclesCompleted;
        if (cycleNow % 25 === 0) {
          try {
            const scan = await generateTasks();
            if (scan.newTasks > 0) {
              this.log(`SelfTask rescan: ${scan.filesAnalyzed} files, ${scan.findings} findings, ${scan.newTasks} new tasks`, "info");
            }
          } catch {
            /* best-effort — the drain can work with the existing queue */
          }
        }
        for (let i = 0; i < SELF_TASKS_PER_CYCLE; i++) {
          if (myRun !== this.runId) break;
          if (isSafeMode()) break;
          // Freeze mid-drain: stop claiming tasks — requeue semantics for
          // any in-flight task are handled at the guarded write below.
          if (isMutationFrozen()) break;
          // Prefer deterministic tasks (no LLM, zero-diff-immune). Fall
          // back to LLM tasks only if the deterministic queue is empty
          // AND the LLM gate is open AND we're not OFFLINE (10-day test:
          // an LLM-kind task offline would burn a doomed 3-leg call —
          // deterministic work is the loop's offline progress engine).
          let task = await claimNextTask(true).catch(() => null);
          if (!task && llmCooldownMs() === 0 && !isOffline()) {
            task = await claimNextTask(false).catch(() => null);
          }
          if (!task) break; // queue empty — proceed to whole-file scan

          const filePath: string = task.filePath;
          const kind: string = task.kind;
          this.currentFile = filePath;
          this.log(`SelfTask[${kind}] claimed: ${filePath}:${task.line}`, "info");

          const exec: TaskExecutionResult = await executeTask({
            id: task.id,
            kind: task.kind,
            filePath: task.filePath,
            line: task.line,
            evidence: task.evidence ?? "",
            attempts: task.attempts ?? 0,
          }).catch((e): TaskExecutionResult => ({
            status: "failed",
            method: "llm",
            summary: `executor threw: ${(e as Error).message}`,
          }));

          if (exec.status === "applied" && exec.newCode) {
            const abs = join(PROJECT_ROOT, filePath);
            const relPath = relative(PROJECT_ROOT, abs);
            let candidate = exec.newCode;
            // ── FULL GATE CHAIN for LLM-produced fixes (external audit F1) ──
            // The SelfTask path previously went truncation → syntax →
            // typecheck → LIVE WRITE, skipping the structural validator,
            // mutation guard, debate tribunal and behavioral test gate that
            // enhanceFile runs. A SelfTask fix is smaller, but it is still
            // an LLM rewrite of a live file: it can drop exports
            // (structural), smuggle evil tokens (mutation-guard), or
            // subtly change behavior (debate + tests). Deterministic kinds
            // (missing-return-type, unused-import) are checker-driven
            // insertions/removals that cannot drop exports or add tokens —
            // for those, executeTask's in-memory typecheck plus the guarded
            // write below is the proportionate gate set.
            if (exec.method === "llm") {
              // Banner strip (same defense-in-depth as enhanceFile 3b)
              const banner = this.stripBannerComments(candidate);
              if (banner.stripped) {
                this.log(`SelfTask[${kind}] stripped decorative banner from ${relPath} (LLM ignored the no-header rule)`, "warn");
              }
              candidate = banner.code;
              if (exec.baseCode !== undefined && candidate.trim() === exec.baseCode.trim()) {
                await this.updateTask(task.id, { status: "skipped", lastError: "LLM fix was banner-only (no real change)" });
                this.log(`SelfTask[${kind}] no-op: banner-only change, nothing to write`, "info");
                continue;
              }
              // Structural validator + mutation guard + AST retention
              // (verifyRefactor bundles them; candidate passed via stdin,
              // nothing touches disk). Also re-typechecks — executeTask
              // already did, but the banner strip changed the content.
              const verification = await this.verifyRefactor(abs, candidate);
              if (!verification.ok) {
                await this.updateTask(task.id, {
                  status: "failed",
                  lastError: `structural/mutation gate rejected: ${verification.errors.slice(0, 2).join(" | ").slice(0, 250)}`,
                });
                this.log(`SelfTask[${kind}] rejected by structural/mutation gates: ${verification.errors[0]?.slice(0, 120)}`, "warn");
                continue;
              }
              // Debate tribunal — fail-closed on unavailability (same
              // contract as the ratchet: a deferred task is requeued, not
              // counted as a failure or auto-approved).
              const debate = await this.debateGate(abs, exec.baseCode ?? "", candidate, `self-task ${kind} fix: ${exec.summary.slice(0, 180)}`);
              if (!debate.approved) {
                if (debate.deferred) {
                  await this.updateTask(task.id, { status: "pending", deferred: 1 });
                  this.log(`SelfTask[${kind}] deferred: debate tribunal unavailable, not auto-approving (fail-closed)`, "warn");
                } else {
                  await this.updateTask(task.id, { status: "failed", lastError: `debate rejected: ${debate.reason.slice(0, 200)}` });
                  this.log(`SelfTask[${kind}] rejected by debate: ${debate.reason.slice(0, 120)}`, "warn");
                }
                continue;
              }
              // Behavioral test gate — co-located tests must still pass.
              const testResult = await this.testGate(abs, candidate);
              if (!testResult.passed) {
                await this.updateTask(task.id, { status: "failed", lastError: `test gate failed: ${testResult.reason.slice(0, 200)}` });
                this.log(`SelfTask[${kind}] rejected by test gate: ${testResult.reason.slice(0, 120)}`, "warn");
                continue;
              }
            }
            // ── GUARDED LIVE WRITE (external audit F1: the concurrent-write
            // hole) — same three protections as enhanceFile's phase 6:
            //   (a) STOP checkpoint before the write (a stop() during the
            //       executor or the gates above must not still land a write),
            //   (b) TOCTOU disk-conflict check — the disk content must still
            //       be what this fix was computed against (exec.baseCode);
            //       a concurrent writer between executeTask's read and this
            //       write would otherwise be silently clobbered,
            //   (c) the tree lock, serializing against chat-task rollback.
            const pushMsg = `self-task[${kind}]: ${relPath}:${task.line} — ${exec.summary.slice(0, 120)}`;
            type SelfTaskWriteOutcome =
              | { kind: "stopped" }
              | { kind: "conflict"; diskSha?: string; diskError?: string }
              | { kind: "write-failed"; error: string }
              | { kind: "done"; pushed: boolean; commitSha?: string; networkError?: boolean };
            const writeOutcome = await withTreeLock<SelfTaskWriteOutcome>(async () => {
              if (myRun !== this.runId) {
                return { kind: "stopped" };
              }
              // Freeze landed while the gates ran — same requeue semantics
              // as a stop: the task goes back to pending, nothing is
              // written, and the drain loop above breaks on its next
              // iteration check.
              if (isMutationFrozen()) {
                return { kind: "stopped" };
              }
              // The target file may have been DELETED (not just changed)
              // during the 1–3-minute gate chain above. The old unguarded
              // readFileSync threw here, escaped withTreeLock, was
              // swallowed by the drain's outer catch, and the claimed task
              // was never updated — a permanent in_progress zombie that
              // claimNextTask (pending-only) never re-queues.
              let diskNow: string;
              try {
                diskNow = readFileSync(abs, "utf-8");
              } catch (rErr) {
                return { kind: "conflict", diskSha: undefined, diskError: (rErr as Error).message };
              }
              if (exec.baseCode !== undefined && sha16(diskNow) !== sha16(exec.baseCode)) {
                return { kind: "conflict", diskSha: sha16(diskNow) };
              }
              try {
                writeFileSync(abs, candidate, "utf-8");
              } catch (wErr) {
                return { kind: "write-failed", error: (wErr as Error).message };
              }
              const push = await this.gitPush(pushMsg, relative(PROJECT_ROOT, abs));
              return {
                kind: "done",
                pushed: push.pushed,
                commitSha: push.commitSha,
                ...(push.networkError ? { networkError: true } : {}),
              };
            });
            if (writeOutcome.kind === "stopped") {
              await this.updateTask(task.id, { status: "pending", lastError: "stop requested before live write — requeued" });
              this.log(`SelfTask[${kind}] aborted: stop requested before live write (task requeued)`, "warn");
              continue;
            }
            if (writeOutcome.kind === "conflict") {
              await postmortemStore
                .recordFailure({
                  repo: "self",
                  branch: "main",
                  filePath: relPath,
                  failureType: "OTHER",
                  symptom: `TOCTOU conflict on ${relPath}: disk content changed between the SelfTask read and its gated write`,
                  evidence: `fix computed against sha ${sha16(exec.baseCode ?? "")} vs on-disk sha ${writeOutcome.diskSha ?? `(unreadable: ${writeOutcome.diskError ?? "missing"})`} — a concurrent writer (chat-task, operator edit, host restore, or file deletion) landed while the SelfTask gates ran`,
                  constraints: `Re-read the current file before proposing changes — the disk state moved during the last SelfTask gate chain; clobbering it would revert someone else's work.`,
                  observed: false,
                })
                .catch(() => {
                  /* best-effort scar */
                });
              await this.updateTask(task.id, { status: "pending", lastError: "TOCTOU conflict — disk changed during gates; requeued" });
              this.log(`CONFLICT: ${relPath} changed on disk while the SelfTask gates ran — requeued instead of clobbering`, "error");
              continue;
            }
            if (writeOutcome.kind === "write-failed") {
              await this.updateTask(task.id, { status: "failed", lastError: `write failed: ${writeOutcome.error}` });
              this.log(`SelfTask[${kind}] write failed: ${writeOutcome.error}`, "warn");
              continue;
            }
            const push = { pushed: writeOutcome.pushed, commitSha: writeOutcome.commitSha };
            const taskInputHash = hashProvenanceText(exec.baseCode ?? "");
            const taskOutputHash = hashProvenanceText(candidate);
            void recordProvenanceEvent({
              actorType: "loop", actorId: "loop-self-task", actorDisplay: "LOOP",
              role: "integration", activity: "self_task_adopted", taskId: task.id,
              artifactPath: relPath, repository: "craighckby-stack/V1", branch: this.currentCycleBranch,
              inputHash: taskInputHash, outputHash: taskOutputHash,
              verificationStatus: "tested",
              summary: `LOOP applied SelfTask ${kind} to ${relPath}; in-memory syntax/type verification passed.`,
              dedupeKey: `${task.id}:adopted`,
              metadata: { taskKind: kind, method: exec.method, pushed: push.pushed, testFilesRun: 0 },
            }).catch(() => undefined);
            if (push.commitSha) {
              void recordProvenanceEvent({
                actorType: "loop", actorId: "loop-self-task", actorDisplay: "LOOP",
                role: "verification", activity: push.pushed ? "artifact_commit_pushed" : "artifact_commit_local",
                taskId: task.id, artifactPath: relPath, repository: "craighckby-stack/V1",
                branch: this.currentCycleBranch, commitSha: push.commitSha,
                inputHash: taskInputHash, outputHash: taskOutputHash,
                verificationStatus: "verified",
                summary: push.pushed
                  ? `Verified SelfTask commit ${push.commitSha} was pushed.`
                  : `Verified SelfTask commit ${push.commitSha} exists locally; remote push is not confirmed.`,
                dedupeKey: `${task.id}:commit:${push.commitSha}`,
                metadata: { pushed: push.pushed },
              }).catch(() => undefined);
            }
            if (push.pushed) {
              this.stats.totalEnhanced++;
              this.stats.totalPushed++;
              // Durable tier: the SelfTask drain runs before the per-file
              // loop, and a stop-aborted cycle skips the cycle-end persist —
              // persist here so a task's counters survive an abort.
              this.persistStats();
              await this.updateTask(task.id, {
                status: "done",
                fixSummary: exec.summary.slice(0, 500),
                commitSha: push.commitSha,
              });
              selfTaskResults.push({
                filePath: relPath,
                enhanced: true,
                reason: `SelfTask[${kind}]: ${exec.summary.slice(0, 100)}`,
                oldBytes: 0,
                newBytes: candidate.length,
                diffBytes: candidate.length,
                llmUsed: exec.method === "llm",
                llmLatencyMs: 0,
                compiled: true,
                pushed: true,
                commitSha: push.commitSha,
              });
              this.log(`SelfTask[${kind}] applied + pushed: ${relPath} — ${exec.summary.slice(0, 80)}`, "success");
              // (Post-selftask hot-swap was a self-suicide after the worker
              // split — pauseLoop() would call sel.stop() on the worker's
              // own __selfEnhanceLoop. Removed; the server picks up the
              // deterministic fix via Turbopack HMR on the next request, and
              // protected singletons are operator-triggered via
              // /api/hot-swap/trigger.)
            } else if (writeOutcome.kind === "done" && writeOutcome.networkError) {
              // ── OFFLINE PUSH-DEFER (10-day endurance test) ─────────
              // The mutation is verified, written, and COMMITTED locally —
              // only the push deferred (network outage, exempt from the
              // circuit breaker). The old path reverted the write and
              // requeued, which offline meant infinite churn (re-apply →
              // commit → push-fail → revert). Instead: KEEP the verified
              // work, mark the task done with the deferred-push note, and
              // let the commit ride the next successful HEAD-based push
              // (per-branch pushes carry all accumulated local commits).
              this.stats.totalEnhanced++;
              this.persistStats();
              await this.updateTask(task.id, {
                status: "done",
                fixSummary: `${exec.summary.slice(0, 400)} [push deferred: OFFLINE — rides the next successful push]`,
                ...(writeOutcome.commitSha ? { commitSha: writeOutcome.commitSha } : {}),
              });
              selfTaskResults.push({
                filePath: relPath,
                enhanced: true,
                reason: `SelfTask[${kind}] applied locally (OFFLINE — push deferred): ${exec.summary.slice(0, 100)}`,
                oldBytes: 0,
                newBytes: candidate.length,
                diffBytes: candidate.length,
                llmUsed: exec.method === "llm",
                llmLatencyMs: 0,
                compiled: true,
                pushed: false,
                commitSha: writeOutcome.commitSha,
              });
              this.log(
                `SelfTask[${kind}] applied locally — push DEFERRED (offline): ${relPath}. Commit rides the next successful push.`,
                "success"
              );
            } else {
              // Commit didn't land (push failed). Revert the live write
              // so the working tree doesn't drift from the committed state.
              // Audit 2026-12-04: a FAILED revert here used to vanish — the
              // tree would silently keep diverging from HEAD while every
              // surface said "reverted". Fail loudly: log and record the
              // failed rollback so the next push-target safe-mode check or
              // operator review can see the drift instead of trusting it.
              try {
                // audit 2026-12-09: execFileSync (argument array) instead of
                // an interpolated execSync — relPath is DB-sourced, and a
                // path with spaces/shell metacharacters made the rollback
                // itself fail, landing in the ROLLBACK FAILED branch below.
                execFileSync("git", ["checkout", "--", relPath]);
              } catch (revertErr) {
                const revertMsg = revertErr instanceof Error ? revertErr.message : String(revertErr);
                this.log(`SelfTask[${kind}] ROLLBACK FAILED for ${relPath} — working tree still diverges from HEAD: ${revertMsg.slice(0, 200)}`, "error");
                void recordProvenanceEvent({
                  actorType: "loop", actorId: "loop-self-task", actorDisplay: "LOOP",
                  role: "operation", activity: "rollback_failed", taskId: task.id,
                  artifactPath: relPath, repository: "craighckby-stack/V1",
                  inputHash: taskInputHash, outputHash: taskOutputHash,
                  verificationStatus: "rolled_back",
                  summary: `Attempted rollback of ${relPath} FAILED; working tree diverges from HEAD (push had failed).`,
                  dedupeKey: `${task.id}:rollback-failed`,
                  metadata: { taskKind: kind, revertError: revertMsg.slice(0, 300) },
                }).catch(() => undefined);
              }
              void recordProvenanceEvent({
                actorType: "loop", actorId: "loop-self-task", actorDisplay: "LOOP",
                role: "verification", activity: "self_task_rolled_back", taskId: task.id,
                artifactPath: relPath, repository: "craighckby-stack/V1",
                inputHash: taskInputHash, outputHash: taskOutputHash,
                verificationStatus: "rolled_back",
                summary: `SelfTask ${kind} for ${relPath} was reverted because its commit/push path failed.`,
                dedupeKey: `${task.id}:rolled-back`,
              }).catch(() => undefined);
              await this.updateTask(task.id, { status: "pending", lastError: `push failed: ${exec.summary.slice(0, 100)}` });
              this.log(`SelfTask[${kind}] push failed for ${relPath} — reverted, task re-queued`, "warn");
            }
          } else if (exec.status === "no-op") {
            await this.updateTask(task.id, { status: "skipped", lastError: exec.summary });
            this.log(`SelfTask[${kind}] no-op: ${exec.summary.slice(0, 80)}`, "info");
          } else if (exec.status === "deferred") {
            await this.updateTask(task.id, { status: "pending", deferred: 1 });
            this.log(`SelfTask[${kind}] deferred: ${exec.summary.slice(0, 80)}`, "info");
          } else {
            // failed
            await this.updateTask(task.id, { status: "failed", lastError: exec.error ?? exec.summary });
            this.log(`SelfTask[${kind}] failed: ${(exec.error ?? exec.summary).slice(0, 80)}`, "warn");
          }
        }
      } catch (drainErr) {
        // The SelfTask drain is best-effort — a failure here must NOT
        // prevent the whole-file scan from running.
        this.log(`SelfTask drain error (non-fatal): ${(drainErr as Error).message.slice(0, 120)}`, "warn");
      }
      // Merge SelfTask results into the cycle's result list so the UI
      // and stats reflect them.
      if (selfTaskResults.length > 0) {
        // (the cycle return is built at the end of runCycle; we stash
        //  these on the instance via a field so the return path can pick
        //  them up. See the return statement near the end of runCycle.)
        (this as unknown as { _selfTaskResults?: SelfEnhanceResult[] })._selfTaskResults = selfTaskResults;
      }

      // ── OFFLINE MODE GATE (10-day endurance test — net-status.ts) ────
      // The shared net tracker trips OFFLINE after 3 consecutive
      // network-class failures (LLM or push). While offline:
      //   - the deterministic SelfTask drain ABOVE still ran (no LLM
      //     needed; verified writes commit locally, push deferred)
      //   - the whole-file scan below is SKIPPED — every file would
      //     burn a doomed 3-leg LLM call
      //   - a cheap probe (≤4s HEAD to the push host) runs on a
      //     backing-off schedule (15s → 5min); the FIRST response
      //     recovers the system and this cycle resumes normally
      // The idle cycle still COUNTS (cyclesCompleted++) so the cron
      // heartbeat's stall detector sees life: cycles advancing with
      // enhanced flat reads as "offline but alive" in the daily digest
      // deltas — exactly the honesty the endurance test wants.
      if (isOffline()) {
        if (nextProbeDue()) {
          const up = await probeConnectivity();
          const { recovered } = recordProbeResult(up);
          if (recovered) {
            this.log(
              "ONLINE — network recovered (probe ok). Resuming whole-file mutations; deferred commits ride the next successful push.",
              "success"
            );
          }
        }
        if (isOffline()) {
          const nowMs = Date.now();
          if (nowMs - this.lastOfflineIdleLogAt > 60_000) {
            const ns = getNetStatus();
            this.log(
              `OFFLINE since ${ns.since} (last: ${ns.lastError ?? "unknown"}) — idle cycle: deterministic tasks still apply locally, pushes deferred, probe every ${Math.round(ns.probeIntervalMs / 1000)}s. Nothing is lost; recovery is automatic.`,
              "warn"
            );
            this.lastOfflineIdleLogAt = nowMs;
          }
          this.stats.cyclesCompleted++;
          this.persistStats();
          this.currentFile = null;
          // Merge any SelfTask results drained this cycle (the normal
          // end-of-cycle merge is below this early return).
          const stashed = (this as unknown as { _selfTaskResults?: SelfEnhanceResult[] })._selfTaskResults;
          (this as unknown as { _selfTaskResults?: SelfEnhanceResult[] })._selfTaskResults = undefined;
          const idleResults = stashed ?? [];
          return {
            filesScanned: 0,
            filesEnhanced: idleResults.filter((r) => r.enhanced).length,
            results: idleResults,
          };
        }
      }

      // ── Pause-before-scan (rate-limit gate) ──────────────────────────
      // If the shared LLM gate is active at cycle start, pause the WHOLE
      // cycle until it clears — do NOT scan and iterate files. Previously
      // the loop iterated all ~17 files during a cooldown: each file's
      // ratchet made a real LLM call that 429'd and RE-ESCALATED the gate
      // (2→5→15→30min) within a single cycle, then the per-file wait slept
      // the new cooldown, then the next file did it again. That churned
      // 4× 429s and 50+ min of waiting into one cycle. Now: one pause at
      // the top, then a fresh scan when the gate opens. Mid-cycle gate
      // escalations (a file's ratchet 429s) BREAK the for-loop so the next
      // cycle's start-pause handles the wait — one 429 per cooldown window.
      // Manual one-shot cycles skip this (continuous=false) and defer fast
      // at the enhanceFile checkpoint instead.
      if (this.continuous) {
        const cdAtStart = llmCooldownMs();
        if (cdAtStart > 0) {
          this.log(`LLM rate-limited — pausing cycle ${Math.round(cdAtStart / 1000)}s until cooldown clears (countdown in UI)`, "warn");
          const cleared = await this.waitForCooldown(myRun);
          if (!cleared) {
            this.log("Stop during cycle-start pause — cycle aborted", "warn");
            // Drop the selftask stash — the aborted cycle never merged it
            // into a return, and a leftover stash would re-merge the
            // PREVIOUS cycle's applied selftask results into the NEXT
            // cycle's response (double-counted filesEnhanced in the UI).
            delete (this as unknown as { _selfTaskResults?: SelfEnhanceResult[] })._selfTaskResults;
            return { filesScanned: 0, filesEnhanced: 0, results: [] };
          }
          this.log("LLM cooldown cleared — starting cycle", "success");
        }
      }

      const scanned = this.scanFiles();
      // Cumulative scan count — increments every cycle so the counter visibly
      // moves (was `= files.length`, frozen at 16 forever, looked broken).
      this.stats.totalScanned += scanned.length;
      this.log(`Scanned ${scanned.length} files in src/lib/pipeline/`, "info");

      // ── BANDIT TARGET ORDERING (audit 7 — "priority-weighted file
      //    selection", the cognitive core) ──────────────────────────────
      // The self-model's UCB1 bandit reorders candidates by:
      //   empirical success rate (Laplace-smoothed)
      //   + exploration bonus (untried files get a look)
      //   + recency bonus (long-untouched files resurface)
      //   + complexity bonus (decision-dense files carry more room)
      //   - exhaustion penalty (files that keep zero-diffing sink)
      // This replaces the old alphabetical tree-order scan with actual
      // DECISION-MAKING. The bandit self-explains its top 3 picks in the
      // log ("🧠 target: X — score 0.62 (3/5 passed, 14d untouched, ...)")
      // so the loop's reasoning is visible. Focus mode (TARGET_FILES
      // non-empty) respects the operator's named order — the bandit only
      // reorders full-scope scans. Degrades to tree order if the self-
      // model table is missing.
      let files = scanned;
      if (TARGET_FILES.length === 0 && scanned.length > 1) {
        try {
          const { ordered } = await orderTargetsByBandit(scanned, PROJECT_ROOT, (line, level) => this.log(line, level));
          files = ordered;
        } catch {
          /* self-model unavailable — tree order */
        }
      }

      // Skip-probe sampling rate: every 4th proactive skip spends the LLM
      // call anyway — 25% sampling scores the skip rule while the other
      // 75% still save the quota. Declared here (before the pre-pass) so
      // both the pre-pass and the main-loop skip block can reference it.
      const SKIP_PROBE_INTERVAL = 4;

      // ── PROACTIVE-SKIP PRE-PASS (unblocks the starved skip mechanism) ──
      // The main for-loop's proactive-skip check was starved: the bandit
      // puts exhausted files at the BOTTOM of its ordering (exhaustion
      // penalty), while fresh files at the TOP burn LLM calls and trigger
      // the mid-cycle cooldown break. By the time the loop reaches the
      // exhausted files, it has already broken out — so the proactive-skip
      // never fires and the skip-probe calibration stays at 0.
      // This pre-pass checks EVERY file UPFRONT (no LLM, just DB lookups)
      // and removes the skip-eligible ones from the `files` list BEFORE the
      // main iteration. Skip-probes (every Nth skip) are LEFT IN the list
      // so the main loop can spend the call and score the rule. The pre-pass
      // is itself O(N) DB reads — cheap vs even one LLM call.
      const proactiveSkipResults: SelfEnhanceResult[] = [];
      const proactiveSkipped = new Set<string>();
      // Files the pre-pass flagged as skip-PROBES (every Nth skip). These
      // stay in the `files` list so the main loop can spend the LLM call
      // and open a tagged prediction row — but the main loop must NOT
      // re-run shouldProactivelySkip or re-increment skipProbeCounter
      // (the pre-pass already did both). This set is the handoff.
      const proactiveProbes = new Set<string>();
      for (const file of files) {
        const relPath = relative(PROJECT_ROOT, file);
        // Locked-out files are handled by the main loop's lockout check —
        // unless their auto-relock cooldown just expired, in which case
        // they re-enter rotation HERE (the unlock lands in the same cycle
        // that consumes it).
        const sat = this.saturation.get(relPath);
        if (sat?.lockedOut && !this.maybeAutoRelock(relPath)) continue;
        try {
          const skip = await shouldProactivelySkip(relPath);
          if (!skip.skip) continue;
          this.skipProbeCounter++;
          const isProbe =
            this.skipProbeCounter % SKIP_PROBE_INTERVAL === 0 &&
            llmCooldownMs() === 0 &&
            !isSafeMode() &&
            myRun === this.runId;
          if (isProbe) {
            // Leave probe-skips for the main loop (it spends the call +
            // opens the tagged prediction row). Mark in proactiveProbes
            // so the main loop knows the counter was already bumped.
            this.log(`🧠 skip-probe deferred to main loop: ${relPath} (${skip.reason})`, "info");
            proactiveProbes.add(file);
            continue;
          }
          // Non-probe skip: resolve here, remove from the main loop's list.
          this.log(`🧠 ${skip.reason}`, "info");
          const skipReason = `Skipped (self-model predicts zero-diff: finished ${skip.finishedScore.toFixed(2)}, predicted ${(skip.confidence * 100).toFixed(0)}%)`;
          proactiveSkipResults.push({
            filePath: relPath,
            enhanced: false,
            reason: skipReason,
            oldBytes: 0,
            newBytes: 0,
            diffBytes: 0,
            llmUsed: false,
            llmLatencyMs: 0,
            compiled: false,
            pushed: false,
          });
          proactiveSkipped.add(file);
          // Advance the saturation state for this synthetic no-growth
          // outcome so the 3-strike lockout can still fire if the model
          // is wrong and the file keeps getting skipped.
          await this.advanceSaturation(relPath, skipReason);
        } catch {
          /* self-model unavailable — leave for the main loop (honest) */
        }
      }
      if (proactiveSkipped.size > 0) {
        files = files.filter((f) => !proactiveSkipped.has(f));
      }
      // Move probe-deferred files to the FRONT of the list so the main
      // loop reaches them FIRST — before any fresh file's enhanceFile
      // 429s and triggers the cooldown break. Without this reordering,
      // the probe files sit at their bandit position (bottom, near the
      // exhausted files) and the cooldown break fires on a non-probe
      // file before the probe is ever reached — the probe exemption
      // (!proactiveProbes.has(file)) only helps when the probe IS the
      // current file, not when non-probe files sit before it. By front-
      // loading probes, the main loop processes them while the LLM is
      // still cool (pre-pass ran no LLM calls), maximizing the chance
      // the probe actually opens + resolves in one cycle.
      if (proactiveProbes.size > 0) {
        files = [
          ...files.filter((f) => proactiveProbes.has(f)),
          ...files.filter((f) => !proactiveProbes.has(f)),
        ];
      }

      // ── VISUAL-POLISH PRE-PASS (audit 6 — "still not enhancing its own
      //    ui look") ────────────────────────────────────────────────────
      // Every VISUAL_POLISH_INTERVAL cycles, pick one .tsx UI component
      // from src/components/pipeline/ and run it through the visual-polish
      // prompt (styling/accessibility/responsive/micro-interactions) BEFORE
      // the whole-file bug-hunt scan. The default refactor prompt forbids
      // cosmetic changes, so without this pre-pass the loop only ever
      // makes null-safety fixes to UI files — never visual improvements.
      // Same gate chain (typecheck + structural-validator + mutation-guard
      // + debate) applies; only the prompt differs.
      const VISUAL_POLISH_INTERVAL = 5;
      const visualPolishResults: SelfEnhanceResult[] = [];
      if (
        this.stats.cyclesCompleted % VISUAL_POLISH_INTERVAL === 0 &&
        !isSafeMode() &&
        myRun === this.runId &&
        llmCooldownMs() === 0
      ) {
        try {
          // Pick a .tsx UI component that's not protected and not locked out.
          // DEAD-ARM FIX: this pre-pass used to filter the SCANNED list for
          // /components/pipeline/ — but SCAN_SCOPES covers src/lib/pipeline
          // and src/app only, so the filter could never match, the arm never
          // fired once (mode stats: visual-polish 0/0 forever), and
          // predictConfidence's visual-polish branch was dead code. Discover
          // the components directly from disk instead: the arm works without
          // widening the refactor scan scope.
          // ELIGIBILITY FILTER (updated for section mode): the arm's first
          // firing after the dead-arm fix targeted defense-panel.tsx (19.5KB)
          // and was auto-skipped by enhanceFile's old 12KB whole-file ceiling
          // — recorded as a "fail" for a file that never had a chance. 10 of
          // the 12 pipeline components are over 12KB, so the filter kept the
          // arm circling a 2-file island. Section-scoped mutation lifts the
          // effective ceiling to 256KB (≤12KB files use whole-file mode,
          // larger files get ONE AST section polished per firing), so every
          // non-protected component is now reachable.
          const uiDir = join(PROJECT_ROOT, "src", "components", "pipeline");
          const uiFiles = existsSync(uiDir)
            ? readdirSync(uiDir)
                .filter((f) => f.endsWith(".tsx"))
                .map((f) => join(uiDir, f))
                .filter((f) => !isProtectedPath(relative(PROJECT_ROOT, f)))
                .filter((f) => {
                  try {
                    // match enhanceFile's tiered ceiling: ≤12KB whole-file,
                    // ≤256KB section-scoped
                    return statSync(f).size <= SECTION_MUTATION_MAX_FILE_BYTES;
                  } catch {
                    return false;
                  }
                })
            : [];
          if (uiFiles.length === 0) {
            this.log(
              "Visual-polish pre-pass: no eligible UI component under the 256KB mutation ceiling — skipping this cycle",
              "info"
            );
          } else {
            // Rotate through the list by cycle number so we don't polish
            // the same component every time.
            const pick = uiFiles[this.stats.cyclesCompleted % uiFiles.length];
            const pickRel = relative(PROJECT_ROOT, pick);
            this.log(
              `Visual-polish mode: targeting ${pickRel} (${uiFiles.length} eligible component(s) — small ones whole-file, large ones section-scoped)`,
              "info"
            );
            // SELF-MODEL (audit 7): open a prediction + record the outcome
            // so the calibration curve has visual-polish samples too. The
            // per-mode stats (visualPolishAttempts/Passes) feed the mode-
            // specific confidence in predictConfidence.
            const vpPredId = await openSelfPrediction(
              pickRel, "visual-polish", this.stats.cyclesCompleted + 1
            ).catch(() => null);
            const vpResult = await this.enhanceFile(pick, "visual-polish");
            visualPolishResults.push(vpResult);
            const vpOutcome = classifyOutcome(vpResult.enhanced, vpResult.reason);
            // Fail-soft (never breaks the cycle) but log on rejection so a
            // silent DB/store failure doesn't quietly drop bandit + oracle
            // calibration samples. The learning data is only as good as
            // the outcomes we actually record.
            void noteOutcome(pickRel, vpOutcome, "visual-polish").catch((e: unknown) => {
              this.log(`noteOutcome (visual-polish) failed for ${pickRel}: ${(e as Error)?.message ?? String(e)}`, "warn");
            });
            void resolveSelfPrediction(vpPredId, vpOutcome).catch((e: unknown) => {
              this.log(`resolveSelfPrediction (visual-polish) failed for ${pickRel}: ${(e as Error)?.message ?? String(e)}`, "warn");
            });
            if (vpResult.enhanced) {
              this.log(`Visual-polish applied: ${vpResult.filePath} — ${vpResult.reason.slice(0, 80)}`, "success");
            } else {
              this.log(`Visual-polish no-op: ${vpResult.filePath} — ${vpResult.reason.slice(0, 80)}`, "info");
            }
          }
        } catch (vpErr) {
          this.log(`Visual-polish error (non-fatal): ${(vpErr as Error).message.slice(0, 120)}`, "warn");
        }
      }

      const results: SelfEnhanceResult[] = [];
      let enhanced = 0;
      let deferredThisCycle = 0;
      let lockedSkipped = 0;

      // Merge proactive-skip pre-pass results (these files were removed
      // from the `files` list, so they never enter the main for-loop —
      // their results must be seeded here for honest cycle accounting).
      if (proactiveSkipResults.length > 0) {
        results.push(...proactiveSkipResults);
        lockedSkipped += proactiveSkipResults.length;
      }

      // Merge visual-polish results into the cycle's result list.
      if (visualPolishResults.length > 0) {
        results.push(...visualPolishResults);
        enhanced += visualPolishResults.filter((r) => r.enhanced).length;
        // Mirror the main loop's per-file accounting (see the for-loop
        // below): a visual-polish rejection IS a reverted attempt (the
        // same gate chain rejected it) and a deferral feeds the
        // consecutiveCooldownCycles detector. The pass-only merge used to
        // make the durable stats drift optimistic — vp failures were
        // invisible in totalReverted and quota detection.
        for (const r of visualPolishResults) {
          if (r.reason.startsWith("Rejected")) this.stats.totalReverted++;
          if (r.reason.startsWith("Deferred")) deferredThisCycle++;
        }
      }

      for (const file of files) {
        // Run-token check inside the for-loop. Token-ONLY (audit 2): the
        // old `!this.continuous ||` here broke the MANUAL trigger — a
        // one-shot cycle runs with continuous=false and used to break
        // before the first file, reporting "Cycle complete: 0 files".
        // stop() always bumps runId, so the token alone stops continuous
        // cycles within ~1 file while letting manual cycles run to
        // completion (or until an explicit stop).
        if (myRun !== this.runId) {
          this.log("Stop requested — breaking out of cycle", "warn");
          break;
        }
        // Audit 3 (F1): a safe-mode raised mid-cycle (probe round, red-team
        // run, duress) halts the pass immediately — no further files are
        // mutated through the distrusted path.
        if (isSafeMode()) {
          this.log("SAFE-MODE raised mid-cycle — halting self-enhancement pass", "error");
          break;
        }
        // OFFLINE (10-day test): the tracker tripped mid-cycle (3 network
        // failures in this pass). Stop attempting files — each would burn
        // a doomed 3-leg LLM call. The NEXT cycle's offline gate idles
        // until the probe recovers.
        if (isOffline()) {
          this.log("OFFLINE tripped mid-cycle — skipping remaining files (they defer instantly until the network returns)", "warn");
          break;
        }
        const relPath = relative(PROJECT_ROOT, file);

        // ── Saturation lockout skip ──────────────────────────────────
        // A locked-out file is NOT mutated — no LLM call, no quota burn —
        // unless its auto-relock cooldown expired this cycle (then it
        // re-enters rotation immediately: the loop re-evaluates it, and
        // if it no-grows again it re-locks with a DOUBLED cooldown).
        // We count the still-locked ones so the cycle log shows "X/N (Y
        // locked)" honestly.
        const sat = this.saturation.get(relPath);
        if (sat?.lockedOut && !this.maybeAutoRelock(relPath)) {
          lockedSkipped++;
          continue;
        }

        // ── PROACTIVE SATURATION SKIP (audit 7 — "predict files that
        //    will zero-diff", the cognitive core) ──────────────────────
        // Ask the self-model BEFORE the LLM call: is this file "finished"
        // (high finishedScore + low predicted confidence + enough
        // history to trust the verdict)? If yes, skip it for free — no
        // LLM call, no quota burn, no waiting for the 3-cycle lockout.
        // This is the loop PREDICTING its own zero-diffs instead of
        // discovering them after the fact. The skip is logged so the
        // reasoning is visible ("🧠 proactively skipping X — finished
        // 0.85, predicted 12% (will zero-diff)"). Falls back to spending
        // the call if the self-model is unavailable (honest).
        //
        // ORDERING: this check runs BEFORE the mid-cycle cooldown break
        // below. The proactive-skip is a DB-only lookup (no LLM call), so
        // it can run during cooldown. More importantly, without this
        // ordering the cooldown break (which fires when a fresh file's
        // enhanceFile 429s) would END THE CYCLE before the bandit's bottom-
        // ranked exhausted files ever reach this check — starving the
        // proactive-skip of any candidates and leaving the skip-probe
        // calibration at 0 forever. With the skip BEFORE the break, the
        // exhausted files are skipped for free regardless of cooldown
        // state; only files that NEED the LLM (enhanceFile) honor the break.
        //
        // PRE-PASS HANDOFF: the proactive-skip pre-pass (above the visual-
        // polish block) already resolved non-probe skips and removed them
        // from `files`. Files that reach this point in the main loop are
        // either (a) not skip-eligible, or (b) pre-pass-deferred PROBES
        // (in the `proactiveProbes` set). For (b), the pre-pass already
        // incremented skipProbeCounter and decided this is a probe — we
        // must NOT re-increment or re-check (double-counting would shift
        // the modulo and the probe would never fire). Just set the flag.
        let skipProbe = false;
        if (proactiveProbes.has(file)) {
          skipProbe = true;
          this.log(`🧠 skip-probe: spending the call on ${relPath} (pre-pass deferred)`, "info");
        } else {
          try {
            const skip = await shouldProactivelySkip(relPath);
            if (skip.skip) {
              // Defensive: the pre-pass should have removed non-probe skips,
              // but the self-model can update between the pre-pass and here
              // (a new file crossed the threshold). Handle it the same way
              // the pre-pass would — resolve or defer.
              this.skipProbeCounter++;
              skipProbe =
                this.skipProbeCounter % SKIP_PROBE_INTERVAL === 0 &&
                llmCooldownMs() === 0 &&
                !isSafeMode() &&
                myRun === this.runId;
              if (skipProbe) {
                this.log(`🧠 skip-probe: spending the call on ${relPath} to score the skip rule (${skip.reason})`, "info");
              } else {
                this.log(`🧠 ${skip.reason}`, "info");
                const skipReason = `Skipped (self-model predicts zero-diff: finished ${skip.finishedScore.toFixed(2)}, predicted ${(skip.confidence * 100).toFixed(0)}%)`;
                results.push({
                  filePath: relPath,
                  enhanced: false,
                  reason: skipReason,
                  oldBytes: 0,
                  newBytes: 0,
                  diffBytes: 0,
                  llmUsed: false,
                  llmLatencyMs: 0,
                  compiled: false,
                  pushed: false,
                });
                lockedSkipped++;
                // Advance the saturation state for this synthetic no-growth
                // outcome TOO — the old code continued BEFORE the saturation
                // update, so the counter never advanced for proactive skips
                // and the pass-complete checkpoint was unreachable.
                await this.advanceSaturation(relPath, skipReason);
                continue;
              }
              // Probe path: fall through to the real attempt below with
              // skipProbe=true, so the prediction row is tagged for the
              // audit's skip-rule scoring section.
            }
          } catch {
            /* self-model unavailable — proceed to LLM call (honest) */
          }
        }

        // Mid-cycle gate escalation: a previous file's ratchet 429'd and set
        // the gate. DON'T wait per-file then call enhanceFile (that re-escalated
        // 2→5→15→30min within one cycle — the churn). Instead BREAK the for-loop:
        // the cycle ends early (honest "X/N files"), runContinuous waits 5s,
        // and the NEXT cycle's start-of-cycle pause handles the cooldown.
        // Net: one 429 per cooldown window, not 17.
        // Manual one-shot cycles (continuous=false) skip this — they defer
        // fast at the enhanceFile checkpoint and return quickly.
        // ORDERING: this runs AFTER the proactive-skip (which is a DB-only
        // lookup and doesn't need the LLM) so exhausted files are still
        // skipped for free during cooldown — only files that actually need
        // an LLM call (enhanceFile below) honor the break.
        // PROBE EXCEPTION: a pre-pass-deferred skip-probe (proactiveProbes)
        // must NOT be blocked by the cooldown break — the whole point of
        // the probe is to spend the LLM call to score the skip rule, and
        // breaking here would leave the probe prediction unopened forever.
        // The probe file falls through to openSelfPrediction (opens the
        // tagged row) + enhanceFile (which has its own cooldown checkpoint
        // and will defer cleanly if the gate is still closed). The
        // prediction row stays pending until a future cycle retries and
        // resolves it — the skip-probe calibration counts resolved probes,
        // so it populates once the attempt eventually completes.
        const cdBefore = llmCooldownMs();
        if (cdBefore > 0 && this.continuous && !proactiveProbes.has(file)) {
          this.log(`LLM cooldown escalated mid-cycle — ending cycle (will pause ${Math.round(cdBefore / 1000)}s before next cycle)`, "warn");
          break;
        }

        // ── SELF-PREDICTION (audit 7 — the calibration engine) ────────
        // Open a prediction row BEFORE the attempt. The self-model
        // predicts its own success probability from empirical data (no
        // LLM cost — the prediction IS the model speaking). After the
        // gate verdict, resolveSelfPrediction closes the row. Over
        // cycles this builds a REAL calibration curve: "when I say 70%
        // confident, am I right 70% of the time?" with a Brier score as
        // the single number for self-knowledge. Fail-soft: a null id
        // means no prediction recorded (calibration loses one sample).
        const predId = await openSelfPrediction(
          relPath,
          "refactor",
          this.stats.cyclesCompleted + 1,
          skipProbe
        ).catch(() => null);

        // ── SELF-PROPHECY (audit 7 — the Oracle's public track record)
        //    ──────────────────────────────────────────────────────────
        // The self-model's prediction ALSO becomes an Oracle Prophecy
        // row (domain="self-prediction") with a 10-min horizon. The
        // auto-adjudicator resolves it next cycle with NO LLM call — the
        // verdict IS the next attempt's outcome. This floods the Oracle
        // with adjudicable, continuous-confidence prophecies (vs the
        // sparse LLM-generated kind), giving a real calibration curve
        // within hours. AWAITED, not fire-and-forget (same-attempt
        // settlement, 2026-11-22): the row must exist on disk before
        // enhanceFile returns, or the adjudicator below would run before
        // the prophecy it is supposed to settle. Still fail-soft.
        if (predId !== null) {
          try {
            const pc = await predictConfidence(relPath, "refactor");
            await recordSelfProphecy({
              filePath: relPath,
              confidence: pc.confidence,
              reason: pc.reason,
              mode: "refactor",
              cycleNumber: this.stats.cyclesCompleted + 1,
            });
          } catch {
            /* fail-soft */
          }
        }

        const result = await this.enhanceFile(file);
        results.push(result);
        if (result.enhanced) enhanced++;
        if (result.reason.startsWith("Rejected")) this.stats.totalReverted++;
        if (result.reason.startsWith("Deferred")) deferredThisCycle++;
        // Durable tier: persist after every per-file verdict so a crash
        // mid-cycle loses at most one file's counters, not the boot's.
        this.persistStats();

        // ── SELF-MODEL OUTCOME (audit 7 — feeds the bandit + the
        //    calibration curve) ─────────────────────────────────────────
        // Classify the verdict and record it into the self-model: the
        // bandit's empirical rate for this file updates, the finished-
        // score shifts (zero-diff → +0.25 toward "finished", pass →
        // -0.15 back toward "room to improve"), and the prediction row
        // resolves. Both calls are fail-soft — a DB hiccup loses one
        // sample but never fails the cycle. The mode comes from
        // lastAttemptMode (set at enhanceFile top), defaulting to
        // refactor for the main loop.
        const outcome = classifyOutcome(result.enhanced, result.reason);
        // Fail-soft (a DB hiccup loses one sample but never fails the
        // cycle) but log on rejection so silent store failures don't
        // quietly erode the bandit + oracle calibration data.
        void noteOutcome(relPath, outcome, this.lastAttemptMode).catch((e: unknown) => {
          this.log(`noteOutcome failed for ${relPath}: ${(e as Error)?.message ?? String(e)}`, "warn");
        });
        void resolveSelfPrediction(predId, outcome).catch((e: unknown) => {
          this.log(`resolveSelfPrediction failed for ${relPath}: ${(e as Error)?.message ?? String(e)}`, "warn");
        });
        // ── ORACLE SELF-PROPHECY ADJUDICATION (audit 7) ──────────────
        // Deterministically judge the pending self-prophecy opened for
        // THIS in-flight attempt (same-attempt settlement, 2026-11-22)
        // plus any legacy stragglers for this file. No LLM, no cooldown
        // gate — the verdict IS this attempt's outcome. ~100% settlement
        // within the same cycle.
        void adjudicateSelfProphecies(
          relPath, result.enhanced, this.stats.cyclesCompleted + 1
        ).catch(() => {});

        // ── COMPOUNDING FEEDBACK SUITE (D1/D4/D7/D8) ─────────────────
        // All best-effort: a feedback failure must never fail the cycle.
        // Only counts when the LLM actually produced a proposal (llmUsed)
        // — a deferred/unavailable call never saw the lessons in action.
        const hadRealProposal = result.llmUsed;
        const ids = hadRealProposal && this.lastLessonIds.length > 0 ? [...this.lastLessonIds] : [];
        this.lastLessonIds = [];
        const attemptInfo = { ...this.lastAttemptInfo };

        if (hadRealProposal) {
          // D8: the tuner's measurement window — attempts vs passes.
          noteAttemptOutcome(this.stats.cyclesCompleted + 1, true, result.enhanced);
        }

        // LESSON FEEDBACK (the measured half of compounding): pass →
          // helped, fail → hindered …
        if (ids.length > 0) {
          void recordLessonOutcome(ids, result.enhanced).catch(() => {
            /* feedback is best-effort */
          });
          // … and on a gate failure, D1 LAPSE DETECTION: did one of the
          // injected lessons COVER this exact failure? Then the LLM read
          // the rule and ignored it — the phrasing needs to get sharper,
          // and at 6+ lapses a procedure graduates to the Operating
          // Constraints block (D2 promotion).
          if (!result.enhanced && result.reason.startsWith("Rejected")) {
            void (async () => {
              try {
                const pm = await postmortemStore.getActivePostmortem("self", "main", relPath);
                if (pm) {
                  const lapse = await recordLessonLapse(ids, relPath, pm.failureType, pm.symptom);
                  if (lapse.lapsed > 0) {
                    this.log(
                      `LAPSE: ${lapse.lapsed} injected lesson(s) covered this failure and were ignored (${lapse.details.map((d) => `#${d.lapseCount}`).join(", ")}) — phrasing will sharpen; at 6+ a procedure promotes to Operating Constraints`,
                      "warn"
                    );
                  }
                  // D7 REFLEXION: one self-diagnosis call on repeat failures
                  // (attempts >= 2). Gate-checked inside; never steals quota.
                  const refl = await maybeReflectAfterFailure({
                    filePath: relPath,
                    failureType: pm.failureType,
                    symptom: pm.symptom,
                    constraints: pm.constraints,
                    attempts: pm.attempts,
                  });
                  if (refl.reflected) {
                    this.log(`REFLEXION: stored self-diagnosis for ${relPath} — it rides the next attempt's constraint block`, "info");
                  }
                }
              } catch {
                /* best-effort */
              }
            })();
          }
        }

        // D4 CORPUS: one row per attempt — the audit trail + the
        // distiller's transform signal. Deferred/unavailable attempts
        // are recorded too (they carry originalSha + outcome); only
        // llmUsed=false ones have no transformSummary.
        if (attemptInfo.originalSha) {
          void recordMutationAttempt({
            cycleNumber: this.stats.cyclesCompleted + 1,
            branchNumber: attemptInfo.branchNumber,
            filePath: relPath,
            gateOutcome: classifyGateOutcome(result.reason),
            originalSha: attemptInfo.originalSha,
            mutatedSha: attemptInfo.mutatedSha,
            lessonIdsInjected: ids,
            transformSummary: attemptInfo.transformSummary,
            taskId: `cycle-${this.stats.cyclesCompleted + 1}:${relPath}:${attemptInfo.originalSha}`,
            commitSha: result.commitSha ?? null,
            pushed: result.pushed,
            testFilesRun: result.testFilesRun ?? 0,
          }).catch(() => {
            /* corpus is an amplifier, not a gate */
          });
        }

        // ── Per-file saturation update ───────────────────────────────
        // Classify this cycle's outcome for THIS file and update its
        // saturation counter (shared with the proactive-skip path — see
        // advanceSaturation). Growth → reset. No-growth → increment,
        // and lock out at SATURATION_THRESHOLD. Neutral (quota/transient)
        // → don't touch the counter (don't punish a file for API limits).
        await this.advanceSaturation(relPath, result.reason);

        // Brief pause between files to avoid hammering the LLM API
        await new Promise((r) => setTimeout(r, 2000));
      }

      // ── Pass-complete detection ─────────────────────────────────────
      // When every eligible file is locked out, the pass is complete —
      // the system is stable. This is the checkpoint the user reviews.
      // The loop doesn't auto-stop (it'll keep cycling, but every file
      // will skip); the UI shows "PASS COMPLETE — review & unlock" so
      // the user knows the system has converged and it's their move.
      const eligibleCount = files.length;
      // Honest counting (fix): locked-among-THIS-scan, not the whole-map
      // count. The saturation map remembers files from earlier passes
      // (older TARGET_FILES allowlists, since-removed display files) —
      // stale entries could fire "PASS COMPLETE" while current files
      // are still eligible (overcount bug).
      const lockedCount = files.filter(
        (f) => this.saturation.get(relative(PROJECT_ROOT, f))?.lockedOut
      ).length;
      if (eligibleCount > 0 && lockedCount >= eligibleCount) {
        const nextRelock = files
          .map((f) => this.saturation.get(relative(PROJECT_ROOT, f)))
          .filter((s): s is FileSaturation => !!s?.lockedOut && !!s.lockedAt)
          .map((s) => Date.parse(s.lockedAt as string) + relockCooldownMs(s.lockCount))
          .filter((t) => Number.isFinite(t))
          .sort((a, b) => a - b)[0];
        this.log(
          `🎯 PASS COMPLETE — all ${eligibleCount} file(s) locked out. Auto-relock${
            nextRelock ? ` scheduled in ${formatDuration(Math.max(0, nextRelock - Date.now()))}` : "d"
          }; [unlock] forces any file now, restart resets all cooldowns.`,
          "success"
        );
      }

      // Track consecutive cycles that made NO progress (zero enhanced, at
      // least one defer) due to the gate. After 3, log a loud "quota
      // exhausted" message once. With the break-on-escalation behavior, a
      // blocked cycle defers just 1 file (the probe that 429'd) then breaks
      // — so we key on "enhanced===0 && deferredThisCycle>0" rather than
      // "all files deferred" (which never happens now). The loop does NOT
      // auto-stop; the start-of-cycle pause keeps it alive until the gate
      // clears, and the UI shows the live countdown.
      if (files.length > 0 && enhanced === 0 && deferredThisCycle > 0) {
        this.consecutiveCooldownCycles++;
        if (this.consecutiveCooldownCycles >= 3 && !this.quotaExhaustedLogged) {
          this.log("LLM quota exhausted — loop paused until cooldown clears (countdown in UI)", "error");
          this.quotaExhaustedLogged = true;
        } else {
          this.log(`Cycle blocked on LLM gate (${this.consecutiveCooldownCycles} consecutive) — pausing ${Math.round(llmCooldownMs() / 1000)}s`, "warn");
        }
      } else {
        // At least one file enhanced (or no defers) — reset the counter
        // and the "quota exhausted" flag so it can fire again next outage.
        this.consecutiveCooldownCycles = 0;
        this.quotaExhaustedLogged = false;
      }

      // Audit 3: a stop-aborted cycle (break above) is not a completed
      // cycle — counting it skewed the distill/probe/attacker cadence by
      // one per stop.
      if (myRun === this.runId) {
        this.stats.cyclesCompleted++;
        this.persistStats();
      }
      this.currentFile = null;
      // Same honest counting: locked-among-scanned, not whole-map.
      const lockedNow = files.filter(
        (f) => this.saturation.get(relative(PROJECT_ROOT, f))?.lockedOut
      ).length;
      this.log(
        `Cycle complete: ${enhanced}/${files.length} enhanced${lockedSkipped > 0 ? `, ${lockedSkipped} locked` : ""}${lockedNow >= files.length && files.length > 0 ? " — PASS COMPLETE" : ""}`,
        "success"
      );

      // ── LESSON DISTILLATION (the compounding half) ────────────
      // Every DISTILL_INTERVAL cycles (meta-tunable, D8): one LLM pass
      // over the aggregate failure history extracts general lessons.
      // Fire-and-forget — a distillation failure must never fail the
      // cycle. Skips itself when the LLM gate is closed (mutations own
      // the quota first). D6: each pass also mirrors the lesson table
      // to memory/lessons.md (inside distillLessons).
      const cycleNow = this.stats.cyclesCompleted;
      void maybeDistill(cycleNow)
        .then((added) => {
          if (added > 0) {
            this.log(`🧠 Distilled ${added} new lesson(s) from aggregate history (cycle ${cycleNow})`, "success");
          }
        })
        .catch(() => {
          /* distillation is best-effort */
        });

      // ── CODEBASE HEALTH SNAPSHOT (the EXTERNAL objective) ──────
      // Every HEALTH_SNAPSHOT_INTERVAL_CYCLES (default 10): capture
      // {testCount, testFail, tscErrors, lintErrors, protectedFileCount}
      // by running bun test + tsc + eslint. The delta between snapshots
      // is the first real OUTCOME signal — did the loop's mutations
      // make the codebase healthier? Fire-and-forget (a capture failure
      // must never fail the cycle) and sampled (every 10 cycles, not
      // every cycle — running the full suite on every cycle would
      // dominate cycle latency). The capture spawns child processes,
      // so it runs detached; the next snapshot reads the trend from
      // the DB. NOT YET WIRED TO FILE SELECTION — that's the curiosity
      // drive step, reviewed separately.
      if (
        cycleNow > 0 &&
        cycleNow % HEALTH_SNAPSHOT_INTERVAL_CYCLES === 0
      ) {
        const capCycle = cycleNow;
        // mode:"async" (audit 2026-12-02): the sync default ran three
        // spawnSync children (bun test 30s + tsc 60s + eslint 60s) inside
        // the WORKER process — which also serves /health on :3004 — so
        // every 10th cycle froze the HTTP surface for up to ~150s, the
        // exact respawn-storm trigger the worker's 15-min monitor was
        // rewritten to avoid (it uses async mode; this cycle hook never
        // was switched). Non-blocking now; the cycle continues.
        void captureAndPersistHealthSnapshot(capCycle, { mode: "async" })
          .then(async (snap) => {
            if (snap.ok) {
              this.log(
                `📊 Health snapshot @ cycle ${capCycle}: tests ${snap.testCount} (fail ${snap.testFail}), tsc ${snap.tscErrors}, lint ${snap.lintErrors}, protected ${snap.protectedFileCount}`,
                "info",
              );
              // ── OPERATOR QUESTION TRIGGER: health worsens ──────────
              // After each snapshot, check the trend. If the codebase
              // got WORSE (more test/type/lint errors since last snapshot),
              // pose a question to the operator — the loop's mutations
              // are making things worse, and the operator should weigh in
              // on whether to pause new enhancements. Rate-limited by
              // poseQuestion (50 cycles between questions).
              try {
                const digest = await getHealthTrendDigest();
                if (digest) {
                  // Don't re-ask what the operator already answered
                  // (audit 2026-12-02): the identical question was posed
                  // again at every worsening snapshot. An ANSWERED question
                  // suppresses the re-ask (an expired one may be posed
                  // again — the operator never engaged, and the situation
                  // may persist; a pending one is blocked by the
                  // pending-guard inside poseQuestion anyway).
                  const healthQuestion =
                    "My codebase health is declining (more test/type/lint errors since my last check). Should I pause new enhancements and focus on fixing what's broken first?";
                  const prior = await getLatestQuestionByText(healthQuestion);
                  if (prior && (prior.status === "answered_yes" || prior.status === "answered_no")) {
                    this.log(
                      `🤔 Health declining, but the operator already answered the health question: ${prior.answer?.toUpperCase()} — not re-asking.`,
                      "info",
                    );
                  } else {
                    const q = await poseQuestion(
                      capCycle,
                      healthQuestion,
                      `Health trend digest: ${digest.slice(0, 200)}`,
                    );
                    if (q) {
                      this.log(
                        `🤔 Asked the operator (cycle ${capCycle}): "${q.text}" — type 'answer' to respond.`,
                        "info",
                      );
                    }
                  }
                }
              } catch {
                /* question trigger is best-effort */
              }
            } else {
              this.log(
                `📊 Health snapshot @ cycle ${capCycle} captured with errors: ${snap.error ?? "unknown"}`,
                "warn",
              );
            }
          })
          .catch(() => {
            /* capture is best-effort */
          });
      }

      // ── OPERATOR QUESTION EXPIRY (the promised cycle hook, wired) ──
      // Same cadence as the health snapshot. Sweeps pending operator
      // questions past their expiry (cycle-based, with a 24h wall-clock
      // fallback inside expireOldQuestions). Best-effort — must never
      // fail the cycle. (Audit fix: the docstring promised this call;
      // it never existed, so unanswered questions stayed pending forever
      // — one sat unanswered for 8+ days because no path could expire it.)
      if (
        cycleNow > 0 &&
        cycleNow % HEALTH_SNAPSHOT_INTERVAL_CYCLES === 0
      ) {
        void expireOldQuestions(cycleNow).catch(() => {
          /* expiry sweep is best-effort */
        });
      }

      // ── GOAL REVIEW (the loop judges its own direction) ──────────
      // Every GOAL_REVIEW_INTERVAL cycles: one LLM pass over the
      // evidence (this cycle's outcomes, recent corpus attempts, goal
      // ages) may retire ONE goal and mint ONE — under goal-engine
      // clamps (operator seeds retire only as "met" with evidence,
      // min lifetime for self-set goals, no re-minting retired texts,
      // max 5 active). Self-skips while the LLM gate is closed (the
      // quota contract: mutations own the quota first) and retries on
      // the next cycle. Fire-and-forget — a review failure must never
      // fail the cycle, same contract as distillation above.
      {
        // Operator directive (audit 2026-12-02): if the operator answered
        // "try a different approach" to a goal-review question, their
        // note is stashed on the instance by the answer-consumption pass
        // and requestGoalReview() made the next review due immediately.
        // Attach the directive here so the reviewer weighs HUMAN input;
        // clear it once the review actually ran (outcome.ran) so a
        // retry after an LLM failure still carries it.
        const operatorDirective =
          (this as unknown as { _operatorDirective?: string })._operatorDirective;
        const goalEvidence = {
          cycle: cycleNow,
          enhancedThisCycle: results.filter((r) => r.enhanced).length,
          filesThisCycle: results.length,
          deferredThisCycle: results.filter(
            (r) => !r.enhanced && r.reason.startsWith("Deferred")
          ).length,
          topReasons: [
            ...new Set(
              results.filter((r) => !r.enhanced).map((r) => r.reason)
            ),
          ].slice(0, 6),
          totalEnhanced: this.stats.totalEnhanced,
          totalReverted: this.stats.totalReverted,
          ...(operatorDirective
            ? { operatorDirective }
            : {}),
        };
        void maybeReviewGoals(goalEvidence, (line, level) => this.log(line, level))
          .then(async (outcome) => {
            if (outcome.ran && operatorDirective) {
              (this as unknown as { _operatorDirective?: string })._operatorDirective = undefined;
              this.log(`🎯 operator directive consumed by the goal review: "${operatorDirective.slice(0, 200)}"`, "info");
            }
            if (outcome.error) {
              this.log(`🎯 goal review skipped: ${outcome.error}`, "warn");
            } else if (outcome.ran && !outcome.retired && !outcome.minted) {
              this.log(
                `🎯 goal review (cycle ${cycleNow}): no change — ${outcome.commentary ?? ""}`.slice(0, 300),
                "info"
              );
              // ── OPERATOR QUESTION TRIGGER: goal-review tie ─────────
              // The goal review ran but couldn't decide whether to retire
              // or mint a goal — the loop is uncertain about its own
              // direction. Pose a question so the operator can weigh in.
              // Rate-limited by poseQuestion (50 cycles between questions).
              try {
                // Re-ask suppression (audit 2026-12-02): the identical
                // text was posed at EVERY tie review — the operator who
                // had already answered "keep the direction" was nagged
                // again anyway. An answered question suppresses; a
                // pending one is blocked by the pending-guard; only an
                // expired (never engaged) question may be posed again.
                const directionQuestion =
                  "I reviewed my goals but couldn't decide whether to retire any or mint a new one. Should I keep the current direction, or try a different approach?";
                const prior = await getLatestQuestionByText(directionQuestion);
                if (prior && (prior.status === "answered_yes" || prior.status === "answered_no")) {
                  this.log(
                    `🤔 Goal-review tie, but the operator already answered the direction question: ${prior.answer?.toUpperCase()} — not re-asking.`,
                    "info",
                  );
                } else {
                  const q = await poseQuestion(
                    cycleNow,
                    directionQuestion,
                    `Goal review commentary: ${(outcome.commentary ?? "no commentary").slice(0, 200)}`,
                  );
                  if (q) {
                    this.log(
                      `🤔 Asked the operator (cycle ${cycleNow}): "${q.text}" — type 'answer' to respond.`,
                      "info",
                    );
                  }
                }
              } catch {
                /* question trigger is best-effort */
              }
            } else if (outcome.ran) {
              this.log(
                `🎯 goal review (cycle ${cycleNow}): direction updated — ${outcome.commentary ?? ""}`.slice(0, 300),
                "success"
              );
            }
          })
          .catch((err) => {
            this.log(
              `🎯 goal review failed (best-effort): ${err instanceof Error ? err.message : err}`,
              "warn"
            );
          });
      }

      // ── AUDIT 4 (P1 + P2a + P3) RETENTION PRUNES ─────────────────
      // Three best-effort, fire-and-forget prunes for the loop's grow-
      // only DB tables. A prune failure is swallowed inside the helper
      // (retention.ts) — the .then/.catch here is purely for the
      // visible-in-log outcome, never a cycle failure.
      //
      // P1 + P2a: every 25th cycle (matching mutation-corpus.ts:130's
      //   `cycleNumber % 25 === 0` pattern). Amortizes the cost across
      //   cycles — the prunes do findMany + deleteMany, too expensive
      //   to run per-cycle.
      //   - pruneHighAttemptPostmortems(50): auto-resolves churny
      //     postmortems (>= 50 attempts), feeding them into the
      //     resolve-then-expire path below.
      //   - pruneResolvedPostmortems(30): archives + deletes resolved
      //     postmortems older than 30 days. Archive-then-delete is the
      //     data-loss guard (see retention.ts).
      //   - pruneTerminalSelfTasks(1000): keeps the newest 1000
      //     terminal-state SelfTask rows (done|failed|skipped); the
      //     pending cap (MAX_PENDING_TOTAL = 200) only covers
      //     pending+in_progress.
      //
      // P3: every 10th distill (using a module-level counter — see the
      //   distillAttemptCount declaration above). pruneOldLessons soft-
      //   caps the Lesson table: keeps ALL revoked (rare, high-value),
      //   the newest 100 active, the newest 100 deactivated; deletes
      //   deactivated rows older than 90 days outside the keep window.
      //   The distiller needs the recent deactivated tail for dedup
      //   ("don't re-derive a rule that already failed to transfer"),
      //   but the old deactivated tail has no live consumer.
      if (cycleNow > 0 && cycleNow % 25 === 0) {
        void pruneHighAttemptPostmortems(50)
          .then((p) => {
            if (p && p.autoResolved > 0) {
              this.log(
                `🧹 Auto-resolved ${p.autoResolved} churny postmortem(s) (>= 50 attempts) — eligible for expire on the next P1 pass${p.kept > 0 ? `, ${p.kept} kept (DB/disk failure)` : ""}`,
                "info"
              );
            }
          })
          .catch(() => {
            /* retention is best-effort */
          });
        void pruneResolvedPostmortems(30)
          .then((p) => {
            if (p && (p.pruned > 0 || p.archived > 0)) {
              this.log(
                `🧹 Pruned ${p.pruned} resolved postmortem(s) (archived ${p.archived} to postmortems/archived/)${
                  p.kept > 0 ? `, ${p.kept} kept (archive move failed — data-loss guard)` : ""
                }`,
                "info"
              );
            }
          })
          .catch(() => {
            /* retention is best-effort */
          });
        void pruneTerminalSelfTasks(1000)
          .then((p) => {
            if (p && p.pruned > 0) {
              this.log(
                `🧹 Pruned ${p.pruned} terminal SelfTask(s) (kept newest ${p.kept})`,
                "info"
              );
            }
          })
          .catch(() => {
            /* retention is best-effort */
          });
        // Audit 2026-12-02 growth sweep — three tables with NO prune
        // anywhere plus a stale-claim reaper:
        //   - Prophecy: one row per mutation attempt per cycle (the worst
        //     grower in the DB); keep the newest 500.
        //   - CodebaseHealth: one row per snapshot (cycle hook + the
        //     worker's 15-min monitor); keep the newest 500.
        //   - OperatorQuestion: answered/expired rows accumulated
        //     forever; delete terminal rows older than 30d (pending
        //     rows and the newest 50 terminal always survive).
        //   - reapStaleSelfTasks: in_progress claims stuck >90 min are
        //     dead (boot-time sweep was the only recovery — a mid-cycle
        //     exception ate the 200-row pending budget until restart).
        void pruneProphecies(500)
          .then((p) => {
            if (p && p.pruned > 0) {
              this.log(`🧹 Pruned ${p.pruned} old prophecy row(s) (kept newest ${p.kept})`, "info");
            }
          })
          .catch(() => {
            /* retention is best-effort */
          });
        void pruneCodebaseHealth(500)
          .then((p) => {
            if (p && p.pruned > 0) {
              this.log(`🧹 Pruned ${p.pruned} old health snapshot(s) (kept newest ${p.kept})`, "info");
            }
          })
          .catch(() => {
            /* retention is best-effort */
          });
        void pruneOperatorQuestions(30, 50)
          .then((p) => {
            if (p && p.pruned > 0) {
              this.log(`🧹 Pruned ${p.pruned} terminal operator question(s) older than 30d`, "info");
            }
          })
          .catch(() => {
            /* retention is best-effort */
          });
        void reapStaleSelfTasks(90)
          .then((p) => {
            if (p && p.reaped > 0) {
              this.log(`🧟 Reaped ${p.reaped} stale in_progress SelfTask claim(s) (>90 min) back to pending`, "warn");
            }
          })
          .catch(() => {
            /* reaper is best-effort */
          });
        // The worker now writes one AutonomousCycle row per completed
        // cycle (see the CYCLE RECORD at the cycle tail) — apply the
        // same keep-newest-200 bound the target-repo loop uses for its
        // own rows so the new sink doesn't become a new grow-only table.
        void pruneAutonomousCycles(200)
          .then((p) => {
            if (p && p.pruned > 0) {
              this.log(`🧹 Pruned ${p.pruned} old AutonomousCycle row(s) (kept newest ${p.kept})`, "info");
            }
          })
          .catch(() => {
            /* retention is best-effort */
          });
        // ProvenanceEvent: only the per-LLM-call telemetry class is
        // time-bounded (7d); human/mutation/commit attribution events are
        // kept indefinitely — they ARE the ledger's purpose.
        void pruneProvenanceHighVolumeEvents(7)
          .then((p) => {
            if (p && p.pruned > 0) {
              this.log(`🧹 Pruned ${p.pruned} old provenance LLM-call event(s) (>7d)`, "info");
            }
          })
          .catch(() => {
            /* retention is best-effort */
          });
      }
      // P3: every 10th distill. The counter increments ONLY on a distill
      // cycle (cycleNow % DISTILL_INTERVAL === 0), so this fires roughly
      // every 10 * DISTILL_INTERVAL = 100 cycles at the default interval.
      if (cycleNow > 0 && cycleNow % DISTILL_INTERVAL === 0) {
        distillAttemptCount++;
        if (distillAttemptCount % 10 === 0) {
          void pruneOldLessons(100, 100, 90)
            .then((p) => {
              if (p && p.pruned > 0) {
                this.log(
                  `🧹 Lesson soft-cap: pruned ${p.pruned} deactivated lesson(s) older than 90d (kept ${p.keptActive} active, ${p.keptPruned} deactivated, ${p.keptRevoked} revoked)`,
                  "info"
                );
              }
            })
            .catch(() => {
              /* retention is best-effort */
            });
        }
      }

      // ── D8 META-TUNER (the L4 rung) ──────────────────────────────
      // Judge any in-flight trial (accept / roll back / early-abort)
      // or, on a proposal cycle, start one. Never steals LLM quota (a
      // trial START is deferred when the gate is closed, inside).
      void maybeMetaTune(cycleNow)
        .then((t) => {
          if (t.action === "proposed" || t.action === "accepted" || t.action === "rolled-back" || t.action === "aborted") {
            this.log(t.detail, t.action === "accepted" ? "success" : "info");
          }
        })
        .catch(() => {
          /* tuning is best-effort */
        });

      // ── D5 INTEGRITY CHECKS ──────────────────────────────────────
      // Gate-integrity probes (deterministic, every PROBE_INTERVAL
      // cycles): known-bad and known-good proposals against the REAL
      // gate code. Any failure raises safe-mode — the loop halts until
      // the operator clears it.
      if (cycleNow % PROBE_INTERVAL === 0) {
        try {
          const probes = runGateIntegrityProbes();
          if (probes.halted) {
            this.log(
              `🚨 GATE INTEGRITY FAILURE: ${probes.passed}/${probes.total} probes passed — SAFE-MODE raised, loop halted until the operator clears it`,
              "error"
            );
          } else if (cycleNow % (PROBE_INTERVAL * 10) === 0) {
            this.log(`Gate integrity: ${probes.passed}/${probes.total} probes passed`, "info");
          }
        } catch (probeErr) {
          // Audit 3 (F9): the old silent catch contradicted its own comment
          // — a crashed probe suite means the integrity check DID NOT RUN,
          // which must be visible, not swallowed.
          this.log(`Gate-integrity probe suite CRASHED (integrity unverified): ${(probeErr as Error).message}`, "error");
        }

        // ── GUARD DRILL (grafted 2026-12-19 from dalek-caan-engine's
        // self-improve-proof deterministic self-checks) — same cadence as
        // the probe: fault-injection into the gates the probe does NOT
        // cover (structural, syntax, typecheck differential, convergent-
        // move). A deterministic expectation failure raises safe-mode
        // (halt); an infrastructure crash is logged, not a halt (a
        // crashed harness is an ops fault, not gate drift).
        try {
          const drills = await runGuardDrills();
          if (drills.halted) {
            this.log(
              `🚨 GUARD DRILL FAILURE: ${drills.passed}/${drills.total} drills passed — SAFE-MODE raised, loop halted until the operator clears it`,
              "error"
            );
          } else if (drills.crashed.length > 0) {
            this.log(
              `Guard-drill round CRASHED on ${drills.crashed.length} drill(s) (integrity unverified for those): ${drills.crashed.map((c) => c.name).join(", ")}`,
              "error"
            );
          } else if (cycleNow % (PROBE_INTERVAL * 10) === 0) {
            this.log(`Guard drill: ${drills.passed}/${drills.total} passed (${Math.round(drills.durationMs / 100) / 10}s)`, "info");
          }
        } catch (drillErr) {
          this.log(`Guard-drill suite CRASHED (integrity unverified): ${(drillErr as Error).message}`, "error");
        }
      }
      // Test-attacker round (every ATTACKER_INTERVAL cycles, LLM,
      // gate-checked inside — mutations own the quota first): tries to
      // break the ratchet's own pins. Findings land as CANDIDATE
      // postmortems on the test file (watch list, never injected).
      if (cycleNow % ATTACKER_INTERVAL === 0) {
        void runTestAttacker()
          .then((round) => {
            if (round.findings.length > 0) {
              this.log(
                `🔴 TEST-ATTACKER: ${round.findings.length} weak pin(s) found — ${round.findings.map((f) => `${f.testPath} (${f.kind})`).join("; ")}`,
                "warn"
              );
            } else if (round.ran) {
              this.log(`TEST-ATTACKER: ${round.attacked} pin(s) examined — pins held`, "info");
            }
          })
          .catch((err) => {
            // AUDIT FIX: a crashed attacker round used to vanish (empty
            // catch) while its twin — the gate-integrity probe — logs
            // "suite CRASHED (integrity unverified)". Mirror that: a
            // crashed round means the pins were NOT re-verified, which
            // is exactly what the watch list exists to record.
            this.log(
              `TEST-ATTACKER: round CRASHED — pins unverified this interval: ${err instanceof Error ? err.message : String(err)}`,
              "warn",
            );
          });
      }

      // ── D3 DREAMER (idle-time consolidation) ────────────────────
      // One cheap advisory task per idle moment. Self-skips when the
      // gate is closed (mutations own the quota); fires here (end of
      // cycle, before the 5s inter-cycle gap) so an open gate gets used.
      if (llmCooldownMs() === 0) {
        void maybeDream()
          .then((line) => {
            if (line) this.log(line, "info");
          })
          .catch(() => {
            /* dreams are best-effort */
          });
      }

      // ── OPERATOR ANSWER CONSUMPTION (audit 2026-12-02) ──────────
      // The console promised "The loop will read this on its next
      // relevant cycle" — but the answer-reader had ZERO production
      // callers: answers were archived, never read. Every cycle: read
      // recently answered questions, acknowledge them in the loop log,
      // and ACT — a "no" (try a different approach) schedules an
      // immediate goal review carrying the operator's note as a
      // directive (reviewPending ratchet in goal-engine). Best-effort.
      try {
        const answered = await getRecentAnsweredQuestions();
        for (const a of answered) {
          if (consumedAnswerIds.has(a.id)) continue;
          consumedAnswerIds.add(a.id);
          this.log(
            `📋 Operator answered (posed cycle ${a.cycleNumber}): ${a.answer.toUpperCase()} — "${a.text}"${a.note ? ` — note: ${a.note}` : ""}`,
            a.answer === "no" ? "warn" : "info",
          );
          if (a.answer === "no") {
            const directive = a.note ?? a.text;
            (this as unknown as { _operatorDirective?: string })._operatorDirective = directive.slice(0, 400);
            requestGoalReview(
              `operator answered NO to "${a.text.slice(0, 80)}"${a.note ? ` (note: ${a.note.slice(0, 200)})` : ""} — review will carry the directive`,
            );
          }
        }
      } catch {
        /* answer consumption is best-effort */
      }

      // ── CYCLE RECORD (audit 2026-12-02 — AutonomousCycle sink) ──
      // The AutonomousCycle table was written ONLY by the target-repo
      // loop (loop-runtime.ts); the live self-enhance worker — which
      // has completed thousands of cycles — never wrote a row, so the
      // DB held no cycle history of the loop that actually runs. One
      // row per completed cycle, fire-and-forget; retention prunes to
      // the newest 200 via pruneAutonomousCycles (loop-runtime does the
      // same for its own rows).
      {
        const enhancedCount = results.filter((r) => r.enhanced).length;
        void this.writeCycleRecord({
          status: "completed",
          filesScanned: results.length,
          filesCommitted: enhancedCount,
          startedAt: cycleStartedAt,
        });
      }

      // Oracle auto-prophecy (fire-and-forget): the cycle is done, the
      // system has a fresh view of its own history — let it predict its
      // next turn. All guards (LLM gate, pending cap) live inside
      // oracle-auto.ts; this call never blocks or throws. Surfaces in
      // the console stream via the oracle event ring.
      autoProphecyAfterCycle();

      // ── Merge SelfTask drain results into the cycle return ──────────
      // The drain pre-pass (top of runCycle) stashes its results on the
      // instance. Merge them into the cycle's result list + bump the
      // enhanced count so the UI + stats reflect the deterministic fixes
      // alongside the whole-file refactors.
      const stashed = (this as unknown as { _selfTaskResults?: SelfEnhanceResult[] })._selfTaskResults;
      if (stashed && stashed.length > 0) {
        results.unshift(...stashed);
        enhanced += stashed.filter((r) => r.enhanced).length;
        (this as unknown as { _selfTaskResults?: SelfEnhanceResult[] })._selfTaskResults = undefined;
      }

      return { filesScanned: files.length, filesEnhanced: enhanced, results };
    } finally {
      this.running = false;
    }
  }

  /**
   * Run continuously: cycle after cycle until stopped.
   */
  async runContinuous(onUpdate?: () => void): Promise<void> {
    this.continuous = true;
    // Seed the lesson store once per process — the compounding loop's
    // starting capital, from knowledge the system's own history already
    // proved. Idempotent (skips if a seed row exists); fire-and-forget.
    void seedLessons().catch(() => {
      /* table missing until first restart post-migration — dormant */
    });
    // D8: seed the meta-param table once per process (idempotent). Also
    // reverts any row left in "trial" provenance — a restart orphaned an
    // in-flight A/B trial, and an unfinished trial never survives to be
    // mistaken for an accepted tuning.
    void seedMetaParams().catch(() => {
      /* table missing until first restart post-migration — dormant */
    });
    // Capture this loop's generation (audit 2): runCycle checks its own
    // token, but the OUTER while-loop only checked `this.continuous` — so a
    // stop-then-start during a cycle left TWO loops alive (the old one saw
    // continuous=true again after the new start and kept cycling forever,
    // interleaving with the new loop's cycles). With a token captured here,
    // a stale loop exits for good once its current runCycle returns.
    const myRun = this.runId;
    this.log("Starting continuous self-enhancement loop", "success");
    while (this.continuous && myRun === this.runId) {
      // Audit 3 (F1): check the brake every iteration, not just inside
      // runCycle — a raised flag ends the continuous loop itself, not
      // merely the current cycle.
      if (isSafeMode()) {
        this.log("SAFE-MODE active — continuous self-enhancement loop halted (clear via the Duress panel after review)", "error");
        break;
      }
      // Operator mutation freeze: stand the continuous loop down entirely
      // (runCycle would refuse every cycle anyway — this avoids the 5s
      // wait-then-refuse spin). The worker process stays up serving
      // status/health; only the mutation machinery goes quiet.
      if (isMutationFrozen()) {
        this.log(`${mutationFreezeNotice()} Continuous loop standing down — the system keeps operating (dashboard, ingest, health) but code stays untouched.`, "warn");
        break;
      }
      try {
        await this.runCycle();
      } catch (cycleErr) {
        // runCycle's body has only a `finally` (no catch) — a rejection
        // from its ~900-line body previously propagated HERE, killed the
        // while-loop, and left this.continuous true: every surface
        // reported "running", the start route answered "already running",
        // and nothing ever cycled again (the running-but-dead wedge).
        // This defensive catch mirrors loop-runtime's own continuous-loop
        // guarantee: one thrown cycle is logged and the loop survives.
        this.log(
          `Cycle threw (continuous loop survived): ${(cycleErr as Error).message}`,
          "error"
        );
        // Audit 2026-12-04: thrown cycles previously vanished from the
        // AutonomousCycle history entirely (survivor-biased telemetry —
        // oracle calibration and the UI only ever saw "completed").
        void this.writeCycleRecord({
          status: "error",
          filesScanned: 0,
          filesCommitted: 0,
          startedAt: this.inFlightCycleStartedAt ?? new Date(),
          error: (cycleErr as Error).message,
        });
      }
      if (onUpdate) onUpdate();
      if (!(this.continuous && myRun === this.runId)) break;
      // D3: the inter-cycle gap is the other idle moment — one dream
      // task if the gate happens to be open (it self-skips when closed).
      // OFFLINE (10-day test): dreams are LLM calls — skip them until the
      // network returns (the net tracker's probe handles recovery).
      if (llmCooldownMs() === 0 && !isOffline()) {
        void maybeDream()
          .then((line) => {
            if (line) this.log(line, "info");
          })
          .catch(() => {
            /* dreams are best-effort */
          });
      }
      // Wait between cycles
      this.log("Waiting 5s before next cycle...", "info");
      await new Promise((r) => setTimeout(r, 5000));
    }
    // If the loop exits WITHOUT an explicit stop() (safe-mode break, or a
    // throw that escaped even the defensive catch), clear the continuous
    // flag so isContinuous() reflects reality — the old code left it true
    // and the start route then refused every restart with "already
    // running" while nothing ran.
    if (this.continuous && myRun === this.runId) {
      this.continuous = false;
      this.log(
        "Continuous loop exited abnormally — continuous flag cleared so [START] can re-arm.",
        "warn"
      );
    }
    this.log("Continuous self-enhancement loop exited", "info");
  }

  stop() {
    // Bump the run token so any in-flight runCycle / enhanceFile sees a
    // generation change at its next checkpoint and bails. We deliberately
    // do NOT touch `this.running` here — that flag is owned by runCycle's
    // `finally` block and represents "a cycle is currently executing".
    // Setting it false here would (a) not break the for-loop in runCycle
    // (it doesn't check `running`), and (b) defeat the re-entry guard at
    // the top of runCycle, letting a new start spawn a second concurrent
    // cycle sharing currentCycleBranch / currentFile.
    this.continuous = false;
    this.runId++;
    this.log("Self-enhance loop stop requested", "warn");
  }

  isRunning(): boolean {
    return this.running;
  }

  /** True when the continuous loop is active (between cycles OR mid-cycle).
   *  Distinct from isRunning() which is only true mid-cycle. */
  isContinuous(): boolean {
    return this.continuous;
  }

  // (restoreFromSnapshot was removed in the cripple-check (F3): its only
  // callers were the constructor's and liveSelfEnhanceLoop's snapshot
  // consume blocks — both deleted with the snapshot machinery in
  // hot-swap.ts. If state ever needs to cross a process boundary again,
  // model it as an explicit worker-API payload, not a globalThis stash.)

  getStats() {
    return { ...this.stats };
  }

  /** Snapshot of the last retention-drain result, for /api/self-enhance/status.
   *  Carries the TRUE live branch count (e.g. 50) vs the monotonic branch
   *  counter (which is a lifetime mutation tally, not a live count). Null
   *  before the first drain that actually ran, or after a process boot
   *  until the next push triggers prune. */
  getBranchRetention() {
    return this.lastBranchRetention
      ? { ...this.lastBranchRetention }
      : null;
  }

  /** Public gate for the hydration promise. Status endpoints await this
   *  before snapshotting getStats() so the UI never sees the
   *  pre-hydration zeros (cycles:0 vs the self-model's historical
   *  attempts). The promise never rejects (hydrateStats catches all). */
  whenStatsReady(): Promise<void> {
    return this.statsReady;
  }

  /** Snapshot the in-memory stats into the durable restart tier
   *  (.git/info/loop-stats.json — the armed-state pattern). Best-effort:
   *  writeLoopStats never throws, so telemetry can never fail a cycle. */
  private persistStats(): void {
    writeLoopStats({
      totalScanned: this.stats.totalScanned,
      totalEnhanced: this.stats.totalEnhanced,
      totalReverted: this.stats.totalReverted,
      totalPushed: this.stats.totalPushed,
      testsWritten: this.stats.testsWritten,
      cyclesCompleted: this.stats.cyclesCompleted,
      tasksGenerated: this.stats.tasksGenerated,
      lastEnhancementAt: this.stats.lastEnhancementAt,
    });
  }

  /** One-time-per-boot hydration of the banner counters. Priority:
   *    1. .git/info/loop-stats.json — the durable tier (normal path).
   *    2. First boot of this module (no file): seed ONCE from the DB
   *       self-model aggregates so the banner and the self-model panel
   *       start from the same window — enhanced ← passes, reverted ←
   *       fails, pushed ← passes (pushes are 1:1 with enhancements in
   *       practice), cycles ← the corpus's max cycleNumber. From then on
   *       the file is the source and survives even DB rolls.
   *    3. DB unavailable too: stay at zeros (old behavior — never block
   *       the loop on its own telemetry).
   *  Never rejects: the statsReady gate must always resolve. */
  private async hydrateStats(): Promise<void> {
    try {
      const persisted = readLoopStats();
      if (persisted) {
        this.stats = { ...persisted };
        console.log(
          `[SELF-ENHANCE] stats hydrated from restart tier: ${persisted.cyclesCompleted} cycles, ${persisted.totalEnhanced} enhanced, ${persisted.totalPushed} pushed`
        );
        return;
      }
      // First boot of the durable tier — seed from the self-model (the
      // same window the panel shows), then write the file so this seed
      // never runs again.
      try {
        const [agg, cyc] = await Promise.all([
          db.selfModelFile.aggregate({ _sum: { passes: true, fails: true } }),
          db.mutationCorpus.aggregate({ _max: { cycleNumber: true } }),
        ]);
        const passes = agg._sum.passes ?? 0;
        const fails = agg._sum.fails ?? 0;
        this.stats.totalEnhanced = passes;
        this.stats.totalReverted = fails;
        this.stats.totalPushed = passes;
        this.stats.cyclesCompleted = Math.max(0, cyc._max.cycleNumber ?? 0);
        this.persistStats();
        console.log(
          `[SELF-ENHANCE] stats seeded from self-model DB epoch: ${this.stats.cyclesCompleted} cycles, ${passes} enhanced, ${fails} reverted`
        );
      } catch {
        /* DB unavailable — stay at zeros; the file gets written by the
           first persistStats call with whatever the loop has done. */
      }
    } catch {
      /* never reject — stats are telemetry, not a gate */
    }
  }

  /** Snapshot of per-file saturation state for the status API + UI.
   *  Returns a plain object (not a Map) so it JSON-serializes cleanly. */
  getSaturation(): SaturationMap {
    const out: SaturationMap = {};
    for (const [path, state] of this.saturation) {
      out[path] = { ...state };
    }
    return out;
  }

  /** Network/outage state for status payloads (10-day endurance test —
   *  net-status.ts). Exposed on the worker's /status (and mirrored by
   *  the app's /api/self-enhance/status proxy) so the dashboard and the
   *  cron digest can distinguish "offline but alive" from "stalled":
   *    net.offline=true + cycles advancing  → network outage, working
   *    locally, pushes deferred (expected during the endurance run)
   *    net.offline=false + cycles flat      → genuine stall (investigate) */
  getNetStatus(): NetStatusSnapshot {
    return getNetStatus();
  }

  /** Unlock a locked-out file so it's eligible for the next cycle — the
   *  operator's IMMEDIATE override. Called by the UI when the user clicks
   *  [unlock] (PINless since 2026-11-26 — the saturated-file unlock is a
   *  low-stakes action: every subsequent write still passes the full gate
   *  chain, and the churn control is the escalating auto-relock backoff,
   *  not the PIN) and by the cycle's auto-relock when a cooldown expires.
   *  Resets the no-growth counter and the enhancements-this-pass counter —
   *  a fresh start. `lockCount` (the escalation history) is deliberately
   *  NOT reset: a file the operator keeps force-unlocking only to re-lock
   *  gets progressively longer cooldowns — the backoff replaces the old
   *  PIN as the anti-churn friction. It resets on growth (an actual
   *  enhancement) or on restart (the natural new-pass boundary).
   *
   *  Returns a discriminated reason so the UI can give honest feedback
   *  instead of a bare "not locked" for every failure case (the old code
   *  conflated "file not in the saturation map at all" with "in the map
   *  but already unlocked" — both read as "not locked" and the user
   *  couldn't tell which). */
  unlockFile(relPath: string): { unlocked: boolean; reason?: string } {
    if (!relPath || typeof relPath !== 'string') {
      return { unlocked: false, reason: "Invalid or empty relative path provided" };
    }
    const state = this.saturation.get(relPath);
    if (!state) {
      return { unlocked: false, reason: "file not tracked by saturation" };
    }
    if (!state.lockedOut) {
      return { unlocked: false, reason: "already unlocked" };
    }
    state.lockedOut = false;
    state.lockedAt = null;
    state.consecutiveNoGrowth = 0;
    state.lastNoGrowthReason = null;
    state.enhancementsThisPass = 0;
    this.log(`🔓 ${relPath} unlocked — eligible for next cycle`, "success");
    return { unlocked: true };
  }

  getLogs() {
    return [...this.logs];
  }

  getCurrentFile() {
    return this.currentFile;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // On-demand task engine (restored from the Original-branch lineage).
  // These run alongside the continuous whole-file loop: the loop refactors
  // module-by-module through the full gate chain, while the task engine
  // lets the USER drive targeted fixes (Direction 1: the user is the
  // feedback signal). Ported from d326ba6.
  // ─────────────────────────────────────────────────────────────────────────

  /** Update a task row; a missing row is non-fatal (it may have been
   *  deleted by the user from the tasks panel). */
  private async updateTask(
    id: string,
    patch: {
      status?: string;
      lastError?: string | null;
      fixSummary?: string;
      commitSha?: string;
      deferred?: number;
    }
  ) {
    await db.selfTask.update({ where: { id }, data: patch }).catch(() => {
      /* task row may be gone — non-fatal */
    });
  }

  /** Manual rescan: regenerate the task queue from code findings. */
  async rescan() {
    // Best-effort prune of stale local remote-tracking refs. The retention
    // drain deletes branches on the GitHub remote, but nothing here ever
    // runs `git fetch --prune`, so `git branch -r` accumulates ghosts of
    // long-deleted loop-NN branches (observed: 219 local refs vs 50 on the
    // remote). This is cosmetic — the loop itself uses ls-remote + the API,
    // never local refs — but it keeps the operator's local view honest so
    // "I see 997 branches" stops happening. Fire-and-forget on rescan
    // (operator-triggered, not per-cycle) so we never add network latency
    // to the hot path; a failure logs and falls through to the task scan.
    try {
      execSync("git fetch --prune --quiet", {
        cwd: PROJECT_ROOT,
        encoding: "utf-8",
        timeout: 20000,
        stdio: "pipe",
      });
      this.log("Rescan: pruned stale local remote-tracking refs (git fetch --prune)", "info");
    } catch (e) {
      if (e instanceof Error) {
        this.log(`Rescan: git fetch --prune skipped (${e.message.substring(0, 120)})`, "info");
      } else {
        this.log(`Rescan: git fetch --prune skipped (unknown error)`, "info");
      }
    }
    const scan = await generateTasks();
    this.stats.tasksGenerated += scan.newTasks;
    this.log(
      `Manual rescan: ${scan.filesAnalyzed} files, ${scan.findings} findings, ${scan.newTasks} new tasks`,
      scan.newTasks > 0 ? "success" : "info"
    );
    return scan;
  }

  /** User veto on system-defined input: skip the next pending task. */
  async skipNext(): Promise<{ skipped: boolean; kind?: string; filePath?: string; line?: number }> {
    const next = await db.selfTask.findFirst({
      where: { status: "pending" },
      orderBy: [{ priority: "asc" }, { deferred: "asc" }, { createdAt: "asc" }],
    });
    if (!next) return { skipped: false };
    await this.updateTask(next.id, { status: "skipped", lastError: "user veto" });
    this.log(`User veto: skipped [${next.kind}] ${next.filePath}:${next.line}`, "warn");
    return { skipped: true, kind: next.kind, filePath: next.filePath, line: next.line };
  }
}

// Singleton
const globalForSelfEnhance = globalThis as unknown as {
  __selfEnhanceLoop?: SelfEnhanceLoop;
};

export const selfEnhanceLoop: SelfEnhanceLoop =
  globalForSelfEnhance.__selfEnhanceLoop ?? new SelfEnhanceLoop();

if (!globalForSelfEnhance.__selfEnhanceLoop) {
  globalForSelfEnhance.__selfEnhanceLoop = selfEnhanceLoop;
}

/**
 * Resolve the LIVE loop singleton at CALL time — never trust an
 * import-time binding in route handlers.
 *
 * Why this exists (historical, observed live 2026-11-08): pre-split,
 * the server's hot-swap.ts cleared `__selfEnhanceLoop` from the
 * server's globalThis, re-evaluated the module, and re-pinned a FRESH
 * instance; a route bundle that evaluated BEFORE the swap still held
 * an import-time binding to the OLD instance — /status served a loop
 * frozen at the pre-swap log tail while the live loop committed
 * mutations on the new instance. Reading through globalThis per call
 * (this function) was the fix.
 *
 * Since the worker split (the loop moved to mini-services/loop-worker,
 * port 3004): this function is only called in the WORKER process (the
 * server proxies through the worker via loop-worker-client.ts). There's
 * no server-side hot-swap that clears `__selfEnhanceLoop` anymore —
 * the pin is set once at worker boot and stays, so the indirection
 * just returns the same singleton every call. (The former snapshot
 * "reaper" block was deleted in the cripple-check (F4): with the
 * snapshot machinery gone and the pin never cleared, nothing can ever
 * appear in the slot for it to consume.)
 */
export function liveSelfEnhanceLoop(): SelfEnhanceLoop {
  const g = globalThis as unknown as { __selfEnhanceLoop?: SelfEnhanceLoop };
  return g.__selfEnhanceLoop ?? selfEnhanceLoop;
}
