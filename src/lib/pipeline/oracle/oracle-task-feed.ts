/**
 * Oracle → SelfTask feed — the closure for failed prophecies.
 *
 * WHY THIS FILE EXISTS
 * ─────────────────────
 * Before this module, the oracle was a 5-min heartbreak channel: the
 * auto-adjudicator judged self-prophecies FAILED by deadline, emitted a
 * `warn` event ("Oracle self-prophecy FAILED (deadline passed, no re-
 * attempt)"), and stopped there. The failure was recorded in the
 * Prophecy table and narrated to the console stream — but it triggered
 * NOTHING. The loop kept producing new prophecies, kept failing them,
 * kept narrating the same warn, forever. The oracle was an instrument
 * panel with no actuators.
 *
 * This module is the actuator. A failed prophecy is a SIGNAL: the
 * system predicted its next attempt on file X would pass all gates,
 * and that attempt never happened (the file wasn't re-attempted within
 * the 10-min horizon). That signal is now fed back into the loop as a
 * SelfTask with kind `oracle-failed-prophecy`, pointing at the same
 * file the prophecy was about, carrying the claim + the failed
 * criterion as evidence. The task-executor's LLM path then gets a
 * focused instruction: investigate why the file stalled and either
 * fix the blocker or honestly no-op.
 *
 * HONESTY (audit 2026-12-02): the header below used to claim "the
 * feedback loop is now closed" and "Called from prophecy-evaluator.ts
 * at the FAILED-by-deadline branch". NEITHER is true: repo-wide grep
 * shows NO production caller — prophecy-evaluator deliberately retired
 * the spawn (see its FAILED-by-deadline branch note: "the noise channel
 * is retired"), and this module was never updated. The executor branch
 * (task-executor "oracle-failed-prophecy"), the TASK_KINDS entry, and
 * the oracle-task-feed pipeline panel all still describe a live loop
 * that cannot receive. Re-wire the evaluator branch or delete the four
 * surfaces — operator choice. Until then, treat this as dead-wired.
 *
 * DEDUP: the SelfTask unique constraint is [kind, filePath, line]. The
 * line is a stable hash of the prophecy ID (positive 32-bit int), so
 * repeated failures on the SAME prophecy don't create duplicate tasks
 * — but a NEW prophecy on the same file (different prediction) gets a
 * different hash and a fresh task. This matches the task queue's
 * existing dedup semantics (one task per finding per line).
 *
 * BOUNDED: only self-prophecies (domain="self-prediction") feed tasks.
 * LLM-generated prophecies (domain="general") are about the system's
 * environment, not its own code — a failed "the next push will include
 * a dependency install step" prophecy is not a file-level actionable
 * signal. The auto-adjudicator in oracle-auto.ts already owns self-
 * prophecies; this module extends that ownership with the actuator.
 *
 * Pure leaf w.r.t. the oracle: imports only the db + the ProphecyRow
 * type + the TASK_KINDS registry. No pipeline-internal imports, no
 * LLM, no event emission (the prophecy-evaluator already emits the
 * warn event; this module just queues the task). Fail-soft: a DB
 * error loses the task, never fails the evaluator.
 */
import { db } from "@/lib/db";
import type { Prophecy } from "@prisma/client";
import { TASK_KINDS } from "../autonomous/self-task-generator";
import { isProtectedPath } from "../autonomous/protected-files";

/** The new task kind. Registered in TASK_KINDS at the bottom of this
 *  file's import chain — priority 7 (lowest, advisory). The loop
 *  consumes oracle-failed-prophecy tasks only after every higher-
 *  priority task kind is exhausted. This is deliberate: a failed
 *  prophecy is a soft signal, not an emergency. The file wasn't
 *  enhanced; the system's self-model was wrong. Investigating that
 *  matters. */
export const ORACLE_FAILED_PROPHECY_KIND = "oracle-failed-prophecy";

/** Hash a prophecy ID (cuid string) to a stable positive 32-bit
 *  integer for use as the SelfTask `line` field. The SelfTask unique
 *  constraint is [kind, filePath, line], so the same prophecy always
 *  maps to the same (kind, filePath, line) tuple → upsert dedupes.
 *  A different prophecy on the same file hashes differently → a new
 *  task is created (the old one's verdict may still be pending). */
function hashProphecyIdToLine(prophecyId: string): number {
  // FNV-1a 32-bit implementation.
  let h = 0x811c9dc5;
  for (let i = 0; i < prophecyId.length; i++) {
    h ^= prophecyId.charCodeAt(i);
    // FNV prime multiply, keep in 32-bit range
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  // Ensure line is at least 1, as 0 is invalid for a 1-based line number.
  // Since h is a 32-bit unsigned integer, h === 0 is a possible outcome.
  return h === 0 ? 1 : h & 0x7fffffff;
}

/** Extract the file path a self-prophecy was about, from its stashed
 *  historySnapshot JSON. Returns null for non-self-prophecies or
 *  unparseable snapshots — those don't feed tasks (see BOUNDED above). */
function filePathFromSelfProphecy(prophecy: Prophecy): string | null {
  if (prophecy.domain !== "self-prediction" || typeof prophecy.historySnapshot !== "string" || !prophecy.historySnapshot) return null;
  try {
    const meta = JSON.parse(prophecy.historySnapshot) as {
      selfProphecy?: boolean;
      filePath?: string;
    };
    if (meta?.selfProphecy === true && typeof meta.filePath === "string") {
      return meta.filePath;
    }
  } catch (e) {
    // Log the parsing error with context instead of silently ignoring it
    const errorMsg = e instanceof Error ? e.message : String(e);
    console.error(`[OracleTaskFeed] Failed to parse historySnapshot for prophecy ID ${prophecy.id} (Domain: ${prophecy.domain}). Error: ${errorMsg}`);
  }
  return null;
}

/** Build the evidence string for the queued task. Carries the
 *  prophecy claim, the confidence, the deadline, and the failed
 *  criterion — everything the LLM executor needs to understand WHY
 *  this task exists without re-querying the Prophecy table. */
function buildEvidence(prophecy: Prophecy): string {
  if (!prophecy) {
    throw new Error("buildEvidence: prophecy is null or undefined");
  }

  const confidenceStr = prophecy.confidence != null ? (prophecy.confidence as number).toFixed(2) : "N/A";
  const createdAtStr = prophecy.createdAt ? prophecy.createdAt.toISOString() : "N/A";
  const evaluateByStr = prophecy.evaluateBy ? prophecy.evaluateBy.toISOString() : "N/A";
  const claim = prophecy.claim ?? "N/A";
  const criterion = prophecy.falsifiabilityCriterion ?? "N/A";

  return `Oracle self-prophecy FAILED by deadline. Claim: "${claim}". Confidence when made: ${confidenceStr}. Made at ${createdAtStr}, deadline ${evaluateByStr}. Criterion: ${criterion}`;
}

/** Discriminated result for queueTaskForFailedProphecy.
 *
 *  AUDIT 9 (2026-11-22, the lying-error fix): this function used to
 *  return a bare boolean, and the evaluator narrated EVERY false as
 *  "(DB error, fail-soft)". That was a lie in two of three cases: a
 *  general-domain prophecy or an unparseable snapshot returns false
 *  BY DESIGN (BOUNDED above) with no DB access at all — yet the
 *  operator console showed "task feed lost (DB error)" for them,
 *  sending the operator hunting for a DB fault that never happened.
 *  (Observed live: the only "DB error" lines in the freeze-era spam
 *  wave belonged to the two not-actionable test claims.) The result
 *  is now three-way so each caller narrates exactly what happened:
 *
 *  - "queued"          — the SelfTask landed (or the upsert refreshed it).
 *  - "not-actionable"  — by-design refusal (see BOUNDED / the reason
 *                        codes); NOT an error, callers stay silent.
 *  - "db-error"        — a real DB failure; the verdict still stands
 *                        (fail-soft), the task feed is genuinely lost.
 */
export type TaskFeedResult =
  | { status: "queued" }
  | {
      status: "not-actionable";
      reason:
        | "null-prophecy"
        | "invalid-id"
        | "not-self-prediction"
        | "unparseable-snapshot"
        | "missing-filePath"
        | "kind-unregistered"
        | "protected-path"
        | "prophecy-not-found";
      // Removed prophecyId and prophecy as reason implies context
    }
  | { status: "db-error"; error: string };

/** Queue a SelfTask for a failed self-prophecy. Idempotent: the
 *  unique constraint [kind, filePath, line] means a second call for
 *  the same prophecy is an upsert that just refreshes the evidence.
 *  Returns a TaskFeedResult — see the type for the full contract.
 *  Fail-soft: a DB error loses the task, never the caller's verdict.
 *
 *  NOT currently called from prophecy-evaluator.ts (the spawn was
 *  retired; see the header). Only its test file calls it. Kept intact
 *  so re-wiring is a one-line import — and so the contract below stays
 *  enforceable when it returns. Never throws. */
export async function queueTaskForFailedProphecy(
  prophecy: Prophecy | undefined | null
): Promise<TaskFeedResult> {
  if (!prophecy) {
    // Input validation: Prophecy must exist to proceed.
    console.error("[OracleTaskFeed] queueTaskForFailedProphecy called with null or undefined prophecy.");
    return { status: "not-actionable", reason: "null-prophecy" };
  }

  if (prophecy.domain !== "self-prediction") {
    return { status: "not-actionable", reason: "not-self-prediction" };
  }

  const filePath = filePathFromSelfProphecy(prophecy);

  if (!filePath) {
    // If filePathFromSelfProphecy returned null, it means either:
    // 1. The snapshot was unparseable (logged inside filePathFromSelfProphecy).
    // 2. The snapshot parsed but lacked the required structure (selfProphecy=false or missing filePath).
    
    let unparseable = false;
    if (prophecy.historySnapshot) {
      try {
        JSON.parse(prophecy.historySnapshot);
      } catch {
        unparseable = true;
      }
    }

    // If it's a self-prediction domain, we distinguish between parsing failure and structural gap.
    return {
      status: "not-actionable",
      reason: unparseable ? "unparseable-snapshot" : "missing-filePath",
    };
  }

  const taskKind = TASK_KINDS[ORACLE_FAILED_PROPHECY_KIND];
  if (!taskKind) {
    console.error(`[OracleTaskFeed] Task kind ${ORACLE_FAILED_PROPHECY_KIND} is not registered in TASK_KINDS. Cannot queue task.`);
    return { status: "not-actionable", reason: "kind-unregistered" };
  }

  // Protection guard (audit 2026-12-04): this upsert revives a task as
  // `pending` for an ARBITRARY prophecy filePath, ignoring the protected
  // set. If it were ever re-wired, it would recreate the claim→gate-reject
  // livelock for files that became protected after the prophecy was made.
  // The function is currently dormant (only its test calls it) — keep it
  // that way for arbitrary paths, or an operator can explicitly allowlist.
  if (isProtectedPath(filePath)) {
    console.warn(`[OracleTaskFeed] refusing to queue task for protected path: ${filePath}`);
    return { status: "not-actionable", reason: "protected-path" };
  }

  // hashProphecyIdToLine is a pure FNV-1a over a validated non-empty
  // string — it cannot throw. (The old try/catch here was dead armor.)
  const line = hashProphecyIdToLine(prophecy.id);
  const evidence = buildEvidence(prophecy);

  try {
    await db.selfTask.upsert({
      where: {
        kind_filePath_line: {
          kind: ORACLE_FAILED_PROPHECY_KIND,
          filePath,
          line,
        },
      },
      update: {
        status: "pending",
        evidence,
      },
      create: {
        kind: ORACLE_FAILED_PROPHECY_KIND,
        filePath,
        line,
        evidence,
        priority: taskKind.priority,
      },
    });
    return { status: "queued" };
  } catch (error) {
    // Fail-soft: the evaluator's verdict still landed in the Prophecy
    // table. Losing the task feed is a lost opportunity, not a fault.
    // Log the error context for debugging, and surface it honestly.
    const dbError = error instanceof Error ? error : new Error("Unknown database error during task queuing.");
    console.error(`[OracleTaskFeed] Database error while queuing oracle-failed-prophecy task for file ${filePath} (ID: ${prophecy.id}, Line: ${line}). Task Kind: ${ORACLE_FAILED_PROPHECY_KIND}. Error details: ${dbError.message}`);
    return { status: "db-error", error: dbError.message };
  }
}