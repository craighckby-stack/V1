/**
 * GRAFT-LEDGER — read/append/inject API over the ExternalGraft table.
 * (operator, 2026-12-01 — the autonomous siphon's memory. The manual
 * siphon's ledger was docs/CONCEPTS-GRAFTED.md, written by hand; this
 * is the loop-appendable equivalent, persisted through the loop-state
 * flush so it survives across runners.)
 *
 * CONTRACT
 * ────────
 *   recordGrafts(rows)   — append study output (the ONLY write the
 *                          siphon makes; status "candidate")
 *   getGraftHints(limit) — the candidate lessons that ride proposal
 *                          prompts (oldest-injected first, so lessons
 *                          rotate instead of the newest monopolizing)
 *   markInjected(ids)    — stamp injectedAt after a proposal prompt
 *                          carried them (the evidence accumulates for
 *                          the future promotion wiring)
 *   hasGraftMaterial()   — true iff ≥1 candidate lesson exists; the
 *                          proposal menu only widens to the fifth
 *                          framing ("graft") while this is true
 *   latestStudyPerSystem() — the rotation signal: the siphon picks the
 *                          system studied least-recently (fairness is
 *                          mechanism, not direction — no system is
 *                          weighted as "more valuable")
 *
 * FAIL-SOFT (same contract as temperature.ts): every read resolves to
 * an empty result on failure — a broken ledger must degrade the loop
 * to exactly its pre-siphon behavior, never break a cycle.
 *
 * This file is in PROTECTED_FILES: the loop can never rewrite its own
 * graft memory. (The ledger is the siphon's evidence trail — editable
 * ledger = editable verdicts.)
 */

import { db } from "@/lib/db";
import type { ExternalSystem } from "./external-menu";

/** One lesson as the siphon records it (rows) / as proposals read it
 *  (hint reads carry the DB id for injectedAt stamping). */
export interface GraftCandidate {
  /** ExternalGraft row id — present on ledger reads; set by the DB on
   *  create (the siphon's recordGrafts call omits it). */
  id?: string;
  studyId: string;
  systemId: string;
  repoUrl: string;
  licence: string;
  /** The architectural lesson, concept-form (never code). */
  lesson: string;
  /** Citations into the studied repo: [{path, why}]. */
  evidence: { path: string; why: string }[];
  /** Loop modules this may apply to (hints, not directives). */
  targetHints: string[];
}

/** Append one study's lessons. Fail-soft: returns the number actually
 *  stored (0 on any failure — logged, never thrown). */
export async function recordGrafts(candidates: GraftCandidate[]): Promise<number> {
  if (!Array.isArray(candidates) || candidates.length === 0) return 0;

  const writePromises = candidates.map(async (c) => {
    // Defensive field hygiene: a study prompt could return a malformed
    // lesson (empty, oversized, or non-string). Clamp + skip empties so
    // the ledger stays clean for the proposal prompts that read it.
    const lesson = typeof c.lesson === "string" ? c.lesson.trim() : "";
    if (!lesson) return false;

    // Input validation for required fields before DB interaction
    if (
      typeof c.studyId !== "string" ||
      typeof c.systemId !== "string" ||
      typeof c.repoUrl !== "string" ||
      typeof c.licence !== "string"
    ) {
      console.error(
        `[graft-ledger] skipping record due to missing/invalid required string fields for system ${
          c.systemId || "unknown"
        }`
      );
      return false;
    }

    try {
      await db.externalGraft.create({
        data: {
          studyId: String(c.studyId).slice(0, 64),
          systemId: String(c.systemId).slice(0, 64),
          repoUrl: String(c.repoUrl).slice(0, 300),
          licence: String(c.licence).slice(0, 64),
          lesson: lesson.slice(0, 1200),
          evidence: JSON.stringify(
            Array.isArray(c.evidence) ? c.evidence.slice(0, 6) : []
          ),
          targetHints: JSON.stringify(
            Array.isArray(c.targetHints) ? c.targetHints.slice(0, 6) : []
          ),
          status: "candidate",
        },
      });
      return true;
    } catch (err) {
      console.error(
        `[graft-ledger] failed to store lesson for system ${
          c.systemId
        } (skipped):`,
        err instanceof Error ? err.message : String(err)
      );
      return false;
    }
  });

  const results = await Promise.allSettled(writePromises);
  const storedCount = results.filter(
    (r): r is PromiseFulfilledResult<true> => r.status === "fulfilled" && r.value === true
  ).length;
  return storedCount;
}

/** Candidate lessons for a proposal prompt, least-recently-injected
 *  first. Empty array on any failure (fail-soft). */
export async function getGraftHints(limit = 3): Promise<GraftCandidate[]> {
  // Validate limit parameter: must be a non-negative number.
  if (typeof limit !== "number" || limit < 0) {
    console.error(
      `[graft-ledger] Invalid limit provided to getGraftHints: ${limit}. Defaulting to 3.`
    );
    limit = 3;
  }
  const validatedLimit = Math.max(1, limit);

  try {
    const rows = await db.externalGraft.findMany({
      where: { status: "candidate" },
      orderBy: [{ injectedAt: "asc" }, { createdAt: "asc" }],
      take: validatedLimit,
    });
    return rows.map((r) => ({
      id: r.id,
      studyId: r.studyId,
      systemId: r.systemId,
      repoUrl: r.repoUrl,
      licence: r.licence,
      lesson: r.lesson,
      evidence: safeParseArray(r.evidence),
      targetHints: safeParseArray(r.targetHints).map(String),
    }));
  } catch (err) {
    console.error(
      `[graft-ledger] Failed to fetch graft hints:`,
      err instanceof Error ? err.message : String(err)
    );
    return [];
  }
}

/** Focused query for candidate lessons belonging to a specific system.
 *  Fail-soft: returns empty array on failure. */
export async function getGraftCandidatesBySystem(
  systemId: string
): Promise<GraftCandidate[]> {
  if (typeof systemId !== "string" || systemId.length === 0) {
    return [];
  }
  try {
    const rows = await db.externalGraft.findMany({
      where: { status: "candidate", systemId: systemId },
      orderBy: [{ createdAt: "asc" }],
    });
    return rows.map((r) => ({
      id: r.id,
      studyId: r.studyId,
      systemId: r.systemId,
      repoUrl: r.repoUrl,
      licence: r.licence,
      lesson: r.lesson,
      evidence: safeParseArray(r.evidence),
      targetHints: safeParseArray(r.targetHints).map(String),
    }));
  } catch (err) {
    console.error(
      `[graft-ledger] Failed to fetch candidates for system ${systemId}:`,
      err instanceof Error ? err.message : String(err)
    );
    return [];
  }
}

/** Count candidate lessons for a specific system. Fail-soft: returns 0 on failure. */
export async function getSystemCandidatesCount(systemId: string): Promise<number> {
  if (typeof systemId !== "string" || systemId.length === 0) {
    return 0;
  }
  try {
    const count = await db.externalGraft.count({
      where: { status: "candidate", systemId: systemId },
    });
    return count;
  } catch (err) {
    console.error(
      `[graft-ledger] Failed to count candidates for system ${systemId}:`,
      err instanceof Error ? err.message : String(err)
    );
    return 0;
  }
}

/** Stamp injectedAt on lessons that just rode a proposal prompt.
 *  Fire-and-forget: injection stamping must never fail a cycle. */
export async function markInjected(ids: string[]): Promise<void> {
  if (!ids.length) return;
  try {
    await db.externalGraft.updateMany({
      where: { id: { in: ids } },
      data: { injectedAt: new Date() },
    });
  } catch (err) {
    console.error(
      `[graft-ledger] Failed to mark injected IDs ${ids.slice(0, 5)}...:`,
      err instanceof Error ? err.message : String(err)
    );
    /* best-effort */
  }
}

/** Whether candidate material exists — the proposal menu only widens to
 *  the "graft" framing while this is true (the menu widens itself as
 *  the loop learns). False on any failure (4-way menu = pre-siphon). */
export async function hasGraftMaterial(): Promise<boolean> {
  try {
    const n = await db.externalGraft.count({ where: { status: "candidate" } });
    return n > 0;
  } catch (err) {
    console.error(
      `[graft-ledger] Failed to check for graft material:`,
      err instanceof Error ? err.message : String(err)
    );
    return false;
  }
}

/** Latest study timestamp per system id — the siphon's rotation signal.
 *  A system never studied sorts first (empty result counts as "never"). */
export async function latestStudyPerSystem(): Promise<Map<string, Date>> {
  const out = new Map<string, Date>();
  try {
    const rows = await db.externalGraft.findMany({
      select: { systemId: true, createdAt: true },
    });
    for (const r of rows) {
      const prev = out.get(r.systemId);
      if (!prev || r.createdAt > prev) out.set(r.systemId, r.createdAt);
    }
  } catch (err) {
    console.error(
      `[graft-ledger] Failed to retrieve latest study timestamps:`,
      err instanceof Error ? err.message : String(err)
    );
    /* empty map = every system looks unstudied (fair rotation) */
  }
  return out;
}

/** Pick the next system to study: least-recently-studied across the
 *  menu (never-studied first, then oldest study wins). PURE FAIRNESS —
 *  the mechanism decides coverage, the operator decides the menu, and
 *  NOTHING decides "this system is better". Ties broken by menu order
 *  (stable, deterministic). */
export function pickNextSystemToStudy(
  menu: readonly ExternalSystem[],
  lastStudied: Map<string, Date>
): ExternalSystem {
  if (menu.length === 0) {
    throw new Error("external menu is empty — nothing to study");
  }

  let bestSystem = menu[0];
  // Initialize bestTimestamp based on the first element, handling null/undefined safely
  let bestTimestamp: Date | null = lastStudied.get(bestSystem.id) ?? null;

  for (let i = 1; i < menu.length; i++) {
    const currentSystem = menu[i];
    const currentTimestamp = lastStudied.get(currentSystem.id) ?? null;

    // Priority: 1. Never studied (null) over studied (not null)
    // Priority: 2. Oldest studied (earlier date) over newer studied
    // Priority: 3. Menu order (tie-break when timestamps are equal or both null)
    
    if (currentTimestamp === null && bestTimestamp !== null) {
      // Current system is never studied, best system has been studied
      bestSystem = currentSystem;
      bestTimestamp = null;
    } else if (
      currentTimestamp !== null &&
      bestTimestamp !== null &&
      currentTimestamp < bestTimestamp
    ) {
      // Both studied, but current system is older
      bestSystem = currentSystem;
      bestTimestamp = currentTimestamp;
    }
    // If both are null or current is newer, keep the current best (menu order tie-break)
  }
  return bestSystem;
}

function safeParseArray(json: string): { path: string; why: string }[] {
  try {
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is { path: string; why: string } =>
        item &&
        typeof item === "object" &&
        typeof item.path === "string" &&
        typeof item.why === "string"
    );
  } catch (err) {
    console.error(
      `[graft-ledger] Failed to parse JSON array: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return [];
  }
}