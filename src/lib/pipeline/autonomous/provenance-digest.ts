/**
 * provenance-digest.ts — the loop reads its own history before mutating.
 *
 * WHAT THIS IS
 * ───────────
 * The "do better" direction the operator asked for: the system looks at
 * its own changes and learns from them, not just from scars (postmortems)
 * but from the full per-file history (frequency, recency, operator intent,
 * knowledge trail). The /api/provenance route gives the OPERATOR this
 * view; this module gives the LOOP the same view as a prompt-ready block.
 *
 * The digest is injected into the enhance prompt between the postmortem
 * constraints (the active failure) and the rejected transforms (the
 * exhausted space). It answers four questions the loop can't currently
 * ask:
 *   1. "Have I been here before?" (frequency — churny files need care)
 *   2. "Did my last attempt land?" (recency — a good file shouldn't break)
 *   3. "What did the operator last do here?" (intent — taste, not just bugs)
 *   4. "What knowledge did I apply last time?" (the lessons-injected trail)
 *
 * DESIGN RULES
 * ────────────
 * - COMPACT: ~1500b cap (matches the arch-context budget). The file
 *   content is the bulk of the prompt; the digest is a sidebar.
 * - NO DUPLICATION: the active postmortem is already in its own block
 *   (block #9); the rejected transforms are in block #10. The digest
 *   references them ("see POSTMORTEM CONSTRAINTS above") instead of
 *   repeating them. Its signal is the BROADER context they don't cover.
 * - FAIL-SOFT: returns "" on any error (git unavailable, DB down, file
 *   untracked). The prompt proceeds without the digest — the cycle
 *   never crashes on provenance. Same contract as every amplifier block.
 * - HONEST: facts only. No narrative the LLM invents. "15 attempts, 12
 *   enhanced, 3 rejected" — not "this file has been challenging."
 * - MODE-AGNOSTIC: injected in both refactor and visual-polish prompts
 *   (the loop's prior attempts on a UI file are still relevant for a
 *   styling pass).
 *
 * PERFORMANCE
 * ───────────
 * Called once per file per cycle, BEFORE the LLM call. Cost: 1 git spawn
 * (~50ms) + 1 DB query (~5ms) = ~55ms per file. With ~5-10 files/cycle,
 * ~300-600ms added per cycle — dominated by the 1.7-14s LLM call. The
 * git spawn is capped at 5 commits (recent history is most relevant);
 * the DB query is capped at 10 attempts.
 */

import { PROJECT_ROOT } from "../core/paths";
import { gitLogForFile, classifyCommitActor } from "../core/git-log";
import { getRecentAttemptsForFile } from "./mutation-corpus";

/** Hard byte cap for the digest block (matches arch-context's
 *  MAX_SUMMARY_CHARS). A file with 100+ attempts still gets a compact
 *  digest — the counts + the last attempt + the operator's last commit. */
const PROVENANCE_BLOCK_BUDGET = 1500;

/** How many recent git commits to read (newest-first). The operator's
 *  last commit is the "intent" signal; the loop's own commits are
 *  classified but only counted (the mutation corpus has the richer
 *  per-attempt detail). 5 is enough to find the operator's most recent
 *  gesture even on a heavily-mutated file. */
const GIT_LOG_TAKE = 5;

/** How many recent mutation attempts to read (all outcomes). 10 gives
 *  the loop its last ~10 cycles of work on this file — enough to see a
 *  pattern (3 rejections in a row = stop trying the same thing) without
 *  flooding the digest with ancient history. */
const ATTEMPTS_TAKE = 10;

/** Maximum length to slice the last transform summary for the digest. */
const MAX_TRANSFORM_SUMMARY_LENGTH = 100;

/** The number of lessons injected in the last relevant attempt. */
const LESSON_COUNT_DISPLAY = 6;

/** Maximum length for the operator's last commit message summary. */
const MAX_OPERATOR_MSG_LENGTH = 100;

/** Safely parses the lessonIdsInjected string into a string array. */
function parseLessonIds(jsonString: string | undefined): string[] | null {
    if (!jsonString) return null;
    try {
        const ids = JSON.parse(jsonString);
        return Array.isArray(ids) ? ids : null;
    } catch {
        return null;
    }
}

/** Safely extracts the date from a git log entry's 'at' field. */
function getCommitDate(at: string | undefined): string {
    if (!at) return "N/A";
    // Assumes format like "YYYY-MM-DD HH:MM:SS" and extracts YYYY-MM-DD
    const dateMatch = at.match(/^(\d{4}-\d{2}-\d{2})/);
    return dateMatch ? dateMatch[1] : "N/A";
}

/** Safely extracts and truncates the first line of a commit message. */
function getCommitSummary(message: string): string {
    const lines = message.split("\n");
    const firstLine = lines[0] || "";
    return firstLine.slice(0, MAX_OPERATOR_MSG_LENGTH);
}

/** Build the provenance digest block for the enhance prompt. Returns
 *  "" on any error or when there's no provenance data (a fresh file the
 *  loop has never touched + no git history → no block, no cost). The
 *  caller injects the result between the postmortem and rejected blocks.
 *
 *  `filePath` is the project-relative POSIX path (e.g.
 *  "src/lib/retro-boot-audio.ts") — the same key the mutation corpus
 *  uses for `filePath` and the same form `git log --follow` expects. */
export async function buildProvenanceDigestForPrompt(filePath: string): Promise<string> {
  if (!filePath || typeof filePath !== 'string') {
    console.error("[ProvenanceDigest] Invalid filePath provided. Failing soft.");
    return "";
  }
  const footer = "\n--- END PROVENANCE ---";

  try {
    // Gather both sources in parallel — neither blocks the other.
    const [gitLog, attempts] = await Promise.all([
      gitLogForFile(PROJECT_ROOT, filePath, GIT_LOG_TAKE),
      getRecentAttemptsForFile(filePath, ATTEMPTS_TAKE),
    ]);

    // Ensure results are arrays before proceeding. If not, fail soft.
    if (!Array.isArray(gitLog) || !Array.isArray(attempts)) {
        return "";
    }

    // No data at all → no block (a fresh file the loop + git have never
    // touched). Same lifecycle as the lessons/rejected blocks: no data,
    // no block, no prompt cost.
    if (gitLog.length === 0 && attempts.length === 0) return "";

    const lines: string[] = [];
    lines.push("--- PROVENANCE (your history with this file) ---");
    lines.push(`File: ${filePath}`);

    // ── 1. ATTEMPT FREQUENCY + LAST OUTCOME ──────────────────────
    if (attempts.length > 0) {
      const { rejectionTypes, enhanced, rejected } = attempts.reduce(
        (acc, a) => {
          if (a.gateOutcome === "enhanced") {
            acc.enhanced++;
          } else if (a.gateOutcome !== "deferred" && a.gateOutcome !== "no-change" && a.gateOutcome !== "cosmetic") {
            acc.rejected++;
            acc.rejectionTypes.set(a.gateOutcome, (acc.rejectionTypes.get(a.gateOutcome) ?? 0) + 1);
          }
          return acc;
        },
        { rejectionTypes: new Map<string, number>(), enhanced: 0, rejected: 0 }
      );

      const last = attempts[0]; // newest-first
      const lastTransform = last.transformSummary?.slice(0, MAX_TRANSFORM_SUMMARY_LENGTH) ?? "(no summary)";
      lines.push(
        `Your attempts: ${attempts.length} (${enhanced} enhanced · ${rejected} rejected). Last: cycle ${last.cycleNumber} ${last.gateOutcome} "${lastTransform}".`,
      );

      // ── 2. RECENT REJECTION PATTERN ──────────────────────────
      if (rejected > 0) {
        const pattern = [...rejectionTypes.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([outcome, count]) => `${outcome} (${count}×)`)
          .join(", ");
        lines.push(
          `Recent rejection pattern: ${pattern} — see POSTMORTEM CONSTRAINTS above for the active constraint, and ALREADY-REJECTED PROPOSALS for the specific transforms.`,
        );
      }

      // ── 3. KNOWLEDGE TRAIL ──────────────────────────────────
      // Find the first attempt (newest-first) that has valid lesson IDs
      const lastWithLessons = attempts.find((a) => parseLessonIds(a.lessonIdsInjected) !== null);

      if (lastWithLessons) {
        const ids = parseLessonIds(lastWithLessons.lessonIdsInjected);
        if (ids && ids.length > 0) {
          lines.push(
            `Knowledge applied: ${ids.length} lesson(s) injected on cycle ${lastWithLessons.cycleNumber} (${ids.map((id) => id.slice(-LESSON_COUNT_DISPLAY)).join(", ")}).`,
          );
        }
      }
    } else {
      // The loop has never touched this file via the mutation corpus
      lines.push("Your attempts: 0 (this is a fresh file — no prior loop history).");
    }

    // ── 4. OPERATOR'S LAST CHANGE ──────────────────────────────
    const operatorCommits = gitLog.filter((c) => classifyCommitActor(c.message) === "operator");
    if (operatorCommits.length > 0) {
      const lastOp = operatorCommits[0]; // git log is newest-first
      const date = getCommitDate(lastOp.at); // Use safe helper
      const msg = getCommitSummary(lastOp.message); // Use safe helper
      lines.push(`Operator's last change: "${msg}" (${date}).`);
    }

    // ── 5. LOOP COMMIT COUNT (git history) ─────────────────────
    const loopCommits = gitLog.filter((c) => classifyCommitActor(c.message) === "loop");
    if (loopCommits.length > 0) {
      const plus = loopCommits.length === GIT_LOG_TAKE ? "+" : "";
      const operatorCount = operatorCommits.length;
      lines.push(
        `Git history: ${loopCommits.length}${plus} self-enhancement commit(s) by you${operatorCount > 0 ? ` + ${operatorCount} by the operator` : ""} (in the last ${GIT_LOG_TAKE} commits).`,
      );
    }

    lines.push(footer);

    // Enforce the byte cap.
    const result = lines.join("\n");
    
    if (result.length > PROVENANCE_BLOCK_BUDGET) {
      // Calculate max content length to ensure the total length is <= BUDGET
      const maxContentLength = PROVENANCE_BLOCK_BUDGET - footer.length;
      
      // Truncate content to fit budget, then append the footer
      const content = result.substring(0, result.lastIndexOf(footer));
      const truncatedContent = content.slice(0, maxContentLength);
      return truncatedContent + footer;
    }
    return result;
  } catch (error) {
    // Fail-soft: any error → empty string. Log the error context for debugging
    // without crashing the pipeline, adhering strictly to the contract.
    const errorMessage = error instanceof Error ? error.message : String(error);
    // Log context for debugging, but return "" to satisfy fail-soft contract.
    console.error(`[ProvenanceDigest] Failed to build provenance digest for ${filePath}. Failing soft. Error: ${errorMessage}`);
    return "";
  }
}

/**
 * Extracts key statistics from the provenance data without building the full digest string.
 * This allows callers to check if there's any history before building the potentially expensive digest string.
 * 
 * @param filePath - The project-relative POSIX path to the file
 * @returns An object with statistics about the file's provenance, or null if there's no data
 */
export async function getProvenanceDigestStats(filePath: string): Promise<{
  hasAttempts: boolean;
  hasGitHistory: boolean;
  lastAttemptOutcome?: string;
  lastAttemptCycle?: number;
  operatorCommits: number;
  loopCommits: number;
} | null> {
  if (!filePath || typeof filePath !== 'string') {
    console.error("[ProvenanceDigest] Invalid filePath provided. Failing soft.");
    return null;
  }

  try {
    // Gather both sources in parallel — neither blocks the other.
    const [gitLog, attempts] = await Promise.all([
      gitLogForFile(PROJECT_ROOT, filePath, GIT_LOG_TAKE),
      getRecentAttemptsForFile(filePath, ATTEMPTS_TAKE),
    ]);

    // Ensure results are arrays before proceeding. If not, fail soft.
    if (!Array.isArray(gitLog) || !Array.isArray(attempts)) {
        return null;
    }

    // No data at all → no stats
    if (gitLog.length === 0 && attempts.length === 0) return null;

    const operatorCommits = gitLog.filter((c) => classifyCommitActor(c.message) === "operator").length;
    const loopCommits = gitLog.filter((c) => classifyCommitActor(c.message) === "loop").length;
    
    return {
      hasAttempts: attempts.length > 0,
      hasGitHistory: gitLog.length > 0,
      lastAttemptOutcome: attempts.length > 0 ? attempts[0].gateOutcome : undefined,
      lastAttemptCycle: attempts.length > 0 ? attempts[0].cycleNumber : undefined,
      operatorCommits,
      loopCommits,
    };
  } catch (error) {
    // Fail-soft: any error → null. Log the error context for debugging
    // without crashing the pipeline, adhering strictly to the contract.
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`[ProvenanceDigest] Failed to get provenance stats for ${filePath}. Failing soft. Error: ${errorMessage}`);
    return null;
  }
}