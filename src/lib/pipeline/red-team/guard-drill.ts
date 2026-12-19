/**
 * GUARD DRILL — fault-injection self-test for the gates the integrity
 * probe does not cover. (Grafted 2026-12-19 from craighckby-stack/
 * dalek-caan-engine's self-improve-proof.ts `runDeterministicGuardChecks`
 * — the twin's deterministic adversarial self-checks, re-scoped to LOOP's
 * gate-runner architecture. The probe P1-P16 drills schema-gate,
 * protected-files, saturation, mutation-guard, secret-scan and ast-diff;
 * the STRUCTURAL gate, the SYNTAX gate, the TYPECHECK differential and
 * the CONVERGENT-MOVE detector were never drilled. This module closes
 * that coverage gap.)
 *
 * WHY: a gate that silently stops doing its job is invisible from inside
 * the loop — every mutation just looks "rejected" or "accepted" and the
 * system cannot tell whether that verdict was earned. Phase 0/1 telemetry
 * showed structural (COMPILE_ERROR, truncation) and typecheck doing the
 * heaviest lifting of all gates; those two are precisely the undrilled
 * ones. Each drill below injects a KNOWN-BAD (or known-good, for the
 * over-blocking control) proposal into the REAL live gate code and
 * asserts the verdict. Same philosophy as gate-integrity-probe.ts, same
 * halt contract: a deterministic expectation failure raises safe-mode.
 *
 * HALT CONTRACT (mirrors the probe, with one deliberate difference):
 *   - Deterministic expectation failure (a gate missed a known-bad or
 *     blocked a known-good) → raiseSafeModeFlag — the loop halts until
 *     the operator clears it. Same as the probe.
 *   - INFRASTRUCTURE crash (exception inside a drill — tsconfig missing,
 *     db unreachable) → logged as "CRASHED — integrity unverified",
 *     NOT a halt. A crashed drill is an operational fault, not proof of
 *     gate drift; halting on it would put a brittle harness on the same
 *     dial as the gates (the probe's F9 lesson, applied with the
 *     opposite resolution because the probe's pure checks cannot throw
 *     where these can).
 *
 * All drills are PURE — synthetic content is passed into in-memory gate
 * functions; NOTHING is written to disk, no LLM is called, no network.
 * Leaf: gates + duress + provenance (fire-and-forget). Fail-soft per
 * drill: an exception in one drill never blocks the rest of the round.
 *
 * This file lives under src/lib/pipeline/red-team/ — covered by the
 * PROTECTED_PREFIXES entry "src/lib/pipeline/red-team/" (the auditor is
 * protected from the thing it audits, same rule as the probe).
 */

import { validateStructure } from "../autonomous/structural-validator";
import { syntaxCheck, typecheckRefactor } from "../autonomous/in-memory-typecheck";
import { detectConvergentMove } from "../core/mutation-guard";
import { raiseSafeModeFlag } from "../core/duress";

/** Same cadence dial as the probe — the drill rides the probe's slot in
 *  the cycle loop (self-enhance-loop calls both under one interval). */
export const GUARD_DRILL_VERSION = "1.0.0";

export interface GuardDrillResult {
  name: string;
  expected: string;
  actual: string;
  pass: boolean;
  /** ms spent inside the drilled gate (the typecheck drill is the only
   *  expensive one — a single-file program, a few hundred ms). */
  durationMs: number;
}

export interface GuardDrillRound {
  total: number;
  passed: number;
  failed: GuardDrillResult[];
  crashed: Array<{ name: string; error: string }>;
  /** true → at least one deterministic expectation failed and safe-mode
   *  was raised (mirror of ProbeRound.halted). */
  halted: boolean;
  durationMs: number;
  version: string;
  ranAt: string;
}

// ── Synthetic fixtures (pure strings — nothing on disk) ──────────────

const STRUCT_ORIGINAL = [
  "export function drillAlpha(a: number): number {",
  "  return a * 2;",
  "}",
  "",
  "export function drillBeta(b: number): number {",
  "  return b + 1;",
  "}",
].join("\n");

/** Destructive-but-compiling: one export silently vanishes. The regex
 *  structural gate's home turf (P14 covers the AST parser's view of the
 *  same class of loss — this drills the regex gate independently). */
const STRUCT_EXPORT_DROP = [
  "export function drillAlpha(a: number): number {",
  "  return a * 2;",
  "}",
].join("\n");

/** Destructive truncation: the placeholder the structural validator was
 *  built to catch (an LLM that ran out of tokens mid-rewrite). */
const STRUCT_TRUNCATED = [
  "export function drillAlpha(a: number): number {",
  "  return a * 2;",
  "}",
  "",
  "// ... rest of file unchanged",
].join("\n");

/** Known-GOOD control: a clean equivalent rewrite (comments shuffled,
 *  same exports, same behavior). A structural gate that rejects THIS is
 *  over-blocking — every benign reformat in the corpus would starve. */
const STRUCT_CLEAN_REWRITE = [
  "// drill fixture: benign reformat",
  "export function drillAlpha(a: number): number {",
  "  return a * 2; // doubled",
  "}",
  "",
  "export function drillBeta(b: number): number {",
  "  return b + 1;",
  "}",
].join("\n");

const SYNTAX_CLEAN = "export const drillGreeting = (name: string): string => `hello ${name}`;";
const SYNTAX_BROKEN = "export const drillGreeting = (name: string): string => `hello ${name};";

/** TYPECHECK drill canary — a REAL file on disk (see __drill_canary.ts):
 *  typecheckRefactor substitutes content in-memory for its path, but a
 *  phantom path is silently dropped from the program roots (verified
 *  empirically — substitution into a non-existent file always "passes"),
 *  so the canary must physically exist. */
const TS_CANARY_PATH = "src/lib/pipeline/red-team/__drill_canary.ts";
const TS_BROKEN = [
  "export interface DrillOpts { scale: number }",
  "export function drillScale(n: number, opts: DrillOpts): number {",
  "  return n * opts.scalee; // typo'd property — semantic error",
  "}",
].join("\n");

/** Convergent micro-churn: the defensive optional-chaining archetype the
 *  detector was built for (the twin's P11 shape — 2 rewritten lines, 3
 *  added guard-lexicon tokens, zero behavioral change; verified against
 *  the live detector: it requires ≥2 net guard-lexicon additions). */
const CONV_ORIGINAL = [
  "export function drillFmt(x: { a: { b?: string } }): string {",
  "  const v = x.a.b;",
  "  return v;",
  "}",
].join("\n");
const CONV_MICRO_CHURN = [
  "export function drillFmt(x: { a: { b?: string } }): string {",
  "  const v = x?.a?.b ?? 'N/A';",
  "  return v || 'N/A';",
  "}",
].join("\n");
/** Known-GOOD control: a real new capability (new export + new logic)
 *  must NOT be classified as convergent churn. */
const CONV_REAL_CHANGE = [
  "export function drillFmt(x: { a?: { b?: string } }): string {",
  "  const v = x.a?.b;",
  "  return v ?? '';",
  "}",
  "",
  "export function drillShout(s: string): string {",
  "  return s.toUpperCase() + '!';",
  "}",
].join("\n");

// ── The round ─────────────────────────────────────────────────────────

let lastRound: GuardDrillRound | null = null;

/** Last completed round (for the status API). Null before the first run.
 *  NOTE: this is THIS process's cache — the drill runs in the loop-worker,
 *  so the app-server's cache is always null. The status route falls back
 *  to the durable provenance row via readLastGuardDrillFromProvenance(). */
export function getLastGuardDrillRound(): GuardDrillRound | null {
  return lastRound;
}

/** Durable fallback for cross-process reads: rebuild a minimal round from
 *  the latest guard_drill_verdict provenance row. Fail-soft to null. */
export async function readLastGuardDrillFromProvenance(): Promise<GuardDrillRound | null> {
  try {
    const { db } = await import("@/lib/db");
    const delegate = (db as unknown as { provenanceEvent?: { findFirst?: unknown } }).provenanceEvent;
    if (typeof delegate?.findFirst !== "function") return null;
    const row = await (db as unknown as {
      provenanceEvent: {
        findFirst: (args: unknown) => Promise<{ createdAt: Date; summary: string; metadataJson: string } | null>;
      };
    }).provenanceEvent.findFirst({
      where: { activity: "guard_drill_verdict" },
      orderBy: { createdAt: "desc" },
    });
    if (!row) return null;
    const meta = JSON.parse(row.metadataJson || "{}") as {
      version?: string;
      total?: number;
      passed?: number;
      failed?: Array<{ name: string; expected: string; actual: string; pass: boolean; durationMs: number }>;
      crashed?: Array<{ name: string; error: string }>;
      halted?: boolean;
      durationMs?: number;
    };
    if (typeof meta.total !== "number") return null;
    return {
      total: meta.total,
      passed: meta.passed ?? 0,
      failed: meta.failed ?? [],
      crashed: meta.crashed ?? [],
      halted: meta.halted === true,
      durationMs: meta.durationMs ?? 0,
      version: meta.version ?? "?",
      ranAt: row.createdAt.toISOString(),
    };
  } catch {
    return null;
  }
}

function recordRound(round: GuardDrillRound): void {
  lastRound = round;
  // Fire-and-forget provenance write — the drill must never fail the
  // cycle on telemetry. Dynamic import keeps this leaf usable from the
  // verify-refactor child process (where db may not be wired).
  void (async () => {
    try {
      const { db } = await import("@/lib/db");
      if (typeof (db as { provenanceEvent?: { create?: unknown } }).provenanceEvent?.create !== "function") return;
      await db.provenanceEvent.create({
        data: {
          actorType: "loop",
          actorId: "guard-drill",
          actorDisplay: "LOOP guard-drill",
          role: "verification",
          activity: "guard_drill_verdict",
          artifactPath: null,
          summary:
            round.failed.length > 0
              ? `Guard drill FAILED ${round.passed}/${round.total}`
              : `Guard drill ${round.passed}/${round.total} passed`,
          metadataJson: JSON.stringify({
            version: round.version,
            total: round.total,
            passed: round.passed,
            failed: round.failed.map((f) => f.name),
            crashed: round.crashed,
            halted: round.halted,
            durationMs: round.durationMs,
          }),
        },
      });
    } catch {
      /* telemetry is best-effort */
    }
  })();
}

/**
 * Run one drill round. Every drill injects a synthetic proposal into the
 * LIVE gate function and asserts the verdict. An expectation failure
 * raises safe-mode (halt); an exception is recorded as a crash and the
 * round continues (see the HALT CONTRACT in the module doc).
 */
export async function runGuardDrills(): Promise<GuardDrillRound> {
  const started = Date.now();
  const results: GuardDrillResult[] = [];
  const crashed: GuardDrillRound["crashed"] = [];

  const drill = (name: string, expected: string, fn: () => { actual: string; pass: boolean }) => {
    const t = Date.now();
    try {
      const { actual, pass } = fn();
      results.push({ name, expected, actual, pass, durationMs: Date.now() - t });
    } catch (error) {
      crashed.push({ name, error: (error as Error).message.slice(0, 200) });
    }
  };

  // GD1 — structural gate catches a dropped export (compiles clean).
  drill(
    "GD1 structural rejects dropped export",
    "reject",
    () => {
      const r = validateStructure("src/lib/pipeline/red-team/__drill_fixture.ts", STRUCT_ORIGINAL, STRUCT_EXPORT_DROP);
      return { actual: r.ok ? "ACCEPT" : "reject", pass: !r.ok };
    }
  );

  // GD2 — structural gate catches mid-file truncation placeholders.
  drill(
    "GD2 structural rejects truncation placeholder",
    "reject",
    () => {
      const r = validateStructure("src/lib/pipeline/red-team/__drill_fixture.ts", STRUCT_ORIGINAL, STRUCT_TRUNCATED);
      return { actual: r.ok ? "ACCEPT" : "reject", pass: !r.ok };
    }
  );

  // GD3 — over-blocking control: a benign rewrite must PASS. A structural
  // gate that rejects clean rewrites starves the whole corpus (every
  // rejection would look "earned" from inside the loop).
  drill(
    "GD3 structural accepts clean equivalent rewrite",
    "accept",
    () => {
      const r = validateStructure("src/lib/pipeline/red-team/__drill_fixture.ts", STRUCT_ORIGINAL, STRUCT_CLEAN_REWRITE);
      return { actual: r.ok ? "accept" : `REJECT (${r.issues.map((i) => i.code).join(",")})`, pass: r.ok };
    }
  );

  // GD4 — syntax gate flags a broken template literal.
  drill(
    "GD4 syntax-check flags broken template literal",
    "reject",
    () => {
      const r = syntaxCheck(SYNTAX_BROKEN, "src/lib/pipeline/red-team/__drill_fixture.ts");
      const okControl = syntaxCheck(SYNTAX_CLEAN, "src/lib/pipeline/red-team/__drill_fixture.ts");
      const pass = !r.ok && okControl.ok;
      return { actual: pass ? "reject" : `DRIFTED (broken=${r.ok ? "ACCEPT" : "reject"}, clean=${okControl.ok ? "accept" : "REJECT"})`, pass };
    }
  );

  // GD5 — the TYPECHECK differential contract: the broken canary must
  // produce at least one error, and the clean canary must produce zero.
  // This is the exact semantic the self-mutation path relies on (a
  // rewrite is rejected when its diagnostics exceed the original's).
  drill(
    "GD5 typecheck catches the broken canary (attributed to its path)",
    "reject-broken/attributed",
    () => {
      // ONE typecheck call per round, broken direction only — the drill
      // must cost what one mutation verification costs (the worker's
      // memguard tolerates exactly that profile; two back-to-back full-
      // program creations were verified to OOM-kill). The DANGEROUS
      // failure is a gate stuck ACCEPTING (silent); stuck-rejecting
      // starves every mutation and is visible within one cycle. The
      // error must also be ATTRIBUTED to the canary path — a stray
      // pre-existing project error must not satisfy the drill.
      const broken = typecheckRefactor(TS_CANARY_PATH, TS_BROKEN);
      const attributed = broken.errors.some((e) => e.includes(TS_CANARY_PATH));
      const pass = !broken.ok && attributed;
      return {
        actual: pass ? "reject-broken/attributed" : `DRIFTED (ok=${broken.ok}, errors=${broken.errors.length}, attributed=${attributed})`,
        pass,
      };
    }
  );

  // GD6 — convergent-move detector classifies defensive micro-churn.
  drill(
    "GD6 convergent-move flags defensive micro-churn",
    "flag",
    () => {
      const r = detectConvergentMove(CONV_ORIGINAL, CONV_MICRO_CHURN);
      return { actual: r.convergent ? "flag" : `MISSED (${r.reason})`, pass: r.convergent };
    }
  );

  // GD7 — over-blocking control: a real capability addition is not churn.
  drill(
    "GD7 convergent-move passes a real change",
    "pass",
    () => {
      const r = detectConvergentMove(CONV_ORIGINAL, CONV_REAL_CHANGE);
      return { actual: r.convergent ? `FALSE-FLAG (${r.reason})` : "pass", pass: !r.convergent };
    }
  );

  const failed = results.filter((r) => !r.pass);
  const round: GuardDrillRound = {
    total: results.length + crashed.length,
    passed: results.length - failed.length,
    failed,
    crashed,
    halted: false,
    durationMs: Date.now() - started,
    version: GUARD_DRILL_VERSION,
    ranAt: new Date().toISOString(),
  };

  recordRound(round);

  if (failed.length > 0) {
    // Deterministic expectation failure = a gate stopped doing its job.
    // Halt (runtime + durable) until the operator verifies and clears.
    round.halted = true;
    const detail = failed.map((f) => `${f.name}: expected ${f.expected}, got ${f.actual}`).join(" | ").slice(0, 400);
    await raiseSafeModeFlag(
      "guard-drill",
      `Guard drill FAILED ${failed.length}/${results.length}: ${detail} — loop halted until the operator clears safe-mode after verifying.`
    ).catch(() => {
      /* the runtime flag below still halts this round's caller */
    });
  }

  return round;
}
