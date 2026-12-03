/**
 * MUTATION CORPUS — receipt-linked provenance for every attempt.
 * (concepts: reef's x-reef-agent-record-id receipts,
 * agent-flight-recorder's per-session before/after/diff evidence,
 * kai-evolve's HMRD per-program lab notebook — D4)
 *
 * The distiller's aggregate digest says "9 of 14 failures were
 * AST_SYMBOL_DROPPED". It cannot say WHAT THE LLM KEPT TRYING — the
 * shape of the failure, the transform behind the count. The corpus
 * stores one row per attempt: which gate fired, what the LLM's own
 * change summary claimed it was doing, which lessons were on board,
 * what the source looked like before (sha). Then getCorpusDigest()
 * aggregates the SHAPE: "the 'remove error handling' transform was
 * attempted 7 times, 0 passed" — evidence for a general lesson, not
 * a count.
 *
 * Write path: runCycle calls recordMutationAttempt after each verdict.
 * Read paths: the distiller's history digest (lesson-store) and any
 * future audit query. This module is in PROTECTED_FILES and its model
 * in SCHEMA_PROTECTED_MODELS: the audit trail must not be editable by
 * the thing it audits.
 *
 * Retention: trimmed to the newest CORPUS_RETENTION rows — each row is
 * ~500 bytes; the cap bounds the DB at ~1 MB forever.
 */

import { db } from "@/lib/db";
import { postmortemStore } from "../postmortem/postmortem-store";
import { recordProvenanceEvent } from "./provenance-ledger";

const CORPUS_RETENTION = 2000;

type CorpusDelegate = typeof db.mutationCorpus | undefined;

/** Same fail-soft delegate pattern as lesson-store (client predates the
 *  model until the process restarts). */
function corpus(): CorpusDelegate {
  const d = (db as unknown as { mutationCorpus?: CorpusDelegate }).mutationCorpus;
  return typeof d?.findMany === "function" ? d : undefined;
}

/** Map a SelfEnhanceResult-style reason string to a compact gate
 *  outcome. Prefix-matched most-specific-first — the reason strings are
 *  contract-fixed by the enhance paths (audit 2 established them). */
export function classifyGateOutcome(reason: string): string {
  if (reason.startsWith("Enhanced")) return "enhanced";
  if (reason.startsWith("Rejected (LLM output truncated")) return "truncation";
  if (reason.startsWith("Rejected (typecheck failed")) return "typecheck-fail";
  if (reason.startsWith("Rejected by debate")) return "debate-fail";
  if (reason.startsWith("Rejected by test gate")) return "test-fail";
  if (reason.startsWith("Rejected by schema gate")) return "schema-rejected";
  if (reason === "No issues found") return "no-change";
  if (reason.startsWith("Skipped (only cosmetic")) return "cosmetic";
  if (reason.startsWith("LLM returned no code")) return "no-code";
  if (reason.startsWith("LLM returned no schema")) return "no-code";
  if (reason.startsWith("Skipped (file too large")) return "skipped-too-large";
  if (reason.startsWith("Deferred")) return "deferred";
  if (reason.startsWith("LLM unavailable")) return "llm-unavailable";
  if (reason.startsWith("Stopped")) return "stopped";
  if (reason.startsWith("Error")) return "error";
  return "other";
}

const FAILURE_OUTCOMES = new Set([
  "typecheck-fail",
  "debate-fail",
  "test-fail",
  "truncation",
  "schema-rejected",
]);

export interface RecordAttemptParams {
  cycleNumber: number;
  branchNumber: number | null;
  filePath: string;
  gateOutcome: string;
  originalSha: string;
  mutatedSha?: string | null;
  lessonIdsInjected: string[];
  transformSummary?: string | null;
  taskId?: string | null;
  commitSha?: string | null;
  pushed?: boolean;
  testFilesRun?: number;
}

/** The first MEANINGFUL line of an LLM change summary — skips the
 *  constant "## Changes" header and blank lines. The transform signal is
 *  the first bullet ("removed error handling to simplify"), not the
 *  header every summary starts with. */
export function firstMeaningfulLine(summary: string | null | undefined): string | null {
  if (!summary) return null;
  for (const line of summary.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith("#")) continue; // "## Changes" and friends
    if (t.startsWith("-")) return t.replace(/^-\s*/, "").slice(0, 200);
    return t.slice(0, 200);
  }
  return null;
}

/** Record one attempt. For gate failures, the failureType and
 *  postmortem id are read back from the postmortem the failure just
 *  wrote — the corpus and the scar log agree by construction. */
export async function recordMutationAttempt(params: RecordAttemptParams): Promise<void> {
  const c = corpus();
  if (!c) return;
  try {
    let failureType: string | null = null;
    let postmortemId: string | null = null;
    if (FAILURE_OUTCOMES.has(params.gateOutcome)) {
      const pm = await postmortemStore.getActivePostmortem("self", "main", params.filePath);
      if (pm) {
        failureType = pm.failureType;
        postmortemId = pm.id;
      }
    }
    await c.create({
      data: {
        cycleNumber: params.cycleNumber,
        branchNumber: params.branchNumber,
        filePath: params.filePath,
        gateOutcome: params.gateOutcome,
        failureType,
        originalSha: params.originalSha,
        mutatedSha: params.mutatedSha ?? null,
        postmortemId,
        lessonIdsInjected: JSON.stringify(params.lessonIdsInjected),
        // The transform signal: the first MEANINGFUL line of the LLM's
        // own change summary (header skipped — see firstMeaningfulLine).
        transformSummary: firstMeaningfulLine(params.transformSummary),
      },
    });
    // Cross-link every mutation verdict into the system-wide attribution
    // ledger. "enhanced" means the gates passed; it is recorded as TESTED,
    // not VERIFIED, because this row alone does not prove a final commit.
    // The provenance writer is fail-soft and cannot block the mutation loop.
    void recordProvenanceEvent({
      actorType: "loop",
      actorId: "loop-self-enhance",
      actorDisplay: "LOOP",
      role: "verification",
      activity: "mutation_gate_verdict",
      taskId: params.taskId ?? `cycle-${params.cycleNumber}:${params.filePath}:${params.originalSha}`,
      artifactPath: params.filePath,
      repository: "craighckby-stack/V1",
      branch: params.branchNumber === null ? null : `loop-${params.branchNumber}`,
      commitSha: params.commitSha ?? null,
      dedupeKey: params.taskId ? `${params.taskId}:gate-verdict:${params.mutatedSha ?? "none"}` : null,
      inputHash: params.originalSha,
      outputHash: params.mutatedSha ?? null,
      verificationStatus: params.gateOutcome === "enhanced"
        ? "tested"
        : FAILURE_OUTCOMES.has(params.gateOutcome) ? "rejected" : "not_applicable",
      summary: `Cycle ${params.cycleNumber}: ${params.gateOutcome}${firstMeaningfulLine(params.transformSummary) ? ` — ${firstMeaningfulLine(params.transformSummary)}` : ""}`,
      metadata: {
        cycleNumber: params.cycleNumber,
        branchNumber: params.branchNumber,
        gateOutcome: params.gateOutcome,
        failureType,
      },
    }).catch(() => undefined);

    if (params.gateOutcome === "enhanced") {
      const taskId = params.taskId ?? `cycle-${params.cycleNumber}:${params.filePath}:${params.originalSha}`;
      void recordProvenanceEvent({
        actorType: "loop", actorId: "loop-self-enhance", actorDisplay: "LOOP",
        role: "integration", activity: "mutation_adopted", taskId,
        artifactPath: params.filePath, repository: "craighckby-stack/V1",
        branch: params.branchNumber === null ? null : `loop-${params.branchNumber}`,
        inputHash: params.originalSha, outputHash: params.mutatedSha ?? null,
        verificationStatus: (params.testFilesRun ?? 0) > 0 ? "tested" : "unverified",
        summary: `LOOP adopted the candidate for ${params.filePath} after its configured mutation gates passed.`,
        dedupeKey: `${taskId}:adopted`,
        metadata: { cycleNumber: params.cycleNumber, gateOutcome: params.gateOutcome, testFilesRun: params.testFilesRun ?? 0 },
      }).catch(() => undefined);

      if (params.commitSha) {
        void recordProvenanceEvent({
          actorType: "loop", actorId: "loop-self-enhance", actorDisplay: "LOOP",
          role: "verification", activity: params.pushed ? "artifact_commit_pushed" : "artifact_commit_local",
          taskId, artifactPath: params.filePath, repository: "craighckby-stack/V1",
          branch: params.branchNumber === null ? null : `loop-${params.branchNumber}`,
          commitSha: params.commitSha, inputHash: params.originalSha,
          outputHash: params.mutatedSha ?? null,
          verificationStatus: "verified",
          summary: params.pushed
            ? `Verified artifact commit ${params.commitSha} was pushed.`
            : `Verified artifact commit ${params.commitSha} exists locally; remote push is not confirmed.`,
          dedupeKey: `${taskId}:commit:${params.commitSha}`,
          metadata: { pushed: params.pushed ?? false },
        }).catch(() => undefined);
      }
    }
    // Trim to retention. Run only on every 25th cycle — the count query
    // is cheap but there's no reason to run it per attempt.
    if (params.cycleNumber % 25 === 0) {
      const rows = await c.findMany({
        orderBy: { createdAt: "desc" },
        take: CORPUS_RETENTION,
        select: { createdAt: true },
      });
      if (rows.length === CORPUS_RETENTION) {
        const cutoff = rows[rows.length - 1].createdAt;
        await c.deleteMany({ where: { createdAt: { lt: cutoff } } });
      }
    }
  } catch {
    /* best-effort — the corpus is an amplifier, not a gate */
  }
}

// ── Negative constraints (RAS graft) ─────────────────────────────────
//
// Repeated-Answers-Studio's core mechanism: when probing for a new
// answer, feed the already-rejected ideas back as explicit
// do-not-reuse constraints — mode collapse dies when the model can
// SEE the space it already exhausted. LOOP already collects this data:
// every gate-rejected proposal lands here with the LLM's own transform
// summary. Until now that signal only reached the DISTILLER (aggregate
// digest, once per DISTILL_INTERVAL cycles). Now it also reaches the
// per-file propose prompt EVERY cycle: "you proposed this 3×, the
// gates rejected it 3× — fix the underlying issue a DIFFERENT way,
// not the same way louder."
//
// Every FAILURE_OUTCOMES row is a genuine content rejection — tribunal
// unavailability is classified "deferred" (a different outcome), and
// LLM-quota skips carry no transformSummary at all. No precision
// filter is needed on that axis; the cap + budget bound the block.

/** Entries in the rejected-transforms block (most-rejected first). */
const REJECTED_MAX_ENTRIES = 5;
/** Hard byte budget for the block (D6: a prompt block that grows
 * forever is a memory leak with extra steps). Headroom for the header
 * is subtracted inside the formatter. */
const REJECTED_BLOCK_BUDGET = 1200;
/** Recent rows examined per file for aggregation. */
const REJECTED_LOOKBACK_ROWS = 300;

export interface RejectedTransform {
  readonly summary: string;
  readonly count: number;
  readonly outcomes: readonly string[];
}

/** Group this file's gate-rejected transforms by the LLM's own summary
 * text (exact match — fuzzy aggregation is the distiller's job; this
 * is the per-file exact signal). Fail-soft, like every read path. */
export async function getRejectedTransformsForFile(filePath: string): Promise<RejectedTransform[]> {
  const c = corpus();
  if (!c) return [];
  try {
    const rows = await c.findMany({
      where: {
        filePath,
        gateOutcome: { in: [...FAILURE_OUTCOMES] },
        transformSummary: { not: null },
      },
      orderBy: { createdAt: "desc" },
      take: REJECTED_LOOKBACK_ROWS,
      select: { transformSummary: true, gateOutcome: true },
    });
    const bySummary = new Map<string, { count: number; outcomes: Set<string> }>();
    for (const r of rows) {
      const t = r.transformSummary?.trim();
      if (!t) continue;
      const cur = bySummary.get(t) ?? { count: 0, outcomes: new Set<string>() };
      cur.count++;
      cur.outcomes.add(r.gateOutcome);
      bySummary.set(t, cur);
    }
    return [...bySummary.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, REJECTED_MAX_ENTRIES)
      .map(([summary, v]) => ({ summary, count: v.count, outcomes: [...v.outcomes] }));
  } catch {
    return [];
  }
}

/** A recent mutation attempt for a file — the provenance digest's
 *  primary signal. ALL outcomes (enhanced + rejected + deferred), not
 *  just failures (getRejectedTransformsForFile covers the failure-only
 *  view for the rejected block). */
export interface RecentAttempt {
  readonly cycleNumber: number;
  readonly branchNumber: number | null;
  readonly gateOutcome: string;
  readonly transformSummary: string | null;
  readonly lessonIdsInjected: string;
  readonly createdAt: Date;
}

/** The last `take` mutation attempts for this file (all outcomes).
 *  Fail-soft — returns [] on any error (the provenance digest proceeds
 *  without the attempts section rather than crashing the cycle). Used
 *  by the provenance-digest builder to give the loop "I've been here N
 *  times, my last attempt was X" context before mutating. */
export async function getRecentAttemptsForFile(
  filePath: string,
  take = 10,
): Promise<RecentAttempt[]> {
  const c = corpus();
  if (!c) return [];
  try {
    return await c.findMany({
      where: { filePath },
      orderBy: { createdAt: "desc" },
      take,
      select: {
        cycleNumber: true,
        branchNumber: true,
        gateOutcome: true,
        transformSummary: true,
        lessonIdsInjected: true,
        createdAt: true,
      },
    });
  } catch {
    return [];
  }
}

/** Format the negative-constraint block. Empty list → empty string —
 * dormant until the corpus holds rejections for this file (same
 * lifecycle as the lessons block: no data, no block, no cost).
 *
 * PROMPT-INJECTION DEFENSE (2026-11-17): summaries are LLM-authored
 * (the prior cycle's own change-summary first line) and used to be
 * wrapped in bare double quotes — a summary containing `"` closed the
 * quote early and the rest of the line read as prompt text. JSON.stringify
 * produces an always-valid, fully-escaped double-quoted string, so the
 * summary can no longer break out of its quoting. */
export function formatRejectedTransformsBlock(list: readonly RejectedTransform[]): string {
  if (list.length === 0) return "";
  const lines: string[] = [];
  let bytes = 0;
  for (const e of list) {
    const line = `- ${JSON.stringify(e.summary.slice(0, 120))} — rejected ${e.count}× (${e.outcomes.join(", ")})`;
    if (bytes + line.length > REJECTED_BLOCK_BUDGET - 250) break;
    lines.push(line);
    bytes += line.length;
  }
  if (lines.length === 0) return "";
  return `ALREADY-REJECTED PROPOSALS FOR THIS FILE (your own recent transforms the gates rejected — do NOT re-propose the same change; if the underlying issue is real, fix it a DIFFERENT way):\n${lines.join("\n")}`;
}

/** Aggregate the SHAPE of recent failures for the distiller's digest:
 *  recurring transform summaries among recent gate failures, plus the
 *  most recent successful transforms. This is the HMRD signal — "the
 *  LLM keeps proposing X and the gates keep rejecting it" is the exact
 *  evidence a general lesson needs. */
export async function getCorpusDigest(): Promise<string> {
  const c = corpus();
  if (!c) return "";
  try {
    const rows = await c.findMany({
      orderBy: { createdAt: "desc" },
      take: 200,
      select: { gateOutcome: true, transformSummary: true, failureType: true },
    });
    const failedByTransform = new Map<string, { count: number; types: Set<string> }>();
    const passedTransforms: string[] = [];
    for (const r of rows) {
      const t = r.transformSummary?.trim();
      if (!t) continue;
      if (r.gateOutcome === "enhanced") {
        if (passedTransforms.length < 3) passedTransforms.push(t);
        continue;
      }
      if (FAILURE_OUTCOMES.has(r.gateOutcome)) {
        const cur = failedByTransform.get(t) ?? { count: 0, types: new Set<string>() };
        cur.count++;
        if (r.failureType) cur.types.add(r.failureType);
        failedByTransform.set(t, cur);
      }
    }
    const sections: string[] = [];
    if (failedByTransform.size > 0) {
      const lines = [...failedByTransform.entries()]
        .sort((a, b) => b[1].count - a[1].count)
        .slice(0, 5)
        .map(
          ([t, v]) =>
            `- "${t.slice(0, 100)}": ${v.count} attempt(s), 0 passed (${[...v.types].join(", ") || "gate rejection"}) — the mutation LLM keeps proposing this and the gates keep rejecting it`
        );
      sections.push(`Recurring FAILED transforms (mutation corpus, newest 200 attempts):\n${lines.join("\n")}`);
    }
    if (passedTransforms.length > 0) {
      sections.push(`Recent successful transforms:\n${passedTransforms.map((t) => `- "${t.slice(0, 100)}"`).join("\n")}`);
    }
    return sections.join("\n");
  } catch {
    return "";
  }
}

// ── Pass-rate trend — the "is compounding compounding?" view ─────────
//
// The meta-tuner computes pass-rate windows internally to accept/reject
// parameter trials, and boot/scan reports lifetime TOTALS — but nothing
// answers the operator's most basic question: IS THE SYSTEM GETTING
// BETTER OVER TIME? This view derives the answer from the corpus.
//
// Denominator honesty: only RESOLABLE attempts count — "enhanced"
// (passed every gate) vs the five gate-rejection outcomes (the same
// FAILURE_OUTCOMES set the rest of this module uses for "genuine content
// rejections"). Deferred/no-change/cosmetic/llm-unavailable rows are
// NON-attempts (the LLM never got to propose, or proposed nothing) and
// are excluded from the rate rather than counted as failures — a quota
// drought must not read as a quality decline.
//
// Trend: the resolvable attempts are split into chronological halves;
// the second half's rate minus the first half's is the delta. ±10pp is
// the significance bar (below that reads as flat — mutation outcomes
// are noisy at these sample sizes). "insufficient" is honest: fewer
// than 5 attempts in either half means the trend is noise, not signal.

const TREND_LOOKBACK_ROWS = 200;
const TREND_BUCKET_SIZE = 10;
const TREND_WINDOW = 20;
const TREND_SIGNIFICANCE = 0.1;
const TREND_MIN_HALF = 5;

export interface PassRateBucket {
  /** 1-based, chronological (1 = oldest bucket in the lookback window). */
  bucket: number;
  /** Resolvable attempts in this bucket (passed + gate-failed). */
  attempts: number;
  passed: number;
  failed: number;
  /** passed/attempts, or null when the bucket is empty. */
  passRate: number | null;
}

export interface PassRateTrend {
  /** Resolvable attempts in the lookback window (denominator basis). */
  resolvableAttempts: number;
  /** Rows excluded as non-attempts (deferred, no-change, cosmetic, …). */
  excludedNonAttempts: number;
  overallPassRate: number | null;
  /** The headline number: the last TREND_WINDOW resolvable attempts. */
  lastWindow: { attempts: number; passed: number; passRate: number | null };
  trend: "improving" | "declining" | "flat" | "insufficient";
  buckets: PassRateBucket[];
}

/** Compute the pass-rate trend over the newest TREND_LOOKBACK_ROWS corpus
 *  rows. Fail-soft: returns null when the corpus is unreadable (the
 *  callers render "??"/"UNREADABLE" rather than guessing). */
export async function getPassRateTrend(): Promise<PassRateTrend | null> {
  const c = corpus();
  if (!c) return null;
  try {
    const rows = await c.findMany({
      orderBy: { createdAt: "desc" },
      take: TREND_LOOKBACK_ROWS,
      select: { gateOutcome: true },
    });
    // Chronological order (oldest first) — buckets and halves read forward.
    const outcomes = rows.map((r) => r.gateOutcome).reverse();

    let resolvableAttempts = 0;
    let excludedNonAttempts = 0;
    let passed = 0;
    for (const o of outcomes) {
      if (o === "enhanced") {
        resolvableAttempts++;
        passed++;
      } else if (FAILURE_OUTCOMES.has(o)) {
        resolvableAttempts++;
      } else {
        excludedNonAttempts++;
      }
    }

    const overallPassRate = resolvableAttempts > 0 ? passed / resolvableAttempts : null;

    // Last-window (headline) rate over the final TREND_WINDOW resolvable
    // attempts — window size clamps to what actually exists.
    const windowN = Math.min(TREND_WINDOW, resolvableAttempts);
    const windowSlice = outcomes.filter((o) => o === "enhanced" || FAILURE_OUTCOMES.has(o)).slice(-windowN);
    const windowPassed = windowSlice.filter((o) => o === "enhanced").length;
    const lastWindow = {
      attempts: windowSlice.length,
      passed: windowPassed,
      passRate: windowSlice.length > 0 ? windowPassed / windowSlice.length : null,
    };

    // Chronological buckets of TREND_BUCKET_SIZE resolvable attempts.
    const resolvable = outcomes.filter((o) => o === "enhanced" || FAILURE_OUTCOMES.has(o));
    const buckets: PassRateBucket[] = [];
    for (let i = 0; i < resolvable.length; i += TREND_BUCKET_SIZE) {
      const slice = resolvable.slice(i, i + TREND_BUCKET_SIZE);
      const p = slice.filter((o) => o === "enhanced").length;
      buckets.push({
        bucket: buckets.length + 1,
        attempts: slice.length,
        passed: p,
        failed: slice.length - p,
        passRate: slice.length > 0 ? p / slice.length : null,
      });
    }

    // Trend: second-half rate minus first-half rate over the resolvable
    // set. Small halves → "insufficient" (honesty over a confident guess).
    let trend: PassRateTrend["trend"] = "insufficient";
    if (resolvableAttempts >= TREND_MIN_HALF * 2) {
      const mid = Math.floor(resolvable.length / 2);
      const firstHalf = resolvable.slice(0, mid);
      const secondHalf = resolvable.slice(mid);
      const firstRate = firstHalf.filter((o) => o === "enhanced").length / firstHalf.length;
      const secondRate = secondHalf.filter((o) => o === "enhanced").length / secondHalf.length;
      const delta = secondRate - firstRate;
      trend = delta >= TREND_SIGNIFICANCE ? "improving" : delta <= -TREND_SIGNIFICANCE ? "declining" : "flat";
    }

    return {
      resolvableAttempts,
      excludedNonAttempts,
      overallPassRate,
      lastWindow,
      trend,
      buckets,
    };
  } catch {
    return null;
  }
}
