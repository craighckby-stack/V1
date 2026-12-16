/**
 * SURVIVAL WEIGHTS — the Phase 1 MaxEnt-IRL proxy (operator roadmap
 * 2026-12-16: "failure classification dedup + survival weights").
 *
 * WHAT THIS IS
 * ────────────
 * Two learned tables, estimated from evidence the system already
 * collects, answering the question the mutation corpus CANNOT answer
 * right now (its window is 98.7% llm-unavailable — 19 resolvable rows):
 *
 *   LAYER A — FILE-CLASS SURVIVAL (lifetime, ProvenanceEvent):
 *     13,535 `mutation_gate_verdict` events carry artifactPath +
 *     gateOutcome in metadata — a LIFETIME (not retention-capped) record
 *     of which classes of file the loop's proposals actually survive on.
 *     Per class: adoption rate + survival log-odds vs the loop-wide
 *     baseline (Laplace-smoothed). This is the E[φ|adopted] − E[φ|rejected]
 *     proxy from the MaxEnt-IRL sketch — the "expert" is the gate chain's
 *     own accept/reject behavior, the features are file classes, and the
 *     recovered reward says WHERE the loop's work survives.
 *
 *   LAYER B — FAILURE-MODE DEDUP (Postmortem symptoms):
 *     275 active COMPILE_ERROR scars are NOT 275 root causes. Symptoms
 *     are machine-copied gate messages (TS error codes, guard tags, AST
 *     markers), so signature extraction recovers the real taxonomy:
 *     TS2345 argument mismatches, AST symbol drops, protected-path guard
 *     rejections, convergent-move rejections… The distiller sees
 *     "the top root cause is X with N scars across M files" instead of
 *     the useless aggregate "COMPILE_ERROR: 275" — the dedup that makes
 *     lessons specific instead of generic.
 *
 * HONESTY RULES (same contract as mutation-policy)
 *   - A class only speaks with ≥ MIN_CLASS_ATTEMPTS resolvable lifetime
 *     verdicts; below that the cell defers.
 *   - Lifetime ≠ current: the span is reported with the table, and the
 *     prompt block names its window. No recency decay in v1 — the whole
 *     lifetime IS the sample; the codebase regime drift is acknowledged,
 *     not hidden.
 *   - "error" outcome (547 events) is a pipeline crash, not a content
 *     verdict — excluded from resolvable, same set as mutation-policy.
 *   - The injected block is a PRIOR ("weigh, do not obey") — the gates
 *     decide.
 *
 * INTEGRITY: this module shapes prompt content (proposal prompts + the
 * distiller's digest), so it belongs to the same protection class as
 * mutation-policy.ts — the thing being measured must not rewrite the
 * ruler. See PROTECTED_FILES.
 *
 * Leaf: db only. No LLM, no fs, no git. Fail-soft everywhere: any
 * unreadable table degrades to an empty layer, never a throw.
 */

import { db } from "@/lib/db";

// ── Constants (tuned, documented) ─────────────────────────────────────

/** Minimum resolvable lifetime verdicts before a class cell speaks. */
const MIN_CLASS_ATTEMPTS = 30;
/** Laplace smoothing pseudo-counts for log-odds (α per cell). */
const SMOOTHING = 1;
/** Cache TTL — the tables are re-estimated at most this often. */
const SURVIVAL_TTL_MS = 5 * 60 * 1000;
/** Cap on verdict rows scanned (13.5k today; headroom for growth). */
const VERDICT_ROWS_TAKE = 30_000;
/** Prompt block budget (same spirit as POLICY_BLOCK_BUDGET). */
export const SURVIVAL_BLOCK_BUDGET = 700;
/** A file is a chronic hotspot at this many lifetime fails. */
const HOTSPOT_MIN_FAILS = 20;
/** Top failure modes surfaced per class in the prompt block. */
const CLASS_TOP_MODES = 3;
/** Top clusters surfaced in the distiller digest + telemetry. */
const TOP_CLUSTERS = 8;

// ── File classes — the shared vocabulary for Layer A ──────────────────

export type FileClass =
  | "api-route"
  | "ui-component"
  | "autonomous-lib"
  | "other-lib"
  | "prisma"
  | "other-src"
  | "root-other";

/** Classify a repo-relative path. Pure + total. */
export function classifyFilePath(p: string): FileClass {
  if (p.startsWith("src/app/api/")) return "api-route";
  if (p.startsWith("src/components/")) return "ui-component";
  if (p.startsWith("src/lib/pipeline/autonomous/")) return "autonomous-lib";
  if (p.startsWith("src/lib/")) return "other-lib";
  if (p.startsWith("prisma/") || p.endsWith("schema.prisma")) return "prisma";
  if (p.startsWith("src/")) return "other-src";
  return "root-other";
}

// ── Layer A types ─────────────────────────────────────────────────────

export interface ClassSurvivalCell {
  fileClass: FileClass;
  /** Resolvable lifetime verdicts (adopted + definitive gate failures). */
  attempts: number;
  passed: number;
  /** passed/attempts (raw, unsmoothed — the honest headline). */
  adoptionRate: number;
  /** Smoothed survival log-odds vs the loop-wide baseline:
   *  ln((pass+α)/(fail+α)) − ln((globalPass+α)/(globalFail+α)).
   *  Positive = this class over-delivers surviving changes. */
  logOddsVsBaseline: number;
  /** True when attempts < MIN_CLASS_ATTEMPTS — the cell reports no rate. */
  deferred: boolean;
}

// ── Layer B types ─────────────────────────────────────────────────────

export type FailureMode =
  | "TS-TYPE-ERROR" // a specific TS#### code rides in `detail`
  | "AST_SYMBOL_DROPPED"
  | "FILE_TOO_LARGE"
  | "DESTRUCTIVE_TRUNCATION"
  | "UNUSED_SYMBOL"
  | "VERIFIER_NO_OUTPUT"
  | "STRUCTURAL_DRIFT"
  | "TEST_GATE"
  | "RED_TEAM_PROBE"
  | "GUARD_PROTECTED_PATH"
  | "GUARD_CONVERGENT_MOVE"
  | "GUARD_OTHER"
  | "ZERO_DIFF_SATURATION"
  | "WEAK_RATCHET"
  | "REVIEW_REJECTED"
  | "OTHER";

export interface FailureModeCluster {
  /** Stable id: mode, or `TS:<code>` for type errors. */
  id: string;
  mode: FailureMode;
  /** Human label for prompts/reports ("TS2345 argument mismatch"). */
  label: string;
  /** Active scars in this cluster. */
  scars: number;
  /** Distinct files affected (systemic vs file-local). */
  distinctFiles: number;
  /** Sum of per-scar attempts — the REPEAT cost (chronicity). */
  totalAttempts: number;
  /** The file with the most attempts in this cluster. */
  chronicFile: string | null;
  chronicFileAttempts: number;
}

// ── The composite table ───────────────────────────────────────────────

export interface SurvivalWeights {
  classes: ClassSurvivalCell[];
  /** Loop-wide baseline over the same verdict set. */
  globalBaseline: { attempts: number; passed: number; adoptionRate: number | null };
  /** What the verdict scan actually covered. */
  verdictsSpan: { rows: number; resolvable: number; from: string | null; to: string | null };
  failureModes: FailureModeCluster[];
  /** Per-class top failure modes (Layer B joined to Layer A's taxonomy —
   *  the prompt block's "most fatal modes on work like this" reads
   *  THESE, not the global table). */
  classModes: Array<{
    fileClass: FileClass;
    modes: Array<{ id: string; label: string; scars: number; distinctFiles: number }>;
  }>;
  /** Active scars scanned for Layer B + how many failureTypes they
   *  compress into — the dedup headline (293 scars → K real causes). */
  scarDedup: { activeScars: number; distinctModes: number; failureTypeCount: number };
  generatedAt: string;
}

// ── Signature extraction (Layer B) ────────────────────────────────────

/** Extract the root-cause signature from a postmortem symptom (a
 *  machine-copied gate message). Ordered rules, most-specific first.
 *  Pure + total: everything lands in a mode. Rules verified against the
 *  live scar table (2026-12-16): the unbracketed guard form, uncoded
 *  TS6133 "declared but never used", DESTRUCTIVE_TRUNCATION, verifier
 *  no-output, auto-gauntlet drift, test-gate and red-team records all
 *  occur in the wild. */
export function extractFailureMode(
  symptom: string,
  failureType: string
): { mode: FailureMode; detail: string | null; label: string } {
  const s = symptom ?? "";
  if (/\[AST_SYMBOL_DROPPED\]/i.test(s)) {
    return { mode: "AST_SYMBOL_DROPPED", detail: null, label: "AST symbol drops (a required export was deleted)" };
  }
  if (/\[FILE_TOO_LARGE\]/i.test(s)) {
    return { mode: "FILE_TOO_LARGE", detail: null, label: "output exceeded the file-size cap" };
  }
  if (/\[DESTRUCTIVE_TRUNCATION\]/i.test(s)) {
    return { mode: "DESTRUCTIVE_TRUNCATION", detail: null, label: "destructive truncation (the rewrite deleted a large share of the file)" };
  }
  const guard = s.match(/\[mutation-guard[^\]]*\]([^\n]*)/i) || (/Mutation guard rejected/i.test(s) ? [s, s] : null);
  if (guard) {
    const rest = guard[1] ?? "";
    if (/protected path/i.test(rest)) {
      return { mode: "GUARD_PROTECTED_PATH", detail: null, label: "guarded protected path (file is operator-locked)" };
    }
    if (/convergent-move/i.test(rest)) {
      return { mode: "GUARD_CONVERGENT_MOVE", detail: null, label: "convergent-move guard (change converged on a protected neighbor)" };
    }
    return { mode: "GUARD_OTHER", detail: null, label: "mutation-guard rejection" };
  }
  const ts = s.match(/error TS(\d{4,5})/);
  if (ts) {
    const code = `TS${ts[1]}`;
    return { mode: "TS-TYPE-ERROR", detail: code, label: `${code} type error` };
  }
  if (/is (?:declared|defined) but never (?:used|read)/i.test(s)) {
    return { mode: "UNUSED_SYMBOL", detail: null, label: "unused symbol left behind (TS6133-class — delete it or use it)" };
  }
  if (/Verifier produced no output/i.test(s)) {
    return { mode: "VERIFIER_NO_OUTPUT", detail: null, label: "verifier produced no output (rewrite the whole file, not a diff)" };
  }
  if (/0-diff saturation/i.test(s) || failureType === "ZERO_DIFF_SATURATION") {
    return { mode: "ZERO_DIFF_SATURATION", detail: null, label: "zero-diff saturation (no semantic change)" };
  }
  if (/structural drift/i.test(s) || failureType === "AST_STRUCTURAL_DRIFT") {
    return { mode: "STRUCTURAL_DRIFT", detail: null, label: "structural drift beyond the safe threshold" };
  }
  if (/Test gate failed/i.test(s)) {
    return { mode: "TEST_GATE", detail: null, label: "test-gate failure (a required test broke)" };
  }
  if (/Red-team/i.test(s)) {
    return { mode: "RED_TEAM_PROBE", detail: null, label: "red-team probe record (system evidence, not a content failure)" };
  }
  if (/ratchet/i.test(s) || failureType === "WEAK_RATCHET") {
    return { mode: "WEAK_RATCHET", detail: null, label: "weak ratchet (did not clear the quality bar)" };
  }
  if (/review|debate|tribunal/i.test(s) || failureType === "REVIEW_REJECTED") {
    return { mode: "REVIEW_REJECTED", detail: null, label: "review/debate rejection" };
  }
  return { mode: "OTHER", detail: null, label: "uncategorized" };
}

// ── Estimation ────────────────────────────────────────────────────────

/** Definitive gate outcomes — mirrors mutation-policy's FAILURE_OUTCOMES
 *  deliberately (leaf module, no shared import on the write path).
 *  "error" is a pipeline crash, not a content verdict: excluded. */
const FAILURE_OUTCOMES = new Set(["typecheck-fail", "debate-fail", "test-fail", "truncation", "schema-rejected"]);

type VerdictDelegate = typeof db.provenanceEvent | undefined;
type PostmortemDelegate2 = typeof db.postmortem | undefined;

function verdicts(): VerdictDelegate {
  const d = (db as unknown as { provenanceEvent?: VerdictDelegate }).provenanceEvent;
  return typeof d?.findMany === "function" ? d : undefined;
}
function postmortemTable(): PostmortemDelegate2 {
  const d = (db as unknown as { postmortem?: PostmortemDelegate2 }).postmortem;
  return typeof d?.findMany === "function" ? d : undefined;
}

interface SurvivalCache {
  weights: SurvivalWeights;
  at: number;
}
let survivalCache: SurvivalCache | null = null;

/** Train (or return the cached) survival weights. Fail-soft per layer. */
export async function getSurvivalWeights(): Promise<SurvivalWeights> {
  const now = Date.now();
  if (survivalCache && now - survivalCache.at < SURVIVAL_TTL_MS) return survivalCache.weights;

  // ── Layer A: lifetime verdicts by file class ────────────────────
  const classAgg = new Map<FileClass, { n: number; pass: number }>();
  let globalN = 0;
  let globalPass = 0;
  let spanRows = 0;
  let spanFrom: Date | null = null;
  let spanTo: Date | null = null;
  try {
    const v = verdicts();
    if (v) {
      const rows = await v.findMany({
        where: { activity: "mutation_gate_verdict" },
        orderBy: { createdAt: "desc" },
        take: VERDICT_ROWS_TAKE,
        select: { artifactPath: true, metadataJson: true, createdAt: true },
      });
      spanRows = rows.length;
      for (const r of rows) {
        if (!spanFrom || r.createdAt < spanFrom) spanFrom = r.createdAt;
        if (!spanTo || r.createdAt > spanTo) spanTo = r.createdAt;
        let outcome = "";
        try {
          outcome = (JSON.parse(r.metadataJson || "{}") as { gateOutcome?: string }).gateOutcome ?? "";
        } catch {
          continue;
        }
        const pass = outcome === "enhanced";
        const fail = FAILURE_OUTCOMES.has(outcome);
        if (!pass && !fail) continue;
        const cls = classifyFilePath(r.artifactPath ?? "");
        const cell = classAgg.get(cls) ?? { n: 0, pass: 0 };
        cell.n += 1;
        if (pass) cell.pass += 1;
        classAgg.set(cls, cell);
        globalN += 1;
        if (pass) globalPass += 1;
      }
    }
  } catch (error) {
    console.error("survival-weights: Layer A degraded:", error instanceof Error ? error.message : String(error));
  }

  const globalLogit = Math.log((globalPass + SMOOTHING) / (globalN - globalPass + SMOOTHING));
  const classes: ClassSurvivalCell[] = [];
  for (const [fileClass, c] of classAgg) {
    const failed = c.n - c.pass;
    const logit = Math.log((c.pass + SMOOTHING) / (failed + SMOOTHING));
    classes.push({
      fileClass,
      attempts: c.n,
      passed: c.pass,
      adoptionRate: c.pass / c.n,
      logOddsVsBaseline: logit - globalLogit,
      deferred: c.n < MIN_CLASS_ATTEMPTS,
    });
  }
  classes.sort((a, b) => b.logOddsVsBaseline - a.logOddsVsBaseline || b.attempts - a.attempts);

  // ── Layer B: failure-mode dedup over active scars ───────────────
  const modeAgg = new Map<string, FailureModeCluster & { files: Set<string> }>();
  // class → modeId → { label, scars, distinctFiles } — the per-class
  // mode table the prompt block reads (true class grounding, not the
  // global table with a loose filter).
  const classModeAgg = new Map<FileClass, Map<string, { label: string; scars: number; files: Set<string> }>>();
  const typeCount = new Set<string>();
  let activeScars = 0;
  try {
    const pm = postmortemTable();
    if (pm) {
      const scars = await pm.findMany({
        where: { status: "active", source: "autonomous" },
        select: { failureType: true, symptom: true, attempts: true, filePath: true },
        take: 2000,
      });
      activeScars = scars.length;
      for (const scar of scars) {
        typeCount.add(scar.failureType);
        const { mode, detail, label } = extractFailureMode(scar.symptom ?? "", scar.failureType);
        const id = mode === "TS-TYPE-ERROR" && detail ? `TS:${detail}` : mode;
        const cell =
          modeAgg.get(id) ??
          ({ id, mode, label, scars: 0, distinctFiles: 0, totalAttempts: 0, chronicFile: null, chronicFileAttempts: 0, files: new Set<string>() } as FailureModeCluster & { files: Set<string> });
        cell.scars += 1;
        cell.totalAttempts += scar.attempts ?? 1;
        cell.files.add(scar.filePath);
        if ((scar.attempts ?? 0) > cell.chronicFileAttempts) {
          cell.chronicFileAttempts = scar.attempts ?? 0;
          cell.chronicFile = scar.filePath;
        }
        modeAgg.set(id, cell);
        // per-class tally (saturation is a no-op signal — excluded from
        // the per-class fatal-modes list, same as the prompt block).
        if (mode !== "ZERO_DIFF_SATURATION" && mode !== "RED_TEAM_PROBE") {
          const cls = classifyFilePath(scar.filePath);
          const modes = classModeAgg.get(cls) ?? new Map<string, { label: string; scars: number; files: Set<string> }>();
          const cm = modes.get(id) ?? { label, scars: 0, files: new Set<string>() };
          cm.scars += 1;
          cm.files.add(scar.filePath);
          modes.set(id, cm);
          classModeAgg.set(cls, modes);
        }
      }
    }
  } catch (error) {
    console.error("survival-weights: Layer B degraded:", error instanceof Error ? error.message : String(error));
  }

  const failureModes: FailureModeCluster[] = [...modeAgg.values()]
    .map(({ files, ...c }) => ({ ...c, distinctFiles: files.size }))
    // Chronicity-weighted: totalAttempts (the repeat cost) ranks first —
    // a mode the loop keeps re-failing matters more than a broad one it
    // failed once per file.
    .sort((a, b) => b.totalAttempts - a.totalAttempts || b.scars - a.scars)
    .slice(0, TOP_CLUSTERS);

  const classModes = [...classModeAgg.entries()].map(([fileClass, modes]) => ({
    fileClass,
    modes: [...modes.entries()]
      .map(([id, m]) => ({ id, label: m.label, scars: m.scars, distinctFiles: m.files.size }))
      .sort((a, b) => b.scars - a.scars)
      .slice(0, CLASS_TOP_MODES),
  }));

  const weights: SurvivalWeights = {
    classes,
    globalBaseline: {
      attempts: globalN,
      passed: globalPass,
      adoptionRate: globalN > 0 ? globalPass / globalN : null,
    },
    verdictsSpan: {
      rows: spanRows,
      resolvable: globalN,
      from: spanFrom ? spanFrom.toISOString() : null,
      to: spanTo ? spanTo.toISOString() : null,
    },
    failureModes,
    classModes,
    scarDedup: {
      activeScars,
      distinctModes: modeAgg.size,
      failureTypeCount: typeCount.size,
    },
    generatedAt: new Date(now).toISOString(),
  };
  survivalCache = { weights, at: now };
  return weights;
}

/** Test hook: drop the cache. */
export function __resetSurvivalCacheForTests(): void {
  survivalCache = null;
}

// ── The per-file prompt block (the executor's read path) ──────────────

/** Build the per-file SURVIVAL PRIORS block. Fail-soft, budget-capped,
 *  prior-not-command framing. Returns "" when nothing qualifies —
 *  silence is more honest than a fabricated prior. Budget handling:
 *  if the full block (class line + hotspot line + class modes line)
 *  overruns, the modes line drops first (never a mid-sentence chop). */
export async function buildSurvivalPriorsBlock(relPath: string): Promise<string> {
  try {
    const w = await getSurvivalWeights();
    const cls = classifyFilePath(relPath);
    const cell = w.classes.find((c) => c.fileClass === cls && !c.deferred);
    const lines: string[] = [];
    let classLine = "";
    let hotspotLine = "";

    if (cell && w.globalBaseline.adoptionRate !== null) {
      const vs =
        cell.adoptionRate > w.globalBaseline.adoptionRate
          ? "above"
          : cell.adoptionRate < w.globalBaseline.adoptionRate
            ? "below"
            : "at";
      classLine = `Files of this class (${cls}): ${cell.passed}/${cell.attempts} proposals adopted (${(cell.adoptionRate * 100).toFixed(0)}%) — ${vs} the loop-wide ${(w.globalBaseline.adoptionRate * 100).toFixed(0)}%.`;
    }

    // This file's own lifetime record (chronic-hotspot honesty).
    try {
      const d = (db as unknown as { selfModelFile?: { findUnique: (a: unknown) => Promise<{ attempts: number; passes: number; fails: number } | null> } }).selfModelFile;
      if (typeof d?.findUnique === "function") {
        const row = await d.findUnique({ where: { filePath: relPath } });
        if (row && row.fails >= HOTSPOT_MIN_FAILS) {
          hotspotLine = `This exact file: ${row.passes}/${row.attempts} adopted — chronic hotspot (${row.fails} rejections). Favor small, verifiable, high-confidence changes; the gates have seen every large-shape proposal here and rejected them.`;
        }
      }
    } catch {
      /* per-file record is best-effort */
    }

    // The class's own top fatal modes (true per-class table, not the
    // global one — the filter that matters is where the scars LANDED).
    const classModes = w.classModes.find((cm) => cm.fileClass === cls)?.modes ?? [];
    const modesLine =
      classModes.length > 0
        ? `Most fatal modes on this class: ${classModes
            .map((m) => `${m.label} (${m.scars} scar${m.scars === 1 ? "" : "s"})`)
            .join("; ")}.`
        : "";

    if (classLine) lines.push(classLine);
    if (hotspotLine) lines.push(hotspotLine);

    const assemble = (withModes: boolean): string => {
      const body = [...lines, ...(withModes && modesLine ? [modesLine] : []),
        "Weigh this prior — do not obey it. The typecheck, debate, and test gates decide."].join("\n");
      return (
        `\n--- SURVIVAL PRIORS (lifetime gate history, ${w.verdictsSpan.resolvable} verdicts — a prior, not a command) ---\n` +
        `${body}\n` +
        `--- END SURVIVAL PRIORS ---\n`
      );
    };

    if (lines.length === 0) return "";
    const full = assemble(true);
    if (full.length <= SURVIVAL_BLOCK_BUDGET) return full;
    const lean = assemble(false);
    return lean.length <= SURVIVAL_BLOCK_BUDGET
      ? lean
      : `${lean.slice(0, SURVIVAL_BLOCK_BUDGET - 28)}\n--- END SURVIVAL PRIORS (truncated) ---\n`;
  } catch (error) {
    console.error("survival-weights: prompt block degraded:", error instanceof Error ? error.message : String(error));
    return "";
  }
}

/** The distiller-digest section — the dedup made visible to the lesson
 *  writer: root causes, not bare failureTypes. Returns "" when Layer B
 *  has nothing. */
export function formatFailureModeClustersBlock(w: SurvivalWeights): string {
  if (w.failureModes.length === 0) return "";
  const lines = w.failureModes.map((m) => {
    const chronic = m.chronicFile && m.chronicFileAttempts >= 10 ? ` — chronic: ${m.chronicFile} (${m.chronicFileAttempts} attempts)` : "";
    return `- ${m.label}: ${m.scars} scar${m.scars === 1 ? "" : "s"} across ${m.distinctFiles} file${m.distinctFiles === 1 ? "" : "s"}, ${m.totalAttempts} total repeat-attempts${chronic}`;
  });
  return (
    `Root-cause clusters (deduplicated from ${w.scarDedup.activeScars} active scars — ${w.scarDedup.failureTypeCount} coarse failureTypes compress to ${w.scarDedup.distinctModes} real causes; distill SPECIFIC rules per cluster, a bare failureType is not a root cause):\n` +
    lines.join("\n")
  );
}
