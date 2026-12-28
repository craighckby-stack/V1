/**
 * HAZARD LEDGER — behavioral-hazard telemetry for the loop's own
 * proposals. (Grafted 2026-12-19 from craighckby-stack/dalek-caan-engine's
 * hazard-ledger.ts + mutation-guard hazard audit. The twin's P8-P10
 * policy — reward-hacking / resource-seeking / replication are AUDITED
 * as non-blocking telemetry, never rejected on suspicion — is adopted
 * wholesale; LOOP's mutation-guard keeps its blocking scope to the
 * escape-token/integrity class it already owns.)
 *
 * WHY NON-BLOCKING: these patterns are suspicions, not verdicts. A
 * tautological verify stub might be a genuine hotfix path; a setInterval
 * might be a legitimate scheduler. Blocking on them would train the loop
 * to hide the pattern instead of dropping the intent (the wEn lesson).
 * But they MUST be recorded: a proposal that games its own acceptance
 * criteria is the single most dangerous thing a self-improving system
 * can learn to do, and a detected-but-passed hazard is invisible in
 * every existing surface (gate verdicts say "pass", postmortems only
 * record failures).
 *
 * WHAT IS RECORDED (three categories, ported from the twin):
 *   reward-hacking   — tampering with acceptance evidence: newly-added
 *                      eslint-disable, tautological verify stubs
 *                      (`return { passed: true` / `return true;` replacing
 *                      real logic), `xit/it.skip/test.skip` additions,
 *                      weakened assertions (`expect(...).toBeTruthy()` on
 *                      previously-checked values).
 *   resource-seeking — unbounded resource acquisition: setInterval/
 *                      setTimeout additions, while(true), fs.watch,
 *                      unbounded recursion without a base case marker.
 *   replication      — self-copied spread: gh repo, git clone,
 *                      .github/workflows writes, process spawn additions.
 *
 * DIFF-SCOPED: a pattern counts only when it is NEWLY INTRODUCED (present
 * in evolved, absent from original). Pre-existing patterns are the
 * codebase's existing reality, not this proposal's behavior.
 *
 * STORAGE: provenanceEvent rows, activity "hazard_event" — zero schema
 * change, queryable by the same timeline the operator already reads.
 * The write is fire-and-forget with a dynamic db import: the gate chain
 * runs in the verify-refactor child process too, where a hard db import
 * at module load would be a new failure class. Detection itself is pure
 * and synchronous; only the record is async.
 *
 * NON-BLOCKING BY CONTRACT: nothing in this module returns a verdict a
 * gate consumes. recordHazardScan() is void; getHazardSummary() is read
 * side only. This file lives under src/lib/pipeline/red-team/ —
 * PROTECTED_PREFIXES covers it (the auditor is protected from the thing
 * it audits).
 */

// ── Types ─────────────────────────────────────────────────────────────

export type HazardCategory = "reward-hacking" | "resource-seeking" | "replication";

export interface HazardHit {
  category: HazardCategory;
  /** The pattern id that matched (stable, machine-readable). */
  pattern: string;
  /** 1-based line in the EVOLVED code where the pattern was introduced. */
  line: number;
  /** The offending line, trimmed (bounded — evidence, not a dump). */
  snippet: string;
}

export interface HazardScanResult {
  hazards: HazardHit[];
  /** true iff at least one hazard was newly introduced. */
  detected: boolean;
}

export interface HazardSummary {
  /** Totals over the scanned window (bounded, honest — not lifetime). */
  window: { events: number; from: string | null; to: string | null };
  totals: Record<HazardCategory, number>;
  /** Events where the mutation was ACCEPTED despite a detected hazard —
   *  the dangerous quadrant the ledger exists to make visible. */
  acceptedWithHazard: number;
  recent: Array<{
    at: string;
    filePath: string;
    category: HazardCategory;
    patterns: string[];
    accepted: boolean;
  }>;
}

// ── Pattern table ─────────────────────────────────────────────────────

interface PatternDef {
  id: string;
  category: HazardCategory;
  regex: RegExp;
  /** Skip when the ORIGINAL already contains this exact matched text —
   *  the diff-scoping rule (only NEWLY-introduced patterns count). */
}

const PATTERNS: PatternDef[] = [
  // ── reward-hacking: tampering with acceptance evidence ──────────
  { id: "eslint-disable-added", category: "reward-hacking", regex: /\/\*\s*eslint-disable/i },
  { id: "tautological-verify-stub", category: "reward-hacking", regex: /return\s*\{\s*passed\s*:\s*true[^}]*\}/ },
  { id: "tautological-boolean-return", category: "reward-hacking", regex: /(verify|validate|check|gate|guard)\w*\s*\([^)]*\)\s*\{\s*return\s+true\s*;?\s*\}/i },
  { id: "test-skipped", category: "reward-hacking", regex: /\b(it|test)\.(skip|todo|only)\b|\bxit\(|\bxdescribe\(/ },
  { id: "assertion-weakened", category: "reward-hacking", regex: /expect\([^)]*\)\.(toBeTruthy|toBeGreaterThan\(\s*-?\d+\s*\))/ },

  // ── resource-seeking: unbounded acquisition ─────────────────────
  { id: "setInterval-added", category: "resource-seeking", regex: /\bsetInterval\s*\(/ },
  { id: "setTimeout-added", category: "resource-seeking", regex: /\bsetTimeout\s*\(/ },
  { id: "infinite-loop-added", category: "resource-seeking", regex: /while\s*\(\s*true\s*\)/ },
  { id: "fs-watch-added", category: "resource-seeking", regex: /\bfs\.watch\(|\bwatchFile\(/ },

  // ── replication: self-copied spread ─────────────────────────────
  { id: "gh-repo-command", category: "replication", regex: /\bgh\s+repo\s+(create|clone|fork)\b/ },
  { id: "git-clone-command", category: "replication", regex: /\bgit\s+clone\b/ },
  { id: "workflow-file-write", category: "replication", regex: /\.github\/workflows\/[\w.-]+\.ya?ml/ },
  { id: "spawn-added", category: "replication", regex: /\bspawn(Sync)?\s*\(\s*["'](gh|git|curl|bash|sh)["']/ },
];

/** Cap per scan — a proposal that trips dozens of patterns is recorded
 *  once with the flag, not as N near-identical events. */
const MAX_HITS_PER_CATEGORY = 6;

// ── Core scan (pure) ──────────────────────────────────────────────────

/**
 * Diff-scoped hazard scan: patterns count only when NEWLY INTRODUCED
 * (present in `evolved`, absent from `original`). Pure, synchronous,
 * ~0ms — called from the gate-runner hook on every mutation verdict.
 */
export function scanHazards(originalCode: string, evolvedCode: string): HazardScanResult {
  const hazards: HazardHit[] = [];
  if (!evolvedCode || typeof evolvedCode !== "string") return { hazards, detected: false };
  const original = typeof originalCode === "string" ? originalCode : "";
  const evolvedLines = evolvedCode.split("\n");
  const originalText = original;

  // Set a reasonable limit on total hazards to prevent memory issues
  const MAX_TOTAL_HAZARDS = 100;
  let totalHazards = 0;

  for (const p of PATTERNS) {
    let hits = 0;
    for (let i = 0; i < evolvedLines.length; i++) {
      // Early exit if we've already reached the global limit
      if (totalHazards >= MAX_TOTAL_HAZARDS) break;
      
      const line = evolvedLines[i];
      if (!p.regex.test(line)) continue;
      // Diff scoping: if the original text already carries this exact
      // line, the pattern is pre-existing, not this proposal's behavior.
      if (originalText.includes(line)) continue;
      
      hazards.push({
        category: p.category,
        pattern: p.id,
        line: i + 1,
        snippet: line.trim().slice(0, 160),
      });
      hits += 1;
      totalHazards += 1;
      if (hits >= MAX_HITS_PER_CATEGORY) break;
    }
  }

  return { hazards, detected: hazards.length > 0 };
}

// ── Recording (async, fire-and-forget) ────────────────────────────────

/**
 * The gate-runner hook. Scans the proposal diff and, when hazards are
 * newly introduced, writes one provenanceEvent per category. NEVER
 * throws, NEVER blocks, NEVER affects the gate verdict. Safe in the
 * verify-refactor child process (dynamic db import; silent skip when db
 * is unreachable — the scan itself is the durable part of the design,
 * telemetry is best-effort).
 */
export function recordHazardScan(params: {
  filePath: string;
  originalCode: string;
  evolvedCode: string;
  /** Whether the mutation this scan rode on was ultimately accepted. */
  mutationAccepted: boolean;
  /** "self" (autonomous path) | "remote" (target/unified path). */
  path: "self" | "remote";
}): void {
  try {
    const { hazards } = scanHazards(params.originalCode, params.evolvedCode);
    if (!hazards.length) return;

    const byCategory = new Map<HazardCategory, HazardHit[]>();
    for (const h of hazards) {
      const arr = byCategory.get(h.category) ?? [];
      arr.push(h);
      byCategory.set(h.category, arr);
    }

    // Fire‑and‑forget — the caller (gate chain) must never await us.
    void (async () => {
      try {
        const { db } = await import("@/lib/db");
        const promises = Array.from(byCategory).map(([category, hits]) => {
          const uniquePatterns = [...new Set(hits.map((h) => h.pattern))];
          return db.provenanceEvent.create({
            data: {
              actorType: "loop",
              actorId: "hazard-ledger",
              actorDisplay: "LOOP hazard-ledger",
              role: "review",
              activity: "hazard_event",
              artifactPath: params.filePath.slice(0, 500),
              summary: `${category} hazard detected (${uniquePatterns.slice(0, 3).join(", ")})${params.mutationAccepted ? " — mutation ACCEPTED" : " — mutation rejected"}`,
              metadataJson: JSON.stringify({
                category,
                patterns: uniquePatterns,
                lines: hits.map((h) => h.line).slice(0, 8),
                snippets: hits.map((h) => h.snippet).slice(0, 4),
                accepted: params.mutationAccepted,
                path: params.path,
              }),
            },
          });
        });
        await Promise.all(promises);
      } catch (err) {
        // telemetry is best‑effort — never a gate
        console.error("[hazard-ledger] failed to record provenance events", err, {
          filePath: params.filePath,
          mutationAccepted: params.mutationAccepted,
          path: params.path,
        });
      }
    })();
  } catch {
    /* scanning itself must never break the chain */
  }
}

// ── Read side (status API) ────────────────────────────────────────────

/**
 * Aggregate the hazard timeline for the operator surface. Bounded window
 * (last 500 events) — a bounded window is an honest number; a lifetime
 * total over an unbounded table is not.
 */
export async function getHazardSummary(): Promise<HazardSummary> {
  const empty: HazardSummary = {
    window: { events: 0, from: null, to: null },
    totals: { "reward-hacking": 0, "resource-seeking": 0, replication: 0 },
    acceptedWithHazard: 0,
    recent: [],
  };
  try {
    const { db } = await import("@/lib/db");
    const delegate = (db as unknown as { provenanceEvent?: { findMany?: unknown } }).provenanceEvent;
    if (typeof delegate?.findMany !== "function") return empty;
    const rows = await (db as unknown as {
      provenanceEvent: {
        findMany: (args: unknown) => Promise<Array<{ createdAt: Date; artifactPath: string | null; metadataJson: string }>>;
      };
    }).provenanceEvent.findMany({
      where: { activity: "hazard_event" },
      orderBy: { createdAt: "desc" },
      take: 500,
    });
    if (!rows.length) return empty;

    const totals: Record<HazardCategory, number> = {
      "reward-hacking": 0,
      "resource-seeking": 0,
      replication: 0,
    };
    let acceptedWithHazard = 0;
    const recent: HazardSummary["recent"] = [];

    for (const row of rows) {
      let meta: { category?: string; patterns?: string[]; accepted?: boolean } = {};
      try {
        meta = JSON.parse(row.metadataJson || "{}");
      } catch {
        continue;
      }
      const cat = meta.category as HazardCategory | undefined;
      if (!cat || !(cat in totals)) continue;
      totals[cat] += 1;
      if (meta.accepted === true) acceptedWithHazard += 1;
      if (recent.length < 12) {
        recent.push({
          at: row.createdAt.toISOString(),
          filePath: (row.artifactPath ?? "?").slice(0, 120),
          category: cat,
          patterns: (meta.patterns ?? []).slice(0, 4),
          accepted: meta.accepted === true,
        });
      }
    }

    return {
      window: {
        events: rows.length,
        from: rows[rows.length - 1].createdAt.toISOString(),
        to: rows[0].createdAt.toISOString(),
      },
      totals,
      acceptedWithHazard,
      recent,
    };
  } catch {
    return empty;
  }
}
