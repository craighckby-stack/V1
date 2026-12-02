/**
 * Self-enhance loop armed-intent store — the wipe-proof tier for "this loop
 * was started / rebooted".
 *
 * WHY THIS FILE EXISTS
 * ─────────────────────
 * The self-enhance loop's `continuous` flag lives in memory. A process
 * restart (dev-server reload, crash, sandbox reboot) resets it to false —
 * so an operator who pressed [START] or saved a Gemini key (which reboots
 * the loop) finds a dead loop after the next server recycle, and has to
 * press [START] again by hand. That defeats "automate this with system
 * start": the whole point of wiring a Gemini key + reboot is that the loop
 * keeps running on its own.
 *
 * The autonomous loop already has this pattern (./armed-state.ts,
 * `.git/info/loop-armed-state.json`). This file is the parallel tier for
 * the self-enhance loop — a SEPARATE file (`.git/info/loop-self-enhance-
 * armed.json`) so the two loops' intents never collide (you can arm the
 * autonomous loop and stop the self-enhance loop, or vice versa, and each
 * intent survives independently across restarts).
 *
 * .git/info/ is never tracked, never committed, and survives both process
 * restarts and the sandbox's SQLite rollbacks — same wipe-proof contract
 * as the autonomous loop's armed state. See armed-state.ts for the full
 * rationale.
 *
 * SEMANTICS (one boolean, written by exactly three call sites)
 *   [START]  / POST /api/self-enhance/start  → markSelfEnhanceArmed(true,  "operator-start")
 *   [REBOOT] / POST /api/self-enhance/reboot → markSelfEnhanceArmed(true,  "reboot-on-config")
 *   [STOP]   / POST /api/self-enhance/stop  → markSelfEnhanceArmed(false, "operator-stop")
 *
 * The boot auto-start (self-enhance-loop constructor) reads this file: if
 * the operator left the loop armed, the fresh process re-arms it. Safe-mode
 * (duress) and an in-flight cycle are respected — see the constructor.
 * [STOP] clears the intent so nothing auto-starts again until the next
 * explicit [START] or [SAVE · VERIFY · REBOOT].
 *
 * Pure leaf: fs + path + PROJECT_ROOT only, no pipeline imports — safe to
 * load from anywhere (self-enhance-loop constructor, API routes).
 */
import { mkdirSync, readFileSync } from "fs";
import { atomicWriteFileSync } from "../core/atomic-file";
import { join } from "path";
import { PROJECT_ROOT } from "../core/paths";

const ARMED_STATE_FILE = PROJECT_ROOT ? join(
  PROJECT_ROOT,
  ".git/info/loop-self-enhance-armed.json"
) : undefined;

export interface SelfEnhanceArmedState {
  /** The operator's intent. true = armed (auto-run on boot). */
  armed: boolean;
  /** ISO timestamp of the last change — for the boot log line. */
  at: string;
  /** What made the change. */
  by: string;
}

/** Persist the armed intent. Never throws — a persistence failure must
 *  never fail a start/stop that already succeeded in memory (the in-memory
 *  flag remains the live source; the disk file is the restart tier). */
export function markSelfEnhanceArmed(armed: boolean, by: string): void {
  // TEST-ORIGIN GUARD (pollution class: "armed by test-run"): a test run
  // must NEVER write the production armed tier. The incident: a test
  // called markSelfEnhanceArmed(true, "test-run"), the file survived with
  // armed:true, and every subsequent boot auto-started the loop on a
  // TEST'S intent. Refuse outright under any test runner — tests that
  // need to exercise the write path pin the guard/read functions instead
  // (see self-enhance-armed-state.test.ts).
  // ARGV SIGNAL (operator, 2026-11-24): Bun 1.3.14's NO-ARGS `bun test`
  // mode (how the health monitor invokes the suite) sets
  // NODE_ENV=development, not "test" — the env checks above are dead in
  // exactly that mode. `bun test` in BOTH modes rewrites process.argv[1]
  // to the *.test.* entry file; plain scripts never have one.
  const isTestOrigin =
    process.env.BUN_TEST === "1" ||
    process.env.VITEST === "1" ||
    process.env.NODE_ENV === "test" ||
    /\.test\.[cm]?[jt]sx?$/.test(process.argv[1] ?? "");

  if (isTestOrigin) {
    console.error(
      `markSelfEnhanceArmed: refused test-origin write (armed=${armed}, by=${by}) — tests must never write the production armed tier.`
    );
    return;
  }

  if (!PROJECT_ROOT || !ARMED_STATE_FILE) {
    console.error(`markSelfEnhanceArmed: Cannot write armed state because PROJECT_ROOT is undefined. Persistence skipped.`);
    return;
  }
  if (typeof armed !== "boolean") {
    console.error("markSelfEnhanceArmed: 'armed' must be a boolean.");
    return;
  }
  if (typeof by !== "string" || by.trim().length === 0) {
    console.error("markSelfEnhanceArmed: 'by' must be a non-empty string.");
    return;
  }

  const infoDir = join(PROJECT_ROOT, ".git/info");

  try {
    // Ensure directory exists. recursive: true handles parent dirs too, avoiding pre-check race condition.
    mkdirSync(infoDir, { recursive: true });
    const entry: SelfEnhanceArmedState = {
      armed,
      at: new Date().toISOString(),
      by,
    };
    atomicWriteFileSync(ARMED_STATE_FILE, JSON.stringify(entry, null, 2));
  } catch (error) {
    console.error(
      `markSelfEnhanceArmed: Failed to persist armed state (armed=${armed}) to ${ARMED_STATE_FILE}. Check file system permissions or PROJECT_ROOT validity. Operation failed for 'by': ${by}. Directory path attempted: ${infoDir}. Error details:`,
      error instanceof Error ? error.message : String(error)
    );
  }
}

/** Read the persisted intent. null when absent, unreadable, or torn —
 *  the caller treats null as "not armed" (fail-closed: a missing file
 *  must never fabricate an armed state). A MALFORMED file (bad JSON,
 *  missing `armed` boolean) is ALSO null — never fabricate armed from
 *  a bad read. */
export function readSelfEnhanceArmedState(): SelfEnhanceArmedState | null {
  if (!PROJECT_ROOT || !ARMED_STATE_FILE) {
    // Fail closed: if we can't locate the file, assume not armed.
    return null;
  }
  
  try {
    const raw = readFileSync(ARMED_STATE_FILE, "utf8");
    const parsed: unknown = JSON.parse(raw);

    // Validate the parsed object structure strictly against the interface
    if (
      typeof parsed === 'object' && 
      parsed !== null && 
      'armed' in parsed && 
      'at' in parsed && 
      'by' in parsed &&
      typeof parsed.armed === "boolean" &&
      typeof parsed.at === "string" &&
      typeof parsed.by === "string" &&
      parsed.by.trim() !== ""
    ) {
      // Rely on JSON.parse success and structural checks; complex date regex is removed for simplicity/robustness.
      return {
        armed: parsed.armed,
        at: parsed.at,
        by: parsed.by
      };
    }
    
    console.error(
      "readSelfEnhanceArmedState: Invalid armed state format in file",
      ARMED_STATE_FILE,
      "Expected format: { armed: boolean, at: ISO date string, by: non-empty string }"
    );
    return null;
  } catch (error) {
    // Catches both readFileSync errors (I/O, including file not found) and JSON.parse errors (malformed content)
    const isFileNotFound = error instanceof Error && 
      (error.message.includes('ENOENT') || error.message.includes('file not found'));
    
    console.error(
      `readSelfEnhanceArmedState: ${isFileNotFound ? 'Armed state file not found' : 'Failed to read or parse armed state file'} at`,
      ARMED_STATE_FILE,
      "Error:",
      error instanceof Error ? error.message : String(error)
    );
    return null;
  }
}