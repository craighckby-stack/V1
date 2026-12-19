/**
 * EFFICACY TELEMETRY — the Learning Efficacy Milestone's measurement
 * layer (Phase 0, read-only). (operator decision: "prove that
 * accumulated experience produces measurable improvements in future
 * autonomous decisions")
 *
 * Three questions, all answerable from tables the loop ALREADY writes —
 * zero new instrumentation, zero LLM calls, zero loop changes:
 *
 *   1. DOES MEMORY HELP? — the corpus stores lessonIdsInjected per
 *      attempt, so history splits into a "memory" arm and a
 *      "no-memory" arm. Pass rates per arm = an observational ablation.
 *      HONEST CAVEAT (surfaced in the payload): this is NOT a randomized
 *      trial — arms differ by when the lesson store had active lessons,
 *      not by assignment. Codebase regime, target-file mix and gate
 *      versions co-vary with arm membership. The parity A/B (Phase 3)
 *      is the controlled experiment; this is the baseline that makes
 *      that experiment interpretable.
 *
 *   2. DO SCARS PREVENT REPEATS? — for every gate-failed attempt, was
 *      there a PRIOR failure on the same file inside the corpus window?
 *      If yes, a postmortem (and its constraints) was available to the
 *      proposer and the failure repeated anyway — the repeat-failure
 *      rate. This is "recording a failure" vs "learning from it",
 *      measured.
 *
 *   3. DO ADOPTIONS SURVIVE? — the corpus stores originalSha per
 *      attempt, so a rollback is DETECTABLE: an adopted change
 *      (gateOutcome "enhanced") whose file later shows a NEW attempt
 *      with originalSha equal to the adoption's PRE-adoption sha means
 *      the file returned to exactly its pre-adoption content — the
 *      adoption was undone. Survival rate over adoptions matured ≥7d,
 *      plus median days-to-rollback. Caveat: full-file sha equality is
 *      strong evidence but not proof of intent; a file legitimately
 *      returning to byte-identical content after later edits would
 *      overcount rollbacks (rare).
 *
 * Denominator honesty: mirrors getPassRateTrend — only RESOLVABLE
 * attempts (enhanced + FAILURE_OUTCOMES) count; deferred/no-change/
 * cosmetic/llm-unavailable rows are non-attempts. The corpus is
 * retention-capped at CORPUS_RETENTION (2000) rows, so "corpus window"
 * means roughly the most recent few thousand attempts — all rates here
 * are window-local, never lifetime claims.
 *
 * Fail-soft: any unreadable table → null (the route renders ok:false,
 * same honesty rule as pass-rate-trend). Read-only: no writes, no
 * locks, no LLM calls — safe to poll from the UI.
 */

import { db } from "@/lib/db";
import { getSurvivalWeights, type SurvivalWeights } from "./survival-weights";

type CorpusDelegate = typeof db.mutationCorpus | undefined;
type LessonDelegate = typeof db.lesson | undefined;

/** Same fail-soft delegate pattern as mutation-corpus.ts (client
 *  predates the model until the process restarts). */
function corpus(): CorpusDelegate {
  const d = (db as unknown as { mutationCorpus?: CorpusDelegate }).mutationCorpus;
  return typeof d?.findMany === "function" ? d : undefined;
}
function lessons(): LessonDelegate {
  const d = (db as unknown as { lesson?: LessonDelegate }).lesson;
  return typeof d?.findMany === "function" ? d : undefined;
}

// ── Windows (the measured contract of this module) ────────────────────
/** Adoptions younger than this are "immature" — excluded from survival
 *  (they haven't had the chance to be rolled back yet). */
const SURVIVAL_MATURITY_DAYS = 7;
/** The "recent" sub-window for the ablation split — recent behavior is
 *  more decision-relevant than lifetime averages (the codebase regime
 *  drifts). */
const RECENT_WINDOW_DAYS = 30;

const DAY_MS = 86_400_000;

// ── Types ──────────────────────────────────────────────────────────────

export interface EfficacyArm {
  /** Resolvable attempts in this arm (passed + gate-failed). */
  attempts: number;
  passed: number;
  failed: number;
  passRate: number | null;
  /** Attempt rows excluded as non-attempts (deferred, no-change, …). */
  excludedNonAttempts: number;
}

export interface LessonArmSplit {
  memory: EfficacyArm;
  noMemory: EfficacyArm;
  /** Arms are observational, not randomized — this field says so in
   *  machine-readable form so no downstream renderer can hide it. */
  caveat: "observational-not-randomized";
  recent30d: { memory: EfficacyArm; noMemory: EfficacyArm };
}

export interface RepeatFailure {
  /** Gate-failed attempts in the corpus window. */
  failures: number;
  /** Of those, how many had a PRIOR failure on the same file (scar
   *  available to the proposer) — the repeats. */
  repeats: number;
  /** repeats/failures, or null when there were no failures. */
  repeatRate: number | null;
  /** Top failure types with their repeat rates — the Phase 1 taxonomy
   *  seed (which modes recur despite scars). */
  byType: Array<{
    failureType: string;
    failures: number;
    repeats: number;
    repeatRate: number | null;
  }>;
}

export interface AdoptionSurvival {
  /** Adopted (enhanced) attempts older than SURVIVAL_MATURITY_DAYS. */
  matured: number;
  /** Matured adoptions whose file later returned to the adoption's
   *  PRE-adoption content (rollback detected via originalSha). */
  rolledBack: number;
  /** survived/matured, or null when no adoptions have matured. */
  survivalRate: number | null;
  /** Median days from adoption to rollback (rolled-back ones only). */
  medianDaysToRollback: number | null;
  /** Adoptions inside the last maturity window — too young to judge. */
  immature: number;
}

export interface LessonPopulation {
  total: number;
  active: number;
  pruned: number;
  revoked: number;
  /** Lifetime outcome counters (from Lesson rows). */
  injected: number;
  helped: number;
  hindered: number;
  /** helped/(helped+hindered) across the population — the aggregate
   *  version of the status bar's per-injection outcome. */
  outcomeHelpRate: number | null;
  /** Median score of ACTIVE lessons. */
  medianActiveScore: number | null;
  /** Median lapse count of ACTIVE lessons (0 = lapses never detected). */
  medianActiveLapseCount: number | null;
}

export interface EfficacyTelemetry {
  /** Corpus rows analyzed (retention-capped — rates are window-local). */
  corpusRows: number;
  /** What the corpus window actually spans — rates are per-window, and
   *  this makes that explicit (a 3-day window is not lifetime evidence). */
  windowSpan: { from: string; to: string; days: number };
  /** Full gateOutcome distribution — the "what did the loop do with its
   *  cycles" table. A dominant llm-unavailable/deferred share means the
   *  proposal pipeline is STARVED and every quality rate below is
   *  computed on a small survivor sample. */
  attemptAvailability: {
    resolvableAttempts: number;
    /** llm-unavailable + deferred + stopped rows — cycles where the loop
     *  could not even get a proposal out. */
    starvedAttempts: number;
    /** starved/(all rows) — the loop's hands-tied share. */
    starvationShare: number | null;
    byOutcome: Array<{ outcome: string; count: number }>;
  };
  lessonSplit: LessonArmSplit;
  repeatFailure: RepeatFailure;
  survival: AdoptionSurvival;
  /** Phase 1: the survival-weights tables (class survival log-odds +
   *  failure-mode dedup clusters) — the MaxEnt proxy, surfaced for the
   *  operator and recorded as the Phase 3 A/B baseline context. */
  survivalWeights: SurvivalWeights;
  lessonPopulation: LessonPopulation;
  /** Headline context from the existing trend module (same corpus). */
  passRateContext: {
    overallPassRate: number | null;
    trend: "improving" | "declining" | "flat" | "insufficient" | null;
  };
  generatedAt: string;
}

// ── Helpers ────────────────────────────────────────────────────────────

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function arm(rows: Array<{ enhanced: boolean }>): EfficacyArm {
  const resolvable = rows.length;
  const passed = rows.filter((r) => r.enhanced).length;
  return {
    attempts: resolvable,
    passed,
    failed: resolvable - passed,
    passRate: resolvable > 0 ? passed / resolvable : null,
    excludedNonAttempts: 0, // filled by the caller (arm() only sees resolvable rows)
  };
}

/** Parse a corpus lessonIdsInjected JSON string — "[]" or a JSON array.
 *  Unparseable → null (counted honestly, never silently as empty). */
function parseInjectedIds(raw: string): string[] | null {
  if (raw === "[]" || raw === "") return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map(String) : null;
  } catch {
    return null;
  }
}

// ── The computation ────────────────────────────────────────────────────

export async function computeEfficacyTelemetry(): Promise<EfficacyTelemetry | null> {
  const c = corpus();
  if (!c) return null;
  const ls = lessons();
  const now = Date.now();
  const recentCutoff = now - RECENT_WINDOW_DAYS * DAY_MS;
  const matureCutoff = now - SURVIVAL_MATURITY_DAYS * DAY_MS;

  try {
    // One full-window fetch (retention-capped, ~500b/row × 2000 = fine).
    const rows = await c.findMany({
      orderBy: { createdAt: "asc" },
      select: {
        filePath: true,
        gateOutcome: true,
        failureType: true,
        originalSha: true,
        lessonIdsInjected: true,
        createdAt: true,
      },
    });

    // ── 0. WINDOW SPAN + ATTEMPT AVAILABILITY ─────────────────────
    // The corpus writer went live mid-history (D4 graft), so the window
    // can be far shorter than the loop's lifetime — and a dominant
    // llm-unavailable share means the LLM chain, not the gates, is the
    // binding constraint. Both facts gate the interpretation of every
    // rate below, so they are first-class fields, not footnotes.
    const outcomeCounts = new Map<string, number>();
    for (const r of rows) {
      outcomeCounts.set(r.gateOutcome, (outcomeCounts.get(r.gateOutcome) ?? 0) + 1);
    }
    const RESOLVABLE = new Set(["enhanced", "typecheck-fail", "debate-fail", "test-fail", "truncation", "schema-rejected"]);
    const STARVED = new Set(["llm-unavailable", "deferred", "stopped"]);
    let resolvableAttempts = 0;
    let starvedAttempts = 0;
    for (const [outcome, count] of outcomeCounts) {
      if (RESOLVABLE.has(outcome)) resolvableAttempts += count;
      if (STARVED.has(outcome)) starvedAttempts += count;
    }
    const attemptAvailability = {
      resolvableAttempts,
      starvedAttempts,
      starvationShare: rows.length > 0 ? starvedAttempts / rows.length : null,
      byOutcome: Array.from(outcomeCounts.entries())
        .map(([outcome, count]) => ({ outcome, count }))
        .sort((a, b) => b.count - a.count),
    };
    const windowSpan = rows.length > 0
      ? {
          from: rows[0].createdAt.toISOString(),
          to: rows[rows.length - 1].createdAt.toISOString(),
          days: Math.max(0.1, (rows[rows.length - 1].createdAt.getTime() - rows[0].createdAt.getTime()) / DAY_MS),
        }
      : { from: "", to: "", days: 0 };

    // ── 1. LESSON ABLATION SPLIT ────────────────────────────────────
    const split = {
      memory: { res: [] as boolean[], excluded: 0 },
      noMemory: { res: [] as boolean[], excluded: 0 },
      unknown: 0,
      recentMemory: [] as boolean[],
      recentNoMemory: [] as boolean[],
    };
    for (const r of rows) {
      const isEnhanced = r.gateOutcome === "enhanced";
      const isFailure = r.gateOutcome === "typecheck-fail" || r.gateOutcome === "debate-fail" ||
        r.gateOutcome === "test-fail" || r.gateOutcome === "truncation" ||
        r.gateOutcome === "schema-rejected";
      const ids = parseInjectedIds(r.lessonIdsInjected);
      if (ids === null) {
        split.unknown++;
        continue;
      }
      const bucket = ids.length > 0 ? split.memory : split.noMemory;
      const recent = r.createdAt.getTime() >= recentCutoff;
      if (isEnhanced || isFailure) {
        bucket.res.push(isEnhanced);
        if (recent) {
          (ids.length > 0 ? split.recentMemory : split.recentNoMemory).push(isEnhanced);
        }
      } else {
        bucket.excluded++;
      }
    }
    const toArm = (b: { res: boolean[]; excluded: number }): EfficacyArm => {
      const a = arm(b.res.map((enhanced) => ({ enhanced })));
      a.excludedNonAttempts = b.excluded;
      return a;
    };
    const lessonSplit: LessonArmSplit = {
      memory: toArm(split.memory),
      noMemory: toArm(split.noMemory),
      caveat: "observational-not-randomized",
      recent30d: {
        memory: arm(split.recentMemory.map((enhanced) => ({ enhanced }))),
        noMemory: arm(split.recentNoMemory.map((enhanced) => ({ enhanced }))),
      },
    };

    // ── 2. REPEAT-FAILURE RATE (corpus window) ──────────────────────
    /** filePath → prior failure seen (chronological scan). */
    const seenFailureFiles = new Set<string>();
    let failures = 0;
    let repeats = 0;
    const byType = new Map<string, { failures: number; repeats: number }>();
    for (const r of rows) {
      const isFailure = r.gateOutcome === "typecheck-fail" || r.gateOutcome === "debate-fail" ||
        r.gateOutcome === "test-fail" || r.gateOutcome === "truncation" ||
        r.gateOutcome === "schema-rejected";
      if (!isFailure) continue;
      failures++;
      const type = r.failureType ?? "UNKNOWN";
      const agg = byType.get(type) ?? { failures: 0, repeats: 0 };
      agg.failures++;
      // Prior failure on this file inside the corpus window = a scar
      // was available (the postmortem is keyed per-file) when this
      // attempt was proposed.
      if (seenFailureFiles.has(r.filePath)) {
        repeats++;
        agg.repeats++;
      }
      byType.set(type, agg);
      seenFailureFiles.add(r.filePath);
    }
    const repeatFailure: RepeatFailure = {
      failures,
      repeats,
      repeatRate: failures > 0 ? repeats / failures : null,
      byType: Array.from(byType.entries())
        .map(([failureType, v]) => ({
          failureType,
          failures: v.failures,
          repeats: v.repeats,
          repeatRate: v.failures > 0 ? v.repeats / v.failures : null,
        }))
        .sort((a, b) => b.failures - a.failures)
        .slice(0, 8),
    };

    // ── 3. ADOPTION SURVIVAL (sha-chain rollback detection) ─────────
    /** filePath → chronological rows, for rollback scans. */
    const byFile = new Map<string, Array<{ sha: string; at: number; enhanced: boolean }>>();
    for (const r of rows) {
      const list = byFile.get(r.filePath) ?? [];
      list.push({ sha: r.originalSha, at: r.createdAt.getTime(), enhanced: r.gateOutcome === "enhanced" });
      byFile.set(r.filePath, list);
    }
    let matured = 0;
    let rolledBack = 0;
    let immature = 0;
    const rollbackDays: number[] = [];
    for (const list of byFile.values()) {
      for (let i = 0; i < list.length; i++) {
        const a = list[i];
        if (!a.enhanced) continue;
        if (a.at > matureCutoff) {
          immature++;
          continue;
        }
        matured++;
        // Rollback: a LATER attempt on this file started from exactly
        // this adoption's pre-adoption content — the file went back.
        const rb = list.slice(i + 1).find((x) => x.sha === a.sha);
        if (rb) {
          rolledBack++;
          rollbackDays.push((rb.at - a.at) / DAY_MS);
        }
      }
    }
    const survival: AdoptionSurvival = {
      matured,
      rolledBack,
      survivalRate: matured > 0 ? (matured - rolledBack) / matured : null,
      medianDaysToRollback: median(rollbackDays),
      immature,
    };

    // ── 4. LESSON POPULATION (why the arms look the way they do) ────
    const population: LessonPopulation = {
      total: 0,
      active: 0,
      pruned: 0,
      revoked: 0,
      injected: 0,
      helped: 0,
      hindered: 0,
      outcomeHelpRate: null,
      medianActiveScore: null,
      medianActiveLapseCount: null,
    };
    if (ls) {
      const lrows = await ls.findMany({
        select: {
          active: true,
          revokedAt: true,
          score: true,
          injected: true,
          helped: true,
          hindered: true,
          lapseCount: true,
        },
      });
      population.total = lrows.length;
      const activeScores: number[] = [];
      const activeLapses: number[] = [];
      for (const l of lrows) {
        population.injected += l.injected;
        population.helped += l.helped;
        population.hindered += l.hindered;
        if (!l.active) {
          if (l.revokedAt) population.revoked++;
          else population.pruned++;
          continue;
        }
        population.active++;
        activeScores.push(l.score);
        activeLapses.push(l.lapseCount);
      }
      const outcomeTotal = population.helped + population.hindered;
      population.outcomeHelpRate = outcomeTotal > 0 ? population.helped / outcomeTotal : null;
      population.medianActiveScore = median(activeScores);
      population.medianActiveLapseCount = median(activeLapses);
    }

    // ── 5. SURVIVAL WEIGHTS (Phase 1 — the MaxEnt proxy tables) ─────
    // Fail-soft: an unreadable layer degrades internally; only a total
    // failure yields the empty-tables shape (classes: [], modes: []).
    const survivalWeights = await getSurvivalWeights();

    // ── 6. PASS-RATE CONTEXT (reuse the existing trend computation) ─
    let overallPassRate: number | null = null;
    let trend: EfficacyTelemetry["passRateContext"]["trend"] = null;
    try {
      const { getPassRateTrend } = await import("./mutation-corpus");
      const t = await getPassRateTrend();
      if (t) {
        overallPassRate = t.overallPassRate;
        trend = t.trend;
      }
    } catch {
      /* context is best-effort — the three core metrics stand alone */
    }

    return {
      corpusRows: rows.length,
      windowSpan,
      attemptAvailability,
      lessonSplit,
      repeatFailure,
      survival,
      survivalWeights,
      lessonPopulation: population,
      passRateContext: { overallPassRate, trend },
      generatedAt: new Date().toISOString(),
    };
  } catch {
    // Fail-soft, same honesty rule as getPassRateTrend.
    return null;
  }
}
