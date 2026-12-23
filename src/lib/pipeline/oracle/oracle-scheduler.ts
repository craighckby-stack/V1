/**
 * Oracle Scheduler — background auto-evaluation of due prophecies.
 *
 * Without this, prophecies only get judged when a human clicks
 * [EVALUATE DUE] or POSTs /api/oracle/evaluate. A prediction system
 * that only settles its books when someone is watching isn't really
 * predicting — it's performing. The scheduler closes that gap: every
 * 5 minutes, it evaluates all due prophecies automatically.
 *
 * Design notes:
 *
 *   - LAZY BOOT: the scheduler starts on the first import of this
 *     module (which happens on the first oracle API request). No
 *     Next.js instrumentation hooks needed, no next.config changes.
 *
 *   - GLOBALTHIS GUARD: exactly one timer per Node process, even
 *     under dev-mode module re-instantiation. Same pattern as the
 *     Prisma client (src/lib/db.ts) and the oracle event ring
 *     (oracle-events.ts).
 *
 *   - LLM-GATE AWARE: the evaluator's LLM calls go through the shared
 *     serialized queue + cooldown gate (agent-llm.ts). If the provider
 *     is rate-limited, evaluateDueProphecies' calls return
 *     llm-unavailable and the prophecies stay pending — retried on the
 *     next scheduler tick. The scheduler NEVER forces through a
 *     cooldown and never steals quota from a running mutation: it
 *     checks llmIsCoolingDown() first and skips the tick entirely.
 *
 *   - CRASH-SILENT: any thrown error from a tick is caught and logged
 *     to the event ring as an error event; the timer keeps running.
 *     A background bookkeeper must never take the process down.
 *
 *   - UNREF: the timer is unref'd so it never keeps the Node process
 *     alive on its own (it would otherwise block clean shutdown).
 */

import { evaluateDueProphecies } from "./prophecy-evaluator";
import { emitOracleEvent } from "./oracle-events";
import { llmIsCoolingDown } from "../llm/agent-llm";
import { listDueProphecies, type ProphecyRow } from "./prophecy-store";

const TICK_MS = 5 * 60 * 1000; // 5 minutes
const INTERVAL_MINUTES = TICK_MS / 60000;

interface SchedulerState {
  timer: ReturnType<typeof setInterval> | null;
  running: boolean;
  lastTickAt: number;
  lastJudgedCount: number;
  ticks: number;
  booted: boolean;
  paused: boolean;
}

const g = globalThis as unknown as {
  __oracleScheduler?: SchedulerState;
  // Dedicated timer slot that survives the hot-swap pin clear — the
  // boot guard below clears ANY previous process-wide timer from here,
  // so a missed pauseLoop() can never leak a second timer. (The old
  // design kept the interval handle inside the pinned state: clearPins()
  // orphaned the old timer AND reset `booted`, so the next module
  // re-import booted a second one — tick/DB-poll rate doubled per swap.)
  __oracleSchedulerTimer?: ReturnType<typeof setInterval> | null;
};

function sched(): SchedulerState {
  if (!g.__oracleScheduler) {
    g.__oracleScheduler = {
      timer: null,
      running: false,
      lastTickAt: 0,
      lastJudgedCount: 0,
      ticks: 0,
      booted: false,
      paused: false,
    };
  }
  return g.__oracleScheduler;
}

/** Checks if a tick is currently in progress. */
export function isSchedulerRunning(): boolean {
  return sched().running;
}

/** Checks if the scheduler has been successfully booted (idempotent). */
export function isSchedulerBooted(): boolean {
  return sched().booted;
}

/** Checks if the scheduler is running but has not yet been successfully booted. */
export function isSchedulerRunningButNotBooted(): boolean {
    const s = sched();
    return s.running && !s.booted;
}

/** Checks if the scheduler has successfully completed at least one tick since boot. */
export function isSchedulerActive(): boolean {
    const s = sched();
    return s.booted && s.lastTickAt > 0;
}

/** Checks if the scheduler is running and has been successfully booted. */
export function isSchedulerRunningAndBooted(): boolean {
    const s = sched();
    return s.booted && s.running;
}

/** Checks if the scheduler is booted but not currently running a tick. */
export function isSchedulerIdle(): boolean {
    const s = sched();
    return s.booted && !s.running;
}

/** Checks if the scheduler has successfully completed at least one tick since boot. */
export function isSchedulerActiveSinceBoot(): boolean {
    return isSchedulerActive();
}

/** Checks if the scheduler is booted and currently running a tick. */
export function isSchedulerBootedAndRunning(): boolean {
    return isSchedulerRunningAndBooted();
}

/** Checks if the scheduler is currently paused. */
export function isSchedulerPaused(): boolean {
    return sched().paused;
}

/** One scheduler tick. Exported for manual testing via the terminal
 *  (oracle tick). Idempotent per tick — if a previous tick is still
 *  running (shouldn't happen; evaluation is bounded), this one exits. */
export async function oracleSchedulerTick(): Promise<{
  ran: boolean;
  judged?: number;
  skipped?: number;
  reason?: string;
}> {
  const s = sched();
  // audit 2026-12-09 (TOCTOU fix): claim the running slot IMMEDIATELY, not
  // after the listDueProphecies() await. The old order let a timer tick and
  // a manual oracleSchedulerTick() both pass this guard during the listing
  // await and run evaluateDueProphecies() concurrently — double LLM
  // evaluation of the same due prophecies, contradicting the idempotent-
  // per-tick contract above. Every early-return below must release the
  // slot; only the evaluation path relies on the shared finally.
  if (s.running) return { ran: false, reason: "previous tick still running" };
  s.running = true;

  // Skip entirely while the shared LLM gate is closed — never steal
  // quota from the mutation loop, never hammer a 429ing provider.
  if (llmIsCoolingDown()) {
    s.running = false; // release the claimed slot
    return { ran: false, reason: "LLM cooldown active — skipping tick" };
  }

  let due: ProphecyRow[] | null = null;
  try {
    // Fetch due prophecies first
    due = await listDueProphecies();
    // Validate that we got an array back, and handle null/undefined result from store
    if (due === null || due === undefined || !Array.isArray(due)) {
      throw new Error(`listDueProphecies() returned invalid data: ${typeof due}, expected array`);
    }
  } catch (err) {
    const error = err instanceof Error ? err : new Error(`Unknown error during prophecy listing: ${String(err)}`);
    emitOracleEvent(
      `Oracle scheduler tick failed while listing due prophecies. Error: ${error.message}`,
      "error",
      "scheduler",
    );
    // Release slot before returning failure
    s.running = false;
    return { ran: false, reason: "failed to list due prophecies" };
  }

  // Update tick time and count only if prophecy listing succeeded
  s.lastTickAt = Date.now();
  s.ticks += 1;

  if (due.length === 0) {
    // Nothing to evaluate — release the claimed slot
    s.running = false;
    return { ran: true, judged: 0, skipped: 0 };
  }

  try {
    // Run evaluation
    const result = await evaluateDueProphecies();
    
    // Validate the result structure. CONTRACT: evaluateDueProphecies()
    // returns per-prophecy outcome ARRAYS —
    //   { judged: Array<{id, claim, verdict}>, skipped: Array<{id, claim, reason, error}> }
    if (typeof result !== 'object' || result === null || !('judged' in result) || !('skipped' in result)) {
      throw new Error('evaluateDueProphecies() returned invalid result structure: missing "judged" or "skipped" properties.');
    }
    const judged = result.judged;
    const skipped = result.skipped;
    if (!Array.isArray(judged) || !Array.isArray(skipped)) {
      throw new Error('evaluateDueProphecies() returned invalid result structure: judged/skipped must be arrays.');
    }
    // Array.length is always a finite non-negative integer — store the
    // COUNT the status surface expects, not the array itself.
    s.lastJudgedCount = judged.length;
    return { ran: true, judged: judged.length, skipped: skipped.length };
  } catch (err) {
    const error = err instanceof Error ? err : new Error(`Unknown error during prophecy evaluation: ${String(err)}`);
    emitOracleEvent(
      `Oracle scheduler tick failed during evaluation. Error: ${error.message}`,
      "error",
      "scheduler",
    );
    // Return failure reason. Slot release is guaranteed by finally.
    return { ran: false, reason: "failed during prophecy evaluation" };
  } finally {
    // Ensure the slot is always released, regardless of success or failure in the evaluation block
    s.running = false;
  }
}

/** Helper to clear existing scheduler timers atomically. */
function clearExistingTimers(): void {
    const oldTimer1 = g.__oracleSchedulerTimer;
    const oldTimer2 = sched().timer;
    
    g.__oracleSchedulerTimer = null;
    sched().timer = null;
    
    if (oldTimer1) {
        clearInterval(oldTimer1);
    }
    
    if (oldTimer2) {
        clearInterval(oldTimer2);
    }
}

/** Boot the scheduler (idempotent). Called on module import. */
function bootOracleScheduler(): void {
  const s = sched();
  if (s.booted) return;

  // Cripple-check F14: the loop-worker sets ORACLE_SCHEDULER_DISABLED=1
  // ("belt-and-suspenders for any future transitive import") — but nothing
  // read the flag, so it was a placebo: an import chain that pulled this
  // module into the worker would have booted a SECOND scheduler despite
  // the env var. The flag is now honored here, at the only place a
  // scheduler timer can come to life.
  if (process.env.ORACLE_SCHEDULER_DISABLED === "1") {
    s.booted = true; // mark handled so retry-imports don't re-check forever
    return;
  }
  
  // Check for valid TICK_MS before proceeding
  if (typeof TICK_MS !== 'number' || TICK_MS <= 0) {
    emitOracleEvent(
      `Scheduler configuration error: TICK_MS (${TICK_MS}) must be a positive number. Scheduler not started.`,
      "error",
      "scheduler",
    );
    s.booted = true; // Mark as handled even if failed to start due to config
    return;
  }

  // Clean up ANY previous process-wide timer
  clearExistingTimers();
  
  s.booted = true;

  // First tick after a short delay (not immediately) — gives the
  // server a moment to finish booting before we touch the DB/LLM.
  const timer = setInterval(() => {
    oracleSchedulerTick().catch((err) => {
      // A background bookkeeper must never crash the process.
      const error = err instanceof Error ? err : new Error(`Unhandled error in scheduler tick: ${String(err)}`);
      emitOracleEvent(
        `Oracle scheduler tick error: ${error.message}`,
        "error",
        "scheduler",
      );
    });
  }, TICK_MS);

  // Never keep the process alive just for the scheduler.
  if (typeof timer.unref === "function") timer.unref();
  s.timer = timer;
  g.__oracleSchedulerTimer = timer;

  emitOracleEvent(
    `Oracle scheduler booted — auto-evaluating due prophecies every ${INTERVAL_MINUTES} min`,
    "info",
    "scheduler",
  );
}

/** Status snapshot for the terminal command / API. */
export function oracleSchedulerStatus(): {
  booted: boolean;
  ticks: number;
  lastTickAt: string | null;
  lastJudgedCount: number;
  intervalMinutes: number;
} {
  const s = sched();
  return {
    booted: s.booted,
    ticks: s.ticks,
    lastTickAt: s.lastTickAt > 0 ? new Date(s.lastTickAt).toISOString() : null,
    lastJudgedCount: s.lastJudgedCount,
    intervalMinutes: INTERVAL_MINUTES,
  };
}

/** Checks if the scheduler appears active but may be stalled (no recent ticks). */
export function isSchedulerStalled(): boolean {
  const s = sched();
  if (!s.booted || s.lastTickAt === 0) return false;
  const now = Date.now();
  // Consider stalled if last tick was more than 2 intervals ago
  return (now - s.lastTickAt) > (TICK_MS * 2);
}

/** Pause the scheduler without losing its state. */
export function pauseOracleScheduler(): void {
  const s = sched();
  if (!s.booted || s.paused) return;
  
  clearExistingTimers();
  s.paused = true;
  
  emitOracleEvent(
    "Oracle scheduler paused",
    "info",
    "scheduler",
  );
}

/** Resume a paused scheduler. */
export function resumeOracleScheduler(): void {
  const s = sched();
  if (!s.booted || !s.paused) return;
  
  // Check for valid TICK_MS before proceeding
  if (typeof TICK_MS !== 'number' || TICK_MS <= 0) {
    emitOracleEvent(
      `Cannot resume scheduler: TICK_MS (${TICK_MS}) must be a positive number.`,
      "error",
      "scheduler",
    );
    return;
  }
  
  const timer = setInterval(() => {
    oracleSchedulerTick().catch((err) => {
      // A background bookkeeper must never crash the process.
      const error = err instanceof Error ? err : new Error(`Unhandled error in scheduler tick: ${String(err)}`);
      emitOracleEvent(
        `Oracle scheduler tick error: ${error.message}`,
        "error",
        "scheduler",
      );
    });
  }, TICK_MS);

  // Never keep the process alive just for the scheduler.
  if (typeof timer.unref === "function") timer.unref();
  s.timer = timer;
  g.__oracleSchedulerTimer = timer;
  s.paused = false;
  
  emitOracleEvent(
    `Oracle scheduler resumed — auto-evaluating due prophecies every ${INTERVAL_MINUTES} min`,
    "info",
    "scheduler",
  );
}

// Boot on first import (any oracle API route bootstraps this).
bootOracleScheduler();