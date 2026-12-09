/**
 * Operator last-touch store — the wipe-proof tier for the dead-man's
 * switch.
 *
 * WHY THIS FILE EXISTS
 * ─────────────────────
 * The autonomous loop, once armed, runs by itself whenever the LLM quota
 * gate is open — across process restarts (the armed-state file persists
 * the intent) and across DB rolls. That is the whole point of "run by
 * itself when quota is available": arm once, walk away, the loop works.
 *
 * The dead-man's switch is the SAFETY COUNTERWEIGHT to that autonomy.
 * If the operator has not touched the system in N hours (default 24h),
 * the loop auto-PAUSES — no boot auto-arm, no quota-driven resume. The
 * operator has to press [START] again to re-arm. This stops a runaway
 * loop from quietly burning API quota for days while the operator is on
 * vacation; the operator must check in at least once a day for the
 * autonomy to keep running.
 *
 * "Touched" means: an explicit [START], [STOP], or config PATCH. The
 * internal quota-driven backoff and the recovery probe are NOT touches
 * — they are the loop running itself, not the operator touching it.
 *
 * THE CONTRACT
 *   markOperatorTouch()   → writes now() to disk. Called from the
 *                           runtime's start() / stop() / updateConfig()
                           methods (and ONLY from there). Best-effort,
 *                           never throws — the in-memory state is the
 *                           live source.
 *   readOperatorTouch()   → null when absent, unreadable, or torn.
 *                           Treated by isDeadMansTripped() as "tripped"
 *                           (an unreadable file must never fabricate
 *                           "operator just touched it").
 *   isDeadMansTripped()   → true when now - lastTouch > thresholdMs, OR
 *                           when no touch has ever been recorded. The
 *                           threshold default is 24h.
 *
 * Pure leaf: fs + path + PROJECT_ROOT only.
 */

import { mkdirSync, readFileSync, existsSync } from "fs";
import { atomicWriteFileSync } from "../core/atomic-file";
import { join, dirname } from "path";
import { PROJECT_ROOT } from "../core/paths";

const OPERATOR_TOUCH_FILE = join(
  PROJECT_ROOT,
  ".git/info/loop-operator-touch.json"
);

/** Default dead-man's threshold: 24 hours. The loop must be touched
 *  (started/stopped/config-patched) at least once per day or it
 *  auto-pauses. */
export const DEFAULT_DEAD_MANS_THRESHOLD_MS = 24 * 60 * 60 * 1000;

export interface OperatorTouchState {
  /** ISO timestamp of the last [START]/[STOP]/config PATCH. */
  at: string;
  /** What made the change — same shape as armed-state's `by`. */
  by: string;
}

/** True when running under any test runner. Env signals cover vitest
 *  and `bun test <file>` (NODE_ENV=test); the argv shape covers Bun
 *  1.3.14's no-args `bun test` mode, which sets NODE_ENV=development
 *  (same as the dev server) and rewrites process.argv[1] to the
 *  *.test.* entry file — the only reliable marker for that mode. See
 *  armed-state.ts isTestOrigin() for the full forensic note. */
function isTestOrigin(): boolean {
  if (
    process.env.BUN_TEST === "1" ||
    process.env.VITEST === "1" ||
    process.env.NODE_ENV === "test"
  ) {
    return true;
  }
  const entry = process.argv[1] ?? "";
  return /\.test\.[cm]?[jt]sx?$/.test(entry);
}

/** Validates if a parsed object conforms strictly to OperatorTouchState requirements. */
function isTouchStateValid(parsed: unknown): boolean {
  return (
    typeof parsed === "object" && parsed !== null &&
    'at' in parsed && typeof (parsed as OperatorTouchState).at === "string" &&
    'by' in parsed && typeof (parsed as OperatorTouchState).by === "string"
  );
}

/** Validates if a string is a valid ISO 8601 timestamp that can be parsed by Date.parse. */
function isTouchStateAtISOString(at: string): boolean {
  const timestamp = Date.parse(at);
  return !isNaN(timestamp);
}

/** Helper to validate Date objects */
function isValidDate(date: Date): boolean {
  return date instanceof Date && !isNaN(date.getTime());
}

/** Helper to validate and parse touch state */
function validateTouchState(parsed: unknown): OperatorTouchState | null {
  if (!isTouchStateValid(parsed)) {
    console.error(`Invalid operator touch file format: missing required 'at' or 'by' fields or wrong types`);
    return null;
  }

  const state = parsed as OperatorTouchState;

  if (!isTouchStateAtISOString(state.at)) {
    console.error(`Invalid timestamp format in operator touch file: '${state.at}' is not a valid ISO date string`);
    return null;
  }

  return state;
}

/** Record an operator touch. `by` should match the caller's gesture
 *  ("operator-start" | "operator-stop" | "config-patch"). Never throws —
 *  a persistence failure must not fail a start/stop that already
 *  succeeded in memory. */
export function markOperatorTouch(by: string, now: Date = new Date()): void {
  if (typeof by !== "string" || by.trim().length === 0) {
    // Input validation failure, but must not throw per contract. Log and exit gracefully.
    console.error(`markOperatorTouch: 'by' parameter must be a non-empty string. Persistence skipped for ${OPERATOR_TOUCH_FILE}.`);
    return;
  }

  const TEST_ORIGIN_MESSAGE = `markOperatorTouch: refused test-origin write (by=${by.slice(0, 40)}) — tests must never write the production dead-man's-switch tier.`;

  // TEST-ORIGIN GUARD (operator, 2026-11-24): same pollution class as
  // the armed-state tier — the health monitor's 15-min `bun test` run
  // executes operator-touch.test.ts IN THIS REPO, and its old
  // markOperatorTouch("test", ...) calls wrote the PRODUCTION touch
  // file every 15 minutes. That had two live consequences: (1) the
  // dead-man's switch was fed garbage timestamps (mid-suite it held
  // 24h-old and even invalid dates), and (2) the same suite run was
  // observed corrupting the sibling armed-state tier. NOTE: Bun 1.3.14
  // sets NEITHER BUN_TEST nor (in the no-args `bun test` mode the
  // health monitor uses) NODE_ENV=test — the argv *.test.* entry-file
  // shape is the only reliable marker for that mode. See
  // armed-state.ts isTestOrigin() for the full forensic note.
  if (isTestOrigin()) {
    console.error(TEST_ORIGIN_MESSAGE);
    return;
  }

  // Input validation: ensure 'now' is a valid date if provided
  if (!isValidDate(now)) {
    console.error(`markOperatorTouch: Provided 'now' date is invalid. Falling back to current time for ${OPERATOR_TOUCH_FILE}.`);
    now = new Date();
  }

  try {
    // Ensure directory exists for atomic write to succeed reliably on first run.
    const dirPath = dirname(OPERATOR_TOUCH_FILE);
    mkdirSync(dirPath, { recursive: true });
    
    // Create the touch state
    const at = isValidDate(now) ? now.toISOString() : new Date().toISOString();
    const entry: OperatorTouchState = { 
      at,
      by 
    };
    
    atomicWriteFileSync(OPERATOR_TOUCH_FILE, JSON.stringify(entry));
  } catch (error) {
    /* best-effort - log the error for debugging if needed, but never throw */
    console.error(`Failed to write operator touch file to ${OPERATOR_TOUCH_FILE}:`, error);
  }
}

/** Read the persisted touch. null when absent, unreadable, or malformed —
 *  the caller (isDeadMansTripped) treats null as "tripped" (never
 *  fabricate a recent touch from a missing or bad file). */
export function readOperatorTouch(): OperatorTouchState | null {
  if (!existsSync(OPERATOR_TOUCH_FILE)) {
    return null; // Absent
  }
  
  try {
    const raw = readFileSync(OPERATOR_TOUCH_FILE, "utf8");
    let parsed: unknown;

    try {
      parsed = JSON.parse(raw);
    } catch (jsonError) {
      console.error(`Failed to parse operator touch JSON at ${OPERATOR_TOUCH_FILE}:`, jsonError);
      return null;
    }

    return validateTouchState(parsed);
  } catch (error) {
    // Catches read errors (permissions, etc.)
    console.error(`Failed to read operator touch file at ${OPERATOR_TOUCH_FILE}:`, error);
    return null;
  }
}

/** Get the age of the last operator touch in milliseconds. Returns null
 *  if no valid touch exists or the file is unreadable. Useful for
 *  monitoring and diagnostics. */
export function getOperatorTouchAge(now: Date = new Date()): number | null {
  const state = readOperatorTouch();
  if (!state) return null;

  const nowTime = isValidDate(now) ? now.getTime() : Date.now();
  const lastTouchTime = Date.parse(state.at);

  return nowTime - lastTouchTime;
}

/** True when the dead-man's switch is tripped: the last touch was
 *  more than `thresholdMs` ago, OR no touch has ever been recorded
 *  (a never-touched system must not auto-arm forever). Fail-closed:
 *  an unreadable touch file is treated as tripped (never fabricate a
 *  recent touch from a bad read). */
export function isDeadMansTripped(
  thresholdMs: number = DEFAULT_DEAD_MANS_THRESHOLD_MS,
  now: Date = new Date()
): boolean {
  // Fail-closed: if threshold is invalid, treat as tripped to prevent runaway loop
  if (typeof thresholdMs !== "number" || Number.isNaN(thresholdMs) || thresholdMs < 0) {
    console.error(`isDeadMansTripped: Invalid 'thresholdMs' provided. Treating as tripped to enforce safety for ${OPERATOR_TOUCH_FILE}.`);
    return true;
  }

  // Validate the 'now' parameter
  if (!isValidDate(now)) {
    console.error(`isDeadMansTripped: Invalid 'now' Date object provided. Using current time as fallback for ${OPERATOR_TOUCH_FILE}.`);
    now = new Date();
  }

  const nowTime = now.getTime();

  const state = readOperatorTouch();
  if (!state) return true; // never touched, unreadable, or malformed → tripped

  // Since readOperatorTouch validated the timestamp format, we can use Date.parse safely.
  const lastTouchTime = Date.parse(state.at);

  return nowTime - lastTouchTime > thresholdMs;
}