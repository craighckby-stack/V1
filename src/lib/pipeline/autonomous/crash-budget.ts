/**
 * Operator crash-budget store — the wipe-proof tier for "this loop crashed
 * N times in a row on the same error class".
 *
 * WHY THIS FILE EXISTS
 * ─────────────────────
 * The autonomous loop's `runContinuousLoop` already catches per-cycle
 * throws and continues (the loop is "never-stop" by design). But a
 * sustained crash — the same error class three cycles in a row — is a
 * signal that something is structurally broken, not transient. The
 * summary's stop-priority hierarchy says: "lint/build/tests 连续 2 次失败 →
 * 人工 review" and "segfault 前置：3 次 crash → 永久 PAUSE 至手动 re-arm".
 *
 * The crash budget is the second tier of that wall. The first tier (the
 * in-memory `consecutiveCrashCount` field on the runtime) resets to 0 on
 * every process restart — so a segfault that KILLS the process and the
 * auto-restart boots a fresh instance would silently reset the count,
 * and the wall would never trip. Persisting the count to disk (same
 * .git/info/ tier as the armed-state, vault key, swap journal) makes the
 * count survive process death AND the sandbox's SQLite rollbacks.
 *
 * THE CONTRACT
 *   readCrashBudget()  → null on any read/parse failure (fail-closed:
 *                       the caller treats null as "0 crashes / no wall",
 *                       because a missing file is the fresh-install state,
 *                       not a wall. A MALFORMED file is also null — never
 *                       fabricate a wall that the operator didn't trip).
 *   writeCrashBudget() → best-effort, never throws (in-memory remains
 *                       the live source; disk is the restart tier).
 *   resetCrashBudget() → count→0, crashWall→false. Called on a
 *                       successful cycle AND on an explicit [START].
 *
 * Pure leaf: fs + path + PROJECT_ROOT only, no pipeline imports — safe
 * to load from anywhere (loop-runtime, API routes, instrumentation).
 */

import { mkdirSync, readFileSync } from "fs";
import { atomicWriteFileSync } from "../core/atomic-file";
import { join } from "path";
import { PROJECT_ROOT } from "../core/paths";

const CRASH_BUDGET_FILE = join(
  PROJECT_ROOT,
  ".git/info/loop-crash-budget.json"
);

export interface CrashBudgetState {
  /** Consecutive same-class crashes. Reset to 0 on a clean cycle. */
  count: number;
  /** The error class (Error.name or constructor name) of the last crash.
   *  Different classes reset the count — only SUSTAINED same-class
   *  crashes trip the wall. A network blip followed by a segfault is 2
   *  different problems, not a pattern. */
  lastClass: string;
  /** ISO timestamp of the last crash — for the boot log line. */
  at: string;
  /** True once the wall has tripped (count >= 3). Since the 2026-12-28
   *  unattended-mode change the wall is no longer a permanent human gate:
   *  it auto-releases after an escalating backoff (see wallReleases),
   *  while an explicit operator [START] still clears it immediately and
   *  [STOP] cancels any pending auto-release. */
  crashWall: boolean;
  /** UNATTENDED AUTO-RELEASE (2026-12-28): how many times the wall has
   *  auto-released itself. Drives the escalating backoff ladder
   *  (30m → 1h → 2h → 4h → 8h → 24h cap) so a deterministically broken
   *  build cannot burn quota on a fixed 30-minute re-crash loop.
   *  Reset to 0 by an explicit operator [START] and by a clean cycle.
   *  Optional for backward compatibility with pre-existing tier files. */
  wallReleases?: number;
  /** ISO timestamp at which the walled loop may auto-release. Written
   *  when the wall trips (and on boot restore reads). Absent on clean
   *  states and legacy walls. */
  releaseAt?: string;
}

/** Validates crash budget state structure and logical consistency. Throws if invalid. */
function validateCrashBudgetState(s: CrashBudgetState): void {
  if (!s) {
    throw new Error("Crash budget state cannot be null or undefined");
  }

  if (
    typeof s !== "object" ||
    typeof s.count !== "number" ||
    typeof s.lastClass !== "string" ||
    typeof s.at !== "string" ||
    typeof s.crashWall !== "boolean"
  ) {
    throw new Error(
      `Invalid crash budget state: ${JSON.stringify(s)}. Expected object with count (number >= 0), lastClass (string), at (string), and crashWall (boolean)`
    );
  }

  // Logical consistency checks
  if (s.count > 0 && s.lastClass === "") {
    throw new Error("Crash budget state error: count > 0 requires a non‑empty lastClass");
  }
  if (s.crashWall && s.count < 3) {
    throw new Error("Crash budget state error: crashWall true requires count >= 3");
  }

  // Ensure count is a non‑negative integer
  if (!Number.isFinite(s.count) || !Number.isInteger(s.count) || s.count < 0) {
    throw new Error(`Invalid crash budget state: count must be a non‑negative integer, got ${s.count}`);
  }
}

/** Ensure the directory for the crash budget file exists */
function ensureDirectoryExists(): void {
  const dir = join(PROJECT_ROOT, ".git/info");
  mkdirSync(dir, { recursive: true });
}

/** Read the persisted crash budget. null when absent, unreadable, or
 *  malformed — the caller treats null as "0 crashes, no wall" (the
 *  fresh-install state). Never fabricate a wall from a bad read. */
export function readCrashBudget(): CrashBudgetState | null {
  try {
    const raw = readFileSync(CRASH_BUDGET_FILE, "utf8");
    const parsed = JSON.parse(raw) as CrashBudgetState;
    validateCrashBudgetState(parsed);
    return parsed;
  } catch {
    return null;
  }
}

/** Persist the crash budget. Never throws — a persistence failure must
 *  never fail a crash-count increment that already succeeded in memory. */
export function writeCrashBudget(s: CrashBudgetState): void {
  validateCrashBudgetState(s);

  try {
    ensureDirectoryExists();
    atomicWriteFileSync(CRASH_BUDGET_FILE, JSON.stringify(s, null, 2));
  } catch (error) {
    /* best-effort — same contract as the armed-state file */
    console.error(`Failed to write crash budget to ${CRASH_BUDGET_FILE}:`, error);
  }
}

/** Reset the budget to a clean state. Called on a successful cycle AND
 *  on an explicit [START] (the operator's re-arm gesture). */
export function resetCrashBudget(): void {
  const now = new Date();
  const resetState: CrashBudgetState = {
    count: 0,
    lastClass: "",
    at: now.toISOString(),
    crashWall: false,
    wallReleases: 0,
  };
  
  writeCrashBudget(resetState);
}

/**
 * Increment the crash budget for a given error class.
 * If the same class as the previous crash, increment the count and possibly
 * trip the crash wall (count >= 3). If the class changes, reset the count to 1.
 * The timestamp is updated to the current time.
 *
 * This helper is safe to call from any context; it never throws.
 */
export function incrementCrashBudget(lastClass: string): void {
  // Guard against invalid class names to avoid state corruption
  if (typeof lastClass !== "string" || lastClass.trim() === "") {
    console.warn("incrementCrashBudget called with empty or non‑string lastClass – ignored");
    return;
  }

  const current = readCrashBudget();
  let newState: CrashBudgetState;

  if (current === null) {
    // No previous state – start fresh
    newState = {
      count: 1,
      lastClass,
      at: new Date().toISOString(),
      crashWall: false,
      wallReleases: 0,
    };
  } else {
    const carriedReleases = current.wallReleases ?? 0;
    if (current.lastClass === lastClass) {
      // Same class as before – continue the streak
      newState = {
        count: current.count + 1,
        lastClass,
        at: new Date().toISOString(),
        crashWall: current.count + 1 >= 3,
        wallReleases: carriedReleases,
      };
    } else {
      // Different class – reset the streak (escalation carried, not reset)
      newState = {
        count: 1,
        lastClass,
        at: new Date().toISOString(),
        crashWall: false,
        wallReleases: carriedReleases,
      };
    }
  }

  writeCrashBudget(newState);
}

/**
 * Check if the crash wall has been tripped (count >= 3).
 * Returns false if the state is null or invalid (treat as no wall).
 */
export function isCrashWallTripped(): boolean {
  const state = readCrashBudget();
  return state !== null && state.crashWall;
}