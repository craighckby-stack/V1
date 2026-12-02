/**
 * operator-questions.ts — the loop asking the operator.
 *
 * WHAT THIS IS
 * ───────────
 * The third "alive" behavior (step 4 of "what the system should be for"):
 * turn the terminal from a one-way output into a two-way conversation. The
 * loop can pose a yes/no question that surfaces in the console stream; the
 * operator types `answer yes` / `answer no` (or `answer <id> yes|no`) to
 * respond. The answer is recorded; the loop can read it.
 *
 * This is NOT sentience. It's the loop gaining a voice — it can express
 * uncertainty, ask for direction, or flag something it noticed. The
 * operator stays in control: questions are ADVISORY, never blocking; the
 * loop can't force a response; old unanswered questions auto-expire.
 *
 * RATE LIMIT (the honesty rule)
 * ────────────────────────────
 * The loop can pose at most MIN_CYCLES_BETWEEN_QUESTIONS (default 50)
 * cycles apart. At ~10s/cycle, that's ~8 minutes minimum between
 * questions — the loop can't spam the operator. The rate limit is
 * enforced in canPoseQuestion() (checks the most recent question's
 * cycleNumber); poseQuestion() double-checks.
 *
 * EXPIRY
 * ──────
 * Questions auto-expire when unanswered: cycle-based after
 * EXPIRY_CYCLES (default 200) when a trustworthy loop cycle is
 * supplied, OR after QUESTION_MAX_AGE_MS (24h) wall-clock age as a
 * robust fallback. Cycle-only expiry proved fragile: cycle counters
 * reboot, and the API route's "current cycle" came from a different
 * loop's runtime (which expired nothing for 8+ days). The loop reads
 * only answered_yes/answered_no; expired questions are treated as
 * "the operator didn't engage" — not a yes, not a no.
 *
 * SAFETY
 * ──────
 * - Questions are best-effort: a DB failure returns null, never throws.
 * - The loop can pose a question but CANNOT answer its own question
 *   (the answer path requires operator input via the `answer` command,
 *   which lives in the protected control surface).
 * - The question text + rationale are LLM-authored content; they're
 *   rendered in the terminal as DATA (the console-stream already treats
 *   output lines as opaque text, so no injection surface).
 * - poseQuestion is rate-limited; canPoseQuestion is the public gate.
 *
 * INTEGRITY: this module is in PROTECTED_FILES so the loop can't rewrite
 * its own rate limit or the answer-recording logic.
 */

import { db } from "@/lib/db";

/** Minimum cycles between questions the loop can pose. At ~10s/cycle,
 *  50 cycles ≈ 8 minutes — the loop can't spam. */
export const MIN_CYCLES_BETWEEN_QUESTIONS = 50;

/** Cycles after which an unanswered question auto-expires. 200 cycles
 *  ≈ 33 minutes — the operator has a real window to respond. */
export const EXPIRY_CYCLES = 200;

/** Wall-clock fallback for expiry: a pending question older than 24h
 *  auto-expires regardless of cycle numbers. Cycle-based expiry alone
 *  is fragile (rebooted counters, idle stretches, wrong-runtime cycle
 *  sources). The operator's real window is generous: a question lives
 *  a full day even if the cycle clause never gets a trustworthy number. */
export const QUESTION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Max question text length (enforced on pose). */
export const MAX_QUESTION_TEXT = 240;
/** Max rationale length (enforced on pose). */
export const MAX_RATIONALE = 400;

export interface PendingQuestion {
  id: string;
  cycleNumber: number;
  text: string;
  rationale: string | null;
  createdAt: string;
}

/** Checks if a pending question has exceeded the defined expiry cycles. */
export function isQuestionExpired(
  question: PendingQuestion,
  currentCycle: number,
): boolean {
  return currentCycle - question.cycleNumber > EXPIRY_CYCLES;
}

/** Can the loop pose a question right now? Returns {can, reason}.
 *  Two guards (audit 2026-12-02):
 *   1. PENDING-GUARD — if any question is still awaiting an answer, the
 *      loop may not pose another. Previously this checked only the rate
 *      limit, so at 50+ cycles a SECOND question was posed while the
 *      first sat unanswered (cycles 1382 + 1433 both dangled pending);
 *      the operator then saw an unanswered pile with no idea which
 *      answer applied to which. One open question at a time.
 *   2. RATE-LIMIT — most recent question's cycleNumber, unchanged.
 *  Note the rate limit alone would allow ~4 concurrent pendings
 *  (50-cycle spacing vs 200-cycle expiry); guard 1 closes that gap. */
export async function canPoseQuestion(
  currentCycle: number,
): Promise<{ can: boolean; reason: string }> {
  try {
    const pending = await db.operatorQuestion.findFirst({
      where: { status: "pending" },
      orderBy: { createdAt: "desc" },
      select: { cycleNumber: true },
    });
    if (pending) {
      return {
        can: false,
        reason: `a question posed at cycle ${pending.cycleNumber} is still pending — one open question at a time (answer it or let it expire first)`,
      };
    }
    const latest = await db.operatorQuestion.findFirst({
      orderBy: { createdAt: "desc" },
      select: { cycleNumber: true },
    });
    if (!latest) return { can: true, reason: "no prior questions" };
    const cyclesSince = currentCycle - latest.cycleNumber;
    if (cyclesSince < MIN_CYCLES_BETWEEN_QUESTIONS) {
      return {
        can: false,
        reason: `rate-limited — last question was ${cyclesSince} cycles ago (min ${MIN_CYCLES_BETWEEN_QUESTIONS})`,
      };
    }
    return { can: true, reason: `${cyclesSince} cycles since last question` };
  } catch (error) {
    // DB unavailable — don't pose (safer than spamming). Provide context in the reason.
    const errorMessage = error instanceof Error ? error.message : "Unknown database error";
    return { can: false, reason: `DB unavailable: ${errorMessage}` };
  }
}

/** Pose a yes/no question. Best-effort: returns null on any failure
 *  (rate-limited, DB error, validation). Never throws.
 *
 *  The caller (the loop) is responsible for:
 *   1. Calling canPoseQuestion first (this double-checks).
 *   2. Phrasing the question as yes/no.
 *   3. Logging that it posed the question (so the operator can see it
 *      in the cycle log AND in the console stream via getPendingQuestions).
 */
export async function poseQuestion(
  currentCycle: number,
  text: string,
  rationale?: string,
): Promise<PendingQuestion | null> {
  // Validate text length.
  const cleanText = text.trim().slice(0, MAX_QUESTION_TEXT);
  if (cleanText.length < 10) return null; // too short to be meaningful
  const cleanRationale = rationale?.trim().slice(0, MAX_RATIONALE) || null;

  // Double-check the rate limit (defense in depth).
  const { can } = await canPoseQuestion(currentCycle);
  if (!can) {
    // Silent on rate-limit (the caller should have checked).
    return null;
  }

  try {
    const row = await db.operatorQuestion.create({
      data: {
        cycleNumber: currentCycle,
        text: cleanText,
        rationale: cleanRationale,
        status: "pending",
      },
    });
    return {
      id: row.id,
      cycleNumber: row.cycleNumber,
      text: row.text,
      rationale: row.rationale,
      createdAt: row.createdAt.toISOString(),
    };
  } catch {
    return null;
  }
}

/** Get all pending questions (newest-first), for the terminal UI to
 *  surface. Best-effort: returns [] on DB failure. */
export async function getPendingQuestions(): Promise<PendingQuestion[]> {
  try {
    const rows = await db.operatorQuestion.findMany({
      where: { status: "pending" },
      orderBy: { createdAt: "desc" },
      take: 10,
    });
    return rows.map((r) => ({
      id: r.id,
      cycleNumber: r.cycleNumber,
      text: r.text,
      rationale: r.rationale,
      createdAt: r.createdAt.toISOString(),
    }));
  } catch {
    return [];
  }
}

/** Record the operator's answer to a question. Called by the `answer`
 *  console command (the protected control surface). Returns the
 *  updated row, or null if the question wasn't pending / wasn't found.
 *
 *  The answer is the OPERATOR's input — the loop never calls this.
 *  currentCycle is optional: pass it ONLY when a trustworthy loop
 *  cycle exists; omit it (the API route does) rather than attribute
 *  the answer to a wrong runtime's cycle 0. */
export async function recordAnswer(
  questionId: string,
  answer: "yes" | "no",
  currentCycle?: number,
  note?: string,
): Promise<{ text: string; status: string } | null> {
  try {
    // Check existence and status first to fail fast.
    const existing = await db.operatorQuestion.findUnique({
      where: { id: questionId },
    });
    if (!existing || existing.status !== "pending") return null;

    const status = answer === "yes" ? "answered_yes" : "answered_no";
    // Audit 2026-12-02: `currentCycle ?? null` let a caller-supplied 0
    // through verbatim (the old wrong-runtime path wrote answeredCycle 0
    // on every answer — a fabricated cycle). Sanitize: only a positive
    // finite cycle is trustworthy; anything else stays null (honest).
    const trustworthyCycle =
      typeof currentCycle === "number" &&
      Number.isFinite(currentCycle) &&
      currentCycle > 0
        ? currentCycle
        : null;
    const updated = await db.operatorQuestion.update({
      where: { id: questionId },
      data: {
        status,
        answeredCycle: trustworthyCycle,
        answerNote: note?.trim().slice(0, 400) || null,
        answeredAt: new Date(),
      },
    });
    return { text: updated.text, status: updated.status };
  } catch {
    return null;
  }
}

/** Auto-expire unanswered questions: cycle-based past EXPIRY_CYCLES
 *  (when a real loop cycle is supplied — the worker's cycle hook, same
 *  cadence as the health snapshot) OR past QUESTION_MAX_AGE_MS
 *  wall-clock age (always applies). Cycle values ≤ 0 are treated as
 *  "no trustworthy cycle" — a rebooted counter or a wrong-runtime 0
 *  must not mark everything expired. Callers without a real cycle
 *  (the API route sweep) pass nothing for an age-only sweep.
 *  Returns the count expired. Best-effort. */
export async function expireOldQuestions(currentCycle?: number): Promise<number> {
  try {
    const cycle =
      typeof currentCycle === "number" && currentCycle > 0 ? currentCycle : null;
    const result = await db.operatorQuestion.updateMany({
      where: {
        status: "pending",
        OR: [
          { createdAt: { lt: new Date(Date.now() - QUESTION_MAX_AGE_MS) } },
          ...(cycle !== null
            ? [{ cycleNumber: { lt: cycle - EXPIRY_CYCLES } }]
            : []),
        ],
      },
      data: { status: "expired" },
    });
    return result.count;
  } catch {
    return 0;
  }
}

/** Most recent question with the same text (any status). The loop uses
 *  this to avoid RE-ASKING a question the operator already answered —
 *  the goal-review tie trigger used to pose the identical text every
 *  time a review concluded "no change", nagging the operator (who had
 *  already said "yes, keep the direction") at every review. Best-effort. */
export async function getLatestQuestionByText(
  text: string,
): Promise<{
  id: string;
  status: string;
  answer: "yes" | "no" | null;
  answeredAt: string | null;
} | null> {
  try {
    const row = await db.operatorQuestion.findFirst({
      where: { text: text.trim().slice(0, MAX_QUESTION_TEXT) },
      orderBy: { createdAt: "desc" },
      select: { id: true, status: true, answeredAt: true },
    });
    if (!row) return null;
    return {
      id: row.id,
      status: row.status,
      answer:
        row.status === "answered_yes"
          ? "yes"
          : row.status === "answered_no"
            ? "no"
            : null,
      answeredAt: row.answeredAt ? row.answeredAt.toISOString() : null,
    };
  } catch {
    return null;
  }
}

/** Recently answered questions (newest first, within the lookback
 *  window). The loop's cycle tail consumes this: an answer the operator
 *  typed into the console is READ by the loop — logged and acted on —
 *  instead of sitting in the DB forever. The console's "the loop will
 *  read this" promise is honored here. Best-effort. */
export async function getRecentAnsweredQuestions(
  lookbackMs = 24 * 60 * 60 * 1000,
  take = 5,
): Promise<
  Array<{
    id: string;
    cycleNumber: number;
    text: string;
    answer: "yes" | "no";
    note: string | null;
    answeredAt: string;
  }>
> {
  try {
    const rows = await db.operatorQuestion.findMany({
      where: {
        status: { in: ["answered_yes", "answered_no"] },
        answeredAt: { gte: new Date(Date.now() - lookbackMs) },
      },
      orderBy: { answeredAt: "desc" },
      take,
      select: {
        id: true,
        cycleNumber: true,
        text: true,
        status: true,
        answerNote: true,
        answeredAt: true,
      },
    });
    return rows.map((r) => ({
      id: r.id,
      cycleNumber: r.cycleNumber,
      text: r.text,
      answer: r.status === "answered_yes" ? ("yes" as const) : ("no" as const),
      note: r.answerNote,
      answeredAt: r.answeredAt ? r.answeredAt.toISOString() : new Date(0).toISOString(),
    }));
  } catch {
    return [];
  }
}

/** Read the operator's most recent answer to a question (for the loop
 *  to act on). Returns the answer + note, or null if the question is
 *  still pending / expired / not found. */
export async function getAnswer(
  questionId: string,
): Promise<{ answer: "yes" | "no"; note: string | null } | null> {
  try {
    const row = await db.operatorQuestion.findUnique({
      where: { id: questionId },
    });
    if (!row) return null;
    if (row.status === "answered_yes") return { answer: "yes", note: row.answerNote };
    if (row.status === "answered_no") return { answer: "no", note: row.answerNote };
    return null; // pending or expired
  } catch {
    return null;
  }
}